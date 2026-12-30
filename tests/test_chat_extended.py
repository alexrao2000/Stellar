"""Reviewed agent actions target explicit records and preserve unrelated fields."""
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from uuid import UUID

from src import chat_actions as actions, server


def setup(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    return TestClient(server.app)


def test_calendar_edit_checks_version_and_keeps_notes(monkeypatch):
    client = setup(monkeypatch)
    event_id = '00000000-0000-0000-0000-000000000021'
    row = {'id': event_id, 'title': 'Library Meeting', 'notes': 'Bring the book',
           'starts_at': '2026-12-04T17:00:00Z', 'ends_at': '2026-12-04T18:00:00Z',
           'updated_at': '2026-12-03T18:00:00Z', 'all_day': False, 'kind': 'event'}
    saves = []
    monkeypatch.setattr(actions.calendar, 'events', lambda *_: JSONResponse({'events': [row]}))
    monkeypatch.setattr(actions.calendar, 'update_event', lambda event_id, body, request: saves.append((event_id, body)) or {'ok': True})
    draft = {'kind': 'calendar_edit', 'event_id': event_id, 'title': 'Library Meeting',
             'day': '2026-12-04', 'version': row['updated_at'],
             'changes': {'starts_at': '2026-12-04T19:00:00Z', 'ends_at': '2026-12-04T20:00:00Z'}}
    stale = client.post('/api/chat/manage', json={**draft, 'version': '2026-12-02T18:00:00Z'})
    assert stale.status_code == 409 and not saves
    response = client.post('/api/chat/manage', json=draft)
    assert response.status_code == 200, response.text
    assert saves[0][0] == UUID(event_id)
    assert saves[0][1].notes == 'Bring the book' and saves[0][1].title == 'Library Meeting'


def test_metric_note_is_bound_to_the_selected_graph(monkeypatch):
    client = setup(monkeypatch)
    monkeypatch.setattr(server, 'api_metrics', lambda: {'modules': [{'id': 'weight', 'label': 'Weight'}]})
    notes = []
    monkeypatch.setattr(actions.metrics, 'create_annotation', lambda body, request, response: notes.append(body) or {'ok': True})
    draft = {'kind': 'metric_note_create', 'id': '00000000-0000-0000-0000-000000000099',
             'metric': 'weight', 'note': 'Travel week', 'start_day': '2026-12-01', 'end_day': '2026-12-03'}
    assert client.post('/api/chat/manage', json={**draft, 'metric': 'task-abc'}).status_code == 409
    assert not notes
    assert client.post('/api/chat/manage', json=draft).status_code == 200
    assert str(notes[0].id) == draft['id'] and notes[0].metric == 'weight'


def test_planning_patch_preserves_existing_restrictions(monkeypatch):
    client = setup(monkeypatch)
    original = actions.planning.PlanningRule(duration_minutes=10, weather='dry', daylight_only=True, rain_preference='jacket')
    version = '2026-12-03T18:00:00Z'
    monkeypatch.setattr(actions.planning, 'planning', lambda *_: {'tasks': [
        {'series_id': 4, 'title': 'Run', 'rule': original.model_dump(), 'updated_at': version}]})
    saves = []
    monkeypatch.setattr(actions.planning, 'save_planning', lambda sid, body, request, expected: saves.append((sid, body, expected)) or {'ok': True})
    response = client.post('/api/chat/manage', json={'kind': 'planning_edit', 'series_id': 4, 'title': 'Run',
        'expected_version': version, 'changes': {'duration_seconds': 1}})
    assert response.status_code == 200, response.text
    assert saves[0][1].duration_seconds == 1
    assert saves[0][1].weather == 'dry' and saves[0][1].daylight_only
    assert saves[0][1].rain_preference == 'jacket'
    response = client.post('/api/chat/manage', json={'kind': 'planning_edit', 'series_id': 4, 'title': 'Run',
        'expected_version': version, 'changes': {'rain_preference': 'dry_only', 'preferred_start': 480,
        'preferred_end': 720, 'indoor_fallback': False, 'scheduling_note': 'Prefer a quiet route'}})
    assert response.status_code == 200
    assert saves[-1][1].rain_preference == 'dry_only'
    assert saves[-1][1].preferred_start == 480 and saves[-1][1].preferred_end == 720
    assert saves[-1][1].indoor_fallback is False
    assert saves[-1][1].scheduling_note == 'Prefer a quiet route'
    assert saves[-1][1].duration_minutes == 10


def test_read_only_connected_event_cannot_be_edited(monkeypatch):
    client = setup(monkeypatch)
    row = {'id': 'external-event', 'title': 'Meeting', 'source': 'google', 'read_only': True, 'updated_at': 'etag1'}
    monkeypatch.setattr(actions.connected, 'external_events', lambda *_, **__: {'events': [row], 'complete': True})
    monkeypatch.setattr(actions.connected, 'delete_external', lambda *_: (_ for _ in ()).throw(AssertionError('Unexpected deletion')))
    response = client.post('/api/chat/manage', json={'kind': 'calendar_remove', 'event_id': row['id'],
        'title': row['title'], 'source': row['source'], 'version': 'etag1', 'day': '2026-12-04'})
    assert response.status_code == 409
