/* Run against a local Stellar server with AUTH_ENABLED=false and VERCEL=1.
   Install playwright separately; PLAYWRIGHT_MODULE can select its module path.
   All API traffic is replaced with demo data. Delayed writes and stale reads
   exercise position persistence, including redraws while a star is held.
   Fast releases cover missing move samples and interrupted pointer capture. */
const assert = require('node:assert/strict');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';

async function check(engine) {
  const options = { headless: true };
  if (engine === 'chromium' && process.env.CHROMIUM_EXECUTABLE) options.executablePath = process.env.CHROMIUM_EXECUTABLE;
  const browser = await ({ chromium, webkit }[engine]).launch(options);
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
    const state = { tasks: [{ id: 1, title: 'Draft eBay listing', x: .3, y: .4,
      created_at: new Date(Date.now() - 135 * 86400000).toISOString(), resolved_at: null }], edges: [] };
    const original = JSON.stringify(state);
    let stale = false, hold = false, finish, writes = 0, fail = false;
    const renames = [];
    await context.addInitScript(() => {
      const interval = window.setInterval;
      window.setInterval = (fn, ms, ...args) => {
        if (ms === 15000) { window.refreshPool = fn; return 0; }
        return interval(fn, ms, ...args);
      };
    });
    await context.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.pathname === '/api/changes') return route.fulfill({ status: 503, body: '{}' });
      if (url.pathname === '/api/notifications/config') return route.fulfill({ json: { enabled: false } });
      assert(url.pathname.startsWith('/api/pool'));
      if (request.method() === 'GET') {
        return route.fulfill({ contentType: 'application/json', body: stale ? original : JSON.stringify(state) });
      }
      if (url.pathname === '/api/pool/task') {
        const task = { id: state.tasks.length + 1, title: url.searchParams.get('title'),
          x: Number(url.searchParams.get('x')), y: Number(url.searchParams.get('y')), resolved_at: null };
        if (task.id === 2) Object.assign(task, { x: .7, y: .7 });
        state.tasks.push(task);
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(task) });
      }
      if (url.pathname === '/api/pool/link') {
        state.edges.push({ before_id: Number(url.searchParams.get('before_id')), after_id: Number(url.searchParams.get('after_id')) });
        return route.fulfill({ json: { already: false } });
      }
      const task = state.tasks.find(item => item.id === Number(url.pathname.split('/').at(-2)));
      assert(task);
      if (url.pathname.endsWith('/rename')) {
        const { title } = request.postDataJSON();
        renames.push({ id: task.id, title });
        if (title === 'Try again later') return route.fulfill({ status: 503, json: { detail: 'Could not save the name.' } });
        task.title = title;
        return route.fulfill({ json: task });
      }
      assert(url.pathname.endsWith('/move'));
      writes++;
      if (hold) { hold = false; await new Promise(resolve => { finish = resolve; }); }
      if (fail) {
        fail = false;
        return route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"Temporary failure"}' });
      }
      task.x = Number(url.searchParams.get('x'));
      task.y = Number(url.searchParams.get('y'));
      return route.fulfill({ json: task });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/pool');
    await page.locator('.star[data-id="1"] .hit').waitFor();
    await page.waitForTimeout(300);
    const star = page.locator('.star[data-id="1"]');
    assert.equal(await star.locator('.name').innerText(), state.tasks[0].title);
    assert.equal(await star.locator('.name').evaluate(el => getComputedStyle(el).textTransform), 'none');
    const point = () => star.evaluate(el => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
    const near = async (expected, tolerance = .2) => {
      const actual = await point();
      assert(Math.abs(actual.x - expected.x) < tolerance && Math.abs(actual.y - expected.y) < tolerance, JSON.stringify({ actual, expected }));
    };
    const drag = async (dx, dy, release = true) => {
      const box = await star.locator('.hit').boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 8 });
      if (release) await page.mouse.up();
      await page.waitForTimeout(80);
    };
    const refresh = async () => {
      await page.evaluate(() => window.refreshPool());
      await page.waitForTimeout(100);
    };
    await page.evaluate(() => document.addEventListener('pointerdown', event => {
      window.testPointerId = event.pointerId;
    }, true));
    const hit = await star.locator('.hit').boundingBox();
    const center = { x: hit.x + hit.width / 2, y: hit.y + hit.height / 2 };
    await page.mouse.move(center.x, center.y);
    const ribbon = await star.locator('.accretion-flow').elementHandle();
    const phase = () => ribbon.evaluate(el => {
      const animation = el.getAnimations()[0];
      if (!el.isConnected || animation?.playState !== 'running') throw Error('The original vortex should keep rotating');
      return animation.currentTime;
    });
    const beforeDrag = await phase();
    await page.mouse.down();
    const redraws = await page.evaluate(async ({ x, y }) => {
      let redraws = 0;
      const observer = new MutationObserver(records => { redraws += records.length; });
      observer.observe(document.querySelector('#lines'), { childList: true });
      for (let i = 0; i < 20; i++) {
        document.dispatchEvent(new PointerEvent('pointermove', {
          pointerId: window.testPointerId, pointerType: 'mouse', clientX: x + 10 + i, clientY: y + i, buttons: 1,
        }));
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      observer.disconnect();
      return redraws;
    }, center);
    assert.equal(redraws, 1, 'A burst of pointer samples only draws the links once');
    await page.mouse.move(center.x + 33, center.y + 17);
    await page.waitForTimeout(90);
    const duringDrag = await phase();
    assert(duringDrag > beforeDrag + 40, 'Rotation advances while the black hole is held');
    await page.mouse.up();
    await refresh();
    assert((await phase()) > duringDrag, 'Dropping a black hole and confirming its position do not restart its rotation');

    const desktopInput = engine === 'chromium' ? await context.newCDPSession(page) : null;
    for (let i = 0; i < 12; i++) {
      const start = await point(), box = await star.locator('.hit').boundingBox();
      const x = box.x + box.width / 2 + 12, y = box.y + box.height / 2 - 8;
      const dx = i % 2 ? -95 : 95, dy = i % 2 ? -65 : 65;
      await page.mouse.move(x, y);
      await page.mouse.down();
      if (i % 3) await page.mouse.move(x + dx / 3, y + dy / 3);
      if (desktopInput) {
        await desktopInput.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: x + dx, y: y + dy,
          button: 'left', buttons: 0, clickCount: 1,
        });
      } else {
        await page.evaluate(({ x, y }) => document.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: window.testPointerId, pointerType: 'mouse',
          clientX: x, clientY: y, button: 0, buttons: 0,
        })), { x: x + dx, y: y + dy });
        await page.mouse.up();
      }
      await near({ x: start.x + dx, y: start.y + dy }, 1.25);
      assert.equal(await page.locator('#panel.open').count(), 0, 'Fast release must not become a click');
      assert.equal(await page.locator('.held').count(), 0);
    }
    await page.waitForTimeout(100);
    await refresh();
    for (const interruption of ['capture', 'blur', 'pointercancel']) {
      await drag(25, 20, false);
      const last = await point();
      await page.evaluate(interruption => {
        if (interruption === 'capture') document.querySelector('.held').releasePointerCapture(window.testPointerId);
        else if (interruption === 'blur') window.dispatchEvent(new Event('blur'));
        else document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.testPointerId }));
      }, interruption);
      await page.mouse.up();
      await page.waitForTimeout(100);
      await near(last);
      assert.equal(await page.locator('.held').count(), 0);
      await refresh();
      await near(last);
    }
    const beforeEscape = await point();
    await drag(-30, 20, false);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await near(beforeEscape);
    await drag(100, 70);
    const dropped = await point();
    stale = true;
    await refresh();
    await near(dropped);
    stale = false;
    await refresh();
    await page.reload();
    await star.locator('.hit').waitFor();
    await page.waitForTimeout(300);
    await near(dropped);

    hold = true; fail = true;
    await drag(40, 30);
    assert(finish, 'First write should be pending');
    const before = writes;
    await drag(50, -50);
    const latest = await point();
    assert.equal(writes, before, 'Second write must wait for the first');
    finish();
    await page.waitForTimeout(200);
    assert.equal(writes, before + 1);
    await near(latest);
    await refresh();
    await near(latest);

    await drag(20, 20, false);
    await page.setViewportSize({ width: 1380, height: 920 });
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.held').count(), 1, 'Resize must retain the held star');
    await page.mouse.up();
    await page.waitForTimeout(100);
    await refresh();

    hold = true; fail = true;
    await drag(-30, 20);
    const unsaved = await point();
    finish();
    await page.waitForTimeout(100);
    await near(unsaved);
    assert.equal(await page.locator('#note').textContent(), 'Position not saved. Retrying…');
    await refresh();
    await refresh();
    await near(unsaved);
    assert.equal(await page.locator('#note').textContent(), '');

    await drag(30, -20, false);
    await page.evaluate(async () => {
      const input = document.querySelector('#add');
      input.value = 'Added during drag';
      document.querySelector('#pool-add').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 80));
    });
    assert.equal(await page.locator('.held').count(), 1, 'A completed add must not cancel a held star');
    await page.mouse.up();
    await page.locator('.star[data-id="2"] .hit').waitFor();
    assert.equal(await page.locator('.held').count(), 0);

    const secondStar = page.locator('.star[data-id="2"] .hit');
    const linking = page.locator('#pool-map[data-linking]');
    const guide = page.locator('#pool-link-guide');
    const pointsTowardDependent = path => path.evaluate(line => {
      const [source, target] = ['1', '2'].map(id => document.querySelector(`.star[data-id="${id}"]`).style);
      const distance = (point, center) => Math.hypot(point.x - parseFloat(center.left), point.y - parseFloat(center.top));
      const start = line.getPointAtLength(0), end = line.getPointAtLength(line.getTotalLength());
      return distance(start, source) < distance(start, target) && distance(end, target) < distance(end, source);
    });
    await star.locator('.hit').click({ button: 'right' });
    await linking.waitFor();
    await secondStar.hover();
    assert(await pointsTowardDependent(guide), 'The preview arrow points from the right-clicked star to the hovered star');
    assert.deepEqual(state.edges, [], 'Only selecting a dependent saves the link');
    await page.keyboard.press('Escape');
    assert.equal(await linking.count(), 0, 'Escape cancels linking');
    assert.equal(await guide.getAttribute('d'), null);
    assert.deepEqual(state.edges, []);

    await star.locator('.hit').click({ button: 'right' });
    await linking.waitFor();
    const blank = { x: 550, y: 640 };
    await page.mouse.click(blank.x, blank.y);
    assert.equal(await linking.count(), 0, 'Left-clicking empty sky cancels linking');
    assert.equal(await page.locator('.star.ghost').count(), 0);

    const positionWrites = writes;
    await star.locator('.hit').click({ button: 'right' });
    await star.locator('.hit').click();
    assert.match(await page.locator('#pool-link-hint').textContent(), /different open star/);
    await secondStar.click();
    await page.locator('.star[data-id="2"] .waiting').waitFor();
    assert.deepEqual(state.edges, [{ before_id: 1, after_id: 2 }]);
    assert.equal(await linking.count(), 0);
    assert.equal(writes, positionWrites, 'Selecting a dependent does not move either star');
    const edge = page.locator('#lines > path');
    assert.equal(await edge.getAttribute('marker-end'), 'url(#pool-edge-arrow)');
    assert(await pointsTowardDependent(edge), 'The saved arrow matches the preview');
    await page.mouse.click(blank.x, blank.y);
    assert.equal(await page.locator('.star.ghost').count(), 0, 'A left click on idle sky does not start a draft');
    await page.mouse.click(blank.x, blank.y, { button: 'right' });
    const draft = page.getByRole('textbox', { name: 'Name this star' });
    await draft.fill('Discard this draft');
    await page.mouse.click(blank.x + 200, blank.y);
    assert.equal(await draft.count(), 0, 'Left-clicking sky dismisses the draft');
    assert.equal(state.tasks.length, 2, 'Dismissing a named draft does not save it');
    const map = await page.locator('#pool-map').boundingBox();
    await page.mouse.click(blank.x, blank.y, { button: 'right' });
    await draft.fill('Placed in the sky');
    await draft.press('Enter');
    await page.locator('.star[data-id="3"] .hit').waitFor();
    assert.equal(state.tasks[2].title, 'Placed in the sky');
    assert(Math.abs(state.tasks[2].x - (blank.x - map.x) / map.width) < .0001);
    assert(Math.abs(state.tasks[2].y - (blank.y - map.y) / map.height) < .0001);
    const labelled = { id: 5, title: 'Review the eBay listing', x: .39, y: .62 };
    state.tasks.push(labelled);
    await refresh();
    const mapLabel = page.locator('.star[data-id="5"] .name-text');
    const labelBox = await mapLabel.boundingBox();
    const overlap = { x: labelBox.x + labelBox.width / 2, y: labelBox.y + labelBox.height / 2 };
    const underlying = { id: 4, title: 'Move this star', x: (overlap.x - map.x) / map.width, y: (overlap.y - map.y) / map.height };
    state.tasks.splice(state.tasks.length - 1, 0, underlying);
    await refresh();
    const hitOrder = await page.evaluate(({ x, y }) => document.elementsFromPoint(x, y).slice(0, 8).map(node =>
      [node.className, node.closest('.star')?.dataset.id]), overlap);
    assert.deepEqual(hitOrder[0], ['name-text', '5'], 'The visible title sits over a different star');
    assert(hitOrder.some(([className, id]) => className === 'hit' && id === '4'));
    await page.mouse.click(overlap.x, overlap.y);
    const rename = page.getByRole('textbox', { name: 'Star name' });
    assert.equal(await rename.inputValue(), labelled.title);
    await rename.fill('Discard this title');
    await page.keyboard.press('Escape');
    await rename.waitFor({ state: 'hidden' });
    assert.equal(renames.length, 0);
    await page.locator('#pclose').click();

    const beforeMove = underlying.x;
    const moveSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/pool/task/4/move');
    await page.mouse.move(overlap.x, overlap.y);
    await page.mouse.down();
    await page.mouse.move(overlap.x + 72, overlap.y + 44, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => !document.querySelector('.held'));
    await moveSaved;
    assert(underlying.x > beforeMove, 'A drag through the overlap moves the underlying star');
    assert.equal(labelled.x, .39, 'Dragging leaves the title’s own star in place');
    assert.equal(await rename.isVisible(), false);
    await mapLabel.click();
    await rename.fill('Try again later');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Could not save the name.', { exact: true }).waitFor();
    assert.equal(await rename.inputValue(), 'Try again later');
    await rename.fill('Review my eBay Listing');
    await rename.press('Enter');
    await page.locator('#panel').getByRole('button', { name: 'Review my eBay Listing', exact: true }).waitFor();
    assert.equal(await mapLabel.textContent(), 'Review my eBay Listing');
    assert.deepEqual(renames.at(-1), { id: 5, title: 'Review my eBay Listing' });
    await page.locator('#pclose').click();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'List', exact: true }).click();
    await page.locator('[data-open-task="2"]').click({ button: 'right' });
    await page.getByLabel('Task that must finish first').waitFor();
    assert.equal(await page.locator('#pool-title').textContent(), 'Added during drag');
    const titleBounds = await page.locator('#pool-title span').boundingBox();
    const iconBounds = await page.locator('#pool-title svg').boundingBox();
    assert(iconBounds.x >= titleBounds.x + titleBounds.width);
    await page.locator('#pool-title').click();
    assert.equal(await rename.inputValue(), 'Added during drag');
    await page.screenshot({ path: `/private/tmp/stellar-star-rename-${engine}.png` });
    await rename.fill('Renamed on my phone');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Renamed on my phone', exact: true }).waitFor();
    await page.getByRole('button', { name: /Renamed on my phone.*Waiting on 1 task/ }).waitFor();
    assert.deepEqual(errors, []);
    console.log(engine + ': continuous vortex rotation, drag persistence, map linking, star creation and cancellation passed');
  } finally { await browser.close(); }
}
(async () => { for (const engine of ['chromium', 'webkit']) await check(engine); })().catch(error => { console.error(error); process.exitCode = 1; });
