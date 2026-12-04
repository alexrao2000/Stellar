/* Chat messages and drafts stay in browser storage scoped to the Stellar account.
   Only an explicit review button sends a write to the existing app endpoints. */
(() => {
  const { scope, mini, tz } = JSON.parse(document.getElementById('chat-boot').textContent);
  const $ = selector => document.querySelector(selector);
  const input = $('#chat-input'), form = $('#chat-form'), log = $('#chat-messages'), status = $('#chat-status');
  const main = $('.stellar-chat'), greeting = $('#chat-greeting'), historyMenu = $('.chat-history-menu');
  const historyLists = [$('#chat-threads'), $('#chat-menu-threads')];
  const sendButton = form.querySelector('button[type=submit]');
  const prefix = 'stellar:chat:' + scope + ':';
  const activeKey = prefix + 'active';
  const local = new Map();
  const pending = new Set();
  const drafts = new Map();
  const failed = new Map();
  const dateTime = new Intl.DateTimeFormat([], { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
  const text = (tag, value, css) => {
    const node = document.createElement(tag);
    node.textContent = value;
    if (css) node.className = css;
    return node;
  };
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const savedThreads = () => {
    const threads = new Map(local);
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key.startsWith(prefix) || key === activeKey) continue;
        const row = JSON.parse(read(key));
        if (row?.id && Array.isArray(row.messages)) threads.set(row.id, row);
      }
    } catch {}
    return [...threads.values()].sort((a, b) => b.updated - a.updated);
  };
  const save = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  const thread = id => savedThreads().find(row => row.id === id);
  const lastSelected = read(activeKey);
  let current = lastSelected === null ? savedThreads()[0]?.id || null : lastSelected || null;
  let renderedThread;
  let signedOut = false;
  main.toggleAttribute('data-chat-mini', mini);

  function store(row) {
    if (signedOut) return;
    row.updated = Date.now();
    row.messages = row.messages.slice(-60);
    local.set(row.id, row);
    save(prefix + row.id, JSON.stringify(row));
  }

  function select(id, { remember = true, focus = false } = {}) {
    if (id !== current) {
      drafts.set(current, input.value);
      current = id;
      input.value = drafts.get(current) || '';
    }
    if (remember) save(activeKey, id || '');
    historyMenu.open = false;
    render();
    if (focus) input.focus({ preventScroll: true });
  }

  function sampleGreeting(previous) {
    const choices = ['What’s on your radar?', 'Where should we head today?', 'What’s in your orbit today?']
      .filter(choice => choice !== previous);
    greeting.textContent = choices[Math.floor(Math.random() * choices.length)];
  }

  function updateComposer() {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    sendButton.disabled = signedOut || pending.has(current) || !input.value.trim();
  }

  function render() {
    const rows = savedThreads();
    const row = rows.find(item => item.id === current);
    const conversation = Boolean(row?.messages.length);
    const follow = renderedThread !== current || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const offset = log.scrollTop;
    renderedThread = current;
    main.dataset.chatView = conversation ? 'conversation' : 'landing';
    main.toggleAttribute('data-has-history', rows.length > 0);
    greeting.hidden = conversation;
    log.hidden = !conversation;
    historyMenu.hidden = $('.chat-history').hidden = !rows.length;
    for (const list of historyLists) {
      list.replaceChildren();
      for (const item of rows) {
        const button = text('button', item.title, 'chat-thread');
        button.type = 'button';
        button.title = item.title;
        if (item.id === current) button.setAttribute('aria-current', 'true');
        button.addEventListener('click', () => {
          select(item.id);
          log.focus({ preventScroll: true });
        });
        list.append(button);
      }
    }
    log.replaceChildren();
    for (const message of row?.messages || []) {
      const block = text('article', '', 'chat-message chat-' + message.role);
      const bubble = text('div', '', 'chat-bubble');
      bubble.append(text('span', message.role === 'user' ? 'You' : 'Stellar', 'chat-speaker'));
      bubble.append(text('p', message.content));
      for (const action of message.actions || []) bubble.append(actionCard(row.id, message.id, action));
      block.append(bubble);
      log.append(block);
    }
    status.textContent = pending.has(current) ? 'Stellar is thinking…' : failed.get(current)?.error || '';
    updateComposer();
    if (conversation) log.scrollTop = follow ? log.scrollHeight : offset;
  }

  function description(action) {
    if (action.kind === 'daily_task') {
      const day = action.starts_on ? '; starts ' + action.starts_on : '';
      const deadline = action.deadline_minutes == null ? '' : '; due ' + String(Math.floor(action.deadline_minutes / 60) % 24).padStart(2, '0') +
        ':' + String(action.deadline_minutes % 60).padStart(2, '0') + (action.deadline_minutes >= 1440 ? ' next day' : '');
      return 'Add ' + (action.optional ? 'optional ' : '') + 'daily task · ' + action.title + day + deadline;
    }
    if (action.kind === 'report') return 'Set ' + action.title + ' to ' + ({ done: 'Done', incomplete: 'Incomplete', unreported: 'Unreported', unknown: 'Don’t Know' })[action.state] + ' · ' + action.day;
    if (action.kind === 'reserve') return 'Reserve ' + action.title + ' · ' + dateTime.formatRange(new Date(action.starts_at), new Date(action.ends_at));
    return 'Review task change';
  }

  async function request(url, body) {
    const response = await fetch(url, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Stellar could not finish this request.');
    return data;
  }

  function actionCard(id, messageId, action) {
    const block = text('div', '', 'chat-action');
    block.append(text('p', description(action)));
    const footer = text('div', '', 'chat-action-footer');
    block.append(footer);
    if (action.result) {
      footer.append(text('span', action.result));
      return block;
    }
    const button = text('button', 'Apply change', 'chat-button');
    const dismiss = text('button', 'Dismiss', 'chat-button');
    button.type = dismiss.type = 'button';
    footer.append(button, dismiss);
    function update(result) {
      const row = thread(id);
      const target = row?.messages.find(message => message.id === messageId)?.actions?.find(item => item.id === action.id);
      if (!target) return;
      target.result = result;
      store(row);
      render();
    }
    dismiss.addEventListener('click', () => update('Dismissed'));
    button.addEventListener('click', async () => {
      button.disabled = dismiss.disabled = true;
      status.textContent = 'Saving change…';
      try {
        if (action.kind === 'daily_task') {
          await request('/api/series', { title: action.title, optional: action.optional, starts_on: action.starts_on, deadline_minutes: action.deadline_minutes });
        } else if (action.kind === 'report') {
          await request('/api/day/' + encodeURIComponent(action.day) + '/report',
            { title: action.title, state: action.state, expected_state: action.expected_state });
        } else if (action.kind === 'reserve') {
          await request('/api/calendar/events', { id: action.id, title: action.title, task_title: action.title, task_series_id: action.series_id,
            kind: 'task', starts_at: action.starts_at, ends_at: action.ends_at });
          save('stellar:calendar:changed', Date.now() + ':' + action.id);
        } else throw new Error('This change is unavailable.');
        window.stellarRecordsChanged?.();
        update('Applied');
        status.textContent = '';
      } catch (error) {
        button.disabled = dismiss.disabled = false;
        status.textContent = error.message;
      }
    });
    return block;
  }

  function newChat() {
    sampleGreeting(greeting.textContent);
    drafts.delete(null);
    if (!current) input.value = '';
    select(null, { focus: true });
  }

  $('#chat-new').addEventListener('click', newChat);
  $('#chat-menu-new').addEventListener('click', newChat);
  historyMenu.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !historyMenu.open) return;
    event.preventDefault();
    historyMenu.open = false;
    historyMenu.querySelector('summary').focus();
  });
  document.addEventListener('pointerdown', event => {
    if (historyMenu.open && !historyMenu.contains(event.target)) historyMenu.open = false;
  });
  input.addEventListener('input', updateComposer);
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!sendButton.disabled) form.requestSubmit();
  });
  if (!mini && top.visualViewport) {
    const viewport = top.visualViewport;
    const updateHeight = () => {
      const inset = viewport.scale === 1 && matchMedia('(max-width: 760px)').matches
        ? Math.max(0, top.innerHeight - viewport.height - viewport.offsetTop) : 0;
      main.style.setProperty('--chat-keyboard-inset', `${inset}px`);
      if (document.activeElement === input) log.scrollTop = log.scrollHeight;
    };
    viewport.addEventListener('resize', updateHeight);
    viewport.addEventListener('scroll', updateHeight);
    updateHeight();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || signedOut || pending.has(current)) return;
    const row = thread(current) || { id: crypto.randomUUID(), title: message.replace(/\s+/g, ' ').slice(0, 70), messages: [] };
    const previous = failed.get(row.id);
    if (previous?.message !== message || row.messages.at(-1)?.id !== previous.messageId) {
      row.messages.push({ id: crypto.randomUUID(), role: 'user', content: message });
    }
    store(row);
    const id = row.id;
    failed.delete(id);
    pending.add(id);
    input.value = '';
    select(id, { focus: true });
    log.scrollTop = log.scrollHeight;
    try {
      const messages = row.messages.slice(-16).map(({ role, content, actions }) => {
        const history = (actions || []).map(action => description(action) + ' (' + (action.result || 'proposed') + ')').join('\n');
        return { role, content: (history ? content + '\n' + history : content).slice(0, 3000) };
      });
      const data = await request('/api/chat/message', { messages });
      if (signedOut) return;
      const fresh = thread(id) || row;
      fresh.messages.push({ id: crypto.randomUUID(), role: 'assistant', content: data.text, actions: data.actions });
      store(fresh);
    } catch (error) {
      if (signedOut) return;
      failed.set(id, { message, messageId: row.messages.at(-1).id, error: error.message });
      if (current === id && !input.value) input.value = message;
    } finally {
      pending.delete(id);
      render();
    }
  });
  window.addEventListener('storage', event => {
    if (event.key === activeKey) {
      select(event.newValue || null, { remember: false });
    } else if (event.key?.startsWith(prefix)) {
      if (!event.newValue) local.delete(event.key.slice(prefix.length));
      render();
    }
  });
  top.addEventListener('stellar:task-cache-cleared', () => {
    signedOut = true;
    local.clear();
    drafts.clear();
    failed.clear();
    log.replaceChildren();
    historyLists.forEach(list => list.replaceChildren());
    input.value = '';
    input.disabled = true;
    sendButton.disabled = true;
  });
  sampleGreeting();
  render();
})();
