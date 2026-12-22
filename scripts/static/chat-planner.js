/* Chat uses the same slot calculations as Calendar and reads only through Stellar.
   A plan can name its own place; otherwise it uses the weather city saved in Calendar. */
import { shiftDay, taskSuggestions, taskAgendaSuggestions, addReplacementSuggestions, durationLabel, taskDurationSeconds } from './calendar-model.js?v=6';
import { dayKeyFor, readForecast } from './weather-model.js?v=4';
import { requestWeatherForecast } from './weather-background.js?v=2';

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
  const details = [durationLabel(taskDurationSeconds(rule)), hours, weather];
  if (rule.daylight_only) details.push('Daylight only');
  if (rule.buffer_minutes) details.push(rule.buffer_minutes + ' min calendar buffer');
  if (rule.weather !== 'any') details.push(
    '≤' + rule.max_rain_percent + '% rain chance',
    '≤' + rule.max_wind_kph + ' km/h wind gusts',
    'Feels like ' + rule.min_temperature_c + '–' + rule.max_temperature_c + '°C',
  );
  return details;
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
    const missed = plans.flatMap(plan => plan.missed || []);
    return { text: slots.length + ' compatible task times' + (missed.length ? '. Could not fit: ' + [...new Set(missed)].join(', ') : '.') +
      (!external.complete ? ' Some connected calendars could not be checked.' : ''),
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
  if (query.duration_seconds != null && query.duration_seconds !== taskDurationSeconds(original)) {
    rule.duration_seconds = query.duration_seconds;
    rule.duration_minutes = Math.ceil(query.duration_seconds / 60);
  }
  const windowSeconds = ((rule.latest - rule.earliest + 1440) % 1440 || 1440) * 60;
  if (taskDurationSeconds(rule) > windowSeconds) return empty('The task takes longer than the allowed hours. Give me a wider window or a shorter duration.');
  if (rule.min_temperature_c > rule.max_temperature_c) return empty('The minimum temperature needs to be at or below the maximum. Give me an updated range.');
  if (!checking.length) draft = {
    seriesId: task.series_id, title: task.title, rule, updatedAt: task.updated_at,
    changed: Object.keys(rule).some(key => rule[key] !== original[key]), enabling: !original.enabled,
    summary: describeRules(rule),
  };
  const needsWeather = rule.weather !== 'any' || rule.daylight_only;
  if (needsWeather && !city) return empty('Choose a weather city in Calendar so I can find a time for ' + task.title + '.', '/calendar');
  let forecast = null;
  if (needsWeather) {
    try { forecast = readForecast(await requestWeatherForecast(city)); }
    catch { return empty('The forecast for ' + city.name + ' couldn’t load. Try again before choosing a time for ' + task.title + '.', '/calendar'); }
  }
  const plans = taskSuggestions(forecast, { task: { ...task, rule }, days, events: combined.filter(event => event.id !== replacement?.id),
    records: records.days, timeZone, now: Date.now() / 1000 });
  let slots = plans.flatMap(plan => [...plan.slots].sort((a, b) => a.rank - b.rank)
    .slice(0, days.length === 1 ? 3 : 1));
  if (replacement) slots = slots.filter(slot => slot.start !== Date.parse(replacement.starts_at) / 1000)
    .map(slot => ({ ...slot, replacement: { event_id: replacement.id, title: replacement.title,
      day: dayKeyFor(timeZone)(Date.parse(replacement.starts_at) / 1000), version: replacement.updated_at,
      source: replacement.source || null, calendar_label: replacement.calendar_label || null, has_guests: !!replacement.has_guests } }));
  const todayPlan = plans.find(plan => plan.day === today);
  const todayText = todayPlan?.reason === 'Task recorded' ? task.title + ' is already recorded today. ' :
    todayPlan?.reason === 'Task scheduled' ? task.title + ' is already booked today. ' : '';
  if (!slots.length) {
    const reason = plans.every(plan => plan.reason === 'Task recorded' || plan.reason === 'Task scheduled')
      ? 'It’s recorded or booked on all days checked.' : 'I couldn’t find a free time that fits the task’s ' +
        (needsWeather ? 'hours and forecast.' : 'allowed hours.');
    return empty(todayText + reason + (external.complete ? '' : ' Some connected calendars couldn’t sync.'), '/calendar');
  }
  const length = durationLabel(slots[0].end - slots[0].start);
  const result = (replacement ? 'Suggested alternatives for moving ' + replacement.title + '. ' : '') + todayText + 'Here ' + (slots.length === 1 ? 'is a time' : 'are times') + ' for ' + task.title +
    ' (' + length + ')' + (needsWeather ? ' using the forecast for ' + city.name : '') + '.';
  return { text: result, slots, draft, alreadySaved, provisional: !external.complete };
}
