/**
 * Statutory Clock Engine: deterministic date-only business-day arithmetic on
 * YYYY-MM-DD strings mapped to UTC epoch-day integers. No host time zone is used.
 */
import type { CaseStatus, ClockSnapshot, ClockStatus, HoldInterval, StatutoryExtension } from './types';
import { DomainError, isSealedStatus } from './types';

const MS_PER_DAY = 86_400_000;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Upper bound on any day-by-day walk (about ten years). */
export const MAX_WALK_DAYS = 3_660;
export const MIN_BUSINESS_DAYS = 1;
export const MAX_BUSINESS_DAYS = 60;
export const DUE_SOON_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// Date primitives
// ---------------------------------------------------------------------------

/** Parses a strict YYYY-MM-DD string to a UTC epoch-day integer. */
export function parseIsoDate(date: string): number {
  if (typeof date !== 'string') {
    throw new DomainError('INVALID_DATE', 'Date must be a YYYY-MM-DD string');
  }
  const m = ISO_DATE_PATTERN.exec(date);
  if (m === null) {
    throw new DomainError('INVALID_DATE', `Malformed date: ${date}`, { date });
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new DomainError('INVALID_DATE', `Impossible date: ${date}`, { date });
  }
  const ms = Date.UTC(year, month - 1, day);
  const epochDay = Math.floor(ms / MS_PER_DAY);
  if (formatEpochDay(epochDay) !== date) {
    throw new DomainError('INVALID_DATE', `Impossible date: ${date}`, { date });
  }
  return epochDay;
}

export function formatEpochDay(epochDay: number): string {
  const d = new Date(epochDay * MS_PER_DAY);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

export function addDays(date: string, days: number): string {
  if (!Number.isInteger(days)) {
    throw new DomainError('INVALID_ARGUMENT', 'days must be an integer');
  }
  return formatEpochDay(parseIsoDate(date) + days);
}

/** 0 = Sunday … 6 = Saturday. */
export function dayOfWeekUtc(date: string): number {
  return epochDayOfWeek(parseIsoDate(date));
}

function epochDayOfWeek(epochDay: number): number {
  // The Unix epoch day 0 fell on a Thursday (weekday index 4).
  return (((epochDay + 4) % 7) + 7) % 7;
}

export function compareIsoDates(a: string, b: string): number {
  const da = parseIsoDate(a);
  const db = parseIsoDate(b);
  return da < db ? -1 : da > db ? 1 : 0;
}

function yearOfEpochDay(epochDay: number): number {
  return new Date(epochDay * MS_PER_DAY).getUTCFullYear();
}

// ---------------------------------------------------------------------------
// U.S. federal holidays (5 U.S.C. § 6103(a)), observed dates
// ---------------------------------------------------------------------------

function utcEpochDay(year: number, monthIndex: number, day: number): number {
  return Math.floor(Date.UTC(year, monthIndex, day) / MS_PER_DAY);
}

/** nth (1-based) occurrence of a weekday in a month. */
function nthWeekday(year: number, monthIndex: number, weekday: number, n: number): number {
  const first = utcEpochDay(year, monthIndex, 1);
  const offset = (weekday - epochDayOfWeek(first) + 7) % 7;
  return first + offset + (n - 1) * 7;
}

function lastWeekday(year: number, monthIndex: number, weekday: number): number {
  const last = utcEpochDay(year, monthIndex + 1, 0);
  const offset = (epochDayOfWeek(last) - weekday + 7) % 7;
  return last - offset;
}

/** Saturday → preceding Friday, Sunday → following Monday. */
function observed(epochDay: number): number {
  const dow = epochDayOfWeek(epochDay);
  if (dow === 6) return epochDay - 1;
  if (dow === 0) return epochDay + 1;
  return epochDay;
}

/**
 * Observed dates of the federal holidays whose nominal date falls in `year`.
 * A Saturday New Year's Day is observed on Dec 31 of the previous year, so the
 * result can contain a date outside `year`.
 */
export function generateUsFederalHolidays(year: number): string[] {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new DomainError('INVALID_ARGUMENT', 'year must be an integer between 1 and 9999');
  }
  const days: number[] = [
    observed(utcEpochDay(year, 0, 1)), // New Year's Day
    nthWeekday(year, 0, 1, 3), // Birthday of Martin Luther King, Jr.
    nthWeekday(year, 1, 1, 3), // Washington's Birthday
    lastWeekday(year, 4, 1), // Memorial Day
    observed(utcEpochDay(year, 6, 4)), // Independence Day
    nthWeekday(year, 8, 1, 1), // Labor Day
    nthWeekday(year, 9, 1, 2), // Columbus Day
    observed(utcEpochDay(year, 10, 11)), // Veterans Day
    nthWeekday(year, 10, 4, 4), // Thanksgiving Day
    observed(utcEpochDay(year, 11, 25)) // Christmas Day
  ];
  if (year >= 2021) {
    days.push(observed(utcEpochDay(year, 5, 19))); // Juneteenth National Independence Day
  }
  return days.sort((a, b) => a - b).map(formatEpochDay);
}

