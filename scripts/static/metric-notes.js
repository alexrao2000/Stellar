/* Notes use the metric module's stable ID. Cached notes and chart markers stay
   visible while the active metric refreshes. Only date context crosses frames. */
(() => {
  const $ = id => document.getElementById(id);
  const add = $('metric-add-note');
  if (!add) return;
  const details = $('metric-notes'), list = $('metric-note-list'), error = $('metric-note-error');
  const editor = $('metric-note-editor'), form = $('metric-note-form'), feedback = $('metric-note-feedback');
  const remove = $('metric-note-delete'), cancel = $('metric-note-close');
  const save = form.querySelector('[type=submit]');
  const start = form.elements.start_day, end = form.elements.end_day, note = form.elements.note;
  const store = new Map(), invalidation = 'stellar:metric-notes-changed';
  const dateFormat = new Intl.DateTimeFormat([], { dateStyle: 'medium', timeZone: 'UTC' });
  let current, frame, editing, id, working = false, previouslyFocused;

  function showFeedback(message) {
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  function entry(metric) {
    if (!store.has(metric)) store.set(metric, { rows: [], checked: 0, request: null, failed: false, day: '' });
    return store.get(metric);
  }

  async function request(path, options = {}) {
    const response = await fetch('/api/metrics/annotations' + path, { cache: 'no-store', ...options });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const failure = new Error(typeof data.detail === 'string' ? data.detail : 'Could not save this note. Try again.');
      failure.conflict = response.status === 409;
      throw failure;
    }
    return data;
  }

  function chartNotes(target = frame) {
    if (!current || target !== frame) return;
    try { target.contentWindow?.stellarMetricNotes?.(entry(current.id).rows); } catch {}
  }

  function render() {
    const state = entry(current.id);
    error.hidden = !state.failed;
    details.hidden = !state.rows.length;
    $('metric-note-count').textContent = state.rows.length === 1 ? '1 note' : state.rows.length + ' notes';
    list.replaceChildren(...state.rows.map(row => {
      const item = document.createElement('li');
      const body = document.createElement('div');
      const dates = document.createElement('strong');
      const first = new Date(row.start_day + 'T00:00:00Z');
      const last = new Date(row.end_day + 'T00:00:00Z');
      dates.textContent = row.start_day === row.end_day ? dateFormat.format(first) : dateFormat.formatRange(first, last);
      const text = document.createElement('p');
      text.textContent = row.note;
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Edit';
      edit.setAttribute('aria-label', 'Edit note for ' + dates.textContent);
      edit.addEventListener('click', () => open(row));
      body.append(dates, text);
      item.append(body, edit);
      return item;
    }));
    chartNotes();
  }

  function refresh(force = false) {
    if (!current || !window.stellarPageActive()) return;
    const metric = current.id, state = entry(metric);
    if (state.request || !force && Date.now() - state.checked < 15000) return;
    const job = request('?metric=' + encodeURIComponent(metric), { priority: 'low' });
    state.request = job;
    job.then(data => {
      if (state.request !== job) return;
      if (!Array.isArray(data.annotations)) throw new Error('Missing notes');
      state.rows = data.annotations;
      state.failed = false;
      state.checked = Date.now();
    }).catch(() => {
      if (state.request === job) state.failed = true;
    }).finally(() => {
      if (state.request !== job) return;
      state.request = null;
      if (current.id === metric) render();
    });
  }

  function open(row) {
    if (!current || editor.open || working) return;
    previouslyFocused = document.activeElement;
    form.reset();
    editing = row;
    id = row?.id || crypto.randomUUID();
    $('metric-note-heading').textContent = row ? 'Edit note' : 'Add note';
    $('metric-note-chart').textContent = current.label;
    start.value = row?.start_day || entry(current.id).day || StellarReports.today();
    end.value = row && row.end_day !== row.start_day ? row.end_day : '';
    end.min = start.value;
    note.value = row?.note || '';
    remove.hidden = !row;
    remove.textContent = 'Delete note';
    showFeedback('');
    editor.showModal();
  }

  function setWorking(value) {
    working = value;
    save.disabled = remove.disabled = cancel.disabled = value;
    form.setAttribute('aria-busy', String(value));
  }

  async function write(deleting = false) {
    if (working) return;
    const metric = current.id, state = entry(metric);
    const body = { start_day: start.value, end_day: end.value || start.value, note: note.value.trim() };
    if (!deleting && !body.note) { showFeedback('Enter a note.'); note.focus(); return; }
    showFeedback('');
    setWorking(true);
    try {
      const path = editing ? '/' + id : '';
      if (editing) body.version = editing.version;
      else Object.assign(body, { id, metric });
      const data = deleting
        ? await request(path + '?version=' + encodeURIComponent(editing.version), { method: 'DELETE' })
        : await request(path, { method: editing ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      state.request = null;
      state.rows = state.rows.filter(row => row.id !== id);
      if (!deleting) state.rows.push(data);
      state.rows.sort((a, b) => b.start_day.localeCompare(a.start_day) || a.id.localeCompare(b.id));
      state.failed = false;
      render();
      editor.close();
      try { localStorage.setItem(invalidation, crypto.randomUUID()); } catch {}
      refresh(true);
    } catch (failure) {
      showFeedback(failure.message);
      if (failure.conflict) refresh(true);
    } finally {
      setWorking(false);
    }
  }

  add.addEventListener('click', () => open());
  cancel.addEventListener('click', () => editor.close());
  editor.addEventListener('cancel', event => { if (working) event.preventDefault(); });
  editor.addEventListener('close', () => {
    (previouslyFocused?.isConnected ? previouslyFocused : add).focus();
  });
  start.addEventListener('change', () => { end.min = start.value; });
  form.addEventListener('submit', event => { event.preventDefault(); write(); });
  remove.addEventListener('click', () => {
    if (remove.textContent === 'Delete note') {
      remove.textContent = 'Confirm deletion';
      showFeedback('Delete this note?');
    } else write(true);
  });
  $('metric-note-retry').addEventListener('click', () => refresh(true));
  window.addEventListener('focus', () => refresh());
  window.addEventListener('stellar:visibility', () => refresh());
  document.addEventListener('visibilitychange', () => refresh());
  window.addEventListener('storage', event => {
    if (event.key !== invalidation) return;
    for (const state of store.values()) { state.checked = 0; state.request = null; }
    refresh(true);
  });
  window.stellarMetricNoteDay = (day, source) => {
    if (current && source === frame.contentWindow && /^\d{4}-\d{2}-\d{2}$/.test(day)) entry(current.id).day = day;
  };
  window.stellarOpenMetricNote = (id, source) => {
    if (!current || source !== frame.contentWindow) return;
    const row = entry(current.id).rows.find(item => item.id === id);
    if (row) open(row);
  };
  window.stellarMetricAnnotations = {
    select(module, target) {
      if (current?.id !== module.id) {
        editor.close();
        details.open = false;
      }
      current = module;
      frame = target;
      render();
      refresh();
    },
    paint: chartNotes,
  };
})();
