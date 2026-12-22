from base64 import b64encode
from contextlib import asynccontextmanager
from io import BytesIO
import json
from types import SimpleNamespace
import wave

from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import httpx
import pytest
from pydantic import ValidationError

from src import chat, chat_speech, chat_tracing, server


def test_chat_requires_an_authenticated_request(monkeypatch):
    monkeypatch.setenv('VERCEL', '1')
    with TestClient(server.app, base_url='https://stellar.example') as client:
        response = client.post('/api/chat/message', headers={'Origin': 'https://stellar.example'},
                               json={'messages': [{'role': 'user', 'content': 'Hello'}]})
        assert response.status_code == 401
        response = client.post('/api/chat/title', headers={'Origin': 'https://stellar.example'},
                               json={'opening': 'Hello'})
        assert response.status_code == 401
        response = client.post('/api/chat/speech', headers={'Origin': 'https://stellar.example'},
                               json={'text': 'Hello'})
        assert response.status_code == 401


@pytest.mark.parametrize('provider_status', [200, 503])
def test_read_aloud_returns_private_audio(monkeypatch, provider_status):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    pcm = b'\x00\x00' * 24

    class SpeechStream:
        async def send(self, message):
            payload = json.loads(message)
            assert payload['type'] == 'response.create'
            response = payload['response']
            assert response['input'][0]['content'][0]['text'] == 'Find time to take a walk.'
            assert response['output_modalities'] == ['audio']
            assert response['audio']['output']['voice'] == 'marin'

        async def __aiter__(self):
            if provider_status != 200:
                yield json.dumps({'type': 'error'})
                return
            yield json.dumps({'type': 'response.output_audio.delta', 'delta': b64encode(pcm).decode()})
            yield json.dumps({'type': 'response.done', 'response': {'status': 'completed'}})

    @asynccontextmanager
    async def connect(url, *, additional_headers, **kwargs):
        assert url == 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini'
        assert additional_headers['Authorization'] == 'Bearer fixture'
        yield SpeechStream()

    monkeypatch.setattr(chat_speech, 'connect', connect)
    with TestClient(server.app) as client:
        assert client.post('/api/chat/speech', json={'text': ' '}).status_code == 422
        assert client.post('/api/chat/speech', json={'text': 'a' * 3601}).status_code == 422
        response = client.post('/api/chat/speech', json={'text': 'Find time to take a walk.'})
        assert response.status_code == provider_status
        if response.is_success:
            assert response.headers['content-type'] == 'audio/wav'
            assert response.headers['cache-control'] == 'private, no-store'
            with wave.open(BytesIO(response.content)) as wav:
                assert (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, 24000)
                assert wav.readframes(wav.getnframes()) == pcm


@pytest.mark.parametrize(('status', 'candidate', 'expected'), [
    (200, 'Running Around Meetings', 'Running Around Meetings'),
    (200, 'Weekly Plan...', None),
    (503, '', None),
])
def test_chat_title_uses_a_small_independent_model(monkeypatch, status, candidate, expected):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(chat.ChatTrace, 'export', lambda *_: None)
    opening = 'Find a good time to run around my meetings.'

    def completion(url, **options):
        assert url == 'https://api.openai.com/v1/responses'
        body = options['json']
        assert body['input'] == opening
        assert body['model'] == 'gpt-6-luna' and body['reasoning']['effort'] == 'none'
        assert body['store'] is False and 'tools' not in body
        return httpx.Response(status, request=httpx.Request('POST', url), json={
            'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': candidate}]}],
        })

    monkeypatch.setattr(chat.httpx, 'post', completion)
    with TestClient(server.app) as client:
        response = client.post('/api/chat/title', json={'opening': opening, 'model': 'gpt-5.4'})
        assert response.status_code == 200
        assert response.headers['cache-control'] == 'no-store'
        assert response.json() == {'title': expected}


