import assert from 'node:assert/strict';
import test from 'node:test';
import { readForecast } from '../scripts/static/weather-model.js';
import { eventLayout, interval, overlaps, runSuggestions, zonedTime } from '../scripts/static/calendar-model.js';
import { assignTaskIcons, taskIconChoices } from '../scripts/static/task-icons.js';
import fixture from './weather_fixture.cjs';

const { forecast, hour, records, today } = fixture;
const options = { days: [today, '2026-11-17'], events: [], records: records(), timeZone: 'America/Los_Angeles', now: hour(8) };
const event = (start, end, values = {}) => ({ id: 'meeting', title: 'Meeting', starts_at: new Date(start * 1000).toISOString(), ends_at: new Date(end * 1000).toISOString(), kind: 'event', ...values });

test('a ten-minute run fits the sunny break on a rainy day, and completed runs need no suggestion', () => {
  const [day, tomorrow] = runSuggestions(readForecast(forecast()), options);
  assert.equal(day.slots[0].start, hour(10));
  assert.equal(day.slots[0].end - day.slots[0].start, 600);
  assert.equal(day.slots[0].rain, 10);
  assert.equal(tomorrow.reason, 'Run recorded');
  assert.equal(tomorrow.slots.length, 0);
});

test('busy events, all-day events, buffers, and task deadlines constrain every offered slot', () => {
  const data = readForecast(forecast());
  const events = [event(hour(10), hour(10.4))];
  const [day] = runSuggestions(data, { ...options, events, buffer: 5 });
  assert(day.slots.length);
  for (const slot of day.slots) {
    assert(!overlaps({ start: slot.start - 300, end: slot.end + 300 }, interval(events[0])));
    assert(slot.end <= hour(12));
  }
  const allDay = [event(hour(0), hour(24), { all_day: true })];
  assert.equal(runSuggestions(data, { ...options, events: allDay })[0].slots.length, 0);
});

test('alternatives are deterministic, diverse and at least an hour apart', () => {
  const input = { ...options, days: ['2026-11-17'], records: {}, now: hour(8), earliest: 9 * 60, latest: 16 * 60 };
  const first = runSuggestions(readForecast(forecast()), input)[0].slots;
  assert.equal(first.length, 3);
  assert.deepEqual(first, runSuggestions(readForecast(forecast()), input)[0].slots);
  assert(first[2].start - first[0].start >= 5 * 3600);
  for (let i = 1; i < first.length; i++) assert(first[i].start - first[i - 1].start >= 3600);
});

test('a scheduled run suppresses further choices without changing task completion', () => {
  const input = { ...options, events: [event(hour(10), hour(10) + 600, { kind: 'run', task_title: 'Run' })] };
  assert.equal(runSuggestions(readForecast(forecast()), input)[0].reason, 'Run scheduled');
  assert.equal(input.records[today][0].is_completed, false);
});

test('missing or hazardous weather never creates a good-looking running recommendation', () => {
  for (const [field, value] of [['precipitation_probability', null], ['weather_code', 95], ['wind_gusts_10m', 70]]) {
    const data = forecast(); data.hourly[field].fill(value);
    assert.equal(runSuggestions(readForecast(data), options)[0].slots.length, 0);
  }
});

test('app timezone determines calendar dates even when weather is in another timezone', () => {
  const [day] = runSuggestions(readForecast(forecast()), { ...options, records: {}, days: ['2026-11-17'], timeZone: 'Asia/Tokyo', earliest: 0, latest: 1439 });
  assert(day.slots.length);
  assert.equal(day.slots[0].day, '2026-11-17');
});

test('DST dates preserve their real duration and reject a nonexistent local input', () => {
  assert.equal(zonedTime('2026-03-08', 150, 'America/Los_Angeles'), null);
  assert.equal(zonedTime('2026-03-09', 0, 'America/Los_Angeles') - zonedTime('2026-03-08', 0, 'America/Los_Angeles'), 23 * 3600);
  assert.equal(zonedTime('2026-11-02', 0, 'America/Los_Angeles') - zonedTime('2026-11-01', 0, 'America/Los_Angeles'), 25 * 3600);
});

