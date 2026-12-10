import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeRecord } from '../../src/domain/normalizer';
import { luhnValid, mergeRescan, scanParagraph, scanRecord } from '../../src/domain/piiRadar';
import type { Paragraph, PiiFinding, ResponsiveRecord } from '../../src/domain/types';

function para(text: string, id = 'P-01'): Paragraph {
  return { id, index: 0, text, textHash: 'x' };
}

function scan(text: string): PiiFinding[] {
  return scanParagraph({ recordId: 'rec-0000000000000001', paragraph: para(text) });
}

function record(rawText: string): ResponsiveRecord {
  const res = normalizeRecord({
    recordId: 'rec-0000000000000001',
    issueKey: 'PRR-1',
    rawText,
    title: 't',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'p',
    importedAt: '2025-03-03T00:00:00Z',
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  return res.record;
}

function assertSliceInvariant(findings: PiiFinding[], text: string): void {
  for (const f of findings) expect(text.slice(f.startOffset, f.endOffset)).toBe(f.exactQuote);
}

describe('PII Radar detection', () => {
  it.each([
    ['SSN', 'Employee SSN 412-55-8192 on file.', '412-55-8192', 'b(6)'],
    ['EMAIL', 'Contact j.miller@cityworks.example today.', 'j.miller@cityworks.example', 'b(6)'],
    ['PHONE', 'Call (555) 234-8910 after noon.', '(555) 234-8910', 'b(6)'],
    ['STREET_ADDRESS', 'Mail to 742 Evergreen Terrace, Springfield.', '742 Evergreen Terrace', 'b(6)'],
    ['ACCOUNT_NUMBER', 'Wire to Account #: 8842-9910-4421 now.', '8842-9910-4421', 'b(4)']
  ] as const)('detects %s', (piiType, text, quote, code) => {
    const findings = scan(text);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ piiType, exactQuote: quote, suggestedExemptionCode: code, status: 'DETECTED' });
    assertSliceInvariant(findings, text);
  });

  it('covers only the identifier token for anchored account numbers', () => {
    const text = 'Routing No. 021000021 and Member # AB-778812';
    const findings = scan(text);
    expect(findings.map((f) => f.exactQuote)).toEqual(['021000021', 'AB-778812']);
    expect(findings.every((f) => f.piiType === 'ACCOUNT_NUMBER')).toBe(true);
    assertSliceInvariant(findings, text);
  });

  it('detects a combined paragraph sorted by offset', () => {
    const text =
      'Inspector (SSN 412-55-8192) at j.miller@cityworks.example or (555) 234-8910. Mail to 742 Evergreen Terrace. Account #: 8842-9910-4421.';
    const findings = scan(text);
    expect(findings.map((f) => [f.piiType, f.exactQuote])).toEqual([
      ['SSN', '412-55-8192'],
      ['EMAIL', 'j.miller@cityworks.example'],
      ['PHONE', '(555) 234-8910'],
      ['STREET_ADDRESS', '742 Evergreen Terrace'],
      ['ACCOUNT_NUMBER', '8842-9910-4421']
    ]);
    const starts = findings.map((f) => f.startOffset);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    assertSliceInvariant(findings, text);
  });

  it('detects Luhn-valid payment cards as PAYMENT_CARD (b(6)) and rejects Luhn-invalid ones', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    const valid = scan('Fee paid with 4111 1111 1111 1111 yesterday.');
    expect(valid).toHaveLength(1);
    expect(valid[0]).toMatchObject({
      piiType: 'PAYMENT_CARD',
      exactQuote: '4111 1111 1111 1111',
      suggestedExemptionCode: 'b(6)'
    });
    expect(scan('Fee paid with 4111 1111 1111 1112 yesterday.')).toEqual([]);
    const dashed = scan('Ref 5500-0000-0000-0004 noted.');
    expect(dashed[0]).toMatchObject({
      piiType: 'PAYMENT_CARD',
      exactQuote: '5500-0000-0000-0004',
      suggestedExemptionCode: 'b(6)'
    });
  });

  it('detects compound anchored account labels without swallowing adjacent anchor words', () => {
    const bankAccount = scan('Refund goes to bank account number 000123456789 promptly.');
    expect(bankAccount).toHaveLength(1);
    expect(bankAccount[0]).toMatchObject({
      piiType: 'ACCOUNT_NUMBER',
      exactQuote: '000123456789',
      suggestedExemptionCode: 'b(4)'
    });
    assertSliceInvariant(bankAccount, 'Refund goes to bank account number 000123456789 promptly.');

    const memberAccount = scan('Please credit member account # 8842-9910-4421 today.');
    expect(memberAccount).toHaveLength(1);
    expect(memberAccount[0]).toMatchObject({
      piiType: 'ACCOUNT_NUMBER',
      exactQuote: '8842-9910-4421',
      suggestedExemptionCode: 'b(4)'
    });
    assertSliceInvariant(memberAccount, 'Please credit member account # 8842-9910-4421 today.');

    const cardEnding4 = scan('Payment received on card ending 4821 yesterday.');
    expect(cardEnding4).toHaveLength(1);
    expect(cardEnding4[0]).toMatchObject({
      piiType: 'ACCOUNT_NUMBER',
      exactQuote: '4821',
      suggestedExemptionCode: 'b(4)'
    });

    const cardEndingIn = scan('Refund issued to card ending in 998877 automatically.');
    expect(cardEndingIn).toHaveLength(1);
    expect(cardEndingIn[0]).toMatchObject({
      piiType: 'ACCOUNT_NUMBER',
      exactQuote: '998877',
      suggestedExemptionCode: 'b(4)'
    });

    // Years after non-ending labels must not false-positive.
    expect(scan('Policy 2025 and Bank 2026 review memo.')).toEqual([]);
  });

  it('rejects SSNs with 000, 666 and 9xx area numbers', () => {
    expect(scan('IDs 000-12-3456, 666-12-3456, 912-12-3456 and 987-65-4321.')).toEqual([]);
    expect(scan('Bad group 412-00-8192 and serial 412-55-0000.')).toEqual([]);
  });

  it('does not flag "Account number pending"', () => {
    expect(scan('Account number pending review by finance.')).toEqual([]);
  });

  it('dedupes overlaps: longer span wins', () => {
    const text = 'Visit 555 234 8910 Main St today';
    const findings = scan(text);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ piiType: 'STREET_ADDRESS', exactQuote: '555 234 8910 Main St' });
  });

  it('dedupes overlaps: equal spans fall back to type priority', () => {
    const ssnVsAccount = scan('Acct 412-55-8192 closed');
    expect(ssnVsAccount).toHaveLength(1);
    expect(ssnVsAccount[0]?.piiType).toBe('SSN');
    const accountVsPhone = scan('Policy No. 555-234-8910 active');
    expect(accountVsPhone).toHaveLength(1);
    expect(accountVsPhone[0]).toMatchObject({ piiType: 'ACCOUNT_NUMBER', exactQuote: '555-234-8910' });
  });

  it('is deterministic with stable ids', () => {
    const rec = record('SSN 412-55-8192\n\nMail j.miller@cityworks.example');
    const a = scanRecord(rec);
    const b = scanRecord(rec);
    expect(b).toEqual(a);
    expect(a.every((f) => /^pii-[0-9a-f]{16}$/.test(f.id))).toBe(true);
    expect(new Set(a.map((f) => f.id)).size).toBe(a.length);
    expect(a.map((f) => f.paragraphId)).toEqual(['P-01', 'P-02']);
  });

  it('detects SSNs and emails hidden with invisible characters after normalization', () => {
    const rec = record('SSN 412-55-\u200B8192 here.\n\nWrite to j.mil\u00ADler@cityworks.example please.');
    const findings = scanRecord(rec);
    expect(findings.map((f) => [f.piiType, f.exactQuote])).toEqual([
      ['SSN', '412-55-8192'],
      ['EMAIL', 'j.miller@cityworks.example']
    ]);
    for (const f of findings) {
      const p = rec.paragraphs.find((x) => x.id === f.paragraphId);
      expect(p?.text.slice(f.startOffset, f.endOffset)).toBe(f.exactQuote);
    }
  });
});

