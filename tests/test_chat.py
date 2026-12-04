import json
from types import SimpleNamespace

from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import httpx
import pytest

from src import chat, server


def test_chat_requires_an_authenticated_request(monkeypatch):
    monkeypatch.setenv('VERCEL', '1')
    with TestClient(server.app, base_url='https://stellar.example') as client:
        response = client.post('/api/chat/message', headers={'Origin': 'https://stellar.example'},
                               json={'messages': [{'role': 'user', 'content': 'Hello'}]})
        assert response.status_code == 401


@pytest.mark.parametrize(('selection', 'model', 'effort'), [
    ({}, 'gpt-5.4-mini', 'low'),
    ({'model': 'gpt-5.4', 'effort': 'high'}, 'gpt-5.4', 'high'),
])
def test_chat_only_returns_proposals(monkeypatch, selection, model, effort):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(server, '_sb', lambda: (_ for _ in ()).throw(AssertionError('Unexpected database write')))
    inputs = []

    def completion(request):
        inputs.append(json.loads(request.content))
        assert request.headers['authorization'] == 'Bearer fixture'
        assert request.url == httpx.URL('https://api.openai.com/v1/responses')
        assert inputs[-1]['model'] == model and inputs[-1]['reasoning']['effort'] == effort
        assert inputs[-1]['store'] is False
        if len(inputs) == 1:
            output = [
                {'type': 'reasoning', 'id': 'rs_test', 'encrypted_content': 'opaque-fixture', 'summary': []},
                {'id': 'fc_test', 'call_id': 'call_draft', 'type': 'function_call',
                 'name': 'propose_changes', 'arguments': json.dumps({
                    'actions': [{'kind': 'daily_task', 'title': 'Read 20 pages'}],
                })},
            ]
        else:
            output = [{'type': 'message', 'content': [{'type': 'output_text', 'text': 'Review the new daily task.'}]}]
        return httpx.Response(200, json={'output': output})

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(completion), **kwargs),
        Timeout=httpx.Timeout,
        HTTPStatusError=httpx.HTTPStatusError,
        HTTPError=httpx.HTTPError,
    ))
    with TestClient(server.app) as client:
        body = {**selection, 'messages': [{'role': 'user', 'content': 'Add a reading task'}]}
        response = client.post('/api/chat/message', json=body)
        assert response.status_code == 200, response.text
        assert response.headers['cache-control'] == 'no-store'
        assert response.json()['actions'][0]['title'] == 'Read 20 pages'
    continuation = inputs[1]['input']
    assert continuation[-3]['encrypted_content'] == 'opaque-fixture'
    assert continuation[-1]['type'] == 'function_call_output' and continuation[-1]['call_id'] == 'call_draft'
    assert json.loads(continuation[-1]['output']) == {'status': 'awaiting_review', 'count': 1}


@pytest.mark.parametrize('selection', [{'model': 'unsupported'}, {'effort': 'unsupported'}])
def test_chat_rejects_unsupported_selection_before_model_request(monkeypatch, selection):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(chat, 'httpx', SimpleNamespace())
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', json={**selection, 'messages': [{'role': 'user', 'content': 'Hello'}]})
        assert response.status_code == 422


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
