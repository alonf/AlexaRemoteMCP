export type ReminderWeekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';
export type ReminderRepeat =
  | { pattern: 'daily' }
  | { pattern: 'weekdays' }
  | { pattern: 'weekly'; weekdays: readonly ReminderWeekday[] };
export type NormalizedReminderRepeat =
  | { state: 'none' }
  | { state: 'unknown' }
  | { state: 'recognized'; pattern: 'daily' | 'weekdays' | 'weekly'; weekdays?: ReminderWeekday[]; startDate: string; localTime: string };

const weekdayOrder: ReminderWeekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const weekdaySet = new Set<string>(weekdayOrder);
const isReminderWeekday = (weekday: unknown): weekday is ReminderWeekday =>
  typeof weekday === 'string' && weekdaySet.has(weekday);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const weekdaysByIndex: ReminderWeekday[] = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function reminderLocalParts(timestamp: number, timeZone: string): {
  date: string;
  time: string;
  weekday: ReminderWeekday;
} | undefined {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timeZone.length === 0 || timeZone.length > 128) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(timestamp));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value;
    const year = part('year'); const month = part('month'); const day = part('day');
    const hour = part('hour'); const minute = part('minute'); const second = part('second');
    const weekday = part('weekday')?.toLowerCase();
    if (!year || !month || !day || !hour || !minute || !second || !weekday) return undefined;
    const weekdayCode = weekday === 'mon' ? 'MO' : weekday === 'tue' ? 'TU' : weekday === 'wed' ? 'WE'
      : weekday === 'thu' ? 'TH' : weekday === 'fri' ? 'FR' : weekday === 'sat' ? 'SA' : weekday === 'sun' ? 'SU' : undefined;
    if (!weekdayCode) return undefined;
    return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}:${second}.000`, weekday: weekdayCode };
  } catch {
    return undefined;
  }
}

export function normalizeReminderRepeat(value: unknown, startWeekday: ReminderWeekday): ReminderRepeat | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (input.pattern === 'daily' && Object.keys(input).length === 1) return { pattern: 'daily' };
  if (input.pattern === 'weekdays' && Object.keys(input).length === 1) {
    return startWeekday === 'SA' || startWeekday === 'SU' ? undefined : { pattern: 'weekdays' };
  }
  if (input.pattern !== 'weekly' || Object.keys(input).length !== 2 || !Array.isArray(input.weekdays)
    || input.weekdays.length < 1 || input.weekdays.length > 7
    || input.weekdays.some((weekday) => !isReminderWeekday(weekday))) {
    return undefined;
  }
  const weekdays = input.weekdays.filter(isReminderWeekday);
  if (new Set(weekdays).size !== weekdays.length || !weekdays.includes(startWeekday)) return undefined;
  return { pattern: 'weekly', weekdays: [...weekdays].sort((a, b) => weekdayOrder.indexOf(a) - weekdayOrder.indexOf(b)) };
}

export function normalizeNativeReminderRepeat(item: Record<string, unknown>): NormalizedReminderRepeat {
  const ruleValue = item.rRuleData;
  const hasRule = ruleValue !== undefined && ruleValue !== null;
  if (item.isRecurring === false && !hasRule && (item.recurringPattern === undefined || item.recurringPattern === null)) {
    return { state: 'none' };
  }
  if (item.isRecurring !== true || !isRecord(ruleValue) || !validTimeZone(item.timeZoneId)
    || (item.recurringPattern !== undefined && item.recurringPattern !== null)) return { state: 'unknown' };

  const date = ruleValue.recurStartDate;
  const localTime = ruleValue.notificationTimes;
  const startTime = ruleValue.recurStartTime;
  const intervals = ruleValue.intervals;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !Number.isSafeInteger(Date.parse(`${date}T00:00:00.000Z`))
    || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date
    || startTime !== '00:00:00.000'
    || !Array.isArray(localTime) || localTime.length !== 1 || typeof localTime[0] !== 'string'
    || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.000$/.test(localTime[0])
    || !Array.isArray(intervals) || intervals.length !== 1 || intervals[0] !== 1
    || ruleValue.flexibleRecurringPatternType !== 'EVERY_X_WEEKS'
    || (item.originalDate !== undefined && item.originalDate !== date)
    || (item.originalTime !== undefined && item.originalTime !== localTime[0])) return { state: 'unknown' };

  const startWeekday = weekdaysByIndex[new Date(`${date}T00:00:00.000Z`).getUTCDay()];
  if (!startWeekday) return { state: 'unknown' };
  if (ruleValue.frequency === 'DAILY') {
    if (ruleValue.byWeekDays !== undefined
      && (!Array.isArray(ruleValue.byWeekDays) || ruleValue.byWeekDays.length !== 0)) return { state: 'unknown' };
    return { state: 'recognized', pattern: 'daily', startDate: date, localTime: localTime[0] };
  }
  if (ruleValue.frequency !== 'WEEKLY' || !Array.isArray(ruleValue.byWeekDays) || ruleValue.byWeekDays.length < 1
    || ruleValue.byWeekDays.length > 7 || ruleValue.byWeekDays.some((day) => !isReminderWeekday(day))) return { state: 'unknown' };
  const weekdays = ruleValue.byWeekDays.filter(isReminderWeekday);
  if (new Set(weekdays).size !== weekdays.length || !weekdays.includes(startWeekday)) return { state: 'unknown' };
  const canonicalWeekdays = [...weekdays].sort((a, b) => weekdayOrder.indexOf(a) - weekdayOrder.indexOf(b));
  if (canonicalWeekdays.length === 5 && canonicalWeekdays.every((day, index) => day === weekdayOrder[index])) {
    return { state: 'recognized', pattern: 'weekdays', startDate: date, localTime: localTime[0] };
  }
  return { state: 'recognized', pattern: 'weekly', weekdays: canonicalWeekdays, startDate: date, localTime: localTime[0] };
}

const boundedJson = (value: unknown, depth: number, budget: { left: number }): unknown => {
  if (--budget.left < 0 || depth > 4) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.slice(0, 64);
  if (Array.isArray(value)) return value.slice(0, 16).map((entry) => boundedJson(entry, depth + 1, budget)).filter((entry) => entry !== undefined);
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 24)) {
    const bounded = boundedJson(entry, depth + 1, budget);
    if (bounded !== undefined) out[key.slice(0, 48)] = bounded;
  }
  return out;
};

// Only the recurrence-related source fields, size-bounded, so a caller can interpret rules the parser does not recognize.
export function reminderRecurrenceSource(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const present = item.isRecurring === true || (item.rRuleData !== undefined && item.rRuleData !== null)
    || (item.recurringPattern !== undefined && item.recurringPattern !== null);
  if (!present) return undefined;
  const budget = { left: 200 };
  const out: Record<string, unknown> = {};
  for (const key of ['isRecurring', 'recurringPattern', 'rRuleData', 'originalDate', 'originalTime', 'alarmTime', 'timeZoneId']) {
    const bounded = boundedJson(item[key], 0, budget);
    if (bounded !== undefined) out[key] = bounded;
  }
  return out;
}

export function reminderInstant(value: string, timeZone: string): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || timeZone.length === 0 || timeZone.length > 128) return undefined;
  const instant = Date.parse(value);
  if (!Number.isSafeInteger(instant) || instant <= 0) return undefined;
  const local = reminderLocalParts(instant, timeZone);
  return local && `${local.date}T${local.time.slice(0, 8)}` === `${match[1]}T${match[2]}` ? instant : undefined;
}