/**
 * Builds an invocation-local holiday predicate. Federal sets are memoized per
 * year inside the returned closure only; nothing is shared across calls.
 */
export function createHolidayChecker(useFederalHolidays: boolean, customHolidays: readonly string[]): (epochDay: number) => boolean {
  const custom = new Set<number>(customHolidays.map(parseIsoDate));
  const federalByYear = new Map<number, ReadonlySet<number>>();
  const federalFor = (year: number): ReadonlySet<number> => {
    let set = federalByYear.get(year);
    if (set === undefined) {
      set = new Set(generateUsFederalHolidays(year).map(parseIsoDate));
      federalByYear.set(year, set);
    }
    return set;
  };
  return (epochDay: number): boolean => {
    if (custom.has(epochDay)) return true;
    if (!useFederalHolidays) return false;
    const year = yearOfEpochDay(epochDay);
    return federalFor(year).has(epochDay) || (year < 9999 && federalFor(year + 1).has(epochDay));
  };
}

export function isHoliday(date: string, options: { useFederalHolidays: boolean; customHolidays?: readonly string[] }): boolean {
  return createHolidayChecker(options.useFederalHolidays, options.customHolidays ?? [])(parseIsoDate(date));
}

// ---------------------------------------------------------------------------
// Clock snapshot
// ---------------------------------------------------------------------------

export interface ClockInput {
  receivedOn: string;
  baseBusinessDays: number;
  useFederalHolidays: boolean;
  customHolidays: readonly string[];
  holds: readonly HoldInterval[];
  extensions: readonly StatutoryExtension[];
  asOfDate: string;
  caseStatus: CaseStatus;
}

function isBusinessDayCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= MIN_BUSINESS_DAYS && n <= MAX_BUSINESS_DAYS;
}

interface ParsedHold {
  start: number;
  resume: number | null;
}

function validateClockInput(input: ClockInput): { received: number; asOf: number; holds: ParsedHold[]; extensionDays: number } {
  const received = parseIsoDate(input.receivedOn);
  const asOf = parseIsoDate(input.asOfDate);
  if (!isBusinessDayCount(input.baseBusinessDays)) {
    throw new DomainError('INVALID_CLOCK_CONFIG', `baseBusinessDays must be an integer in ${MIN_BUSINESS_DAYS}..${MAX_BUSINESS_DAYS}`);
  }
  if (asOf < received) {
    throw new DomainError('INVALID_CLOCK_CONFIG', 'asOfDate must not be before receivedOn');
  }
  if (asOf - received > MAX_WALK_DAYS) {
    throw new DomainError('INVALID_CLOCK_CONFIG', `Clock window exceeds ${MAX_WALK_DAYS} days`);
  }

  let openHolds = 0;
  const holds = input.holds.map((h): ParsedHold => {
    const start = parseIsoDate(h.startedOn);
    if (h.resumedOn === null) {
      openHolds += 1;
      return { start, resume: null };
    }
    const resume = parseIsoDate(h.resumedOn);
    if (resume < start) {
      throw new DomainError('INVALID_HOLD', 'Hold resumedOn must not be before startedOn', { holdId: h.id });
    }
    return { start, resume };
  });
  if (openHolds > 1) {
    throw new DomainError('INVALID_HOLD', 'At most one hold may be open');
  }

  let extensionDays = 0;
  for (const ext of input.extensions) {
    if (!isBusinessDayCount(ext.addedBusinessDays)) {
      throw new DomainError('INVALID_EXTENSION', `addedBusinessDays must be an integer in ${MIN_BUSINESS_DAYS}..${MAX_BUSINESS_DAYS}`, {
        extensionId: ext.id
      });
    }
    extensionDays += ext.addedBusinessDays;
  }
  return { received, asOf, holds, extensionDays };
}

