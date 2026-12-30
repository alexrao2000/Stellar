import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from './weather_fixture.cjs';

const { forecast, hour, today } = fixture;
const tz = 'America/Los_Angeles';
const query = { task: 'Run', days: 1, outdoor: true, duration_seconds: 600 };
const rule = { enabled: true, duration_minutes: 15, earliest: 480, latest: 1020, weather: 'dry', daylight_only: true,
  max_rain_percent: 30, max_wind_kph: 40, min_temperature_c: 2, max_temperature_c: 30, buffer_minutes: 0 };
const iso = seconds => new Date(seconds * 1000).toISOString();
const meeting = (start, end) => ({ id: 'meeting', starts_at: iso(hour(start)), ends_at: iso(hour(end)) });
globalThis.matchMedia = () => ({ matches: false });
globalThis.top = new EventTarget();
const { planTask } = await import('../scripts/static/chat-planner.js');

function setup(t, { data = forecast(), events = [], fields = {}, record = {}, complete = true, tasks = [] } = {}) {
  t.mock.method(Date, 'now', () => hour(8) * 1000);
  const task = { title: 'Run', titles: ['Run'], series_id: 1, starts_on: today, rule: { ...rule, ...fields }, updated_at: iso(hour(7)) };
  const store = new Map([['stellar:weather:place', JSON.stringify({ name: 'Sample City', latitude: 10, longitude: 20 })]]);
  globalThis.localStorage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) };
  top.stellarWeatherRequests = undefined;
  const responses = {
    '/api/calendar/task-planning': { tasks: [task, ...tasks] },
    '/api/range': { days: { [today]: [{ title: 'Run', ...record }, ...tasks.map(({ title }) => ({ title }))],
      '2026-11-17': [{ title: 'Run' }] } },
    '/api/calendar/events': { events }, '/api/calendar/external-events': { events: [], complete },
    '/api/weather/forecast': data,
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const path = url.split('?')[0];
    assert(Object.hasOwn(responses, path), 'Unexpected request: ' + path);
    return Response.json(responses[path], { status: responses[path] ? 200 : 503 });
  });
}

function wet() {
  const data = forecast();
  data.hourly.precipitation.fill(2, 0, 24);
  data.hourly.precipitation_probability.fill(90, 0, 24);
  return data;
}

test('all-day rain leaves a conditional indoor option, respecting the meeting, buffer and deadline', async t => {
  setup(t, { data: wet(), events: [meeting(8, 9)], fields: { buffer_minutes: 10 }, record: { deadline_at: iso(hour(10)) } });
  const result = await planTask(query, tz);
  assert.equal(result.slots.length, 0);
  assert.match(result.text, /rain.*indoors.*9:10.*9:20/i);
  assert.equal(result.indoor.start, hour(9) + 600);
  assert.equal(result.indoor.end, hour(9) + 1200);
  assert.equal(result.draft.changed, true);
  const next = await planTask({ ...query, days: 2 }, tz);
  assert.match(next.text, /rain/);
  assert.deepEqual(next.slots.map(slot => slot.day), ['2026-11-17']);
});

test('rainy day with a dry break still gets an outdoor run', async t => {
  setup(t);
  const result = await planTask(query, tz);
  assert.equal(result.slots[0].start, hour(10));
  assert.equal(result.indoor, undefined);
});

test('an outdoor-only request can look ahead without suggesting an indoor booking', async t => {
  setup(t, { data: wet() });
  const result = await planTask({ ...query, outdoor_only: true }, tz);
  assert.equal(result.indoor, undefined);
  assert.doesNotMatch(result.text, /indoors/);
  assert.match(result.text, /next outdoor option is Tue, Nov 17/);
  assert.equal(result.slots.length, 0);
});

test('saved jacket preference permits light rain after dry openings, without relaxing wind or heavy rain limits', async t => {
  const data = wet();
  data.hourly.precipitation.fill(.4, 0, 24);
  setup(t, { data, fields: { rain_preference: 'jacket' } });
  const result = await planTask(query, tz);
  assert.equal(result.slots[0].rainOption, 'jacket');
  assert.equal(result.indoor, undefined);
  setup(t, { fields: { rain_preference: 'jacket' } });
  const dry = await planTask(query, tz);
  assert.equal(dry.slots.find(slot => slot.rank === 1).rainOption, null);
  setup(t, { data: wet(), fields: { rain_preference: 'jacket' } });
  assert.equal((await planTask(query, tz)).slots.length, 0);
  data.hourly.wind_gusts_10m.fill(60);
  setup(t, { data, fields: { rain_preference: 'light' } });
  assert.equal((await planTask(query, tz)).slots.length, 0);
});