@pytest.mark.parametrize(('selection', 'model', 'effort'), [
    ({}, 'gpt-6-luna', 'low'),
    ({'model': 'gpt-5.4-mini'}, 'gpt-5.4-mini', 'low'),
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


def test_auto_chat_uses_one_model_with_adaptive_effort_and_a_bounded_fallback(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    calls = []

    def completion(request):
        body = json.loads(request.content)
        calls.append(body)
        if len(calls) == 2:
            return httpx.Response(200, json={'output': [], 'incomplete_details': {'reason': 'max_output_tokens'}})
        return httpx.Response(200, json={'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': 'Reply'}]}]})

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(completion), **kwargs),
        Timeout=httpx.Timeout, HTTPStatusError=httpx.HTTPStatusError, HTTPError=httpx.HTTPError,
    ))
    with TestClient(server.app) as client:
        history = [{'role': 'user', 'content': 'Where do I see my calendar?'}, {'role': 'assistant', 'content': 'Open Calendar.'}]
        first = client.post('/api/chat/message', json={'messages': history[:1], 'model': 'auto', 'effort': 'xhigh'})
        assert first.json()['route'] == {'model': 'gpt-6-luna', 'effort': 'low'}
        history.append({'role': 'user', 'content': 'Prioritize my tasks around calendar conflicts.'})
        second = client.post('/api/chat/message', json={'messages': history, 'model': 'auto'})
        assert second.json()['route'] == {'model': 'gpt-5.4-mini', 'effort': 'low'}
    assert [(call['model'], call['reasoning']['effort']) for call in calls] == [
        ('gpt-6-luna', 'low'), ('gpt-6-luna', 'medium'), ('gpt-5.4-mini', 'low'),
    ]
    assert calls[1]['input'] == calls[2]['input'] == history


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


def test_chat_hands_the_browser_a_typed_calendar_plan(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(chat, '_read', lambda *_: pytest.fail('The browser planner owns the calendar reads'))

    def completion(request):
        body = json.loads(request.content)
        assert any(tool['name'] == 'plan_task' for tool in body['tools'])
        return httpx.Response(200, json={'output': [{'type': 'function_call', 'name': 'plan_task', 'call_id': 'call_plan',
            'arguments': json.dumps({'task': 'Run', 'duration_seconds': 600, 'days': 7, 'outdoor': True,
                                     'constraints': {'earliest': 480, 'latest': 720, 'buffer_minutes': 10}})}]})

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(completion), **kwargs),
        Timeout=httpx.Timeout, HTTPStatusError=httpx.HTTPStatusError, HTTPError=httpx.HTTPError,
    ))
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', json={'model': 'gpt-5.4-mini',
                               'messages': [{'role': 'user', 'content': 'Find me a run time.'}]})
        assert response.status_code == 200, response.text
        assert response.json() == {'text': '', 'actions': [], 'calendar_changed': False, 'plan': {
            'task': 'Run', 'duration_seconds': 600, 'days': 7, 'outdoor': True,
            'constraints': {'earliest': 480, 'latest': 720, 'buffer_minutes': 10},
        }}


@pytest.mark.parametrize('summaries_available', [True, False])
def test_chat_streams_only_public_summaries_text_and_tool_status(monkeypatch, summaries_available):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(chat, '_read', lambda *_: {'private': 'tool-result-only'})
    calls = []
    reasoning = {'type': 'reasoning', 'id': 'rs_demo', 'encrypted_content': 'opaque-provider-data',
                 'summary': [{'type': 'summary_text', 'text': 'I will check for free time.'}] if summaries_available else []}
    tool = {'type': 'function_call', 'name': 'read_account', 'call_id': 'call_demo',
            'arguments': '{"area":"calendar"}'}

    def provider(request):
        body = json.loads(request.content)
        calls.append(body)
        assert body['stream'] and not body['store']
        if not summaries_available and 'summary' in body['reasoning']:
            return httpx.Response(400, json={'error': {'param': 'reasoning.summary', 'message': 'Unsupported'}})
        if any(item.get('type') == 'function_call_output' for item in body['input']):
            assert reasoning in body['input']
            assert 'tool-result-only' in body['input'][-1]['output']
            events = [
                {'type': 'response.output_text.delta', 'delta': 'Try '},
                {'type': 'response.output_text.delta', 'delta': '10 AM.'},
                {'type': 'response.completed', 'response': {
                    'output': [{'type': 'message', 'content': [{'text': 'Try 10 AM.'}]}],
                }},
            ]
        else:
            events = [{'type': 'response.reasoning_text.delta', 'delta': 'private-chain-of-thought'}]
            if summaries_available:
                events.append({'type': 'response.reasoning_summary_text.delta', 'delta': 'I will check',
                               'item_id': 'rs_demo', 'summary_index': 0})
            events.append({'type': 'response.completed', 'response': {'output': [reasoning, tool]}})
        return httpx.Response(200, headers={'Content-Type': 'text/event-stream'},
                              text=''.join('data: ' + json.dumps(event) + '\n\n' for event in events))

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(provider), **kwargs),
        Timeout=httpx.Timeout, HTTPStatusError=httpx.HTTPStatusError, HTTPError=httpx.HTTPError,
    ))
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', headers={'Accept': 'text/event-stream'},
                               json={'messages': [{'role': 'user', 'content': 'Find time to read.'}]})
    assert response.status_code == 200
    assert response.headers['content-type'].startswith('text/event-stream')
    assert 'content-encoding' not in response.headers
    updates = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith('data:')]
    assert updates[0] == {'type': 'start'}
    assert [event['status'] for event in updates if event['type'] == 'tool'] == ['running', 'done']
    assert any(event.get('label') == 'Check calendar availability' for event in updates)
    assert [event['delta'] for event in updates if event['type'] == 'text'] == ['Try ', '10 AM.']
    assert updates[-1]['reply']['text'] == 'Try 10 AM.'
    assert ('I will check for free time.' in response.text) is summaries_available
    assert all(value not in response.text for value in ('private-chain-of-thought', 'opaque-provider-data', 'tool-result-only'))
    assert len(calls) == (2 if summaries_available else 3)


