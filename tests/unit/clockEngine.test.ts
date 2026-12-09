import { afterEach, describe, expect, it } from 'vitest';
import {
  addDays,
  assertValidTimeZone,
  compareIsoDates,
  computeClockSnapshot,
  dayOfWeekUtc,
  generateUsFederalHolidays,
  isHoliday,
  isoDateInTimeZone,
  parseIsoDate,
  type ClockInput
} from '../../src/domain/clockEngine';
import { DomainError, type HoldInterval, type StatutoryExtension } from '../../src/domain/types';

function hold(id: string, startedOn: string, resumedOn: string | null): HoldInterval {
  return { id, startedOn, resumedOn, reason: 'Clarification requested', actorAccountId: 'acct-officer' };
}

function ext(id: string, addedBusinessDays: number): StatutoryExtension {
  return { id, addedBusinessDays, statutoryBasis: 'unusual circumstances', grantedOn: '2025-03-05', actorAccountId: 'acct-officer' };
}

function input(overrides: Partial<ClockInput> = {}): ClockInput {
  return {
    receivedOn: '2025-03-03',
    baseBusinessDays: 20,
    useFederalHolidays: false,
    customHolidays: [],
    holds: [],
    extensions: [],
    asOfDate: '2025-03-03',
    caseStatus: 'REVIEWING',
    ...overrides
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof DomainError ? err.code : 'NON_DOMAIN_ERROR';
  }
  return undefined;
}

describe('date primitives', () => {
  it('parses, formats and compares strict ISO dates', () => {
    expect(parseIsoDate('1970-01-01')).toBe(0);
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2025-02-28', 1)).toBe('2025-03-01');
    expect(addDays('2025-01-01', -1)).toBe('2024-12-31');
    expect(dayOfWeekUtc('2025-03-03')).toBe(1);
    expect(dayOfWeekUtc('2025-03-08')).toBe(6);
    expect(compareIsoDates('2025-01-02', '2025-01-10')).toBe(-1);
    expect(compareIsoDates('2025-01-10', '2025-01-10')).toBe(0);
  });

  it.each(['2025-02-30', '2025-13-01', '2025-00-10', '2025-1-01', '25-01-01', '2025-01-01T00:00:00Z', '', 'garbage', '2023-02-29'])(
    'rejects %s with INVALID_DATE',
    (bad) => {
      expect(codeOf(() => parseIsoDate(bad))).toBe('INVALID_DATE');
    }
  );
});

describe('U.S. federal holidays', () => {
  it('generates fixed-date and nth-weekday holidays for two years', () => {
    expect(generateUsFederalHolidays(2025)).toEqual([
      '2025-01-01',
      '2025-01-20',
      '2025-02-17',
      '2025-05-26',
      '2025-06-19',
      '2025-07-04',
      '2025-09-01',
      '2025-10-13',
      '2025-11-11',
      '2025-11-27',
      '2025-12-25'
    ]);
    expect(generateUsFederalHolidays(2026)).toEqual([
      '2026-01-01',
      '2026-01-19',
      '2026-02-16',
      '2026-05-25',
      '2026-06-19',
      '2026-07-03', // Saturday July 4 observed Friday
      '2026-09-07',
      '2026-10-12',
      '2026-11-11',
      '2026-11-26',
      '2026-12-25'
    ]);
  });

  it('applies Saturday→Friday and Sunday→Monday observance', () => {
    const y2022 = generateUsFederalHolidays(2022);
    expect(y2022).toContain('2021-12-31'); // Saturday New Year's Day observed in the prior year
    expect(y2022).toContain('2022-06-20'); // Sunday Juneteenth observed Monday
    expect(y2022).toContain('2022-12-26'); // Sunday Christmas observed Monday
    expect(generateUsFederalHolidays(2021)).toContain('2021-06-18'); // Saturday Juneteenth observed Friday
  });

  it('includes Juneteenth only from 2021', () => {
    const y2020 = generateUsFederalHolidays(2020);
    expect(y2020).toHaveLength(10);
    expect(y2020.some((d) => d.slice(5, 7) === '06')).toBe(false);
    expect(generateUsFederalHolidays(2021)).toHaveLength(11);
  });

  it('isHoliday consults the following year for cross-year observance', () => {
    expect(isHoliday('2021-12-31', { useFederalHolidays: true })).toBe(true);
    expect(isHoliday('2021-12-31', { useFederalHolidays: false })).toBe(false);
    expect(isHoliday('2025-03-04', { useFederalHolidays: false, customHolidays: ['2025-03-04'] })).toBe(true);
  });
});

