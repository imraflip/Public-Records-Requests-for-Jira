import { describe, expect, it } from 'vitest';
import { evaluateClosureGates } from '../../src/domain/closureGate';
import { computeClockSnapshot } from '../../src/domain/clockEngine';
import { normalizeRecord } from '../../src/domain/normalizer';
import { sealReceipt } from '../../src/domain/receiptEngine';
import type { CaseBundle, GateId, PiiFinding, PrecedentConflict, PrrCase, RedactionItem, ResponsiveRecord } from '../../src/domain/types';

const HASH_KEY = '0123456789abcdef'.repeat(4);
const GATE_ORDER: GateId[] = [
  'RECORDS_OR_DETERMINATION',
  'PII_RADAR_RESOLVED',
  'PROPOSALS_DECIDED',
  'CONFLICTS_ACKNOWLEDGED',
  'NO_ACTIVE_HOLD',
  'RECEIPT_SEALED_AND_VALID'
];

function record(): ResponsiveRecord {
  const res = normalizeRecord({
    recordId: 'rec-aaaaaaaaaaaaaaaa',
    issueKey: 'PRR-5',
    rawText: 'Employee SSN 412-55-8192 on file.\n\nAll other text is public.',
    title: 'Memo',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'p',
    importedAt: '2025-03-03T00:00:00Z',
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  return JSON.parse(JSON.stringify(res.record)) as ResponsiveRecord;
}

function baseCase(): PrrCase {
  return {
    issueKey: 'PRR-5',
    requestTitle: 'Inspection records',
    status: 'READY_FOR_RELEASE',
    revision: 3,
    timeZone: 'UTC',
    receivedOn: '2025-03-03',
    baseBusinessDays: 20,
    useFederalHolidays: true,
    customHolidays: [],
    holds: [{ id: 'h1', startedOn: '2025-03-05', resumedOn: '2025-03-07', reason: 'Clarification', actorAccountId: 'acct' }],
    extensions: [],
    records: [],
    noResponsiveRecordsDetermination: null,
    createdAt: '2025-03-03T00:00:00Z',
    createdBy: 'acct',
    finalizedAt: null,
    finalizedOn: null,
    officerAccountId: null,
    isDemo: false,
    demoSeedId: null
  };
}

function finding(id: string, status: PiiFinding['status']): PiiFinding {
  return {
    id,
    recordId: 'rec-aaaaaaaaaaaaaaaa',
    paragraphId: 'P-01',
    piiType: 'SSN',
    exactQuote: '412-55-8192',
    startOffset: 13,
    endOffset: 24,
    suggestedExemptionCode: 'b(6)',
    status
  };
}

function redaction(id: string, humanDecision: RedactionItem['humanDecision']): RedactionItem {
  return {
    id,
    issueKey: 'PRR-5',
    recordId: 'rec-aaaaaaaaaaaaaaaa',
    paragraphId: 'P-01',
    exactQuote: '412-55-8192',
    startOffset: 13,
    endOffset: 24,
    exemptionCode: 'b(6)',
    rationale: 'Personal identifier of a private individual',
    source: 'PII_RADAR',
    humanDecision,
    proposedBy: 'acct',
    proposedAt: '2025-03-04T00:00:00Z',
    decidedBy: 'acct',
    decidedAt: '2025-03-05T00:00:00Z'
  };
}

function conflict(id: string, status: PrecedentConflict['status'], acknowledged: boolean): PrecedentConflict {
  return {
    id,
    type: 'CONSISTENCY_CONFLICT',
    status,
    caseKey: 'PRR-5',
    recordId: 'rec-aaaaaaaaaaaaaaaa',
    paragraphId: 'P-02',
    startOffset: 0,
    endOffset: 3,
    precedentCaseKey: 'PRR-3',
    precedentFingerprint: 'c'.repeat(32),
    detectedAt: '2025-03-05T00:00:00Z',
    acknowledged,
    ...(acknowledged ? { acknowledgmentNote: 'Different statutory context', acknowledgedBy: 'acct', acknowledgedAt: '2025-03-06T00:00:00Z' } : {})
  };
}

function seal(bundle: CaseBundle): CaseBundle {
  const snapshot = computeClockSnapshot({
    receivedOn: bundle.case.receivedOn,
    baseBusinessDays: bundle.case.baseBusinessDays,
    useFederalHolidays: true,
    customHolidays: [],
    holds: bundle.case.holds,
    extensions: [],
    asOfDate: '2025-03-20',
    caseStatus: 'RELEASED'
  });
  const receipt = sealReceipt(
    bundle,
    { finalizedAt: '2025-03-20T10:00:00Z', officerAccountId: 'acct', statutoryClockSnapshot: snapshot },
    '2025-03-20T10:00:01Z',
    HASH_KEY
  );
  return { ...bundle, case: { ...bundle.case, status: 'RELEASED' }, receipt };
}

function cleanUnsealed(): CaseBundle {
  return {
    case: baseCase(),
    records: [record()],
    findings: [finding('pii-1', 'CONVERTED_TO_REDACTION'), finding('pii-2', 'DISMISSED')],
    redactions: [redaction('red-1', 'UPHELD'), redaction('red-2', 'REJECTED')],
    conflicts: [conflict('conf-1', 'ACTIVE', true), conflict('conf-2', 'RESOLVED', false)],
    receipt: null
  };
}

function gate(evaluation: ReturnType<typeof evaluateClosureGates>, id: GateId) {
  return evaluation.gates.find((g) => g.id === id)!;
}

describe('evaluateClosureGates', () => {
  it('passes all six gates for a clean sealed bundle', () => {
    const e = evaluateClosureGates(seal(cleanUnsealed()), HASH_KEY);
    expect(e.gates.map((g) => g.id)).toEqual(GATE_ORDER);
    expect(e.gates.every((g) => g.passed && g.blockingCount === 0)).toBe(true);
    expect(e).toMatchObject({ passed: true, preReleasePassed: true, blockingSummary: '' });
  });

  it('reports preReleasePassed while only the receipt gate fails before sealing', () => {
    const e = evaluateClosureGates(cleanUnsealed(), HASH_KEY);
    expect(e.preReleasePassed).toBe(true);
    expect(e.passed).toBe(false);
    expect(gate(e, 'RECEIPT_SEALED_AND_VALID')).toMatchObject({ passed: false, blockingCount: 1 });
    expect(e.blockingSummary).toBe('No sealed release receipt');
  });

  const isolated: Array<[GateId, (b: CaseBundle) => CaseBundle, number, string]> = [
    [
      'RECORDS_OR_DETERMINATION',
      (b) => ({ ...b, records: [] }),
      1,
      'No responsive records ingested and no signed no-responsive-records determination'
    ],
    [
      'PII_RADAR_RESOLVED',
      (b) => ({ ...b, findings: [...b.findings, finding('pii-3', 'DETECTED'), finding('pii-4', 'DETECTED')] }),
      2,
      '2 PII Radar findings unresolved'
    ],
    [
      'PROPOSALS_DECIDED',
      (b) => ({ ...b, redactions: [...b.redactions, redaction('red-3', 'PENDING')] }),
      1,
      '1 redaction proposal pending officer decision'
    ],
    [
      'CONFLICTS_ACKNOWLEDGED',
      (b) => ({ ...b, conflicts: [...b.conflicts, conflict('conf-3', 'ACTIVE', false), conflict('conf-4', 'ACTIVE', false), conflict('conf-5', 'ACTIVE', false)] }),
      3,
      '3 precedent conflicts unacknowledged'
    ],
    [
      'NO_ACTIVE_HOLD',
      (b) => ({
        ...b,
        case: { ...b.case, holds: [...b.case.holds, { id: 'h2', startedOn: '2025-03-12', resumedOn: null, reason: 'Clarification', actorAccountId: 'acct' }] }
      }),
      1,
      '1 clarification hold active'
    ]
  ];

  it.each(isolated)('fails %s in isolation with the correct count and summary', (id, mutate, count, reason) => {
    // Evaluated before sealing: the targeted gate and the receipt gate are the only failures.
    const e = evaluateClosureGates(mutate(cleanUnsealed()), HASH_KEY);
    const target = gate(e, id);
    expect(target).toMatchObject({ passed: false, blockingCount: count, reason });
    const failing = e.gates.filter((g) => !g.passed).map((g) => g.id);
    expect(failing).toEqual([id, 'RECEIPT_SEALED_AND_VALID']);
    expect(e.preReleasePassed).toBe(false);
    expect(e.blockingSummary).toBe(`${reason}; No sealed release receipt`);
  });

  it('fails only the receipt gate when the sealed state is tampered', () => {
    const s = seal(cleanUnsealed());
    const tampered: CaseBundle = { ...s, redactions: s.redactions.map((r) => (r.id === 'red-2' ? { ...r, humanDecision: 'UPHELD' } : r)) };
    const e = evaluateClosureGates(tampered, HASH_KEY);
    expect(e.gates.filter((g) => !g.passed).map((g) => g.id)).toEqual(['RECEIPT_SEALED_AND_VALID']);
    expect(e.preReleasePassed).toBe(true);
    expect(e.blockingSummary).toBe('Release receipt failed integrity verification');
  });

  it('a signed no-records determination satisfies gate 1', () => {
    const b: CaseBundle = {
      ...cleanUnsealed(),
      records: [],
      findings: [],
      redactions: [],
      case: {
        ...baseCase(),
        noResponsiveRecordsDetermination: { signed: true, rationale: 'Search found nothing', officerAccountId: 'acct', signedAt: '2025-03-10T00:00:00Z' }
      }
    };
    expect(gate(evaluateClosureGates(b, HASH_KEY), 'RECORDS_OR_DETERMINATION')).toMatchObject({ passed: true });
    const unsigned: CaseBundle = { ...b, case: { ...b.case, noResponsiveRecordsDetermination: { ...b.case.noResponsiveRecordsDetermination!, signed: false } } };
    expect(gate(evaluateClosureGates(unsigned, HASH_KEY), 'RECORDS_OR_DETERMINATION').passed).toBe(false);
  });

  it('acknowledged active conflicts satisfy gate 4 and RESOLVED conflicts are ignored', () => {
    const b = cleanUnsealed();
    expect(gate(evaluateClosureGates(b, HASH_KEY), 'CONFLICTS_ACKNOWLEDGED')).toMatchObject({ passed: true, blockingCount: 0 });
    const resolvedOnly: CaseBundle = { ...b, conflicts: [conflict('conf-9', 'RESOLVED', false)] };
    expect(gate(evaluateClosureGates(resolvedOnly, HASH_KEY), 'CONFLICTS_ACKNOWLEDGED').passed).toBe(true);
  });

  it('treats COVERED_BY_REDACTION findings and SUPERSEDED proposals as resolved for gates 2 and 3', () => {
    const b: CaseBundle = {
      ...cleanUnsealed(),
      findings: [finding('pii-covered', 'COVERED_BY_REDACTION')],
      redactions: [redaction('red-upheld', 'UPHELD'), redaction('red-superseded', 'SUPERSEDED')]
    };
    const evaluation = evaluateClosureGates(b, HASH_KEY);
    expect(gate(evaluation, 'PII_RADAR_RESOLVED')).toMatchObject({ passed: true, blockingCount: 0 });
    expect(gate(evaluation, 'PROPOSALS_DECIDED')).toMatchObject({ passed: true, blockingCount: 0 });
    expect(evaluation.preReleasePassed).toBe(true);
  });

  it('lists every failing reason in gate order', () => {
    const b: CaseBundle = {
      ...cleanUnsealed(),
      records: [],
      findings: [finding('pii-9', 'DETECTED')],
      redactions: [redaction('red-9', 'PENDING'), redaction('red-8', 'PENDING')]
    };
    expect(evaluateClosureGates(b, HASH_KEY).blockingSummary).toBe(
      'No responsive records ingested and no signed no-responsive-records determination; 1 PII Radar finding unresolved; 2 redaction proposals pending officer decision; No sealed release receipt'
    );
  });

  describe('stale coverage of PII findings', () => {
    it('passes a covered or converted finding while a matching UPHELD redaction spans it', () => {
      for (const status of ['COVERED_BY_REDACTION', 'CONVERTED_TO_REDACTION'] as const) {
        const b: CaseBundle = { ...cleanUnsealed(), findings: [finding('pii-x', status)], redactions: [redaction('red-1', 'UPHELD')] };
        expect(gate(evaluateClosureGates(b, HASH_KEY), 'PII_RADAR_RESOLVED')).toMatchObject({ passed: true, blockingCount: 0 });
      }
    });

    it('accepts a wider UPHELD redaction that contains the finding', () => {
      const wide = { ...redaction('red-wide', 'UPHELD'), startOffset: 9, endOffset: 30 };
      const b: CaseBundle = { ...cleanUnsealed(), findings: [finding('pii-x', 'COVERED_BY_REDACTION')], redactions: [wide] };
      expect(gate(evaluateClosureGates(b, HASH_KEY), 'PII_RADAR_RESOLVED').passed).toBe(true);
    });

    it('blocks a covered finding whose redaction was REJECTED, absent, partial, or in another paragraph', () => {
      const variants: RedactionItem[][] = [
        [redaction('red-1', 'REJECTED')],
        [],
        [{ ...redaction('red-1', 'UPHELD'), startOffset: 14 }],
        [{ ...redaction('red-1', 'UPHELD'), paragraphId: 'P-02' }],
        [{ ...redaction('red-1', 'UPHELD'), recordId: 'rec-bbbbbbbbbbbbbbbb' }]
      ];
      for (const redactions of variants) {
        const b: CaseBundle = { ...cleanUnsealed(), findings: [finding('pii-x', 'COVERED_BY_REDACTION')], redactions };
        const e = evaluateClosureGates(b, HASH_KEY);
        expect(gate(e, 'PII_RADAR_RESOLVED')).toMatchObject({
          passed: false,
          blockingCount: 1,
          reason: '1 PII Radar finding unresolved (1 claims a redaction that no longer covers it)'
        });
        expect(e.preReleasePassed).toBe(false);
      }
    });

    it('counts open and stale findings together and keeps DISMISSED resolved', () => {
      const b: CaseBundle = {
        ...cleanUnsealed(),
        findings: [finding('pii-a', 'DETECTED'), finding('pii-b', 'CONVERTED_TO_REDACTION'), finding('pii-c', 'COVERED_BY_REDACTION'), finding('pii-d', 'DISMISSED')],
        redactions: [redaction('red-1', 'REJECTED')]
      };
      expect(gate(evaluateClosureGates(b, HASH_KEY), 'PII_RADAR_RESOLVED')).toMatchObject({
        passed: false,
        blockingCount: 3,
        reason: '3 PII Radar findings unresolved (2 claim redactions that no longer cover them)'
      });
      const dismissedOnly: CaseBundle = { ...cleanUnsealed(), findings: [finding('pii-d', 'DISMISSED')], redactions: [] };
      expect(gate(evaluateClosureGates(dismissedOnly, HASH_KEY), 'PII_RADAR_RESOLVED').passed).toBe(true);
    });
  });
});
