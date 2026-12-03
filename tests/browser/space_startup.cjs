/* Use fake records and hold the live read to check that app startup paints
   from device storage. Test the real worker with Chromium offline and with
   API requests blocked in WebKit, whose offline mode rejects cached navigations. */
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';
const day = '2026-11-16', days = ['2026-11-15', day, '2026-11-17'];
const url = '/?view=3days&day=' + day;
const version = records => ({ records: String(records), definitions: '1', pool: '1' });
const payload = done => ({
  days: Object.fromEntries(days.map(day => [day, [{
    day, id: day, title: 'Morning run', list_title: 'Daily', is_completed: done,
    status: done ? 'completed' : 'needsAction',
  }]])), order: ['Morning run'],
});
const row = '.range-table-compact .range-task-name';

async function verifyRestore(browser, engine) {
  // WebKit requires an actual HTTP response for a 304.
  const conditional = createServer((request, response) => {
    const cors = {
      'Access-Control-Allow-Origin': new URL(base).origin,
      'Access-Control-Allow-Headers': 'If-None-Match',
      'Access-Control-Expose-Headers': 'ETag, X-Stellar-Revisions',
    };
    const tag = request.headers['if-none-match'];
    const match = /^"range-(\d+)"$/.exec(tag);
    if (request.method === 'OPTIONS') response.writeHead(204, cors);
    else if (match) response.writeHead(304, { ...cors, ETag: tag, 'X-Stellar-Revisions': JSON.stringify(version(match[1])) });
    else response.writeHead(412, cors);
    response.end();
  });
  conditional.listen(0, '127.0.0.1');
  await once(conditional, 'listening');
  const unchangedURL = 'http://127.0.0.1:' + conditional.address().port + '/api/range';
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-11-16T16:00:00Z'));
    await page.addInitScript(({ url, rows }) => {
      if (location.pathname !== '/' || location.search) return;
      if (!localStorage.getItem('stellar:last-location')) localStorage.setItem('stellar:last-location', url);
      for (const [date, tasks] of Object.entries(rows)) localStorage.setItem('td:' + date, JSON.stringify(tasks));
    }, { url: '/?view=3days&day=2026-11-08&focus=2026-11-08', rows: payload(false).days });
    let release, releaseResume, revision = 1, reads = 0, bodies = 0, checks = 0, unauthorized = false;
    const liveRead = new Promise(resolve => { release = resolve; });
    const resumeRead = new Promise(resolve => { releaseResume = resolve; });
    const navigations = [];
    page.on('request', request => { if (request.resourceType() === 'document') navigations.push(request.url()); });
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url());
      if (path.pathname === '/api/range') {
        reads++;
        if (unauthorized) return route.fulfill({ status: 401, json: { detail: 'Sign in required' } });
        if (reads === 1) {
          assert.equal(path.searchParams.get('with_revisions'), 'true');
          assert.equal(path.searchParams.get('start'), days[0]);
          assert.equal(path.searchParams.get('end'), days.at(-1));
          await liveRead;
        }
        const headers = { 'X-Stellar-Revisions': JSON.stringify(version(revision)), ETag: '"range-' + revision + '"' };
        if (route.request().headers()['if-none-match'] === headers.ETag) return route.continue({ url: unchangedURL });
        if (reads === 3) await resumeRead;
        bodies++;
        return route.fulfill({ json: payload(revision > 1), headers });
      }
      if (path.pathname === '/api/changes') {
        checks++;
        return route.fulfill({ json: version(revision) });
      }
      await route.fulfill({ json: {} });
    });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.locator(row).first().waitFor();
    assert.equal(new URL(page.url()).search, '?view=3days');
    assert.equal(await page.locator('#pick').inputValue(), day, 'A fresh launch restores the range and selects today');
    assert.deepEqual(navigations, [base + '/']);
    assert.equal(reads, 1);
    assert.equal(checks, 0);
    release();
    await page.waitForFunction(() => window.StellarSync.managed);
    await page.evaluate(() => window.StellarSync.check());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(reads, 1, 'A matching revision leaves the opening read in place');
    const unchanged = page.waitForResponse(response => new URL(response.url()).pathname === '/api/range' && response.status() === 304);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await unchanged;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(reads, 2);
    assert.equal(bodies, 1, 'Returning to an unchanged range transfers no task data');

    revision = 2;
    await page.clock.setFixedTime(new Date('2026-11-16T16:00:01Z'));
    const latest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/range');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await latest;
    assert.equal(await page.locator(row).first().textContent(), 'Morning run', 'Cached tasks stay up while the resumed read is blocked');
    assert.equal(bodies, 1);
    assert.deepEqual(navigations, [base + '/']);
    releaseResume();
    await page.getByRole('button', { name: 'Morning run, Nov 16, Done', exact: true }).waitFor({ timeout: 3000 });
    assert.equal(reads, 3, 'A changed revision loads the visible range exactly once');
    assert.equal(bodies, 2);

    const historicalWeek = '/?view=week&day=2026-11-08';
    await page.goto(base + historicalWeek);
    assert.equal(await page.locator('#pick').inputValue(), '2026-11-08', 'An explicit link keeps its historical date');
    const custom = '/?view=custom&start=2026-11-02&end=2026-11-06';
    await page.evaluate(path => localStorage.setItem('stellar:last-location', path), custom);
    await page.goto(base + '/', { referrer: 'http://example.test/' });
    assert.equal(new URL(page.url()).search, new URL(custom, base).search, 'Saved custom bounds survive a fresh launch');

    unauthorized = true;
    await page.route('**/login?next=*', route => route.fulfill({ body: '<form id="signin">Sign in</form>', contentType: 'text/html' }));
    await page.goto(base + '/space-shell' + new URL(url, base).search, { waitUntil: 'commit' });
    await page.locator('#signin').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('stellar:space-cache-ready')), null);
    assert.equal(await page.evaluate(() => localStorage.getItem('td:2026-11-16')), null);
    console.log(engine + ': one-document restore, immediate cached tasks, revision deduplication and signed-out cache clearing passed');
  } finally {
    await context.close();
    await new Promise(resolve => conditional.close(resolve));
  }
}

async function verifyOfflineShell(browser, engine) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-11-16T16:00:00Z'));
    await context.route('**/api/**', route => route.fulfill({
      json: payload(false), headers: { 'X-Stellar-Revisions': JSON.stringify(version(1)) },
    }));
    await page.goto(base + url);
    await page.locator(row).first().waitFor();
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    assert(await page.evaluate(async () => (await caches.match('/space-shell')).ok));
    await context.unrouteAll();
    if (engine === 'chromium') await context.setOffline(true);
    else await context.route('**/api/**', route => route.abort());
    const response = await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    assert(response.fromServiceWorker());
    await page.locator(row).first().waitFor();
    assert.equal(await page.locator(row).first().textContent(), 'Morning run');
    await page.evaluate(() => window.stellarClearTaskCache());
    await page.goto(base + url, { waitUntil: 'domcontentloaded' });
    await page.getByText(/Could not load/).waitFor();
    assert.equal(await page.locator(row).count(), 0);
    console.log(engine + ': installed shell and cached range opened without the records API');
  } finally { await context.close(); }
}

(async () => {
  for (const engine of ['chromium', 'webkit']) {
    const browser = await ({ chromium, webkit })[engine].launch(engine === 'chromium' && process.env.CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
    try {
      await verifyRestore(browser, engine);
      await verifyOfflineShell(browser, engine);
    } finally { await browser.close(); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
