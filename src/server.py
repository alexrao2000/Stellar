"""Local app server. Serves the interfaces, reads Supabase, and records check-ins.

The pages fetch same-origin from this server rather than talking to Supabase
directly, which means the database key never reaches the browser. That also
removes the need for an anon key and for a public read policy on task_history:
the credential stays in this process.

Reads are cached; writes are bounded to task_history and to the fields a daily
check-in touches. Nothing here writes to Google.

Only foreground requests gate the first paint. Embedded metric charts report
readiness to their parent instead of waiting behind a second loading screen.
Pool sends its shell first and reads records in the browser so its sky never
waits for the database. Pool refreshes bypass worker caches so a saved position
cannot be replaced by another worker's older copy.

Run:  make dev        (or: uvicorn src.server:app --reload --port 8000)
"""
from __future__ import annotations

import logging
import base64
import json
import os
import re
import secrets
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
from typing import Annotated, Literal

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, SecretStr, ValidationError
from starlette.middleware.base import BaseHTTPMiddleware

from .config import load_config
from .parsers import parse_wake_up
from .pwa import ASSETS, INSTALL_BUTTON, PUBLIC_PATHS as PWA_PUBLIC_PATHS, RANGE_ASSETS, document, router as pwa_router
from .postgrest import PostgrestError
from .read import read_rows
from .web_auth import AuthError, AuthSession, web_auth
from . import calendar_connections, calendar_schedule, chat, chat_history, metric_annotations, reminders, task_planning, weather

log = logging.getLogger("cal-task-sync")

TEMPLATES = Path(__file__).resolve().parent.parent / "scripts" / "templates"

# Same clause the reconciler rewrites, so the note format stays consistent
# between historical repair and new entries.
CURRENT_WEIGHT_CLAUSE = re.compile(
    r"current\s*weight\s*:\s*[\d.]*\s*(?:lbs?)?", re.IGNORECASE
)
WAKE_TASK = "Wake Up"

# A full read is ~1.8 MB over seven sequential round trips, about two seconds.
# Writes are folded into the cache rather than dropping it, so it stays correct
# between refreshes and can be held far longer than the original two minutes.
# POST /api/refresh forces a re-read.
CACHE_TTL = 900.0
# Pool state is also changed by other machines. Its page polls while visible,
# so keep this cache short enough for those polls to observe remote writes while
# still collapsing simultaneous page loads into one pair of Supabase reads.
POOL_CACHE_TTL = 5.0
# After a refresh fails, keep serving what we have for this long before trying
# again. Without it a dead network is re-dialled on every single request, and
# /today now asks for fifteen days at once.
STALE_RETRY = 30.0
_cache: dict[str, tuple[float, object]] = {}
_refresh_failed: dict[str, float] = {}

# docs_url=None: /docs is served below instead, so that the API reference gets
# the same sidebar as every other view. FastAPI's own page has no way back to
# the app, which made the nav's last link a one-way door.
app = FastAPI(title="Stellar", docs_url=None)
app.include_router(pwa_router)
app.include_router(reminders.router)
app.include_router(weather.router)
app.include_router(calendar_schedule.router)
app.include_router(calendar_connections.router)
app.include_router(task_planning.router)
app.include_router(chat.router)
app.include_router(chat_history.router)
app.include_router(metric_annotations.router)


@app.exception_handler(PostgrestError)
async def handle_postgrest_error(_request: Request, exc: PostgrestError):
    """Turn database/transport failures into a safe, retryable API response."""
    log.error("database request failed: %s", exc)
    return JSONResponse(
        {"detail": "Database temporarily unavailable; please retry."},
        status_code=503,
    )

# The history payload is ~1.8 MB of highly repetitive JSON. Compressed it is a
# fraction of that, which is most of the cold-load cost on any connection
# slower than localhost.
app.add_middleware(GZipMiddleware, minimum_size=1000)

ACCESS_COOKIE = "task_access"
REFRESH_COOKIE = "task_refresh"
PUBLIC_PATHS = {"/favicon.svg", "/login", "/auth/login", "/auth/logout"} | PWA_PUBLIC_PATHS


def _auth_configured(config) -> bool:
    return bool(
        config.supabase_url
        and config.supabase_anon_key
        and config.auth_allowed_email
    )


def _allowed(config, user) -> bool:
    return user.email.casefold() == config.auth_allowed_email


def _set_session_cookies(response: Response, session: AuthSession, config) -> None:
    common = {
        "httponly": True,
        "secure": config.auth_cookie_secure,
        "samesite": "lax",
        "path": "/",
    }
    response.set_cookie(
        ACCESS_COOKIE, session.access_token, max_age=session.expires_in, **common
    )
    # Supabase owns session expiry and rotates this value on every refresh. A
    # durable browser cookie prevents an arbitrary client-side timeout from
    # ending an otherwise valid session.
    response.set_cookie(
        REFRESH_COOKIE, session.refresh_token, max_age=365 * 24 * 60 * 60, **common
    )


def _clear_session_cookies(response: Response, config) -> None:
    for name in (ACCESS_COOKIE, REFRESH_COOKIE):
        response.delete_cookie(
            name,
            path="/",
            secure=config.auth_cookie_secure,
            httponly=True,
            samesite="lax",
        )


def _same_origin(request: Request) -> bool:
    origin = request.headers.get("origin")
    if not origin:
        return False
    forwarded_proto = request.headers.get("x-forwarded-proto")
    scheme = (forwarded_proto or request.url.scheme).split(",", 1)[0].strip()
    return origin.rstrip("/") == f"{scheme}://{request.headers.get('host', '')}"


def _auth_failure(request: Request, detail: str = "Sign in required", status: int = 401):
    if request.method in {"GET", "HEAD"} and not request.url.path.startswith("/api/"):
        target = request.url.path
        if request.url.query:
            target += "?" + request.url.query
        return RedirectResponse(f"/login?next={quote(target, safe='')}", status_code=303)
    return JSONResponse({"detail": detail}, status_code=status)


class AuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.url.path == reminders.DISPATCH_PATH:
            return await call_next(request)
        config = load_config()
        if not config.auth_enabled or request.url.path in PUBLIC_PATHS:
            return await call_next(request)
        if not _auth_configured(config):
            return JSONResponse(
                {"detail": "Authentication is enabled but not configured"}, status_code=503
            )
        if request.method not in {"GET", "HEAD", "OPTIONS"} and not _same_origin(request):
            return JSONResponse({"detail": "Cross-origin write refused"}, status_code=403)

        access = request.cookies.get(ACCESS_COOKIE, "")
        refresh = request.cookies.get(REFRESH_COOKIE, "")
        renewed = None
        user = None
        if access:
            try:
                user = await web_auth.verify(config.supabase_url, config.supabase_anon_key, access)
            except AuthError as exc:
                if exc.status == 503:
                    return JSONResponse({"detail": str(exc)}, status_code=503)
        if user is None and refresh:
            try:
                renewed = await web_auth.refresh(
                    config.supabase_url, config.supabase_anon_key, refresh
                )
                user = renewed.user
            except AuthError as exc:
                if exc.status == 503:
                    return JSONResponse({"detail": str(exc)}, status_code=503)
        if user is None:
            response = _auth_failure(request)
            _clear_session_cookies(response, config)
            return response
        if not _allowed(config, user):
            response = _auth_failure(request, "This account is not allowed", 403)
            _clear_session_cookies(response, config)
            return response

        request.state.auth_user = user
        request.state.auth_session = renewed
        response = await call_next(request)
        if session := request.state.auth_session:
            _set_session_cookies(response, session, config)
        return response


app.add_middleware(AuthMiddleware)


class LoginBody(BaseModel):
    email: str
    password: str


@app.get("/login", response_class=HTMLResponse, include_in_schema=False)
def page_login(request: Request) -> Response:
    config = load_config()
    if not config.auth_enabled:
        return RedirectResponse("/", status_code=303)
    target = request.query_params.get("next", "/")
    if not target.startswith("/") or target.startswith("//"):
        target = "/"
    html = (TEMPLATES / "login.html").read_text(encoding="utf-8")
    return HTMLResponse(document(html.replace("__NEXT__", json.dumps(target))))


@app.post("/auth/login", include_in_schema=False)
async def auth_login(body: LoginBody, request: Request) -> Response:
    config = load_config()
    if not config.auth_enabled or not _auth_configured(config):
        raise HTTPException(503, "Authentication is not configured")
    if not _same_origin(request):
        raise HTTPException(403, "Cross-origin sign-in refused")
    try:
        session = await web_auth.sign_in(
            config.supabase_url, config.supabase_anon_key, body.email, body.password
        )
    except AuthError as exc:
        raise HTTPException(exc.status, str(exc)) from exc
    if not _allowed(config, session.user):
        raise HTTPException(403, "This account is not allowed")
    response = JSONResponse({"ok": True, "email": session.user.email})
    _set_session_cookies(response, session, config)
    return response


@app.post("/auth/logout", include_in_schema=False)
def auth_logout(request: Request) -> Response:
    config = load_config()
    if config.auth_enabled and not _same_origin(request):
        raise HTTPException(403, "Cross-origin sign-out refused")
    headers = {"Cache-Control": "no-store"}
    if request.headers.get("accept") == "application/json":
        response = Response(status_code=204, headers=headers)
    else:
        response = RedirectResponse("/login", status_code=303, headers=headers)
    _clear_session_cookies(response, config)
    return response


class PasswordChange(BaseModel):
    current_password: SecretStr
    new_password: SecretStr


@app.post("/api/account/password", status_code=204, include_in_schema=False)
async def change_password(request: Request) -> Response:
    config = load_config()
    if not config.auth_enabled:
        raise HTTPException(404, "Account settings are unavailable")
    try:
        body = PasswordChange.model_validate_json(await request.body())
    except ValidationError:
        raise HTTPException(400, "Enter your current and new passwords.") from None
    current = body.current_password.get_secret_value()
    new = body.new_password.get_secret_value()
    if not current or len(new) < 8:
        raise HTTPException(400, "Enter your current password and a new password of at least 8 characters.")
    if current == new:
        raise HTTPException(400, "Choose a password different from your current password.")
    try:
        request.state.auth_session = await web_auth.change_password(
            config.supabase_url, config.supabase_anon_key, request.state.auth_user, current, new
        )
    except AuthError as exc:
        raise HTTPException(exc.status, str(exc)) from exc
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@app.on_event("startup")
def _warm_cache() -> None:
    """Pull the history in the background as soon as the server comes up.

    Otherwise the first page load after `make dev` pays the full read. Done on a
    thread so startup is not blocked, and failures are logged rather than raised
    -- an unreachable database should not stop the server booting, since the
    error pages explain the problem better than a crash does.
    """
    # A Vercel instance should do only the work needed by its request. Warming
    # the 6,000-row history on every serverless cold start multiplied database
    # traffic and made even /login and /today compete with a multi-page read.
    # Long-lived local development still benefits from warming in the background.
    if os.getenv("VERCEL"):
        return
    _start_cache_warm()


def _start_cache_warm() -> None:
    # Separate from the startup hook so tests can switch it off: a warm thread
    # outlives the test that started it and reads through whatever client a
    # later test has patched in. See tests/conftest.py.
    import threading

    def go():
        try:
            _task_history()
        except Exception as exc:  # noqa: BLE001
            log.warning("cache warm failed (%s); first request will be slower", exc)
        try:
            _pool_all()
        except Exception:  # noqa: BLE001
            pass

    threading.Thread(target=go, daemon=True).start()


def _cached(key: str, build, ttl: float = CACHE_TTL):
    """Read through the cache, and prefer a stale answer to no answer.

    These are reads of data that changes rarely -- the history, the recurrence
    definitions, their sort order. A momentary DNS failure used to turn the
    first request after the TTL lapsed into a 500, on the hottest path there
    is: /api/day goes through _definitions(), so every fifteen minutes one day
    view was one blip away from an error page. Writes are deliberately not
    covered by this; a save that cannot reach the database must still fail.
    """
    now = time.monotonic()
    hit = _cache.get(key)
    if hit:
        if now - hit[0] < ttl:
            return hit[1]
        if now - _refresh_failed.get(key, float("-inf")) < STALE_RETRY:
            return hit[1]                     # backing off a failing refresh
    try:
        value = build()
    except Exception as exc:  # noqa: BLE001
        if hit is None:
            raise                             # nothing to fall back on
        _refresh_failed[key] = now
        log.warning("refresh of %s failed (%s); serving the cached copy", key, exc)
        return hit[1]
    _refresh_failed.pop(key, None)
    _cache[key] = (now, value)
    return value


