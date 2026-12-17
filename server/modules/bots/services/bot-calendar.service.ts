import { AppError } from '@/shared/index.js';

/** Validate the browser's wall-clock schedule before the bot dispatcher stores it. */
export function calendarSchedule(input: Record<string, unknown>) {
  const { time, zone, days } = input;
  if (typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) &&
    typeof zone === 'string' && zone.length < 100 && Array.isArray(days) &&
    days.length && days.length <= 7 && days.every((n) => Number.isInteger(n) && n >= 0 && n <= 6)) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
      return JSON.stringify({ time, zone, days });
    } catch { /* reject unknown time zones below */ }
  }
  throw new AppError('Check the time, days and time zone.', { statusCode: 400, code: 'INVALID_CALENDAR' });
}

// The dispatcher and Home preview must agree across time-zone transitions.
export { nextCalendarRun } from '../../../../shared/botCalendar.js';
