/* One visible app window receives database revision events over Realtime.
   Conditional revision checks recover missed events and serve as a fallback.
   Cached sections share the connection and protect drafts and pending writes. */
(() => {
  const coreScopes = ['records', 'definitions', 'pool'];
  const scopes = [...coreScopes, 'calendar', 'planning', 'chat'];
  const pollInterval = 2500;
  const reconcileInterval = 60000;
  const maxBackoff = 30000;
  let root;
  try { root = top === window ? null : top.StellarSync; } catch {}
  if (top !== window) {
    window.StellarSync = {
      get managed() { return root?.managed === true; },
      get revisions() { return root?.revisions ?? null; },
      subscribe(domains, refresh) { return root?._register(window, domains, refresh) || (() => {}); },
      check() { root?.check(); }, retry() { root?.retry(); },
    };
  } else {
    const entries = new Set();
    let versions = null, etag = '', timer, retryTimer, busy = false, again = false, delay = pollInterval, stopped = false;
    let initialRead = null;
    let socket = null, ticket = null, ticketRequest = null, connected = false, pushSequence = 0;
    let reconnectTimer, joinTimer, heartbeatTimer, heartbeatRef, renewalTimer, retryDelay = 1000;
    const canConnect = () => !initialRead && !stopped && !document.hidden && navigator.onLine &&
      ['/', '/today', '/calendar', '/chat', '/metrics', '/data', '/tasks', '/pool', '/docs'].includes(location.pathname);
    const visible = owner => {
      try { return !owner.document.hidden && owner.stellarPageActive?.() !== false &&
        (owner === window || !owner.frameElement.hidden && owner.frameElement.getClientRects().length > 0); } catch { return false; }
    };
    const valid = data => coreScopes.every(scope => /^\d+$/.test(String(data?.[scope])));
    const dirty = entry => versions && entry.domains.some(scope => versions[scope] != null && entry.seen[scope] !== versions[scope]);
    const pump = () => {
      if (document.hidden || stopped || !versions) return;
      entries.forEach(entry => {
        if (entry.busy || !dirty(entry) || !entry.background && !visible(entry.owner)) return;
        const observed = { ...versions };
        entry.busy = true;
        let applied = false;
        Promise.resolve().then(() => entry.refresh(observed)).then(result => {
          applied = result === true;
          if (applied) entry.domains.forEach(scope => { entry.seen[scope] = observed[scope]; });
        }).catch(() => {}).finally(() => {
          entry.busy = false;
          // A newer revision may have arrived while this refresh was in flight.
          if (applied && dirty(entry)) pump();
        });
      });
    };
    const retry = () => { clearTimeout(retryTimer); retryTimer = setTimeout(pump, 250); };
    const check = async () => {
      clearTimeout(timer);
      if (initialRead || stopped || document.hidden || !navigator.onLine) return;
      if (busy) { again = true; return; }
      busy = true;
      const sequence = pushSequence;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch('/api/changes', { cache: 'no-store', priority: 'low', signal: controller.signal,
          headers: etag ? { 'If-None-Match': etag } : {} });
        if (response.status !== 304) {
          if (!response.ok) throw Error('Sync unavailable');
          const data = await response.json();
          if (!valid(data)) throw Error('Invalid revisions');
          // An HTTP check may complete after a more recent WebSocket event.
          versions = Object.fromEntries(scopes.filter(scope => /^\d+$/.test(String(data[scope])) || versions?.[scope] != null).map(scope => {
            const value = String(data[scope] ?? versions[scope]);
            return [scope, sequence !== pushSequence && versions && BigInt(versions[scope] ?? -1) > BigInt(value)
              ? versions[scope] : value];
          }));
          etag = response.headers.get('ETag') || '';
        }
        delay = pollInterval; pump();
      } catch { delay = Math.min(maxBackoff, delay * 2); }
      finally {
        clearTimeout(timeout); busy = false;
        if (!stopped && !document.hidden) {
          timer = setTimeout(check, again ? 0 : connected ? reconcileInterval : delay);
          again = false;
        }
      }
    };
    function closeSocket() {
      const current = socket;
      socket = null; connected = false; heartbeatRef = null;
      clearTimeout(joinTimer); clearTimeout(renewalTimer); clearInterval(heartbeatTimer);
      current?.close();
    }
    function stopRealtime() {
      clearTimeout(reconnectTimer);
      ticketRequest?.abort();
      ticketRequest = null;
      closeSocket();
    }
    function reconnect() {
      closeSocket();
      if (!canConnect()) return;
      check();
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(startRealtime, retryDelay);
      retryDelay = Math.min(maxBackoff, retryDelay * 2);
    }
    async function startRealtime() {
      if (!canConnect() || socket || ticketRequest || typeof WebSocket !== 'function') return;
      clearTimeout(reconnectTimer);
      if (!ticket || ticket.until - Date.now() < 30000) {
        const controller = new AbortController();
        ticketRequest = controller;
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          const response = await fetch('/api/changes/ticket', {
            method: 'POST', cache: 'no-store', signal: controller.signal,
          });
          if (!response.ok) throw Error('Realtime unavailable');
          const data = await response.json();
          if (!/^wss?:\/\//.test(data.url) || !/^stellar-sync:[A-Za-z0-9_-]{43}$/.test(data.topic) ||
              !Number.isFinite(data.expires_in) || data.expires_in < 60) throw Error('Invalid subscription');
          if (ticketRequest !== controller || !canConnect()) return;
          ticket = { ...data, until: Date.now() + data.expires_in * 1000 };
        } catch {
          if (ticketRequest === controller) reconnect();
          return;
        } finally {
          clearTimeout(timeout);
          if (ticketRequest === controller) ticketRequest = null;
        }
      }
      if (!canConnect() || socket) return;
      let current;
      try { current = new WebSocket(ticket.url); } catch { reconnect(); return; }
      socket = current;
      const topic = 'realtime:' + ticket.topic;
      let ref = 1;
      const send = (target, event, payload, messageRef) => {
        current.send(JSON.stringify({ topic: target, event, payload, ref: messageRef, join_ref: target === topic ? '1' : null }));
      };
      const lost = () => { if (socket === current) reconnect(); };
      joinTimer = setTimeout(lost, 8000);
      current.addEventListener('open', () => {
        if (socket !== current) return;
        send(topic, 'phx_join', { config: { private: true, broadcast: { ack: false, self: false },
          presence: { enabled: false }, postgres_changes: [] } }, '1');
      });
      current.addEventListener('message', event => {
        if (socket !== current) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.event === 'phx_error' || message.event === 'phx_close') { lost(); return; }
        if (message.event === 'phx_reply' && message.ref === '1') {
          if (message.payload?.status !== 'ok') { lost(); return; }
          clearTimeout(joinTimer);
          connected = true; retryDelay = 1000;
          check(); // Recover changes committed before the subscription joined.
          heartbeatTimer = setInterval(() => {
            if (heartbeatRef) { lost(); return; }
            heartbeatRef = String(++ref);
            send('phoenix', 'heartbeat', {}, heartbeatRef);
          }, 20000);
          renewalTimer = setTimeout(() => { ticket = null; lost(); }, Math.max(0, ticket.until - Date.now() - 30000));
          return;
        }
        if (message.event === 'phx_reply' && message.ref === heartbeatRef) {
          heartbeatRef = null; return;
        }
        if (!connected || message.topic !== topic || message.event !== 'broadcast' ||
            message.payload?.event !== 'revision') return;
        const change = message.payload.payload;
        if (!scopes.includes(change?.scope) || !/^\d+$/.test(String(change.version))) return;
        if (!versions) { check(); return; }
        if (BigInt(change.version) <= BigInt(versions[change.scope] ?? -1)) return;
        pushSequence++;
        versions = { ...versions, [change.scope]: String(change.version) };
        pump();
      });
      current.addEventListener('error', lost);
      current.addEventListener('close', lost);
    }
    const register = (owner, domains, refresh, background = false) => {
      const entry = { owner, background, domains: domains.filter(scope => scopes.includes(scope)), refresh, seen: {}, busy: false };
      entries.add(entry); retry();
      const remove = () => entries.delete(entry);
      owner.addEventListener('pagehide', event => { if (!event.persisted) remove(); });
      return remove;
    };
    const startAfter = (work, readVersions) => {
      initialRead = work;
      const ready = applied => {
        if (initialRead !== work) return;
        initialRead = null;
        const baseline = applied === true ? readVersions() : null;
        if (!versions && valid(baseline)) versions = baseline;
        clearTimeout(timer);
        if (!stopped && !document.hidden) timer = setTimeout(check, versions ? delay : 1200);
        startRealtime();
      };
      Promise.resolve(work).then(ready, ready);
      return () => ready(false);
    };
    window.StellarSync = { get managed() { return versions !== null; }, get realtime() { return connected; }, get revisions() { return versions; }, _register: register, startAfter,
      subscribe(domains, refresh, background) { return register(window, domains, refresh, background); }, check, retry };
    const wake = () => { delay = pollInterval; check(); retry(); startRealtime(); };
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    window.addEventListener('stellar:section', wake);
    window.addEventListener('storage', event => { if (event.key === 'stellar:records-changed') check(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) wake();
      else { clearTimeout(timer); stopRealtime(); }
    });
    window.addEventListener('offline', stopRealtime);
    const shutdown = () => { stopped = true; clearTimeout(timer); clearTimeout(retryTimer); stopRealtime(); };
    window.addEventListener('pagehide', shutdown);
    window.addEventListener('stellar:task-cache-cleared', shutdown);
    window.addEventListener('pageshow', event => { stopped = false; if (event.persisted) wake(); });
    const start = () => {
      if (initialRead || versions) return;
      if (!['/', '/today', '/calendar', '/chat', '/metrics', '/data', '/tasks', '/pool', '/docs'].includes(location.pathname)) return;
      timer = setTimeout(check, 1200);
      startRealtime();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
  }
  window.addEventListener('stellar:records-changed', () => window.StellarSync?.check());
  window.addEventListener('stellar:visibility', () => window.StellarSync?.retry());
  document.addEventListener('focusout', () => window.StellarSync?.retry());
  document.addEventListener('change', () => window.StellarSync?.retry());
})();
