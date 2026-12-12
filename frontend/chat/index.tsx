import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { CSSProperties, KeyboardEvent, RefObject, SyntheticEvent } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { History } from './History';
import { Icon, MessageView } from './Messages';
import { sharedSession } from './session';
import type { ChatSession } from './session';
import type { ChatBoot, Selection } from './types';

function ModelMenu({ options, selection, session, menu, choose, onToggle, onKey, hidden }: {
  options: ChatBoot['options']; selection: Selection; session: ChatSession;
  menu: RefObject<HTMLDetailsElement | null>; choose: RefObject<HTMLDetailsElement | null>;
  onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => void;
  onKey: (event: KeyboardEvent<HTMLDetailsElement>) => void; hidden: boolean;
}) {
  const keys = Object.keys(options.efforts);
  const index = keys.indexOf(selection.effort);
  const model = options.models[selection.model], level = options.efforts[selection.effort];
  const auto = selection.model === 'auto';
  const effortLabel = auto ? 'Adaptive effort' : level;
  return <details className="chat-model-menu" id="chat-model-menu" ref={menu} hidden={hidden} onToggle={onToggle} onKeyDown={onKey}>
    <summary aria-label={'Model and effort, ' + model + ', ' + effortLabel}>
      <span id="chat-model-label">{model}</span><span id="chat-effort-label">{auto ? '' : level}</span>
    </summary>
    <div className="chat-model-panel">
      <header>
        <output htmlFor="chat-effort" id="chat-effort-value">{effortLabel}</output>
        <details id="chat-choose-model" ref={choose}>
          <summary><span id="chat-current-model">{model}</span><span aria-hidden="true">›</span></summary>
          <fieldset id="chat-model-options">
            <legend className="chat-sr">Model</legend>
            {Object.entries(options.models).map(([value, label]) => <label key={value}>
              {label}<input type="radio" name="model" value={value} checked={selection.model === value}
                onChange={() => session.setSelection({ model: value })} />
            </label>)}
          </fieldset>
        </details>
      </header>
      <div className="chat-effort-track" hidden={auto}>
        <div id="chat-effort-ticks" aria-hidden="true"
          style={{ '--effort-fill': index / Math.max(1, keys.length - 1) * 100 + '%' } as CSSProperties}>
          {keys.map(key => <i key={key} />)}
        </div>
        <input type="range" id="chat-effort" aria-label="Reasoning effort" min="0" step="1" max={keys.length - 1}
          disabled={auto} value={index} aria-valuetext={level}
          onChange={event => session.setSelection({ effort: keys[Number(event.currentTarget.value)] })} />
      </div>
    </div>
  </details>;
}

