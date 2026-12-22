import type { Proposal, RuleDraft, Slot } from './types';

export function makeLabels(timeZone: string) {
  const dateTime = new Intl.DateTimeFormat([], { timeZone, dateStyle: 'medium', timeStyle: 'short' });
  const slotDay = new Intl.DateTimeFormat([], { timeZone, weekday: 'short', month: 'short', day: 'numeric' });
  const slotWeekday = new Intl.DateTimeFormat([], { timeZone, weekday: 'short' });
  const slotDate = new Intl.DateTimeFormat([], { timeZone, month: 'short', day: 'numeric' });
  const temperature = new Intl.NumberFormat([], { maximumFractionDigits: 1 });
  const slotTime = new Intl.DateTimeFormat([], { timeZone, hour: 'numeric', minute: '2-digit' });
  const slotSeconds = new Intl.DateTimeFormat([], { timeZone, hour: 'numeric', minute: '2-digit', second: '2-digit' });

  function times(slot: Slot) {
    const start = new Date(slot.start * 1000), end = new Date(slot.end * 1000);
    const format = slot.start % 60 || slot.end % 60 ? slotSeconds : slotTime;
    return slotDay.format(start) === slotDay.format(end)
      ? format.formatRange(start, end)
      : format.format(start) + ' – ' + format.format(end) + ' ' + slotDay.format(end);
  }

  function ruleDetails(draft: RuleDraft) {
    const { min_temperature_c: min, max_temperature_c: max } = draft.rule;
    return draft.summary.map(detail => detail.startsWith('Feels like ')
      ? 'Feels like ' + temperature.format(min) + '–' + temperature.format(max) + ' °C'
      : detail);
  }

  function deadline(minutes: number) {
    return String(Math.floor(minutes / 60) % 24).padStart(2, '0') + ':' +
      String(minutes % 60).padStart(2, '0') + (minutes >= 1440 ? ' next day' : '');
  }

  function describe(action: Proposal) {
    switch (action.kind) {
      case 'daily_task': {
        const day = action.starts_on ? '; starts ' + action.starts_on : '';
        const due = action.deadline_minutes == null ? '' : ' · due ' + deadline(action.deadline_minutes);
        return 'Add ' + (action.optional ? 'optional ' : '') + 'daily task · ' + action.title + day + due;
      }
      case 'report':
        return 'Set ' + action.title + ' to ' +
          ({ done: 'Done', incomplete: 'Incomplete', unreported: 'Unreported', unknown: 'Don’t Know' })[action.state] + ' · ' + action.day;
      case 'reserve':
        return 'Reserve ' + action.title + ' · ' + dateTime.formatRange(new Date(action.starts_at), new Date(action.ends_at));
      case 'weight':
        return 'Record weight · ' + action.lbs + ' lb · ' + action.day;
      case 'wake':
        return 'Record wake-up time · ' + action.time + ' · ' + action.day;
      case 'star_create':
        return 'Create star · ' + action.title + (action.notes ? ' · About: ' + action.notes : '') +
          (action.remind_at ? ' · Remind ' + dateTime.format(new Date(action.remind_at)) : ' · Remind in 24 hours');
      case 'star_rename':
        return 'Rename star · ' + action.title + ' → ' + action.new_title;
      case 'star_note':
        return 'Set description · ' + action.title + ' · ' + (action.notes || 'Clear description');
      case 'star_resolve':
        return (action.done ? 'Resolve star · ' : 'Reopen star · ') + action.title;
      case 'star_reminder':
        return action.at ? 'Remind about ' + action.title + ' · ' + dateTime.format(new Date(action.at)) :
          'Cancel reminder · ' + action.title;
      case 'star_link':
        return (action.linked ? 'Add dependency · ' : 'Remove dependency · ') + action.before_title + ' → ' + action.after_title;
      case 'task_edit': {
        const changes = action.changes;
        const details = [
          changes.title === undefined ? '' : 'rename to ' + changes.title,
          changes.optional === undefined ? '' : changes.optional ? 'optional' : 'required',
          changes.deadline_minutes === undefined ? '' : changes.deadline_minutes === null ? 'remove deadline' : 'due ' + deadline(changes.deadline_minutes)
        ].filter(Boolean);
        return 'Edit daily task · ' + action.title + ' · ' + details.join(' · ') + ' · from ' + (action.from_day || 'today');
      }
      case 'task_stop':
        return 'Stop daily task · ' + action.title + ' · last day ' + action.last_day;
      case 'task_resume':
        return 'Resume daily task · ' + action.title;
      default:
        return 'Review task change';
    }
  }

  return {
    describe, ruleDetails, times,
    weekday: (date: Date) => slotWeekday.format(date),
    date: (date: Date) => slotDate.format(date),
    slot: (slot: Slot) => slotDay.format(slot.start * 1000) + ' · ' + times(slot),
  };
}