# Exactly what the pages consume. Whitelisted rather than passed through, so a
# new database column cannot silently start shipping to the browser.
HISTORY_COLS = (
    "id", "day", "list_title", "title", "status", "is_completed", "completed_at",
    "notes", "weight_lbs", "weight_source", "takeout_weight",
)


def _shape(r: dict) -> dict:
    """One database row in the shape the pages consume."""
    rec = {c: r.get(c) for c in HISTORY_COLS}
    rec["day"] = str(rec["day"] or "")[:10]
    rec["is_completed"] = bool(r.get("is_completed"))
    # numeric comes back as a string from PostgREST
    for numeric in ("weight_lbs", "takeout_weight"):
        v = rec[numeric]
        rec[numeric] = None if v is None or v == "" else float(v)
    return rec


def _task_history() -> list[dict]:
    def build():
        rows = [_shape(r) for r in read_rows(load_config(), "task_history")]
        rows.sort(key=lambda r: (r["day"], r["title"]))
        return rows

    return _cached("task_history", build)


def _cache_apply(changed: list[dict]) -> None:
    """Fold a write into the cached history rather than dropping the cache.

    Clearing meant a single checkbox tap cost a full 6,221-row refetch on the
    next page load -- about two seconds, on every interaction. The rows a write
    touches are known, so patch those and leave the rest alone. The cache
    timestamp is preserved so this does not extend the TTL indefinitely.
    """
    hit = _cache.get("task_history")
    if not hit:
        return
    ts, rows = hit
    index = {r["id"]: i for i, r in enumerate(rows) if r.get("id") is not None}
    dirty = False
    for raw in changed:
        rec = _shape(raw)
        pos = index.get(rec["id"])
        if pos is None:
            rows.append(rec)
        else:
            rows[pos] = rec
        dirty = True
    if dirty:
        rows.sort(key=lambda r: (r["day"], r["title"]))
        _cache["task_history"] = (ts, rows)


@app.get("/favicon.svg")
def favicon() -> Response:
    return Response(
        (ASSETS / "stellar.svg").read_text(encoding="utf-8"),
        media_type="image/svg+xml",
        headers={"Cache-Control": "public, max-age=86400"},
    )


# The one definition of the nav. It used to be copied into all five templates,
# which is how /docs ended up linked from the check-in page and nowhere else.
NAV_ITEMS = (
    ("/", "Space"),
    ("/calendar", "Calendar"),
    ("/chat", "Chat"),
    ("/metrics", "Metrics"),
    ("/data", "Activity"),
    ("/pool", "Constellations"),
    ("/tasks", "Settings"),
    ("/docs", "API"),
)

# The shared theme supplies the sidebar palette.
_NAV_CSS = """<style>
:root { --nav-w: 172px; --nav-accent: var(--accent); }
/* `html body` beats the templates' own `html, body { padding: 0 }`, so this
   holds no matter which order the two stylesheets land in. */
html body { padding-left: var(--nav-w); }
/* Stated, not assumed. The templates all set `* { box-sizing: border-box }`,
   but /docs is Swagger UI and does not -- there the 172px width gained its
   padding and border on top, making the column 193px while the body was only
   offset 172, and tucking 21px of the page under it. */
.sidenav, .sidenav * { box-sizing: border-box; }
.sidenav {
  position: fixed; top: 0; bottom: 0; left: 0; width: var(--nav-w); z-index: 20;
  background: var(--surface); border-right: 1px solid var(--rule);
  display: flex; flex-direction: column; gap: 1px;
  padding: 18px 10px; overflow-y: auto;
  /* Stated rather than inherited: on /docs the surrounding page is Swagger UI,
     which sets its own family and root size, and the nav picked both up. */
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 14px; line-height: 1.2;
}
.sidenav .brand {
  font-family: ui-monospace, Menlo, monospace; font-size: .74em;
  letter-spacing: .16em; text-transform: uppercase;
  color: var(--ink-muted); padding: 0 10px 14px;
}
.sidenav a {
  display: block; padding: 9px 10px; border-radius: 7px; font-size: 1em;
  color: var(--ink-muted); text-decoration: none;
  border-left: 2px solid transparent;
}
.sidenav a:hover { background: var(--surface-2); color: var(--ink); }
.sidenav a.here {
  color: var(--ink); font-weight: 600;
  background: var(--surface-2); border-left-color: var(--nav-accent);
}
.sidenav a:focus-visible { outline: 2px solid var(--nav-accent); outline-offset: -2px; }
.sidenav .signout { margin-top: auto; padding-top: 12px; }
.sidenav .signout button {
  width: 100%; padding: 9px 10px; border: 0; border-radius: 7px;
  background: transparent; color: var(--ink-muted); cursor: pointer;
  font: inherit; text-align: left;
}
.sidenav .signout button:hover { background: var(--surface-2); color: var(--ink); }
.sidenav .signout button:focus-visible {
  outline: 2px solid var(--nav-accent); outline-offset: -2px;
}
/* The check-in page is phone-first -- it gets used standing in a bathroom. A
   fixed column would eat a third of that screen, so below this width the nav
   goes back to a scrollable strip across the top. */
@media (max-width: 760px) {
  html body { padding-left: 0; }
  .sidenav {
    position: sticky; top: 0; bottom: auto; width: auto;
    flex-direction: row; gap: 2px; padding: 7px 10px;
    border-right: none; border-bottom: 1px solid var(--rule);
    overflow-x: auto; overflow-y: hidden;
  }
  .sidenav .brand { display: none; }
  .sidenav a {
    white-space: nowrap; padding: 7px 10px;
    border-left: none; border-bottom: 2px solid transparent;
  }
  .sidenav a.here { border-left-color: transparent; border-bottom-color: var(--nav-accent); }
  .sidenav .signout { margin-top: 0; padding-top: 0; }
  .sidenav .signout button { white-space: nowrap; padding: 7px 10px; }
}
@media print { .sidenav { display: none; } html body { padding-left: 0; } }

html.app-booting body > *:not(.sidenav):not(.app-skeleton):not(.space-backdrop):not(.stellar-transition-loader):not(.install-ui) { visibility: hidden; }
html:not(.app-booting) .app-skeleton { display: none; }
.app-skeleton { position: fixed; inset: 0 0 0 var(--nav-w); z-index: 10; }
.app-skeleton .stellar-loading { height: 100%; }
body[data-page=today] .app-skeleton { color: #c4c0d6; }
@media (max-width: 760px) { .app-skeleton { left: 0; } }
</style>"""


# Wrapping fetch beats wiring five templates by hand -- the same reason the nav
# moved here, and it covers a page added later without anyone remembering to.
#
# The class is set from script rather than shipped in the markup on purpose: if
# scripting is off or this throws, nothing is ever hidden. Failing to a visible
# page beats failing to a blank one.
_BOOT_GATE_JS = """<script>
(function () {
  var root = document.documentElement;
  if (!window.fetch) return;                 // no gate we could reliably lift
  root.classList.add('app-booting');

  var inflight = 0, started = false, done = false, quiet, giveup;
  var real = window.fetch;

  function reveal() {
    if (done) return;
    done = true;
    clearTimeout(quiet); clearTimeout(giveup);
    window.fetch = real;
    root.classList.remove('app-booting');
    var sk = document.querySelector('.app-skeleton');
    if (sk) sk.parentNode.removeChild(sk);
  }

  function skeleton() {
    if (done || document.querySelector('.app-skeleton')) return;
    var page = document.body.dataset.page;
    var label = { today: 'Space', data: 'Activity', tasks: 'Settings', docs: 'API' }[page] || 'Stellar';
    var el = document.createElement('div');
    el.className = 'app-skeleton';
    el.setAttribute('role', 'status');
    el.innerHTML = '<div class="stellar-loading"><span class="stellar-spinner" aria-hidden="true"></span>' +
      '<span>Loading ' + label + '…</span></div>';
    var nav = document.querySelector('.sidenav');
    if (nav && getComputedStyle(nav).position !== 'fixed') el.style.top = nav.offsetHeight + 'px';
    document.body.appendChild(el);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', skeleton);
  } else {
    skeleton();
  }

  function settle() {
    if (--inflight > 0) return;
    quiet = setTimeout(reveal, 40);
  }

  window.fetch = function () {
    if (arguments[1] && arguments[1].priority === 'low') return real.apply(this, arguments);
    started = true;
    inflight++;
    clearTimeout(quiet);
    return real.apply(this, arguments).then(
      function (r) { settle(); return r; },
      function (e) { settle(); throw e; }
    );
  };

  /* Only the opening burst gates the page. Once revealed the wrapper takes
     itself off, so the write behind a checkbox tap can never blank the view --
     that interaction was made instant deliberately.

     Both of these are the reason a page cannot get stuck invisible: one for a
     page that never fetches, one for a request that hangs. */
  giveup = setTimeout(reveal, 10000);
  window.addEventListener('load', function () {
    setTimeout(function () { if (!started) reveal(); }, 300);
  });
})();
</script>"""


def _nav_icon(name: str) -> str:
    shapes = {
        "/": '<path d="M11 3c1.2 5 2.5 6.3 7.5 7.5-5 1.2-6.3 2.5-7.5 7.5-1.2-5-2.5-6.3-7.5-7.5C8.5 9.3 9.8 8 11 3Z"/><path d="M20 4v4m-2-2h4M19 18v3m-1.5-1.5h3"/>',
        "/metrics": '<path d="M4 4v16h16M9 15v-4M14 15V6M19 15V9"/>',
        "/chat": '<path d="M20 16a2 2 0 0 1-2 2H9l-5 3V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z"/><path d="M8 10h8m-8 4h5"/>',
        "/calendar": '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-9 2c.7 2.3 1.7 3.3 4 4-2.3.7-3.3 1.7-4 4-.7-2.3-1.7-3.3-4-4 2.3-.7 3.3-1.7 4-4Z"/>',
        "/data": '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
        "/pool": '<path d="M12 3c1.5 6 3 7.5 9 9-6 1.5-7.5 3-9 9-1.5-6-3-7.5-9-9 6-1.5 7.5-3 9-9Z"/>',
        "/tasks": '<path d="M4 6h4m6 0h6M4 12h9m6 0h1M4 18h1m6 0h9"/><circle cx="11" cy="6" r="3"/><circle cx="16" cy="12" r="3"/><circle cx="8" cy="18" r="3"/>',
        "/docs": '<path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"/>',
        "signout": '<path d="M9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M9 12h12m-4-4 4 4-4 4"/>',
        "install": '<path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
    }
    return (
        '<svg class="nav-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" '
        'stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" '
        'aria-hidden="true" focusable="false">' + shapes[name] + '</svg>'
    )


def _nav(active: str) -> str:
    if active in {"/weight", "/wake", "/consistency"}:
        active = "/metrics"
    links = "".join(
        '<a href="{}" title="{}" aria-label="{}"{}>{}<span class="nav-label">{}</span></a>'.format(
            href, label, label, ' class="here" aria-current="page"' if href == active else "", _nav_icon(href),
            label
        )
        for href, label in NAV_ITEMS
    )
    signout = ""
    if load_config().auth_enabled:
        signout = (
            '<form class="signout" action="/auth/logout" method="post">'
            '<button type="submit" aria-label="Sign out" title="Sign out">' + _nav_icon("signout") + '<span class="nav-label">Sign out</span></button>'
            '<p class="signout-status" role="status"></p></form>'
        )
    install = INSTALL_BUTTON.replace('>Install app</button>', '>' + _nav_icon("install") + '<span class="nav-label">Install app</span></button>')
    return (
        '<nav class="sidenav" aria-label="Views">'
        '<div class="sidebar-header"><div class="brand"><img src="/app-assets/stellar.svg" width="24" height="24" alt=""><span class="brand-name">Stellar</span></div>'
        '<button type="button" class="sidebar-collapse" aria-expanded="true" aria-controls="app-nav-links" aria-label="Collapse sidebar" title="Collapse sidebar">'
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/><path class="collapse-chevron" d="m15 9-3 3 3 3"/></svg></button></div>'
        '<div class="mobile-brand"><img src="/app-assets/stellar.svg" width="24" height="24" alt="">Stellar</div>'
        '<button type="button" class="nav-toggle" aria-expanded="false" '
        'aria-controls="app-nav-links" aria-label="Navigation menu">'
        '<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" '
        'stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button>'
        '<div class="nav-scrim" aria-hidden="true"></div>'
        '<div class="nav-links" id="app-nav-links">'
        '<div class="nav-drawer-header"><span>Stellar</span>'
        '<button type="button" class="nav-drawer-close" aria-label="Close menu">'
        '<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" '
        'stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div>'
        + links + signout + '</div>' + install + "</nav>"
    )