describe('computeClockSnapshot', () => {
  it('skips weekends', () => {
    const s = computeClockSnapshot(input({ baseBusinessDays: 5 }));
    expect(s.effectiveDueDate).toBe('2025-03-10');
    expect(s.elapsedBusinessDays).toBe(0);
    expect(s.remainingBusinessDays).toBe(5);
  });

  it('counts a Friday receipt from the following Monday (day 0 never counts)', () => {
    const s = computeClockSnapshot(input({ receivedOn: '2025-03-07', asOfDate: '2025-03-10', baseBusinessDays: 1 }));
    expect(s.effectiveDueDate).toBe('2025-03-10');
    expect(s.elapsedBusinessDays).toBe(1);
    const weekend = computeClockSnapshot(input({ receivedOn: '2025-03-07', asOfDate: '2025-03-09', baseBusinessDays: 1 }));
    expect(weekend.elapsedBusinessDays).toBe(0);
  });

  it('skips nth-weekday federal holidays only when enabled', () => {
    const on = computeClockSnapshot(input({ receivedOn: '2025-01-17', asOfDate: '2025-01-17', baseBusinessDays: 2, useFederalHolidays: true }));
    expect(on.effectiveDueDate).toBe('2025-01-22');
    const off = computeClockSnapshot(input({ receivedOn: '2025-01-17', asOfDate: '2025-01-17', baseBusinessDays: 2 }));
    expect(off.effectiveDueDate).toBe('2025-01-21');
  });

  it('honours cross-year Saturday→Friday observance', () => {
    const s = computeClockSnapshot(input({ receivedOn: '2021-12-30', asOfDate: '2021-12-30', baseBusinessDays: 1, useFederalHolidays: true }));
    expect(s.effectiveDueDate).toBe('2022-01-03');
  });

  it('honours Sunday→Monday observance', () => {
    const s = computeClockSnapshot(input({ receivedOn: '2022-12-23', asOfDate: '2022-12-23', baseBusinessDays: 1, useFederalHolidays: true }));
    expect(s.effectiveDueDate).toBe('2022-12-27');
  });

  it('honours custom holidays', () => {
    const s = computeClockSnapshot(input({ baseBusinessDays: 2, customHolidays: ['2025-03-04'] }));
    expect(s.effectiveDueDate).toBe('2025-03-06');
  });

  it('pauses for two sequential resumed holds plus one open hold', () => {
    const s = computeClockSnapshot(
      input({
        asOfDate: '2025-03-20',
        holds: [hold('h1', '2025-03-05', '2025-03-07'), hold('h2', '2025-03-11', '2025-03-13'), hold('h3', '2025-03-18', null)]
      })
    );
    // Window Mar 4..20 holds 13 business days; paused: 5,6 + 11,12 + 18,19,20 = 7.
    expect(s.pausedBusinessDays).toBe(7);
    // Resume days (Mar 7, Mar 13) count: elapsed = Mar 4, 7, 10, 13, 14, 17.
    expect(s.elapsedBusinessDays).toBe(6);
    expect(s.remainingBusinessDays).toBe(14);
    expect(s.effectiveDueDate).toBe('2025-04-09');
    expect(s.status).toBe('ON_HOLD');
  });

  it('counts overlapping hold days once', () => {
    const s = computeClockSnapshot(
      input({ asOfDate: '2025-03-12', holds: [hold('h1', '2025-03-05', '2025-03-07'), hold('h2', '2025-03-06', '2025-03-11')] })
    );
    expect(s.pausedBusinessDays).toBe(4); // Mar 5, 6, 7, 10
    expect(s.elapsedBusinessDays).toBe(3); // Mar 4, 11, 12
  });

  it('a +10 extension moves the due date 10 business days', () => {
    const base = computeClockSnapshot(input());
    expect(base.effectiveDueDate).toBe('2025-03-31');
    const extended = computeClockSnapshot(input({ extensions: [ext('e1', 10)] }));
    expect(extended.effectiveDueDate).toBe('2025-04-14');
    expect(extended.extensionBusinessDays).toBe(10);
    expect(extended.totalAllowedBusinessDays).toBe(30);
  });

  it.each([
    ['2025-03-25', 4, 'ON_TRACK'],
    ['2025-03-26', 3, 'DUE_SOON'],
    ['2025-03-31', 0, 'DUE_SOON'],
    ['2025-04-01', -1, 'OVERDUE']
  ] as const)('as of %s remaining %i is %s', (asOfDate, remaining, status) => {
    const s = computeClockSnapshot(input({ asOfDate }));
    expect(s.remainingBusinessDays).toBe(remaining);
    expect(s.status).toBe(status);
  });

  it('status precedence: COMPLETED > ON_HOLD > OVERDUE', () => {
    const overdueWithHold = input({ asOfDate: '2025-04-10', holds: [hold('h1', '2025-04-09', null)] });
    expect(computeClockSnapshot(overdueWithHold).status).toBe('ON_HOLD');
    expect(computeClockSnapshot({ ...overdueWithHold, caseStatus: 'RELEASED' }).status).toBe('COMPLETED');
    expect(computeClockSnapshot(input({ asOfDate: '2025-04-01', caseStatus: 'CLOSED' })).status).toBe('COMPLETED');
  });

  it.each([
    ['baseBusinessDays 0', { baseBusinessDays: 0 }, 'INVALID_CLOCK_CONFIG'],
    ['baseBusinessDays 61', { baseBusinessDays: 61 }, 'INVALID_CLOCK_CONFIG'],
    ['baseBusinessDays 2.5', { baseBusinessDays: 2.5 }, 'INVALID_CLOCK_CONFIG'],
    ['asOf before receipt', { asOfDate: '2025-03-02' }, 'INVALID_CLOCK_CONFIG'],
    ['window over ten years', { asOfDate: '2036-03-03' }, 'INVALID_CLOCK_CONFIG'],
    ['bad receivedOn', { receivedOn: '2025-02-30' }, 'INVALID_DATE'],
    ['bad custom holiday', { customHolidays: ['2025-3-4'] }, 'INVALID_DATE'],
    ['resume before start', { holds: [hold('h', '2025-03-05', '2025-03-04')] }, 'INVALID_HOLD'],
    ['two open holds', { asOfDate: '2025-03-10', holds: [hold('a', '2025-03-04', null), hold('b', '2025-03-06', null)] }, 'INVALID_HOLD'],
    ['extension 0', { extensions: [ext('e', 0)] }, 'INVALID_EXTENSION'],
    ['extension 61', { extensions: [ext('e', 61)] }, 'INVALID_EXTENSION']
  ] as const)('rejects %s', (_label, overrides, code) => {
    expect(codeOf(() => computeClockSnapshot(input(overrides as Partial<ClockInput>)))).toBe(code);
  });

  describe('host time zone independence', () => {
    const originalTz = process.env.TZ;
    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    it('produces identical output under TZ=UTC and TZ=Pacific/Kiritimati', () => {
      const scenario = input({
        receivedOn: '2025-12-30',
        asOfDate: '2026-01-21',
        useFederalHolidays: true,
        holds: [hold('h1', '2026-01-05', '2026-01-07')],
        extensions: [ext('e1', 5)]
      });
      process.env.TZ = 'UTC';
      const utc = computeClockSnapshot(scenario);
      const utcHolidays = generateUsFederalHolidays(2026);
      process.env.TZ = 'Pacific/Kiritimati';
      const kiritimati = computeClockSnapshot(scenario);
      const kiHolidays = generateUsFederalHolidays(2026);
      process.env.TZ = 'America/Los_Angeles';
      const la = computeClockSnapshot(scenario);
      expect(kiritimati).toEqual(utc);
      expect(la).toEqual(utc);
      expect(kiHolidays).toEqual(utcHolidays);
    });
  });
});

