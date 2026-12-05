import { getWorkshopTimezone, zonedStartOfDay } from './workshopTime.js';

const COMPONENTS = { dateYear: [100, 9998], dateMonth: [1, 12], dateDay: [1, 31] };
const formatters = new Map();

export function parseDateComponents(query = {}) {
  const filters = {};
  for (const [key, [min, max]] of Object.entries(COMPONENTS)) {
    if (!Object.hasOwn(query, key)) continue;
    const value = query[key];
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
      return { error: `${key} must be a single integer between ${min} and ${max}.` };
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min || number > max) {
      return { error: `${key} must be a single integer between ${min} and ${max}.` };
    }
    filters[key] = number;
  }
  return { filters };
}

export function hasDateComponents(filters = {}) {
  return Object.keys(COMPONENTS).some((key) => filters[key] != null);
}

export function impossibleDateComponents({ dateYear, dateMonth, dateDay }) {
  if (!dateMonth || !dateDay) return false;
  const leap = dateYear == null || (dateYear % 4 === 0 && (dateYear % 100 !== 0 || dateYear % 400 === 0));
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return dateDay > days[dateMonth - 1];
}

export function dateComponentRange(filters, timeZone = getWorkshopTimezone()) {
  const { dateYear, dateMonth, dateDay } = filters;
  if (!dateYear || impossibleDateComponents(filters)) return null;
  const month = dateMonth || 1;
  const day = dateMonth && dateDay ? dateDay : 1;
  const start = zonedStartOfDay(dateYear, month, day, timeZone);
  const end = dateMonth && dateDay
    ? zonedStartOfDay(dateYear, month, day + 1, timeZone)
    : dateMonth
      ? zonedStartOfDay(dateYear, month + 1, 1, timeZone)
      : zonedStartOfDay(dateYear + 1, 1, 1, timeZone);
  return { gte: start, lt: end };
}

export function createDateComponentMatcher(filters, timeZone = getWorkshopTimezone()) {
  if (!hasDateComponents(filters)) return () => true;
  if (impossibleDateComponents(filters)) return () => false;
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
    }));
  }
  const formatter = formatters.get(timeZone);
  return (value) => {
    if (!value) return false;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value: part }) => [type, Number(part)]));
    return (filters.dateYear == null || parts.year === filters.dateYear)
      && (filters.dateMonth == null || parts.month === filters.dateMonth)
      && (filters.dateDay == null || parts.day === filters.dateDay);
  };
}