@app.get("/docs", include_in_schema=False)
def swagger_docs(tab_frame: bool = False) -> HTMLResponse:
    """FastAPI's API reference, with the app's sidebar on it.

    The stock page is a dead end: nothing on it links back, so the nav's last
    link dropped you out of the app. Rather than open it in a new tab -- which
    only hides the problem -- the generated page is served here with the nav
    injected, and it behaves like every other view.
    """
    from fastapi.openapi.docs import get_swagger_ui_html

    page = get_swagger_ui_html(
        openapi_url=app.openapi_url,
        title="Stellar API",
        swagger_favicon_url="/favicon.svg?v=stellar-1",
    ).body.decode()
    # Swagger UI is a complete document, DOCTYPE included. Prepending to it the
    # way _render does would put the page in quirks mode, so this goes just
    # inside <body> instead.
    if "<body>" not in page:  # pragma: no cover - guards a FastAPI upgrade
        log.warning("swagger html shape changed; serving /docs without the nav")
        return HTMLResponse(page)
    backdrop = '<div class="space-backdrop" aria-hidden="true"></div>'
    return HTMLResponse(document(page, ("" if tab_frame else _nav("/docs")) + _BOOT_GATE_JS + backdrop, _NAV_CSS).replace(
        "<body>", '<body data-page="docs" data-space-theme="true">', 1))


def _render(template: str, boot: dict, active: str = "") -> str:
    import json

    path = TEMPLATES / template
    if not path.exists():
        raise HTTPException(500, f"template missing: {template}")
    html = path.read_text(encoding="utf-8").replace(
        "__BOOTSTRAP__", json.dumps(boot, separators=(",", ":")).replace("<", "\\u003c")
    )
    range_assets = ""
    if template == "today.html" and boot.get("view") in {"3days", "week", "custom"}:
        range_assets = "".join(f'<link rel="preload" as="{kind}" href="{asset}">'
                               for kind, asset in zip(("style", "script"), RANGE_ASSETS))
    html = html.replace("__RANGE_ASSETS__", range_assets)
    # A page whose data is already in the markup has nothing to wait for, and
    # gating it would be strictly worse than not: the gate lifts on the first
    # quiet network, and with no request to wait on that is a timer rather than
    # an event. Such a page paints complete on the first frame.
    gate = "" if template == "today.html" or boot.get("mode") == "inline" or boot.get("embedded") else _BOOT_GATE_JS
    # Injected here rather than in each template: every page goes through this
    # one function, so there is no way to add a view and forget the icon or the
    # nav, or to leave one page's copy of the link list behind when it changes.
    embedded = bool(boot.get("embedded"))
    tab_frame = bool(boot.get("tab_frame"))
    themed = not embedded and template not in {"today.html", "pool.html"}
    backdrop = '<div class="space-backdrop" aria-hidden="true"></div>' if themed else ""
    reminder_assets = ('<link rel="stylesheet" href="/app-assets/notifications.css?v=2">'
                       '<script src="/app-assets/notifications.js?v=3" defer></script>'
                       ) if template in {"pool.html", "tasks.html"} else ""
    attributes = 'data-page="' + (active.strip("/") or "today") + '"'
    if embedded:
        attributes += ' data-embedded="true"'
    if themed:
        attributes += ' data-space-theme="true"'
    return document(html, ("" if embedded or tab_frame else _nav(active)) + gate + backdrop, _NAV_CSS + reminder_assets).replace(
        "<body>", "<body " + attributes + ">", 1
    )


# --------------------------------------------------------------------------- #
# API
# --------------------------------------------------------------------------- #
def _sync_versions() -> dict[str, str]:
    client = _sb()
    try:
        rows = client.table("stellar_sync_versions").select("scope,version").order("scope").execute().data or []
    except PostgrestError:
        rows = client.table("stellar_changes").select("scope,version").order("scope").execute().data or []
    versions = {row["scope"]: str(row["version"]) for row in rows if row["scope"] in {"records", "definitions", "pool", "calendar", "planning", "chat"}}
    if not {"records", "definitions", "pool"} <= versions.keys():
        raise HTTPException(503, "Live sync is not initialized")
    return versions


def _space_validator(response: Response, view: str, start: str, end: str, validator: str | None) -> Response | None:
    """Read revisions before records so a concurrent edit stays detectable."""
    from hashlib import sha256

    try:
        versions = _sync_versions()
    except (PostgrestError, HTTPException):
        return None
    parts = ("space-v1", view, start, end, versions["records"], versions["definitions"])
    etag = '"' + sha256(":".join(parts).encode()).hexdigest() + '"'
    headers = {
        "Cache-Control": "no-store",
        "Vary": "Cookie",
        "X-Stellar-Revisions": json.dumps(versions, separators=(",", ":")),
        "ETag": etag,
    }
    if validator == etag:
        return Response(status_code=304, headers=headers)
    response.headers.update(headers)
    return None


@app.get("/api/changes")
def api_changes(request: Request) -> Response:
    from hashlib import sha256

    versions = _sync_versions()
    body = json.dumps(versions, sort_keys=True, separators=(",", ":"))
    etag = '"' + sha256(body.encode()).hexdigest() + '"'
    headers = {"Cache-Control": "no-store", "ETag": etag, "Vary": "Cookie"}
    return Response(status_code=304, headers=headers) if request.headers.get("if-none-match") == etag else Response(body, media_type="application/json", headers=headers)


def _realtime_publishable_key(key: str) -> bool:
    if key.startswith("sb_publishable_"):
        return True
    try:
        claims = key.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))
        return claims.get("role") == "anon"
    except (IndexError, ValueError, TypeError, AttributeError):
        return False


@app.post("/api/changes/ticket")
def api_realtime_ticket(request: Request, response: Response) -> dict:
    config = load_config()
    user = getattr(request.state, "auth_user", None)
    key = config.supabase_anon_key
    provider = urlsplit(config.supabase_url)
    if not user or not _realtime_publishable_key(key) or provider.scheme not in {"http", "https"}:
        raise HTTPException(503, "Realtime sync unavailable")
    topic = "stellar-sync:" + secrets.token_urlsafe(32)
    lifetime = 15 * 60
    try:
        _sb().rpc("stellar_issue_realtime_ticket", {"p_topic": topic, "p_owner": user.id})
    except PostgrestError:
        raise HTTPException(503, "Realtime sync unavailable") from None
    endpoint = urlunsplit((
        "wss" if provider.scheme == "https" else "ws", provider.netloc,
        provider.path.rstrip("/") + "/realtime/v1/websocket",
        urlencode({"apikey": key, "vsn": "1.0.0"}), "",
    ))
    response.headers.update({"Cache-Control": "no-store", "Vary": "Cookie"})
    return {"url": endpoint, "topic": topic, "expires_in": lifetime}


@app.get("/api/task_history")
def api_task_history(fresh: bool = False) -> list[dict]:
    """The reconciled record. Returned whole -- the client does not page this."""
    if fresh:
        _cache.pop("task_history", None)
        _refresh_failed.pop("task_history", None)
    rows = _task_history()
    definitions = _definitions(fresh=True) if fresh else _definitions()
    by_day: dict[str, list[dict]] = {}
    for row in rows:
        by_day.setdefault(row["day"], []).append(row)
    return [row for day, records in by_day.items() for row in _annotate(records, definitions, day)]


def _task_projection(columns: str, *, title: str | None = None) -> list[dict]:
    """Read a narrow task_history projection without loading the full cache."""
    config = load_config()
    equals = {"title": title} if title is not None else None
    return read_rows(config, "task_history", columns=columns, equals=equals)


@app.get("/api/weights")
def api_weights() -> list[dict]:
    """Per-day weights, taken from task_history rather than weight_log.

    task_history is the reconciled record, so it includes the days that were
    supplied after the overwrite and that weight_log never captured.
    """
    wake_or_weight = [
        r for r in _task_projection("day,weight_lbs", title="Weigh yourself")
        if r.get("weight_lbs") is not None
    ]
    return [{"d": r["day"], "w": round(float(r["weight_lbs"]), 1)} for r in wake_or_weight]


@app.get("/api/wake")
def api_wake() -> list[dict]:
    """Wake-up times parsed out of task_history notes.

    Reuses src.parsers.parse_wake_up rather than re-implementing the regex --
    a second copy here silently returned nothing, having lost the IGNORECASE
    flag that lets it match "Wake-up Time:" as actually written.
    """
    out = []
    for r in _task_projection("day,notes", title=WAKE_TASK):
        if not r.get("notes"):
            continue
        parsed = parse_wake_up(r["notes"])
        if parsed:
            # `w` so the shared chart can read both series without branching;
            # `time` is kept for anything reading this endpoint directly.
            out.append({"d": r["day"], "time": parsed[0], "w": parsed[1]})
    return out


@app.get("/api/consistency")
def api_consistency(fresh: bool = False) -> list[dict]:
    """The fields used by consistency analysis, without notes or metrics.

    Optional and deadline rules use the definition in force on each day.
    Missing optional outcomes remain unreported; required outcomes default to
    incomplete after the deadline unless explicitly cleared.
    """
    defs = _definitions(fresh=True) if fresh else _definitions()
    hidden = _binned_titles(defs)
    live = [d for d in defs if _live(d)]
    by_title = _versions_by_title(live)
    rows = _task_projection("day,list_title,title,is_completed,status")
    # Days are no longer filled in by viewing them, so a day never opened has no
    # rows. Its scheduled tasks are still owed: add them, from the first day a
    # definition starts through today, wherever a row is missing.
    starts = [str(d["starts_on"]) for d in live if d.get("starts_on")]
    if starts:
        have: dict[str, list[dict]] = {}
        for r in rows:
            have.setdefault(str(r["day"])[:10], []).append(r)
        d0, d1 = date.fromisoformat(min(starts)), date.fromisoformat(_today())
        for i in range(max(0, (d1 - d0).days + 1)):
            day = (d0 + timedelta(days=i)).isoformat()
            for v in _scheduled(day, have.get(day, []), live):
                rows.append({"day": day, "list_title": v["list_title"],
                             "title": v["title"], "is_completed": False})
    out = []
    tz = _app_tz()
    for r in rows:
        if r["title"] in hidden:
            continue
        versions = by_title.get(r["title"])
        day = str(r["day"])[:10]
        definition = _version_on(versions, day) if versions else {}
        annotated = _annotated_record(r, definition, day, tz)
        out.append({**r, "optional": annotated["optional"], "report_due_at": annotated["report_due_at"], "report_state": annotated["report_state"]})
    return out


@app.post("/api/refresh")
def api_refresh() -> dict:
    """Drop the cache so the next read hits Supabase.

    Writes patch the cache in place rather than clearing it; this is the escape
    hatch for when the database changed underneath us.
    """
    _cache.clear()
    _refresh_failed.clear()
    return {"ok": True}


# --------------------------------------------------------------------------- #
# Writes
#
# Everything below mutates task_history. Bounded on purpose: only that table,
# only rows for a given day, and only the fields a daily check-in touches.
# --------------------------------------------------------------------------- #
DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TIME_RE = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")

# A weigh-in outside this range is a typo, not a reading. Refuse rather than
# write a number that would wreck the chart and need reconciling later.
WEIGHT_MIN, WEIGHT_MAX = 50.0, 500.0
WEIGHT_GAIN_WARNING = 20.0
WEIGHT_LOSS_RATIO_WARNING = 0.5


def _sb():
    # The local PostgREST shim, not the `supabase` SDK: importing that SDK costs
    # ~680ms, and being a lazy import only moved the cost onto the first request
    # that touches the database. See src/postgrest.py.
    from .postgrest import create_client

    config = load_config()
    if not config.supabase_url or not config.supabase_key:
        raise HTTPException(500, "SUPABASE_URL and a key are required in .env.")
    return create_client(config.supabase_url, config.supabase_key)


def _check_day(day: str) -> str:
    if not DAY_RE.match(day or ""):
        raise HTTPException(400, f"day must be YYYY-MM-DD, got {day!r}")
    return day


# Everything before this is the reconciled historical record. It took a long
# recovery to get right and nothing in a daily check-in has any business
# touching it, so writes to earlier days are refused outright.
#
# 2026-07-31 rather than 08-01: the app went live on the 31st Pacific, so that
# day is one the user records normally rather than part of the frozen history.
#
# Temporary by intent -- lift it deliberately when back-editing is wanted, not
# by accident. Reads are unaffected; the calendar still shows all of history.
WRITE_FLOOR = date(2026, 7, 31)


