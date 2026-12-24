"""Public installation assets and a shared, standards-mode document shell.

The public Space shell and its assets are cached on the phone. Authenticated
documents, API responses, and writes use the network.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import re

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response


ASSETS = Path(__file__).resolve().parent.parent / "scripts" / "static"
ASSET_TYPES = {
    "app.css": "text/css",
    "stellar.css": "text/css",
    "space-theme.css": "text/css",
    "workspace.css": "text/css",
    "workspace.js": "text/javascript",
    "navigation.js": "text/javascript",
    "sections.js": "text/javascript",
    "sections.css": "text/css",
    "reports.js": "text/javascript",
    "reports.css": "text/css",
    "sync.js": "text/javascript",
    "ranges.js": "text/javascript",
    "ranges.css": "text/css",
    "weather-background.js": "text/javascript",
    "weather.js": "text/javascript",
    "weather-model.js": "text/javascript",
    "weather.css": "text/css",
    "weather-sky.jpg": "image/jpeg",
    "weather-fair.jpg": "image/jpeg",
    "weather-storm.jpg": "image/jpeg",
    "weather-rain.svg": "image/svg+xml",
    "calendar-settings.js": "text/javascript",
    "calendar-settings.css": "text/css",
    "calendar.js": "text/javascript",
    "calendar-model.js": "text/javascript",
    "calendar-weather.js": "text/javascript",
    "calendar-sky.js": "text/javascript",
    "task-icons.js": "text/javascript",
    "calendar.css": "text/css",
    "navigation.css": "text/css",
    "metrics.js": "text/javascript",
    "metric-notes.js": "text/javascript",
    "metric-notes.css": "text/css",
    "app.js": "text/javascript",
    "chat.js": "text/javascript",
    "markdown-it.min.js": "text/javascript",
    "chat-planner.js": "text/javascript",
    "chat.css": "text/css",
    "chat-launcher.js": "text/javascript",
    "notifications.js": "text/javascript",
    "notifications.css": "text/css",
    "icon-192.png": "image/png",
    "icon-512.png": "image/png",
    "apple-touch-icon.png": "image/png",
    "stellar.svg": "image/svg+xml",
    "stellar-192.png": "image/png",
    "stellar-512.png": "image/png",
    "stellar-apple-touch-icon.png": "image/png",
}
LEGACY_ICONS = {
    "icon-192.png": "stellar-192.png",
    "icon-512.png": "stellar-512.png",
    "apple-touch-icon.png": "stellar-apple-touch-icon.png",
}
PUBLIC_PATHS = {"/manifest.webmanifest", "/sw.js", "/offline", "/space-shell"} | {
    f"/app-assets/{name}" for name in ASSET_TYPES
}
router = APIRouter()

HEAD = """<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#FFFFFF">
<meta name="theme-color" content="#141414" media="(prefers-color-scheme: dark)">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Stellar">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/favicon.svg?v=stellar-1" type="image/svg+xml">
<link rel="apple-touch-icon" sizes="180x180" href="/app-assets/stellar-apple-touch-icon.png?v=2">
<script src="/app-assets/navigation.js?v=9"></script>
<script src="/app-assets/sections.js?v=9"></script>
<link rel="stylesheet" href="/app-assets/sections.css?v=4">
<script src="/app-assets/sync.js?v=9"></script>
<script src="/app-assets/reports.js?v=10"></script>
<link rel="stylesheet" href="/app-assets/reports.css?v=13">
<link rel="stylesheet" href="/app-assets/app.css?v=9">
<link rel="stylesheet" href="/app-assets/stellar.css?v=4">
<link rel="stylesheet" href="/app-assets/workspace.css?v=10">
<link rel="stylesheet" href="/app-assets/navigation.css?v=9">
<link rel="stylesheet" href="/app-assets/space-theme.css?v=2">
<script src="/app-assets/workspace.js?v=15" defer></script>
<script src="/app-assets/app.js?v=14" defer></script>
<link rel="stylesheet" href="/app-assets/chat.css?v=18">
<script src="/app-assets/chat-launcher.js?v=2" defer></script>"""

RANGE_ASSETS = ("/app-assets/ranges.css?v=10", "/app-assets/ranges.js?v=10")
SPACE_ASSETS = [*re.findall(r'(?:src|href)="(/app-assets/[^"]+)"', HEAD), *RANGE_ASSETS,
                "/app-assets/stellar.svg"]

INSTALL_BUTTON = '<button type="button" class="install-button" aria-label="Install app" title="Install app" data-install hidden>Install app</button>'
INSTALL_DIALOG = """<dialog id="install-dialog" class="install-ui" aria-labelledby="install-title">
  <form method="dialog"><button class="install-close" aria-label="Close install instructions">×</button></form>
  <img src="/app-assets/stellar-192.png" width="64" height="64" alt="">
  <h2 id="install-title">Stellar on your phone</h2>
  <p>Keep your daily check-in a tap away. Open it from your home screen in its own window.</p>
  <div id="install-instructions"></div>
  <button type="button" id="install-native" hidden>Install app</button>
  <p id="install-feedback" role="status"></p>
