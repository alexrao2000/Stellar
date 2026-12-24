from uuid import uuid4

from fastapi.testclient import TestClient

from src import chat_history, server
from src.web_auth import AuthUser, web_auth


def test_thread_ownership_and_stale_plan(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "true")
    monkeypatch.setenv("AUTH_ALLOWED_EMAIL", "test@example.com")
    monkeypatch.setenv("SUPABASE_URL", "https://fixture.invalid")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_fixture")
    owner = str(uuid4())

    async def verify(*args):
        return AuthUser(owner, "test@example.com")

    calls = []
    thread = {"id": str(uuid4()), "title": "Morning run", "updated": 123, "messages": [
        {"id": str(uuid4()), "role": "assistant", "content": "Choose a time",
         "plan": {"slots": [{"id": str(uuid4()), "saved": False}]}}
    ]}

    def rpc(name, params):
        calls.append((name, params))
        return [{"version": "9", "body": thread, "conflict": True}]

    monkeypatch.setattr(web_auth, "verify", verify)
    monkeypatch.setattr(chat_history, "_rpc", rpc)
    client = TestClient(server.app)
    path = "/api/chat/threads"
    assert client.get(path).status_code == 401
    client.cookies.set(server.ACCESS_COOKIE, "fixture-session")
    page = client.get(path + "?since=7")
    assert page.headers["cache-control"] == "no-store"
    assert calls == [("stellar_read_threads", {"p_owner": owner, "p_since": 7})]
    payload = {"thread": thread, "expected": "8", "scope": "old-account"}
    headers = {"Origin": "http://testserver"}
    url = path + "/" + thread["id"]
    assert client.put(url, json=payload, headers=headers).status_code == 403
    assert len(calls) == 1
    payload["scope"] = page.json()["scope"]
    conflict = client.put(url, json=payload, headers=headers)
    assert conflict.status_code == 409
    assert conflict.json()["body"] == thread
    assert calls[-1] == ("stellar_save_thread", {"p_owner": owner, "p_id": thread["id"],
                                                  "p_expected": 8, "p_body": thread})
