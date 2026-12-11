/**
 * Statutory exemption catalog, justification validation, and the free-text quote-leak guard.
 */
import type { ExemptionCode, PiiType } from './types';
import { DomainError } from './types';
import { normalizePrecedentText } from './normalizer';

export type { ExemptionCode } from './types';

export const VALID_EXEMPTION_CODES = Object.freeze([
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
] as const);

// Compile-time proof that the runtime list and the ExemptionCode union are identical.
type ListedCode = (typeof VALID_EXEMPTION_CODES)[number];
type AssertTrue<T extends true> = T;
export type ExemptionListMatchesUnion = AssertTrue<
  [ListedCode] extends [ExemptionCode] ? ([ExemptionCode] extends [ListedCode] ? true : false) : false
>;

export interface ExemptionDefinition {
  readonly code: ExemptionCode;
  readonly title: string;
  readonly scope: string;
  readonly defaultPiiTypes: readonly PiiType[];
}

const def = (
  code: ExemptionCode,
  title: string,
  scope: string,
  defaultPiiTypes: readonly PiiType[]
): ExemptionDefinition => Object.freeze({ code, title, scope, defaultPiiTypes: Object.freeze([...defaultPiiTypes]) });

export const EXEMPTION_CATALOG: readonly ExemptionDefinition[] = Object.freeze([
  def('b(1)', 'Classified National Defense / Foreign Policy', 'Properly classified sensitive security information', []),
  def('b(2)', 'Internal Personnel Rules & Practices', 'Solely internal agency personnel rules', []),
  def('b(3)', 'Exempted by Separate Statute', 'Information barred from disclosure by specific statute', []),
  def(
    'b(4)',
    'Trade Secrets & Commercial/Financial',
    'Confidential commercial/financial data, vendor pricing, commercial or vendor account/routing numbers (use b(6) for personal financial accounts)',
    ['ACCOUNT_NUMBER']
  ),
  def(
    'b(5)',
    'Inter-/Intra-Agency Privileged Memoranda',
    'Deliberative process, attorney-client, attorney work product',
    []
  ),
  def(
    'b(6)',
    'Personal Privacy',
    'Personnel, medical, or personal privacy files — including personal financial account numbers — whose disclosure invades personal privacy',
    ['SSN', 'PAYMENT_CARD', 'EMAIL', 'PHONE', 'STREET_ADDRESS']
  ),
  def(
    'b(7)(A)',
    'Law Enforcement — Pending Proceedings',
    'Could reasonably interfere with active enforcement proceedings',
    []
  ),
  def(
    'b(7)(C)',
    'Law Enforcement — Personal Privacy',
    'Law enforcement records creating unwarranted invasion of privacy',
    []
  ),
  def(
    'b(7)(E)',
    'Law Enforcement — Techniques & Procedures',
    'Investigative techniques, tactical procedures, or guidelines',
    []
  ),
  def('STATE-PII', 'State/Municipal Privacy Statute', 'Local statutory personal identifier protection', [])
]);

const VALID_CODE_SET: ReadonlySet<string> = new Set<string>(VALID_EXEMPTION_CODES);

export function isValidExemptionCode(x: unknown): x is ExemptionCode {
  return typeof x === 'string' && VALID_CODE_SET.has(x);
}

export function getExemptionDefinition(code: ExemptionCode): ExemptionDefinition {
  const found = EXEMPTION_CATALOG.find((e) => e.code === code);
  if (found === undefined) {
    throw new DomainError('INVALID_EXEMPTION_CODE', 'Unknown exemption code', { code });
  }
  return found;
}

export function defaultExemptionForPii(t: PiiType): ExemptionCode {
  return t === 'ACCOUNT_NUMBER' ? 'b(4)' : 'b(6)';
}

export const MIN_RATIONALE_LENGTH = 12;
export const MIN_ACK_NOTE_LENGTH = 10;

const MIN_DIGITS_FOR_DIGIT_CHECK = 4;

function digitsOnly(s: string): string {
  const nonDigit = /\D+/g;
  return s.replace(nonDigit, '');
}

/**
 * Rejects free text that reproduces any of the given quotes, either in
 * case/whitespace/outer-punctuation folded form or, for quotes holding at
 * least four digits, in digits-only form. Error details never contain the quote.
 */
export function assertNoQuoteLeak(freeText: string, quotes: readonly string[]): void {
  const foldedText = normalizePrecedentText(freeText);
  const textDigits = digitsOnly(freeText);
  quotes.forEach((quote, quoteIndex) => {
    const foldedQuote = normalizePrecedentText(quote);
    if (foldedQuote.length > 0 && foldedText.includes(foldedQuote)) {
      throw new DomainError('RATIONALE_CONTAINS_QUOTE', 'Free text must not reproduce the redacted quote', {
        quoteIndex,
        form: 'FOLDED'
      });
    }
    const quoteDigits = digitsOnly(quote);
    if (quoteDigits.length >= MIN_DIGITS_FOR_DIGIT_CHECK && textDigits.includes(quoteDigits)) {
      throw new DomainError('RATIONALE_CONTAINS_QUOTE', 'Free text must not reproduce the redacted quote', {
        quoteIndex,
        form: 'DIGITS'
      });
    }
  });
}

export function validateUpheldJustification(code: unknown, rationale: string, exactQuote: string): void {
  if (!isValidExemptionCode(code)) {
    throw new DomainError('INVALID_EXEMPTION_CODE', 'Exemption code is not in the catalog', {
      validExemptionCodes: [...VALID_EXEMPTION_CODES]
    });
  }
  const trimmedLength = typeof rationale === 'string' ? rationale.trim().length : 0;
  if (trimmedLength < MIN_RATIONALE_LENGTH) {
    throw new DomainError('RATIONALE_TOO_SHORT', `Rationale must be at least ${MIN_RATIONALE_LENGTH} characters`, {
      minLength: MIN_RATIONALE_LENGTH,
      actualLength: trimmedLength
    });
  }
  assertNoQuoteLeak(rationale, [exactQuote]);
}

export function validateAcknowledgmentNote(note: string): void {
  const trimmedLength = typeof note === 'string' ? note.trim().length : 0;
  if (trimmedLength < MIN_ACK_NOTE_LENGTH) {
    throw new DomainError('ACK_NOTE_TOO_SHORT', `Acknowledgment note must be at least ${MIN_ACK_NOTE_LENGTH} characters`, {
      minLength: MIN_ACK_NOTE_LENGTH,
      actualLength: trimmedLength
    });
  }
}
