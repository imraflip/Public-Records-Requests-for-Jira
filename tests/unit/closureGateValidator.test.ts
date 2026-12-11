import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/kvsRepository', () => ({
  getCase: vi.fn(),
  loadCaseBundle: vi.fn(),
  getOrCreateHashKey: vi.fn(),
  recordGateSeen: vi.fn()
}));
vi.mock('../../src/domain/closureGate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/domain/closureGate')>();
  return { ...actual, evaluateClosureGates: vi.fn(actual.evaluateClosureGates) };
});

import { getCase, getOrCreateHashKey, loadCaseBundle, recordGateSeen } from '../../src/storage/kvsRepository';
import { evaluateClosureGates } from '../../src/domain/closureGate';
import { BLOCKED_PREFIX, FAIL_CLOSED_MESSAGE, run } from '../../src/workflow/closureGateValidator';
import { computeClockSnapshot } from '../../src/domain/clockEngine';
import { normalizeRecord } from '../../src/domain/normalizer';
import { sealReceipt } from '../../src/domain/receiptEngine';
import type { CaseBundle, PiiFinding, PrrCase, RedactionItem, ResponsiveRecord } from '../../src/domain/types';

const HASH_KEY = 'fedcba9876543210'.repeat(4);
const NOW_MS = 1_900_000_000_000;
const NOW_ISO = new Date(NOW_MS).toISOString();
const RECEIVED_ON = new Date(NOW_MS - 10 * 86_400_000).toISOString().slice(0, 10);
const TODAY = NOW_ISO.slice(0, 10);
const SSN = '412-55-8192';
const KEY = 'PRR-7';

const mGetCase = vi.mocked(getCase);
const mLoad = vi.mocked(loadCaseBundle);
const mHashKey = vi.mocked(getOrCreateHashKey);
const mSeen = vi.mocked(recordGateSeen);