function deriveStatus(caseStatus: CaseStatus, hasOpenHold: boolean, remaining: number): ClockStatus {
  if (isSealedStatus(caseStatus)) return 'COMPLETED';
  if (hasOpenHold) return 'ON_HOLD';
  if (remaining < 0) return 'OVERDUE';
  if (remaining <= DUE_SOON_THRESHOLD) return 'DUE_SOON';
  return 'ON_TRACK';
}

export function computeClockSnapshot(input: ClockInput): ClockSnapshot {
  const { received, asOf, holds, extensionDays } = validateClockInput(input);
  const isHolidayDay = createHolidayChecker(input.useFederalHolidays, input.customHolidays);
  const isBusinessDay = (d: number): boolean => {
    const dow = epochDayOfWeek(d);
    return dow !== 0 && dow !== 6 && !isHolidayDay(d);
  };
  const isPaused = (d: number): boolean =>
    holds.some((h) => h.start <= d && (h.resume === null ? d <= asOf : d < h.resume));

  let businessDaysInWindow = 0;
  let pausedBusinessDays = 0;
  for (let d = received + 1; d <= asOf; d += 1) {
    if (!isBusinessDay(d)) continue;
    businessDaysInWindow += 1;
    if (isPaused(d)) pausedBusinessDays += 1;
  }

  const totalAllowedBusinessDays = input.baseBusinessDays + extensionDays;
  const elapsedBusinessDays = businessDaysInWindow - pausedBusinessDays;
  const remainingBusinessDays = totalAllowedBusinessDays - elapsedBusinessDays;

  const steps = totalAllowedBusinessDays + pausedBusinessDays;
  let cursor = received;
  let counted = 0;
  let iterations = 0;
  while (counted < steps) {
    cursor += 1;
    iterations += 1;
    if (iterations > MAX_WALK_DAYS) {
      throw new DomainError('INVALID_CLOCK_CONFIG', `Due date walk exceeded ${MAX_WALK_DAYS} days`);
    }
    if (isBusinessDay(cursor)) counted += 1;
  }

  const hasOpenHold = holds.some((h) => h.resume === null);
  return {
    asOfDate: input.asOfDate,
    receivedOn: input.receivedOn,
    baseBusinessDays: input.baseBusinessDays,
    extensionBusinessDays: extensionDays,
    totalAllowedBusinessDays,
    elapsedBusinessDays,
    pausedBusinessDays,
    remainingBusinessDays,
    effectiveDueDate: formatEpochDay(cursor),
    status: deriveStatus(input.caseStatus, hasOpenHold, remainingBusinessDays)
  };
}

// ---------------------------------------------------------------------------
// Time zone bridging (services derive dates through this; the engine stays date-only)
// ---------------------------------------------------------------------------

export function assertValidTimeZone(timeZone: unknown): asserts timeZone is string {
  if (typeof timeZone !== 'string' || timeZone.trim().length === 0) {
    throw new DomainError('INVALID_TIME_ZONE', 'Time zone must be a non-empty IANA zone name');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch (err) {
    if (err instanceof RangeError) {
      throw new DomainError('INVALID_TIME_ZONE', `Unknown time zone: ${timeZone}`, { timeZone });
    }
    throw err;
  }
}

export function isoDateInTimeZone(instantIso: string, timeZone: string): string {
  assertValidTimeZone(timeZone);
  if (typeof instantIso !== 'string' || instantIso.length === 0) {
    throw new DomainError('INVALID_DATE', 'Instant must be an ISO-8601 string');
  }
  const ms = Date.parse(instantIso);
  if (Number.isNaN(ms)) {
    throw new DomainError('INVALID_DATE', `Unparseable instant: ${instantIso}`);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(ms));
  const pick = (type: 'year' | 'month' | 'day'): string => parts.find((p) => p.type === type)?.value ?? '';
  const result = `${pick('year').padStart(4, '0')}-${pick('month')}-${pick('day')}`;
  parseIsoDate(result);
  return result;
}
