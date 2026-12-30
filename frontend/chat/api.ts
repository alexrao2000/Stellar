import type { ChatReply, Message, PlanQuery, PlanResult, Proposal, SavedSlot, Selection, StreamEvent, StreamUpdate } from './types';

type Place = { name: string; latitude: number; longitude: number };
type ChatRequest = Selection & { messages: Pick<Message, 'role' | 'content'>[]; place?: Place };

export function readPlace(): { place?: Place } {
  try {
    const { name, latitude, longitude } = JSON.parse(localStorage.getItem('stellar:weather:place') ?? 'null') || {};
    if (typeof name === 'string' && name.trim() && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
      return { place: { name: name.slice(0, 120), latitude, longitude } };
    }
  } catch {}
  return {};
}

export async function requestReply(body: ChatRequest, signal: AbortSignal, update: (event: StreamUpdate) => void): Promise<ChatReply> {
  const response = await fetch('/api/chat/message', {
    method: 'POST', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = await response.json().catch(() => ({}));
    if (response.ok && typeof data.text === 'string') return data;
    throw new Error(typeof data.detail === 'string' ? data.detail : 'Stellar could not start this reply.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Stellar could not start this reply.');
  const decoder = new TextDecoder();
  let buffer = '';
  let reply: ChatReply | undefined;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event: StreamEvent = JSON.parse(line.slice(5));
        if (event.type === 'error') throw new Error(event.message);
        if (event.type === 'done') reply = event.reply;
        else update(event);
      }
      if (done && reply) return reply;
      if (done) throw new Error('The reply was interrupted. Send your message again to retry.');
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function write<T = unknown>(url: string, body: object, method = 'POST'): Promise<T> {
  const response = await fetch(url, {
    method, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Stellar could not finish this request.');
  return data;
}

export async function planTask(query: PlanQuery, tz: string, slots: SavedSlot[] = []): Promise<PlanResult> {
  const planner = await import('/app-assets/chat-planner.js?v=7');
  return planner.planTask(query, tz, slots);
}

export function writeReservation(id: string, title: string, series: number, starts: string, ends: string, indoor = false) {
  return write('/api/calendar/events', {
    id, title: indoor ? title + ' (Indoors)' : title, task_title: title, task_series_id: series, kind: 'task', starts_at: starts, ends_at: ends,
  });
}

export function writeProposal(action: Proposal) {
  switch (action.kind) {
    case 'daily_task':
      return write('/api/series', { title: action.title, optional: action.optional,
        starts_on: action.starts_on, deadline_minutes: action.deadline_minutes });
    case 'report':
      return write('/api/day/' + encodeURIComponent(action.day) + '/report',
        { title: action.title, state: action.state, expected_state: action.expected_state });
    case 'reserve':
      return writeReservation(action.id, action.title, action.series_id, action.starts_at, action.ends_at);
    case 'weight':
      return write('/api/day/' + encodeURIComponent(action.day) + '/weight?' + new URLSearchParams({ lbs: String(action.lbs) }), {});
    case 'wake':
      return write('/api/day/' + encodeURIComponent(action.day) + '/wake?' + new URLSearchParams({ time: action.time }), {});
    case 'star_create':
    case 'star_rename':
    case 'star_note':
    case 'star_resolve':
    case 'star_reminder':
    case 'star_link':
    case 'task_edit':
    case 'task_stop':
    case 'task_resume':
    case 'star_move':
    case 'star_remove':
    case 'task_order':
    case 'completion_time':
    case 'starter_task':
    case 'task_lifecycle':
    case 'calendar_create':
    case 'calendar_edit':
    case 'calendar_remove':
    case 'metric_note_create':
    case 'metric_note_edit':
    case 'metric_note_remove':
    case 'planning_edit':
      return write('/api/chat/manage', action);
    default:
      throw new Error('This change is unavailable.');
  }
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Stellar could not finish this request.';
}
