/* Calendar dates follow the app timezone, including 23/25-hour DST days.
   Task candidates use complete hourly weather intervals, daylight, task outcomes
   and busy events. Ranking is stable; alternatives are at least an hour apart.
   Recommendations reserve no time until the user selects a slot. On the grid,
   callouts keep short tasks out of the event columns. Their labels can move
   away from event text while their arrows stay attached to the start time. */
import { dayKeyFor, daylightAt, outdoorSuitable } from './weather-model.js?v=4';

const formats = new Map();

export const shiftDay = (day, count) => new Date(Date.parse(day + 'T12:00:00Z') + count * 86400000).toISOString().slice(0, 10);

export function localParts(seconds, timeZone) {
  if (!formats.has(timeZone)) formats.set(timeZone, new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  const parts = Object.fromEntries(formats.get(timeZone).formatToParts(seconds * 1000).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: +parts.hour * 60 + +parts.minute };
}

export function zonedTime(day, minutes, timeZone) {
  const wanted = Date.parse(day + 'T00:00:00Z') / 1000 + minutes * 60;
  let guess = wanted;
  for (let i = 0; i < 4; i++) {
    const actual = localParts(guess, timeZone);
    const observed = Date.parse(actual.day + 'T00:00:00Z') / 1000 + actual.minutes * 60;
    if (observed === wanted) return guess;
    guess += wanted - observed;
  }
  return null;
}

export function weekStart(day) {
  const weekday = new Date(day + 'T12:00:00Z').getUTCDay();
  return shiftDay(day, -((weekday + 6) % 7));
}

export function overlaps(a, b) { return a.start < b.end && a.end > b.start; }
export function taskDurationSeconds(rule) {
  return rule.duration_seconds ?? rule.duration_minutes * 60;
}

export function durationLabel(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  if (!minutes) return remaining === 1 ? '1 second' : remaining + ' seconds';
  if (!remaining) return minutes === 1 ? '1 minute' : minutes + ' minutes';
  return minutes + ' min ' + remaining + ' sec';
}

export const interval = event => ({ start: Date.parse(event.starts_at) / 1000, end: Date.parse(event.ends_at) / 1000 });
export const indoorSession = event => event.kind === 'task' && event.title === event.task_title + ' (Indoors)';

export function runSuggestions(forecast, { days, events, records = {}, taskTitle = 'Run', timeZone, now,
  earliest = 7 * 60, latest = 21 * 60, buffer = 0 }) {
  const duration = 10 * 60;
  const dateKey = dayKeyFor(timeZone);
  const busy = events.map(interval).filter(event => Number.isFinite(event.start) && Number.isFinite(event.end));
  const slots = new Map(days.map(day => [day, []]));
  const scheduled = new Set(events.filter(e => e.kind === 'run' && (e.task_title || 'Run') === taskTitle).map(e => dateKey(interval(e).start)));
  const done = new Set(Object.entries(records).filter(([, rows]) => rows.some(row => row.title === taskTitle && row.is_completed)).map(([day]) => day));
  const weatherDate = dayKeyFor(forecast.timezone);
  const coveredDays = new Set(forecast.days.filter(day => Number.isFinite(day.sunrise) && Number.isFinite(day.sunset)).map(day => day.key));
  const candidates = [];
  for (const day of days) {
    if (scheduled.has(day) || done.has(day)) continue;
    const first = zonedTime(day, earliest, timeZone), last = zonedTime(day, latest, timeZone);
    if (first == null || last == null) continue;
    const row = records[day]?.find(row => row.title === taskTitle);
    const deadline = Date.parse(row?.deadline_at || row?.report_due_at) / 1000;
    const start = Math.ceil(Math.max(first, now + 5 * 60) / 300) * 300;
    for (let time = start; time + duration <= last; time += 300) {
      const end = time + duration;
      const local = localParts(time, timeZone), finish = localParts(end, timeZone);
      if (local.minutes < earliest || finish.day !== day || finish.minutes > latest || Number.isFinite(deadline) && end > deadline) continue;
      if (!daylightAt(forecast, time).daylight || !daylightAt(forecast, end - 1).daylight) continue;
      if (!coveredDays.has(weatherDate(time))) continue;
      if (busy.some(event => overlaps({ start: time - buffer * 60, end: end + buffer * 60 }, event))) continue;
      const weather = forecast.intervals.filter(hour => hour.end > time && hour.start < end);
      if (weather.reduce((sum, hour) => sum + Math.min(end, hour.end) - Math.max(time, hour.start), 0) !== duration) continue;
      if (!weather.every(outdoorSuitable)) continue;
      const sun = weather.reduce((sum, hour) => sum + (Math.min(end, hour.end) - Math.max(time, hour.start)) *
        (Number.isFinite(hour.sunshine) ? hour.sunshine / 3600 : 0), 0) / duration;
      const rain = Math.max(...weather.map(hour => hour.rain));
      const gust = Math.max(...weather.map(hour => hour.gust));
      const feels = weather.reduce((sum, hour) => sum + hour.minFeels + hour.maxFeels, 0) / (weather.length * 2);
      const score = sun * 35 - rain * 1.5 - gust * .3 - Math.abs(feels - 15) * .8;
      candidates.push({ day, start: time, end, rain, gust, feels, sun, score, taskTitle });
    }
  }
  for (const day of days) {
    const chosen = slots.get(day), available = candidates.filter(slot => slot.day === day);
    while (chosen.length < 3) {
      const distance = slot => chosen.length ? Math.min(...chosen.map(other => Math.abs(slot.start - other.start))) : 0;
      const eligible = available.filter(slot => !chosen.includes(slot) && (!chosen.length || distance(slot) >= 3600));
      eligible.sort((a, b) => b.score - a.score || distance(b) - distance(a) || a.start - b.start);
      if (!eligible.length) break;
      chosen.push(eligible[0]);
    }
  }
  return days.map(day => ({ day, slots: slots.get(day).map((slot, index) => ({ ...slot, rank: index + 1 })).sort((a, b) => a.start - b.start),
    reason: done.has(day) ? 'Run recorded' : scheduled.has(day) ? 'Run scheduled' : 'No suitable free weather window' }));
}

export function eventLayout(items, day, timeZone, hourHeight = 76) {
  const first = zonedTime(day, 0, timeZone), last = zonedTime(shiftDay(day, 1), 0, timeZone);
  if (first == null || last == null) return [];
  const calloutHeight = 26;
  const minuteOfDay = time => localParts(time, timeZone).minutes + ((time % 60 + 60) % 60) / 60;
  const visible = items.filter(event => overlaps(interval(event), { start: first, end: last })).map(event => {
    const span = interval(event);
    const top = minuteOfDay(Math.max(span.start, first)) / 60 * hourHeight;
    const until = span.end >= last ? 1440 : minuteOfDay(span.end);
    const height = until / 60 * hourHeight - top;
    const shortTask = (event.slot || event.kind === 'task' || event.kind === 'run') && (span.end - span.start) / 3600 * hourHeight < 14;
    return { ...event, top, height: shortTask ? calloutHeight : Math.max(28, height),
      anchor: shortTask ? top : null, column: 0, columns: 1 };
  }).sort((a, b) => a.top - b.top || b.height - a.height || a.id.localeCompare(b.id));
  const cards = visible.filter(event => event.anchor == null);
  let group = [], ends = [], bottom = -1;
  const finish = () => { group.forEach(event => { event.columns = ends.length; }); group = []; ends = []; };
  for (const event of cards) {
    if (event.top >= bottom) finish();
    let column = ends.findIndex(end => end <= event.top);
    if (column < 0) column = ends.length;
    ends[column] = event.top + event.height;
    event.column = column; group.push(event); bottom = Math.max(...ends);
  }
  finish();
  const textBands = cards.map(event => {
    const center = event.top + event.height / 2;
    const half = event.height < 42 ? 9 : 14;
    return { start: center - half, end: center + half };
  }).sort((a, b) => a.start - b.start);
  const callouts = visible.filter(event => event.anchor != null);
  const endOfDay = 24 * hourHeight;
  const step = Math.min(calloutHeight + 4, (endOfDay - calloutHeight) / Math.max(1, callouts.length - 1));
  let latest = endOfDay - calloutHeight;
  for (let index = callouts.length - 1; index >= 0; index--) {
    const event = callouts[index];
    const earliest = index * step;
    const preferred = Math.max(earliest, Math.min(latest, event.anchor - calloutHeight - 8));
    let above = preferred, below = preferred;
    for (const band of textBands) {
      if (overlaps({ start: below, end: below + calloutHeight }, band)) below = band.end;
    }
    for (let i = textBands.length - 1; i >= 0; i--) {
      const band = textBands[i];
      if (overlaps({ start: above, end: above + calloutHeight }, band)) above = band.start - calloutHeight;
    }
    const choices = [above, below].filter(top => top >= earliest && top <= latest && Math.abs(top - preferred) <= 32);
    event.top = choices.sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred))[0] ?? preferred;
    latest = event.top - step;
  }
  return [...cards, ...callouts];
}

