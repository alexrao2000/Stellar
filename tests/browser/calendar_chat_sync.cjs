/* Two separate browser profiles share only the server fixture. A calendar
   revision must arrive without waiting for a poll, and a pending plan must
   survive another device opening it and recording its approval. */
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { chromium, webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { hour, today } = require('../weather_fixture.cjs');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';
const ws = 'wss://fixture.invalid/realtime/v1/websocket?apikey=sb_publishable_fixture&vsn=1.0.0';
const scope = createHash('sha256').update('stellar-chat:local').digest('hex');
const revisions = { records: '1', definitions: '1', pool: '1', calendar: '1', planning: '1', chat: '0' };
const threads = new Map(), sockets = new Map(), events = [];
let writes = 0;

function publish(name) {
  revisions[name] = String(+revisions[name] + 1);
  for (const [socket, topic] of sockets) socket.send(JSON.stringify({ topic, event: 'broadcast',
    payload: { type: 'broadcast', event: 'revision', payload: { scope: name, version: revisions[name] } } }));
}

async function client(browser, mobile) {
  const context = await browser.newContext({ ...(mobile ? devices['iPhone 13'] : {}), serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.clock.setFixedTime(new Date(hour(8) * 1000));
  const topic = 'stellar-sync:' + (mobile ? 'm' : 'd').repeat(43);
  await context.routeWebSocket(ws, socket => {
    socket.onMessage(raw => {
      const message = JSON.parse(raw);
      if (message.event === 'phx_join') sockets.set(socket, message.topic);
      socket.send(JSON.stringify({ topic: message.topic, event: 'phx_reply', ref: message.ref,
        payload: { status: 'ok', response: {} } }));
    });
    socket.onClose(() => sockets.delete(socket));
  });
  await context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const reply = json => route.fulfill({ json });
    if (path === '/api/changes/ticket') return reply({ topic, url: ws, expires_in: 900 });
    if (path === '/api/changes') return reply(revisions);
    if (path === '/api/calendar/events') {
      if (request.method() === 'POST') {
        events.push({ ...request.postDataJSON(), updated_at: new Date().toISOString() });
        publish('calendar');
        return reply(events.at(-1));
      }
      return reply({ events });
    }
    if (path === '/api/calendar/external-events') return reply({ events: [], connections: [], complete: true });
    if (path === '/api/calendar/task-planning') return reply({ tasks: [] });
    if (path === '/api/range') return reply({ days: {} });
    if (path === '/api/chat/threads') return reply({ enabled: true, scope,
      threads: [...threads.values()].filter(row => +row.version > +url.searchParams.get('since')) });
    if (path.startsWith('/api/chat/threads/')) {
      const { thread, expected, scope: owner } = request.postDataJSON();
      assert.equal(owner, scope);
      const prior = threads.get(thread.id);
      if (expected !== (prior?.version || '0')) return route.fulfill({ status: 409, json: { ...prior, conflict: true } });
      publish('chat');
      threads.set(thread.id, { version: revisions.chat, body: thread });
      return reply({ version: revisions.chat });
    }
    if (path === '/api/chat/message') return reply({ text: 'Review this plan.', actions: [
      { id: randomUUID(), kind: 'star_create', title: 'Pack lunch' },
      { id: randomUUID(), kind: 'star_create', title: 'Pick up tickets' },
    ] });
    if (path === '/api/chat/title') return reply({ title: 'Weekend Project' });
    if (path === '/api/chat/manage') return reply({ id: ++writes });
    return reply({});
  });
  return page;
}

(async () => {
  const chrome = await chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  const safari = await webkit.launch();
  try {
    const desktop = await client(chrome, false), phone = await client(safari, true);
    const older = { id: randomUUID(), title: 'Earlier conversation', updated: 1, titleGenerated: true,
      messages: [{ id: randomUUID(), role: 'user', content: 'Earlier conversation' }] };
    await phone.addInitScript(({ scope, older }) => {
      const key = 'stellar:chat:' + scope + ':' + older.id;
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(older));
    }, { scope, older });
    await Promise.all([desktop.goto(base + '/calendar?day=' + today + '&view=day'), phone.goto(base + '/chat')]);
    await Promise.all([desktop, phone].map(page => page.waitForFunction(() => StellarSync.realtime)));
    const event = { id: randomUUID(), title: 'Museum visit', kind: 'event', all_day: false,
      starts_at: new Date(hour(9) * 1000).toISOString(), ends_at: new Date(hour(10) * 1000).toISOString() };
    const start = Date.now();
    await phone.evaluate(event => fetch('/api/calendar/events', { method: 'POST', body: JSON.stringify(event) }), event);
    await desktop.getByRole('button', { name: /Museum visit/ }).waitFor();
    const latency = Date.now() - start;
    assert(latency < 1500, 'Calendar event arrived without a polling delay');
    await desktop.evaluate(() => window.stellarNavigate(new URL('/chat', location.href)));
    const chat = desktop.frameLocator('iframe.stellar-section[title="Chat · Stellar"]');
    await chat.getByText('Earlier conversation', { exact: true }).first().waitFor();
    await phone.locator('.chat-history-menu summary').click();
    await phone.getByRole('button', { name: 'New chat', exact: true }).click();
    await phone.getByRole('textbox', { name: 'Message' }).fill('Plan my weekend');
    await phone.getByRole('button', { name: 'Send', exact: true }).click();
    await chat.locator('#chat-threads button').filter({ hasText: 'Weekend Project' }).click();
    const approve = chat.getByRole('button', { name: 'Apply All 2 Changes' });
    await approve.waitFor();
    assert.equal(writes, 0);
    const mobileApprove = phone.getByRole('button', { name: 'Apply All 2 Changes' });
    await mobileApprove.waitFor();
    // Dispatch before either browser can hide the other user's approval button.
    await Promise.all([approve, mobileApprove].map(button => button.evaluate(el => el.click())));
    await phone.getByText('2 of 2 changes applied', { exact: true }).waitFor();
    await chat.getByText('2 of 2 changes applied', { exact: true }).waitFor();
    assert.equal(writes, 2);
    await phone.reload();
    await phone.getByText('2 of 2 changes applied', { exact: true }).waitFor();
    assert.equal(writes, 2);
    console.log('Calendar push:', latency, 'ms. Cross-device review, approval and reload passed.');
  } finally {
    await Promise.all([chrome.close(), safari.close()]);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