def _check_writable(day: str) -> str:
    _check_day(day)
    if date.fromisoformat(day) < WRITE_FLOOR:
        raise HTTPException(
            403,
            f"writes to {day} are disabled: everything before "
            f"{WRITE_FLOOR.isoformat()} is the reconciled history and is read-only.",
        )
    return day


def _day_rows(client, day: str) -> list[dict]:
    return (
        client.table("task_history").select("*").eq("day", day).execute().data or []
    )


def _weight_warning(lbs: float, previous: dict | None) -> str | None:
    """Describe an extreme change while allowing unusual real measurements."""
    if not previous or previous.get("weight_lbs") in (None, ""):
        return None
    prior = float(previous["weight_lbs"])
    prior_day = str(previous.get("day") or "the previous entry")[:10]
    change = lbs - prior
    if change > WEIGHT_GAIN_WARNING:
        return (
            f"Saved, but double-check: {lbs:.1f} lbs is {change:.1f} lbs above "
            f"your previous {prior:.1f} lbs on {prior_day}."
        )
    if lbs < prior * WEIGHT_LOSS_RATIO_WARNING:
        return (
            f"Saved, but double-check: {lbs:.1f} lbs is less than half your "
            f"previous {prior:.1f} lbs on {prior_day}."
        )
    return None


def _missing_recurrences(
    day: str, rows: list[dict], defs: list[dict] | None = None
) -> list[dict]:
    """Which recurrence definitions due on `day` have no row in `rows` yet.

    Shared deliberately. api_ensure_day fills the gap; api_day reports whether
    there is one so the page can skip the call. Two copies of this rule would
    eventually disagree, and the failure would be silent -- a day rendering one
    task short, with nothing raising. `defs` lets a caller that has just read
    the definitions pass them in rather than read them twice.
    """
    due = [
        d for d in (_recurring_defs() if defs is None else defs)
        if (not d.get("starts_on") or d["starts_on"] <= day)
        and (not d.get("ends_on") or d["ends_on"] >= day)
    ]
    present = {(r["list_title"], r["title"]) for r in rows}
    return [d for d in due if (d["list_title"], d["title"]) not in present]


@app.post("/api/day/{day}/ensure")
def api_ensure_day(day: str) -> dict:
    """Materialise a day's recurring occurrences if they don't exist yet.

    This is what replaces Google's recurrence. Insert-only: rows that already
    exist are left exactly as they are, so calling it repeatedly is harmless and
    can never clobber a completion or a weight already recorded.
    """
    _check_writable(day)

    # Always inspect only this day. On a long-lived local process the full
    # history cache made this shortcut cheap, but on Vercel it forced each cold
    # instance to download thousands of rows just to answer whether today's
    # handful already exists.
    client = _sb()
    rows = _day_rows(client, day)
    existing = {(r["list_title"], r["title"]) for r in rows}
    wanted = _missing_recurrences(day, rows)
    if wanted:
        created = client.table("task_history").insert([
            {
                "day": day,
                "list_title": d["list_title"],
                "title": d["title"],
                "status": "needsAction",
                "is_completed": False,
            }
            for d in wanted
        ]).execute()
        _cache_apply(created.data or [])
    return {"day": day, "created": [d["title"] for d in wanted],
            "already_present": len(existing)}


@app.post("/api/ensure_range")
def api_ensure_range(start: str, end: str) -> dict:
    """Materialise every day in [start, end]. Insert-only, same as the single-day form.

    Deliberately not run automatically over the future: a pre-created row for a
    day that has not happened yet reads as an incomplete task, which is how the
    calendar ends up showing a wall of false misses. Today materialises itself on
    page load; use this to fill a gap.
    """
    _check_writable(start)
    _check_writable(end)
    d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    if d1 < d0:
        raise HTTPException(400, "end is before start")
    if (d1 - d0).days > 366:
        raise HTTPException(400, "range longer than 366 days; narrow it")

    created: dict[str, list[str]] = {}
    for i in range((d1 - d0).days + 1):
        day = (d0 + timedelta(days=i)).isoformat()
        result = api_ensure_day(day)
        if result["created"]:
            created[day] = result["created"]
    return {"start": start, "end": end, "days_touched": len(created), "created": created}


def _measurement_titles() -> set[str]:
    config = load_config()
    return {config.weight_task_title, config.wake_up_task_title, WAKE_TASK}


def _definitions_order_key(d: dict, measurements: set[str]) -> tuple:
    """Where a definition sits on the Today page.

    An explicit sort_order -- set by dragging -- wins. Until one is set the
    definitions share sort_order 0 and fall back to the default: measurements,
    then required tasks, then optional ones, each group in the order the
    definitions were created.
    """
    return (
        d.get("sort_order") or 0,
        0 if d["title"] in measurements else (2 if d.get("optional") else 1),
        d.get("created_at") or "",
        d.get("id") or 0,
    )


def _definitions(fresh: bool = False) -> list[dict]:
    """Every recurrence definition, active or not, in the order the page lists them.

    One read serves both the order and materialising; there used to be two
    caches of this one 8-row table, and two queries on a cold instance.

    `fresh` reads it live. The visible day asks for that because the order is
    now editable: a cache per server instance would show a new order on one
    device and the old one on another for up to fifteen minutes. The read is a
    handful of rows from a database in the same region, and a failure falls
    back to whatever this instance last had.
    """
    def build():
        rows = _sb().table("recurring_tasks").select("*").execute().data or []
        measurements = _measurement_titles()
        return sorted(rows, key=lambda d: _definitions_order_key(d, measurements))

    if fresh:
        try:
            defs = build()
        except Exception as exc:  # noqa: BLE001
            if _cache.get("definitions") is None:
                raise
            log.warning("live read of definitions failed (%s); using the cached copy", exc)
            return _cache["definitions"][1]
        _cache["definitions"] = (time.monotonic(), defs)
        _refresh_failed.pop("definitions", None)
        return defs
    return _cached("definitions", build)


def _app_tz():
    """The timezone days are bucketed in -- the one /today uses for 'today'."""
    from zoneinfo import ZoneInfo

    from .timezones import resolve_timezone

    return ZoneInfo(resolve_timezone(load_config(), allow_google=False))


def _deadline_at(day: str, minutes: int | None, tz) -> str | None:
    """The instant a deadline falls, as UTC ISO; minutes past 1440 reach into the next day.

    Built from a local wall-clock time rather than by adding minutes to
    midnight, so a deadline on a daylight-saving changeover lands on the clock
    time it says.
    """
    if minutes is None:
        return None
    local = (datetime.combine(date.fromisoformat(day), datetime.min.time())
             + timedelta(minutes=int(minutes)))
    return local.replace(tzinfo=tz).astimezone(timezone.utc).isoformat()


# --------------------------------------------------------------------------- #
# Versions
#
# A task is a series of definition rows. Changing it from a day ends the row in
# force the day before and starts a new one, so a past day is always judged by
# the settings it actually had. Rows of one series share series_id; a null
# series_id means the row's own id (every row from before versioning).
# --------------------------------------------------------------------------- #
def _sid(d: dict) -> int:
    return d.get("series_id") or d["id"]


def _live(d: dict) -> bool:
    return not d.get("deleted_at")


def _covers(d: dict, day: str) -> bool:
    return ((not d.get("starts_on") or str(d["starts_on"]) <= day)
            and (not d.get("ends_on") or str(d["ends_on"]) >= day))


def _by_start(versions: list[dict]) -> list[dict]:
    return sorted(versions, key=lambda v: (str(v.get("starts_on") or ""), v["id"]))


def _version_on(versions: list[dict], day: str) -> dict:
    """The version that governs `day`.

    The one whose range covers it. A day before the first version -- history
    from before the task was defined -- takes the first; a day after a stop or
    in a gap takes the latest version that had started.
    """
    versions = _by_start(versions)
    covering = [v for v in versions if _covers(v, day)]
    if covering:
        return covering[-1]
    started = [v for v in versions if not v.get("starts_on") or str(v["starts_on"]) <= day]
    return started[-1] if started else versions[0]


def _series(defs: list[dict]) -> dict[int, list[dict]]:
    out: dict[int, list[dict]] = {}
    for d in defs:
        out.setdefault(_sid(d), []).append(d)
    return {k: _by_start(v) for k, v in out.items()}


def _versions_by_title(defs: list[dict]) -> dict[str, list[dict]]:
    """Title -> every version that carried it. Rows in task_history name a title."""
    out: dict[str, list[dict]] = {}
    for d in defs:
        out.setdefault(d["title"], []).append(d)
    return out


def _binned_titles(defs: list[dict]) -> set[str]:
    """Titles that belong only to tasks in the bin: hidden from every view."""
    live = {d["title"] for d in defs if _live(d)}
    return {d["title"] for d in defs if not _live(d)} - live


def _today() -> str:
    return datetime.now(_app_tz()).date().isoformat()


def _current_series(defs: list[dict], today: str | None = None) -> list[tuple[int, list[dict], dict]]:
    """Live active tasks as (series id, versions, version in force today), in page order."""
    today = today or _today()
    measurements = _measurement_titles()
    out = []
    for sid, versions in _series(defs).items():
        if not all(_live(v) for v in versions) or not any(v.get("active") for v in versions):
            continue
        out.append((sid, versions, _version_on(versions, today)))
    out.sort(key=lambda s: _definitions_order_key(s[2], measurements))
    return out


def _optional_ranges(versions: list[dict]) -> list[list[str | None]]:
    """The day ranges in which this title was optional, as _version_on reads them."""
    versions = _by_start(versions)
    out = []
    for i, v in enumerate(versions):
        if not v.get("optional"):
            continue
        start = None if i == 0 else str(v["starts_on"])
        end = None
        if i + 1 < len(versions):
            nxt = date.fromisoformat(str(versions[i + 1]["starts_on"]))
            end = (nxt - timedelta(days=1)).isoformat()
        out.append([start, end])
    return out


def _annotated_record(row: dict, definition: dict, day: str, tz) -> dict:
    optional = bool(definition.get("optional"))
    deadline = definition.get("deadline_minutes")
    due = _deadline_at(day, deadline if deadline is not None else 1440, tz)
    if row.get("is_completed"):
        state = "done"
    elif row.get("status") in {"incomplete", "unreported", "unknown"}:
        state = row["status"]
    elif not optional and due and datetime.now(timezone.utc) >= datetime.fromisoformat(due):
        state = "incomplete"
    else:
        state = "unreported"
    return {**row, "series_id": definition.get("series_id") or definition.get("id"), "optional": optional, "deadline_at": _deadline_at(day, deadline, tz),
            "report_due_at": due, "report_state": state}


def _annotate(rows: list[dict], defs: list[dict], day: str) -> list[dict]:
    by_title = _versions_by_title(defs)
    tz = _app_tz()
    return [_annotated_record(row, _version_on(by_title[row["title"]], day)
                             if row["title"] in by_title else {}, day, tz) for row in rows]


def _scheduled(day: str, rows: list[dict], live: list[dict]) -> list[dict]:
    """Placeholders for every task due on `day` that has no row yet.

    A day shows what is scheduled without anything being written: a row is made
    only when something is recorded. id is None and `virtual` marks them; to the
    pages they are an unticked task.
    """
    present = {(r["list_title"], r["title"]) for r in rows}
    out, seen = [], set()
    for d in live:
        key = (d["list_title"], d["title"])
        if not d.get("active") or key in present or key in seen or not _covers(d, day):
            continue
        seen.add(key)
        out.append({"id": None, "virtual": True, "day": day, "list_title": d["list_title"],
                    "title": d["title"], "status": "needsAction", "is_completed": False, "completed_at": None,
                    "notes": None, "weight_lbs": None, "weight_source": None,
                    "takeout_weight": None})
    return out


def _check_not_future(day: str) -> None:
    if day > _today():
        raise HTTPException(400, f"{day} hasn't happened yet")


def _materialize(day: str, title: str) -> dict:
    """The row for one task on one day, made if it doesn't exist yet. Only that one."""
    client = _sb()
    rows = [r for r in _day_rows(client, day) if r["title"] == title]
    if rows:
        return rows[0]
    live = [d for d in _definitions(fresh=True) if _live(d)]
    due = next((d for d in _scheduled(day, [], live) if d["title"] == title), None)
    if due is None:
        raise HTTPException(404, f"{title!r} isn't scheduled on {day}")
    try:
        created = client.table("task_history").insert({
            "day": day, "list_title": due["list_title"], "title": title,
            "status": "needsAction", "is_completed": False,
        }).execute().data or []
    except PostgrestError as exc:
        if exc.code == "23505":
            # Another device can materialize this scheduled task first.
            existing = next((r for r in _day_rows(client, day)
                             if r["title"] == title and r["list_title"] == due["list_title"]), None)
            if existing is not None:
                return existing
        raise
    if not created:
        raise HTTPException(500, "insert returned nothing")
    _cache_apply(created)
    return created[0]