export const needsWeather = rule => rule.weather !== 'any' || rule.daylight_only || !!rule.rain_preference;

export function windowWeather(forecast, start, end, rule) {
  if (!needsWeather(rule)) return { suitable: true, rain: null, gust: null, feels: null, sun: 0 };
  if (!forecast) return { suitable: null };
  const duration = end - start;
  const intervals = forecast.intervals;
  let low = 0, high = intervals.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (intervals[middle].end <= start) low = middle + 1;
    else high = middle;
  }
  const hours = [];
  for (let i = low; i < intervals.length && intervals[i].start < end; i++) hours.push(intervals[i]);
  if (hours.reduce((sum, hour) => sum + Math.min(end, hour.end) - Math.max(start, hour.start), 0) !== duration)
    return { suitable: null };
  if (rule.daylight_only) {
    const solar = forecast.days.findLast(day => day.time <= start);
    if (!solar || !Number.isFinite(solar.sunrise) || !Number.isFinite(solar.sunset)) return { suitable: null };
    if (start < solar.sunrise || end > solar.sunset) return { suitable: false, blockers: ['daylight'] };
  }
  const blockers = [];
  let rainOption = null;
  if (rule.weather !== 'any' || rule.rain_preference) {
    if (!hours.every(hour => hour.known)) return { suitable: null };
    if (hours.some(hour => hour.blocked)) blockers.push('severe');
    const wet = hours.some(hour => hour.precipitation > (rule.rain_preference === 'dry_only' ? 0 : .1));
    const risky = hours.some(hour => hour.rain > rule.max_rain_percent);
    if (wet || risky) {
      const acceptsLight = rule.weather !== 'sunny' && ['jacket', 'light'].includes(rule.rain_preference);
      // A light-rain preference permits drizzle, never a storm or a wet hour above 0.5 mm.
      if (acceptsLight && hours.every(hour => hour.precipitation <= .5)) rainOption = rule.rain_preference;
      else blockers.push(wet ? 'rain' : 'risk');
    }
    if (hours.some(hour => hour.gust > rule.max_wind_kph)) blockers.push('wind');
    if (hours.some(hour => hour.minFeels < rule.min_temperature_c)) blockers.push('cold');
    if (hours.some(hour => hour.maxFeels > rule.max_temperature_c)) blockers.push('heat');
  }
  if (rule.weather === 'sunny' && hours.some(hour => !Number.isFinite(hour.sunshine))) return { suitable: null };
  const sun = hours.reduce((sum, hour) => sum + (Math.min(end, hour.end) - Math.max(start, hour.start)) *
    (Number.isFinite(hour.sunshine) ? hour.sunshine / 3600 : 0), 0) / duration;
  if (rule.weather === 'sunny' && sun < .35) blockers.push('sunshine');
  if (blockers.length) return { suitable: false, blockers };
  return { suitable: true, sun, rainOption, rain: Math.max(...hours.map(hour => hour.rain)),
    gust: Math.max(...hours.map(hour => hour.gust)),
    feels: hours.reduce((sum, hour) => sum + hour.minFeels + hour.maxFeels, 0) / (hours.length * 2) };
}

