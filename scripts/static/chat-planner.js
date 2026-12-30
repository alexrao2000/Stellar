/* Chat uses the same slot calculations as Calendar and reads only through Stellar.
   A plan can name its own place; otherwise it uses the weather city saved in Calendar. */
import { shiftDay, taskSuggestions, taskAgendaSuggestions, addReplacementSuggestions, durationLabel, taskDurationSeconds, needsWeather } from './calendar-model.js?v=8';
import { dayKeyFor, readForecast } from './weather-model.js?v=4';
import { requestWeatherForecast } from './weather-background.js?v=3';

async function read(path, range) {
  const url = path + (range ? '?' + new URLSearchParams(range) : '');
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error('Stellar couldn’t check the calendar and tasks. Try again.');
  return response.json();
}

function weatherCity() {
  try {
    const city = JSON.parse(localStorage.getItem('stellar:weather:place'));
    if (typeof city?.name === 'string' && Number.isFinite(city.latitude) && Number.isFinite(city.longitude) &&
        Math.abs(city.latitude) <= 90 && Math.abs(city.longitude) <= 180) return city;
  } catch {}
  return null;
}

const taskName = name => name.toLowerCase().trim().replace(/\s+/g, ' ');
function findTask(tasks, name) {
  const wanted = taskName(name);
  const titles = task => [task.title, ...(task.titles || [])].map(taskName);
  const exact = tasks.filter(task => titles(task).includes(wanted));
  if (exact.length === 1) return exact[0];
  if (exact.length) return null;
  const partial = tasks.filter(task => titles(task).some(title => title.split(/[^\p{L}\p{N}]+/u).includes(wanted)));
  return partial.length === 1 ? partial[0] : null;
}

