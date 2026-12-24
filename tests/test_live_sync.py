"""Revision checks expose only counters and bypass worker caches after a change."""
import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from src import server
from src.web_auth import AuthUser, web_auth


def test_revision_etag_is_fresh_and_preserves_bigints(monkeypatch):
    rows = [{"scope": scope, "version": 9007199254740993} for scope in ("records", "pool", "definitions", "calendar", "planning", "chat")]
    calls = []
    class Query:
        def table(self, name):
            assert name == "stellar_sync_versions"
            calls.append(name)
            return self
        def select(self, columns):
            assert columns == "scope,version"
            return self
        def order(self, key): return self
        def execute(self): return SimpleNamespace(data=rows)
    monkeypatch.setattr(server, "_sb", Query)
    request = lambda headers=(): Request({"type": "http", "headers": headers})
    first = server.api_changes(request())
    assert first.status_code == 200
    assert set(json.loads(first.body).values()) == {"9007199254740993"}
    assert first.headers["cache-control"] == "no-store"
    headers = [(b"if-none-match", first.headers["etag"].encode())]
    assert server.api_changes(request(headers)).status_code == 304
    rows[0]["version"] += 1
    changed = server.api_changes(request(headers))
    assert changed.status_code == 200
    assert changed.headers["etag"] != first.headers["etag"]
    assert len(calls) == 3
    rows.clear()
    with pytest.raises(HTTPException) as error:
        server.api_changes(request())
    assert error.value.status_code == 503


def test_history_change_bypasses_another_workers_cache(monkeypatch):
    monkeypatch.setattr(server, "_cache", {"task_history": (0, ["stale"])})
    monkeypatch.setattr(server, "_refresh_failed", {"task_history": 1})
    def history():
        assert "task_history" not in server._cache
        assert "task_history" not in server._refresh_failed
        return []
    monkeypatch.setattr(server, "_task_history", history)
    monkeypatch.setattr(server, "_definitions", lambda fresh=False: [] if fresh else pytest.fail("Cached definitions"))
    assert server.api_task_history(fresh=True) == []


def test_startup_revision_is_read_before_tasks(monkeypatch):
    calls = []
    revision = {"records": "12", "definitions": "8", "pool": "3"}

    def versions():
        calls.append("versions")
        return revision

    def definitions(**kwargs):
        calls.append("definitions")
        return []

    class EmptyQuery:
        def table(self, name):
            calls.append(name)
            return self

        def __getattr__(self, name):
            return lambda *args: self

        def execute(self):
            return SimpleNamespace(data=[])

    monkeypatch.setattr(server, "_sync_versions", versions)
    monkeypatch.setattr(server, "_definitions", definitions)
    monkeypatch.setattr(server, "_sb", EmptyQuery)
    monkeypatch.setenv("AUTH_ENABLED", "false")
    client = TestClient(server.app)
    for url in (
        "/api/day/2026-11-16?with_revisions=true",
        "/api/range?start=2026-11-15&end=2026-11-17&with_revisions=true",
    ):
        calls.clear()
        response = client.get(url)
        assert response.status_code == 200
        assert calls == ["versions", "definitions", "task_history"]
        assert json.loads(response.headers["X-Stellar-Revisions"]) == revision

        calls.clear()
        revision["pool"] = str(int(revision["pool"]) + 1)
        headers = {"If-None-Match": response.headers["ETag"]}
        unchanged = client.get(url, headers=headers)
        assert unchanged.status_code == 304
        assert unchanged.content == b""
        assert calls == ["versions"]
        assert json.loads(unchanged.headers["X-Stellar-Revisions"]) == revision

        calls.clear()
        revision["records"] = str(int(revision["records"]) + 1)
        updated = client.get(url, headers=headers)
        assert updated.status_code == 200
        assert calls == ["versions", "definitions", "task_history"]
        assert updated.headers["ETag"] != response.headers["ETag"]


def test_sync_endpoints_require_a_session(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "true")
    monkeypatch.setenv("AUTH_ALLOWED_EMAIL", "test@example.com")
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "test")
    monkeypatch.setattr(server, "_sb", lambda: pytest.fail("Unauthenticated database read"))
    client = TestClient(server.app, follow_redirects=False)
    assert client.get('/api/changes').status_code == 401
    assert client.post('/api/changes/ticket', headers={'Origin': 'http://testserver'}).status_code == 401
    assert client.get('/api/task_settings').status_code == 401


def test_realtime_ticket_requires_auth_and_only_returns_publishable_key(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "true")
    monkeypatch.setenv("AUTH_ALLOWED_EMAIL", "test@example.com")
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_fixture")
    monkeypatch.setenv("SUPABASE_SECRET_KEY", "sb_secret_fixture")

    async def verify(*args):
        return AuthUser("00000000-0000-0000-0000-000000000001", "test@example.com")

    monkeypatch.setattr(web_auth, "verify", verify)
    inserted = []

    class Query:
        def rpc(self, name, values):
            assert name == "stellar_issue_realtime_ticket"
            inserted.append(values)
            return SimpleNamespace(data=[])

    monkeypatch.setattr(server, "_sb", Query)
    client = TestClient(server.app)
    client.cookies.set(server.ACCESS_COOKIE, "fixture-session")
    assert client.post("/api/changes/ticket", headers={"Origin": "https://other.example"}).status_code == 403
    response = client.post("/api/changes/ticket", headers={"Origin": "http://testserver"})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert data["url"] == "wss://example.supabase.co/realtime/v1/websocket?apikey=sb_publishable_fixture&vsn=1.0.0"
    assert len(inserted) == 1 and inserted[0]["p_topic"] == data["topic"]
    assert inserted[0]["p_owner"] == "00000000-0000-0000-0000-000000000001"
    assert "sb_secret_fixture" not in response.text and "fixture-session" not in response.text
    assert data["expires_in"] == 900
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_secret_fixture")
    assert client.post("/api/changes/ticket", headers={"Origin": "http://testserver"}).status_code == 503
    assert len(inserted) == 1