export function taskSuggestions(forecast, { task, days, events, records = {}, timeZone, now, checking = [] }) {
  const rule = task.rule, duration = taskDurationSeconds(rule);
  const busy = events.filter(event => event.blocks_time !== false).map(interval);
  const matches = event => event.task_series_id != null && String(event.task_series_id) === String(task.series_id) ||
    (task.titles || [task.title]).includes(event.task_title);
  return days.map(day => {
    const rows = records[day] || [], row = rows.find(row => row.series_id != null && String(row.series_id) === String(task.series_id)) ||
      rows.find(row => (task.titles || [task.title]).includes(row.title));
    const scheduled = events.some(event => ['run', 'task'].includes(event.kind) && matches(event) && localParts(interval(event).start, timeZone).day === day);
    const unavailable = !rule.enabled ? 'Planning is off for this task' : !row || day < task.starts_on || task.ends_on && day > task.ends_on ? 'Not scheduled this day' :
      row.is_completed ? 'Task recorded' : scheduled ? 'Task scheduled' : '';
    if (unavailable) return { day, slots: [], matches: [], reason: unavailable };
    const overnight = rule.latest <= rule.earliest;
    const first = zonedTime(day, rule.earliest, timeZone);
    const last = zonedTime(overnight ? shiftDay(day, 1) : day, rule.latest, timeZone);
    const deadline = Date.parse(row.deadline_at || row.report_due_at) / 1000;
    const candidates = [], chosen = [];
    if (first == null || last == null) return { day, slots: [], matches: [], reason: 'The clocks change during this time window' };
    const earliest = Math.ceil(Math.max(first, now + 5 * 60) / 300) * 300;
    const cutoff = Number.isFinite(deadline) ? Math.min(last, deadline) : last;
    const blocked = { earliest, cutoff, deadline: cutoff < last, free: null, weather: [], conflicts: 0, unknown: false };
    const failures = new Set();
    for (let start = earliest; start + duration <= cutoff; start += 300) {
      const end = start + duration;
      const { suitable, rain, gust, feels, sun, blockers, rainOption } = windowWeather(forecast, start, end, rule);
      const padding = rule.buffer_minutes * 60;
      if (busy.some(event => overlaps({ start: start - padding, end: end + padding }, event))) {
        if (suitable) {
          blocked.conflicts++;
          if (padding && !blocked.withoutBuffer && !busy.some(event => overlaps({ start, end }, event)))
            blocked.withoutBuffer = { start, end };
        }
        continue;
      }
      blocked.free ??= { start, end };
      if (suitable === null) blocked.unknown = true;
      for (const cause of blockers || []) failures.add(cause);
      if (!suitable) continue;
      const score = rule.weather !== 'any' || rule.rain_preference ? sun * 35 - rain * 1.5 - gust * .3 - Math.abs(feels - 15) * .8 : 0;
      let preferred = false;
      if (rule.preferred_start != null || rule.preferred_end != null) {
        const from = rule.preferred_start ?? 0, until = rule.preferred_end ?? 1440;
        const minute = localParts(start, timeZone).minutes;
        const offset = (minute - from + 1440) % 1440;
        preferred = offset + duration / 60 <= ((until - from + 1440) % 1440 || 1440);
      }
      candidates.push({ day, start, end, rain, gust, feels, sun, score, preferred, rainOption, taskTitle: row.title, taskSeriesId: task.series_id });
    }
    while (chosen.length < 3) {
      const distance = slot => chosen.length ? Math.min(...chosen.map(other => Math.abs(slot.start - other.start))) : 0;
      const eligible = candidates.filter(slot => !chosen.includes(slot) && (!chosen.length || distance(slot) >= Math.max(3600, duration)));
      eligible.sort((a, b) => Number(!!a.rainOption) - Number(!!b.rainOption) ||
        Number(b.preferred) - Number(a.preferred) || b.score - a.score || distance(b) - distance(a) || a.start - b.start);
      if (!eligible.length) break;
      chosen.push(eligible[0]);
    }
    blocked.weather = [...failures];
    const checked = candidates.filter(slot => checking.some(saved => saved.start === slot.start && saved.end === slot.end));
    return { day, matches: checked, blocked: chosen.length ? null : blocked, slots: chosen.map((slot, i) => ({ ...slot, rank: i + 1 })).sort((a, b) => a.start - b.start),
      reason: blocked.unknown ? 'Waiting for the weather forecast' :
        needsWeather(rule) ? 'No free slot meets this task’s time and weather settings' : 'No free slot within this task’s allowed hours' };
  });
}

