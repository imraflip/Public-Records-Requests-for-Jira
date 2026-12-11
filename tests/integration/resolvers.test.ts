import { beforeEach, describe, expect, it, vi } from 'vitest';

const registry = vi.hoisted(() => ({ keys: [] as string[] }));

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);
vi.mock('@forge/resolver', async (importOriginal) => {
  const actual = await importOriginal<{ default: new () => { define(k: string, cb: unknown): unknown } }>();
  class RecordingResolver extends actual.default {
    define(key: string, cb: unknown) {
      registry.keys.push(key);
      return super.define(key, cb);
    }
  }
  return { ...actual, default: RecordingResolver };
});

import { ACCOUNT_ID, forge, on } from './support/fakeForge';
import { handler } from '../../src/index';

const EXPECTED_KEYS = [
  'ping',
  'getWorkspaceBootstrap',
  'resolveUserDisplayNames',
  'createCase',
  'getCaseBundle',
  'getCaseSummary',
  'ingestRecord',
  'previewIngestSource',
  'listIssueAttachments',
  'rescanPii',
  'searchConfluencePages',
  'listConfluenceSpaces',
  'resolvePiiFinding',
  'createManualRedaction',
  'decideRedaction',
  'acknowledgeConflict',
  'pauseHold',
  'resumeHold',
  'grantExtension',
  'signNoResponsiveRecords',
  'transitionCaseStatus',
  'simulateClosureGate',
  'listIssueTransitions',
  'executeIssueTransition',
  'seedRealisticDemo',
  'resetDemo',
  'finalizeRelease',
  'verifyReceiptIntegrity',
  'getReleasePacket',
  'syncCaseClosure',
  'untrackCase',
  'getGateAttachPlan',
  'attachClosureGate',
  'removeClosureGate',
  'startAiReview',
  'getAiReviewJob'
];

type Envelope = { ok: true; data: any } | { ok: false; errorCode: string; message: string; details?: Record<string, unknown> };

async function invoke(
  functionKey: string,
  payload: unknown,
  opts: { accountId?: string | null; projectKey?: string | null } = {}
): Promise<Envelope> {
  const accountId = opts.accountId === undefined ? ACCOUNT_ID : opts.accountId;
  const projectKey = opts.projectKey === undefined ? 'PRR' : opts.projectKey;
  const context = projectKey === null ? {} : { extension: { type: 'jira:projectPage', project: { key: projectKey, id: '10000' } } };
  const runtime = accountId === null ? {} : { principal: { accountId } };
  return (await handler({ call: { functionKey, payload: payload as never }, context: context as never }, runtime)) as Envelope;
}

beforeEach(() => forge.reset());

describe('resolver registration', () => {
  it('registers exactly the expected keys', () => {
    expect([...registry.keys].sort()).toEqual([...EXPECTED_KEYS].sort());
    expect(new Set(registry.keys).size).toBe(registry.keys.length);
    expect(registry.keys).toHaveLength(36);
  });

  it('answers ping inside the envelope', async () => {
    expect(await invoke('ping', undefined)).toEqual({ ok: true, data: { status: 'ok', service: 'public-records-requests-for-jira' } });
  });
});

