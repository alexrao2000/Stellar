/* Two browser profiles share fixture records, with no shared browser storage.
   Measure automatic delivery after a committed edit, without forcing a refresh. */
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';
const date = '2026-12-18';

(async () => {
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  try {
    const desktop = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 840 } });
    const phone = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true });
    let status = 'needsAction', revision = 1, committedAt = 0;
    const revisions = () => ({ records: String(revision), definitions: '1', pool: '1' });
    const row = day => ({
      id: day + ':task', day, title: 'Demo task', list_title: 'Daily', optional: false,
      is_completed: status === 'completed', status,
    });
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const requests = [];
    for (const context of [desktop, phone]) {
      await context.route('**/api/**', async route => {
        const req = route.request();
        const url = new URL(req.url());
        requests.push({ context, path: url.pathname });
        const headers = { 'X-Day-Complete': '1', 'X-Stellar-Revisions': JSON.stringify(revisions()) };
        if (url.pathname === '/api/changes') {
          await delay(75);
          const etag = '"' + revision + '"';
          if (req.headers()['if-none-match'] === etag) return route.fulfill({ status: 304, headers: { ETag: etag } });
          return route.fulfill({ json: revisions(), headers: { ETag: etag } });
        }
        if (url.pathname.endsWith('/report')) {
          const outcome = req.postDataJSON().state;
          status = outcome === 'done' ? 'completed' : outcome;
          revision++;
          committedAt = Date.now();
          return route.fulfill({ json: row(date) });
        }
        if (url.pathname.startsWith('/api/day/')) {
          const records = [row(url.pathname.split('/')[3])];
          await delay(100);
          return route.fulfill({ json: records, headers });
        }
        if (url.pathname === '/api/range') {
          const days = {};
          for (let cursor = new Date(url.searchParams.get('start') + 'T12:00:00Z');
            cursor <= new Date(url.searchParams.get('end') + 'T12:00:00Z'); cursor.setUTCDate(cursor.getUTCDate() + 1)) {
            const day = cursor.toISOString().slice(0, 10);
            days[day] = [row(day)];
          }
          await delay(100);
          return route.fulfill({ json: { days, order: ['Demo task'] }, headers });
        }
        if (url.pathname === '/api/pool') return route.fulfill({ json: { tasks: [], edges: [] } });
        return route.fulfill({ json: {} });
      });
    }
    const computer = await desktop.newPage(), mobile = await phone.newPage();
    await Promise.all([computer.goto(base + '/?day=' + date), mobile.goto(base + '/?day=' + date)]);
    const task = page => page.locator('#tasks .task').filter({ hasText: 'Demo task' });
    const ready = async page => {
      await task(page).waitFor();
      await page.waitForFunction(() => StellarSync.managed);
    };
    await Promise.all([ready(computer), ready(mobile)]);
    // Prime the receiver before committing to exercise the slowest normal
    // case: an edit lands just after that device has checked for changes.
    const measure = async (sender, receiver, expected) => {
      const checked = receiver.waitForResponse(response => new URL(response.url()).pathname === '/api/changes');
      await receiver.evaluate(() => StellarSync.check());
      await checked;
      await receiver.waitForTimeout(150);
      await task(sender).click();
      await receiver.waitForFunction(expected => [...document.querySelectorAll('#tasks .task')]
        .find(node => node.textContent.includes('Demo task'))?.classList.contains('done') === expected, expected);
      const lag = Date.now() - committedAt;
      console.log('Committed remote edit became visible after ' + lag + ' ms');
      assert(lag <= 4000, 'Visible task updates should arrive within four seconds');
      await sender.waitForFunction(() => !document.querySelector('#tasks .task[data-syncing]'));
    };
    await measure(mobile, computer, true);
    await measure(computer, mobile, false);
    assert(requests.some(request => request.path === '/api/changes'));
    console.log('Automatic phone/desktop updates passed in both directions.');

    // Hold one subscriber's refresh while another revision arrives. It
    // should consume the already-known revision as soon as its work settles.
    await computer.evaluate(() => {
      const seen = [];
      let release;
      const held = new Promise(resolve => { release = resolve; });
      const remove = StellarSync.subscribe(['records'], async versions => {
        seen.push(versions.records);
        if (seen.length === 1) await held;
        return true;
      });
      window.syncFixture = { seen, release, remove };
    });
    await computer.waitForFunction(() => window.syncFixture.seen.length === 1);
    await task(mobile).click();
    await mobile.waitForFunction(() => !document.querySelector('#tasks .task[data-syncing]'));
    await computer.waitForFunction(version => StellarSync.revisions.records === version, String(revision));
    const releasedAt = Date.now();
    await computer.evaluate(() => window.syncFixture.release());
    await computer.waitForFunction(() => window.syncFixture.seen.length === 2);
    assert(Date.now() - releasedAt < 1000, 'A newer known revision should not wait for another poll');
    await computer.evaluate(() => window.syncFixture.remove());
    console.log('A revision received during a refresh was applied immediately afterward.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