describe('mergeRescan', () => {
  it('preserves resolved statuses, drops vanished DETECTED, appends new', () => {
    const rec = record('SSN 412-55-8192 and (555) 234-8910\n\nMail j.miller@cityworks.example');
    const first = scanRecord(rec);
    expect(first).toHaveLength(3);
    const [ssn, phone, email] = first as [PiiFinding, PiiFinding, PiiFinding];
    const stored: PiiFinding[] = [
      { ...ssn, status: 'DISMISSED', resolvedBy: 'acct', resolvedAt: '2025-03-04T00:00:00Z', dismissalNote: 'Synthetic test value' },
      phone,
      email,
      { ...email, id: 'pii-ffffffffffffffff', status: 'DETECTED' },
      { ...email, id: 'pii-eeeeeeeeeeeeeeee', status: 'CONVERTED_TO_REDACTION' }
    ];
    const merged = mergeRescan(stored, first);
    const byId = new Map(merged.map((f) => [f.id, f]));
    expect(byId.get(ssn.id)?.status).toBe('DISMISSED');
    expect(byId.get(ssn.id)?.dismissalNote).toBe('Synthetic test value');
    expect(byId.has('pii-ffffffffffffffff')).toBe(false);
    expect(byId.get('pii-eeeeeeeeeeeeeeee')?.status).toBe('CONVERTED_TO_REDACTION');
    expect(merged).toHaveLength(4);

    const fresh = mergeRescan([], first);
    expect(fresh.every((f) => f.status === 'DETECTED')).toBe(true);
    expect(mergeRescan(stored, first)).toEqual(merged);
  });
});

