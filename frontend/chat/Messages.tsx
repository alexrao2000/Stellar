import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Ref } from 'react';
import type { ChatSession } from './session';
import type { Activity, ChatBoot, LiveReply, Message, Plan, Proposal, SpeechState } from './types';

const icons = {
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-9 2 1.1 2.9 2.9 1.1-2.9 1.1L12 20l-1.1-2.9L8 16l2.9-1.1L12 12Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  copied: '<path d="m5 12 4 4L19 6"/>',
  copyError: '<path d="M12 6v7m0 4v1"/>',
  speak: '<path d="M11 5 6 9H3v6h3l5 4V5Zm4 4a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
  history: '<path d="M3 12a9 9 0 1 1 2.6 6.4M3 16v-4h4m5-5v5l3 2"/>',
  send: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icons[name] }} />;
}

const markdown = window.markdownit?.({ html: false, breaks: true });
if (markdown) {
  const { renderer, utils } = markdown;
  renderer.rules.image = (tokens, index) => utils.escapeHtml(tokens[index].content);
  renderer.rules.table_open = () => '<div class="chat-table-scroll"><table>';
  renderer.rules.table_close = () => '</table></div>';
  renderer.rules.link_open = (tokens, index, options, _env, self) => {
    const link = tokens[index];
    link.attrSet('rel', 'noopener noreferrer');
    if (/^(https?:)?\/\//i.test(link.attrGet('href') ?? '')) link.attrSet('target', '_blank');
    return self.renderToken(tokens, index, options);
  };
}

const Markdown = memo(function Markdown({ text, contentRef }: { text: string; contentRef?: Ref<HTMLDivElement> }) {
  const html = useMemo(() => markdown?.render(text), [text]);
  return html === undefined
    ? <div ref={contentRef} className="chat-message-text" data-plain="">{text}</div>
    : <div ref={contentRef} className="chat-message-text" dangerouslySetInnerHTML={{ __html: html }} />;
});

function ActivityPanel({ session, id, entries, live }: {
  session: ChatSession; id: string; entries: Activity[]; live?: LiveReply;
}) {
  const [liveOpen, setLiveOpen] = useState(true);
  const [savedOpen, setSavedOpen] = useState(() => session.disclosure('activity', id));
  const list = useRef<HTMLUListElement>(null);
  const open = live ? liveOpen : savedOpen;
  const finishing = live?.finishing;
  useLayoutEffect(() => {
    const node = list.current;
    if (!node || !finishing || !open || !node.animate) return;
    const height = node.getBoundingClientRect().height;
    const animation = node.animate([{ maxHeight: height + 'px', opacity: 1 }, { maxHeight: '0px', opacity: 0 }],
      { duration: 160, easing: 'ease-out', fill: 'forwards' });
    return () => animation.cancel();
  }, [finishing, open]);

  return <details className="chat-activity" open={open} hidden={Boolean(live?.content && !entries.length)}>
    <summary onClick={event => {
      event.preventDefault();
      if (live) setLiveOpen(!open);
      else {
        session.disclosure('activity', id, !open);
        setSavedOpen(!open);
      }
    }}>{entries.length || !live ? 'Activity' : 'Stellar is thinking…'}</summary>
    <ul className="chat-activity-list" ref={list}>
      {entries.map((entry, index) => entry.type === 'summary'
        ? <li className="chat-activity-entry" key={entry.id ?? index}>
            <strong>Reasoning summary</strong><Markdown text={entry.text} />
          </li>
        : <li className="chat-activity-entry" data-state={entry.status} key={entry.id ?? index}>
            <span>{entry.label}</span><small className="chat-activity-state">
              {{ running: 'Running', done: 'Done', failed: 'Couldn’t complete' }[entry.status]}
            </small>
          </li>)}
    </ul>
  </details>;
}

function MessageHeader({ message, speech, options, onSpeak }: {
  message: Message; speech?: SpeechState; options: ChatBoot['options']; onSpeak: () => void;
}) {
  const [copied, setCopied] = useState<'copied' | 'copyError'>();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copyStatus = copied === 'copied' ? 'Copied' : copied ? 'Couldn’t copy. Select the message text to copy it.' : '';
  const copyLabel = copyStatus || 'Copy message';
  const voice = speech ? 'Stop reading' : 'Read aloud (AI voice)';
  const { route } = message;
  const model = route && options.models[route.model], effort = route && options.efforts[route.effort];
  const name = message.role === 'user' ? 'You' : 'Stellar';
  const speaker = model && effort ? name + ' · ' + model + ' · ' + effort : name;
  return <header className="chat-message-header">
    <span className="chat-speaker">{speaker}</span>
    <div className="chat-message-actions">
      <button className="chat-message-button" type="button" title={copyLabel} aria-label={copyLabel} onClick={async () => {
        try {
          await navigator.clipboard.writeText(message.content);
          setCopied('copied');
        } catch {
          setCopied('copyError');
        }
        clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(undefined), 1800);
      }}><Icon name={copied ?? 'copy'} /></button>
      <span className="chat-sr" role="status">{copyStatus}</span>
      {(window.AudioContext || window.webkitAudioContext) ? <>
        <span className="chat-voice-label" role="status" hidden={!speech}>
          {speech ? speech.playing ? 'AI voice' : 'Preparing AI voice…' : ''}
        </span>
        <button className="chat-message-button chat-speak" data-message={message.id} type="button"
          title={voice} aria-label={voice} aria-pressed={Boolean(speech)} onClick={onSpeak}>
          <Icon name={speech ? 'stop' : 'speak'} />
        </button>
      </> : null}
    </div>
  </header>;
}

