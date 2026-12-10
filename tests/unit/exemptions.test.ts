import { describe, expect, it } from 'vitest';
import {
  EXEMPTION_CATALOG,
  MIN_ACK_NOTE_LENGTH,
  MIN_RATIONALE_LENGTH,
  VALID_EXEMPTION_CODES,
  assertNoQuoteLeak,
  defaultExemptionForPii,
  getExemptionDefinition,
  isValidExemptionCode,
  validateAcknowledgmentNote,
  validateUpheldJustification
} from '../../src/domain/exemptions';
import { DomainError } from '../../src/domain/types';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof DomainError ? err.code : 'NON_DOMAIN_ERROR';
  }
  return undefined;
}

describe('exemption catalog', () => {
  it('lists the 10 codes in table order', () => {
    expect([...VALID_EXEMPTION_CODES]).toEqual([
      'b(1)',
      'b(2)',
      'b(3)',
      'b(4)',
      'b(5)',
      'b(6)',
      'b(7)(A)',
      'b(7)(C)',
      'b(7)(E)',
      'STATE-PII'
    ]);
    expect(EXEMPTION_CATALOG.map((e) => e.code)).toEqual([...VALID_EXEMPTION_CODES]);
    expect(EXEMPTION_CATALOG.every((e) => e.title.length > 0 && e.scope.length > 0)).toBe(true);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(EXEMPTION_CATALOG)).toBe(true);
    expect(Object.isFrozen(VALID_EXEMPTION_CODES)).toBe(true);
    expect(Object.isFrozen(EXEMPTION_CATALOG[0])).toBe(true);
  });

  it('maps default PII types', () => {
    expect(getExemptionDefinition('b(4)').defaultPiiTypes).toEqual(['ACCOUNT_NUMBER']);
    expect(getExemptionDefinition('b(6)').defaultPiiTypes).toEqual(['SSN', 'PAYMENT_CARD', 'EMAIL', 'PHONE', 'STREET_ADDRESS']);
    expect(defaultExemptionForPii('ACCOUNT_NUMBER')).toBe('b(4)');
    for (const t of ['SSN', 'PAYMENT_CARD', 'EMAIL', 'PHONE', 'STREET_ADDRESS'] as const) {
      expect(defaultExemptionForPii(t)).toBe('b(6)');
    }
  });

  it('guards codes', () => {
    for (const c of VALID_EXEMPTION_CODES) expect(isValidExemptionCode(c)).toBe(true);
    for (const bad of ['b(8)', 'B(6)', 'b(6) ', '', null, undefined, 6, 'b(7)', 'state-pii']) {
      expect(isValidExemptionCode(bad)).toBe(false);
    }
  });
});

describe('justification validation', () => {
  const quote = '412-55-8192';

  it('enforces the minimum rationale length on the trimmed value (11 vs 12)', () => {
    expect(MIN_RATIONALE_LENGTH).toBe(12);
    expect(codeOf(() => validateUpheldJustification('b(6)', '  ' + 'x'.repeat(11) + '   ', quote))).toBe('RATIONALE_TOO_SHORT');
    expect(codeOf(() => validateUpheldJustification('b(6)', '  ' + 'x'.repeat(12) + '   ', quote))).toBeUndefined();
  });

  it('rejects invalid exemption codes first', () => {
    expect(codeOf(() => validateUpheldJustification('b(9)', 'Personal privacy of employee', quote))).toBe('INVALID_EXEMPTION_CODE');
  });

  it('rejects a rationale quoting the redacted value verbatim', () => {
    expect(codeOf(() => validateUpheldJustification('b(6)', `Employee SSN ${quote} is personal`, quote))).toBe(
      'RATIONALE_CONTAINS_QUOTE'
    );
  });

  it('rejects a case or spacing variant of the quote', () => {
    expect(
      codeOf(() => validateUpheldJustification('b(5)', 'The ENGINEER   NOTE says retrofit', 'engineer note says retrofit'))
    ).toBe('RATIONALE_CONTAINS_QUOTE');
    expect(codeOf(() => validateUpheldJustification('b(6)', `Value (${quote}) is personal`, ` ${quote}. `))).toBe(
      'RATIONALE_CONTAINS_QUOTE'
    );
  });

  it('rejects the digits-only form of a numeric quote', () => {
    expect(codeOf(() => validateUpheldJustification('b(6)', 'Number 412558192 belongs to employee', quote))).toBe(
      'RATIONALE_CONTAINS_QUOTE'
    );
    expect(codeOf(() => validateUpheldJustification('b(6)', 'Number 412 55 8192 belongs to employee', quote))).toBe(
      'RATIONALE_CONTAINS_QUOTE'
    );
  });

  it('accepts a rationale that merely mentions SSN', () => {
    expect(codeOf(() => validateUpheldJustification('b(6)', 'Employee SSN is protected personal data', quote))).toBeUndefined();
  });

  it('never includes the quote in error details', () => {
    try {
      validateUpheldJustification('b(6)', `SSN ${quote} withheld`, quote);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect(JSON.stringify((err as DomainError).details)).not.toContain(quote);
      expect((err as DomainError).message).not.toContain(quote);
    }
  });

  it('assertNoQuoteLeak checks every quote and ignores short digit runs', () => {
    expect(codeOf(() => assertNoQuoteLeak('Contains Smith here', ['alpha', 'smith']))).toBe('RATIONALE_CONTAINS_QUOTE');
    expect(codeOf(() => assertNoQuoteLeak('Room 123 noted', ['A-1-2-3']))).toBeUndefined();
    expect(codeOf(() => assertNoQuoteLeak('Free text', []))).toBeUndefined();
  });
});

describe('acknowledgment note', () => {
  it('requires 10 trimmed characters (9 vs 10)', () => {
    expect(MIN_ACK_NOTE_LENGTH).toBe(10);
    expect(codeOf(() => validateAcknowledgmentNote(' ' + 'n'.repeat(9) + ' '))).toBe('ACK_NOTE_TOO_SHORT');
    expect(codeOf(() => validateAcknowledgmentNote(' ' + 'n'.repeat(10) + ' '))).toBeUndefined();
  });
});