def _recurring_defs() -> list[dict]:
    """Active, live recurrence definitions -- what can be due -- in page order."""
    return [d for d in _definitions() if d.get("active") and _live(d)]


@app.get("/api/day/{day}")
def api_day(day: str, response: Response, fresh: bool = False, with_revisions: bool = False,
            if_none_match: Annotated[str | None, Header()] = None) -> list[dict]:
    """A day's tasks, ordered as the check-in page shows them.

    Background prefetches use the cached history, but the day actually visible
    in the browser asks for ``fresh=true`` and performs one small day-scoped
    query. Vercel may route consecutive requests to different warm instances,
    whose process-local history caches cannot be kept coherent with each other.
    A live visible-day read prevents those caches from making completed tasks
    or measurements appear to move backwards after a refresh.
    """
    _check_day(day)
    if with_revisions:
        unchanged = _space_validator(response, "day", day, day, if_none_match)
        if unchanged is not None:
            return unchanged
    defs = _definitions(fresh=True)
    live = [d for d in defs if _live(d)]
    hidden = _binned_titles(defs)
    position: dict[str, int] = {}
    for i, d in enumerate(live):
        position.setdefault(d["title"], i)
    # Always one live, day-scoped query. Answering from the full-history cache
    # was cheap on a warm instance but wrong across instances -- each holds its
    # own copy, up to fifteen minutes old, so a prefetched day could paint stale
    # and then flip when the live read landed -- and on a cold one it meant
    # downloading every row to return eight. `fresh` is kept for old clients.
    response.headers["Cache-Control"] = "no-store"
    rows = [_shape(r) for r in _day_rows(_sb(), day)]
    rows = [r for r in rows if r["title"] not in hidden]
    rows = rows + _scheduled(day, rows, live)
    rows.sort(key=lambda r: (position.get(r["title"], len(position)), r["title"]))
    rows = _annotate(rows, live, day)

    # Whether this day still needs materialising, so the page can skip the
    # ensure POST when it does not -- which is almost always. Free: the
    # definitions are process-cached and the rows are already in hand.
    #
    # A header rather than a field, because this endpoint returns a bare list
    # and several pages consume that shape. Emitted only when the answer is
    # known: with no definitions loaded the honest answer is "no idea", and a
    # missing header leaves the page doing what it does today.
    try:
        active = [d for d in live if d.get("active")]
        if active:
            missing = _missing_recurrences(day, rows, active)
            response.headers["X-Day-Complete"] = "0" if missing else "1"
    except Exception as exc:  # noqa: BLE001
        # Never fail a day read over an optimisation. No header, no skip.
        log.warning("completeness check failed for %s (%s)", day, exc)

    return rows


RANGE_MAX_DAYS = 62


@app.get("/api/range")
def api_range(start: str, end: str, response: Response, with_revisions: bool = False,
              if_none_match: Annotated[str | None, Header()] = None) -> dict:
    """Every day from start to end inclusive, each as /api/day would return it.

    Read the month's worth of rows together, paging only if it exceeds the
    database response limit. Days with no records still list scheduled tasks.
    """
    _check_day(start)
    _check_day(end)
    d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    if d1 < d0:
        raise HTTPException(400, "end is before start")
    if (d1 - d0).days >= RANGE_MAX_DAYS:
        raise HTTPException(400, f"at most {RANGE_MAX_DAYS} days at a time")
    response.headers["Cache-Control"] = "no-store"
    if with_revisions:
        unchanged = _space_validator(response, "range", start, end, if_none_match)
        if unchanged is not None:
            return unchanged

    defs = _definitions(fresh=True)
    live = [d for d in defs if _live(d)]
    hidden = _binned_titles(defs)
    position: dict[str, int] = {}
    for i, d in enumerate(live):
        position.setdefault(d["title"], i)

    client = _sb()
    page_size = 1000
    cursor = None
    by_day: dict[str, list[dict]] = {}
    while True:
        query = (client.table("task_history").select(",".join(HISTORY_COLS))
                 .filter("day", "gte", start).filter("day", "lte", end)
                 .order("id").limit(page_size))
        if cursor is not None:
            query = query.filter("id", "gt", cursor)
        page = query.execute().data or []
        for row in page:
            rec = _shape(row)
            if rec["title"] not in hidden:
                by_day.setdefault(rec["day"], []).append(rec)
        if len(page) < page_size:
            break
        cursor = page[-1]["id"]

    days = {}
    for i in range((d1 - d0).days + 1):
        day = (d0 + timedelta(days=i)).isoformat()
        rows = by_day.get(day, [])
        rows = rows + _scheduled(day, rows, live)
        rows.sort(key=lambda r: (position.get(r["title"], len(position)), r["title"]))
        days[day] = _annotate(rows, live, day)
    return {"start": start, "end": end, "today": _today(), "floor": WRITE_FLOOR.isoformat(),
            "days": days, "order": list(position)}


@app.post("/api/day/{day}/check")
def api_check(day: str, title: str, done: bool) -> dict:
    """Tick or untick a task on a day, making its row first if it has none.

    The page addresses a scheduled task by title, since it has no row -- and so
    no id -- until something is recorded. Not for a day that hasn't happened.
    """
    _check_writable(day)
    _check_not_future(day)
    row = _materialize(day, title)
    res = _sb().table("task_history").update({
        "is_completed": done,
        "status": "completed" if done else "needsAction",
        "completed_at": datetime.now(timezone.utc).isoformat() if done else None,
    }).eq("id", row["id"]).execute()
    _cache_apply(res.data or [])
    return res.data[0] if res.data else row


TaskReportState = Literal["done", "incomplete", "unreported", "unknown"]


class TaskReport(BaseModel):
    title: str
    state: TaskReportState
    expected_state: TaskReportState | None = None


def _recorded_report_state(row: dict) -> TaskReportState:
    if row.get("is_completed"):
        return "done"
    status = row.get("status")
    return status if status in {"incomplete", "unknown"} else "unreported"


@app.post("/api/day/{day}/report")
def api_report(day: str, body: TaskReport) -> dict:
    _check_writable(day)
    _check_not_future(day)
    if not body.title.strip() or len(body.title) > 200:
        raise HTTPException(400, "title must contain between 1 and 200 characters")
    row = _materialize(day, body.title)
    client = _sb()
    done = body.state == "done"
    status = "completed" if done else body.state

    def matches(record):
        return (bool(record.get("is_completed")) == done and record.get("status") == status
                and (done or record.get("completed_at") is None))

    # A repeated outcome returns the existing row without touching its timestamp
    # or firing the records revision trigger.
    if matches(row):
        return _annotate([row], _definitions(), day)[0]
    stale = "This task changed on another device. Check its current status and try again."
    if body.expected_state is not None and _recorded_report_state(row) != body.expected_state:
        raise HTTPException(409, stale)

    query = client.table("task_history").update({
        "is_completed": done,
        "status": status,
        "completed_at": (row.get("completed_at") if row.get("is_completed") else datetime.now(timezone.utc).isoformat()) if done else None,
    }).eq("id", row["id"])
    # Guard the write as well as the initial read so simultaneous requests
    # cannot both stamp a completion or overwrite a newer conflicting report.
    for field in ("is_completed", "status", "completed_at"):
        value = row.get(field)
        query = query.filter(field, "is", "null") if value is None else query.eq(field, value)
    result = query.execute().data or []
    if result:
        _cache_apply(result)
        return _annotate(result, _definitions(), day)[0]
    current = next((r for r in _day_rows(client, day) if r["id"] == row["id"]), None)
    if current is None:
        raise HTTPException(404, "task record could not be updated")
    if matches(current):
        return _annotate([current], _definitions(), day)[0]
    raise HTTPException(409, stale)


class TaskOrderBody(BaseModel):
    titles: list[str]
    preserve_unlisted: bool = False


@app.post("/api/task_order")
def api_task_order(body: TaskOrderBody) -> dict:
    """Save the order the Today page lists tasks in, measurements included.

    The page sends the titles in the order it shows them. Titles that are not
    active definitions are ignored -- an old day can show tasks that no longer
    run -- and any active one the page did not send keeps its relative place
    after the ones it did. Space can preserve their exact slots when reordering
    a date range that only shows some of the tasks.

    This writes recurring_tasks.sort_order, the definitions' display order. It
    touches no history, so the write floor does not apply. Only rows whose
    position actually changed are written.
    """
    if len(set(body.titles)) != len(body.titles):
        raise HTTPException(400, "a task is listed twice")
    current = _current_series(_definitions(fresh=True))
    by_title = {cur["title"]: versions for _sid_, versions, cur in current}
    if len(by_title) != len(current):
        raise HTTPException(409, "two tasks share a title; order by title is ambiguous")
    listed = [title for title in body.titles if title in by_title]
    if not listed:
        raise HTTPException(400, "none of these titles is an active task")
    listed_set = set(listed)
    current_order = list(by_title)
    if body.preserve_unlisted:
        reordered = iter(listed)
        order = [next(reordered) if title in listed_set else title for title in current_order]
    else:
        order = listed + [title for title in current_order if title not in listed_set]

    changed = sum(_set_position(by_title[title], position)
                  for position, title in enumerate(order, 1))
    _cache.pop("definitions", None)
    return {"order": order, "changed": changed}


def _set_position(versions: list[dict], position: int) -> int:
    """Give every version of one task the same sort_order. Returns rows written."""
    client = _sb()
    written = 0
    for v in versions:
        if v.get("sort_order") != position:
            client.table("recurring_tasks").update({"sort_order": position}).eq(
                "id", v["id"]).execute()
            written += 1
    return written


class TaskChange(BaseModel):
    optional: bool | None = None
    deadline_minutes: int | None = None
    title: str | None = None
    # The first day the change applies to; today if left out.
    from_day: str | None = None
    # Change every day instead, past included. Not for a rename: that would
    # rewrite the names in the reconciled history.
    all_days: bool = False


class NewTask(BaseModel):
    title: str
    optional: bool = False
    deadline_minutes: int | None = None
    starts_on: str | None = None


class StopTask(BaseModel):
    last_day: str | None = None


def _require_versioning(defs: list[dict]) -> None:
    if defs and not all("series_id" in d and "deleted_at" in d for d in defs):
        raise HTTPException(
            409, "run sql/migrations/2026-10-13_versioned_definitions.sql first")


def _clean_title(raw: str) -> str:
    title = " ".join((raw or "").split())
    if not title:
        raise HTTPException(400, "a task needs a name")
    if len(title) > 200:
        raise HTTPException(400, "name longer than 200 characters")
    return title


def _title_taken(defs: list[dict], title: str, except_sid: int | None = None) -> bool:
    """Is this name used by another task that is still in use (not binned)?"""
    folded = title.casefold()
    for sid, versions, cur in _current_series(defs):
        if sid != except_sid and cur["title"].casefold() == folded:
            return True
    return folded in {m.casefold() for m in _measurement_titles()}


def _check_deadline(minutes: int | None) -> None:
    if minutes is not None and not 0 <= minutes <= 2879:
        raise HTTPException(400, "deadline must be between 00:00 and 23:59 the next day")


def _get_series(defs: list[dict], sid: int) -> list[dict]:
    versions = _series(defs).get(sid)
    if not versions:
        raise HTTPException(404, f"no task {sid}")
    return versions


def _freeze_order(defs: list[dict]) -> None:
    """Pin every task to its current position.

    The default order puts optional tasks last, so flipping one to optional
    would move it -- unless the order is already explicit. Writing the current
    positions first means the flip changes the colour and nothing else.
    """
    for position, (_sid_, versions, _cur) in enumerate(_current_series(defs), 1):
        _set_position(versions, position)


VERSION_FIELDS = ("list_title", "title", "active", "sort_order", "optional",
                  "deadline_minutes", "created_at")