describe('purity', () => {
  it('piiRadar.ts has no network or platform imports', () => {
    const src = readFileSync(resolve(__dirname, '../../src/domain/piiRadar.ts'), 'utf8');
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/from\s+['"]@forge\//);
    expect(src).not.toMatch(/require\(/);
  });
});

describe('linear-time scanning on adversarial input', () => {
  /** Best of five runs, so scheduler noise cannot fail a linear-time budget; a superlinear regression still takes seconds. */
  const elapsedMs = (fn: () => unknown): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run += 1) {
      const t0 = performance.now();
      fn();
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };

  const cases: ReadonlyArray<readonly [string, string]> = [
    // Sized so a cubic regression fails with a timing error (seconds) instead of hanging the run (hours).
    ['whitespace run after an account label', 'Account ' + ' '.repeat(5_000) + 'X'],
    ['whitespace run after a delimiter', 'Acct #' + ' '.repeat(50_000) + ':'],
    ['repeated account labels', 'Account '.repeat(12_500)],
    ['dotted local-part runs without @', 'a.'.repeat(50_000)],
    ['long domain without a dot', 'x@' + 'a-'.repeat(50_000)],
    ['repeated @', 'a@'.repeat(50_000)],
    ['dash-separated digits', '1-'.repeat(50_000)],
    ['overlapping SSN-shaped runs', '123-45-'.repeat(14_000)],
    ['space-separated numbers', '1 '.repeat(50_000)]
  ];
  for (const [name, input] of cases) {
    it(`handles ${name} in under 100 ms`, () => {
      scan(input.slice(0, 1_000));
      expect(elapsedMs(() => scan(input))).toBeLessThan(100);
    });
  }

  it('matches exactly what the specified account pattern matches (3,000 seeded inputs)', () => {
    const specified =
      /(Account|Acct|Routing|Policy|Card|Member|Bank)\s*(?:#|No\.?|Number)?\s*[:#-]?\s*(?=[A-Z0-9-]{0,19}\d)([A-Z0-9][A-Z0-9-]{5,19})\b/gi;
    const atoms = ['Account', 'acct', 'Routing', 'Card', 'No', 'No.', 'Number', '#', ':', '-', ' ', '  ', '\t', '\n', '12', '3456', '7890', 'AB', 'x', '.'];
    let state = 99;
    const pick = (): string => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return atoms[state % atoms.length]!;
    };
    let compared = 0;
    for (let i = 0; i < 3_000; i += 1) {
      const text = Array.from({ length: 1 + (i % 14) }, pick).join('');
      const expected: string[] = [];
      specified.lastIndex = 0;
      let sm = specified.exec(text);
      while (sm !== null) {
        const id = sm[2]!;
        if ((id.match(/\d/g) ?? []).length < 4) {
          specified.lastIndex = sm.index + sm[1]!.length;
        } else {
          expected.push(`${sm.index + sm[0].length - id.length}-${sm.index + sm[0].length}`);
        }
        sm = specified.exec(text);
      }
      const actual = scan(text)
        .filter((f) => f.piiType === 'ACCOUNT_NUMBER')
        .map((f) => `${f.startOffset}-${f.endOffset}`);
      // Card-shaped digit runs are PAYMENT_CARD; compare only when none are present.
      if (/(?:\d[ -]?){12,18}\d/.test(text)) continue;
      expect(actual, JSON.stringify(text)).toEqual(expected);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(2_500);
  });

  it('matches exactly what a global scan with the email pattern matches (3,000 seeded inputs)', () => {
    const specified = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}\b/g;
    // Digit-free atoms, so no other detector can claim or overlap a span; long runs cross the 64-char local-part reach.
    const atoms = ['a', 'mail', '.', '-', '_', '+', '@', '@', '@@', ' ', 'x.org', '.com', '.io', 'c'.repeat(40), 'd'.repeat(70), '\u00e9', ',', 'b@x', '@y.co'];
    let state = 4242;
    const pick = (): string => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return atoms[state % atoms.length]!;
    };
    let withEmail = 0;
    for (let i = 0; i < 3_000; i += 1) {
      const text = Array.from({ length: 1 + (i % 24) }, pick).join('');
      const expected = [...text.matchAll(specified)].map((m) => `${m.index}-${m.index + m[0].length}`);
      const actual = scan(text).map((f) => `${f.piiType}:${f.startOffset}-${f.endOffset}`);
      expect(actual, JSON.stringify(text)).toEqual(expected.map((r) => `EMAIL:${r}`));
      if (expected.length > 0) withEmail += 1;
    }
    expect(withEmail).toBeGreaterThan(900);
  });

  it('keeps full detection of emails at the RFC 5321 length limits', () => {
    const local = 'a'.repeat(64);
    const domain = 'd'.repeat(60) + '.example.org';
    const [f] = scan(`mail ${local}@${domain} now`);
    expect(f?.piiType).toBe('EMAIL');
    expect(f?.exactQuote).toBe(`${local}@${domain}`);
  });
});
