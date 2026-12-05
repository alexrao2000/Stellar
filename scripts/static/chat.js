/* Chat messages and drafts stay in browser storage scoped to the Stellar account.
   Only an explicit review button sends a write to the existing app endpoints. */
(() => {
  const { scope, mini, tz, options } = JSON.parse(document.getElementById('chat-boot').textContent);
  const $ = selector => document.querySelector(selector);
  const input = $('#chat-input'), form = $('#chat-form'), log = $('#chat-messages'), status = $('#chat-status');
  const main = $('.stellar-chat'), greeting = $('#chat-greeting'), historyMenu = $('.chat-history-menu');
  const modelMenu = $('#chat-model-menu'), composerMenus = [historyMenu, modelMenu];
  const historyLists = [$('#chat-threads'), $('#chat-menu-threads')];
  const sendButton = form.querySelector('button[type=submit]');
  const prefix = 'stellar:chat:' + scope + ':';
  const activeKey = prefix + 'active';
  const preferencesKey = prefix + 'preferences';
  const local = new Map();
  const pending = new Set();
  const drafts = new Map();
  const failed = new Map();
  const booking = new Set();
  const dateTime = new Intl.DateTimeFormat([], { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
  const slotDay = new Intl.DateTimeFormat([], { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
  const slotTime = new Intl.DateTimeFormat([], { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const slotSeconds = new Intl.DateTimeFormat([], { timeZone: tz, hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const text = (tag, value, css) => {
    const node = document.createElement(tag);
    node.textContent = value;
    if (css) node.className = css;
    return node;
  };
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const conversationTitle = message => message.trim().replace(/\s+/g, ' ');
  const savedThreads = () => {
    const threads = new Map(local);
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key.startsWith(prefix) || key === activeKey || key === preferencesKey) continue;
        const row = JSON.parse(read(key));
        if (!row?.id || !Array.isArray(row.messages)) continue;
        const opening = row.messages[0];
        if (row.title?.length === 70 && opening?.role === 'user' && typeof opening.content === 'string') {
          const fullTitle = conversationTitle(opening.content);
          if (fullTitle.startsWith(row.title)) row.title = fullTitle;
        }
        threads.set(row.id, row);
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

  const groups = { model: options.models, effort: options.efforts };
  const selection = { ...options.defaults };
  const chooseModel = $('#chat-choose-model');
  const effortKeys = Object.keys(groups.effort);
  const effort = $('#chat-effort');
  const ticks = $('#chat-effort-ticks');
  effort.max = effortKeys.length - 1;
  ticks.append(...effortKeys.map(() => document.createElement('i')));
  const radios = [];
  for (const [value, label] of Object.entries(groups.model)) {
    const row = text('label', label);
    const control = document.createElement('input');
    control.type = 'radio';
    control.name = 'model';
    control.value = value;
    row.append(control);
    $('#chat-model-options').append(row);
    radios.push(control);
    control.addEventListener('change', () => {
      selection.model = control.value;
      save(preferencesKey, JSON.stringify(selection));
      paintModelLabel();
    });
  }
  effort.addEventListener('input', () => {
    selection.effort = effortKeys[Number(effort.value)];
    save(preferencesKey, JSON.stringify(selection));
    paintModelLabel();
  });

  function paintModelLabel() {
    const model = groups.model[selection.model], level = groups.effort[selection.effort];
    $('#chat-model-label').textContent = $('#chat-current-model').textContent = model;
    $('#chat-effort-label').textContent = $('#chat-effort-value').textContent = level;
    modelMenu.querySelector('summary').setAttribute('aria-label', 'Model and effort, ' + model + ', ' + level);
    effort.value = effortKeys.indexOf(selection.effort);
    effort.setAttribute('aria-valuetext', level);
    ticks.style.setProperty('--effort-fill', Number(effort.value) / Number(effort.max) * 100 + '%');
  }

  function restorePreferences(value) {
    let preferences;
    try { preferences = JSON.parse(value); } catch {}
    for (const [name, choices] of Object.entries(groups)) {
      const selected = preferences?.[name];
      selection[name] = Object.hasOwn(choices, selected) ? selected : options.defaults[name];
    }
    radios.forEach(control => { control.checked = selection.model === control.value; });
    paintModelLabel();
  }
  restorePreferences(read(preferencesKey));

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
    composerMenus.forEach(menu => { menu.open = false; });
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
      if (message.plan) bubble.append(planCard(row.id, message.id, message.plan));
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

  async function reserve(id, title, series, starts, ends) {
    await request('/api/calendar/events', { id, title, task_title: title, task_series_id: series,
      kind: 'task', starts_at: starts, ends_at: ends });
    save('stellar:calendar:changed', Date.now() + ':' + id);
  }

  function slotLabel(slot) {
    const start = new Date(slot.start * 1000), end = new Date(slot.end * 1000);
    const time = slot.start % 60 || slot.end % 60 ? slotSeconds : slotTime;
    const date = slotDay.format(start);
    return date + ' · ' + time.formatRange(start, end) + (date === slotDay.format(end) ? '' : ' ' + slotDay.format(end));
  }

  function planCard(threadId, messageId, plan) {
    const group = text('div', '', 'chat-plan');
    if (plan.href) {
      const link = text('a', plan.href === '/tasks' ? 'Open Settings' : 'Open Calendar', 'chat-button');
      link.href = plan.href === '/tasks' ? '/tasks' : '/calendar';
      link.target = '_top';
      group.append(link);
    }
    if (!plan.slots.length) return group;
    if (plan.provisional) group.append(text('p', 'Provisional · Some connected calendars couldn’t sync.', 'chat-plan-meta'));
    const list = text('ul', '', 'chat-plan-slots');
    for (const slot of plan.slots) {
      const item = text('li', '', 'chat-plan-slot');
      const main = text('div', '', 'chat-plan-details');
      main.append(text('strong', slotLabel(slot)));
      if (Number.isFinite(slot.rain)) main.append(text('small', `${slot.rain}% rain chance`, 'chat-plan-meta'));
      item.append(main);
      const label = slot.saved ? 'Added' : slot.start <= Date.now() / 1000 ? 'Time passed' :
        plan.slots.some(other => other.saved && other.day === slot.day) ? 'Day booked' : '';
      if (label) item.append(text('span', label, 'chat-plan-meta'));
      else {
        const button = text('button', 'Add to Calendar', 'chat-button');
        button.type = 'button';
        button.setAttribute('aria-label', 'Add ' + slot.taskTitle + ' to Calendar · ' + slotLabel(slot));
        button.disabled = booking.has(slot.id);
        const feedback = text('p', '', 'chat-plan-error');
        feedback.setAttribute('role', 'status');
        item.append(button, feedback);
        button.addEventListener('click', async () => {
          if (signedOut || booking.has(slot.id)) return;
          booking.add(slot.id);
          button.disabled = true;
          feedback.textContent = 'Checking availability…';
          try {
            const { planTask } = await import('/app-assets/chat-planner.js?v=1');
            const checked = await planTask(plan.query, tz, slot);
            if (signedOut) return;
            if (!checked.alreadySaved) {
              if (checked.provisional) throw new Error('All connected calendars need to sync before adding this time.');
              if (!checked.slots.some(option => option.start === slot.start && option.end === slot.end &&
                  option.taskSeriesId === slot.taskSeriesId && option.taskTitle === slot.taskTitle)) {
                throw new Error('That time is no longer recommended. Ask for updated times.');
              }
              await reserve(slot.id, slot.taskTitle, slot.taskSeriesId,
                new Date(slot.start * 1000).toISOString(), new Date(slot.end * 1000).toISOString());
            }
            const row = thread(threadId);
            const saved = row?.messages.find(message => message.id === messageId)?.plan?.slots.find(option => option.id === slot.id);
            if (saved && !signedOut) {
              saved.saved = true;
              store(row);
              render();
            }
          } catch (error) {
            feedback.textContent = error.message;
            button.disabled = signedOut;
          } finally {
            booking.delete(slot.id);
          }
        });
      }
      list.append(item);
    }
    group.append(list);
    return group;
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
          await reserve(action.id, action.title, action.series_id, action.starts_at, action.ends_at);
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
  for (const menu of composerMenus) {
    menu.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !menu.open) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary').focus();
    });
    menu.addEventListener('toggle', () => {
      if (menu.open) composerMenus.filter(other => other !== menu).forEach(other => { other.open = false; });
      else if (menu === modelMenu) chooseModel.open = false;
    });
  }
  document.addEventListener('pointerdown', event => {
    for (const menu of composerMenus) {
      if (menu.open && !menu.contains(event.target)) menu.open = false;
    }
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
    const row = thread(current) || { id: crypto.randomUUID(), title: conversationTitle(message), messages: [] };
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
      const messages = row.messages.slice(-16).map(({ role, content, actions, plan }) => {
        const history = [...(actions || []).map(action => description(action) + ' (' + (action.result || 'proposed') + ')'),
          ...(plan?.slots || []).map(slot => slotLabel(slot) + (slot.saved ? ' (added to Calendar)' : ' (suggested)'))].join('\n');
        return { role, content: (history ? content + '\n' + history : content).slice(0, 3000) };
      });
      const data = await request('/api/chat/message', { messages, ...selection });
      if (signedOut) return;
      let plan;
      if (data.plan) {
        if (current === id) status.textContent = 'Checking your schedule…';
        const { planTask } = await import('/app-assets/chat-planner.js?v=1');
        const result = await planTask(data.plan, tz);
        if (signedOut) return;
        data.text = result.text;
        plan = { query: data.plan, href: result.href, provisional: result.provisional,
          slots: result.slots.map(slot => ({ ...slot, id: crypto.randomUUID() })) };
      }
      const fresh = thread(id) || row;
      fresh.messages.push({ id: crypto.randomUUID(), role: 'assistant', content: data.text, actions: data.actions, plan });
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
    } else if (event.key === preferencesKey) {
      restorePreferences(event.newValue);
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
    modelMenu.hidden = true;
    input.value = '';
    input.disabled = true;
    sendButton.disabled = true;
  });
  sampleGreeting();
  render();
})();