@app.post("/api/series/{sid}")
def api_change_task(sid: int, body: TaskChange) -> dict:
    """Change a task's optional flag, deadline or name, from a day onward.

    From a day (today by default) the version in force ends the day before and
    a new one starts, so earlier days keep the settings they had. On a day the
    current version already starts, it is edited in place -- changing your mind
    twice in one day leaves one version, not two. all_days edits every version
    instead. A rename also renames that task's rows from the same day on, so
    the day it takes effect does not show the task twice.
    """
    sent = body.model_fields_set - {"from_day", "all_days"}
    if not sent:
        raise HTTPException(400, "nothing to change")
    if "optional" in sent and body.optional is None:
        raise HTTPException(400, "optional must be true or false")
    _check_deadline(body.deadline_minutes)

    defs = _definitions(fresh=True)
    _require_versioning(defs)
    versions = _get_series(defs, sid)
    if not all(_live(v) for v in versions):
        raise HTTPException(409, "restore it from the bin first")
    current = _version_on(versions, _today())

    changes = {k: getattr(body, k) for k in sent}
    if "title" in changes:
        if current["title"] in _measurement_titles():
            raise HTTPException(400, "the measurement tasks can't be renamed")
        if body.all_days:
            raise HTTPException(
                400, "a rename can't apply to past days: that would rewrite the names "
                     "in the recorded history. It applies from a day onward.")
        changes["title"] = _clean_title(body.title or "")
        if _title_taken(defs, changes["title"], except_sid=sid):
            raise HTTPException(409, f"another task is already called {changes['title']!r}")

    if "optional" in changes and bool(current.get("optional")) != changes["optional"]:
        if any(not d.get("sort_order") for d in defs if _live(d) and d.get("active")):
            _freeze_order(defs)
            defs = _definitions(fresh=True)
            versions = _get_series(defs, sid)

    client = _sb()
    if body.all_days:
        for v in versions:
            client.table("recurring_tasks").update(changes).eq("id", v["id"]).execute()
        _cache.pop("definitions", None)
        return _task_summary(_get_series(_definitions(fresh=True), sid))

    day = _check_writable(body.from_day or _today())
    target = next((v for v in reversed(versions) if _covers(v, day)), None)
    if target is None:
        raise HTTPException(400, f"this task isn't scheduled on {day}")

    if str(target.get("starts_on") or "") == day:
        client.table("recurring_tasks").update(changes).eq("id", target["id"]).execute()
    else:
        before = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
        new = {k: target.get(k) for k in VERSION_FIELDS}
        new.update(changes)
        new.update({"series_id": sid, "starts_on": day, "ends_on": target.get("ends_on")})
        client.table("recurring_tasks").update({"ends_on": before}).eq("id", target["id"]).execute()
        try:
            client.table("recurring_tasks").insert(new).execute()
        except Exception:
            # Put the old version back as it was rather than leave a gap.
            client.table("recurring_tasks").update({"ends_on": target.get("ends_on")}).eq(
                "id", target["id"]).execute()
            raise

    if "title" in changes and changes["title"] != target["title"]:
        renamed = (client.table("task_history").update({"title": changes["title"]})
                   .eq("title", target["title"]).eq("list_title", target["list_title"])
                   .filter("day", "gte", day).execute().data or [])
        _cache_apply(renamed)

    _cache.pop("definitions", None)
    return _task_summary(_get_series(_definitions(fresh=True), sid))


def _task_summary(versions: list[dict]) -> dict:
    cur = _version_on(versions, _today())
    last = versions[-1]
    return {
        "id": _sid(cur),
        "title": cur["title"],
        "optional": bool(cur.get("optional")),
        "deadline_minutes": cur.get("deadline_minutes"),
        "starts_on": str(versions[0].get("starts_on") or "") or None,
        "ends_on": str(last.get("ends_on") or "") or None,
        "binned": not all(_live(v) for v in versions),
        "measurement": cur["title"] in _measurement_titles(),
        "versions": len(versions),
    }


@app.post("/api/series")
def api_add_task(body: NewTask) -> dict:
    """Add a daily task. It goes to the end of the order and starts today unless told otherwise."""
    defs = _definitions(fresh=True)
    _require_versioning(defs)
    title = _clean_title(body.title)
    if _title_taken(defs, title):
        raise HTTPException(409, f"a task is already called {title!r}")
    return _insert_task(body, defs, title)


STARTER_TASKS = {
    "wake-up": {"title": WAKE_TASK, "description": "Log your wake-up time and see it in Metrics."},
    "walk": {"title": "Take a Walk", "description": "Make time to get outside."},
    "read": {"title": "Read", "description": "Make time for a few pages."},
    "stretch": {"title": "Stretch", "description": "Take a short break to stretch."},
}


@app.post("/api/starter_tasks/{key}")
def api_add_starter_task(key: str) -> dict:
    """Add a starter as a daily task, reusing a matching live series on retry."""
    starter = STARTER_TASKS.get(key)
    if starter is None:
        raise HTTPException(404, "Starter task not found")
    title = starter["title"]
    defs = _definitions(fresh=True)
    _require_versioning(defs)
    archived = None
    today = _today()
    for versions in _series(defs).values():
        if not any(v.get("active") for v in versions):
            continue
        if _version_on(versions, today)["title"].casefold() != title.casefold():
            continue
        existing = _task_summary(versions)
        if existing["binned"]:
            archived = f"Restore {existing['title']} from the bin in Settings."
        elif existing["ends_on"] and existing["ends_on"] < today:
            archived = f"Resume {existing['title']} under archived tasks in Settings."
        else:
            return existing
    if archived:
        raise HTTPException(409, archived)
    return _insert_task(NewTask(title=title), defs, title)


def _insert_task(body: NewTask, defs: list[dict], title: str) -> dict:
    _check_deadline(body.deadline_minutes)
    starts = _check_writable(body.starts_on or _today())

    current = _current_series(defs)
    explicit = [cur.get("sort_order") or 0 for _s, _v, cur in current]
    sort_order = (max(explicit) + 1) if any(explicit) else 0

    created = _sb().table("recurring_tasks").insert({
        "list_title": "Daily", "title": title, "active": True,
        "sort_order": sort_order, "starts_on": starts,
        "optional": body.optional, "deadline_minutes": body.deadline_minutes,
    }).execute().data or []
    _cache.pop("definitions", None)
    if not created:
        raise HTTPException(500, "insert returned nothing")
    return _task_summary([created[0]])


def _titles_of(versions: list[dict]) -> set[tuple[str, str]]:
    return {(v["list_title"], v["title"]) for v in versions}


def _rows_carrying_data(rows: list[dict]) -> list[dict]:
    return [r for r in rows if r.get("is_completed") or r.get("weight_lbs") is not None
            or r.get("takeout_weight") is not None or (r.get("notes") or "").strip()]


@app.post("/api/series/{sid}/stop")
def api_stop_task(sid: int, body: StopTask) -> dict:
    """Stop a task after a last day. Its history stays.

    The blank rows already made for days after it -- a task is materialised a
    day at a time, sometimes ahead -- are removed, or they would read as misses.
    Refused if any of those days has something recorded on it.
    """
    defs = _definitions(fresh=True)
    _require_versioning(defs)
    versions = _get_series(defs, sid)
    last_day = body.last_day or _today()
    _check_day(last_day)
    after = (date.fromisoformat(last_day) + timedelta(days=1)).isoformat()
    _check_writable(after)
    first = str(versions[0].get("starts_on") or "")
    if first and last_day < first:
        raise HTTPException(400, "it hasn't started by then; move it to the bin instead")

    client = _sb()
    doomed = []
    for list_title, title in _titles_of(versions):
        doomed += (client.table("task_history").select("*").eq("title", title)
                   .eq("list_title", list_title).filter("day", "gte", after).execute().data or [])
    kept = _rows_carrying_data(doomed)
    if kept:
        days = ", ".join(sorted({str(r["day"])[:10] for r in kept}))
        raise HTTPException(409, f"it has something recorded after {last_day} ({days}); "
                                 "pick a later last day")

    for v in versions:
        start = str(v.get("starts_on") or "")
        if start and start > last_day:
            client.table("recurring_tasks").delete().eq("id", v["id"]).execute()
        elif not v.get("ends_on") or str(v["ends_on"]) > last_day:
            client.table("recurring_tasks").update({"ends_on": last_day}).eq("id", v["id"]).execute()
    for r in doomed:
        client.table("task_history").delete().eq("id", r["id"]).execute()
    _cache.pop("definitions", None)
    _cache.pop("task_history", None)
    return {**_task_summary(_get_series(_definitions(fresh=True), sid)),
            "blank_rows_removed": len(doomed)}


@app.post("/api/series/{sid}/resume")
def api_resume_task(sid: int) -> dict:
    """Undo a stop: the latest version runs on again with no end."""
    defs = _definitions(fresh=True)
    _require_versioning(defs)
    versions = _get_series(defs, sid)
    _sb().table("recurring_tasks").update({"ends_on": None}).eq("id", versions[-1]["id"]).execute()
    _cache.pop("definitions", None)
    return _task_summary(_get_series(_definitions(fresh=True), sid))


def _set_binned(sid: int, binned: bool) -> dict:
    defs = _definitions(fresh=True)
    _require_versioning(defs)
    versions = _get_series(defs, sid)
    if binned and _version_on(versions, _today())["title"] in _measurement_titles():
        raise HTTPException(400, "the measurement tasks can't be deleted; stop one instead")
    if not binned:
        cur = _version_on(versions, _today())
        if _title_taken(defs, cur["title"], except_sid=sid):
            raise HTTPException(409, f"another task is now called {cur['title']!r}; "
                                     "rename that one first")
    stamp = datetime.now(timezone.utc).isoformat() if binned else None
    client = _sb()
    for v in versions:
        client.table("recurring_tasks").update({"deleted_at": stamp}).eq("id", v["id"]).execute()
    _cache.pop("definitions", None)
    return _task_summary(_get_series(_definitions(fresh=True), sid))


@app.post("/api/series/{sid}/bin")
def api_bin_task(sid: int) -> dict:
    """Move a task to the bin: hidden everywhere, nothing erased, restorable."""
    return _set_binned(sid, True)


@app.post("/api/series/{sid}/restore")
def api_restore_task(sid: int) -> dict:
    return _set_binned(sid, False)


def _deletable(versions: list[dict], defs: list[dict]) -> tuple[bool, str]:
    """Can a binned task be erased? Only if nothing was ever recorded against it."""
    others = {d["title"] for d in defs if _sid(d) != _sid(versions[0])}
    client = _sb()
    for list_title, title in _titles_of(versions):
        if title in others:
            return False, f"its name is shared with another task ({title!r})"
        done = (client.table("task_history").select("id").eq("title", title)
                .eq("is_completed", True).limit(1).execute().data or [])
        if done:
            return False, "it has completions recorded; it can stay in the bin"
        old = (client.table("task_history").select("id").eq("title", title)
               .lt("day", WRITE_FLOOR.isoformat()).limit(1).execute().data or [])
        if old:
            return False, "it has rows in the protected history"
    return True, ""


@app.delete("/api/series/{sid}")
def api_delete_task(sid: int) -> dict:
    """Erase a binned task that never had anything recorded. Not reversible.

    Only from the bin, and only when no completion exists for it and it has no
    rows below the write floor. Its blank rows go with it.
    """
    defs = _definitions(fresh=True)
    _require_versioning(defs)
    versions = _get_series(defs, sid)
    if all(_live(v) for v in versions):
        raise HTTPException(409, "move it to the bin first")
    ok, why = _deletable(versions, defs)
    if not ok:
        raise HTTPException(409, f"can't delete permanently: {why}")

    client = _sb()
    rows = []
    for list_title, title in _titles_of(versions):
        rows += (client.table("task_history").select("*").eq("title", title)
                 .eq("list_title", list_title).execute().data or [])
    if _rows_carrying_data(rows):
        raise HTTPException(409, "can't delete permanently: something was recorded against it")
    for r in rows:
        client.table("task_history").delete().eq("id", r["id"]).execute()
    for v in versions:
        client.table("recurring_tasks").delete().eq("id", v["id"]).execute()
    _cache.pop("definitions", None)
    _cache.pop("task_history", None)
    return {"id": sid, "deleted": True, "blank_rows_removed": len(rows)}


