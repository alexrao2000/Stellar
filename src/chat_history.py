"""Account-scoped chat history. The browser never supplies the owner's identity."""
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, JsonValue

from .chat import storage_scope
from .postgrest import PostgrestError

router = APIRouter()


class StoredMessage(BaseModel):
    model_config = ConfigDict(extra='allow')
    id: UUID
    role: Literal['user', 'assistant']
    content: str = Field(max_length=10000)


class Thread(BaseModel):
    id: UUID
    title: str = Field(max_length=3000)
    titleGenerated: bool = False
    updated: int = Field(ge=0, le=9007199254740991)
    messages: list[StoredMessage] = Field(min_length=1, max_length=60)


class ThreadWrite(BaseModel):
    scope: str
    expected: str = Field(pattern=r'^\d{1,18}$')
    thread: Thread


def _rpc(name: str, params: dict) -> list[JsonValue]:
    from .server import _sb

    try:
        return _sb().rpc(name, params).data
    except PostgrestError:
        raise HTTPException(503, 'Conversation sync is temporarily unavailable.') from None


@router.get('/api/chat/threads')
def read_threads(request: Request, response: Response, since: str = Query('0', pattern=r'^\d{1,18}$')):
    response.headers.update({'Cache-Control': 'no-store', 'Vary': 'Cookie'})
    user = getattr(request.state, 'auth_user', None)
    if not user:
        return {'enabled': False, 'threads': []}
    rows = _rpc('stellar_read_threads', {'p_owner': user.id, 'p_since': int(since)})
    return {'enabled': True, 'scope': storage_scope(request), 'threads': rows}


@router.put('/api/chat/threads/{thread_id}')
def save_thread(thread_id: UUID, body: ThreadWrite, request: Request, response: Response):
    response.headers.update({'Cache-Control': 'no-store', 'Vary': 'Cookie'})
    user = getattr(request.state, 'auth_user', None)
    if not user:
        raise HTTPException(401, 'Sign in to sync conversations.')
    if body.scope != storage_scope(request):
        raise HTTPException(403, 'Your account changed. Reopen Chat.')
    if thread_id != body.thread.id:
        raise HTTPException(400, 'The conversation ID does not match.')
    if len(body.thread.model_dump_json().encode()) > 1900000:
        raise HTTPException(413, 'This conversation is too large to sync.')
    result = _rpc('stellar_save_thread', {'p_owner': user.id, 'p_id': str(thread_id),
        'p_expected': int(body.expected), 'p_body': body.thread.model_dump(mode='json', exclude_unset=True)})[0]
    if result.get('conflict'):
        response.status_code = 409
    return result