describe('isoDateInTimeZone', () => {
  it('maps one late-evening UTC instant to agency-local dates', () => {
    const instant = '2025-03-04T23:30:00Z';
    expect(isoDateInTimeZone(instant, 'America/Los_Angeles')).toBe('2025-03-04');
    expect(isoDateInTimeZone(instant, 'UTC')).toBe('2025-03-04');
    expect(isoDateInTimeZone(instant, 'Pacific/Kiritimati')).toBe('2025-03-05');
  });

  it('maps an early UTC instant to the previous day in Los Angeles', () => {
    const instant = '2025-03-05T03:00:00Z';
    expect(isoDateInTimeZone(instant, 'America/Los_Angeles')).toBe('2025-03-04');
    expect(isoDateInTimeZone(instant, 'UTC')).toBe('2025-03-05');
    expect(isoDateInTimeZone(instant, 'Pacific/Kiritimati')).toBe('2025-03-05');
  });

  it('does not depend on the host time zone', () => {
    const originalTz = process.env.TZ;
    try {
      process.env.TZ = 'Pacific/Kiritimati';
      expect(isoDateInTimeZone('2025-03-04T23:30:00Z', 'UTC')).toBe('2025-03-04');
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it('rejects invalid zones and instants', () => {
    expect(codeOf(() => isoDateInTimeZone('2025-03-04T23:30:00Z', 'Mars/Olympus_Mons'))).toBe('INVALID_TIME_ZONE');
    expect(codeOf(() => isoDateInTimeZone('2025-03-04T23:30:00Z', ''))).toBe('INVALID_TIME_ZONE');
    expect(codeOf(() => assertValidTimeZone('Not/AZone'))).toBe('INVALID_TIME_ZONE');
    expect(codeOf(() => assertValidTimeZone('America/Chicago'))).toBeUndefined();
    expect(codeOf(() => isoDateInTimeZone('not-an-instant', 'UTC'))).toBe('INVALID_DATE');
  });
});