function record(): ResponsiveRecord {
  const res = normalizeRecord({
    recordId: 'rec-aaaaaaaaaaaaaaaa',
    issueKey: KEY,
    rawText: `Employee SSN ${SSN} on file.\n\nAll other text is public.`,
    title: 'Memo',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'p',
    importedAt: NOW_ISO,
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  return JSON.parse(JSON.stringify(res.record)) as ResponsiveRecord;
}

function caseRecord(status: PrrCase['status']): PrrCase {
  return {
    issueKey: KEY,
    requestTitle: 'Inspection records',
    status,
    revision: 4,
    timeZone: 'UTC',
    receivedOn: RECEIVED_ON,
    baseBusinessDays: 20,
    useFederalHolidays: true,
    customHolidays: [],
    holds: [],
    extensions: [],
    records: [],
    noResponsiveRecordsDetermination: null,
    createdAt: NOW_ISO,
    createdBy: 'acct',
    finalizedAt: null,
    finalizedOn: null,
    officerAccountId: null,
    isDemo: false,
    demoSeedId: null
  };
}

const upheld: RedactionItem = {
  id: 'red-1',
  issueKey: KEY,
  recordId: 'rec-aaaaaaaaaaaaaaaa',
  paragraphId: 'P-01',
  exactQuote: SSN,
  startOffset: 13,
  endOffset: 24,
  exemptionCode: 'b(6)',
  rationale: 'Personal identifier of a private individual',
  source: 'PII_RADAR',
  humanDecision: 'UPHELD',
  proposedBy: 'acct',
  proposedAt: NOW_ISO,
  decidedBy: 'acct',
  decidedAt: NOW_ISO
};

const detected: PiiFinding = {
  id: 'pii-1',
  recordId: 'rec-aaaaaaaaaaaaaaaa',
  paragraphId: 'P-01',
  piiType: 'SSN',
  exactQuote: SSN,
  startOffset: 13,
  endOffset: 24,
  suggestedExemptionCode: 'b(6)',
  status: 'DETECTED'
};

function openBundle(): CaseBundle {
  return {
    case: { ...caseRecord('REVIEWING'), holds: [{ id: 'h1', startedOn: RECEIVED_ON, resumedOn: null, reason: 'Clarify scope', actorAccountId: 'acct' }] },
    records: [record()],
    findings: [detected],
    redactions: [{ ...upheld, id: 'red-p', humanDecision: 'PENDING' }],
    conflicts: [],
    receipt: null
  };
}

function sealedBundle(): CaseBundle {
  const base: CaseBundle = {
    case: { ...caseRecord('RELEASED'), finalizedAt: NOW_ISO, finalizedOn: TODAY, officerAccountId: 'acct' },
    records: [record()],
    findings: [{ ...detected, status: 'CONVERTED_TO_REDACTION' }],
    redactions: [upheld],
    conflicts: [],
    receipt: null
  };
  const snapshot = computeClockSnapshot({
    receivedOn: RECEIVED_ON,
    baseBusinessDays: 20,
    useFederalHolidays: true,
    customHolidays: [],
    holds: [],
    extensions: [],
    asOfDate: TODAY,
    caseStatus: 'RELEASED'
  });
  const receipt = sealReceipt(base, { finalizedAt: NOW_ISO, officerAccountId: 'acct', statutoryClockSnapshot: snapshot }, NOW_ISO, HASH_KEY);
  return { ...base, receipt };
}

function track(bundle: CaseBundle): void {
  mGetCase.mockResolvedValue(bundle.case);
  mLoad.mockResolvedValue({ bundle, revisions: { case: bundle.case.revision, findings: {}, redactions: {}, conflicts: 0 } });
}

beforeEach(() => {
  vi.resetAllMocks();
  mHashKey.mockResolvedValue(HASH_KEY);
  mSeen.mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('closure gate workflow validator', () => {
  it('passes an untracked issue without loading the bundle or the hash key', async () => {
    mGetCase.mockResolvedValue(null);
    expect(await run({ issue: { id: '10001', key: 'OPS-12' }, transition: { to: { id: '31' } } })).toEqual({ result: true });
    expect(mGetCase).toHaveBeenCalledWith('OPS-12');
    expect(mLoad).not.toHaveBeenCalled();
    expect(mHashKey).not.toHaveBeenCalled();
    expect(mSeen).not.toHaveBeenCalled();
  });

  it('returns the untracked pass-through before any marker work, even when markers would fail', async () => {
    mGetCase.mockResolvedValue(null);
    mSeen.mockRejectedValue(new Error('would fail'));
    expect(await run({ issue: { key: 'OPS-12' }, transition: { id: '31' } })).toEqual({ result: true });
    expect(mSeen).not.toHaveBeenCalled();
  });

  it('records a gate-seen marker for the tracked case project with the transition id', async () => {
    track(openBundle());
    await run({ issue: { key: KEY }, transition: { id: 31 } });
    expect(mSeen).toHaveBeenCalledTimes(1);
    expect(mSeen.mock.calls[0]![0]).toBe('PRR');
    expect(mSeen.mock.calls[0]![2]).toEqual({ transitionId: '31' });
  });

  it('never lets a marker failure change the result, and logs only the error name', async () => {
    mSeen.mockRejectedValue(new Error('kvs marker secret detail'));
    track(openBundle());
    const blocked = await run({ issue: { key: KEY } });
    expect(blocked.result).toBe(false);
    expect(blocked.errorMessage!.slice(0, BLOCKED_PREFIX.length)).toBe(BLOCKED_PREFIX);
    track(sealedBundle());
    expect(await run({ issue: { key: KEY } })).toEqual({ result: true });
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('secret detail');
  });

  it('passes a missing or invalid issue key without reading storage', async () => {
    for (const event of [undefined, null, {}, { issue: null }, { issue: { id: '1' } }, { issue: { key: 'not a key' } }, { issue: { key: 42 } }, 'PRR-1']) {
      expect(await run(event)).toEqual({ result: true });
    }
    expect(mGetCase).not.toHaveBeenCalled();
  });

  it('blocks a tracked case with open gates and names every failing gate reason', async () => {
    track(openBundle());
    const res = await run({ issue: { key: KEY } });
    expect(res.result).toBe(false);
    expect(res.errorMessage!.slice(0, BLOCKED_PREFIX.length)).toBe(BLOCKED_PREFIX);
    for (const reason of [
      '1 PII Radar finding unresolved',
      '1 redaction proposal pending officer decision',
      '1 clarification hold active',
      'No sealed release receipt'
    ]) {
      expect(res.errorMessage).toContain(reason);
    }
    expect(res.errorMessage).not.toContain(SSN);
    expect(res.errorMessage).not.toContain('41255');
  });

  it('passes a sealed case whose receipt verifies', async () => {
    track(sealedBundle());
    expect(await run({ issue: { key: KEY } })).toEqual({ result: true });
  });

  it('blocks a sealed case whose stored record was tampered with', async () => {
    const b = sealedBundle();
    b.records[0]!.paragraphs[1]!.text = 'All other text is public, and amended.';
    track(b);
    const res = await run({ issue: { key: KEY } });
    expect(res).toEqual({ result: false, errorMessage: `${BLOCKED_PREFIX}Release receipt failed integrity verification` });
  });

  it('fails closed when storage throws, during the lookup or after the case is known', async () => {
    mGetCase.mockRejectedValue(new Error('kvs down'));
    expect(await run({ issue: { key: KEY } })).toEqual({ result: false, errorMessage: FAIL_CLOSED_MESSAGE });

    mGetCase.mockResolvedValue(caseRecord('REVIEWING'));
    mLoad.mockRejectedValue(new Error('kvs down'));
    expect(await run({ issue: { key: KEY } })).toEqual({ result: false, errorMessage: FAIL_CLOSED_MESSAGE });

    mLoad.mockResolvedValue(null);
    expect(await run({ issue: { key: KEY } })).toEqual({ result: false, errorMessage: FAIL_CLOSED_MESSAGE });

    track(openBundle());
    mHashKey.mockRejectedValue(new Error('secret store down'));
    expect(await run({ issue: { key: KEY } })).toEqual({ result: false, errorMessage: FAIL_CLOSED_MESSAGE });
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('kvs down');
  });

  it('caps the error message at 1000 characters', async () => {
    track(openBundle());
    vi.mocked(evaluateClosureGates).mockReturnValueOnce({ passed: false, preReleasePassed: false, gates: [], blockingSummary: 'x'.repeat(5000) });
    const res = await run({ issue: { key: KEY } });
    expect(res.result).toBe(false);
    expect(res.errorMessage).toHaveLength(1000);
    expect(res.errorMessage!.slice(0, BLOCKED_PREFIX.length)).toBe(BLOCKED_PREFIX);
  });
});
