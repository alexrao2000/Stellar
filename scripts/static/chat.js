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
  const titleJobs = top.stellarChatTitleJobs ||= new Set();
  const local = new Map();
  const pending = new Map();
  const openActivity = new Set();
  const openPlanRules = new Set();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const drafts = new Map();
  const failed = new Map();
  const applyingPlans = new Set();
  const planFeedback = new Map();
  const dateTime = new Intl.DateTimeFormat([], { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
  const slotDay = new Intl.DateTimeFormat([], { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
  const slotWeekday = new Intl.DateTimeFormat([], { timeZone: tz, weekday: 'short' });
  const slotDate = new Intl.DateTimeFormat([], { timeZone: tz, month: 'short', day: 'numeric' });
  const temperature = new Intl.NumberFormat([], { maximumFractionDigits: 1 });
  const slotTime = new Intl.DateTimeFormat([], { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const slotSeconds = new Intl.DateTimeFormat([], { timeZone: tz, hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const text = (tag, value, css) => {
    const node = document.createElement(tag);
    node.textContent = value;
    if (css) node.className = css;
    return node;
  };
  const markdown = window.markdownit?.({ html: false, breaks: true });
  if (markdown) {
    markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
    markdown.renderer.rules.table_open = () => '<div class="chat-table-scroll"><table>';
    markdown.renderer.rules.table_close = () => '</table></div>';
    markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
      const link = tokens[index];
      link.attrSet('rel', 'noopener noreferrer');
      if (/^(https?:)?\/\//i.test(link.attrGet('href'))) link.attrSet('target', '_blank');
      return renderer.renderToken(tokens, index, options);
    };
  }
  const VoiceContext = window.AudioContext || window.webkitAudioContext;
  let speaking = null, voiceContext, speechCache;
  const icons = {
    calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-9 2 1.1 2.9 2.9 1.1-2.9 1.1L12 20l-1.1-2.9L8 16l2.9-1.1L12 12Z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    copied: '<path d="m5 12 4 4L19 6"/>',
    copyError: '<path d="M12 6v7m0 4v1"/>',
    speak: '<path d="M11 5 6 9H3v6h3l5 4V5Zm4 4a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
  };
  const icon = name => '<svg viewBox="0 0 24 24" aria-hidden="true">' + icons[name] + '</svg>';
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
  // Message nodes by thread and message id, so a render keeps what has not changed in place.
  let blocks = new Map();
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
    const automatic = selection.model === 'auto';
    $('#chat-model-label').textContent = $('#chat-current-model').textContent = model;
    $('#chat-effort-label').textContent = automatic ? '' : level;
    $('#chat-effort-value').textContent = automatic ? 'Adaptive effort' : level;
    modelMenu.querySelector('summary').setAttribute('aria-label', 'Model and effort, ' + model + ', ' + (automatic ? 'Adaptive effort' : level));
    effort.closest('.chat-effort-track').hidden = effort.disabled = automatic;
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

  function store(row, { touch = true } = {}) {
    if (signedOut) return;
    if (touch) row.updated = Date.now();
    row.messages = row.messages.slice(-60);
    local.set(row.id, row);
    save(prefix + row.id, JSON.stringify(row));
  }

  function select(id, { remember = true, focus = false } = {}) {
    if (id !== current) {
      stopSpeech();
      drafts.set(current, input.value);
      current = id;
      input.value = drafts.get(current) || '';
    }
    if (remember) save(activeKey, id || '');
    composerMenus.forEach(menu => { menu.open = false; });
    render();
    if (id) nameConversation(id);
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

  const titleMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const titleHover = matchMedia('(hover: hover)');
  const titlePans = new Map();

  function resetTitlePan(viewport) {
    clearTimeout(titlePans.get(viewport));
    titlePans.delete(viewport);
    viewport.removeAttribute('data-panning');
    viewport.removeAttribute('data-pan-end');
  }

  function syncTitlePan(viewport) {
    const button = viewport.parentElement;
    const overflow = viewport.hasAttribute('data-overflow');
    button.title = overflow && titleMotion.matches ? viewport.textContent : '';
    const engaged = button.matches(':focus-visible') || titleHover.matches && button.matches(':hover');
    if (titleMotion.matches || !overflow || !engaged) {
      resetTitlePan(viewport);
      return;
    }
    if (titlePans.has(viewport)) return;
    viewport.setAttribute('data-panning', '');
    const schedule = delay => titlePans.set(viewport, setTimeout(() => {
      viewport.toggleAttribute('data-pan-end');
      schedule(Number(viewport.dataset.panTime) + 650);
    }, delay));
    schedule(320);
  }

  for (const preference of [titleMotion, titleHover]) {
    preference.addEventListener('change', () => {
      document.querySelectorAll('.chat-thread-viewport').forEach(syncTitlePan);
    });
  }

  const titleSizes = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const distance = target.firstElementChild.offsetWidth - target.clientWidth;
      const overflow = target.clientWidth > 0 && distance > 0;
      target.toggleAttribute('data-overflow', overflow);
      if (overflow) {
        const duration = Math.min(6500, Math.max(650, distance * 27));
        target.dataset.panTime = duration;
        target.style.setProperty('--chat-thread-distance', distance + 'px');
        target.style.setProperty('--chat-thread-pan-time', duration + 'ms');
      }
      syncTitlePan(target);
    }
  });

  function renderHistory(rows) {
    titleSizes.disconnect();
    titlePans.forEach((_, viewport) => resetTitlePan(viewport));
    for (const list of historyLists) {
      list.replaceChildren();
      for (const item of rows) {
        const button = text('button', '', 'chat-thread');
        button.type = 'button';
        const viewport = text('span', '', 'chat-thread-viewport');
        viewport.append(text('span', item.title, 'chat-thread-label'));
        button.append(viewport);
        titleSizes.observe(viewport);
        for (const event of ['pointerenter', 'pointerleave', 'focus', 'blur']) {
          button.addEventListener(event, () => syncTitlePan(viewport));
        }
        if (item.id === current) button.setAttribute('aria-current', 'true');
        button.addEventListener('click', () => {
          select(item.id);
          log.focus({ preventScroll: true });
        });
        list.append(button);
      }
    }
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
    renderHistory(rows);
    const kept = new Map();
    const nodes = (row?.messages || []).map(message => {
      const key = row.id + ':' + message.id;
      const signature = JSON.stringify(message);
      let entry = blocks.get(key);
      if (entry?.signature === signature) {
        if (message.plan) entry.block.querySelector('.chat-plan').replaceWith(planCard(row.id, message.id, message.plan));
      } else {
        entry = { signature, block: messageBlock(row.id, message) };
      }
      kept.set(key, entry);
      return entry.block;
    });
    blocks = kept;
    const stream = pending.get(current);
    if (stream?.view) {
      paintActivity(stream.view.panel, stream.activity.values());
      paintReply(stream);
      nodes.push(stream.view.block);
    } else if (stream) {
      nodes.push(mountReply(stream));
    }
    nodes.forEach((node, index) => {
      if (log.children[index] !== node) log.insertBefore(node, log.children[index] || null);
    });
    while (log.children.length > nodes.length) log.lastElementChild.remove();
    refreshSpeechButtons();
    status.textContent = failed.get(current)?.error || '';
    updateComposer();
    if (conversation) log.scrollTop = follow ? log.scrollHeight : offset;
  }

  function messageBlock(threadId, message) {
    const block = text('article', '', 'chat-message chat-' + message.role);
    const bubble = text('div', '', 'chat-bubble');
    const content = text('div', '', 'chat-message-text');
    paintMessage(content, message.content);
    bubble.append(messageHeader(message, content));
    if (message.activity?.length) bubble.append(activityPanel(message.id, message.activity));
    bubble.append(content);
    for (const action of message.actions || []) bubble.append(actionCard(threadId, message.id, action));
    if (message.plan) bubble.append(planCard(threadId, message.id, message.plan));
    block.append(bubble);
    return block;
  }

  // Turn the streamed reply into the saved message where it stands, so finishing does not swap it out.
  function settleReply(threadId, stream, message) {
    const view = stream.view;
    if (!view?.block.isConnected) return;
    const { block, panel, content } = view;
    stream.settled = true;
    view.panel.querySelector('ul').getAnimations().forEach(animation => animation.cancel());
    if (stream.activity.size) {
      panel.hidden = false;
      panel.open = openActivity.has(message.id);
      panel.querySelector('summary').textContent = 'Activity';
      paintActivity(panel, message.activity);
    } else {
      panel.remove();
    }
    paintMessage(content, message.content);
    block.querySelector('.chat-message-header').replaceWith(messageHeader(message, content));
    const bubble = block.querySelector('.chat-bubble');
    for (const action of message.actions || []) bubble.append(actionCard(threadId, message.id, action));
    if (message.plan) bubble.append(planCard(threadId, message.id, message.plan));
    block.classList.remove('chat-live-reply');
    block.removeAttribute('aria-busy');
    block.removeAttribute('aria-live');
    blocks.set(threadId + ':' + message.id, { signature: JSON.stringify(message), block });
  }

  function paintMessage(node, value) {
    if (markdown) node.innerHTML = markdown.render(value);
    else {
      node.setAttribute('data-plain', '');
      node.textContent = value;
    }
  }

  function activityPanel(id, entries, stream = null) {
    const panel = text('details', '', 'chat-activity');
    const summary = text('summary', stream ? 'Stellar is thinking…' : 'Activity');
    const list = text('ul', '', 'chat-activity-list');
    panel.open = stream ? stream.open : openActivity.has(id);
    panel.append(summary, list);
    panel.addEventListener('toggle', () => {
      if (!panel.isConnected) return;
      if (stream && !stream.settled) stream.open = panel.open;
      else if (panel.open) openActivity.add(id);
      else openActivity.delete(id);
    });
    paintActivity(panel, entries);
    return panel;
  }

  function paintActivity(panel, entries) {
    const list = panel.querySelector('ul');
    list.replaceChildren(...Array.from(entries, entry => {
      const row = text('li', '', 'chat-activity-entry');
      if (entry.type === 'summary') {
        row.append(text('strong', 'Reasoning summary'));
        const body = text('div', '', 'chat-message-text');
        paintMessage(body, entry.text);
        row.append(body);
      } else {
        const state = { running: 'Running', done: 'Done', failed: 'Couldn’t complete' }[entry.status];
        row.append(text('span', entry.label), text('small', state, 'chat-activity-state'));
        row.dataset.state = entry.status;
      }
      return row;
    }));
  }

  function mountReply(stream) {
    const block = text('article', '', 'chat-message chat-assistant chat-live-reply');
    const bubble = text('div', '', 'chat-bubble');
    // Same structure as the saved header, with hidden stand-ins for its buttons, so settling keeps the height.
    const header = text('header', '', 'chat-message-header');
    const actions = text('div', '', 'chat-message-actions chat-placeholder-actions');
    actions.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 2; i++) {
      const button = text('button', '', 'chat-message-button');
      button.type = 'button';
      button.tabIndex = -1;
      actions.append(button);
    }
    header.append(text('span', 'Stellar', 'chat-speaker'), actions);
    const panel = activityPanel(stream.id, stream.activity.values(), stream);
    const content = text('div', '', 'chat-message-text');
    block.setAttribute('aria-live', 'off');
    block.setAttribute('aria-busy', 'true');
    stream.view = { block, panel, content };
    bubble.append(header, panel, content);
    block.append(bubble);
    paintReply(stream);
    return block;
  }

  function paintReply(stream) {
    const { panel, content } = stream.view;
    panel.hidden = Boolean(stream.target && !stream.activity.size);
    panel.querySelector('summary').textContent = stream.activity.size ? 'Activity' : 'Stellar is thinking…';
    paintMessage(content, stream.shown);
  }

  function revealReply(stream) {
    if (stream.frame) return;
    stream.frame = requestAnimationFrame(() => {
      stream.frame = 0;
      const visible = stream.view?.block.isConnected;
      const remaining = stream.target.length - stream.shown.length;
      let end = stream.target.length;
      if (visible && !reducedMotion.matches && remaining > 0) {
        end = stream.shown.length + Math.max(2, Math.ceil(remaining / 4));
        if (/^[\uDC00-\uDFFF]$/.test(stream.target[end] || '')) end += 1;
      }
      stream.shown = stream.target.slice(0, end);
      if (visible) {
        const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
        if (stream.activityDirty) paintActivity(stream.view.panel, stream.activity.values());
        paintReply(stream);
        if (follow) log.scrollTop = log.scrollHeight;
      }
      stream.activityDirty = false;
      if (stream.shown !== stream.target) revealReply(stream);
    });
  }

  function streamUpdate(stream, event) {
    if (event.type === 'text') {
      stream.target = (stream.target + event.delta).slice(0, 3000);
      revealReply(stream);
    } else if (event.type === 'reset') {
      stream.target = stream.shown = '';
      revealReply(stream);
    } else if (event.type === 'tool' || event.type === 'summary') {
      const key = event.type + ':' + event.id;
      if (stream.activity.size >= 20 && !stream.activity.has(key)) return;
      if (event.type === 'summary') {
        const value = event.text ?? (stream.activity.get(key)?.text || '') + event.delta;
        stream.activity.set(key, { type: 'summary', text: value.slice(0, 2000) });
      } else {
        stream.activity.set(key, { type: 'tool', label: event.label, status: event.status });
      }
      stream.activityDirty = true;
      revealReply(stream);
    }
  }

  async function finishPreview(stream, answer) {
    const view = stream.view;
    if (!view?.block.isConnected || reducedMotion.matches || document.hidden) return;
    const completingText = Boolean(stream.target && stream.shown !== answer);
    if (completingText) {
      stream.target = answer;
      if (!answer.startsWith(stream.shown)) stream.shown = '';
      revealReply(stream);
    }
    const list = view.panel.querySelector('ul');
    const height = view.panel.open ? list.getBoundingClientRect().height : 0;
    if (height) {
      list.animate([{ maxHeight: height + 'px', opacity: 1 }, { maxHeight: '0px', opacity: 0 }],
        { duration: 160, easing: 'ease-out', fill: 'forwards' });
    }
    if (height || completingText) await new Promise(resolve => setTimeout(resolve, 160));
  }

  function savedPlace() {
    try {
      const { name, latitude, longitude } = JSON.parse(localStorage.getItem('stellar:weather:place')) || {};
      if (typeof name === 'string' && name.trim() && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
        return { place: { name: name.slice(0, 120), latitude, longitude } };
      }
    } catch {}
    return {};
  }

  async function requestReply(body, stream) {
    const response = await fetch('/api/chat/message', {
      method: 'POST', cache: 'no-store', signal: stream.controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      const data = await response.json().catch(() => ({}));
      if (response.ok && typeof data.text === 'string') return data;
      throw new Error(typeof data.detail === 'string' ? data.detail : 'Stellar could not start this reply.');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let reply;
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const event = JSON.parse(line.slice(5));
          if (event.type === 'done') reply = event.reply;
          if (event.type === 'error') throw new Error(event.message);
          streamUpdate(stream, event);
        }
        if (done && reply) return reply;
        if (done) break;
      }
      throw new Error('The reply was interrupted. Send your message again to retry.');
    } finally {
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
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
    if (action.kind === 'weight') return 'Record weight · ' + action.lbs + ' lb · ' + action.day;
    if (action.kind === 'wake') return 'Record wake-up time · ' + action.time + ' · ' + action.day;
    return 'Review task change';
  }

  async function request(url, body, method = 'POST') {
    const response = await fetch(url, { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Stellar could not finish this request.');
    return data;
  }

  function messageHeader(message, content) {
    const heading = text('header', '', 'chat-message-header');
    const actions = text('div', '', 'chat-message-actions');
    const copy = text('button', '', 'chat-message-button');
    copy.type = 'button';
    copy.title = 'Copy message';
    copy.setAttribute('aria-label', copy.title);
    copy.innerHTML = icon('copy');
    const copyStatus = text('span', '', 'chat-sr');
    copyStatus.setAttribute('role', 'status');
    let copyTimer;
    copy.addEventListener('click', async () => {
      let label, symbol;
      try {
        await navigator.clipboard.writeText(message.content);
        label = 'Copied';
        symbol = 'copied';
      } catch {
        label = 'Couldn’t copy. Select the message text to copy it.';
        symbol = 'copyError';
      }
      clearTimeout(copyTimer);
      copyStatus.textContent = copy.title = label;
      copy.setAttribute('aria-label', label);
      copy.innerHTML = icon(symbol);
      copyTimer = setTimeout(() => {
        copy.title = 'Copy message';
        copy.setAttribute('aria-label', copy.title);
        copy.innerHTML = icon('copy');
        copyStatus.textContent = '';
      }, 1800);
    });
    actions.append(copy, copyStatus);
    if (VoiceContext) {
      const play = text('button', '', 'chat-message-button chat-speak');
      const voiceLabel = text('span', '', 'chat-voice-label');
      voiceLabel.hidden = true;
      voiceLabel.setAttribute('role', 'status');
      play.type = 'button';
      play.dataset.message = message.id;
      play.addEventListener('click', () => readAloud(message.id, content.innerText.trim()));
      actions.append(voiceLabel, play);
    }
    let speaker = message.role === 'user' ? 'You' : 'Stellar';
    if (message.route && Object.hasOwn(groups.model, message.route.model) && Object.hasOwn(groups.effort, message.route.effort)) {
      speaker += ' · ' + groups.model[message.route.model] + ' · ' + groups.effort[message.route.effort];
    }
    heading.append(text('span', speaker, 'chat-speaker'), actions);
    return heading;
  }

  async function readAloud(id, words) {
    const active = speaking?.id === id;
    stopSpeech();
    if (!words || active) return;
    const run = { id, controller: new AbortController(), source: null };
    speaking = run;
    refreshSpeechButtons();
    try {
      voiceContext ||= new VoiceContext();
      await voiceContext.resume();
      if (speaking !== run) return;
      let bytes = speechCache?.words === words ? speechCache.bytes : null;
      if (!bytes) {
        const response = await fetch('/api/chat/speech', {
          method: 'POST', cache: 'no-store', signal: run.controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: Array.from(words).slice(0, 3600).join('') }),
        });
        if (!response.ok) throw new Error('Speech request failed');
        bytes = await response.arrayBuffer();
      }
      if (speaking !== run) return;
      const buffer = await voiceContext.decodeAudioData(bytes.slice(0));
      if (speaking !== run) return;
      speechCache = { words, bytes };
      const source = voiceContext.createBufferSource();
      source.buffer = buffer;
      source.connect(voiceContext.destination);
      source.onended = () => {
        source.disconnect();
        if (speaking !== run) return;
        speaking = null;
        refreshSpeechButtons();
      };
      source.start();
      run.source = source;
      refreshSpeechButtons();
    } catch {
      if (speaking !== run) return;
      status.textContent = 'Could not read this message aloud. Try again.';
      stopSpeech();
    }
  }

  function stopSpeech() {
    if (!speaking) return;
    const run = speaking;
    speaking = null;
    run.controller.abort();
    if (run.source) {
      run.source.onended = null;
      run.source.stop();
      run.source.disconnect();
    }
    refreshSpeechButtons();
  }

  function refreshSpeechButtons() {
    for (const button of log.querySelectorAll('.chat-speak')) {
      const playing = button.dataset.message === speaking?.id;
      button.title = playing ? 'Stop reading' : 'Read aloud (AI voice)';
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', String(playing));
      button.innerHTML = icon(playing ? 'stop' : 'speak');
      const label = button.previousElementSibling;
      label.hidden = !playing;
      label.textContent = playing ? (speaking.source ? 'AI voice' : 'Preparing AI voice…') : '';
    }
  }

  async function nameConversation(id) {
    const key = prefix + id;
    const row = thread(id);
    const opening = row?.messages[0];
    if (signedOut || row?.titleGenerated || opening?.role !== 'user' || titleJobs.has(key)) return;
    titleJobs.add(key);
    try {
      const { title } = await request('/api/chat/title', { opening: Array.from(opening.content).slice(0, 1000).join('') });
      const latest = thread(id);
      if (!signedOut && title && latest && !latest.titleGenerated) {
        latest.title = title;
        latest.titleGenerated = true;
        store(latest, { touch: false });
        renderHistory(savedThreads());
      }
    } catch {} finally {
      titleJobs.delete(key);
    }
  }

  async function reserve(id, title, series, starts, ends) {
    await request('/api/calendar/events', { id, title, task_title: title, task_series_id: series,
      kind: 'task', starts_at: starts, ends_at: ends });
    save('stellar:calendar:changed', Date.now() + ':' + id);
  }

  function slotTimeLabel(slot) {
    const start = new Date(slot.start * 1000), end = new Date(slot.end * 1000);
    const time = slot.start % 60 || slot.end % 60 ? slotSeconds : slotTime;
    return slotDay.format(start) === slotDay.format(end)
      ? time.formatRange(start, end)
      : time.format(start) + ' – ' + time.format(end) + ' ' + slotDay.format(end);
  }

  function slotLabel(slot) {
    return slotDay.format(slot.start * 1000) + ' · ' + slotTimeLabel(slot);
  }

  function ruleDetails(draft) {
    const { min_temperature_c: min, max_temperature_c: max } = draft.rule;
    return draft.summary.map(detail => detail.startsWith('Feels like ')
      ? 'Feels like ' + temperature.format(min) + '–' + temperature.format(max) + ' °C'
      : detail);
  }

  function updatePlan(threadId, messageId, update) {
    const row = thread(threadId);
    const plan = row?.messages.find(message => message.id === messageId)?.plan;
    if (!signedOut && plan) {
      update(plan);
      store(row, { touch: false });
    }
  }

  function runPlanAction(messageId, progress, operation) {
    return async () => {
      if (signedOut || applyingPlans.has(messageId)) return;
      applyingPlans.add(messageId);
      planFeedback.set(messageId, progress);
      render();
      try {
        planFeedback.set(messageId, await operation() || '');
      } catch (error) {
        planFeedback.set(messageId, error.message);
      } finally {
        applyingPlans.delete(messageId);
        render();
      }
    };
  }

  async function savePlanRules(threadId, messageId, draft) {
    const version = encodeURIComponent(draft.updatedAt || 'new');
    await request('/api/calendar/task-planning/' + draft.seriesId + '?expected_version=' + version, draft.rule, 'PUT');
    save('stellar:calendar:planning-changed', Date.now() + ':' + draft.seriesId);
    updatePlan(threadId, messageId, plan => { plan.rulesSaved = true; });
  }

  async function bookPlanSlots(threadId, messageId, plan, slots) {
    const { planTask } = await import('/app-assets/chat-planner.js?v=3');
    const checked = await planTask(plan.query, tz, slots);
    let added = 0, errorMessage = '';
    for (const slot of slots) {
      if (signedOut) return;
      try {
        if (!checked.alreadySaved.includes(slot.id)) {
          if (checked.provisional) throw new Error('All connected calendars need to sync before adding these times.');
          if (!checked.slots.some(option => option.start === slot.start && option.end === slot.end &&
              option.taskSeriesId === slot.taskSeriesId && option.taskTitle === slot.taskTitle)) {
            throw new Error('That time is no longer recommended. Ask for updated times.');
          }
          await reserve(slot.id, slot.taskTitle, slot.taskSeriesId,
            new Date(slot.start * 1000).toISOString(), new Date(slot.end * 1000).toISOString());
        }
        updatePlan(threadId, messageId, latest => {
          latest.slots.find(option => option.id === slot.id).saved = true;
        });
        added += 1;
      } catch (error) {
        errorMessage ||= error.message;
      }
    }
    if (errorMessage && added) return 'Added ' + added + ' of ' + slots.length + ' times. ' + errorMessage;
    return errorMessage;
  }

  function planCard(threadId, messageId, plan) {
    const group = text('div', '', 'chat-plan');
    const busy = applyingPlans.has(messageId);
    const control = (label, progress, operation, style = '') => {
      const button = text('button', label, 'chat-button' + style);
      button.type = 'button';
      button.disabled = busy;
      button.addEventListener('click', runPlanAction(messageId, progress, operation));
      return button;
    };
    if (plan.slots.length) {
      const suggestions = text('section', '', 'chat-plan-suggestions');
      const header = text('header', '', 'chat-plan-header');
      const title = text('h3', '', 'chat-plan-title');
      title.innerHTML = icon('calendar');
      title.append(text('span', 'Suggested times'));
      header.append(title);
      suggestions.append(header);
      if (plan.provisional) suggestions.append(text('p', 'Some connected calendars couldn’t sync.', 'chat-plan-meta chat-plan-notice'));

      const list = text('ul', '', 'chat-plan-slots');
      const reservedDays = new Set(plan.slots.filter(slot => slot.saved).map(slot => slot.day));
      const available = [];
      const now = Date.now() / 1000;
      for (const slot of plan.slots) {
        const start = new Date(slot.start * 1000);
        const item = text('li', '', 'chat-plan-slot');
        const date = text('time', '', 'chat-plan-date');
        date.dateTime = start.toISOString();
        date.append(text('span', slotWeekday.format(start)), text('strong', slotDate.format(start)));
        const details = text('div', '', 'chat-plan-details');
        details.append(text('strong', slotTimeLabel(slot)));
        if (Number.isFinite(slot.rain)) details.append(text('small', slot.rain + '% rain chance', 'chat-plan-meta'));
        item.append(date, details);

        const label = slot.saved ? 'Added' : slot.start <= now ? 'Time passed' : reservedDays.has(slot.day) ? 'Day booked' : '';
        if (label) item.append(text('span', label, slot.saved ? 'chat-plan-status is-saved' : 'chat-plan-status'));
        else {
          available.push(slot);
          const add = control('Add', 'Checking availability…', () => bookPlanSlots(threadId, messageId, plan, [slot]), ' chat-plan-add');
          add.insertAdjacentHTML('afterbegin', icon('plus'));
          add.setAttribute('aria-label', 'Add ' + slot.taskTitle + ' to Calendar · ' + slotLabel(slot));
          item.append(add);
        }
        list.append(item);
      }
      suggestions.append(list);
      if (available.length > 1 && new Set(available.map(slot => slot.day)).size === available.length) {
        const addAll = control('Add all ' + available.length, 'Checking availability…',
          () => bookPlanSlots(threadId, messageId, plan, available), ' chat-plan-add-all');
        addAll.setAttribute('aria-label', 'Add ' + available.length + ' times to Calendar');
        header.append(addAll);
      }
      group.append(suggestions);
    }

    const draft = plan.draft;
    if (draft) {
      const rules = text('details', '', 'chat-plan-rules');
      const heading = plan.rulesSaved ? 'Planning rules saved' : draft.changed ? 'Proposed planning rules' : 'Planning rules';
      const summary = text('summary', heading);
      rules.open = openPlanRules.has(messageId);
      rules.addEventListener('toggle', () => {
        if (!rules.isConnected) return;
        if (rules.open) openPlanRules.add(messageId);
        else openPlanRules.delete(messageId);
      });
      const body = text('div', '', 'chat-plan-rule-body');
      const details = text('ul', '', 'chat-plan-rule-list');
      for (const detail of ruleDetails(draft)) details.append(text('li', detail));
      body.append(details);
      if (draft.changed && !plan.rulesSaved) {
        body.append(control(draft.enabling ? 'Enable planning and save rules' : 'Save planning rules',
          'Saving planning rules…', () => savePlanRules(threadId, messageId, draft)));
      }
      rules.append(summary, body);
      group.append(rules);
    }
    if (plan.href) {
      const link = text('a', plan.href === '/tasks' ? 'Open Settings' : 'Open Calendar', 'chat-button');
      link.href = plan.href === '/tasks' ? '/tasks' : '/calendar';
      link.target = '_top';
      group.append(link);
    }
    const feedback = text('p', planFeedback.get(messageId) || '', 'chat-plan-error');
    feedback.setAttribute('role', 'status');
    group.append(feedback);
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
        } else if (action.kind === 'weight') {
          await request('/api/day/' + encodeURIComponent(action.day) + '/weight?' + new URLSearchParams({ lbs: action.lbs }), {});
        } else if (action.kind === 'wake') {
          await request('/api/day/' + encodeURIComponent(action.day) + '/wake?' + new URLSearchParams({ time: action.time }), {});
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
    const stream = { id: crypto.randomUUID(), controller: new AbortController(), activity: new Map(),
      target: '', shown: '', open: true, frame: 0 };
    pending.set(id, stream);
    input.value = '';
    select(id, { focus: true });
    log.scrollTop = log.scrollHeight;
    try {
      const messages = row.messages.slice(-16).map(({ role, content, actions, plan }) => {
        const rules = plan?.draft ? [plan.draft.title + ' planning rules (' + (plan.rulesSaved ? 'saved' : 'preview') + '): ' +
          plan.draft.summary.join(', ')] : [];
        const history = [...(actions || []).map(action => description(action) + ' (' + (action.result || 'proposed') + ')'),
          ...rules,
          ...(plan?.slots || []).map(slot => slotLabel(slot) + (slot.saved ? ' (added to Calendar)' : ' (suggested)'))].join('\n');
        return { role, content: (history ? content + '\n' + history : content).slice(0, 3000) };
      });
      const data = await requestReply({ messages, ...selection, ...savedPlace() }, stream);
      if (data.calendar_changed) save('stellar:calendar:changed', Date.now() + ':chat');
      if (signedOut) return;
      let plan;
      if (data.plan) {
        const activity = Array.from(stream.activity).find(([, entry]) => entry.status === 'running');
        const key = activity?.[0].slice('tool:'.length) || 'calendar';
        const label = 'Find calendar times';
        streamUpdate(stream, { type: 'tool', id: key, label, status: 'running' });
        const { planTask } = await import('/app-assets/chat-planner.js?v=3');
        const result = await planTask(data.plan, tz);
        if (signedOut) return;
        streamUpdate(stream, { type: 'tool', id: key, label, status: 'done' });
        data.text = result.text;
        plan = { query: data.plan, draft: result.draft, href: result.href, provisional: result.provisional,
          slots: result.slots.map(slot => ({ ...slot, id: crypto.randomUUID() })) };
      }
      await finishPreview(stream, data.text);
      if (signedOut) return;
      const fresh = thread(id) || row;
      const reply = { id: stream.id, role: 'assistant', content: data.text, actions: data.actions, plan, route: data.route,
        activity: Array.from(stream.activity.values()) };
      fresh.messages.push(reply);
      store(fresh);
      cancelAnimationFrame(stream.frame);
      if (current === id) settleReply(id, stream, reply);
    } catch (error) {
      if (signedOut) return;
      failed.set(id, { message, messageId: row.messages.at(-1).id, error: error.message });
      if (current === id && !input.value) input.value = message;
    } finally {
      cancelAnimationFrame(stream.frame);
      pending.delete(id);
      if (!signedOut) render();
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
    stopSpeech();
    speechCache = null;
    signedOut = true;
    pending.forEach(stream => stream.controller.abort());
    local.clear();
    drafts.clear();
    failed.clear();
    log.replaceChildren();
    historyLists.forEach(list => list.replaceChildren());
    titleSizes.disconnect();
    titlePans.forEach((_, viewport) => resetTitlePan(viewport));
    modelMenu.hidden = true;
    input.value = '';
    input.disabled = true;
    sendButton.disabled = true;
  });
  window.addEventListener('pagehide', () => {
    stopSpeech();
    pending.forEach(stream => stream.controller.abort());
  });
  if (mini) window.addEventListener('stellar:mini-chat-close', stopSpeech);
  window.addEventListener('stellar:visibility', () => { if (window.stellarPageActive?.() === false) stopSpeech(); });
  sampleGreeting();
  render();
  if (current) nameConversation(current);
})();
