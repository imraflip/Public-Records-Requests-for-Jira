import { describe, expect, it } from 'vitest';
import { normalizeRecord } from '../../src/domain/normalizer';
import {
  computeRedactedOutputText,
  projectRedactedRecord,
  reconcileCoveredSpan,
  reopenUncoveredSpan,
  verifyVerbatimQuote
} from '../../src/domain/redactionEngine';
import type { ExemptionCode, HumanDecision, PiiFinding, RedactionItem, ResponsiveRecord } from '../../src/domain/types';

function makeRecord(recordId: string, rawText: string): ResponsiveRecord {
  const res = normalizeRecord({
    recordId,
    issueKey: 'PRR-1',
    rawText,
    title: 'Memo',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: recordId,
    importedAt: '2025-03-03T00:00:00Z',
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  return res.record;
}

let seq = 0;
function redaction(
  record: ResponsiveRecord,
  paragraphId: string,
  quote: string,
  decision: HumanDecision,
  code: ExemptionCode = 'b(6)',
  occurrence = 0
): RedactionItem {
  const p = record.paragraphs.find((x) => x.id === paragraphId);
  if (p === undefined) throw new Error('no paragraph');
  let start = -1;
  for (let i = 0; i <= occurrence; i += 1) start = p.text.indexOf(quote, start + 1);
  if (start === -1) throw new Error('quote not found');
  seq += 1;
  return {
    id: `red-${String(seq).padStart(4, '0')}`,
    issueKey: 'PRR-1',
    recordId: record.recordId,
    paragraphId,
    exactQuote: quote,
    startOffset: start,
    endOffset: start + quote.length,
    exemptionCode: code,
    rationale: 'Protected personal identifier',
    source: 'OFFICER_MANUAL',
    humanDecision: decision,
    proposedBy: 'acct',
    proposedAt: '2025-03-04T00:00:00Z'
  };
}

describe('verifyVerbatimQuote', () => {
  const text = 'The SSN 412-55-8192 belongs to J. Miller. The SSN 412-55-8192 repeats.';

  it('passes a verbatim quote at its first occurrence', () => {
    expect(verifyVerbatimQuote(text, '412-55-8192')).toEqual({ ok: true, startOffset: 8, endOffset: 19, exactQuote: '412-55-8192' });
  });

  it('accepts an explicit matching offset of a later occurrence', () => {
    const second = text.indexOf('412-55-8192', 10);
    expect(verifyVerbatimQuote(text, '412-55-8192', second)).toMatchObject({ ok: true, startOffset: second });
  });

  it('rejects case and whitespace differences as NON_VERBATIM_QUOTE', () => {
    expect(verifyVerbatimQuote(text, 'j. miller')).toEqual({ ok: false, errorCode: 'NON_VERBATIM_QUOTE' });
    expect(verifyVerbatimQuote(text, 'J.  Miller')).toEqual({ ok: false, errorCode: 'NON_VERBATIM_QUOTE' });
    expect(verifyVerbatimQuote(text, ' J. Miller.  ')).toEqual({ ok: false, errorCode: 'NON_VERBATIM_QUOTE' });
  });

  it('rejects empty and whitespace-only quotes', () => {
    expect(verifyVerbatimQuote(text, '')).toEqual({ ok: false, errorCode: 'EMPTY_QUOTE' });
    expect(verifyVerbatimQuote(text, '   ')).toEqual({ ok: false, errorCode: 'EMPTY_QUOTE' });
    expect(verifyVerbatimQuote(text, '\u200B')).toEqual({ ok: false, errorCode: 'EMPTY_QUOTE' });
  });

  it('rejects mismatched offsets', () => {
    expect(verifyVerbatimQuote(text, '412-55-8192', 9)).toEqual({ ok: false, errorCode: 'OFFSET_MISMATCH' });
    expect(verifyVerbatimQuote(text, '412-55-8192', -1)).toEqual({ ok: false, errorCode: 'OFFSET_MISMATCH' });
    expect(verifyVerbatimQuote(text, '412-55-8192', 1.5)).toEqual({ ok: false, errorCode: 'OFFSET_MISMATCH' });
    expect(verifyVerbatimQuote(text, '412-55-8192', 10_000)).toEqual({ ok: false, errorCode: 'OFFSET_MISMATCH' });
  });

  it('verifies zero-width and NFD quotes against sanitized paragraphs and returns the sanitized form', () => {
    const rec = makeRecord('rec-aaaaaaaaaaaaaaaa', 'Café owner SSN 412-55-8192');
    const paragraph = rec.paragraphs[0]!.text;
    const zw = verifyVerbatimQuote(paragraph, '412-\u200B55-8192');
    expect(zw).toMatchObject({ ok: true, exactQuote: '412-55-8192' });
    const nfd = verifyVerbatimQuote(paragraph, 'Cafe\u0301');
    expect(nfd).toMatchObject({ ok: true, startOffset: 0, exactQuote: 'Café' });
    if (nfd.ok) expect(nfd.exactQuote).not.toBe('Cafe\u0301');
  });
});

describe('projectRedactedRecord', () => {
  const rec = makeRecord(
    'rec-aaaaaaaaaaaaaaaa',
    [
      'Inspector SSN 412-55-8192 and again 412-55-8192 in the same paragraph.',
      'Vendor unit price $48.10 per ton was negotiated.',
      'Cross reference: 412-55-8192 appears here too.'
    ].join('\n\n')
  );

  it('ignores PENDING and REJECTED items', () => {
    const projected = projectRedactedRecord(rec, [
      redaction(rec, 'P-01', '412-55-8192', 'PENDING'),
      redaction(rec, 'P-02', '$48.10', 'REJECTED', 'b(4)')
    ]);
    expect(projected.paragraphs.map((p) => p.text)).toEqual(rec.paragraphs.map((p) => p.text));
    expect(projected.paragraphs.every((p) => p.segments.every((s) => s.kind === 'TEXT'))).toBe(true);
  });

  describe('case-wide leak closure', () => {
    const other = makeRecord('rec-bbbbbbbbbbbbbbbb', 'Other 412-55-8192\n\nVendor unit price $48.10 per ton was negotiated.');

    it('redacts an upheld quote declared in record A at every occurrence in record B', () => {
      const items = [redaction(other, 'P-01', '412-55-8192', 'UPHELD')];
      const projected = projectRedactedRecord(rec, items);
      expect(projected.paragraphs[0]?.text).toBe('Inspector SSN [REDACTED - b(6)] and again [REDACTED - b(6)] in the same paragraph.');
      expect(projected.paragraphs[2]?.text).toBe('Cross reference: [REDACTED - b(6)] appears here too.');
      expect(JSON.stringify(projected)).not.toContain('412-55-8192');
      expect(computeRedactedOutputText([rec, other], items)).not.toContain('412-55-8192');
    });

    it('keeps the declared span in its own record only', () => {
      // Declared offsets 0..6 in record A's P-02 ("Vendor") with a quote that does not occur in B.
      const declaredOnly = { ...redaction(other, 'P-02', 'Vendor', 'UPHELD', 'b(4)'), exactQuote: 'absent quote text' };
      const inOwn = projectRedactedRecord(other, [declaredOnly]);
      expect(inOwn.paragraphs[1]?.text).toBe('[REDACTED - b(4)] unit price $48.10 per ton was negotiated.');
      const inOther = projectRedactedRecord(rec, [declaredOnly]);
      expect(inOther.paragraphs[1]?.text).toBe('Vendor unit price $48.10 per ton was negotiated.');
    });

    it('ignores PENDING and REJECTED items declared in another record', () => {
      const items = [redaction(other, 'P-01', '412-55-8192', 'PENDING'), redaction(other, 'P-02', '$48.10', 'REJECTED', 'b(4)')];
      const projected = projectRedactedRecord(rec, items);
      expect(projected.paragraphs.map((p) => p.text)).toEqual(rec.paragraphs.map((p) => p.text));
    });
  });

  it('applies leak closure to every occurrence in every paragraph, with negative leakage assertions', () => {
    const items = [redaction(rec, 'P-01', '412-55-8192', 'UPHELD')];
    const projected = projectRedactedRecord(rec, items);
    expect(projected.paragraphs[0]?.text).toBe(
      'Inspector SSN [REDACTED - b(6)] and again [REDACTED - b(6)] in the same paragraph.'
    );
    expect(projected.paragraphs[2]?.text).toBe('Cross reference: [REDACTED - b(6)] appears here too.');
    for (const p of projected.paragraphs) expect(p.text).not.toContain('412-55-8192');
    expect(JSON.stringify(projected)).not.toContain('412-55-8192');
    expect(computeRedactedOutputText([rec], items)).not.toContain('412-55-8192');
  });

  it('merges overlapping spans with unioned, sorted codes', () => {
    const items = [
      redaction(rec, 'P-02', 'unit price $48.10', 'UPHELD', 'b(5)'),
      redaction(rec, 'P-02', '$48.10 per ton', 'UPHELD', 'b(4)')
    ];
    const projected = projectRedactedRecord(rec, items);
    expect(projected.paragraphs[1]?.text).toBe('Vendor [REDACTED - b(4), b(5)] was negotiated.');
    expect(projected.paragraphs[1]?.segments.filter((s) => s.kind === 'REDACTED')).toEqual([
      { kind: 'REDACTED', exemptionCodes: ['b(4)', 'b(5)'] }
    ]);
    const json = JSON.stringify(projected);
    expect(json).not.toContain('unit price $48.10');
    expect(json).not.toContain('$48.10 per ton');
  });

  it('merges adjacent spans', () => {
    const items = [redaction(rec, 'P-02', 'Vendor ', 'UPHELD', 'b(4)'), redaction(rec, 'P-02', 'unit', 'UPHELD', 'b(6)')];
    const projected = projectRedactedRecord(rec, items);
    expect(projected.paragraphs[1]?.text).toBe('[REDACTED - b(4), b(6)] price $48.10 per ton was negotiated.');
  });

  it('REDACTED segments carry no text, offsets or digests', () => {
    const projected = projectRedactedRecord(rec, [redaction(rec, 'P-01', '412-55-8192', 'UPHELD')]);
    for (const p of projected.paragraphs) {
      for (const s of p.segments) {
        if (s.kind === 'REDACTED') expect(Object.keys(s).sort()).toEqual(['exemptionCodes', 'kind']);
      }
    }
  });

  it('still redacts the declared span when stored offsets no longer match the quote', () => {
    const item = redaction(rec, 'P-02', '$48.10', 'UPHELD', 'b(4)');
    const tampered = { ...item, exactQuote: 'something else' };
    const projected = projectRedactedRecord(rec, [tampered]);
    expect(projected.paragraphs[1]?.text).not.toContain('$48.10');
  });
});

describe('computeRedactedOutputText', () => {
  it('is exact-string stable and ordered by recordId', () => {
    const b = makeRecord('rec-bbbbbbbbbbbbbbbb', 'Second record SSN 412-55-8192\n\nTail');
    const a = makeRecord('rec-aaaaaaaaaaaaaaaa', 'First record');
    const items = [redaction(b, 'P-01', '412-55-8192', 'UPHELD')];
    const expected =
      '## rec-aaaaaaaaaaaaaaaa\nP-01: First record\n\n## rec-bbbbbbbbbbbbbbbb\nP-01: Second record SSN [REDACTED - b(6)]\nP-02: Tail';
    expect(computeRedactedOutputText([b, a], items)).toBe(expected);
    expect(computeRedactedOutputText([a, b], items)).toBe(expected);
    expect(computeRedactedOutputText([], items)).toBe('');
  });
});

describe('reconcileCoveredSpan and reopenUncoveredSpan', () => {
  const rec = makeRecord('rec-cccccccccccccccc', 'Inspector SSN 412-55-8192 appeared in the report.');
  const startOffset = rec.paragraphs[0]!.text.indexOf('412-55-8192');
  const endOffset = startOffset + '412-55-8192'.length;

  function makeFinding(status: PiiFinding['status'] = 'DETECTED'): PiiFinding {
    return {
      id: 'pii-ssn-1',
      recordId: rec.recordId,
      paragraphId: 'P-01',
      piiType: 'SSN',
      exactQuote: '412-55-8192',
      startOffset,
      endOffset,
      suggestedExemptionCode: 'b(6)',
      status
    };
  }

  it('reopens covered findings and superseded proposals when the sole upheld redaction is rejected', () => {
    const manual = { ...redaction(rec, 'P-01', '412-55-8192', 'UPHELD', 'b(6)'), id: 'red-man-1' };
    const rovo = { ...redaction(rec, 'P-01', '412-55-8192', 'PENDING', 'b(6)'), id: 'red-rovo-1', source: 'ROVO_AGENT' as const };
    const dismissed: PiiFinding = {
      ...makeFinding('DISMISSED'),
      id: 'pii-dismissed',
      resolvedBy: 'acct-1',
      resolvedAt: '2025-03-04T00:00:00Z',
      dismissalNote: 'Reviewed and confirmed not sensitive.'
    };

    const reconciled = reconcileCoveredSpan({
      upheld: manual,
      findingsForRecord: [makeFinding('DETECTED'), dismissed],
      redactionsForRecord: [manual, rovo],
      actorAccountId: 'acct-1',
      nowIso: '2025-03-05T00:00:00Z'
    });
    expect(reconciled.findings[0]).toMatchObject({ status: 'COVERED_BY_REDACTION', coveredByRedactionId: 'red-man-1' });
    expect(reconciled.findings[1]).toEqual(dismissed);
    expect(reconciled.redactions[1]).toMatchObject({ humanDecision: 'SUPERSEDED', supersededByRedactionId: 'red-man-1' });

    const rejectedManual: RedactionItem = { ...manual, humanDecision: 'REJECTED', decidedBy: 'acct-1', decidedAt: '2025-03-06T00:00:00Z' };
    const reopened = reopenUncoveredSpan({
      rejected: rejectedManual,
      findingsForRecord: reconciled.findings,
      redactionsForRecord: [rejectedManual, reconciled.redactions[1]!],
      actorAccountId: 'acct-1',
      nowIso: '2025-03-06T00:00:00Z'
    });
    expect(reopened.reopenedFindingsCount).toBe(1);
    expect(reopened.reopenedProposalsCount).toBe(1);
    expect(reopened.findings[0]).toEqual(makeFinding('DETECTED'));
    expect(reopened.findings[1]).toEqual(dismissed);
    expect(reopened.redactions[1]).toMatchObject({ id: 'red-rovo-1', humanDecision: 'PENDING' });
    expect(reopened.redactions[1]!.decidedBy).toBeUndefined();
    expect(reopened.redactions[1]!.decidedAt).toBeUndefined();
    expect(reopened.redactions[1]!.decisionNote).toBeUndefined();
    expect(reopened.redactions[1]!.supersededByRedactionId).toBeUndefined();
  });

  it('reopens a CONVERTED_TO_REDACTION finding via sourceFindingId and also handles legacy decisionNote superseded links', () => {
    const convertedFinding: PiiFinding = {
      ...makeFinding('CONVERTED_TO_REDACTION'),
      resolvedBy: 'acct-1',
      resolvedAt: '2025-03-05T00:00:00Z'
    };
    const convertedRedaction: RedactionItem = {
      ...redaction(rec, 'P-01', '412-55-8192', 'REJECTED', 'b(6)'),
      id: 'red-conv-1',
      source: 'PII_RADAR',
      sourceFindingId: convertedFinding.id
    };
    const legacySuperseded: RedactionItem = {
      ...redaction(rec, 'P-01', '412-55-8192', 'SUPERSEDED', 'b(6)'),
      id: 'red-legacy-1',
      source: 'ROVO_AGENT',
      decidedBy: 'acct-1',
      decidedAt: '2025-03-05T00:00:00Z',
      decisionNote: 'Superseded by upheld b(6) redaction (red-conv-1).'
    };

    const reopened = reopenUncoveredSpan({
      rejected: convertedRedaction,
      findingsForRecord: [convertedFinding],
      redactionsForRecord: [convertedRedaction, legacySuperseded],
      actorAccountId: 'acct-1',
      nowIso: '2025-03-06T00:00:00Z'
    });
    expect(reopened.findings[0]).toEqual(makeFinding('DETECTED'));
    expect(reopened.redactions[1]).toMatchObject({ id: 'red-legacy-1', humanDecision: 'PENDING' });
    expect(reopened.redactions[1]!.decidedBy).toBeUndefined();
    expect(reopened.redactions[1]!.decisionNote).toBeUndefined();
  });

  it('re-points coverage instead of reopening when another UPHELD redaction still covers the exact same span', () => {
    const first = { ...redaction(rec, 'P-01', '412-55-8192', 'UPHELD', 'b(6)'), id: 'red-up-1', decidedBy: 'acct-1', decidedAt: '2025-03-05T00:00:00Z' };
    const second = { ...redaction(rec, 'P-01', '412-55-8192', 'UPHELD', 'STATE-PII'), id: 'red-up-2', decidedBy: 'acct-2', decidedAt: '2025-03-05T01:00:00Z' };
    const superseded: RedactionItem = {
      ...redaction(rec, 'P-01', '412-55-8192', 'SUPERSEDED', 'b(6)'),
      id: 'red-sup-1',
      source: 'ROVO_AGENT',
      decidedBy: 'acct-1',
      decidedAt: '2025-03-05T00:00:00Z',
      supersededByRedactionId: first.id,
      decisionNote: 'Superseded by upheld b(6) redaction (red-up-1).'
    };
    const coveredFinding: PiiFinding = {
      ...makeFinding('COVERED_BY_REDACTION'),
      resolvedBy: 'acct-1',
      resolvedAt: '2025-03-05T00:00:00Z',
      coveredByRedactionId: first.id,
      resolutionNote: 'Covered by upheld b(6) redaction (red-up-1).'
    };

    const rejectedFirst: RedactionItem = { ...first, humanDecision: 'REJECTED' };
    const afterFirstUndo = reopenUncoveredSpan({
      rejected: rejectedFirst,
      findingsForRecord: [coveredFinding],
      redactionsForRecord: [rejectedFirst, second, superseded],
      actorAccountId: 'acct-1',
      nowIso: '2025-03-06T00:00:00Z'
    });
    expect(afterFirstUndo.reopenedFindingsCount).toBe(0);
    expect(afterFirstUndo.reopenedProposalsCount).toBe(0);
    expect(afterFirstUndo.findings[0]).toMatchObject({
      status: 'COVERED_BY_REDACTION',
      coveredByRedactionId: 'red-up-2',
      resolutionNote: 'Covered by upheld STATE-PII redaction (red-up-2).'
    });
    expect(afterFirstUndo.redactions[2]).toMatchObject({
      humanDecision: 'SUPERSEDED',
      supersededByRedactionId: 'red-up-2',
      decisionNote: 'Superseded by upheld STATE-PII redaction (red-up-2).'
    });

    // Undoing the second remaining upheld redaction now reopens both.
    const rejectedSecond: RedactionItem = { ...second, humanDecision: 'REJECTED' };
    const afterSecondUndo = reopenUncoveredSpan({
      rejected: rejectedSecond,
      findingsForRecord: afterFirstUndo.findings,
      redactionsForRecord: [rejectedFirst, rejectedSecond, afterFirstUndo.redactions[2]!],
      actorAccountId: 'acct-1',
      nowIso: '2025-03-06T01:00:00Z'
    });
    expect(afterSecondUndo.reopenedFindingsCount).toBe(1);
    expect(afterSecondUndo.reopenedProposalsCount).toBe(1);
    expect(afterSecondUndo.findings[0]).toEqual(makeFinding('DETECTED'));
    expect(afterSecondUndo.redactions[2]).toMatchObject({ id: 'red-sup-1', humanDecision: 'PENDING' });
  });
});