function Chat({ root, boot, session }: { root: HTMLElement; boot: ChatBoot; session: ChatSession }) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const thread = state.row?.id;
  const conversation = Boolean(state.row?.messages.length);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const historyMenu = useRef<HTMLDetailsElement>(null);
  const modelMenu = useRef<HTMLDetailsElement>(null);
  const choose = useRef<HTMLDetailsElement>(null);
  const following = useRef(true);
  const previous = useRef({ thread, sendCount: state.sendCount });
  const disabled = state.signedOut || Boolean(state.live) || !state.draft.trim();

  const closeMenus = useCallback(() => {
    if (historyMenu.current) historyMenu.current.open = false;
    if (modelMenu.current) modelMenu.current.open = false;
  }, []);
  const select = useCallback((id: string) => {
    closeMenus();
    session.select(id);
    log.current?.focus({ preventScroll: true });
  }, [closeMenus, session]);
  const start = useCallback(() => {
    closeMenus();
    session.newChat();
    input.current?.focus({ preventScroll: true });
  }, [closeMenus, session]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      for (const menu of [historyMenu.current, modelMenu.current]) {
        if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);

  function onToggle(event: SyntheticEvent<HTMLDetailsElement>) {
    const menu = event.currentTarget;
    if (event.target !== menu) return;
    if (menu.open) {
      const other = menu === historyMenu.current ? modelMenu.current : historyMenu.current;
      if (other) other.open = false;
    } else if (menu === modelMenu.current && choose.current) choose.current.open = false;
  }
  function onMenuKey(event: KeyboardEvent<HTMLDetailsElement>) {
    const menu = event.currentTarget;
    if (event.key === 'Escape' && menu.open) {
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
  }

  useLayoutEffect(() => {
    root.dataset.chatView = conversation ? 'conversation' : 'landing';
    root.toggleAttribute('data-has-history', state.threads.length > 0);
    root.toggleAttribute('data-chat-mini', boot.mini);
  }, [root, conversation, boot.mini, state.threads.length]);

  const resizeInput = useCallback(() => {
    const node = input.current;
    if (!node || !node.getClientRects().length) return;
    node.style.height = 'auto';
    node.style.height = node.scrollHeight + 'px';
  }, []);

  useLayoutEffect(() => {
    resizeInput();
  }, [resizeInput, state.draft, conversation, thread]);

  useLayoutEffect(() => {
    const node = log.current;
    if (!node || !conversation) {
      following.current = true;
      previous.current = { thread, sendCount: state.sendCount };
      return;
    }
    if (previous.current.thread !== thread || previous.current.sendCount !== state.sendCount) following.current = true;
    previous.current = { thread, sendCount: state.sendCount };
    if (following.current) node.scrollTop = node.scrollHeight;
  }, [conversation, thread, state.sendCount, state.row?.messages, state.live, state.draft]);

  useEffect(() => {
    const host = window.top ?? window;
    const viewport = boot.mini ? null : host.visualViewport;
    const updateHeight = () => {
      resizeInput();
      if (!viewport) return;
      const inset = viewport.scale === 1 && matchMedia('(max-width: 760px)').matches
        ? Math.max(0, host.innerHeight - viewport.height - viewport.offsetTop) : 0;
      root.style.setProperty('--chat-keyboard-inset', inset + 'px');
      if (document.activeElement === input.current && log.current) log.current.scrollTop = log.current.scrollHeight;
    };
    const stop = () => session.stopSpeech(window);
    const visibility = () => {
      if (window.stellarPageActive?.() === false) stop();
      else updateHeight();
    };
    viewport?.addEventListener('resize', updateHeight);
    viewport?.addEventListener('scroll', updateHeight);
    window.addEventListener('resize', resizeInput);
    window.addEventListener('stellar:visibility', visibility);
    window.addEventListener('stellar:mini-chat-close', stop);
    window.addEventListener('pagehide', stop);
    updateHeight();
    return () => {
      viewport?.removeEventListener('resize', updateHeight);
      viewport?.removeEventListener('scroll', updateHeight);
      window.removeEventListener('resize', resizeInput);
      window.removeEventListener('stellar:visibility', visibility);
      window.removeEventListener('stellar:mini-chat-close', stop);
      window.removeEventListener('pagehide', stop);
    };
  }, [boot.mini, root, session, resizeInput]);

  return <>
    <aside className="chat-history" aria-label="Conversations" hidden={!state.threads.length}>
      <History threads={state.threads} active={thread} start={start} select={select} />
    </aside>
    <section className="chat-conversation" aria-label="Conversation">
      <div id="chat-messages" className="chat-messages" role="log" aria-label="Messages" tabIndex={-1}
        ref={log} hidden={!conversation} onScroll={event => {
          const node = event.currentTarget;
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
        }}>
        {state.row ? [
          ...state.row.messages.map(message => <MessageView key={message.id} session={session} thread={state.row!.id}
            message={message} options={boot.options} speech={state.speech?.id === message.id ? state.speech : undefined} />),
          state.live ? <MessageView key={state.live.id} session={session} thread={state.row.id} live={state.live} options={boot.options} /> : null,
        ] : null}
      </div>
      <div className="chat-composer">
        <h1 className="chat-greeting" id="chat-greeting" hidden={conversation}>{state.greeting}</h1>
        <form id="chat-form" className="chat-form" onSubmit={event => {
          event.preventDefault();
          if (disabled) return;
          closeMenus();
          void session.send();
          input.current?.focus({ preventScroll: true });
        }}>
          <label className="chat-sr" htmlFor="chat-input">Message</label>
          <textarea id="chat-input" className="chat-input" name="message" rows={1} maxLength={3000}
            ref={input} value={state.draft} placeholder="Message Stellar…" disabled={state.signedOut} required
            onChange={event => session.setDraft(event.currentTarget.value)} onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (!disabled) event.currentTarget.form?.requestSubmit();
            }} />
          <div className="chat-composer-tools">
            <details className="chat-history-menu" ref={historyMenu} hidden={!state.threads.length} onToggle={onToggle} onKeyDown={onMenuKey}>
              <summary className="chat-icon" aria-label="Conversations" title="Conversations"><Icon name="history" /></summary>
              <div className="chat-history-panel">
                <History threads={state.threads} active={thread} compact start={start} select={select} />
              </div>
            </details>
            <ModelMenu options={boot.options} selection={state.selection} session={session} menu={modelMenu}
              choose={choose} onToggle={onToggle} onKey={onMenuKey} hidden={state.signedOut} />
            <button type="submit" className="chat-button chat-icon chat-send" aria-label="Send" title="Send" disabled={disabled}>
              <Icon name="send" />
            </button>
          </div>
        </form>
        <p id="chat-status" role="status" className="chat-status">{state.status}</p>
      </div>
    </section>
  </>;
}

const root = document.getElementById('chat-root');
const boot = document.getElementById('chat-boot');
if (root && boot?.textContent) {
  const data: ChatBoot = JSON.parse(boot.textContent);
  const session = sharedSession(data);
  const app = createRoot(root);
  flushSync(() => app.render(<Chat root={root} boot={data} session={session} />));
}
