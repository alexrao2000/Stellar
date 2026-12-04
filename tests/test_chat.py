import json
from types import SimpleNamespace

from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import httpx

from src import chat, server


def test_chat_reaches_the_gateway_only_for_an_authenticated_request(monkeypatch):
    monkeypatch.setenv('VERCEL', '1')
    with TestClient(server.app, base_url='https://stellar.example') as client:
        response = client.post('/api/chat/message', headers={'Origin': 'https://stellar.example'},
                               json={'messages': [{'role': 'user', 'content': 'Hello'}]})
        assert response.status_code == 401


def test_chat_only_returns_proposals(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('AI_GATEWAY_API_KEY', 'fixture')
    monkeypatch.setattr(server, '_sb', lambda: (_ for _ in ()).throw(AssertionError('Unexpected database write')))
    inputs = []

    def completion(request):
        inputs.append(json.loads(request.content))
        assert request.headers['authorization'] == 'Bearer fixture'
        if len(inputs) == 1:
            message = {'tool_calls': [{
                'id': 'draft', 'type': 'function',
                'function': {'name': 'propose_changes', 'arguments': json.dumps({
                    'actions': [{'kind': 'daily_task', 'title': 'Read 20 pages'}],
                })},
            }]}
        else:
            message = {'content': 'Review the new daily task.'}
        return httpx.Response(200, json={'choices': [{'message': message}]})

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(completion), **kwargs),
        HTTPError=httpx.HTTPError,
    ))
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', json={'messages': [{'role': 'user', 'content': 'Add a reading task'}]})
        assert response.status_code == 200, response.text
        assert response.headers['cache-control'] == 'no-store'
        assert response.json()['actions'][0]['title'] == 'Read 20 pages'
    assert json.loads(inputs[1]['messages'][-1]['content']) == {'status': 'awaiting_review', 'count': 1}


def test_chat_calendar_only_sends_busy_times_for_connected_events(monkeypatch):
    request = object()
    interval = {'starts_at': '2026-12-04T15:00:00Z', 'ends_at': '2026-12-04T16:00:00Z', 'all_day': False}
    monkeypatch.setattr(chat, 'events', lambda *args: JSONResponse({'events': [
        {**interval, 'title': 'Local event', 'notes': 'private local notes'},
    ]}))

    def connected(received, response, start, end):
        assert received is request
        return {'complete': True, 'events': [
            {**interval, 'title': 'Private external event', 'notes': 'Private attendees', 'blocks_time': True},
            {**interval, 'title': 'Free event', 'blocks_time': False},
        ]}

    monkeypatch.setattr(chat, 'external_events', connected)
    result = chat._read(request, {'area': 'calendar', 'day': '2026-12-04'})
    assert result['external_busy'] == [interval]
    assert result['stellar'] == [{**interval, 'title': 'Local event'}]
