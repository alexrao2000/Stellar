"""Exercise annotation validation, ownership and optimistic writes through the API."""
import json
from uuid import UUID, uuid4

import httpx
from fastapi.testclient import TestClient

from src import metric_annotations, postgrest, server

URL = "/api/metrics/annotations"


def test_notes_are_private_and_stale_requests_cannot_overwrite_them(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "false")
    monkeypatch.setattr(metric_annotations, "owner", lambda request: request.headers["x-fixture-owner"])
    monkeypatch.setattr(server, "_sb", lambda: postgrest.create_client("https://fixture.invalid", "fixture"))
    stored = {}

    def data_api(request):
        assert request.url.path == "/rest/v1/metric_annotations"
        filters = {key: value.removeprefix("eq.") for key, value in request.url.params.items()
                   if value.startswith("eq.")}
        rows = [row for row in stored.values() if all(row[key] == value for key, value in filters.items())]
        if request.method == "POST":
            body = json.loads(request.content)
            key = (body["owner_id"], body["id"])
            if key in stored:
                return httpx.Response(409, json={"code": "23505"})
            stored[key] = {**body, "version": str(uuid4())}
            rows = [stored[key]]
        if request.method == "PATCH":
            for row in rows:
                row.update(json.loads(request.content))
        if request.method == "DELETE":
            for row in rows:
                stored.pop((row["owner_id"], row["id"]))
        return httpx.Response(200, json=rows)

    alice = {"x-fixture-owner": "first-account"}
    bob = {"x-fixture-owner": "second-account"}
    original = {"id": str(uuid4()), "metric": "weight", "start_day": "2026-11-21",
                "end_day": "2026-11-28", "note": " Travel "}
    note_url = URL + "/" + original["id"]
    with httpx.Client(transport=httpx.MockTransport(data_api)) as database:
        monkeypatch.setattr(postgrest, "_http", lambda: database)
        with TestClient(server.app) as client:
            created = client.post(URL, headers=alice, json=original)
            assert created.status_code == 200
            note = created.json()
            assert "owner_id" not in note and note["note"] == "Travel"
            assert note == client.post(URL, headers=alice, json=original).json()
            assert client.post(URL, headers=alice, json={**original, "note": "Different"}).status_code == 409
            assert client.get(URL, headers=alice, params={"metric": "weight"}).json()["annotations"][0]["id"] == note["id"]
            assert client.get(URL, headers=alice, params={"metric": "wake"}).json() == {"annotations": []}
            assert client.get(URL, headers=bob, params={"metric": "weight"}).json() == {"annotations": []}
            update = {**note, "note": "Travel and recovery"}
            assert client.put(note_url, headers=bob, json=update).status_code == 409
            result = client.put(note_url, headers=alice, json=update)
            assert result.status_code == 200 and result.json()["note"] == update["note"]
            new_version = result.json()["version"]
            assert UUID(new_version) != UUID(note["version"])
            assert client.put(note_url, headers=alice, json=update).status_code == 409
            assert client.delete(note_url, headers=bob, params={"version": new_version}).status_code == 409
            assert client.delete(note_url, headers=alice, params={"version": note["version"]}).status_code == 409
            assert client.delete(note_url, headers=alice, params={"version": new_version}).status_code == 200
            assert client.get(URL, headers=alice, params={"metric": "weight"}).json() == {"annotations": []}


def test_invalid_notes_never_reach_storage(monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "false")
    monkeypatch.setattr(server, "_sb", lambda: (_ for _ in ()).throw(AssertionError("unexpected database call")))
    good = {"id": str(uuid4()), "metric": "task-24", "start_day": "2026-11-21",
            "end_day": "2026-11-22", "note": "Changed routine"}
    with TestClient(server.app) as client:
        for invalid in ({"note": " "}, {"note": "a" * 601}, {"end_day": "2026-11-20"}, {"metric": "other/table"}):
            assert client.post(URL, json={**good, **invalid}).status_code == 422
        assert client.get(URL, params={"metric": ".."}).status_code == 422
        monkeypatch.setenv("VERCEL", "1")
        assert client.get(URL, params={"metric": "weight"}).status_code == 401