function describeRules(rule) {
  const time = new Intl.DateTimeFormat([], { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
  const format = minutes => time.format(minutes * 60000);
  const hours = format(rule.earliest) + '–' + format(rule.latest) + (rule.latest <= rule.earliest || rule.latest === 1440 ? ' next day' : '');
  const weather = { any: 'Any weather', dry: 'Dry weather', sunny: 'Sunny weather' }[rule.weather];
  const details = [durationLabel(taskDurationSeconds(rule)), hours];
  if (!rule.rain_preference || rule.weather === 'sunny') details.push(weather);
  if (rule.rain_preference) details.push({ dry_only: 'Dry only', light: 'Light rain OK', jacket: 'Light rain with a jacket' }[rule.rain_preference]);
  if (rule.preferred_start != null || rule.preferred_end != null) {
    details.push('Prefer ' + format(rule.preferred_start ?? 0) + '–' + format(rule.preferred_end ?? 1440));
  }
  if (rule.indoor_fallback === false) details.push('Outdoor options only');
  if (rule.scheduling_note) details.push(rule.scheduling_note);
  if (rule.daylight_only) details.push('Daylight only');
  if (rule.buffer_minutes) details.push(rule.buffer_minutes + ' min calendar buffer');
  if (rule.weather !== 'any' || rule.rain_preference) details.push(
    (['light', 'jacket'].includes(rule.rain_preference) ? 'Prefer ≤' : '≤') + rule.max_rain_percent + '% rain chance',
    '≤' + rule.max_wind_kph + ' km/h wind gusts',
    'Feels like ' + rule.min_temperature_c + '–' + rule.max_temperature_c + '°C',
  );
  return details;
}

function explainDay(plan, task, timeZone, today, city, complete, outdoor) {
  const { day, reason, blocked } = plan;
  const date = day === today ? 'today' : new Intl.DateTimeFormat([], {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric',
  }).format(new Date(day + 'T12:00:00Z'));
  const clock = new Intl.DateTimeFormat([], { timeZone, hour: 'numeric', minute: '2-digit' });
  const at = seconds => clock.format(seconds * 1000);
  const name = task.title;
  if (reason === 'Task recorded') return name + ' is already recorded ' + date + '.';
  if (reason === 'Task scheduled') return name + ' is already booked ' + date + '.';
  if (reason === 'Not scheduled this day') return name + ' isn’t due ' + date + '.';
  if (!blocked) return name + ' on ' + date + ' needs a different time window because the clocks change.';
  const { free, cutoff, earliest, deadline, withoutBuffer, unknown, weather, conflicts } = blocked;
  const duration = durationLabel(taskDurationSeconds(task.rule));
  if (earliest + taskDurationSeconds(task.rule) > cutoff) {
    const limit = deadline ? 'deadline' : 'allowed window';
    if (earliest >= cutoff) return 'The ' + limit + ' for ' + name + ' ends at ' + at(cutoff) + ' ' + date + '. Try the next eligible day.';
    return name + ' needs ' + duration + ' ' + date + ', but only ' + durationLabel(Math.floor(cutoff - earliest)) +
      ' fit before the ' + limit + ' at ' + at(cutoff) + '. Could you shorten it or move the cutoff?';
  }
  if (withoutBuffer && complete) {
    return name + ' fits ' + date + ' at ' + at(withoutBuffer.start) + ' only without the ' +
      task.rule.buffer_minutes + '-minute buffer. Would you like to adjust the buffer for this session?';
  }
  if (!free) return 'Your calendar has no opening for ' + name + ' ' + date + ' that fits ' + duration +
    ' before ' + at(cutoff) + '. ' + (deadline ? 'Could you move a commitment or shorten the session?' :
      'Would you like to look outside the current hours?');
  if (unknown) return 'I can’t verify the weather for ' + name + ' ' + date + '. ' +
    (city ? 'Try refreshing the forecast for ' + city.name + '.' : 'Choose a weather city in Calendar.');
  const temperature = value => new Intl.NumberFormat([], { maximumFractionDigits: 1 }).format(value);
  const limits = {
    severe: 'severe weather', rain: 'rain', risk: 'rain chances above ' + task.rule.max_rain_percent + '%',
    wind: 'gusts above ' + task.rule.max_wind_kph + ' km/h', cold: 'cold below ' + temperature(task.rule.min_temperature_c) + ' °C',
    heat: 'heat above ' + temperature(task.rule.max_temperature_c) + ' °C', sunshine: 'too little sunshine', daylight: 'limited daylight',
  };
  const causes = weather.map(key => limits[key]);
  const why = new Intl.ListFormat('en', { type: 'conjunction' }).format(causes);
  const obstacle = conflicts ? 'The times with suitable weather overlap other commitments. ' : '';
  const alternative = outdoor && complete
    ? ' If you can do it indoors, ' + at(free.start) + '–' + at(free.end) + ' is free.'
    : ' Would you like to check another day?';
  return obstacle + 'For ' + name + ' ' + date + ', ' + why + ' rule' + (causes.length === 1 ? 's' : '') +
    ' out the remaining openings' + (city ? ' in ' + city.name : '') + '.' + alternative;
}

export async function planTask(query, timeZone, checking = []) {
  const now = Date.now() / 1000;
  const today = dayKeyFor(timeZone)(now);
  const start = query.start || today;
  const end = shiftDay(start, query.days - 1);
  let draft, alreadySaved = [];
  const empty = (text, href) => ({ text, slots: [], draft, alreadySaved, href });
  if (end < today) return empty('That date has passed. Ask for a future time.');
  const days = Array.from({ length: query.days }, (_, i) => shiftDay(start, i)).filter(day => day >= today);
  const span = { start: days[0], end };
  const eventSpan = { start: shiftDay(span.start, -1), end: shiftDay(end, 1) };
  if (query.replacement_day && query.replacement_day < eventSpan.start) eventSpan.start = query.replacement_day;
  if (query.replacement_day && query.replacement_day > eventSpan.end) eventSpan.end = query.replacement_day;
  let city = weatherCity();
  if (query.location) {
    const { results = [] } = await read('/api/weather/cities', { name: query.location });
    const match = results.find(place => Number.isFinite(place.latitude) && Number.isFinite(place.longitude));
    if (!match) return empty('I couldn’t find ' + query.location + '. Try a nearby city or postal code.');
    city = { name: [match.name, match.admin1].filter(Boolean).join(', '), latitude: match.latitude, longitude: match.longitude };
  }
  const [planning, records, local, external] = await Promise.all([
    read('/api/calendar/task-planning'), read('/api/range', span), read('/api/calendar/events', eventSpan),
    read('/api/calendar/external-events', eventSpan).catch(() => ({ events: [], complete: false })),
  ]);
  const combined = [...local.events, ...external.events];
  alreadySaved = checking.filter(slot => combined.some(event => event.id === (slot.replacement?.event_id || slot.id) &&
    event.kind === 'task' && String(event.task_series_id) === String(slot.taskSeriesId) &&
    Date.parse(event.starts_at) === slot.start * 1000 && Date.parse(event.ends_at) === slot.end * 1000)).map(slot => slot.id);
  if (checking.length && alreadySaved.length === checking.length) return { alreadySaved, slots: [] };
  if (query.all_tasks || query.tasks?.length) {
    let forecast = null;
    if (city) {
      try { forecast = readForecast(await requestWeatherForecast(city)); } catch {}
    }
    const selected = query.tasks?.length ? query.tasks.map(name => findTask(planning.tasks, name)) : planning.tasks;
    if (selected.some(task => !task)) return empty('One or more named tasks could not be matched. Check the names in Settings.', '/tasks');
    const tasks = [...new Map(selected.map(task => [task.series_id, task])).values()];
    const input = { tasks: query.tasks?.length ? tasks.map(task => ({ ...task, rule: { ...task.rule, enabled: true } })) : tasks,
      days, events: combined, records: records.days, timeZone, now };
    const plans = taskAgendaSuggestions(forecast, input);
    addReplacementSuggestions(forecast, { ...input, plans, onePerEvent: true });
    const slots = plans.flatMap(plan => plan.slots);
    const missed = plans.flatMap(plan => plan.failures);
    const explanations = missed.slice(0, 3).map(({ task, result }) =>
      explainDay(result, task, timeZone, today, city, external.complete, task.rule.weather !== 'any'));
    const summary = slots.length ? 'I found ' + slots.length + ' compatible ' + (slots.length === 1 ? 'time.' : 'times.') :
      missed.length ? '' : 'There are no remaining tasks to schedule in this range.';
    return { text: [summary, ...explanations, missed.length > 3 ? (missed.length - 3) + ' more task dates need review in Calendar.' : '',
      !external.complete ? 'Some connected calendars could not be checked.' : ''].filter(Boolean).join('\n\n'),
      slots, alreadySaved, provisional: !external.complete, href: '/calendar' };
  }
  const task = findTask(planning.tasks, query.task);
  if (!task) return empty('I couldn’t match “' + query.task + '” to one task. Use its name from Space, or add it in Settings.', '/tasks');
  const replacement = query.replacement_event_id ? combined.find(event => event.id === query.replacement_event_id) : null;
  if (query.replacement_event_id && (!replacement || replacement.read_only || !replacement.updated_at ||
      !['task', 'run'].includes(replacement.kind) ||
      !(String(replacement.task_series_id) === String(task.series_id) || task.titles.includes(replacement.task_title)))) {
    return empty('The scheduled task changed or cannot be edited. Check Calendar before moving it.', '/calendar');
  }
  const original = { ...planning.defaults, ...task.rule };
  const rule = { ...original, enabled: true };
  if (query.outdoor && (!task.updated_at || (!original.enabled && original.weather === 'any' && !original.daylight_only))) {
    Object.assign(rule, { weather: 'dry', daylight_only: true });
  }
  for (const [key, value] of Object.entries(query.constraints || {})) {
    if (value != null) rule[key] = value;
  }
  if (query.temporary && query.constraints?.weather === 'any' && query.constraints?.daylight_only === false) {
    rule.rain_preference = null;
  }
  if (query.duration_seconds != null && query.duration_seconds !== taskDurationSeconds(original)) {
    rule.duration_seconds = query.duration_seconds;
    rule.duration_minutes = Math.ceil(query.duration_seconds / 60);
  }
  const windowSeconds = ((rule.latest - rule.earliest + 1440) % 1440 || 1440) * 60;
  if (taskDurationSeconds(rule) > windowSeconds) return empty('The task takes longer than the allowed hours. Give me a wider window or a shorter duration.');
  if (rule.min_temperature_c > rule.max_temperature_c) return empty('The minimum temperature needs to be at or below the maximum. Give me an updated range.');
  if (!checking.length && !query.temporary) draft = {
    seriesId: task.series_id, title: task.title, rule, updatedAt: task.updated_at,
    changed: Object.keys(rule).some(key => rule[key] !== original[key]), enabling: !original.enabled,
    summary: describeRules(rule),
  };
  let forecast = null;
  if (needsWeather(rule) && city) {
    try { forecast = readForecast(await requestWeatherForecast(city)); }
    catch { /* The task may already be done, booked, or blocked by a deadline. */ }
  }
  const input = { task: { ...task, rule }, days, events: combined.filter(event => event.id !== replacement?.id),
    records: records.days, timeZone, now: Date.now() / 1000, checking };
  const plans = taskSuggestions(forecast, input);
  let slots = plans.flatMap(plan => [...plan.slots].sort((a, b) => a.rank - b.rank)
    .slice(0, days.length === 1 ? 3 : 1));
  // A newly higher ranked time should not invalidate a still-viable booking.
  if (checking.length) slots = plans.flatMap(plan => plan.matches);
  if (replacement) slots = slots.filter(slot => slot.start !== Date.parse(replacement.starts_at) / 1000)
    .map(slot => ({ ...slot, replacement: { event_id: replacement.id, title: replacement.title,
      day: dayKeyFor(timeZone)(Date.parse(replacement.starts_at) / 1000), version: replacement.updated_at,
      source: replacement.source || null, calendar_label: replacement.calendar_label || null, has_guests: !!replacement.has_guests } }));
  const missed = plans.filter(plan => !plan.slots.length);
  const outdoor = query.outdoor || rule.weather !== 'any' || rule.rain_preference;
  const allowIndoor = !query.outdoor_only && !replacement && outdoor && rule.indoor_fallback !== false;
  const reasons = missed.slice(0, 3).map(plan => explainDay(plan, { ...task, rule }, timeZone, today, city,
    external.complete, allowIndoor));
  if (missed.length > 3) reasons.push((missed.length - 3) + ' other dates have no available time.');
  if (!external.complete) reasons.push('Some connected calendars couldn’t sync. Availability is unconfirmed.');
  if (!slots.length) {
    const result = empty(reasons.join('\n\n') || 'I couldn’t find a different time for this booking.', '/calendar');
    const blocked = plans[0]?.blocked;
    if (days.length === 1 && outdoor && !replacement && !checking.length && external.complete && blocked && !blocked.unknown) {
      // A lookahead is information only. A request for today never books tomorrow.
      const next = await planTask({ ...query, start: shiftDay(days[0], 1), days: 6, temporary: true }, timeZone)
        .catch(() => null);
      const slot = next?.slots[0];
      if (slot && !next.provisional) {
        const when = new Intl.DateTimeFormat([], { timeZone, weekday: 'short', month: 'short', day: 'numeric',
          hour: 'numeric', minute: '2-digit' }).format(slot.start * 1000);
        const condition = slot.rainOption === 'jacket' ? ' in light rain with a jacket' : slot.rainOption ? ' in light rain' : '';
        const preview = 'The next outdoor option is ' + when + condition + '.';
        const [why, indoor] = result.text.split(' If you can do it indoors, ');
        result.text = [why.replace(' Would you like to check another day?', ''), preview,
          indoor ? 'If you can do it indoors, ' + indoor : ''].filter(Boolean).join(' ');
      }
    }
    if (days.length === 1 && allowIndoor && external.complete && blocked?.free && !blocked.unknown && !blocked.withoutBuffer) {
      result.indoor = { ...blocked.free, day: days[0], taskTitle: task.title, taskSeriesId: task.series_id, rain: null, indoor: true };
    }
    return result;
  }
  const indoor = query.temporary && query.constraints?.weather === 'any' && query.constraints?.daylight_only === false &&
    needsWeather(original);
  if (indoor) slots = slots.map(slot => ({ ...slot, indoor: true }));
  const length = durationLabel(slots[0].end - slots[0].start);
  const result = (replacement ? 'Suggested alternatives for moving ' + replacement.title + '. ' : '') + 'Here ' + (slots.length === 1 ? 'is a time' : 'are times') + ' for ' + task.title +
    ' (' + length + ')' + (needsWeather(rule) ? ' using the forecast for ' + city.name : indoor ? ' indoors, using your usual hours' : '') + '.';
  const best = slots.find(slot => slot.rank === 1);
  const advice = best?.rainOption === 'jacket' ? 'Light rain is possible. Bring a jacket.' :
    best?.rainOption === 'light' ? 'Light rain is possible in the best available window.' : '';
  return { text: [...reasons, result, advice].filter(Boolean).join('\n\n'), slots, draft, alreadySaved, provisional: !external.complete };
}
