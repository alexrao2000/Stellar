/* Separate desktop and phone browsers receive private revision broadcasts
   from a fixture backend. No shared storage, manual refresh, or polling tick
   is needed to see a committed remote task change. */
const assert = require('node:assert/strict');
const { chromium, webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';
const date = '2026-12-18';
const socketURL = 'wss://fixture.invalid/realtime/v1/websocket?apikey=sb_publishable_fixture&vsn=1.0.0';

(async () => {
  const desktopBrowser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  const phoneBrowser = await webkit.launch();
  try {
    const desktop = await desktopBrowser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 840 } });
    const phone = await phoneBrowser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
    let status = 'needsAction', revision = 1, committedAt = 0, disconnectDesktop = false;
    const connections = new Map(), polls = new Map([[desktop, 0], [phone, 0]]);
    const versions = () => ({ records: String(revision), definitions: '1', pool: '1' });
    const row = day => ({ id: 1, day, title: 'Demo task', list_title: 'Daily', optional: false,
      is_completed: status === 'completed', status });
    const publish = () => connections.forEach(({ socket, topic }) => {
      socket.send(JSON.stringify({ topic: 'realtime:' + topic, event: 'broadcast',
        payload: { type: 'broadcast', event: 'revision', payload: { scope: 'records', version: String(revision) } } }));
    });
    for (const [context, character] of [[desktop, 'a'], [phone, 'b']]) {
      const topic = 'stellar-sync:' + character.repeat(43);
      await context.routeWebSocket(socketURL, socket => {
        socket.onMessage(raw => {
          const message = JSON.parse(raw);
          if (message.event !== 'phx_join') return;
          assert.equal(message.topic, 'realtime:' + topic);
          assert.equal(message.payload.config.private, true);
          if (context === desktop && disconnectDesktop) {
            socket.close(); return;
          }
          connections.set(context, { socket, topic });
          socket.send(JSON.stringify({ topic: message.topic, event: 'phx_reply', ref: message.ref,
            payload: { status: 'ok', response: {} } }));
        });
        socket.onClose(() => {
          if (connections.get(context)?.socket === socket) connections.delete(context);
        });
      });
      await context.route('**/api/**', async route => {
        const request = route.request(), url = new URL(request.url());
        const headers = { 'X-Day-Complete': '1', 'X-Stellar-Revisions': JSON.stringify(versions()) };
        if (url.pathname === '/api/changes/ticket') return route.fulfill({ json: { url: socketURL, topic, expires_in: 900 } });
        if (url.pathname === '/api/changes') {
          polls.set(context, polls.get(context) + 1);
          return route.fulfill({ json: versions() });
        }
        if (url.pathname.endsWith('/report')) {
          const outcome = request.postDataJSON().state;
          status = outcome === 'done' ? 'completed' : outcome;
          revision++; committedAt = Date.now(); publish();
          return route.fulfill({ json: row(date) });
        }
        if (url.pathname.startsWith('/api/day/')) return route.fulfill({ json: [row(url.pathname.split('/')[3])], headers });
        if (url.pathname === '/api/range') return route.fulfill({ json: { days: { [date]: [row(date)] }, order: ['Demo task'] }, headers });
        if (url.pathname === '/api/pool') return route.fulfill({ json: { tasks: [], edges: [] } });
        return route.fulfill({ json: {} });
      });
    }
    const computer = await desktop.newPage(), mobile = await phone.newPage();
    await Promise.all([computer.goto(base + '/?day=' + date), mobile.goto(base + '/?day=' + date)]);
    const task = page => page.locator('#tasks .task').filter({ hasText: 'Demo task' });
    const waitStatus = (page, expected) => page.waitForFunction(expected =>
      [...document.querySelectorAll('#tasks .task')].find(node => node.textContent.includes('Demo task'))
        ?.classList.contains('done') === expected, expected);
    for (const page of [computer, mobile]) {
      await task(page).waitFor();
      await page.waitForFunction(() => StellarSync.realtime && StellarSync.managed);
    }
    await computer.waitForTimeout(200);
    const before = polls.get(desktop);
    await task(mobile).click();
    await waitStatus(computer, true);
    const phoneToDesktop = Date.now() - committedAt;
    assert(phoneToDesktop < 1500, 'Remote completion should arrive without the polling interval');
    assert.equal(polls.get(desktop), before, 'The push itself does not require a separate revision poll');
    await task(computer).click();
    await waitStatus(mobile, false);
    const desktopToPhone = Date.now() - committedAt;
    assert(desktopToPhone < 1500, 'Remote reversal should arrive immediately');

    disconnectDesktop = true;
    connections.get(desktop).socket.close();
    await computer.waitForFunction(() => !StellarSync.realtime);
    // Incomplete -> Don't Know -> Done uses the regular status toggle.
    const savedUnknown = mobile.waitForResponse(response => new URL(response.url()).pathname.endsWith('/report'));
    await task(mobile).click();
    await savedUnknown;
    await mobile.waitForFunction(() => !document.querySelector('#tasks .task[data-syncing]'));
    assert.equal(status, 'unknown');
    await task(mobile).click();
    await waitStatus(computer, true);
    assert(Date.now() - committedAt < 4500, 'Polling recovers an edit while the socket is unavailable');
    disconnectDesktop = false;
    await computer.waitForFunction(() => StellarSync.realtime);
    console.log('WebSocket delivery:', phoneToDesktop, 'ms phone to desktop,', desktopToPhone, 'ms desktop to phone; fallback and reconnection passed.');
  } finally {
    await Promise.all([desktopBrowser.close(), phoneBrowser.close()]);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
