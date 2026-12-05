/* Chat uses the same slot calculations as Calendar and reads only through Stellar. */
import { shiftDay, taskSuggestions, durationLabel } from './calendar-model.js?v=5';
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

export async function planTask(query, timeZone, checking = null) {
  const now = Date.now() / 1000;
  const today = dayKeyFor(timeZone)(now);
  const start = query.start || today;
  const end = shiftDay(start, query.days - 1);
  const empty = (text, href) => ({ text, slots: [], ...(href && { href }) });
  if (end < today) return empty('That date has passed. Ask for a future time.');
  const days = Array.from({ length: query.days }, (_, i) => shiftDay(start, i)).filter(day => day >= today);
  const span = { start: days[0], end };
  const eventSpan = { start: shiftDay(span.start, -1), end: shiftDay(end, 1) };
  const city = weatherCity();
  const [planning, records, local, external] = await Promise.all([
    read('/api/calendar/task-planning'), read('/api/range', span), read('/api/calendar/events', eventSpan),
    read('/api/calendar/external-events', eventSpan).catch(() => ({ events: [], complete: false })),
  ]);
  if (checking && local.events.some(event => event.id === checking.id &&
      Date.parse(event.starts_at) === checking.start * 1000 && Date.parse(event.ends_at) === checking.end * 1000)) {
    return { alreadySaved: true };
  }
  const task = findTask(planning.tasks, query.task);
  if (!task) return empty('I couldn’t match “' + query.task + '” to one task. Use its name from Space, or add it in Settings.', '/tasks');
  if (!task.rule.enabled) return empty('Planning is off for ' + task.title + '. Turn it on under Settings → Tasks → Plan to find times.', '/tasks');
  const rule = { ...task.rule };
  if (query.duration_seconds != null) rule.duration_seconds = query.duration_seconds;
  if (query.outdoor && !task.updated_at) Object.assign(rule, { weather: 'dry', daylight_only: true });
  const needsWeather = rule.weather !== 'any' || rule.daylight_only;
  if (needsWeather && !city) return empty('Choose a weather city in Calendar so I can find a time for ' + task.title + '.', '/calendar');
  let forecast = null;
  if (needsWeather) {
    try { forecast = readForecast(await requestWeatherForecast(city)); }
    catch { return empty('The forecast for ' + city.name + ' couldn’t load. Try again before choosing a time for ' + task.title + '.', '/calendar'); }
  }
  const plans = taskSuggestions(forecast, { task: { ...task, rule }, days, events: [...local.events, ...external.events],
    records: records.days, timeZone, now: Date.now() / 1000 });
  const slots = plans.flatMap(plan => [...plan.slots].sort((a, b) => a.rank - b.rank)
    .slice(0, days.length === 1 ? 3 : 1));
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
  const result = todayText + 'Here ' + (slots.length === 1 ? 'is a time' : 'are times') + ' for ' + task.title +
    ' (' + length + ')' + (needsWeather ? ' using the forecast for ' + city.name : '') + '.';
  return { text: result, slots, provisional: !external.complete };
}
