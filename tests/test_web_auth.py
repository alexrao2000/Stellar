"""Authentication boundary tests; no live Supabase calls."""
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from src.server import ACCESS_COOKIE, REFRESH_COOKIE, app
from src.web_auth import AuthSession, AuthUser, web_auth


def _enable(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "true")
    monkeypatch.setenv("AUTH_ALLOWED_EMAIL", "alex@example.com")
    monkeypatch.setenv("AUTH_COOKIE_SECURE", "false")
    monkeypatch.setenv("SUPABASE_URL", "https://project.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test")


def test_page_redirects_to_login_without_session(monkeypatch):
    _enable(monkeypatch)
    client = TestClient(app, follow_redirects=False)
    response = client.get("/calendar?year=2026")
    assert response.status_code == 303
    assert response.headers["location"] == "/login?next=%2Fcalendar%3Fyear%3D2026"


def test_login_sets_http_only_rotating_session_cookies(monkeypatch):
    _enable(monkeypatch)

    async def sign_in(url, key, email, password):
        assert email == "alex@example.com"
        assert password == "correct horse"
        return AuthSession("access-one", "refresh-one", 3600,
                           AuthUser("user-1", "alex@example.com"))

    monkeypatch.setattr(web_auth, "sign_in", sign_in)
    client = TestClient(app, follow_redirects=False)
    response = client.post(
        "/auth/login",
        headers={"Origin": "http://testserver"},
        json={"email": "alex@example.com", "password": "correct horse"},
    )
    assert response.status_code == 200
    cookies = response.headers.get_list("set-cookie")
    assert any(f"{ACCESS_COOKIE}=access-one" in c and "HttpOnly" in c for c in cookies)
    assert any(f"{REFRESH_COOKIE}=refresh-one" in c and "HttpOnly" in c for c in cookies)


def test_refresh_cookie_is_rotated_automatically(monkeypatch):
    _enable(monkeypatch)

    async def refresh(url, key, token):
        assert token == "refresh-old"
        return AuthSession("access-new", "refresh-new", 3600,
                           AuthUser("user-1", "alex@example.com"))

    monkeypatch.setattr(web_auth, "refresh", refresh)
    client = TestClient(app, follow_redirects=False)
    client.cookies.set(REFRESH_COOKIE, "refresh-old")
    # A missing route is useful here: middleware completes authentication and
    # rotates cookies, then the router safely returns 404 without touching data.
    response = client.get("/does-not-exist")
    assert response.status_code == 404
    cookies = response.headers.get_list("set-cookie")
    assert any(f"{ACCESS_COOKIE}=access-new" in c for c in cookies)
    assert any(f"{REFRESH_COOKIE}=refresh-new" in c for c in cookies)


def test_cross_origin_write_is_refused(monkeypatch):
    _enable(monkeypatch)
    client = TestClient(app, follow_redirects=False)
    response = client.post(
        "/auth/login",
        headers={"Origin": "https://attacker.example"},
        json={"email": "alex@example.com", "password": "anything"},
    )
    assert response.status_code == 403


@pytest.mark.parametrize(("accept", "status_code"), [
    ("application/json", 204),
    ("text/html", 303),
])
def test_logout_expires_session_cookies(monkeypatch, accept, status_code):
    _enable(monkeypatch)
    monkeypatch.setenv("AUTH_COOKIE_SECURE", "true")
    client = TestClient(app, base_url="https://testserver", follow_redirects=False)
    for name in (ACCESS_COOKIE, REFRESH_COOKIE):
        client.cookies.set(name, "session-cookie", domain="testserver.local", path="/")

    response = client.post("/auth/logout", headers={"Origin": "https://testserver", "Accept": accept})

    assert response.status_code == status_code
    if status_code == 303:
        assert response.headers["location"] == "/login"
    assert response.headers["cache-control"] == "no-store"
    for name in (ACCESS_COOKIE, REFRESH_COOKIE):
        assert any(
            cookie.startswith(f'{name}=""') and "Max-Age=0" in cookie
            and "Path=/" in cookie and "Secure" in cookie and "HttpOnly" in cookie
            for cookie in response.headers.get_list("set-cookie")
        )
        assert name not in client.cookies


def test_cross_origin_logout_is_refused(monkeypatch):
    _enable(monkeypatch)
    client = TestClient(app)

    response = client.post(
        "/auth/logout", headers={"Origin": "https://other.example", "Accept": "application/json"}
    )

    assert response.status_code == 403
    assert "set-cookie" not in response.headers


@pytest.mark.parametrize(("current_password", "status_code"), [
    ("before-password", 204),
    ("incorrect-password", 400),
])
def test_change_password_reauthenticates_as_the_signed_in_user(monkeypatch, current_password, status_code):
    _enable(monkeypatch)
    monkeypatch.setattr(web_auth, "_recent_refresh", {})
    identity = {"id": "user-1", "email": "alex@example.com"}
    calls = []

    def session(access, refresh):
        return httpx.Response(200, json={"access_token": access, "refresh_token": refresh, "user": identity})

    def provider(request):
        calls.append((request.method, request.url.path))
        assert request.headers["apikey"] == "sb_publishable_test"
        data = json.loads(request.content)
        if request.url.params.get("grant_type") == "refresh_token":
            assert data == {"refresh_token": "original-refresh"}
            return session("renewed-access", "renewed-refresh")
        if request.url.params.get("grant_type") == "password":
            assert data == {"email": identity["email"], "password": current_password}
            if current_password != "before-password":
                return httpx.Response(400, json={"error_code": "invalid_credentials"})
            return session("reauthenticated-access", "reauthenticated-refresh")
        assert request.method == "PUT" and request.url.path == "/auth/v1/user"
        assert request.headers["Authorization"] == "Bearer reauthenticated-access"
        assert data == {"current_password": "before-password", "password": "new-password"}
        return httpx.Response(200, json=identity)

    original_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original_client(
        transport=httpx.MockTransport(provider), **kw
    ))
    client = TestClient(app)
    client.cookies.set(REFRESH_COOKIE, "original-refresh")
    response = client.post(
        "/api/account/password", headers={"Origin": "http://testserver"},
        json={"current_password": current_password, "new_password": "new-password",
              "email": "another@example.com"},
    )

    assert response.status_code == status_code
    if status_code == 204:
        assert calls == [("POST", "/auth/v1/token"), ("POST", "/auth/v1/token"), ("PUT", "/auth/v1/user")]
        cookies = response.headers.get_list("set-cookie")
        assert any(f"{ACCESS_COOKIE}=reauthenticated-access" in value for value in cookies)
        assert any(f"{REFRESH_COOKIE}=reauthenticated-refresh" in value for value in cookies)
        assert all("renewed-" not in value for value in cookies)
    else:
        assert calls == [("POST", "/auth/v1/token"), ("POST", "/auth/v1/token")]
        assert response.json() == {"detail": "Could not verify your current password."}


@pytest.mark.parametrize(("origin", "status_code"), [
    ("http://testserver", 401),
    ("https://other.example", 403),
])
def test_password_change_requires_same_origin_and_session(monkeypatch, origin, status_code):
    _enable(monkeypatch)
    response = TestClient(app).post(
        "/api/account/password", headers={"Origin": origin},
        json={"current_password": "before-password", "new_password": "new-password"},
    )
    assert response.status_code == status_code