test('dry-only and no indoor fallback survive a new chat, with a temporary exception for just one plan', async t => {
  const data = wet();
  data.hourly.precipitation.fill(.3);
  setup(t, { data, fields: { rain_preference: 'dry_only', indoor_fallback: false } });
  const first = await planTask(query, tz);
  assert.equal(first.indoor, undefined);
  assert.equal(first.slots.length, 0);
  const exception = await planTask({ ...query, temporary: true, constraints: { rain_preference: 'light' } }, tz);
  assert.equal(exception.draft, undefined);
  assert.equal(exception.slots[0].rainOption, 'light');
  assert.equal((await planTask(query, tz)).slots.length, 0);
});

test('preferred hours rank valid slots without turning a preference into a deadline', async t => {
  setup(t, { fields: { preferred_start: 780, preferred_end: 900 } });
  const result = await planTask(query, tz);
  assert.equal(result.slots.find(slot => slot.rank === 1).start, hour(13));
  setup(t, { fields: { preferred_start: 780, preferred_end: 900 }, record: { deadline_at: iso(hour(12)) } });
  assert.equal((await planTask(query, tz)).slots[0].start, hour(10));
});

test('a valid time stays bookable even if weather changes its rank', async t => {
  const slot = { start: hour(10) + 600, end: hour(10) + 1200, taskSeriesId: 1, taskTitle: 'Run' };
  setup(t);
  assert((await planTask(query, tz, [slot])).slots.some(candidate => candidate.start === slot.start));
  setup(t, { events: [meeting(10, 11)] });
  assert.equal((await planTask(query, tz, [slot])).slots.length, 0);
});

test('a dry break occupied by a meeting explains both constraints', async t => {
  setup(t, { events: [meeting(10, 11), meeting(13, 15)] });
  const result = await planTask(query, tz);
  assert.match(result.text, /overlap other commitments.*rain/);
  assert.equal(result.slots.length, 0);
});

for (const [label, field, value, expected] of [
  ['rain risk', 'precipitation_probability', 65, /above 30%/],
  ['wind', 'wind_gusts_10m', 55, /gusts above 40/],
  ['heat', 'apparent_temperature', 33, /heat above 30/],
  ['cold', 'apparent_temperature', -1, /cold below 2/],
  ['storms', 'weather_code', 95, /severe weather/],
  ['incomplete forecast', 'precipitation', null, /can’t verify/],
]) {
  test(label + ' explains the actual limitation', async t => {
    const data = forecast();
    data.hourly[field].fill(value);
    setup(t, { data });
    const result = await planTask(query, tz);
    assert.match(result.text, expected);
    assert.equal(result.slots.length, 0);
    if (value === null) assert.equal(result.indoor, undefined);
  });
}

test('deadline, daylight, and buffer limits each have distinct recovery advice', async t => {
  setup(t, { record: { deadline_at: iso(hour(8) + 600) } });
  assert.match((await planTask(query, tz)).text, /5 minutes.*deadline/);
  setup(t);
  assert.match((await planTask({ ...query, constraints: { earliest: 1080, latest: 1200 } }, tz)).text, /daylight/);
  setup(t, { events: [meeting(8, 10), meeting(10 + 10 / 60, 17)], fields: { buffer_minutes: 5 } });
  assert.match((await planTask(query, tz)).text, /only without the 5-minute buffer/);
});

test('an unverified calendar cannot authorize an indoor suggestion', async t => {
  setup(t, { complete: false, data: wet() });
  const result = await planTask(query, tz);
  assert.equal(result.indoor, undefined);
  assert.match(result.text, /unconfirmed/);
});

test('a temporary indoor session works even without weather and preserves saved rules', async t => {
  setup(t, { data: null });
  const result = await planTask({ ...query, temporary: true, outdoor: false, constraints: { weather: 'any', daylight_only: false } }, tz);
  assert(result.slots.length);
  assert.equal(result.draft, undefined);
  assert.equal(result.slots[0].rain, null);
  assert.equal(result.slots[0].indoor, true);
});

test('mixed plans keep feasible indoor tasks and explain the weather-blocked task', async t => {
  const read = { title: 'Read', series_id: 2, starts_on: today, rule: { ...rule, duration_minutes: 15, weather: 'any', daylight_only: false } };
  setup(t, { tasks: [read], data: wet() });
  const result = await planTask({ task: 'All tasks', days: 1, all_tasks: true }, tz);
  assert.deepEqual(result.slots.map(slot => slot.taskTitle), ['Read']);
  assert.match(result.text, /Run today.*rain/i);
});

test('a full calendar, completed tasks and existing bookings need different responses', async t => {
  setup(t, { events: [meeting(8, 17)] });
  assert.match((await planTask(query, tz)).text, /no opening.*10 minutes/);
  setup(t, { record: { is_completed: true }, data: null });
  assert.match((await planTask(query, tz)).text, /already recorded/);
  setup(t, { events: [{ ...meeting(9, 10), kind: 'task', task_series_id: 1 }], data: wet() });
  assert.match((await planTask(query, tz)).text, /already booked/);
});
