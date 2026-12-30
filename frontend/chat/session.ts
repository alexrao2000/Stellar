/* The same-origin launcher and Chat page share one session per account. Stored
   conversations keep their existing format. Drafts and in-flight replies stay in memory. */
import { errorText, planTask, readPlace, requestReply, write, writeProposal, writeReservation } from './api';
import { makeLabels } from './labels';
import { HistorySync } from './history-sync';
import type {
  Activity, ChatBoot, LiveReply, Message, Plan, Proposal, RuleDraft, SavedSlot,
  Selection, SpeechState, StreamUpdate, Thread,
} from './types';

interface Stream {
  id: string;
  controller: AbortController;
  target: string;
  shown: string;
  activity: Map<string, Activity>;
  frame: number;
  finishing: boolean;
}
interface Failure { message: string; messageId: string; error: string }
interface Progress { busy: boolean; text: string }
interface SpeechRun {
  id: string;
  owner: Window;
  controller: AbortController;
  source?: AudioBufferSourceNode;
}
interface Snapshot {
  threads: Thread[];
  row?: Thread;
  draft: string;
  live?: LiveReply;
  selection: Selection;
  greeting: string;
  status: string;
  speech?: SpeechState;
  signedOut: boolean;
  sendCount: number;
}

const greetings = ['What’s on your radar?', 'Where should we head today?', 'What’s in your orbit today?'];
const conversationTitle = (value: string) => value.trim().replace(/\s+/g, ' ');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const saved = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch {} };
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const parse = (value: string | null): unknown => { try { return JSON.parse(value ?? 'null'); } catch { return null; } };

function readThread(value: string | null): Thread | null {
  const row = parse(value) as Thread | null;
  if (!row || typeof row.id !== 'string' || typeof row.title !== 'string' || !Array.isArray(row.messages)) return null;
  const opening = row.messages[0];
  if (row.title.length === 70 && opening?.role === 'user' && typeof opening.content === 'string') {
    const title = conversationTitle(opening.content);
    if (title.startsWith(row.title)) row.title = title;
  }
  return row;
}

export class ChatSession {
  readonly labels;
  readonly host = window.top ?? window;
  private readonly prefix: string;
  private readonly activeKey: string;
  private readonly preferencesKey: string;
  private readonly listeners = new Set<() => void>();
  private readonly rows = new Map<string, Thread>();
  private readonly history: HistorySync;
  private readonly unsubscribeHistory?: () => void;
  private readonly drafts = new Map<string | null, string>();
  private readonly streams = new Map<string, Stream>();
  private readonly failures = new Map<string, Failure>();
  private readonly titleJobs = new Set<string>();
  private readonly proposalJobs = new Set<string>();
  private readonly plans = new Map<string, Progress>();
  private readonly openRules = new Set<string>();
  private readonly openActivity = new Set<string>();
  private threads: Thread[] = [];
  private current: string | null;
  private selection: Selection;
  private greeting = greetings[Math.floor(Math.random() * greetings.length)];
  private status = '';
  private speech?: SpeechRun;
  private audio?: AudioContext;
  private speechCache?: { text: string; bytes: ArrayBuffer };
  private signedOut = false;
  private sendCount = 0;
  private snapshot!: Snapshot;