test('calendar cards share columns when their minimum readable height overlaps', () => {
  const laidOut = eventLayout([event(hour(10), hour(11)), event(hour(10.5), hour(11.5), { id: 'second' })], today, options.timeZone);
  assert.equal(laidOut[0].columns, 2); assert.equal(laidOut[1].columns, 2);
  assert.notEqual(laidOut[0].column, laidOut[1].column);
});

test('short tasks keep their exact time and leave overlapping event cards full width', () => {
  const start = hour(10.5) + 17;
  const [meeting, first, second] = eventLayout([
    event(hour(10), hour(11)),
    event(start, start + 1, { id: 'short-task', kind: 'task' }),
    event(start + 10, start + 11, { id: 'short-suggestion', slot: {} }),
  ], today, options.timeZone);
  assert.equal(meeting.columns, 1);
  assert.equal(meeting.height, 76);
  assert.equal(first.anchor, (10.5 + 17 / 3600) * 76);
  assert(first.top + first.height <= 10.5 * 76 - 14);
  assert(first.top + first.height < second.top);
  assert(second.top + second.height < second.anchor);
});

test('short task bubbles stay stacked inside the timeline near midnight', () => {
  const start = hour(24) - 3;
  const result = eventLayout([0, 1, 2].map(offset => event(start + offset, start + offset + 1,
    { id: String(offset), kind: 'task' })), today, options.timeZone);
  for (const item of result) assert(item.top >= 0 && item.top + item.height <= 24 * 76);
  assert(result[0].top + result[0].height <= result[1].top);
  assert(result[1].top + result[1].height <= result[2].top);
  assert(result[2].anchor > result[1].anchor);
});

test('automatic task icons avoid chosen symbols and remain distinct after the palette fills', () => {
  const tasks = Array.from({ length: taskIconChoices.size + 3 }, (_, i) => ({ series_id: i + 1, rule: {} }));
  tasks.at(-1).rule.icon = 'comet';
  const icons = assignTaskIcons(tasks);
  assert.deepEqual(icons.get(String(tasks.length)), { key: 'comet' });
  assert.equal(icons.size, new Set([...icons.values()].map(icon => JSON.stringify(icon))).size);
  assert.deepEqual(icons, assignTaskIcons([...tasks].reverse()));
});

test('indoor task planning works without weather and ignores free calendar events', async () => {
  const { taskSuggestions } = await import('../scripts/static/calendar-model.js');
  const task = { series_id: 1, title: 'Read', titles: ['Read'], starts_on: today, rule: { enabled: true, duration_minutes: 30, earliest: 9 * 60, latest: 12 * 60, weather: 'any', daylight_only: false, buffer_minutes: 5 } };
  const input = { ...options, task, days: [today], records: { [today]: [{ title: 'Read', series_id: 1, is_completed: false }] }, events: [event(hour(9), hour(10)), event(hour(10), hour(11), { id: 'free', blocks_time: false })] };
  const plan = taskSuggestions(null, input)[0];
  assert(plan.slots.length);
  assert(plan.slots.every(slot => slot.start >= hour(10) + 300 && slot.end - slot.start === 1800 && slot.end <= hour(12)));
  assert.equal(taskSuggestions(null, { ...input, records: {} })[0].slots.length, 0);
});

test('task-specific weather, duration and deadline must hold across the entire slot', async () => {
  const { taskSuggestions } = await import('../scripts/static/calendar-model.js');
  const task = { series_id: 1, title: 'Run', titles: ['Run'], starts_on: today, rule: { enabled: true, duration_minutes: 10, earliest: 7 * 60, latest: 21 * 60, weather: 'dry', daylight_only: true, buffer_minutes: 0, max_rain_percent: 30, max_wind_kph: 40, min_temperature_c: 2, max_temperature_c: 30 } };
  const input = { ...options, task, days: [today] };
  const plan = taskSuggestions(readForecast(forecast()), input)[0];
  assert.equal(plan.slots[0].start, hour(10));
  assert(plan.slots.every(slot => slot.end <= hour(12)));
  assert.equal(taskSuggestions(null, input)[0].slots.length, 0);
  const longer = { ...task, rule: { ...task.rule, duration_minutes: 90 } };
  assert.equal(taskSuggestions(readForecast(forecast()), { ...input, task: longer })[0].slots.length, 0);
});