def test_chat_exports_only_trace_metadata(monkeypatch):
    monkeypatch.setenv('LANGFUSE_PUBLIC_KEY', 'public-fixture')
    monkeypatch.setenv('LANGFUSE_SECRET_KEY', 'secret-fixture')
    monkeypatch.setenv('LANGFUSE_HOST', 'https://trace.example')
    calls = []

    def export(url, **options):
        calls.append(options['json'])
        assert url == 'https://trace.example/api/public/otel/v1/traces'
        assert options['auth'] == ('public-fixture', 'secret-fixture')
        return httpx.Response(200, json={})

    monkeypatch.setattr(chat_tracing.httpx, 'post', export)
    trace = chat_tracing.ChatTrace('gpt-5.4-mini', 'low')
    with trace.observe('openai.responses', 'generation', {'gen_ai.request.model': 'gpt-5.4-mini'}) as meta:
        meta['gen_ai.usage.input_tokens'] = 50
    with trace.observe('plan_task', 'tool'):
        pass
    trace.export()
    spans = calls[0]['resourceSpans'][0]['scopeSpans'][0]['spans']
    assert [span['name'] for span in spans] == ['stellar.chat', 'openai.responses', 'plan_task']
    assert all(span['parentSpanId'] == spans[0]['spanId'] for span in spans[1:])
    assert {'key': 'gen_ai.usage.input_tokens', 'value': {'intValue': '50'}} in spans[1]['attributes']
    assert all('input' not in attr['key'] or attr['key'].startswith('gen_ai.usage.')
               for span in spans for attr in span['attributes'])


def test_chat_reads_metrics_from_any_date_range(monkeypatch):
    # The chat once saw only the 14 days ending on `day`, so older records were out of reach.
    monkeypatch.setattr(server, '_today', lambda: '2026-12-09')
    monkeypatch.setattr(server, 'api_weights', lambda: [
        {'d': '2025-12-31', 'w': 180.0}, {'d': '2026-10-02', 'w': 178.4},
        {'d': '2026-10-30', 'w': 177.9}, {'d': '2026-12-08', 'w': 176.0},
    ])
    monkeypatch.setattr(server, 'api_wake', lambda: [{'d': '2026-10-15', 'time': '6:40 AM', 'w': 6.67}])
    tool = next(tool for tool in chat.TOOLS if tool['name'] == 'read_account')
    assert {'start', 'end'} <= set(tool['parameters']['properties'])

    result = chat._read(object(), {'area': 'metrics', 'start': '2026-10-01', 'end': '2026-10-31'})
    assert result['weight_lbs'] == [{'d': '2026-10-02', 'w': 178.4}, {'d': '2026-10-30', 'w': 177.9}]
    assert result['wake_times'] == [{'d': '2026-10-15', 'time': '6:40 AM', 'w': 6.67}]
    assert (result['start'], result['end']) == ('2026-10-01', '2026-10-31')

    recent = chat._read(object(), {'area': 'metrics'})
    assert recent['weight_lbs'] == [{'d': '2026-12-08', 'w': 176.0}]


