/* Pull only changed conversations. Compare-and-set writes keep a stale tab
   from replacing messages, booked slots, or action receipts from another device. */
import type { Thread, Message, Proposal } from './types';

interface RemoteThread { version: string; body: Thread }
interface HistoryPage { enabled: boolean; scope: string; threads: RemoteThread[] }

function mergeAction(local: Proposal, remote: Proposal): Proposal {
  if (remote.result || !local.result && remote.pendingWrite) return remote;
  return local;
}

function mergeMessage(local: Message, remote: Message): Message {
  const actions = new Map(remote.actions?.map(action => [action.id, action]));
  const result = { ...local };
  if (local.actions) result.actions = local.actions.map(action => {
    const previous = actions.get(action.id);
    return previous ? mergeAction(action, previous) : action;
  });
  if (local.plan && remote.plan) {
    const saved = new Set(remote.plan.slots.filter(slot => slot.saved).map(slot => slot.id));
    result.plan = { ...local.plan, rulesSaved: local.plan.rulesSaved || remote.plan.rulesSaved,
      indoor: remote.plan.indoor?.saved ? remote.plan.indoor : local.plan.indoor,
      slots: local.plan.slots.map(slot => saved.has(slot.id) ? { ...slot, saved: true } : slot) };
  }
  return result;
}

function mergeThreads(local: Thread, remote: Thread): Thread {
  const messages = new Map(remote.messages.map(message => [message.id, message]));
  for (const message of local.messages) {
    const prior = messages.get(message.id);
    messages.set(message.id, prior ? mergeMessage(message, prior) : message);
  }
  const title = remote.titleGenerated && !local.titleGenerated ? remote : local;
  return { ...title, updated: Math.max(local.updated, remote.updated), messages: [...messages.values()].slice(-60) };
}

export class HistorySync {
  private cursor = '0';
  private readonly versions = new Map<string, string>();
  private readonly dirty = new Set<string>();
  private readonly controller = new AbortController();
  private enabled?: boolean;
  private job?: Promise<boolean>;
  private refreshPending = false;
  private retryTimer?: number;

  constructor(private scope: string, private rows: Map<string, Thread>, private receive: (row: Thread) => void) {
    for (const id of rows.keys()) this.dirty.add(id);
  }

  stop() {
    this.controller.abort();
    window.clearTimeout(this.retryTimer);
  }

  changed(id: string) {
    this.dirty.add(id);
    void this.flush();
  }

  refresh = async () => {
    this.refreshPending = true;
    return this.flush();
  };

  private async request(url: string, body?: object) {
    const response = await fetch(url, {
      method: body ? 'PUT' : 'GET', cache: 'no-store', signal: this.controller.signal,
      headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body),
    });
    if (!response.ok && response.status !== 409) throw new Error('Conversation sync unavailable');
    return response.json();
  }

  private accept({ version, body }: RemoteThread) {
    if (BigInt(version) <= BigInt(this.versions.get(body.id) || '0')) return;
    this.versions.set(body.id, version);
    const local = this.rows.get(body.id);
    const row = local && this.dirty.has(body.id) ? mergeThreads(local, body) : body;
    if (JSON.stringify(row) === JSON.stringify(body)) this.dirty.delete(body.id);
    if (JSON.stringify(row) !== JSON.stringify(local)) this.receive(row);
  }

  private async pull() {
    let page: HistoryPage;
    do {
      page = await this.request('/api/chat/threads?since=' + this.cursor);
      if (!page.enabled) {
        this.enabled = false;
        return;
      }
      if (page.scope !== this.scope) throw new Error('The active account changed.');
      this.enabled = true;
      for (const remote of page.threads) {
        this.accept(remote);
        this.cursor = remote.version;
      }
    } while (page.threads.length === 25);
  }

  private async drain() {
    let conflicts = 0;
    while (!this.controller.signal.aborted) {
      if (this.refreshPending || this.enabled === undefined) {
        this.refreshPending = false;
        await this.pull();
      }
      if (!this.enabled || !this.dirty.size) return true;
      const id = this.dirty.values().next().value!;
      const thread = this.rows.get(id);
      if (!thread) {
        this.dirty.delete(id);
        continue;
      }
      const result = await this.request('/api/chat/threads/' + id,
        { scope: this.scope, expected: this.versions.get(id) || '0', thread });
      if (result.conflict) {
        if (++conflicts > 3) throw new Error('This conversation changed repeatedly.');
        this.accept(result);
        continue;
      }
      this.versions.set(id, result.version);
      if (thread === this.rows.get(id)) this.dirty.delete(id);
      conflicts = 0;
    }
    return false;
  }

  flush() {
    if (this.controller.signal.aborted) return Promise.resolve(false);
    if (this.job) return this.job;
    window.clearTimeout(this.retryTimer);
    this.job = this.drain().catch(() => {
      if (!this.controller.signal.aborted) {
        this.refreshPending = true;
        this.retryTimer = window.setTimeout(() => { if (!document.hidden) void this.flush(); }, 15000);
      }
      return false;
    }).finally(() => { this.job = undefined; });
    return this.job;
  }
}