@app.post("/api/task/{task_id}/completed_at")
def api_set_completed_at(task_id: int, at: str) -> dict:
    """Correct when a completion actually happened.

    The recorded time is when the box was ticked, which can be well after the
    fact. Deadlines judge by this time, so it can be set to when the task was
    really done. Only for completed rows, never earlier than the start of the
    task's day, never in the future, and never below the write floor.
    """
    try:
        when = datetime.fromisoformat(at.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, f"not a timestamp: {at!r}")
    if when.tzinfo is None:
        raise HTTPException(400, "timestamp needs a UTC offset")

    client = _sb()
    found = (client.table("task_history").select("day,is_completed")
             .eq("id", task_id).execute().data)
    if not found:
        raise HTTPException(404, f"no task_history row with id {task_id}")
    day = str(found[0]["day"])[:10]
    _check_writable(day)
    if not found[0].get("is_completed"):
        raise HTTPException(400, "only a completed task has a completion time")

    start = datetime.combine(date.fromisoformat(day), datetime.min.time()).replace(tzinfo=_app_tz())
    if when < start:
        raise HTTPException(400, "a task cannot be completed before its day began")
    if when > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise HTTPException(400, "that time is in the future")

    res = (client.table("task_history")
           .update({"completed_at": when.astimezone(timezone.utc).isoformat()})
           .eq("id", task_id).execute())
    _cache_apply(res.data or [])
    return res.data[0] if res.data else {"id": task_id}


@app.post("/api/task/{task_id}/toggle")
def api_toggle(task_id: int, done: bool) -> dict:
    """Set a single task's completion state."""
    client = _sb()
    # Addressed by id, not day -- look the row up so the write floor still applies.
    found = client.table("task_history").select("day").eq("id", task_id).execute().data
    if not found:
        raise HTTPException(404, f"no task_history row with id {task_id}")
    _check_writable(str(found[0]["day"])[:10])

    res = client.table("task_history").update({
        "is_completed": done,
        "status": "completed" if done else "needsAction",
        "completed_at": datetime.now(timezone.utc).isoformat() if done else None,
    }).eq("id", task_id).execute()
    if not res.data:
        raise HTTPException(404, f"no task_history row with id {task_id}")
    _cache_apply(res.data)
    return res.data[0]


@app.post("/api/day/{day}/weight")
def api_set_weight(day: str, lbs: float) -> dict:
    """Record a weigh-in, writing both the numeric column and the note text."""
    _check_writable(day)
    if not (WEIGHT_MIN <= lbs <= WEIGHT_MAX):
        raise HTTPException(
            400, f"{lbs} lbs is outside {WEIGHT_MIN}-{WEIGHT_MAX}; refusing as a typo."
        )
    client = _sb()
    _check_not_future(day)
    # A day's rows are made only when something is recorded, so this may be
    # the first: make the one row this needs, and nothing else.
    row = _materialize(day, "Weigh yourself")
    previous_rows = (
        client.table("task_history")
        .select("day,weight_lbs")
        .eq("title", "Weigh yourself")
        .lt("day", day)
        .filter("weight_lbs", "not.is", "null")
        .order("day", desc=True)
        .limit(1)
        .execute()
        .data
        or []
    )
    warning = _weight_warning(lbs, previous_rows[0] if previous_rows else None)

    notes = row.get("notes") or "Start Date+Weight: 8/8/24, 181.9 lbs, Current Weight: "
    if CURRENT_WEIGHT_CLAUSE.search(notes):
        notes = CURRENT_WEIGHT_CLAUSE.sub(f"Current Weight: {lbs:.1f} lbs", notes, count=1)
    else:
        notes = notes.rstrip() + f" {lbs:.1f} lbs"

    res = client.table("task_history").update({
        "weight_lbs": lbs,
        "weight_source": "recorded",
        "notes": notes,
        "is_completed": True,
        "status": "completed",
        "completed_at": datetime.now(timezone.utc).isoformat(),
    }).eq("id", row["id"]).execute()
    _cache_apply(res.data)
    result = dict(res.data[0])
    result["warning"] = warning
    return result


@app.post("/api/day/{day}/wake")
def api_set_wake(day: str, time: str) -> dict:
    """Record a wake-up time as HH:MM (24h)."""
    _check_writable(day)
    m = TIME_RE.match(time or "")
    if not m:
        raise HTTPException(400, f"time must be HH:MM (24h), got {time!r}")
    hour, minute = int(m.group(1)), int(m.group(2))
    suffix = "am" if hour < 12 else "pm"
    display = f"{(hour % 12) or 12}:{minute:02d} {suffix}"

    _check_not_future(day)
    client = _sb()
    row = _materialize(day, WAKE_TASK)

    res = client.table("task_history").update({
        "notes": f"Wake-up Time: {display}",
        "is_completed": True,
        "status": "completed",
        "completed_at": datetime.now(timezone.utc).isoformat(),
    }).eq("id", row["id"]).execute()
    _cache_apply(res.data)
    return res.data[0]


# --------------------------------------------------------------------------- #
# Pages
# --------------------------------------------------------------------------- #
VIEWS = ("day", "3days", "week", "month", "custom")


@app.get("/", response_class=HTMLResponse)
@app.get("/today", response_class=HTMLResponse)
def page_today(day: str | None = None, view: str = "day",
               start: str | None = None, end: str | None = None, tab_frame: bool = False) -> str:
    """Space, and the app's front door.

    Served at both / and /today. One day by default -- recording the day is the
    thing done every day -- or a range of days (3 days, a week, a month, custom)
    chosen on the page, which replaced the separate calendar.
    """
    return _space_document(day, view, start, end, tab_frame)


@app.get("/space-shell", response_class=HTMLResponse, include_in_schema=False)
def page_space_shell() -> HTMLResponse:
    return HTMLResponse(_space_document(None, "day", None, None, False, shell=True),
                        headers={"Cache-Control": "no-cache"})


def _space_document(day: str | None, view: str, start: str | None, end: str | None,
                    tab_frame: bool, *, shell: bool = False) -> str:
    if view not in VIEWS:
        view = "day"
    for d in (start, end):
        if d:
            _check_day(d)
    from zoneinfo import ZoneInfo

    from .timezones import resolve_timezone

    tz_name = resolve_timezone(load_config(), allow_google=False)
    tz = ZoneInfo(tz_name)
    today = datetime.now(tz).date().isoformat()
    if day:
        _check_day(day)
    else:
        day = today
    # A day below the write floor still renders -- read-only rather than broken.
    # `today` and `floor` travel with the page so the client can move between
    # days on its own: it needs the configured timezone's idea of today, not the
    # browser's, and it needs to decide writability without asking again.
    return _render("today.html", {
        "day": day,
        "today": today,
        "writable": date.fromisoformat(day) >= WRITE_FLOOR,
        "floor": WRITE_FLOOR.isoformat(),
        "tz": tz_name,
        "view": view,
        "start": start,
        "end": end,
        "rangeMax": RANGE_MAX_DAYS,
        "tab_frame": tab_frame,
        "shell": shell,
    }, active="/")


@app.get("/calendar", response_class=HTMLResponse)
def page_calendar(day: str | None = None, view: str | None = None, tab_frame: bool = False) -> str:
    if day:
        _check_day(day)
    if view is not None and view not in {"day", "week"}:
        raise HTTPException(400, "Choose the day or week calendar")
    return _render("schedule.html", {"day": day, "view": view, "tz": calendar_schedule.calendar_timezone(),
                                     "mode": "inline", "tab_frame": tab_frame}, active="/calendar")


@app.get("/chat", response_class=HTMLResponse)
def page_chat(request: Request, tab_frame: bool = False, mini: bool = False) -> HTMLResponse:
    html = _render("chat.html", {"scope": chat.storage_scope(request), "mode": "inline", "tab_frame": tab_frame or mini,
                                "mini": mini, "tz": str(_app_tz()), "options": chat.composer_options()}, active="/chat")
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


def _calendar_versions() -> dict:
    """What the calendar needs to judge each day: optional ranges and hidden titles."""
    defs = _definitions()
    live = [d for d in defs if _live(d)]
    ranges = {title: _optional_ranges(vs) for title, vs in _versions_by_title(live).items()}
    return {"optional": {t: r for t, r in ranges.items() if r},
            "hidden": sorted(_binned_titles(defs))}


@app.get("/tasks", response_class=HTMLResponse)
def page_tasks(tab_frame: bool = False) -> str:
    return _render("tasks.html", {**_task_settings(), "starters": STARTER_TASKS,
                                 "account_enabled": load_config().auth_enabled,
                                 "tab_frame": tab_frame}, active="/tasks")


@app.get("/api/task_settings")
def api_task_settings() -> dict:
    return _task_settings()


def _task_settings() -> dict:
    defs = _definitions(fresh=True)
    migrated = all("series_id" in d and "deleted_at" in d and "optional" in d for d in defs)
    today = _today()
    measurements = _measurement_titles()
    tasks = []
    for sid, versions in _series(defs).items():
        if not any(v.get("active") for v in versions):
            continue
        summary = _task_summary(versions)
        summary["stopped"] = bool(summary["ends_on"] and summary["ends_on"] < today)
        if summary["binned"]:
            summary["deletable"], summary["why_not"] = _deletable(versions, defs)
        tasks.append((_definitions_order_key(_version_on(versions, today), measurements), summary))
    tasks.sort(key=lambda x: x[0])
    return {
        "mode": "inline",
        "migrated": migrated,
        "today": today,
        "floor": WRITE_FLOOR.isoformat(),
        "tasks": [s for _k, s in tasks],
    }


# Both series render through scripts/templates/series_chart.html. They differ
# only in labels, units and axis direction, so the differences live here rather
# than in a second copy of a 500-line template.
WEIGHT_CFG = {
    "title": "Weight Log",
    "eyebrow": "Stellar \u00b7 weight",
    "sub": "Every weigh-in on record, read from the reconciled data.",
    "unit": "lbs",
    "format": "number",
    "invert": False,
    "legend": "Daily",
    "noun": "weigh-ins",
}

WAKE_CFG = {
    "title": "Wake-up Time",
    "eyebrow": "Stellar \u00b7 wake up",
    "sub": "When the day started. Lower on the chart is earlier.",
    "unit": "",
    "format": "time",
    # No inversion. The default already places smaller values lower, which is
    # exactly "lower is earlier"; inverting put midnight at the top and
    # contradicted the caption.
    "invert": False,
    "legend": "Daily",
    "noun": "mornings",
    "statLabels": {
        "lbl-start": "First",
        "lbl-low": "Earliest",
        "lbl-high": "Latest riser",
    },
}


@app.get("/weight", response_class=HTMLResponse)
def page_weight(embedded: bool = False) -> str:
    return _render("series_chart.html", {
        "mode": "live", "endpoint": "/api/weights", "cfg": WEIGHT_CFG, "embedded": embedded,
    }, active="/weight")


@app.get("/wake", response_class=HTMLResponse)
def page_wake(embedded: bool = False) -> str:
    return _render("series_chart.html", {
        "mode": "live", "endpoint": "/api/wake", "cfg": WAKE_CFG, "embedded": embedded,
    }, active="/wake")


@app.get("/consistency", response_class=HTMLResponse)
def page_consistency(embedded: bool = False, task: str | None = None, titles: str | None = None) -> str:
    aliases = []
    if titles:
        try:
            aliases = json.loads(titles)
        except (ValueError, TypeError):
            raise HTTPException(400, "invalid task titles")
        if not isinstance(aliases, list) or len(aliases) > 100 or not all(isinstance(t, str) and len(t) <= 200 for t in aliases):
            raise HTTPException(400, "invalid task titles")
    return _render("consistency.html", {
        "mode": "live", "endpoint": "/api/consistency",
        "embedded": embedded, "task": task, "titles": aliases,
    }, active="/consistency")


@app.get("/metrics", response_class=HTMLResponse)
def page_metrics(tab_frame: bool = False) -> str:
    return _render("metrics.html", {"mode": "inline", "tab_frame": tab_frame}, active="/metrics")


@app.get("/api/metrics")
def api_metrics(fresh: bool = False) -> dict:
    from hashlib import sha256

    rows = _task_projection("day,list_title,title,is_completed,status,weight_lbs,notes")
    today = _today()
    rows = [r for r in rows if r.get("list_title") == "Daily" and str(r.get("day", ""))[:10] <= today]
    defs = _definitions(fresh=True) if fresh else _definitions()
    hidden = _binned_titles(defs)
    rows = [r for r in rows if r.get("title") not in hidden]
    config = load_config()
    modules = [{"id": "overview", "label": "Overview", "kind": "overview"}]
    if any(r.get("title") == config.weight_task_title and r.get("weight_lbs") is not None for r in rows):
        modules.append({"id": "weight", "label": "Weight", "kind": "weight"})
    if any(r.get("title") == config.wake_up_task_title and parse_wake_up(r.get("notes") or "") for r in rows):
        modules.append({"id": "wake", "label": "Wake", "kind": "wake"})
    aliases = {}
    for sid, versions in _series(defs).items():
        current = _version_on(versions, _today())
        module = {"id": "task-" + str(sid), "label": current["title"], "kind": "task",
                  "titles": sorted({v["title"] for v in versions})}
        for title in module["titles"]:
            aliases[title] = module
    seen = set()
    measurements = _measurement_titles()
    for row in rows:
        title = row.get("title")
        if not title or title in measurements:
            continue
        module = aliases.get(title) or {
            "id": "task-" + sha256(title.encode()).hexdigest()[:16],
            "label": title, "kind": "task", "titles": [title],
        }
        if module["id"] not in seen:
            modules.append(module)
            seen.add(module["id"])
    modules[1:] = sorted(modules[1:], key=lambda m: ({"weight": 0, "wake": 1, "task": 2}[m["kind"]], m["label"].casefold()))
    revision = sha256(json.dumps({"today": today, "records": rows, "definitions": defs}, sort_keys=True, default=str).encode()).hexdigest()
    return {"modules": modules, "revision": revision}


