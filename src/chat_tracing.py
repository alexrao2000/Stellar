"""Export bounded chat metadata to Langfuse without prompts, tool inputs, or account IDs."""
from __future__ import annotations

from contextlib import contextmanager
import logging
import os
from secrets import token_hex
from time import time_ns
from urllib.parse import urlsplit

import httpx

log = logging.getLogger(__name__)
TRACE_NAME = 'stellar.chat'


def _attribute(key: str, value: str | int) -> dict:
    field = 'intValue' if isinstance(value, int) else 'stringValue'
    return {'key': key, 'value': {field: str(value)}}


class ChatTrace:
    def __init__(self, model: str, effort: str):
        self.trace_id = token_hex(16)
        self.root_id = token_hex(8)
        self.started = time_ns()
        self.model = model
        self.effort = effort
        self.spans = []
        self.failed = False

    def _span(self, name, kind, start, attrs, failed, *, parent=True):
        attributes = {'langfuse.trace.name': TRACE_NAME, 'langfuse.observation.type': kind,
                      'langfuse.observation.metadata.effort': self.effort, **attrs}
        span = {'traceId': self.trace_id, 'spanId': token_hex(8) if parent else self.root_id,
                'name': name, 'startTimeUnixNano': str(start), 'endTimeUnixNano': str(time_ns()),
                'attributes': [_attribute(key, value) for key, value in attributes.items()],
                'status': {'code': 2 if failed else 1}}
        if parent:
            span['parentSpanId'] = self.root_id
        return span

    @contextmanager
    def observe(self, name, kind, attrs=None):
        started = time_ns()
        attrs = dict(attrs or {})
        failed = False
        try:
            yield attrs
        except Exception:
            failed = True
            raise
        finally:
            self.spans.append(self._span(name, kind, started, attrs, failed or attrs.get('langfuse.observation.metadata.outcome') == 'error'))

    def export(self):
        key = os.getenv('LANGFUSE_PUBLIC_KEY')
        secret = os.getenv('LANGFUSE_SECRET_KEY')
        if not key or not secret:
            return
        try:
            host = urlsplit(os.getenv('LANGFUSE_HOST') or 'https://cloud.langfuse.com')
        except ValueError:
            log.warning('Invalid Langfuse HTTPS origin')
            return
        if host.scheme != 'https' or not host.hostname or host.username or host.password or host.path not in ('', '/') or host.query or host.fragment:
            log.warning('Invalid Langfuse HTTPS origin')
            return
        root = self._span(TRACE_NAME, 'span', self.started, {'langfuse.observation.metadata.model': self.model}, self.failed, parent=False)
        payload = {'resourceSpans': [{'resource': {'attributes': [_attribute('service.name', 'stellar')]},
                                      'scopeSpans': [{'scope': {'name': 'stellar.chat'}, 'spans': [root, *self.spans]}]}]}
        try:
            response = httpx.post(host.geturl().rstrip('/') + '/api/public/otel/v1/traces',
                                  auth=(key, secret), json=payload, timeout=2,
                                  headers={'x-langfuse-ingestion-version': '4'})
            if not response.is_success:
                log.warning('Langfuse rejected Stellar trace with HTTP %s', response.status_code)
            elif response.content:
                result = response.json()
                if isinstance(result, dict) and (result.get('partialSuccess') or {}).get('rejectedSpans'):
                    log.warning('Langfuse rejected some Stellar trace spans')
        except (httpx.HTTPError, ValueError):
            log.warning('Stellar could not export a Langfuse trace')