/* A day agenda offers one non-overlapping slot per eligible task. Required
   tasks and earlier deadlines are scheduled first, and each selected interval
   becomes busy before considering the next. Existing events remain in place. */
export function taskAgendaSuggestions(forecast, { tasks, days, events, records, timeZone, now }) {
  const busy = [...events];
  return days.map(day => {
    const rows = records[day] || [];
    const candidates = tasks.filter(task => task.rule.enabled).map(task => ({
      task, row: rows.find(row => row.series_id != null && String(row.series_id) === String(task.series_id)) ||
        rows.find(row => (task.titles || [task.title]).includes(row.title)),
    })).filter(({ row }) => row && !row.is_completed);
    const due = row => Date.parse(row.deadline_at || row.report_due_at) || Infinity;
    candidates.sort((a, b) => Number(!!a.row.optional) - Number(!!b.row.optional) ||
      due(a.row) - due(b.row) || taskDurationSeconds(b.task.rule) - taskDurationSeconds(a.task.rule) ||
      a.task.title.localeCompare(b.task.title));
    const slots = [], missed = [], failures = [];
    for (const { task } of candidates) {
      const result = taskSuggestions(forecast, { task, days: [day], events: busy, records, timeZone, now })[0];
      const slot = result.slots.find(slot => slot.rank === 1);
      if (!slot) {
        if (result.reason !== 'Task scheduled' && result.reason !== 'Task recorded' && result.reason !== 'Not scheduled this day') {
          missed.push(task.title);
          failures.push({ task, result });
        }
        continue;
      }
      slots.push(slot);
      const padding = task.rule.buffer_minutes * 60;
      busy.push({ starts_at: new Date((slot.start - padding) * 1000).toISOString(),
        ends_at: new Date((slot.end + padding) * 1000).toISOString() });
    }
    return { day, slots: slots.sort((a, b) => a.start - b.start), missed, failures,
      reason: missed.length ? missed.length + ' task' + (missed.length === 1 ? '' : 's') + ' could not be scheduled' : 'No remaining planned tasks' };
  });
}