def test_chat_reads_task_records_over_a_date_range(monkeypatch):
    def task_range(start, end, response):
        assert (start, end) == ('2026-09-01', '2026-10-31')
        return {'days': {
            '2026-09-03': [{'title': 'Run', 'day': '2026-09-03', 'report_state': 'done', 'notes': 'Easy 5k'},
                           {'title': 'Weigh yourself', 'day': '2026-09-03', 'report_state': 'done', 'weight_lbs': 179.2}],
            '2026-10-20': [{'title': 'Run', 'day': '2026-10-20', 'report_state': 'missed', 'notes': ''}],
        }}

    monkeypatch.setattr(server, 'api_range', task_range)
    result = chat._read(object(), {'area': 'tasks', 'start': '2026-09-01', 'end': '2026-10-31', 'title': 'run'})
    assert result['tasks'] == [
        {'day': '2026-09-03', 'title': 'Run', 'status': 'done', 'notes': 'Easy 5k'},
        {'day': '2026-10-20', 'title': 'Run', 'status': 'missed'},
    ]
    assert result['truncated'] is False
    assert 'error' in chat._read(object(), {'area': 'tasks', 'start': '2025-01-01', 'end': '2026-12-31'})


def test_chat_summarizes_a_year_of_task_records_in_storage_sized_reads(monkeypatch):
    asked = []

    def task_range(start, end, response):
        asked.append((start, end))
        return {'days': {start: [{'title': 'Run', 'day': start, 'report_state': 'incomplete'},
                                 {'title': 'Floss', 'day': start, 'report_state': 'done'}]}}

    monkeypatch.setattr(server, 'api_range', task_range)
    result = chat._read(object(), {'area': 'tasks', 'start': '2026-01-01', 'end': '2026-12-09'})
    assert asked[0] == ('2026-01-01', '2026-03-03') and asked[-1][1] == '2026-12-09'
    assert all((chat.date.fromisoformat(end) - chat.date.fromisoformat(start)).days < chat.TASK_RANGE_DAYS
               for start, end in asked)
    assert result['counts_by_task'] == {'Run': {'incomplete': len(asked)}, 'Floss': {'done': len(asked)}}
    assert 'counts_by_task' in chat._read(object(), {'area': 'tasks', 'start': '2026-12-01', 'end': '2026-12-09',
                                                     'summary': True})


def test_chat_day_reads_include_notes_and_weight(monkeypatch):
    monkeypatch.setattr(server, 'api_day', lambda day, response: [
        {'title': 'Weigh yourself', 'day': day, 'report_state': 'done', 'optional': False,
         'weight_lbs': 145.1, 'notes': 'Current Weight: 145.1 lbs'},
        {'title': 'Floss', 'day': day, 'report_state': 'done', 'optional': True, 'notes': None}])
    monkeypatch.setattr(server, '_definitions', lambda: [])
    monkeypatch.setattr(server, '_recorded_report_state', lambda row: row['report_state'])
    tasks = chat._read(object(), {'area': 'tasks', 'day': '2026-12-08'})['tasks']
    assert tasks[0]['weight_lbs'] == 145.1 and tasks[0]['notes'] == 'Current Weight: 145.1 lbs'
    assert 'notes' not in tasks[1] and 'weight_lbs' not in tasks[1]


def test_chat_drafts_weigh_ins_and_wake_times_and_explains_rejected_drafts(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(server, '_sb', lambda: (_ for _ in ()).throw(AssertionError('Unexpected database write')))
    monkeypatch.setattr(server, '_today', lambda: '2026-12-09')
    inputs = []
    drafts = [[{'kind': 'weight', 'day': '2026-12-09', 'lbs': 1502}],
              [{'kind': 'weight', 'day': '2026-12-09', 'lbs': 150.2}, {'kind': 'wake', 'day': '2026-12-09', 'time': '6:45'}]]

    def completion(request):
        inputs.append(json.loads(request.content))
        if len(inputs) <= len(drafts):
            output = [{'id': f'fc_{len(inputs)}', 'call_id': f'call_{len(inputs)}', 'type': 'function_call',
                       'name': 'propose_changes', 'arguments': json.dumps({'actions': drafts[len(inputs) - 1]})}]
        else:
            output = [{'type': 'message', 'content': [{'type': 'output_text', 'text': 'Review both entries.'}]}]
        return httpx.Response(200, json={'output': output})

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(completion), **kwargs),
        Timeout=httpx.Timeout, HTTPStatusError=httpx.HTTPStatusError, HTTPError=httpx.HTTPError))
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', json={'messages': [{'role': 'user', 'content': 'Log 150.2 lb, woke at 6:45'}]})
    assert response.status_code == 200, response.text
    assert [{k: v for k, v in action.items() if k != 'id'} for action in response.json()['actions']] == [
        {'kind': 'weight', 'day': '2026-12-09', 'lbs': 150.2}, {'kind': 'wake', 'day': '2026-12-09', 'time': '06:45'}]
    rejected = json.loads(inputs[1]['input'][-1]['output'])['error']
    assert 'lbs' in rejected and '500' in rejected
    assert 'Wednesday 2026-12-09, the local time is ' in inputs[0]['instructions']
    assert inputs[0]['parallel_tool_calls'] is True