  constructor(private readonly boot: ChatBoot) {
    this.labels = makeLabels(boot.tz);
    this.prefix = 'stellar:chat:' + boot.scope + ':';
    this.activeKey = this.prefix + 'active';
    this.preferencesKey = this.prefix + 'preferences';
    this.selection = this.readSelection(read(this.preferencesKey));
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key?.startsWith(this.prefix) && key !== this.activeKey && key !== this.preferencesKey) {
          const row = readThread(read(key));
          if (row) this.rows.set(row.id, row);
        }
      }
    } catch {}
    this.sortThreads();
    const active = read(this.activeKey);
    this.current = active === null ? this.threads[0]?.id ?? null : active || null;
    if (this.current && !this.rows.has(this.current)) this.current = null;
    this.publish();
    this.history = new HistorySync(boot.scope, this.rows, row => {
      this.rows.set(row.id, row);
      saved(this.prefix + row.id, JSON.stringify(row));
      this.sortThreads();
      if (!this.current && read(this.activeKey) === null && !this.drafts.get(null)) this.current = this.threads[0].id;
      this.publish();
    });
    this.unsubscribeHistory = this.host.StellarSync?.subscribe(['chat'], this.history.refresh, true);
    this.host.addEventListener('online', this.history.refresh);
    this.host.addEventListener('focus', this.history.refresh);
    void this.history.refresh();
    this.host.addEventListener('storage', this.storage);
    this.host.addEventListener('stellar:task-cache-cleared', this.signOut);
    this.host.addEventListener('pagehide', this.pageHide);
    this.host.addEventListener('pageshow', this.history.refresh);
    if (this.current) void this.name(this.current);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  private publish() {
    const stream = this.current ? this.streams.get(this.current) : undefined;
    this.snapshot = {
      threads: this.threads,
      row: this.current ? this.rows.get(this.current) : undefined,
      draft: this.drafts.get(this.current) ?? '',
      live: stream && { id: stream.id, content: stream.shown, activity: [...stream.activity.values()], finishing: stream.finishing },
      selection: this.selection,
      greeting: this.greeting,
      status: this.status || (this.current && this.failures.get(this.current)?.error) || '',
      speech: this.speech && { id: this.speech.id, playing: Boolean(this.speech.source) },
      signedOut: this.signedOut,
      sendCount: this.sendCount,
    };
    this.listeners.forEach(listener => listener());
  }

  private sortThreads() {
    this.threads = [...this.rows.values()].sort((a, b) => b.updated - a.updated);
  }

  private store(row: Thread, touch = true) {
    if (this.signedOut) return;
    const value = { ...row, updated: touch ? Date.now() : row.updated, messages: row.messages.slice(-60) };
    this.rows.set(row.id, value);
    this.sortThreads();
    saved(this.prefix + row.id, JSON.stringify(value));
    this.history.changed(row.id);
  }

  private readSelection(value: string | null): Selection {
    const preferences = parse(value) as Partial<Selection> | null;
    const { models, efforts, defaults } = this.boot.options;
    return {
      model: preferences?.model && Object.hasOwn(models, preferences.model) ? preferences.model : defaults.model,
      effort: preferences?.effort && Object.hasOwn(efforts, preferences.effort) ? preferences.effort : defaults.effort,
    };
  }

  setSelection = (patch: Partial<Selection>) => {
    if (this.signedOut) return;
    this.selection = { ...this.selection, ...patch };
    saved(this.preferencesKey, JSON.stringify(this.selection));
    this.publish();
  };

  setDraft = (value: string) => {
    if (this.signedOut) return;
    this.drafts.set(this.current, value);
    this.publish();
  };

  select = (id: string | null, remember = true) => {
    if (this.signedOut) return;
    if (this.current !== id) {
      this.stopSpeech();
      this.current = id;
      this.status = '';
    }
    if (remember) saved(this.activeKey, id || '');
    if (id) void this.name(id);
    this.publish();
  };

  newChat = () => {
    const choices = greetings.filter(choice => choice !== this.greeting);
    this.greeting = choices[Math.floor(Math.random() * choices.length)];
    this.drafts.delete(null);
    this.select(null);
  };

  disclosure = (kind: 'activity' | 'rules', id: string, open?: boolean) => {
    const values = kind === 'activity' ? this.openActivity : this.openRules;
    if (open === true) values.add(id);
    if (open === false) values.delete(id);
    return values.has(id);
  };

  private storage = (event: StorageEvent) => {
    if (this.signedOut || !event.key?.startsWith(this.prefix)) return;
    if (event.key === this.activeKey) {
      const next = event.newValue || null;
      if (next !== this.current) this.select(next, false);
    } else if (event.key === this.preferencesKey) {
      this.selection = this.readSelection(event.newValue);
      this.publish();
    } else {
      const id = event.key.slice(this.prefix.length);
      // A same-origin iframe can generate a storage event for a write our shared session already applied.
      if (read(event.key) !== event.newValue) return;
      const existing = this.rows.get(id);
      if (existing && event.newValue === JSON.stringify(existing)) return;
      const row = readThread(event.newValue);
      if (row) this.rows.set(id, row);
      else this.rows.delete(id);
      this.sortThreads();
      this.publish();
    }
  };

  private async name(id: string) {
    const row = this.rows.get(id);
    const opening = row?.messages[0];
    if (this.signedOut || row?.titleGenerated || opening?.role !== 'user' || this.titleJobs.has(id)) return;
    this.titleJobs.add(id);
    try {
      const { title } = await write<{ title?: string }>('/api/chat/title', { opening: Array.from(opening.content).slice(0, 1000).join('') });
      const latest = this.rows.get(id);
      if (!this.signedOut && title && latest && !latest.titleGenerated) {
        this.store({ ...latest, title, titleGenerated: true }, false);
        this.publish();
      }
    } catch {} finally {
      this.titleJobs.delete(id);
    }
  }

  private frame(thread: string, stream: Stream) {
    if (stream.frame) return;
    stream.frame = this.host.requestAnimationFrame(() => {
      stream.frame = 0;
      const remaining = stream.target.length - stream.shown.length;
      let end = stream.target.length;
      if (this.current === thread && !motion.matches && remaining > 0 && !this.host.document.hidden) {
        end = stream.shown.length + Math.max(2, Math.ceil(remaining / 4));
        if (/^[\uDC00-\uDFFF]$/.test(stream.target[end] ?? '')) end += 1;
      }
      stream.shown = stream.target.slice(0, end);
      if (this.current === thread) this.publish();
      if (stream.shown !== stream.target) this.frame(thread, stream);
    });
  }

  private streamUpdate(thread: string, stream: Stream, event: StreamUpdate) {
    if (this.signedOut) return;
    if (event.type === 'text') stream.target = (stream.target + event.delta).slice(0, 3000);
    if (event.type === 'reset') stream.target = stream.shown = '';
    if (event.type === 'summary' || event.type === 'tool') {
      const key = event.type + ':' + event.id;
      if (stream.activity.size >= 20 && !stream.activity.has(key)) return;
      if (event.type === 'summary') {
        const old = stream.activity.get(key);
        const value = event.text ?? (old?.type === 'summary' ? old.text : '') + (event.delta ?? '');
        stream.activity.set(key, { id: key, type: 'summary', text: value.slice(0, 2000) });
      } else stream.activity.set(key, { id: key, type: 'tool', label: event.label, status: event.status });
    }
    this.frame(thread, stream);
  }

  private async finish(thread: string, stream: Stream, answer: string) {
    if (this.current !== thread || motion.matches || this.host.document.hidden) return;
    const completing = stream.target && stream.shown !== answer;
    if (!stream.activity.size && !completing) return;
    if (completing) {
      if (!answer.startsWith(stream.shown)) stream.shown = '';
      stream.target = answer;
    }
    stream.finishing = true;
    this.frame(thread, stream);
    await new Promise(resolve => this.host.setTimeout(resolve, 160));
  }

  send = async () => {
    const message = (this.drafts.get(this.current) ?? '').trim();
    if (!message || this.signedOut || (this.current && this.streams.has(this.current))) return;
    const original = this.current ? this.rows.get(this.current) : undefined;
    const row: Thread = original ?? { id: crypto.randomUUID(), title: conversationTitle(message), messages: [], updated: Date.now() };
    const previous = this.failures.get(row.id);
    const priorMessage = row.messages.at(-1);
    const outgoing: Message = previous?.message === message && priorMessage?.id === previous.messageId
      ? priorMessage : { id: crypto.randomUUID(), role: 'user', content: message };
    this.store(outgoing === priorMessage ? row : { ...row, messages: [...row.messages, outgoing] });
    const id = row.id;
    this.failures.delete(id);
    this.drafts.delete(this.current);
    this.status = '';
    this.sendCount += 1;
    const stream: Stream = {
      id: crypto.randomUUID(), controller: new AbortController(), activity: new Map(),
      target: '', shown: '', frame: 0, finishing: false,
    };
    this.streams.set(id, stream);
    this.select(id);
    try {
      const messages = this.rows.get(id)!.messages.slice(-16).map(({ role, content, actions, plan }) => {
        const history = [
          ...(actions || []).map(action => this.labels.describe(action) + ' (' + (action.result || 'proposed') + ')'),
          ...(plan?.draft ? [plan.draft.title + ' planning rules (' + (plan.rulesSaved ? 'saved' : 'preview') + '): ' +
            plan.draft.summary.join(', ')] : []),
          ...(plan?.slots || []).map(slot => this.labels.slot(slot) + (slot.saved ? ' (added to Calendar)' : ' (suggested)')),
          ...(plan?.indoor ? [this.labels.slot(plan.indoor) + (plan.indoor.saved ? ' (indoor session booked)' : ' (indoor option only)')] : []),
        ].join('\n');
        return { role, content: (history ? content + '\n' + history : content).slice(0, 3000) };
      });
      const data = await requestReply({ messages, ...this.selection, ...readPlace() }, stream.controller.signal,
        event => this.streamUpdate(id, stream, event));
      if (this.signedOut) return;
      if (data.calendar_changed) saved('stellar:calendar:changed', Date.now() + ':chat');
      let plan: Plan | undefined;
      let content = data.text;
      if (data.plan) {
        const running = [...stream.activity.values()].find(entry => entry.type === 'tool' && entry.status === 'running');
        const eventId = running?.id?.slice('tool:'.length) ?? 'calendar';
        const label = 'Find calendar times';
        this.streamUpdate(id, stream, { type: 'tool', id: eventId, label, status: 'running' });
        const result = await planTask(data.plan, this.boot.tz);
        if (this.signedOut) return;
        this.streamUpdate(id, stream, { type: 'tool', id: eventId, label, status: 'done' });
        content = result.text ?? '';
        plan = { query: data.plan, draft: result.draft, href: result.href, provisional: result.provisional,
          indoor: result.indoor && { ...result.indoor, id: crypto.randomUUID() },
          slots: result.slots.map(slot => ({ ...slot, id: crypto.randomUUID() })) };
      }
      await this.finish(id, stream, content);
      const latest = this.rows.get(id);
      if (latest && !this.signedOut) this.store({ ...latest, messages: [...latest.messages, {
        id: stream.id, role: 'assistant', content, actions: data.actions, plan, route: data.route, activity: [...stream.activity.values()],
      }] });
    } catch (error) {
      if (!this.signedOut) {
        this.failures.set(id, { message, messageId: outgoing.id, error: errorText(error) });
        if (!this.drafts.get(id)) this.drafts.set(id, message);
      }
    } finally {
      this.host.cancelAnimationFrame(stream.frame);
      this.streams.delete(id);
      this.publish();
    }
  };

  private updateMessage(thread: string, id: string, update: (message: Message) => Message, touch = false) {
    const row = this.rows.get(thread);
    if (row && !this.signedOut) this.store({ ...row, messages: row.messages.map(item => item.id === id ? update(item) : item) }, touch);
  }

  private updatePlan(thread: string, id: string, update: (plan: Plan) => Plan) {
    this.updateMessage(thread, id, message => message.plan ? { ...message, plan: update(message.plan) } : message);
  }

  planProgress = (id: string) => this.plans.get(id);
  proposalBusy = (id: string) => this.proposalJobs.has(id);

  private async changePlan(id: string, text: string, operation: () => Promise<string | void>) {
    if (this.signedOut || this.plans.get(id)?.busy) return;
    this.plans.set(id, { busy: true, text });
    this.publish();
    try {
      this.plans.set(id, { busy: false, text: await operation() || '' });
    } catch (error) {
      this.plans.set(id, { busy: false, text: errorText(error) });
    } finally {
      this.publish();
    }
  }

  saveRules = (thread: string, id: string, draft: RuleDraft) => this.changePlan(id, 'Saving planning rules…', async () => {
    const version = encodeURIComponent(draft.updatedAt || 'new');
    await write('/api/calendar/task-planning/' + draft.seriesId + '?expected_version=' + version, draft.rule, 'PUT');
    saved('stellar:calendar:planning-changed', Date.now() + ':' + draft.seriesId);
    this.updatePlan(thread, id, plan => ({ ...plan, rulesSaved: true }));
  });

  bookSlots = (thread: string, id: string, plan: Plan, slots: SavedSlot[]) => this.changePlan(id, 'Checking availability…', async () => {
    const indoor = slots[0]?.indoor;
    const query = indoor ? { ...plan.query, temporary: true, outdoor: false,
      constraints: { ...plan.query.constraints, weather: 'any' as const, daylight_only: false, rain_preference: null } } : plan.query;
    const checked = await planTask(query, this.boot.tz, slots);
    let added = 0, error = '';
    for (const slot of slots) {
      if (this.signedOut) return;
      try {
        if (!checked.alreadySaved.includes(slot.id)) {
          if (checked.provisional) throw new Error('All connected calendars need to sync before adding these times.');
          if (!checked.slots.some(option => option.start === slot.start && option.end === slot.end &&
              option.taskSeriesId === slot.taskSeriesId && option.taskTitle === slot.taskTitle &&
              (!option.rainOption || option.rainOption === slot.rainOption) &&
              option.replacement?.event_id === slot.replacement?.event_id && option.replacement?.version === slot.replacement?.version)) {
            throw new Error('That time is no longer recommended. Ask for updated times.');
          }
          const starts_at = new Date(slot.start * 1000).toISOString(), ends_at = new Date(slot.end * 1000).toISOString();
          if (slot.replacement) {
            await writeProposal({ id: slot.id, kind: 'calendar_edit', ...slot.replacement, changes: { starts_at, ends_at } });
          } else await writeReservation(slot.id, slot.taskTitle, slot.taskSeriesId, starts_at, ends_at, slot.indoor);
          saved('stellar:calendar:changed', Date.now() + ':' + slot.id);
        }
        this.updatePlan(thread, id, latest => ({ ...latest,
          indoor: latest.indoor?.id === slot.id ? { ...latest.indoor, saved: true } : latest.indoor,
          slots: latest.slots.map(option =>
          option.id === slot.id ? { ...option, saved: true } : option) }));
        added += 1;
      } catch (failure) {
        error ||= errorText(failure);
      }
    }
    return error && added ? 'Added ' + added + ' of ' + slots.length + ' times. ' + error : error;
  });

  private messageActions(thread: string, id: string) {
    return this.rows.get(thread)?.messages.find(message => message.id === id)?.actions ?? [];
  }

  private async applyProposal(thread: string, id: string, proposal: Proposal) {
    let submitted = false;
    try {
      let payload = proposal;
      if (proposal.kind === 'star_link') {
        const resolve = (ref: string | null | undefined, target: number | null | undefined) => {
          if (!ref) return target;
          const created = this.messageActions(thread, id).find(action =>
            action.kind === 'star_create' && action.reference === ref && action.result === 'Applied');
          if (!created?.resourceId) throw new Error('Apply the referenced star creation first.');
          return created.resourceId;
        };
        payload = { ...proposal, before_id: resolve(proposal.before_ref, proposal.before_id),
          after_id: resolve(proposal.after_ref, proposal.after_id), before_ref: null, after_ref: null };
      }
      const claim = crypto.randomUUID();
      this.updateMessage(thread, id, message => ({ ...message, actions: message.actions?.map(action =>
        action.id === proposal.id ? { ...action, pendingWrite: true, claim, error: undefined } : action) }), true);
      if (!await this.history.flush()) throw new Error('Could not confirm this step across devices. Try again.');
      const current = this.messageActions(thread, id).find(action => action.id === proposal.id);
      if (this.signedOut || current?.claim !== claim || current.result) return false;
      submitted = true;
      const data = await writeProposal(payload);
      const resourceId = proposal.kind === 'star_create' && typeof (data as { id?: unknown })?.id === 'number'
        ? (data as { id: number }).id : undefined;
      if (proposal.kind === 'reserve' || proposal.kind.startsWith('calendar_'))
        saved('stellar:calendar:changed', Date.now() + ':' + proposal.id);
      if (proposal.kind === 'planning_edit') saved('stellar:calendar:planning-changed', Date.now() + ':' + proposal.id);
      if (proposal.kind.startsWith('metric_note_')) saved('stellar:metric-notes-changed', Date.now() + ':' + proposal.id);
      (this.host.stellarRecordsChanged ?? window.stellarRecordsChanged)?.();
      this.updateMessage(thread, id, message => ({ ...message, actions: message.actions?.map(action =>
        action.id === proposal.id ? { ...action, result: 'Applied', resourceId, error: undefined, pendingWrite: false, claim: undefined } : action) }), true);
      return true;
    } catch (error) {
      this.updateMessage(thread, id, message => ({ ...message, actions: message.actions?.map(action =>
        action.id === proposal.id ? { ...action, pendingWrite: submitted && error instanceof TypeError, claim: undefined, error: errorText(error) } : action) }), true);
      return false;
    }
  }

  resolveProposal = async (thread: string, id: string, proposal: Proposal, apply: boolean) => {
    if (this.signedOut || proposal.result || this.proposalBusy(proposal.id)) return;
    if (!apply) {
      this.updateMessage(thread, id, message => ({ ...message, actions: message.actions?.map(action =>
        action.id === proposal.id ? { ...action, result: 'Dismissed', error: undefined, pendingWrite: false } : action) }), true);
      return;
    }
    this.proposalJobs.add(proposal.id);
    this.publish();
    try {
      await this.applyProposal(thread, id, proposal);
    } finally {
      this.proposalJobs.delete(proposal.id);
      this.publish();
    }
  };

  applyProposals = async (thread: string, id: string) => {
    const actions = this.messageActions(thread, id).filter(action => !action.result);
    if (this.signedOut || actions.some(action => action.pendingWrite || this.proposalBusy(action.id))) return;
    actions.forEach(action => this.proposalJobs.add(action.id));
    this.publish();
    try {
      for (const action of actions) {
        if (this.signedOut || !await this.applyProposal(thread, id, action)) break;
        this.proposalJobs.delete(action.id);
        this.publish();
      }
    } finally {
      actions.forEach(action => this.proposalJobs.delete(action.id));
      this.publish();
    }
  };

  dismissProposals = (thread: string, id: string) => {
    if (this.signedOut || this.messageActions(thread, id).some(action => this.proposalBusy(action.id))) return;
    this.updateMessage(thread, id, message => ({ ...message, actions: message.actions?.map(action =>
      action.result ? action : { ...action, result: 'Dismissed', error: undefined, pendingWrite: false }) }), true);
  };

  applyCompletePlan = async (thread: string, id: string, plan: Plan, slots: SavedSlot[]) => {
    await this.applyProposals(thread, id);
    if (this.signedOut || this.messageActions(thread, id).some(action => !action.result)) return;
    if (slots.length) await this.bookWithRules(thread, id, plan, slots);
    else if (plan.draft?.changed && !plan.rulesSaved) await this.saveRules(thread, id, plan.draft);
  };

  bookWithRules = async (thread: string, id: string, plan: Plan, slots: SavedSlot[]) => {
    if (plan.draft?.changed && !plan.rulesSaved) {
      await this.saveRules(thread, id, plan.draft);
      const updated = this.rows.get(thread)?.messages.find(message => message.id === id)?.plan;
      if (!updated?.rulesSaved) return;
      plan = updated;
    }
    await this.bookSlots(thread, id, plan, slots);
  };

  stopSpeech = (owner?: Window) => {
    const run = this.speech;
    if (!run || (owner && run.owner !== owner)) return;
    this.speech = undefined;
    run.controller.abort();
    if (run.source) {
      run.source.onended = null;
      run.source.stop();
      run.source.disconnect();
    }
    this.publish();
  };

  readAloud = async (owner: Window, id: string, text: string) => {
    const VoiceContext = (owner as Window & Pick<typeof globalThis, 'AudioContext'>).AudioContext ?? owner.webkitAudioContext;
    const active = this.speech?.id === id;
    this.stopSpeech();
    if (!VoiceContext || !text || active || this.signedOut) return;
    const run: SpeechRun = { id, owner, controller: new AbortController() };
    this.speech = run;
    this.publish();
    try {
      const audio = this.audio ??= new VoiceContext();
      await audio.resume();
      if (this.speech !== run) return;
      let bytes = this.speechCache?.text === text ? this.speechCache.bytes : undefined;
      if (!bytes) {
        const response = await fetch('/api/chat/speech', {
          method: 'POST', cache: 'no-store', signal: run.controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: Array.from(text).slice(0, 3600).join('') }),
        });
        if (!response.ok) throw new Error('Speech request failed.');
        bytes = await response.arrayBuffer();
      }
      if (this.speech !== run) return;
      const buffer = await audio.decodeAudioData(bytes.slice(0));
      if (this.speech !== run) return;
      this.speechCache = { text, bytes };
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.onended = () => {
        source.disconnect();
        if (this.speech !== run) return;
        this.speech = undefined;
        this.publish();
      };
      source.start();
      run.source = source;
      this.publish();
    } catch {
      if (this.speech !== run) return;
      this.status = 'Could not read this message aloud. Try again.';
      this.stopSpeech();
    }
  };

  private signOut = () => {
    this.signedOut = true;
    this.history.stop();
    this.unsubscribeHistory?.();
    this.host.removeEventListener('online', this.history.refresh);
    this.host.removeEventListener('focus', this.history.refresh);
    this.host.removeEventListener('storage', this.storage);
    this.host.removeEventListener('stellar:task-cache-cleared', this.signOut);
    this.host.removeEventListener('pagehide', this.pageHide);
    this.host.removeEventListener('pageshow', this.history.refresh);
    this.pageHide();
    this.speechCache = undefined;
    this.drafts.clear();
    this.rows.clear();
    this.failures.clear();
    this.threads = [];
    this.current = null;
    this.status = '';
    this.publish();
  };

  private pageHide = () => {
    this.stopSpeech();
    this.streams.forEach(stream => stream.controller.abort());
  };
}

export function sharedSession(boot: ChatBoot) {
  const host = window.top ?? window;
  const sessions = host.stellarChatSessions ??= new Map<string, ChatSession>();
  const existing = sessions.get(boot.scope);
  if (existing && !existing.getSnapshot().signedOut) return existing;
  const session = new ChatSession(boot);
  sessions.set(boot.scope, session);
  return session;
}
