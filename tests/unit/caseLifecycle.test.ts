import { describe, expect, it } from 'vitest';
import {
  CASE_STATUS_TRANSITIONS,
  DomainError,
  assertCaseTransition,
  canTransitionCaseStatus,
  isSealedStatus,
  type CaseStatus
} from '../../src/domain/types';

const ALL: CaseStatus[] = ['INTAKE', 'GATHERING', 'REVIEWING', 'ON_HOLD', 'READY_FOR_RELEASE', 'RELEASED', 'CLOSED'];

const ALLOWED: Array<[CaseStatus, CaseStatus]> = [
  ['INTAKE', 'GATHERING'],
  ['INTAKE', 'REVIEWING'],
  ['INTAKE', 'ON_HOLD'],
  ['GATHERING', 'REVIEWING'],
  ['GATHERING', 'ON_HOLD'],
  ['REVIEWING', 'ON_HOLD'],
  ['REVIEWING', 'READY_FOR_RELEASE'],
  ['ON_HOLD', 'REVIEWING'],
  ['READY_FOR_RELEASE', 'REVIEWING'],
  ['READY_FOR_RELEASE', 'RELEASED'],
  ['RELEASED', 'CLOSED']
];

describe('case lifecycle state machine', () => {
  it('matches the specified transition table exactly', () => {
    const declared = ALL.flatMap((from) => CASE_STATUS_TRANSITIONS[from].map((to) => `${from}->${to}`)).sort();
    expect(declared).toEqual(ALLOWED.map(([a, b]) => `${a}->${b}`).sort());
  });

  it.each(ALLOWED)('allows %s -> %s', (from, to) => {
    expect(canTransitionCaseStatus(from, to)).toBe(true);
    expect(() => assertCaseTransition(from, to)).not.toThrow();
  });

  it('rejects every transition not in the table', () => {
    const allowedSet = new Set(ALLOWED.map(([a, b]) => `${a}->${b}`));
    let rejected = 0;
    for (const from of ALL) {
      for (const to of ALL) {
        if (allowedSet.has(`${from}->${to}`)) continue;
        expect(canTransitionCaseStatus(from, to)).toBe(false);
        expect(() => assertCaseTransition(from, to)).toThrow(DomainError);
        rejected += 1;
      }
    }
    expect(rejected).toBe(ALL.length * ALL.length - ALLOWED.length);
  });

  it.each([
    ['CLOSED', 'REVIEWING'],
    ['CLOSED', 'RELEASED'],
    ['CLOSED', 'INTAKE'],
    ['INTAKE', 'RELEASED'],
    ['ON_HOLD', 'READY_FOR_RELEASE'],
    ['RELEASED', 'REVIEWING'],
    ['GATHERING', 'READY_FOR_RELEASE']
  ] as Array<[CaseStatus, CaseStatus]>)('throws INVALID_CASE_TRANSITION for %s -> %s', (from, to) => {
    try {
      assertCaseTransition(from, to);
      expect.unreachable();
    } catch (err) {
      expect((err as DomainError).code).toBe('INVALID_CASE_TRANSITION');
    }
  });

  it('CLOSED is terminal', () => {
    expect(CASE_STATUS_TRANSITIONS.CLOSED).toEqual([]);
  });

  it('identifies sealed statuses', () => {
    expect(ALL.filter(isSealedStatus)).toEqual(['RELEASED', 'CLOSED']);
  });

  it('the transition table is immutable', () => {
    expect(Object.isFrozen(CASE_STATUS_TRANSITIONS)).toBe(true);
    expect(Object.isFrozen(CASE_STATUS_TRANSITIONS.INTAKE)).toBe(true);
  });
});