def _forecast_fixture(latitude, longitude):
    return {'timezone': 'Asia/Tokyo', 'utc_offset_seconds': 32400,
            'current': {'temperature_2m': 9.5, 'apparent_temperature': 7.0, 'weather_code': 1, 'wind_speed_10m': 6},
            'daily': {'time': [1765206000], 'temperature_2m_max': [12.0], 'temperature_2m_min': [4.0],
                      'precipitation_probability_max': [10], 'weather_code': [1]},
            'asked': (latitude, longitude)}


def test_chat_reads_weather_for_any_named_place(monkeypatch):
    from src import weather
    asked = []
    monkeypatch.setattr(weather, 'cities', lambda response, name: {'results': [
        {'name': 'Tokyo', 'admin1': 'Tokyo', 'country': 'Japan', 'latitude': 35.69, 'longitude': 139.69}]})
    monkeypatch.setattr(weather, 'forecast', lambda response, latitude, longitude: asked.append((latitude, longitude))
                        or _forecast_fixture(latitude, longitude))
    saved = chat.SavedPlace(name='Portland', latitude=45.5, longitude=-122.7)

    result = chat._read(object(), {'area': 'weather', 'location': 'Tokyo'}, saved)
    assert result['place'] == 'Tokyo, Tokyo, Japan'
    assert result['days'] == [{'date': '2025-12-09', 'high_c': 12.0, 'low_c': 4.0, 'rain_chance_percent': 10, 'weather_code': 1}]
    assert chat._read(object(), {'area': 'weather'}, saved)['place'] == 'Portland'
    assert asked == [(35.69, 139.69), (45.5, -122.7)]
    assert 'error' in chat._read(object(), {'area': 'weather'}, None)
    monkeypatch.setattr(weather, 'cities', lambda response, name: {})
    assert 'error' in chat._read(object(), {'area': 'weather', 'location': 'Nowhere'}, saved)


def test_chat_plans_can_name_a_place_and_requests_carry_the_saved_city(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    seen = {}

    def read(request, args, place):
        seen['place'] = place
        return {'ok': True}

    monkeypatch.setattr(chat, '_read', read)
    replies = iter([
        {'output': [{'type': 'function_call', 'name': 'read_account', 'call_id': 'call_w',
                     'arguments': json.dumps({'area': 'weather'})}]},
        {'output': [{'type': 'function_call', 'name': 'plan_task', 'call_id': 'call_plan',
                     'arguments': json.dumps({'task': 'Run', 'days': 3, 'outdoor': True, 'location': 'Seattle'})}]},
    ])
    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=next(replies))), **kwargs),
        Timeout=httpx.Timeout, HTTPStatusError=httpx.HTTPStatusError, HTTPError=httpx.HTTPError,
    ))
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', json={
            'model': 'gpt-5.4-mini', 'place': {'name': 'Portland', 'latitude': 45.5, 'longitude': -122.7},
            'messages': [{'role': 'user', 'content': 'When can I run in Seattle?'}]})
    assert response.status_code == 200, response.text
    assert response.json()['plan']['location'] == 'Seattle'
    assert seen['place'].name == 'Portland'