/* Keep existing bookings unless the user selects an alternative. Both Calendar
   and chat use the same forecast/conflict checks, and replacements preserve
   the original event identity and version for the eventual write. */
export function addReplacementSuggestions(forecast, { plans, tasks, events, records, timeZone, now, onePerEvent }) {
  const busy = [...events];
  if (onePerEvent) for (const plan of plans) for (const slot of plan.slots) {
    busy.push({ starts_at: new Date(slot.start * 1000).toISOString(), ends_at: new Date(slot.end * 1000).toISOString() });
  }
  const key = dayKeyFor(timeZone);
  for (const event of events) {
    const time = interval(event);
    if (!['task', 'run'].includes(event.kind) || event.read_only || event.all_day || time.start <= now) continue;
    const task = tasks.find(task => String(task.series_id) === String(event.task_series_id) ||
      (task.titles || [task.title]).includes(event.task_title));
    if (!task?.rule.enabled || !event.updated_at) continue;
    const day = key(time.start), plan = plans.find(plan => plan.day === day);
    if (!plan) continue;
    const conflict = events.some(other => other.id !== event.id && other.blocks_time !== false && overlaps(time, interval(other)));
    if (!conflict && (indoorSession(event) || windowWeather(forecast, time.start, time.end, task.rule).suitable !== false)) continue;
    const result = taskSuggestions(forecast, { task, days: [day], records, timeZone, now,
      events: busy.filter(other => other.id !== event.id) })[0];
    const candidates = result.slots.filter(slot => slot.start !== time.start);
    const choices = onePerEvent ? candidates.sort((a, b) => a.rank - b.rank).slice(0, 1) : candidates;
    for (const slot of choices) {
      plan.slots.push({ ...slot, replacementId: event.id, replacementVersion: event.updated_at,
        replacement: { event_id: event.id, title: event.title, day, version: event.updated_at, source: event.source || null,
          calendar_label: event.calendar_label || null, has_guests: !!event.has_guests } });
      if (onePerEvent) busy.push({ starts_at: new Date(slot.start * 1000).toISOString(), ends_at: new Date(slot.end * 1000).toISOString() });
    }
    plan.slots.sort((a, b) => a.start - b.start);
  }
  return plans;
}