describe('envelope', () => {
  it('returns UNAUTHENTICATED without a runtime principal for every key', async () => {
    for (const key of EXPECTED_KEYS) {
      expect(await invoke(key, {}, { accountId: null }), key).toEqual({
        ok: false,
        errorCode: 'UNAUTHENTICATED',
        message: 'Sign in to Jira to use Public Records Requests.'
      });
    }
    expect(forge.httpCalls).toEqual([]);
  });

  it('rejects malformed payloads with INVALID_PAYLOAD before any product call', async () => {
    const cases: Array<[string, unknown]> = [
      ['createCase', { mode: 'CREATE_ISSUE', requestTitle: 42 }],
      ['getCaseBundle', { issueKey: 'not a key' }],
      ['getCaseSummary', {}],
      ['simulateClosureGate', { issueKey: ['PRR-1'] }],
      ['ingestRecord', { issueKey: 'PRR-1', expectedCaseRevision: 1, source: { type: 'FTP' } }],
      ['ingestRecord', { issueKey: 'PRR-1', expectedCaseRevision: 0, source: { type: 'STRUCTURED_PASTE', title: 't', rawText: 'x' } }],
      ['ingestRecord', { issueKey: 'PRR-1', expectedCaseRevision: 1, source: { type: 'CONFLUENCE_PAGE', pageId: '12/../3' } }],
      ['ingestRecord', { issueKey: 'PRR-1', expectedCaseRevision: 1, source: { type: 'STRUCTURED_PASTE', title: 't', rawText: 5 } }],
      ['ingestRecord', { issueKey: 'PRR-1', expectedCaseRevision: 1, source: { type: 'EMAIL_PASTE', rawText: 'x', format: 'MSG' } }],
      ['ingestRecord', { issueKey: 'PRR-1', expectedCaseRevision: 1, source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'PRR-2', attachmentId: '10/../1' } }],
      ['previewIngestSource', { issueKey: 'PRR-1', source: { type: 'EMAIL_PASTE', rawText: 7, format: 'PASTE' } }],
      ['previewIngestSource', { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'bad key', attachmentId: '1' } }],
      ['listIssueAttachments', { caseIssueKey: 'PRR-1', sourceIssueKey: 'PRR-2?x=1' }],
      ['listIssueAttachments', { sourceIssueKey: 'PRR-2' }],
      ['rescanPii', { issueKey: 'PRR-1', expectedCaseRevision: 1, recordId: 'REC_UPPER' }],
      ['resolvePiiFinding', { issueKey: 'PRR-1', expectedCaseRevision: 1, recordId: 'rec-1', findingId: 'pii-1', action: 'MAYBE' }],
      ['createManualRedaction', { issueKey: 'PRR-1', expectedCaseRevision: 1, recordId: 'rec-1', paragraphId: 'P1', exactQuote: 'x', exemptionCode: 'b(4)', rationale: 'r' }],
      ['createManualRedaction', { issueKey: 'PRR-1', expectedCaseRevision: 1, recordId: 'rec-1', paragraphId: 'P-01', exactQuote: 'x', exemptionCode: 'b(99)', rationale: 'r' }],
      ['decideRedaction', { issueKey: 'PRR-1', expectedCaseRevision: 1, recordId: 'rec-1', redactionId: 'red-1', decision: 'PENDING' }],
      ['acknowledgeConflict', { issueKey: 'PRR-1', expectedCaseRevision: 1, conflictId: 'conf-1' }],
      ['pauseHold', { issueKey: 'PRR-1', expectedCaseRevision: 1, reason: 'x'.repeat(2001) }],
      ['resumeHold', { issueKey: 'PRR-1', expectedCaseRevision: '1' }],
      ['grantExtension', { issueKey: 'PRR-1', expectedCaseRevision: 1, addedBusinessDays: 61, statutoryBasis: 'unusual circumstances' }],
      ['signNoResponsiveRecords', { issueKey: 'PRR-1', expectedCaseRevision: 1 }],
      ['transitionCaseStatus', { issueKey: 'PRR-1', expectedCaseRevision: 1, to: 'DONE' }],
      ['listIssueTransitions', { issueKey: 'PRR-1/../2' }],
      ['executeIssueTransition', { issueKey: 'PRR-1', transitionId: '1;2' }],
      ['searchConfluencePages', { spaceId: 'ab' }],
      ['listConfluenceSpaces', { cursor: 7 }],
      ['getCaseBundle', 'PRR-1'],
      ['resolveUserDisplayNames', { accountIds: 'bad' }],
      ['resolveUserDisplayNames', { accountIds: ['bad/id'] }],
      ['seedRealisticDemo', {}],
      ['resetDemo', {}],
      ['finalizeRelease', { issueKey: 'PRR-1', expectedCaseRevision: 1, delivery: { channel: 'EMAIL' } }],
      ['finalizeRelease', { issueKey: 'PRR-1', expectedCaseRevision: 1, delivery: { channel: 'CONFLUENCE_PAGE', spaceId: '12/../3' } }],
      ['finalizeRelease', { issueKey: 'PRR-1', expectedCaseRevision: 0, delivery: { channel: 'JIRA_COMMENT' } }],
      ['verifyReceiptIntegrity', { issueKey: 'prr-1' }],
      ['getReleasePacket', {}],
      ['syncCaseClosure', { issueKey: 7 }],
      ['untrackCase', { issueKey: 'PRR-1', expectedCaseRevision: 1, confirmIssueKey: 'PRR-2' }],
      ['untrackCase', { issueKey: 'PRR-1', expectedCaseRevision: 0, confirmIssueKey: 'PRR-1' }]
    ];
    for (const [key, payload] of cases) {
      forge.httpCalls.length = 0;
      const projectKey = key === 'seedRealisticDemo' || key === 'resetDemo' ? null : 'PRR';
      const res = await invoke(key, payload, { projectKey });
      expect(res, `${key} ${JSON.stringify(payload)}`).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
      expect(forge.httpCalls, key).toEqual([]);
    }
  });

  it('maps an unexpected failure to INTERNAL_ERROR without leaking its message or stack', async () => {
    on('jira', 'GET', /^\/rest\/api\/3\/mypermissions$/, () => {
      throw new TypeError('secret internal detail at /srv/app.js:42');
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await invoke('getCaseBundle', { issueKey: 'PRR-1' });
    expect(res).toEqual({ ok: false, errorCode: 'INTERNAL_ERROR', message: 'Something went wrong while processing the request. Try again.' });
    expect(JSON.stringify(res)).not.toContain('secret internal detail');
    expect(JSON.stringify(res)).not.toContain('stack');
    expect(errSpy).toHaveBeenCalledWith('PRR resolver failure', 'TypeError');
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('secret internal detail');
  });
});

