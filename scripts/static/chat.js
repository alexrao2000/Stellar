/* Chat messages and drafts stay in browser storage scoped to the Stellar account.
   Only an explicit review button sends a write to the existing app endpoints. */
(() => {
  const { scope, mini, tz } = JSON.parse(document.getElementById('chat-boot').textContent);
  const $ = selector => document.querySelector(selector);
  const input = $('#chat-input'), form = $('#chat-form'), log = $('#chat-messages'), status = $('#chat-status');
  const sendButton = form.querySelector('button');
  const prefix = 'stellar:chat:' + scope + ':';
  const activeKey = prefix + 'active';
  const local = new Map();
  const pending = new Set();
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
  let current = read(activeKey) || savedThreads()[0]?.id || null;
  let signedOut = false;
  if (mini) document.body.dataset.chatMini = 'true';

  function store(row) {
    if (signedOut) return;
    row.updated = Date.now();
    row.messages = row.messages.slice(-60);
    local.set(row.id, row);
    save(prefix + row.id, JSON.stringify(row));
  }

  function select(id, focus = false) {
    current = id;
    save(activeKey, id || '');
    status.textContent = '';
    render();
    if (focus) input.focus();
  }

  const starter = [
    'What’s left on my list today?',
    'How does Calendar suggest task times?',
    'Help me plan a 10-minute run.',
  ];

  function render() {
    const rows = savedThreads();
    const history = $('#chat-threads');
    const picker = $('#chat-thread-picker');
    history.replaceChildren();
    picker.replaceChildren(new Option('New chat', ''));
    for (const row of rows) {
      const button = text('button', row.title, 'chat-thread');
      button.type = 'button';
      if (row.id === current) button.setAttribute('aria-current', 'true');
      button.addEventListener('click', () => select(row.id));
      history.append(button);
      picker.append(new Option(row.title, row.id));
    }
    picker.value = current || '';
    const row = rows.find(item => item.id === current);
    log.replaceChildren();
    if (!row?.messages.length) {
      const empty = text('div', '', 'chat-empty');
      empty.append(text('h2', 'What would you like to work on?'));
      for (const prompt of starter) {
        const button = text('button', prompt, 'chat-button chat-example');
        button.type = 'button';
        button.addEventListener('click', () => { input.value = prompt; input.focus(); });
        empty.append(button);
      }
      log.append(empty);
    }
    for (const message of row?.messages || []) {
      const block = text('article', '', 'chat-message chat-' + message.role);
      block.append(text('span', message.role === 'user' ? 'You' : 'Stellar', 'chat-speaker'));
      block.append(text('p', message.content));
      for (const action of message.actions || []) block.append(actionCard(row.id, message.id, action));
      log.append(block);
    }
    sendButton.disabled = signedOut || pending.has(current);
    if (row?.messages.length) log.scrollTop = log.scrollHeight;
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

  $('#chat-new').addEventListener('click', () => select(null, true));
  $('#chat-thread-picker').addEventListener('change', event => select(event.target.value || null));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || signedOut || pending.has(current)) return;
    const row = thread(current) || { id: crypto.randomUUID(), title: message.replace(/\s+/g, ' ').slice(0, 70), messages: [] };
    row.messages.push({ id: crypto.randomUUID(), role: 'user', content: message });
    store(row);
    const id = row.id;
    pending.add(id);
    input.value = '';
    select(id);
    status.textContent = 'Stellar is thinking…';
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
      if (current === id) status.textContent = '';
    } catch (error) {
      if (current === id && !signedOut) {
        status.textContent = error.message;
        if (!input.value) input.value = message;
      }
    } finally {
      pending.delete(id);
      render();
    }
  });
  window.addEventListener('storage', event => {
    if (event.key === activeKey) current = event.newValue || null;
    if (event.key?.startsWith(prefix)) {
      if (event.key !== activeKey && !event.newValue) local.delete(event.key.slice(prefix.length));
      render();
    }
  });
  top.addEventListener('stellar:task-cache-cleared', () => {
    signedOut = true;
    local.clear();
    log.replaceChildren();
    input.disabled = true;
    sendButton.disabled = true;
  });
  render();
})();
