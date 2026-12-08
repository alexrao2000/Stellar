/* Synthetic cross-tab notes, date spans, and chart interaction. */
const assert = require('node:assert/strict');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';

async function check(engine, mobile) {
  const options = engine === 'chromium' && process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {};
  const browser = await ({ chromium, webkit })[engine].launch(options);
  try {
    const context = await browser.newContext({ viewport: { width: mobile ? 320 : 1440, height: 870 }, serviceWorkers: 'block' });
    const dates = ['2026-11-16', '2026-11-21', '2026-11-24', '2026-11-28', '2026-12-07'];
    const modules = [
      { id: 'overview', label: 'Overview', kind: 'overview' },
      { id: 'weight', label: 'Weight', kind: 'weight' },
      { id: 'wake', label: 'Wake', kind: 'wake' },
      { id: 'task-24', label: 'Read', kind: 'task', titles: ['Read'] },
    ];
    const notes = new Map();
    const writes = [], errors = [];
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== base) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (url.pathname.startsWith('/api/metrics/annotations')) {
        if (request.method() === 'GET') {
          return route.fulfill({ json: { annotations: [...notes.values()].filter(row => row.metric === url.searchParams.get('metric')) } });
        }
        const body = request.postDataJSON(), id = url.pathname.split('/').at(-1);
        writes.push({ method: request.method(), body, id });
        if (request.method() === 'DELETE') {
          assert.equal(url.searchParams.get('version'), notes.get(id).version);
          notes.delete(id);
          return route.fulfill({ json: { deleted: id } });
        }
        const previous = notes.get(id);
        if (previous) assert.equal(body.version, previous.version);
        const row = { ...previous, ...body, version: 'fixture-version-' + writes.length };
        notes.set(row.id, row);
        return route.fulfill({ json: row });
      }
      const byPath = {
        '/api/metrics': { revision: '1', modules },
        '/api/weights': dates.map((d, index) => ({ d, w: 155 - index })),
        '/api/wake': dates.map((d, index) => ({ d, w: 420 + index * 9 })),
        '/api/consistency': dates.map((day, index) => ({ day, title: 'Read', list_title: 'Daily', is_completed: index !== 2 })),
        '/api/changes': { records: '1', definitions: '1', pool: '1' },
      };
      await route.fulfill({ json: byPath[url.pathname] || [] });
    });

    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(9000);
    await page.clock.setFixedTime(new Date('2026-12-07T20:00:00Z'));
    await page.goto(base + '/metrics?tab=weight');
    const frame = page.frameLocator('#metric-frame');
    const canvas = frame.locator('canvas');
    await frame.locator('body[data-metric-ready=true]').waitFor();

    const width = await canvas.evaluate(node => node.clientWidth);
    const markerX = 46 + 6 / 21 * (width - 60);
    const editor = page.getByRole('dialog', { name: 'Add note' });
    assert.equal(await frame.getByRole('button', { name: 'Add note' }).isVisible(), false);
    await canvas.press('ArrowLeft');
    await canvas.press('Enter');
    await frame.getByRole('button', { name: 'Add note' }).press('Enter');
    assert.equal(await editor.getByLabel('Date', { exact: true }).inputValue(), '2026-12-06');
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await canvas.click({ position: { x: markerX, y: 130 } });
    await frame.getByRole('button', { name: 'Add note' }).click();
    assert.equal(await editor.getByLabel('Date', { exact: true }).inputValue(), '2026-11-22');
    await editor.getByLabel('Through (optional)').fill('2026-11-24');
    await editor.getByRole('textbox', { name: 'Note', exact: true }).fill('Travel changed my routine.');
    assert(await editor.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
    }));
    await editor.getByRole('button', { name: 'Save note' }).click();
    await page.locator('#metric-note-count').click();
    await page.getByText('Travel changed my routine.', { exact: true }).waitFor();
    assert.equal(writes[0].body.metric, 'weight');

    await canvas.click({ position: { x: markerX, y: 8 } });
    const edit = page.getByRole('dialog', { name: 'Edit note' });
    assert.equal(await edit.getByRole('textbox', { name: 'Note', exact: true }).inputValue(), 'Travel changed my routine.');
    await edit.getByRole('textbox', { name: 'Note', exact: true }).fill('Travel and recovery.');
    await edit.getByRole('button', { name: 'Save note' }).click();
    await page.getByText('Travel and recovery.', { exact: true }).waitFor();

    await page.getByRole('tab', { name: 'Wake' }).click();
    assert.equal(await page.locator('#metric-notes').isVisible(), false);
    await page.getByRole('tab', { name: 'Weight' }).click();
    await page.locator('#metric-note-count').click();
    await page.getByText('Travel and recovery.', { exact: true }).waitFor();
    if (process.env.STELLAR_CHAT_SHOTS) {
      const shot = process.env.STELLAR_CHAT_SHOTS + '/metric-notes-' + engine + '.png';
      await page.screenshot({ path: shot, animations: 'disabled' });
    }

    await page.reload();
    await page.locator('#metric-note-count').click();
    await page.getByText('Travel and recovery.', { exact: true }).waitFor();
    await page.getByRole('button', { name: /Edit note for/ }).click();
    await edit.getByRole('button', { name: 'Delete note' }).click();
    await edit.getByRole('button', { name: 'Confirm deletion' }).click();
    await page.locator('#metric-notes').waitFor({ state: 'hidden' });
    assert.equal(notes.size, 0);
    assert.deepEqual(writes.map(write => write.method), ['POST', 'PUT', 'DELETE']);

    await page.getByRole('button', { name: 'Task metrics', exact: true }).click();
    await page.getByRole('button', { name: 'Read', exact: true }).click();
    await frame.locator('#heat [data-day="2026-11-24"]').waitFor();
    await frame.locator('#heat [data-day="2026-11-24"]').click();
    await frame.getByRole('button', { name: 'Add note' }).click();
    assert.equal(await editor.getByLabel('Date', { exact: true }).inputValue(), '2026-11-24');
    await editor.getByRole('textbox', { name: 'Note', exact: true }).fill('New reading schedule.');
    await editor.getByRole('button', { name: 'Save note' }).click();
    await frame.locator('#heat [data-day="2026-11-24"].has-note').click();
    await frame.getByRole('button', { name: 'Edit note' }).click();
    assert.equal(await edit.getByRole('textbox', { name: 'Note', exact: true }).inputValue(), 'New reading schedule.');
    assert.equal(writes.at(-1).body.metric, 'task-24');
    assert.deepEqual(errors, []);
    console.log(engine + ': span marker, editor, scoped notes, refresh and deletion passed');
  } finally { await browser.close(); }
}

(async () => {
  await check('chromium', false);
  await check('webkit', true);
})().catch(error => { console.error(error); process.exitCode = 1; });