describe('installation hash key confinement', () => {
  it('never returns the hash key across seed, bundle, summary, simulate and bootstrap', async () => {
    const responses: string[] = [];
    const record = async (key: string, payload: unknown, opts?: { projectKey?: string | null }) => {
      const res = await invoke(key, payload, opts);
      responses.push(JSON.stringify(res));
      return res;
    };
    const seeded = await record('seedRealisticDemo', {});
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    for (const entry of seeded.data.entries as Array<{ issueKey: string }>) {
      const bundle = await record('getCaseBundle', { issueKey: entry.issueKey });
      expect(bundle.ok).toBe(true);
      await record('getCaseSummary', { issueKey: entry.issueKey });
      await record('simulateClosureGate', { issueKey: entry.issueKey });
    }
    await record('getWorkspaceBootstrap', {});
    await record('seedRealisticDemo', {});

    const hashKey = forge.secrets.get('prr:secret:hash-key') as string;
    expect(hashKey).toMatch(/^[0-9a-f]{64}$/);
    for (const r of responses) expect(r).not.toContain(hashKey);
  });

  it('exposes only the digest and seal time of a receipt', async () => {
    const seeded = await invoke('seedRealisticDemo', {});
    if (!seeded.ok) throw new Error(seeded.errorCode);
    const key = (seeded.data.entries as Array<{ demoSeedId: string; issueKey: string }>).find((e) => e.demoSeedId === 'demo-prior-contract-precedent')!.issueKey;
    const res = await invoke('getCaseBundle', { issueKey: key });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.receipt).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/), sealedAt: expect.any(String) });
    const json = JSON.stringify(res);
    expect(json).not.toContain('canonicalJson');
    expect(json).not.toContain('"payload"');
    expect(json).not.toContain('quoteHash');
  });
});