@app.get("/data", response_class=HTMLResponse)
def page_data(tab_frame: bool = False) -> str:
    return _render("data_table.html", {
        "mode": "live", "endpoint": "/api/task_history", "tab_frame": tab_frame,
    }, active="/data")


# --------------------------------------------------------------------------- #
# The pool -- undated work, drawn as a constellation
#
# Writes here are bounded to pool_tasks and pool_edges. They cannot reach
# task_history, and there is no WRITE_FLOOR because there are no dates to be
# before: a pool task has no day, which is the whole reason it exists.
# --------------------------------------------------------------------------- #
POOL_COLS = ("id", "title", "notes", "x", "y", "created_at", "age_started_at", "resolved_at",
             "remind_at", "reminder_sent_at", "reminder_version")


def _pool_patch(fn) -> None:
    """Apply fn to the cached pool state in place, keeping it fresh across writes."""
    hit = _cache.get("pool")
    if not hit:
        return
    ts, state = hit
    fn(state)
    _cache["pool"] = (ts, state)


def _pool_missing(exc: Exception) -> bool:
    """True when the failure is 'the tables are not there yet'.

    The schema has to be applied by hand in Supabase, so between merging this
    and running the SQL the page should say so rather than throw a stack trace.
    """
    text = str(exc).lower()
    return "pool_tasks" in text or "pool_edges" in text or "does not exist" in text


def _pool_fetch() -> dict:
    """Pull every star and every edge from Supabase. Always includes resolved."""
    client = _sb()
    tasks = (client.table("pool_tasks").select(",".join(POOL_COLS))
             .order("id").execute().data or [])
    for row in tasks:
        row["x"] = float(row.get("x") or 0.5)
        row["y"] = float(row.get("y") or 0.5)
    edges = (client.table("pool_edges")
             .select("before_id,after_id").execute().data or [])
    edges.sort(key=lambda e: (e["before_id"], e["after_id"]))
    return {"tasks": tasks, "edges": edges}


def _pool_all() -> dict:
    return _cached("pool", _pool_fetch, ttl=POOL_CACHE_TTL)


def _pool_state(include_resolved: bool = False, fresh: bool = False) -> dict:
    """The stars and the edges between them.

    Resolved ones are left out by default -- a resolved star leaves the sky, and
    returning them always would grow the payload without end. They keep their
    row and their resolved_at, so `show resolved` can bring them back as embers
    and nothing is ever lost.
    """
    full = _pool_fetch() if fresh else _pool_all()
    tasks = full["tasks"] if include_resolved else [
        t for t in full["tasks"] if not t.get("resolved_at")]
    present = {r["id"] for r in tasks}
    edges = [e for e in full["edges"]
             if e["before_id"] in present and e["after_id"] in present]
    return {"tasks": tasks, "edges": edges}


@app.get("/api/pool")
def api_pool(response: Response, resolved: bool = False) -> dict:
    response.headers["Cache-Control"] = "no-store"
    try:
        return _pool_state(include_resolved=resolved, fresh=True)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        if _pool_missing(exc):
            return {"tasks": [], "edges": [], "schema_missing": True}
        raise


@app.post("/api/pool/task/{task_id}/notes")
def api_pool_notes(task_id: int, text: str = "") -> dict:
    """The description behind a star. Empty clears it rather than storing ''."""
    if len(text) > 4000:
        raise HTTPException(400, "description longer than 4000 characters")
    updated = (
        _sb().table("pool_tasks").update({"notes": text.strip() or None})
        .eq("id", task_id).execute().data or []
    )
    if not updated:
        raise HTTPException(404, f"Star {task_id} not found")
    row = updated[0]
    def _patch(s):
        for t in s["tasks"]:
            if t["id"] == task_id:
                t["notes"] = row.get("notes")
                break
    _pool_patch(_patch)
    return row


def _clamp01(v: float) -> float:
    return 0.02 if v < 0.02 else (0.98 if v > 0.98 else float(v))


def _pool_title(title: str) -> str:
    title = title.strip()
    if not title:
        raise HTTPException(400, "a star needs a name")
    if len(title) > 200:
        raise HTTPException(400, "title longer than 200 characters")
    return title


class StarRename(BaseModel):
    title: str


@app.post("/api/pool/task/{task_id}/rename")
def api_pool_rename(task_id: int, body: StarRename) -> dict:
    title = _pool_title(body.title)
    rows = _sb().table("pool_tasks").update({"title": title}).eq("id", task_id).execute().data
    if not rows:
        raise HTTPException(404, f"Star {task_id} not found")
    def patch(state):
        for star in state["tasks"]:
            if star["id"] == task_id:
                star["title"] = title
                break
    _pool_patch(patch)
    return rows[0]


@app.post("/api/pool/task")
def api_pool_add(title: str, x: float = 0.5, y: float = 0.5, notes: str | None = None,
                 remind_at: datetime | None = None, auto_place: bool = False) -> dict:
    title = _pool_title(title)
    now = datetime.now(timezone.utc)
    if remind_at is not None and (remind_at.tzinfo is None or remind_at <= now):
        raise HTTPException(400, "Choose a future reminder time with a time zone")
    if auto_place:
        opened = _pool_state(fresh=True)["tasks"]
        if opened:
            candidates = [(i / 10, j / 10) for i in range(1, 10) for j in range(1, 10)]
            x, y = max(candidates, key=lambda point: min(
                (point[0] - star["x"]) ** 2 + (point[1] - star["y"]) ** 2 for star in opened
            ))
    created = _sb().table("pool_tasks").insert({
        "title": title, "notes": notes,
        "x": _clamp01(x), "y": _clamp01(y),
        "remind_at": (remind_at or now + timedelta(hours=24)).isoformat(),
    }).execute().data or []
    if not created:
        raise HTTPException(500, "insert returned nothing")
    row = created[0]
    row["x"] = float(row.get("x") or 0.5)
    row["y"] = float(row.get("y") or 0.5)
    _pool_patch(lambda s: s["tasks"].append(row))
    return row


@app.post("/api/pool/task/{task_id}/move")
def api_pool_move(task_id: int, x: float, y: float) -> dict:
    """Where a star sits. Clamped into the field so nothing can be dragged
    somewhere it cannot be dragged back from."""
    cx, cy = _clamp01(x), _clamp01(y)
    updated = (
        _sb().table("pool_tasks")
        .update({"x": cx, "y": cy})
        .eq("id", task_id).execute().data or []
    )
    if not updated:
        raise HTTPException(404, f"Star {task_id} not found")
    def _patch(s):
        for t in s["tasks"]:
            if t["id"] == task_id:
                t["x"] = float(cx)
                t["y"] = float(cy)
                break
    _pool_patch(_patch)
    return updated[0]


@app.post("/api/pool/task/{task_id}/resolve")
def api_pool_resolve(task_id: int, done: bool = True, expected_resolved_at: datetime | None = None) -> dict:
    """Resolving is allowed even while something it waits on is still open.

    The graph is advice. A hard lock would strand a task whenever a dependency
    turned out to be wrong, and would need an unlink-to-escape flow to undo.
    """
    stamp = datetime.now(timezone.utc).isoformat() if done else None
    if expected_resolved_at is not None and (done or expected_resolved_at.tzinfo is None):
        raise HTTPException(400, "Undo requires the original resolution timestamp with a time zone")
    client = _sb()
    query = client.table("pool_tasks").update({"resolved_at": stamp, "remind_at": None, "reminder_sent_at": None}).eq("id", task_id)
    if expected_resolved_at is not None:
        query = query.eq("resolved_at", expected_resolved_at.isoformat())
    elif done:
        query = query.is_("resolved_at", "null")
    updated = query.execute().data
    if not updated:
        if expected_resolved_at is not None:
            raise HTTPException(409, "The star’s resolution has changed. There’s nothing to undo for that change.")
        existing = client.table("pool_tasks").select("*").eq("id", task_id).execute().data
        if existing:
            if existing[0].get("resolved_at"):
                return existing[0]
            raise HTTPException(409, "The star changed while it was being resolved.")
        raise HTTPException(404, f"Star {task_id} not found")
    row = updated[0]
    def _patch(s):
        for t in s["tasks"]:
            if t["id"] == task_id:
                t["resolved_at"] = row.get("resolved_at")
                t["age_started_at"] = row.get("age_started_at")
                t["remind_at"] = None
                t["reminder_sent_at"] = None
                break
    _pool_patch(_patch)
    return row


def _would_cycle(edges: list[dict], before: int, after: int) -> bool:
    """Does before -> after close a loop?

    True when `before` is already reachable from `after`. Two tasks each waiting
    on the other is not a constraint, it is a deadlock -- and since resolving is
    soft it would be a silent one, a pair of stars dimmed forever with nothing
    explaining why.
    """
    forward: dict[int, list[int]] = {}
    for e in edges:
        forward.setdefault(e["before_id"], []).append(e["after_id"])
    seen, stack = set(), [after]
    while stack:
        node = stack.pop()
        if node == before:
            return True
        if node in seen:
            continue
        seen.add(node)
        stack.extend(forward.get(node, []))
    return False


@app.delete("/api/pool/task/{task_id}")
def api_pool_delete(task_id: int) -> dict:
    """Remove a star outright.

    Resolving is for work that happened; this is for a star that should never
    have existed -- a typo, a duplicate, something that stopped mattering. It is
    not recoverable, which is why the page puts a confirmation in front of it
    and keeps the control away from Resolve.

    Edges pointing at it go with it, by the cascade on pool_edges.
    """
    removed = (
        _sb().table("pool_tasks").delete().eq("id", task_id).execute().data or []
    )
    if not removed:
        raise HTTPException(404, f"Star {task_id} not found")
    def _patch(s):
        s["tasks"] = [t for t in s["tasks"] if t["id"] != task_id]
        s["edges"] = [e for e in s["edges"]
                      if e["before_id"] != task_id and e["after_id"] != task_id]
    _pool_patch(_patch)
    return {"id": task_id, "deleted": True, "title": removed[0].get("title")}


@app.post("/api/pool/link")
def api_pool_link(before_id: int, after_id: int) -> dict:
    if before_id == after_id:
        raise HTTPException(400, "a star cannot wait on itself")
    cached = _pool_all()
    edges = cached["edges"]
    if any(e["before_id"] == before_id and e["after_id"] == after_id for e in edges):
        return {"before_id": before_id, "after_id": after_id, "already": True}
    if _would_cycle(edges, before_id, after_id):
        raise HTTPException(400, "that link would close a loop")
    _sb().table("pool_edges").insert(
        {"before_id": before_id, "after_id": after_id}).execute()
    edge = {"before_id": before_id, "after_id": after_id}
    _pool_patch(lambda s: s["edges"].append(edge))
    return edge


@app.post("/api/pool/unlink")
def api_pool_unlink(before_id: int, after_id: int) -> dict:
    (
        _sb().table("pool_edges").delete()
        .eq("before_id", before_id).eq("after_id", after_id).execute()
    )
    def _patch(s):
        s["edges"] = [e for e in s["edges"]
                      if not (e["before_id"] == before_id and e["after_id"] == after_id)]
    _pool_patch(_patch)
    return {"before_id": before_id, "after_id": after_id, "removed": True}


@app.get("/pool", response_class=HTMLResponse)
def page_pool(embedded: bool = False, tab_frame: bool = False) -> str:
    return _render("pool.html", {
        "mode": "inline", "tasks": [], "edges": [], "loading": True, "embedded": embedded, "tab_frame": tab_frame,
    }, active="/pool")


@app.get("/health")
def health() -> dict:
    rows = _task_history()
    return {"ok": True, "task_history_rows": len(rows),
            "cached": "task_history" in _cache}
