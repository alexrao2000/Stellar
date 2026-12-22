/* Weather bands align the forecast's absolute hourly intervals with calendar
   dates. Precipitation codes and probabilities refer to the preceding hour;
   cloud codes describe the instant. Missing intervals stay visibly neutral. */
import { daylightAt } from './weather-model.js?v=4';
import { localParts, shiftDay, zonedTime } from './calendar-model.js?v=6';

export const conditions = {
  sun: { label: 'Sunny', icon: '☀︎', color: '#e4c18a' },
  partly: { label: 'Partly Cloudy', icon: '⛅︎', color: '#d5c3a2' },
  cloud: { label: 'Cloudy', icon: '☁︎', color: '#b2c2d7' },
  night: { label: 'Night', icon: '☾', color: '#a5a5e4' },
  rain: { label: 'Rain', icon: '☂︎', color: '#75c1d8' },
  rainLikely: { label: 'Rain Likely', icon: '☂︎', color: '#83accc' },
  snow: { label: 'Snow', icon: '❄︎', color: '#c8e4eb' },
  storm: { label: 'Thunderstorms', icon: 'ϟ', color: '#d3a8e4' },
};

function condition(previous, next, daylight) {
  if (!Number.isFinite(next.code) || !Number.isFinite(previous.code) || !Number.isFinite(next.rain)) return null;
  if (next.code >= 95) return 'storm';
  if ((next.code >= 71 && next.code <= 77) || (next.code >= 85 && next.code <= 86)) return 'snow';
  if (next.code >= 51 || next.precipitation > .1) return 'rain';
  if (next.rain >= 50) return 'rainLikely';
  const cloudCode = previous.code < 51 ? previous.code : next.code;
  if (cloudCode >= 3) return 'cloud';
  if (!daylight) return 'night';
  return cloudCode === 2 ? 'partly' : 'sun';
}

export function forecastSlices(forecast, start, end) {
  if (!forecast || end <= start) return [];
  const segments = [];
  for (let index = 1; index < forecast.hours.length; index++) {
    const previous = forecast.hours[index - 1], next = forecast.hours[index];
    if (next.time - previous.time !== 3600 || next.time <= start || previous.time >= end) continue;
    const first = Math.max(start, previous.time), last = Math.min(end, next.time);
    const boundaries = [first, last];
    for (const day of forecast.days) {
      for (const edge of [day.sunrise, day.sunset]) if (edge > first && edge < last) boundaries.push(edge);
    }
    boundaries.sort((a, b) => a - b);
    for (let i = 1; i < boundaries.length; i++) {
      const a = boundaries[i - 1], b = boundaries[i];
      const kind = condition(previous, next, daylightAt(forecast, (a + b) / 2).daylight);
      if (!kind) continue;
      segments.push({ start: a, end: b, kind, rain: next.rain,
        temperature: previous.temperature + (next.temperature - previous.temperature) * (a - previous.time) / 3600,
        low: Math.min(previous.temperature, next.temperature), high: Math.max(previous.temperature, next.temperature) });
    }
  }
  return segments;
}

export function timelineWeather(forecast, day, timeZone) {
  const first = zonedTime(day, 0, timeZone), last = zonedTime(shiftDay(day, 1), 0, timeZone);
  if (first == null || last == null) return [];
  const bands = [];
  for (const slice of forecastSlices(forecast, first, last)) {
    const start = localParts(slice.start, timeZone).minutes;
    // The existing calendar uses wall-clock positions. Keep the forecast aligned
    // with displayed hours even across a skipped/repeated hour.
    const end = Math.min(1440, start + (slice.end - slice.start) / 60);
    const previous = bands.at(-1);
    if (previous?.kind === slice.kind && previous.endMinute === start) {
      previous.endMinute = end;
      previous.end = slice.end;
      previous.rain = Math.max(previous.rain, slice.rain);
      previous.low = Math.min(previous.low, slice.low);
      previous.high = Math.max(previous.high, slice.high);
      previous.samples.push({ ...slice, minute: start });
    } else bands.push({ ...slice, startMinute: start, endMinute: end, samples: [{ ...slice, minute: start }] });
  }
  return bands;
}

export function weatherSummary(slices, start, end) {
  if (!slices.length || end <= start) return null;
  const labels = [];
  for (const slice of slices) {
    const label = conditions[slice.kind].label;
    if (labels.at(-1) !== label) labels.push(label);
  }
  const known = slices.reduce((sum, slice) => sum + slice.end - slice.start, 0);
  const rain = Math.max(...slices.map(slice => slice.rain));
  const low = Math.min(...slices.map(slice => slice.low)), high = Math.max(...slices.map(slice => slice.high));
  const fahrenheit = c => Math.round(c * 9 / 5 + 32);
  const temperature = Number.isFinite(low) && Number.isFinite(high)
    ? (fahrenheit(low) === fahrenheit(high) ? fahrenheit(low) + '°F' : fahrenheit(low) + '–' + fahrenheit(high) + '°F') : '';
  const stops = [], wash = [];
  let cursor = start;
  const percent = point => ((point - start) / (end - start) * 100).toFixed(2) + '%';
  const add = (color, a, b) => {
    const positions = ' ' + percent(a) + ' ' + percent(b);
    stops.push(color + positions);
    wash.push('color-mix(in srgb,' + color + ' 19%,transparent)' + positions);
  };
  for (const slice of slices) {
    if (slice.start > cursor) add('transparent', cursor, slice.start);
    add(conditions[slice.kind].color, slice.start, slice.end);
    cursor = slice.end;
  }
  if (cursor < end) add('transparent', cursor, end);
  return { labels, rain, temperature, partial: known < end - start,
    gradient: 'linear-gradient(to bottom, ' + stops.join(', ') + ')',
    wash: 'linear-gradient(to bottom, ' + wash.join(', ') + ')',
    description: [labels.join(' → '), temperature,  (slices.length > 1 ? 'Up to ' : '') + rain + '% rain chance', known < end - start ? 'Partial forecast' : ''].filter(Boolean).join(' · ') };
}
