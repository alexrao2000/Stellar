/* Synthetic replies exercise the compact landing and populated chat on desktop and phone. */
const assert = require('node:assert/strict');
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { forecast, hour } = require('../weather_fixture.cjs');
const base = process.env.STELLAR_TEST_URL || 'http://127.0.0.1:8000';
const headline = 'Help me plan time to read and take a walk this afternoon before I meet my friend at the library.';
const shortTitle = 'Walk and Reading Plan';
const reply = 'There’s room for a walk at 3 PM. I’d leave the time after it open for reading.';
const formattedReply = `${reply}\n\n## Plan\n\n- **Walk first**\n- Read on the way\n\n[Library](/calendar)\n\n<em>example tag</em>\n\n![A photo](https://invalid.test/pixel)`;
const planPrompt = 'When can I do my ten-minute run each day after 8:30 AM? Leave a five-minute buffer.';
const rainPrompt = 'Can I still run if it rains all day Friday?';
const iso = value => new Date(value * 1000).toISOString();

async function check(engine, mobile) {
  const browser = await ({ chromium, webkit })[engine].launch(engine === 'chromium' && process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  try {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 },
      serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    await page.clock.setFixedTime(new Date(hour(12) * 1000));
    const errors = [];
    const sends = [];
    const chatScripts = [];
    context.on('request', request => {
      if (new URL(request.url()).pathname === '/app-assets/chat.js') chatScripts.push(request.url());
    });
    const speech = [];
    const titles = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.addInitScript(({ data, at }) => {
      localStorage.setItem('stellar:weather:theme', 'true');
      localStorage.setItem('stellar:weather:place', JSON.stringify({ name: 'Demo City', latitude: 10, longitude: 20 }));
      localStorage.setItem('stellar:weather:forecast', JSON.stringify({ key: '10,20', at, data }));
      window.messageActions = { copied: '', plays: 0, stops: 0 };
      const fetch = window.fetch;
      window.fetch = async (...args) => {
        const response = await fetch(...args);
        if (!response.headers.has('x-fixture-stream')) return response;
        const payload = await response.text();
        const [partial, done] = payload.split('\n#fixture-break\n');
        const bytes = new TextEncoder().encode(partial);
        const body = new ReadableStream({
          async start(controller) {
            const split = bytes.indexOf(0xe2) + 1;
            controller.enqueue(bytes.slice(0, split));
            controller.enqueue(bytes.slice(split));
            await new Promise(resolve => { window.finishFixtureReply = resolve; });
            controller.enqueue(new TextEncoder().encode(done));
            controller.close();
          },
        });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
      };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { messageActions.copied = value; } } });
      window.AudioContext = class {
        async resume() {}
        async decodeAudioData(bytes) { return bytes; }
        createBufferSource() { return {
          connect() {}, disconnect() {}, start() { messageActions.plays++; }, stop() { messageActions.stops++; },
        }; }
      };
    }, { data: forecast(0), at: hour(12) * 1000 });
    let release, releaseTitle, releaseMini, failNext = false, nextDayBusy = false;
    const miniPrompt = 'Keep this reply running when I return to Chat.';
    const miniReply = 'This reply was sent from mini chat.';
    const miniResponse = new Promise(resolve => { releaseMini = resolve; });
    const bookings = [], ruleWrites = [], managementWrites = [];
    const managementPrompt = 'Create Collect Parcel and Return Parcel, link them, then rename Read to Read Books.';
    const managementActions = [
      { id: 'star-fixture', kind: 'star_create', title: 'Collect Parcel', notes: 'Bring ID', remind_at: null, reference: 'collect' },
      { id: 'star-return', kind: 'star_create', title: 'Return Parcel', reference: 'return' },
      { id: 'star-link', kind: 'star_link', before_ref: 'collect', before_title: 'Collect Parcel', after_ref: 'return', after_title: 'Return Parcel', linked: true },
      { id: 'task-fixture', kind: 'task_edit', series_id: 42, title: 'Read', changes: { title: 'Read Books' }, from_day: '2026-11-16' },
    ];
    let ruleVersion = '2026-11-15T12:00:00Z';
    let rule = { enabled: false, duration_minutes: 15, earliest: 480, latest: 780, weather: 'any', daylight_only: false,
      buffer_minutes: 0, max_rain_percent: 30, max_wind_kph: 40, min_temperature_c: 2.2222222222222223, max_temperature_c: 30 };
    const firstReply = new Promise(resolve => { release = resolve; });
    const firstTitle = new Promise(resolve => { releaseTitle = resolve; });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      if (url.pathname === '/api/chat/speech') {
        speech.push(route.request().postDataJSON().text);
        return route.fulfill({ contentType: 'audio/wav', body: 'fixture-audio' });
      }
      if (url.pathname === '/api/chat/title') {
        titles.push(route.request().postDataJSON());
        await firstTitle;
        return route.fulfill({ json: { title: shortTitle } });
      }
      if (url.pathname === '/api/chat/message') {
        sends.push(route.request().postDataJSON());
        if (sends.length === 1) {
          assert.equal(route.request().headers().accept, 'text/event-stream');
          await firstReply;
          const encode = events => events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
          const partial = encode([
            { type: 'summary', id: 's1', delta: 'I’m checking the afternoon.' },
            { type: 'tool', id: 't1', label: 'Check calendar availability', status: 'running' },
            { type: 'text', delta: 'There’s room for a walk' },
          ]);
          const done = encode([
            { type: 'tool', id: 't1', label: 'Check calendar availability', status: 'done' },
            { type: 'text', delta: formattedReply.slice('There’s room for a walk'.length) },
            { type: 'done', reply: { text: formattedReply, actions: [], calendar_changed: true, route: { model: 'gpt-6-luna', effort: 'low' } } },
          ]);
          return route.fulfill({ headers: { 'x-fixture-stream': '1' }, body: partial + '\n#fixture-break\n' + done });
        }
        if (sends.at(-1).messages.at(-1).content === miniPrompt) {
          await miniResponse;
          return route.fulfill({ json: { text: miniReply, actions: [] } });
        }
        if (failNext) {
          failNext = false;
          return route.fulfill({ status: 503, json: { detail: 'Try again in a moment.' } });
        }
        if (sends.at(-1).messages.at(-1).content === managementPrompt)
          return route.fulfill({ json: { text: 'Review these changes.', actions: managementActions } });
        if (sends.at(-1).messages.at(-1).content === rainPrompt) return route.fulfill({ json: {
          text: '', actions: [], plan: { task: 'Run', duration_seconds: 600, start: '2026-11-20', days: 1, outdoor: true },
        } });
        if (sends.at(-1).messages.at(-1).content === planPrompt) return route.fulfill({ json: {
          text: '', actions: [], plan: { task: 'Run', duration_seconds: 600, start: null, days: 7, outdoor: true,
            constraints: { earliest: 510, buffer_minutes: 5 } },
        } });
        const chosen = sends.at(-1).model;
        return route.fulfill({ json: { text: formattedReply, actions: [],
          ...(chosen === 'auto' ? { route: { model: 'gpt-6-luna', effort: 'low' } } : {}),
        } });
      }
      if (url.pathname === '/api/chat/manage') {
        const action = route.request().postDataJSON(); managementWrites.push(action);
        return route.fulfill({ json: action.kind === 'star_create' ? { id: action.reference === 'collect' ? 101 : 102 } : { ok: true } });
      }
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/pool') return route.fulfill({ json: { tasks: [], edges: [] } });
        if (url.pathname === '/api/changes') return route.fulfill({ json: { records: '1', definitions: '1', pool: '1' } });
        if (url.pathname === '/api/calendar/events') {
          if (route.request().method() === 'POST') {
            const event = route.request().postDataJSON(); bookings.push(event);
            return route.fulfill({ json: event });
          }
          return route.fulfill({ json: { events: bookings } });
        }
        if (url.pathname === '/api/range') return route.fulfill({ json: { days: {
          '2026-11-16': [{ title: 'Run', is_completed: true }],
          '2026-11-17': [{ title: 'Run', is_completed: false }],
          '2026-11-18': [{ title: 'Run', is_completed: false }],
          '2026-11-19': [{ title: 'Run', is_completed: false }],
          '2026-11-20': bookings.length >= 3 ? [{ title: 'Run', is_completed: false }] : [],
        } } });
        if (url.pathname === '/api/calendar/task-planning') return route.fulfill({ json: { tasks: [{ title: 'Run', titles: ['Run'],
          series_id: 42, starts_on: '2026-11-01', rule, updated_at: ruleVersion,
        }] } });
        if (url.pathname === '/api/calendar/task-planning/42' && route.request().method() === 'PUT') {
          assert.equal(url.searchParams.get('expected_version'), ruleVersion);
          rule = route.request().postDataJSON();
          ruleWrites.push(rule);
          ruleVersion = '2026-11-16T20:00:00Z';
          return route.fulfill({ json: { series_id: 42, rule, updated_at: ruleVersion } });
        }
        if (url.pathname === '/api/calendar/external-events') return route.fulfill({ json: {
          events: [{ id: 'busy', starts_at: iso(hour(8, 1)), ends_at: iso(hour(11, 1)), title: 'Busy' },
            ...(nextDayBusy ? [{ id: 'new-conflict', title: 'Busy', starts_at: iso(hour(8, 2)), ends_at: iso(hour(13, 2)) }] : [])],
          complete: true, connections: [],
        } });
        return route.fulfill({ json: [] });
      }
      return route.continue();
    });

    await page.goto(base + '/?view=day&day=2026-11-16');
    await page.getByRole('heading', { name: 'Space', exact: true }).waitFor();
    assert.deepEqual(chatScripts, [], 'Space does not load the React Chat bundle');
    await page.goto(base + '/calendar');
    await page.getByRole('heading', { name: 'Calendar', exact: true }).waitFor();
    assert.deepEqual(chatScripts, [], 'Calendar does not load the React Chat bundle');
    await page.goto(base + '/chat');
    const composer = page.getByRole('textbox', { name: 'Message' });
    const send = page.getByRole('button', { name: 'Send', exact: true });
    const modelMenu = page.locator('#chat-model-menu');
    const modelLabel = modelMenu.locator(':scope > summary');
    const greeting = page.locator('#chat-greeting');
    const state = value => page.locator('.stellar-chat[data-chat-view=' + value + ']').waitFor();
    const snap = async state => {
      if (process.env.STELLAR_CHAT_SHOTS) await page.screenshot({ path: process.env.STELLAR_CHAT_SHOTS + '/' + state + '-' + engine + '.png' });
    };
    await state('landing');
    assert.equal(chatScripts.length, 1, 'Opening Chat loads the React bundle');
    await page.locator('.stellar-weather-backdrop .is-current').waitFor();
    await greeting.waitFor();
    assert.match(await modelLabel.getAttribute('aria-label'), /Auto, Adaptive effort/);
    await modelLabel.click();
    assert.equal(await modelMenu.getByRole('slider', { name: 'Reasoning effort' }).isVisible(), false);
    await snap('auto-picker');
    await modelLabel.click();
    assert(await send.isDisabled(), 'Empty chat cannot be sent');
    assert.equal(await page.locator('.chat-history:visible, .chat-history-menu:visible, [role=log]:visible').count(), 0);
    const emptyHeight = (await composer.boundingBox()).height;
    await composer.fill(headline);
    await composer.press('Shift+Enter');
    await composer.press('Shift+Enter');
    await composer.press('Shift+Enter');
    assert.equal(sends.length, 0);
    assert((await composer.boundingBox()).height > emptyHeight, 'Composer grows with multiline drafts');
    await composer.fill('');
    await composer.blur();
    await snap('landing');

    const firstSend = page.waitForRequest('**/api/chat/message');
    await composer.fill(headline);
    if (mobile) await send.click(); else await composer.press('Enter');
    await firstSend;
    assert.equal(sends[0].model, 'auto');
    assert.equal(sends[0].effort, 'low');
    await state('conversation');
    assert.equal(await greeting.isVisible(), false);
    await page.locator('.chat-user').getByText(headline, { exact: true }).waitFor();
    await page.getByText('Stellar is thinking…', { exact: true }).waitFor();
    if (!mobile) await page.emulateMedia({ reducedMotion: 'no-preference' });
    release();
    const live = page.locator('.chat-live-reply');
    await live.getByText('There’s room for a walk', { exact: true }).waitFor();
    await live.getByText('I’m checking the afternoon.', { exact: true }).waitFor();
    await live.getByText('Running', { exact: true }).waitFor();
    assert.equal(await live.locator('details').getAttribute('open'), '');
    assert.equal(await page.getByText(reply, { exact: true }).count(), 0);
    await snap('streaming');
    // Finishing keeps the streamed node and the earlier messages in place rather than rebuilding the log.
    await page.evaluate(() => {
      window.liveReplyNode = document.querySelector('.chat-live-reply');
      window.liveHeaderHeight = window.liveReplyNode.querySelector('.chat-message-header').getBoundingClientRect().height;
      window.userMessageNode = document.querySelector('.chat-user');
      window.finishFixtureReply();
    });
    await page.getByText(reply).waitFor();
    const assistant = page.locator('.chat-assistant:not(.chat-live-reply)').first();
    await assistant.waitFor();
    assert.match(await page.evaluate(() => localStorage.getItem('stellar:calendar:changed') || ''), /:chat$/);
    assert.deepEqual(await page.evaluate(() => [window.liveReplyNode.isConnected,
      window.liveReplyNode === document.querySelector('.chat-assistant'),
      window.userMessageNode === document.querySelector('.chat-user')]), [true, true, true]);
    assert.equal(await page.evaluate(() => window.liveReplyNode.querySelector('.chat-message-header').getBoundingClientRect().height),
      await page.evaluate(() => window.liveHeaderHeight));
    assert.equal(await assistant.locator('details').getAttribute('open'), null);
    await assistant.getByText('Activity', { exact: true }).click();
    await assistant.getByText('Done', { exact: true }).waitFor();
    await assistant.getByText('I’m checking the afternoon.', { exact: true }).waitFor();
    await assistant.getByText('Activity', { exact: true }).click();
    if (!mobile) await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.match(await assistant.locator('.chat-speaker').textContent(), /GPT-6 Luna · Low/);
    await assistant.getByRole('heading', { name: 'Plan' }).waitFor();
    assert.equal(await assistant.locator('.chat-bubble > .chat-message-text li strong').textContent(), 'Walk first');
    assert.equal(await assistant.getByRole('link', { name: 'Library' }).getAttribute('href'), '/calendar');
    assert.equal(await assistant.locator('em, img').count(), 0);
    assert.match(await assistant.locator('.chat-bubble > .chat-message-text').textContent(), /<em>example tag<\/em>/);
    const selectability = node => getComputedStyle(node).userSelect || getComputedStyle(node).webkitUserSelect;
    assert.equal(await assistant.locator('.chat-bubble > .chat-message-text strong').evaluate(selectability), 'text');
    assert.equal(await assistant.getByRole('heading', { name: 'Plan' }).evaluate(selectability), 'text');
    assert.equal(await assistant.locator('.chat-speaker').evaluate(selectability), 'none');
    await assistant.getByRole('button', { name: 'Copy message' }).click();
    await assistant.getByRole('button', { name: 'Copied', exact: true }).waitFor();
    assert.equal(await page.locator('#chat-status').textContent(), '');
    assert.equal(await page.evaluate(() => messageActions.copied), formattedReply);
    await assistant.getByRole('button', { name: 'Read aloud' }).click();
    await assistant.getByText('AI voice', { exact: true }).waitFor();
    const spoken = speech.at(-1);
    assert.match(spoken, /Walk first/);
    assert.doesNotMatch(spoken, /\*\*|##/);
    await assistant.getByRole('button', { name: 'Stop reading' }).click();
    assert.equal(await page.evaluate(() => messageActions.stops), 1);
    await assistant.getByRole('button', { name: 'Read aloud' }).click();
    await assistant.getByText('AI voice', { exact: true }).waitFor();
    assert.equal(speech.length, 1, 'Replay reuses the most recently generated audio');
    await assistant.getByRole('button', { name: 'Stop reading' }).click();
    const surfaces = await page.evaluate(() => Object.fromEntries(
      ['.stellar-chat', '.chat-conversation', '.chat-messages'].map(selector => {
        const style = getComputedStyle(document.querySelector(selector));
        return [selector, [style.backgroundColor, style.borderTopWidth]];
      })
    ));
    for (const [selector, value] of Object.entries(surfaces)) assert.deepEqual(value, ['rgba(0, 0, 0, 0)', '0px'], selector);

    if (!mobile) {
      const columnsTouch = async () => {
        const rail = await page.locator('.sidenav').boundingBox();
        const history = await page.locator('.chat-history').boundingBox();
        assert(Math.abs(history.x - rail.x - rail.width) <= 1, 'Conversation sidebar touches the tab rail');
        assert.equal(history.y, rail.y);
        assert.equal(history.height, rail.height);
      };
      await columnsTouch();
      await page.locator('.sidebar-collapse').click();
      await page.waitForFunction(() => document.documentElement.classList.contains('sidebar-collapsed'));
      await columnsTouch();
    } else {
      await page.setViewportSize({ width: 320, height: 720 });
      assert.equal(await page.locator('.chat-history').isVisible(), false);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const box = await composer.boundingBox();
      assert(box.x >= 0 && box.x + box.width < 320 && box.y + box.height <= 720, JSON.stringify(box));
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await composer.blur();
    await snap('conversation');

    if (mobile) await page.locator('.chat-history-menu summary').click();
    const history = page.locator(mobile ? '.chat-history-panel' : '.chat-history');
    const fill = node => getComputedStyle(node).backgroundColor;
    assert.equal(await history.evaluate(fill), 'rgba(0, 0, 0, 0)');
    assert.equal(await history.locator('.chat-threads').evaluate(fill), 'rgba(0, 0, 0, 0)');
    assert.equal(await history.locator('h2').evaluate(fill), 'rgba(0, 0, 0, 0)');
    for (const selector of ['header button', '.chat-thread[aria-current]']) {
      assert.notEqual(await history.locator(selector).evaluate(fill), 'rgba(0, 0, 0, 0)', selector);
    }
    const newChat = history.getByRole('button', { name: 'New chat' });
    assert.equal((await newChat.boundingBox()).width, mobile ? 44 : 32);
    const title = history.getByRole('button', { name: headline, exact: true });
    const viewport = title.locator('.chat-thread-viewport[data-overflow]');
    await viewport.waitFor();
    assert.equal(await title.getAttribute('title'), headline);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const edge = await viewport.elementHandle();
    const sample = node => {
      const label = node.firstElementChild, transform = getComputedStyle(label).transform;
      return { x: transform === 'none' ? 0 : new DOMMatrix(transform).m41,
        fade: parseFloat(getComputedStyle(node).getPropertyValue('--chat-thread-fade')) };
    };
    const distance = await edge.evaluate(node => {
      node.dataset.panTime = 650;
      node.style.setProperty('--chat-thread-pan-time', '650ms');
      return node.firstElementChild.offsetWidth - node.clientWidth;
    });
    assert.equal(await edge.getAttribute('data-panning'), null, 'The selected title is stationary until engaged');
    assert.deepEqual(await edge.evaluate(sample), { x: 0, fade: 16 });
    if (!mobile) {
      await title.hover();
      const waitFor = async condition => {
        for (let i = 0; i < 90; i++) {
          const state = await edge.evaluate(sample);
          if (condition(state)) return;
          await page.waitForTimeout(25);
        }
        throw new Error('Conversation title did not reach the expected position.');
      };
      await waitFor(({ x, fade }) => Math.abs(x + distance) < .5 && fade < .5);
      await waitFor(({ x, fade }) => x > -distance + 8 && x < -8 && fade > 8);
      await page.mouse.move(1, 1);
      await waitFor(({ x, fade }) => Math.abs(x) < .5 && fade > 15);
      assert.equal(await edge.getAttribute('data-panning'), null, 'Leaving the title stops the cycle');
      await history.getByRole('button', { name: 'New chat' }).focus();
      await page.keyboard.press('Tab');
      assert.equal(await edge.getAttribute('data-panning'), '', 'Keyboard focus can also start the pan');
      await title.blur();
    } else {
      await page.waitForTimeout(400);
      assert.deepEqual(await edge.evaluate(sample), { x: 0, fade: 16 }, 'Touch-only history stays still');
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    releaseTitle();
    await history.getByRole('button', { name: shortTitle, exact: true }).waitFor();
    assert.deepEqual(titles, [{ opening: headline }]);
    if (mobile) {
      await snap('history');
      await page.locator('.chat-history-menu summary').click();
    }

    await modelLabel.click();
    await snap('model-picker');
    await modelMenu.locator('#chat-choose-model summary').click();
    const stronger = modelMenu.getByRole('radio', { name: 'GPT-5.4', exact: true });
    const slider = modelMenu.getByRole('slider', { name: 'Reasoning effort' });
    await stronger.check();
    await slider.press('End');
    await slider.press('ArrowLeft');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
    await slider.press('Escape');
    assert.equal(await slider.isVisible(), false);
    assert.match(await modelLabel.getAttribute('aria-label'), /GPT-5\.4, High/);

    failNext = true;
    await composer.fill('What time should I start?');
    await send.click();
    await page.getByText('Try again in a moment.').waitFor();
    await send.click();
    await page.waitForFunction(() => document.querySelectorAll('.chat-assistant').length === 2);
    assert.equal(sends.at(-1).messages.filter(message => message.content === 'What time should I start?').length, 1);
    assert.equal(sends.at(-1).model, 'gpt-5.4');
    assert.equal(sends.at(-1).effort, 'high');

    if (mobile) await page.locator('.chat-history-menu summary').click();
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await state('landing');
    assert.equal(await composer.inputValue(), '');
    await page.evaluate(({ opening, shortTitle }) => {
      const { scope } = JSON.parse(document.getElementById('chat-boot').textContent);
      const prefix = 'stellar:chat:' + scope + ':';
      const key = Object.keys(localStorage).find(key => key.startsWith(prefix) && JSON.parse(localStorage.getItem(key) || 'null')?.title === shortTitle);
      const row = JSON.parse(localStorage.getItem(key));
      row.title = opening.slice(0, 70);
      delete row.titleGenerated;
      localStorage.setItem(key, JSON.stringify(row));
    }, { opening: headline, shortTitle });
    await page.reload();
    await state('landing');
    assert.equal(await greeting.isVisible(), true);
    assert.match(await modelLabel.getAttribute('aria-label'), /GPT-5\.4, High/);

    if (mobile) await page.locator('.chat-history-menu summary').click();
    await page.getByRole('button', { name: headline, exact: true }).click();
    await state('conversation');
    await page.getByText(reply).first().waitFor();
    await composer.fill(planPrompt);
    await send.click();
    await page.getByText(/Run is already recorded today/).waitFor();
    const slots = page.locator('.chat-plan-slot');
    assert.equal(await slots.count(), 3);
    assert.match(await slots.first().textContent(), /Nov 17/);
    assert.match(await slots.last().textContent(), /Nov 19/);
    const suggestions = page.locator('.chat-plan-suggestions');
    const rules = page.locator('.chat-plan-rules');
    const preview = rules.locator('summary');
    assert.equal(await preview.textContent(), 'Proposed planning rules');
    assert.equal(await page.getByText('Daylight only', { exact: true }).isVisible(), false);
    if (mobile) await page.setViewportSize({ width: 320, height: 844 });
    await slots.last().scrollIntoViewIfNeeded();
    const bounds = await suggestions.evaluate(panel => {
      const rows = Array.from(panel.querySelectorAll('li'), row => {
        const details = row.querySelector('.chat-plan-details').getBoundingClientRect();
        const add = row.querySelector('button').getBoundingClientRect();
        return { detailsRight: details.right, addLeft: add.left, addRight: add.right };
      });
      return { rows, right: panel.getBoundingClientRect().right, viewport: document.documentElement.clientWidth };
    });
    assert(bounds.right <= bounds.viewport, 'The suggestions panel fits the transcript width');
    for (const row of bounds.rows) assert(row.detailsRight < row.addLeft && row.addRight < bounds.right,
      'Dates, times, and booking controls occupy separate space');
    await snap('recommendation');
    await preview.press('Enter');
    await page.getByText('Daylight only', { exact: true }).waitFor();
    await page.getByText('Feels like 2.2–30 °C', { exact: true }).waitFor();
    assert.equal(ruleWrites.length, 0);
    assert.equal(bookings.length, 0);
    await page.getByRole('button', { name: 'Enable planning and save rules' }).click();
    await rules.getByText('Planning rules saved', { exact: true }).waitFor();
    assert.equal(await rules.evaluate(details => details.open), true);
    assert.equal(ruleWrites.length, 1);
    assert.deepEqual(rule, { enabled: true, duration_minutes: 10, duration_seconds: 600, earliest: 510,
      latest: 780, weather: 'dry', daylight_only: true, buffer_minutes: 5, max_rain_percent: 30,
      max_wind_kph: 40, min_temperature_c: 2.2222222222222223, max_temperature_c: 30 });
    assert.equal(bookings.length, 0);
    nextDayBusy = true;
    await page.getByRole('button', { name: 'Add 3 times to Calendar' }).click();
    await page.getByText(/Added 2 of 3 times.*no longer recommended/).waitFor();
    await slots.first().getByText('Added', { exact: true }).waitFor();
    await slots.last().getByText('Added', { exact: true }).waitFor();
    assert.equal(bookings.length, 2);
    assert.equal(bookings[0].task_series_id, 42);
    assert(Date.parse(bookings[0].starts_at) >= (hour(11, 1) + 300) * 1000);
    assert.equal(Date.parse(bookings[0].ends_at) - Date.parse(bookings[0].starts_at), 600000);
    nextDayBusy = false;
    await slots.nth(1).getByRole('button', { name: /Add Run to Calendar/ }).click();
    await slots.nth(1).getByText('Added', { exact: true }).waitFor();
    assert.equal(bookings.length, 3);
    await composer.fill('Keep this draft across Chat views');
    if (mobile) await page.locator('.nav-toggle').click();
    await page.locator('.sidenav a[href^="/calendar"]').click();
    await page.waitForURL(url => url.pathname === '/calendar');
    await page.getByRole('button', { name: 'Open mini chat' }).click();
    const mini = page.frameLocator('iframe[title="Mini chat"]');
    await mini.getByText(reply).first().waitFor();
    const miniComposer = mini.getByRole('textbox', { name: 'Message' });
    assert.equal(await miniComposer.inputValue(), 'Keep this draft across Chat views');
    await miniComposer.fill('Edited in mini chat');
    assert.match(await mini.locator('#chat-model-menu > summary').getAttribute('aria-label'), /GPT-5\.4, High/);
    await mini.locator('.chat-assistant').first().getByRole('button', { name: 'Read aloud' }).click();
    await page.getByRole('button', { name: 'Close mini chat' }).click();
    await page.getByRole('button', { name: 'Open mini chat' }).click();
    await mini.locator('.chat-assistant').first().getByRole('button', { name: 'Read aloud' }).waitFor();
    assert.equal(await miniComposer.inputValue(), 'Edited in mini chat');
    await page.getByRole('button', { name: 'Close mini chat' }).click();
    if (mobile) await page.locator('.nav-toggle').click();
    await page.locator('.sidenav a[href^="/chat"]').click();
    await page.waitForURL('**/chat');
    assert.equal(await composer.inputValue(), 'Edited in mini chat');
    if (mobile) await page.locator('.nav-toggle').click();
    await page.locator('.sidenav a[href^="/calendar"]').click();
    await page.waitForURL(url => url.pathname === '/calendar');
    await page.getByRole('button', { name: 'Open mini chat' }).click();
    await snap('mini-chat');
    await miniComposer.fill(miniPrompt);
    await mini.getByRole('button', { name: 'Send', exact: true }).click();
    await mini.getByText(miniPrompt, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Close mini chat' }).click();
    if (mobile) await page.locator('.nav-toggle').click();
    await page.locator('.sidenav a[href^="/chat"]').click();
    await page.waitForURL('**/chat');
    await page.locator('.chat-live-reply').waitFor();
    releaseMini();
    await page.getByText(miniReply, { exact: true }).waitFor();
    assert.equal(sends.filter(request => request.messages.at(-1).content === miniPrompt).length, 1);
    await composer.fill(managementPrompt);
    await send.click();
    const starCard = page.locator('.chat-action').filter({ hasText: 'Create star · Collect Parcel' });
    const taskCard = page.locator('.chat-action').filter({ hasText: 'Edit daily task · Read' });
    await starCard.waitFor();
    await taskCard.waitFor();
    assert.equal(managementWrites.length, 0, 'Drafting does not change data');
    const approval = page.locator('.chat-action-group').last();
    await approval.scrollIntoViewIfNeeded();
    const box = await approval.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= (await page.evaluate(() => innerWidth)) + 1);
    await page.screenshot({ path: '/private/tmp/stellar-agent-plan-' + engine + '.png' });
    await page.getByRole('button', { name: 'Apply All 4 Changes' }).click();
    await taskCard.getByText('Applied', { exact: true }).waitFor();
    assert.equal(managementWrites.length, 4, 'A single approval executes the ordered plan');
    assert.deepEqual(managementWrites[0], managementActions[0]);
    assert.deepEqual(managementWrites[1], managementActions[1]);
    assert.equal(managementWrites[2].before_id, 101);
    assert.equal(managementWrites[2].after_id, 102);
    assert.deepEqual(managementWrites[3], managementActions[3]);
    assert.equal(await page.locator('.chat-action').filter({ hasText: 'Applied' }).count(), 4);
    await page.evaluate(() => {
      const cache = JSON.parse(localStorage.getItem('stellar:weather:forecast'));
      cache.data.hourly.precipitation.fill(2);
      localStorage.setItem('stellar:weather:forecast', JSON.stringify(cache));
    });
    await composer.fill(rainPrompt);
    await send.click();
    const indoor = page.getByRole('button', { name: 'Add Indoor Session' });
    await indoor.waitFor();
    assert.equal(bookings.length, 3);
    await indoor.click();
    await page.getByText('Indoor Session Added').waitFor();
    assert.equal(bookings.length, 4);
    assert.equal(bookings.at(-1).title, 'Run (Indoors)');
    assert.equal(bookings.at(-1).task_title, 'Run');
    assert.equal(ruleWrites.length, 1, 'An indoor session does not change recurring weather settings');
    assert.deepEqual(errors, []);
    console.log(`${engine}: chat, planning rules, calendar booking and mini chat passed`);
  } finally {
    await browser.close();
  }
}

(async () => {
  await check('chromium', false);
  await check('webkit', true);
})().catch(error => { console.error(error); process.exitCode = 1; });