def _chat_with_calls(monkeypatch, calls):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setenv('OPENAI_API_KEY', 'fixture')
    monkeypatch.setattr(server, '_today', lambda: '2026-12-09')
    inputs = []

    def completion(request):
        inputs.append(json.loads(request.content))
        step = len(inputs) - 1
        if step < len(calls):
            output = [{'id': f'fc_{step}_{n}', 'call_id': f'call_{step}_{n}', 'type': 'function_call',
                       'name': 'add_calendar_event', 'arguments': json.dumps(args)} for n, args in enumerate(calls[step])]
        else:
            output = [{'type': 'message', 'content': [{'type': 'output_text', 'text': 'Added.'}]}]
        return httpx.Response(200, json={'output': output})

    monkeypatch.setattr(chat, 'httpx', SimpleNamespace(
        Client=lambda **kwargs: httpx.Client(transport=httpx.MockTransport(completion), **kwargs),
        Timeout=httpx.Timeout, HTTPStatusError=httpx.HTTPStatusError, HTTPError=httpx.HTTPError))
    with TestClient(server.app) as client:
        response = client.post('/api/chat/message', json={'messages': [{'role': 'user', 'content': 'Add my dentist visit'}]})
    assert response.status_code == 200, response.text
    return response.json(), inputs


def test_chat_adds_calendar_events_directly(monkeypatch):
    saved = []

    def create(body, request):
        saved.append(body)
        return {**body.row(), 'id': str(body.id)}

    monkeypatch.setattr(chat, 'create_event', create)
    dentist = {'title': 'Dentist', 'notes': 'Bring forms', 'starts_at': '2026-12-11T14:00:00-08:00',
               'ends_at': '2026-12-11T15:00:00-08:00'}
    trip = {'title': 'Trip', 'all_day': True, 'starts_at': '2026-12-20T00:00:00-08:00', 'ends_at': '2026-12-22T00:00:00-08:00'}
    reply, inputs = _chat_with_calls(monkeypatch, [[{**dentist, 'ends_at': '2026-12-11T13:00:00-08:00'}], [dentist, trip]])
    assert [(event.title, event.kind, event.all_day) for event in saved] == [('Dentist', 'event', False), ('Trip', 'event', True)]
    assert saved[0].notes == 'Bring forms'
    assert reply['calendar_changed'] is True and reply['actions'] == []
    assert 'end after it starts' in json.loads(inputs[1]['input'][-1]['output'])['error']
    results = [json.loads(item['output']) for item in inputs[2]['input'] if item.get('type') == 'function_call_output'][-2:]
    assert [result['status'] for result in results] == ['saved', 'saved']
    assert 'add_calendar_event' in inputs[0]['instructions']
    assert 'add_calendar_event' in {tool['name'] for tool in inputs[0]['tools']}


def test_chat_reports_calendar_write_failures_and_caps_events(monkeypatch):
    from src.postgrest import PostgrestError
    attempts = []

    def create(body, request):
        attempts.append(body)
        if len(attempts) == 1:
            raise PostgrestError('connection reset')
        return {**body.row(), 'id': str(body.id)}

    monkeypatch.setattr(chat, 'create_event', create)
    event = {'title': 'Call', 'starts_at': '2026-12-11T09:00:00-08:00', 'ends_at': '2026-12-11T09:30:00-08:00'}
    reply, inputs = _chat_with_calls(monkeypatch, [[event], [event] * 6])
    first = json.loads(inputs[1]['input'][-1]['output'])
    assert first == {'error': 'The calendar could not be updated. Nothing was saved.'}
    later = [json.loads(item['output']) for item in inputs[2]['input'] if item.get('type') == 'function_call_output'][-6:]
    assert [result.get('status') for result in later] == ['saved'] * 5 + [None]
    assert 'At most 5' in later[-1]['error'] and len(attempts) == 6 and reply['calendar_changed'] is True


@pytest.mark.parametrize('event', [
    {'starts_at': '2026-12-11T14:00:00', 'ends_at': '2026-12-11T15:00:00'},
    {'starts_at': '2026-12-01T00:00:00-08:00', 'ends_at': '2027-01-05T00:00:00-08:00'},
    {'all_day': True, 'starts_at': '2026-12-11T09:00:00-08:00', 'ends_at': '2026-12-12T00:00:00-08:00'},
])
def test_calendar_events_reject_invalid_times(event):
    with pytest.raises(ValidationError):
        chat.NewEvent.model_validate({'title': 'Dentist', **event})