function ActionCard({ session, thread, message, action }: {
  session: ChatSession; thread: string; message: string; action: Proposal;
}) {
  const busy = useSyncExternalStore(session.subscribe, () => session.proposalBusy(action.id));
  return <div className="chat-action">
    <p>{session.labels.describe(action)}</p>
    <div className="chat-action-footer">
      {action.result ? <span>{action.result}</span> : <>
        <button type="button" className="chat-button" disabled={busy}
          onClick={() => void session.resolveProposal(thread, message, action, true)}>Apply change</button>
        <button type="button" className="chat-button" disabled={busy}
          onClick={() => void session.resolveProposal(thread, message, action, false)}>Dismiss</button>
      </>}
    </div>
  </div>;
}

function PlanCard({ session, thread, message, plan }: {
  session: ChatSession; thread: string; message: string; plan: Plan;
}) {
  const progress = useSyncExternalStore(session.subscribe, () => session.planProgress(message));
  const [open, setOpen] = useState(() => session.disclosure('rules', message));
  const reservedDays = new Set(plan.slots.filter(slot => slot.saved).map(slot => slot.day));
  const now = Date.now() / 1000;
  const rows = plan.slots.map(slot => ({
    slot,
    status: slot.saved ? 'Added' : slot.start <= now ? 'Time passed' : reservedDays.has(slot.day) ? 'Day booked' : '',
  }));
  const available = rows.filter(row => !row.status).map(row => row.slot);
  const addAll = available.length > 1 && new Set(available.map(slot => slot.day)).size === available.length;
  const { draft } = plan;
  return <div className="chat-plan">
    {rows.length ? <section className="chat-plan-suggestions">
      <header className="chat-plan-header">
        <h3 className="chat-plan-title"><Icon name="calendar" /><span>Suggested times</span></h3>
        {addAll ? <button type="button" className="chat-button chat-plan-add-all" disabled={progress?.busy}
          aria-label={'Add ' + available.length + ' times to Calendar'}
          onClick={() => void session.bookSlots(thread, message, plan, available)}>Add all {available.length}</button> : null}
      </header>
      {plan.provisional ? <p className="chat-plan-meta chat-plan-notice">Some connected calendars couldn’t sync.</p> : null}
      <ul className="chat-plan-slots">
        {rows.map(({ slot, status }) => {
          const start = new Date(slot.start * 1000);
          return <li className="chat-plan-slot" key={slot.id}>
            <time className="chat-plan-date" dateTime={start.toISOString()}>
              <span>{session.labels.weekday(start)}</span><strong>{session.labels.date(start)}</strong>
            </time>
            <div className="chat-plan-details">
              <strong>{session.labels.times(slot)}</strong>
              {Number.isFinite(slot.rain) ? <small className="chat-plan-meta">{slot.rain}% rain chance</small> : null}
            </div>
            {status
              ? <span className={'chat-plan-status' + (slot.saved ? ' is-saved' : '')}>{status}</span>
              : <button type="button" className="chat-button chat-plan-add" disabled={progress?.busy}
                  aria-label={'Add ' + slot.taskTitle + ' to Calendar · ' + session.labels.slot(slot)}
                  onClick={() => void session.bookSlots(thread, message, plan, [slot])}><Icon name="plus" />Add</button>}
          </li>;
        })}
      </ul>
    </section> : null}
    {draft ? <details className="chat-plan-rules" open={open}>
      <summary onClick={event => {
        event.preventDefault();
        session.disclosure('rules', message, !open);
        setOpen(!open);
      }}>{plan.rulesSaved ? 'Planning rules saved' : draft.changed ? 'Proposed planning rules' : 'Planning rules'}</summary>
      <div className="chat-plan-rule-body">
        <ul className="chat-plan-rule-list">
          {session.labels.ruleDetails(draft).map(detail => <li key={detail}>{detail}</li>)}
        </ul>
        {draft.changed && !plan.rulesSaved
          ? <button type="button" className="chat-button" disabled={progress?.busy}
              onClick={() => void session.saveRules(thread, message, draft)}>
              {draft.enabling ? 'Enable planning and save rules' : 'Save planning rules'}
            </button>
          : null}
      </div>
    </details> : null}
    {plan.href ? <a className="chat-button" href={plan.href === '/tasks' ? '/tasks' : '/calendar'} target="_top">
      {plan.href === '/tasks' ? 'Open Settings' : 'Open Calendar'}
    </a> : null}
    <p className="chat-plan-error" role="status">{progress?.text ?? ''}</p>
  </div>;
}