</dialog>"""


def document(html: str, shell: str = "", extra_head: str = "") -> str:
    if re.search(r"<html\b", html, re.IGNORECASE):
        html = re.sub(r'<meta\s+[^>]*name=["\']viewport["\'][^>]*>', "", html, flags=re.IGNORECASE)
        html = html.replace("</head>", extra_head + HEAD + "</head>", 1)
        html = html.replace("<body>", "<body>" + shell, 1)
        return html.replace("</body>", INSTALL_DIALOG + "</body>", 1)
    pattern = r"<title>.*?</title>|<style>.*?</style>"
    head = "".join(re.findall(pattern, html, flags=re.DOTALL))
    body = re.sub(pattern, "", html, flags=re.DOTALL)
    return (f'<!doctype html><html lang="en"><head>{extra_head}{head}{HEAD}</head>'
            f"<body>{shell}{body}{INSTALL_DIALOG}</body></html>")


@router.get("/manifest.webmanifest", include_in_schema=False)
def manifest() -> JSONResponse:
    return JSONResponse({
        "id": "/", "name": "Stellar", "short_name": "Stellar",
        "description": "Your daily tasks, weight, wake times, and progress.",
        "start_url": "/", "scope": "/", "display": "standalone", "lang": "en",
        "background_color": "#000000", "theme_color": "#000000",
        "icons": [
            {"src": f"/app-assets/stellar-{size}.png", "sizes": f"{size}x{size}",
             "type": "image/png", "purpose": "any maskable"}
            for size in (192, 512)
        ],
        "shortcuts": [
            {"name": "Space", "url": "/"},
            {"name": "Weight", "url": "/metrics?tab=weight"},
            {"name": "Wake time", "url": "/metrics?tab=wake"},
        ],
    }, media_type="application/manifest+json", headers={"Cache-Control": "no-cache"})


@router.get("/sw.js", include_in_schema=False)
def service_worker() -> Response:
    template = ASSETS.parent / "templates" / "today.html"
    commit = os.getenv("VERCEL_GIT_COMMIT_SHA", "")
    build = sha256(template.read_bytes() + HEAD.encode() + commit.encode()).hexdigest()
    script = (ASSETS / "sw.js").read_text(encoding="utf-8")
    script = script.replace('/* SPACE_ASSETS */ []', json.dumps(SPACE_ASSETS))
    script = script.replace('"__BUILD__"', json.dumps(build[:16]))
    return Response(script, media_type="text/javascript",
                    headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})


@router.get("/offline", include_in_schema=False)
def offline() -> Response:
    return Response((ASSETS / "offline.html").read_text(encoding="utf-8"),
                    media_type="text/html", headers={"Cache-Control": "no-cache"})


@router.get("/app-assets/{name}", include_in_schema=False)
def asset(name: str) -> FileResponse:
    if name not in ASSET_TYPES:
        raise HTTPException(404)
    return FileResponse(ASSETS / LEGACY_ICONS.get(name, name), media_type=ASSET_TYPES[name],
                        headers={"Cache-Control": "public, max-age=3600"})