test('task series identity survives renames and a booked or recorded task needs no suggestion', async () => {
  const { taskSuggestions } = await import('../scripts/static/calendar-model.js');
  const task = { series_id: 3, title: 'Read a chapter', titles: ['Read', 'Read a chapter'], starts_on: today, rule: { enabled: true, duration_minutes: 15, earliest: 540, latest: 1260, weather: 'any', daylight_only: false, buffer_minutes: 0 } };
  const input = { ...options, task, days: [today], records: { [today]: [{ series_id: 3, title: 'Read', is_completed: false }] } };
  assert.equal(taskSuggestions(null, input)[0].slots[0].taskTitle, 'Read');
  assert.equal(taskSuggestions(null, { ...input, events: [event(hour(10), hour(10.5), { kind: 'task', task_series_id: '3' })] })[0].reason, 'Task scheduled');
  assert.equal(taskSuggestions(null, { ...input, records: { [today]: [{ series_id: 3, title: 'Read', is_completed: true }] } })[0].reason, 'Task recorded');
});

test('overnight task windows stay continuous and honor the reporting deadline', async () => {
  const { taskSuggestions } = await import('../scripts/static/calendar-model.js');
  const task = { series_id: 2, title: 'Study', titles: ['Study'], starts_on: today, rule: { enabled: true, duration_minutes: 60, earliest: 1320, latest: 60, weather: 'any', daylight_only: false, buffer_minutes: 0 } };
  const input = { ...options, task, days: [today], records: { [today]: [{ title: 'Study', deadline_at: new Date(hour(24.5) * 1000).toISOString() }] } };
  const plan = taskSuggestions(null, input)[0];
  assert(plan.slots.length);
  assert(plan.slots.every(slot => slot.start >= hour(22) && slot.end <= hour(24.5)));
});

test('event weather uses preceding-hour precipitation and splits at the actual change', async () => {
  const { forecastSlices, weatherSummary, timelineWeather } = await import('../scripts/static/calendar-weather.js');
  const data = readForecast(forecast());
  const slices = forecastSlices(data, hour(9.5), hour(10.5));
  assert.deepEqual(slices.map(slice => [slice.kind, slice.end - slice.start]), [['rain', 1800], ['partly', 1800]]);
  const summary = weatherSummary(slices, hour(9.5), hour(10.5));
  assert.match(summary.description, /Rain.*Partly Cloudy/);
  assert.match(summary.gradient, /50.00%/);
  assert.equal(timelineWeather(data, today, options.timeZone).some(band => band.kind === 'rain'), true);
  assert.equal(forecastSlices(data, hour(-2), hour(-1)).length, 0);
});

test('an all-task agenda combines indoor and outdoor tasks without collisions', async () => {
  const { taskAgendaSuggestions, windowWeather } = await import('../scripts/static/calendar-model.js');
  const rule = { enabled: true, duration_minutes: 10, earliest: 540, latest: 720,
    weather: 'dry', daylight_only: true, max_rain_percent: 30, max_wind_kph: 40,
    min_temperature_c: 2, max_temperature_c: 30, buffer_minutes: 5 };
  const data = readForecast(forecast());
  const [plan] = taskAgendaSuggestions(data, {
    tasks: [{ series_id: 1, title: 'Run', titles: ['Run'], starts_on: today, rule },
      { series_id: 2, title: 'Read', titles: ['Read'], starts_on: today, rule: { ...rule, weather: 'any', daylight_only: false } }],
    days: [today], events: [event(hour(9), hour(9.5))],
    records: { [today]: [{ title: 'Run', is_completed: false }, { title: 'Read', is_completed: false }] },
    timeZone: options.timeZone, now: hour(8),
  });
  assert.equal(plan.slots.length, 2);
  assert(!overlaps(plan.slots[0], plan.slots[1]));
  assert.equal(windowWeather(data, hour(9), hour(9.5), rule).suitable, false);
  assert.equal(windowWeather(data, hour(10), hour(10.1), rule).suitable, true);
});