type MessageProps = { session: ChatSession; thread: string; options: ChatBoot['options']; speech?: SpeechState } &
  ({ message: Message; live?: never } | { message?: never; live: LiveReply });

export const MessageView = memo(function MessageView({ session, thread, options, speech, message, live }: MessageProps) {
  const content = useRef<HTMLDivElement>(null);
  const id = message?.id ?? live!.id;
  const entries = message?.activity ?? live?.activity ?? [];
  return <article className={'chat-message chat-' + (message?.role ?? 'assistant') + (live ? ' chat-live-reply' : '')}
    aria-busy={live ? true : undefined} aria-live={live ? 'off' : undefined}>
    <div className="chat-bubble">
      {message
        ? <MessageHeader message={message} speech={speech} options={options}
            onSpeak={() => void session.readAloud(window, id, content.current?.innerText.trim() ?? '')} />
        : <header className="chat-message-header">
            <span className="chat-speaker">Stellar</span>
            <div className="chat-message-actions chat-placeholder-actions" aria-hidden="true">
              <button type="button" className="chat-message-button" tabIndex={-1} />
              <button type="button" className="chat-message-button" tabIndex={-1} />
            </div>
          </header>}
      {entries.length || live ? <ActivityPanel session={session} id={id} entries={entries} live={live} /> : null}
      <Markdown text={message?.content ?? live?.content ?? ''} contentRef={content} />
      {message?.actions?.map(action => <ActionCard session={session} thread={thread} message={id} action={action} key={action.id} />)}
      {message?.plan ? <PlanCard session={session} thread={thread} message={id} plan={message.plan} /> : null}
    </div>
  </article>;
});