@pytest.mark.parametrize('action, expected', [
    ({'kind': 'star_create', 'title': 'Collect parcel', 'remind_at': '2026-12-22T17:00:00-08:00'}, 'star_create'),
    ({'kind': 'star_rename', 'star_id': 4, 'title': 'Collect parcel', 'new_title': 'Collect package'}, 'star_rename'),
    ({'kind': 'star_note', 'star_id': 4, 'title': 'Collect parcel', 'notes': 'Bring ID'}, 'star_note'),
    ({'kind': 'star_resolve', 'star_id': 4, 'title': 'Collect parcel', 'done': True}, 'star_resolve'),
    ({'kind': 'star_resolve', 'star_id': 4, 'title': 'Collect parcel', 'done': False,
      'expected_resolved_at': '2026-12-21T18:00:00Z'}, 'star_resolve'),
    ({'kind': 'star_link', 'before_id': 4, 'before_title': 'Collect parcel', 'after_id': 8,
      'after_title': 'Return parcel', 'linked': True}, 'star_link'),
    ({'kind': 'star_reminder', 'star_id': 4, 'title': 'Collect parcel', 'at': None}, 'star_reminder'),
    ({'kind': 'task_edit', 'series_id': 12, 'title': 'Read', 'changes': {'deadline_minutes': None}}, 'task_edit'),
    ({'kind': 'task_stop', 'series_id': 12, 'title': 'Read', 'last_day': '2026-12-31'}, 'task_stop'),
    ({'kind': 'task_resume', 'series_id': 12, 'title': 'Read'}, 'task_resume'),
])
def test_management_review_action_schema(action, expected):
    validated = chat.Actions.validate_python([action])[0]
    result = validated.model_dump(mode='json')
    assert result['kind'] == expected
    if expected == 'task_edit':
        assert result['changes'] == {'deadline_minutes': None}


def test_manage_checks_target_before_using_existing_handlers(monkeypatch):
    monkeypatch.setenv('AUTH_ENABLED', 'false')
    monkeypatch.delenv('VERCEL', raising=False)
    monkeypatch.setattr(server, '_pool_state', lambda **kwargs: {
        'tasks': [{'id': 4, 'title': 'Collect parcel'}, {'id': 8, 'title': 'Return parcel'}], 'edges': []})
    monkeypatch.setattr(server, 'api_task_settings', lambda: {'tasks': [{'id': 12, 'title': 'Read'}]})
    calls = []
    monkeypatch.setattr(server, 'api_pool_link', lambda before, after: calls.append(('link', before, after)) or {'ok': True})
    monkeypatch.setattr(server, 'api_change_task', lambda series, body: calls.append(
        ('edit', series, body.model_dump(exclude_unset=True))) or {'ok': True})
    with TestClient(server.app) as client:
        link = {'kind': 'star_link', 'before_id': 4, 'before_title': 'Collect parcel',
                'after_id': 8, 'after_title': 'Return parcel'}
        assert client.post('/api/chat/manage', json={**link, 'after_title': 'Wrong star'}).status_code == 409
        assert calls == []
        assert client.post('/api/chat/manage', json=link).status_code == 200
        assert calls[-1] == ('link', 4, 8)
        edit = {'kind': 'task_edit', 'series_id': 12, 'title': 'Read', 'from_day': '2026-12-21',
                'changes': {'optional': True}}
        assert client.post('/api/chat/manage', json=edit).status_code == 200
        assert calls[-1] == ('edit', 12, {'optional': True, 'from_day': '2026-12-21'})
        assert client.post('/api/chat/manage', json={**edit, 'changes': {}}).status_code == 422


def test_constellations_read_can_find_resolved_star_and_reminder(monkeypatch):
    def pool(response, resolved=False):
        assert resolved is True
        return {'tasks': [{'id': 4, 'title': 'Collect parcel', 'notes': 'Bring ID',
                           'resolved_at': '2026-12-21T18:00:00Z'},
                          {'id': 8, 'title': 'Return parcel', 'remind_at': '2026-12-22T18:00:00Z'}],
                'edges': [{'before_id': 4, 'after_id': 8}]}
    monkeypatch.setattr(server, 'api_pool', pool)
    data = chat._read(object(), {'area': 'constellations', 'include_resolved': True, 'title': 'Collect parcel'})
    assert data['resolved_stars'][0]['notes'] == 'Bring ID'
    assert data['open_stars'][0]['remind_at'] == '2026-12-22T18:00:00Z'
    assert data['dependencies'] == [{'before_id': 4, 'after_id': 8}]
