import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);
vi.mock('../../src/domain/exemptions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/domain/exemptions')>();
  return { ...actual, assertNoQuoteLeak: vi.fn(actual.assertNoQuoteLeak) };
});

import { FIXED_NOW_ISO, FIXED_NOW_MS, actor, forge } from './support/fakeForge';
import {
  type ActorContext,
  RELOAD_MESSAGE,
  acknowledgeConflict,
  createCase,
  createManualRedaction,
  decideRedaction,
  executeIssueTransition,
  getCaseBundle,
  getCaseSummary,
  getWorkspaceBootstrap,
  grantExtension,
  listIssueTransitions,
  pauseHold,
  resolvePiiFinding,
  resolveUserDisplayNames,
  resumeHold,
  signNoResponsiveRecords,
  simulateClosureGate,
  toFailure,
  transitionCaseStatus,
  untrackCase
} from '../../src/services/caseService';
import { ingestRecord, rescanPii } from '../../src/services/ingestionService';
import { assertNoQuoteLeak } from '../../src/domain/exemptions';
import { addDays, isoDateInTimeZone } from '../../src/domain/clockEngine';
import { buildPrecedentEntries } from '../../src/domain/precedentEngine';
import { normalizeRecord } from '../../src/domain/normalizer';
import { DomainError, type RedactionItem } from '../../src/domain/types';
import { appendPrecedents, getOrCreateHashKey, getRedactions, putRedactions } from '../../src/storage/kvsRepository';

type Fn = (a: ActorContext, p: unknown) => Promise<unknown>;
type Envelope = { ok: true; data: any } | { ok: false; errorCode: string; message: string; details?: Record<string, unknown> };

async function run(fn: Fn, payload: unknown, who: ActorContext = actor()): Promise<Envelope> {
  try {
    return { ok: true, data: await fn(who, payload) };
  } catch (e) {
    return toFailure(e);
  }
}

function data(res: Envelope): any {
  if (!res.ok) throw new Error(`expected success, got ${res.errorCode}: ${res.message}`);
  return res.data;
}

const KEY = 'PRR-1';
const SSN = '412-55-8192';
const RECORD_TEXT = [`Inspector SSN ${SSN} signed the report.`, 'Vendor unit price $48.10 per ton was negotiated.', 'The council approved the plan.'].join('\n\n');
const GOOD_RATIONALE = 'Protected personal identifier of a private individual.';

async function newCase(extra: Record<string, unknown> = {}, issueKey = KEY, who: ActorContext = actor()): Promise<any> {
  if (!forge.site.issues.has(issueKey)) forge.addIssue(issueKey, 'Request');
  return data(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey, requestTitle: 'Bridge records', ...extra }, who));
}

async function caseWithRecord(): Promise<{ rev: number; recordId: string; view: any }> {
  const created = await newCase();
  const ing = data(await run(ingestRecord as Fn, { issueKey: KEY, expectedCaseRevision: created.revision, source: { type: 'STRUCTURED_PASTE', title: 'Memo', rawText: RECORD_TEXT } }));
  return { rev: ing.view.revision, recordId: ing.recordId, view: ing.view };
}

function caseWrites(): number {
  return forge.kvsCalls.writes.filter((k) => k === `prr:case:${KEY}`).length;
}

async function injectPending(
  recordId: string,
  quote: string,
  paragraphId: string,
  start: number,
  rationale = 'Confidential commercial pricing information.',
  id = 'red-pending0000000001'
): Promise<RedactionItem> {
  const list = await getRedactions(KEY, recordId);
  const item: RedactionItem = {
    id,
    issueKey: KEY,
    recordId,
    paragraphId,
    exactQuote: quote,
    startOffset: start,
    endOffset: start + quote.length,
    exemptionCode: 'b(4)',
    rationale,
    source: 'ROVO_AGENT',
    humanDecision: 'PENDING',
    proposedBy: 'rovo-agent',
    proposedAt: FIXED_NOW_ISO
  };
  await putRedactions(KEY, recordId, [...list.items, item], list.revision);
  return item;
}

/** Indexes a foreign released case that withheld "unit price $48.10" and released "The council approved the plan." */
async function seedForeignPrecedent(): Promise<void> {
  const hashKey = await getOrCreateHashKey();
  const res = normalizeRecord({
    recordId: 'rec-foreign000000001',
    issueKey: 'OLD-1',
    rawText: 'The council approved the plan.\n\nOld vendor unit price $48.10 offered.',
    title: 'Old',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'old',
    importedAt: FIXED_NOW_ISO,
    importedBy: 'someone'
  });
  if (!res.ok) throw new Error('normalize failed');
  const p2 = res.record.paragraphs[1]!;
  const quote = 'unit price $48.10';
  const start = p2.text.indexOf(quote);
  const upheld: RedactionItem = {
    id: 'red-foreign000000001',
    issueKey: 'OLD-1',
    recordId: res.record.recordId,
    paragraphId: p2.id,
    exactQuote: quote,
    startOffset: start,
    endOffset: start + quote.length,
    exemptionCode: 'b(4)',
    rationale: 'Confidential commercial pricing information.',
    source: 'OFFICER_MANUAL',
    humanDecision: 'UPHELD',
    proposedBy: 'someone',
    proposedAt: FIXED_NOW_ISO
  };
  await appendPrecedents(buildPrecedentEntries({ caseKey: 'OLD-1', releasedAt: FIXED_NOW_ISO, records: [res.record], redactions: [upheld], hashKey }));
}

beforeEach(() => {
  forge.reset();
  vi.mocked(assertNoQuoteLeak).mockClear();
});

// ---------------------------------------------------------------------------

describe('createCase', () => {
  it('stores the payload time zone and derives receivedOn in that zone', async () => {
    const view = await newCase({ timeZone: 'Pacific/Auckland' });
    const auckland = isoDateInTimeZone(FIXED_NOW_ISO, 'Pacific/Auckland');
    expect(auckland).not.toBe(isoDateInTimeZone(FIXED_NOW_ISO, 'UTC'));
    expect(view.case).toMatchObject({ timeZone: 'Pacific/Auckland', receivedOn: auckland, status: 'INTAKE', isDemo: false, revision: 1 });
    expect(view.clock.asOfDate).toBe(auckland);
  });

  it('falls back to the profile time zone, then UTC', async () => {
    forge.site.timeZone = 'Pacific/Auckland';
    expect((await newCase({}, 'PRR-2')).case.timeZone).toBe('Pacific/Auckland');
    forge.site.timeZone = null;
    const utc = await newCase({}, 'PRR-3');
    expect(utc.case.timeZone).toBe('UTC');
    expect(utc.case.receivedOn).toBe(isoDateInTimeZone(FIXED_NOW_ISO, 'UTC'));
    forge.site.timeZone = 'Not/AZone';
    expect((await newCase({}, 'PRR-4')).case.timeZone).toBe('UTC');
  });

  it('rejects a future receivedOn and an unknown time zone', async () => {
    forge.addIssue(KEY);
    const tomorrow = addDays(isoDateInTimeZone(FIXED_NOW_ISO, 'UTC'), 1);
    expect(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: KEY, requestTitle: 'x', receivedOn: tomorrow })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_PAYLOAD'
    });
    expect(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: KEY, requestTitle: 'x', timeZone: 'Mars/Base' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_TIME_ZONE'
    });
    expect(forge.store.has(`prr:case:${KEY}`)).toBe(false);
  });

  it('creates the Jira issue through createmeta in CREATE_ISSUE mode', async () => {
    const view = data(await run(createCase as Fn, { mode: 'CREATE_ISSUE', requestTitle: 'Police overtime records', requesterLabel: 'A. Reporter' }));
    expect(view.case.issueKey).toBe('PRR-1');
    expect(forge.callsTo('GET', /createmeta\/PRR\/issuetypes$/)).toHaveLength(1);
    const post = forge.callsTo('POST', /^\/rest\/api\/3\/issue$/)[0]!;
    expect((post.body as any).fields).toMatchObject({ project: { key: 'PRR' }, issuetype: { id: '10002' }, summary: 'Police overtime records' });
  });

  it('needs a project context to create an issue', async () => {
    expect(await run(createCase as Fn, { mode: 'CREATE_ISSUE', requestTitle: 'x' }, actor({ projectKey: null }))).toMatchObject({
      ok: false,
      errorCode: 'INVALID_PAYLOAD'
    });
  });

  it('rejects a second case on the same issue and an issue from another project', async () => {
    await newCase();
    expect(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: KEY, requestTitle: 'again' })).toMatchObject({
      ok: false,
      errorCode: 'CASE_ALREADY_EXISTS'
    });
    forge.addIssue('OPS-1');
    expect(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: 'OPS-1', requestTitle: 'x' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_PAYLOAD'
    });
  });

  it('validates payload shapes before any I/O', async () => {
    for (const bad of [
      { mode: 'NOPE', requestTitle: 'x' },
      { mode: 'CREATE_ISSUE' },
      { mode: 'CREATE_ISSUE', requestTitle: 'x'.repeat(256) },
      { mode: 'EXISTING_ISSUE', issueKey: 'prr-1', requestTitle: 'x' },
      { mode: 'CREATE_ISSUE', requestTitle: 'x', baseBusinessDays: 0 },
      { mode: 'CREATE_ISSUE', requestTitle: 'x', receivedOn: 'yesterday' },
      { mode: 'CREATE_ISSUE', requestTitle: 'x', customHolidays: ['nope'] }
    ]) {
      forge.httpCalls.length = 0;
      expect(await run(createCase as Fn, bad)).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
      expect(forge.httpCalls).toEqual([]);
    }
  });
});

describe('permission tiers', () => {
  it('lets a browse-only user read the summary but not the bundle or any mutation', async () => {
    const { rev, recordId, view } = await caseWithRecord();
    forge.site.issuePermissionOverrides.set(KEY, { EDIT_ISSUES: false });
    const summary = await run(getCaseSummary as Fn, { issueKey: KEY });
    expect(summary.ok).toBe(true);
    const json = JSON.stringify(summary);
    for (const p of view.records[0].paragraphs) expect(json).not.toContain(p.text);
    expect(json).not.toContain(SSN);
    expect(data(summary)).toMatchObject({ tracked: true, counts: { piiUnresolved: 1, records: 1 } });
    expect((await run(simulateClosureGate as Fn, { issueKey: KEY })).ok).toBe(true);
    expect(await run(getCaseBundle as Fn, { issueKey: KEY })).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(await run(pauseHold as Fn, { issueKey: KEY, expectedCaseRevision: rev, reason: 'Waiting on scope' })).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_PERMISSION'
    });
    expect(await run(rescanPii as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId })).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(await run(listIssueTransitions as Fn, { issueKey: KEY })).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('returns tracked:false for an untracked issue and ISSUE_NOT_ACCESSIBLE for an invisible one', async () => {
    forge.addIssue('PRR-9');
    expect(data(await run(getCaseSummary as Fn, { issueKey: 'PRR-9' }))).toEqual({ tracked: false });
    expect(await run(getCaseSummary as Fn, { issueKey: 'PRR-404' })).toMatchObject({ ok: false, errorCode: 'ISSUE_NOT_ACCESSIBLE' });
    forge.site.issuePermissionOverrides.set('PRR-9', { BROWSE_PROJECTS: false });
    expect(await run(getCaseSummary as Fn, { issueKey: 'PRR-9' })).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('bootstrap lists only this project’s cases, sorted, and needs browse on the project', async () => {
    await newCase({}, 'PRR-10');
    await newCase({}, 'PRR-2');
    await newCase({}, 'OPS-3', actor({ projectKey: 'OPS' }));
    const boot = data(await run(getWorkspaceBootstrap as Fn, {}));
    expect(boot.cases.map((c: { issueKey: string }) => c.issueKey)).toEqual(['PRR-2', 'PRR-10']);
    expect(boot).toMatchObject({
      projectKey: 'PRR',
      currentUser: { accountId: 'acct-officer-1', displayName: 'Officer One', timeZone: 'UTC' },
      permissions: { canEdit: true, canCreate: true },
      confluence: { available: true },
      demo: { seeded: false, entries: [] }
    });
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const viewerBoot = data(await run(getWorkspaceBootstrap as Fn, {}));
    expect(viewerBoot.permissions).toEqual({ canEdit: false, canCreate: false, canManageGate: false });
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ISSUES: true };
    const none = data(await run(getWorkspaceBootstrap as Fn, {}, actor({ projectKey: null })));
    expect(none.cases).toEqual([]);
    expect(none.permissions).toEqual({ canEdit: false, canCreate: false, canManageGate: false });
    forge.site.permissions.BROWSE_PROJECTS = false;
    expect(await run(getWorkspaceBootstrap as Fn, {})).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('resolveUserDisplayNames returns only displayName via .asUser() and validates accountIds', async () => {
    forge.site.users.set('acct-rafli', { displayName: 'Rafli Permana' });
    const res = data(await run(resolveUserDisplayNames as Fn, { accountIds: ['acct-rafli', 'acct-missing', 'acct-officer-1'] }));
    expect(res).toEqual({ users: { 'acct-rafli': 'Rafli Permana', 'acct-officer-1': 'Officer One' } });
    expect(JSON.stringify(res)).not.toContain('avatar');
    expect(JSON.stringify(res)).not.toContain('example.invalid');
    expect(await run(resolveUserDisplayNames as Fn, { accountIds: 'not-array' })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect(await run(resolveUserDisplayNames as Fn, { accountIds: ['bad/id'] })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
  });

  it('getCaseBundle returns the view without receipt internals', async () => {
    const { view } = await caseWithRecord();
    const bundle = data(await run(getCaseBundle as Fn, { issueKey: KEY }));
    expect(Object.keys(bundle).sort()).toEqual(['case', 'clock', 'conflicts', 'findings', 'gateAttachment', 'gates', 'receipt', 'records', 'redactions', 'refusals', 'revision']);
    expect(bundle.revision).toBe(view.revision);
    expect(bundle.receipt).toBeNull();
  });
});

describe('PII findings', () => {
  it('converts a finding into an upheld PII_RADAR redaction', async () => {
    const { rev, recordId, view } = await caseWithRecord();
    const finding = view.findings[0];
    forge.kvsCalls.writes = [];
    const next = data(
      await run(resolvePiiFinding as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId, findingId: finding.id, action: 'CONVERT', rationale: GOOD_RATIONALE })
    );
    expect(next.revision).toBe(rev + 1);
    expect(caseWrites()).toBe(1);
    expect(next.findings[0]).toMatchObject({ status: 'CONVERTED_TO_REDACTION', resolvedBy: 'acct-officer-1', resolvedAt: FIXED_NOW_ISO });
    expect(next.redactions).toHaveLength(1);
    expect(next.redactions[0]).toMatchObject({
      source: 'PII_RADAR',
      humanDecision: 'UPHELD',
      exactQuote: SSN,
      exemptionCode: 'b(6)',
      sourceFindingId: finding.id,
      proposedBy: 'acct-officer-1',
      decidedBy: 'acct-officer-1'
    });
    expect(next.redactions[0].id).toMatch(/^red-[0-9a-f]{16}$/);
    expect(await run(resolvePiiFinding as Fn, { issueKey: KEY, expectedCaseRevision: rev + 1, recordId, findingId: finding.id, action: 'DISMISS', dismissalNote: 'Already handled here.' })).toMatchObject({
      ok: false,
      errorCode: 'FINDING_ALREADY_RESOLVED'
    });
  });

  it('dismisses with a note and enforces the minimum length', async () => {
    const { rev, recordId, view } = await caseWithRecord();
    const base = { issueKey: KEY, expectedCaseRevision: rev, recordId, findingId: view.findings[0].id, action: 'DISMISS' };
    expect(await run(resolvePiiFinding as Fn, { ...base, dismissalNote: 'short' })).toMatchObject({ ok: false, errorCode: 'ACK_NOTE_TOO_SHORT' });
    const next = data(await run(resolvePiiFinding as Fn, { ...base, dismissalNote: 'Public employee badge number, not personal.' }));
    expect(next.findings[0]).toMatchObject({ status: 'DISMISSED', dismissalNote: 'Public employee badge number, not personal.' });
    expect(next.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(true);
  });

  it('rejects rationale and dismissal notes that reproduce the quote', async () => {
    const { rev, recordId, view } = await caseWithRecord();
    const base = { issueKey: KEY, expectedCaseRevision: rev, recordId, findingId: view.findings[0].id };
    expect(await run(resolvePiiFinding as Fn, { ...base, action: 'CONVERT', rationale: `The SSN ${SSN} is private.` })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    expect(await run(resolvePiiFinding as Fn, { ...base, action: 'DISMISS', dismissalNote: 'Number 412 55 8192 is fine.' })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    expect(await run(resolvePiiFinding as Fn, { ...base, findingId: 'pii-missing', action: 'DISMISS', dismissalNote: 'Long enough note.' })).toMatchObject({
      ok: false,
      errorCode: 'FINDING_NOT_FOUND'
    });
  });
});

describe('manual redactions and decisions', () => {
  it('creates an upheld manual redaction and rejects duplicates', async () => {
    const { rev, recordId } = await caseWithRecord();
    const payload = { issueKey: KEY, expectedCaseRevision: rev, recordId, paragraphId: 'P-02', exactQuote: '$48.10', exemptionCode: 'b(4)', rationale: 'Confidential vendor pricing.' };
    const next = data(await run(createManualRedaction as Fn, payload));
    expect(next.redactions[0]).toMatchObject({ source: 'OFFICER_MANUAL', humanDecision: 'UPHELD', exactQuote: '$48.10', startOffset: 18, endOffset: 24 });
    expect(await run(createManualRedaction as Fn, { ...payload, expectedCaseRevision: rev + 1 })).toMatchObject({ ok: false, errorCode: 'DUPLICATE_REDACTION' });
  });

  it('returns the target paragraph text on a non-verbatim quote', async () => {
    const { rev, recordId } = await caseWithRecord();
    const res = await run(createManualRedaction as Fn, {
      issueKey: KEY,
      expectedCaseRevision: rev,
      recordId,
      paragraphId: 'P-02',
      exactQuote: 'vendor UNIT price',
      exemptionCode: 'b(4)',
      rationale: 'Confidential vendor pricing.'
    });
    expect(res).toMatchObject({
      ok: false,
      errorCode: 'NON_VERBATIM_QUOTE',
      details: { paragraphId: 'P-02', targetParagraphText: 'Vendor unit price $48.10 per ton was negotiated.' }
    });
    expect(
      await run(createManualRedaction as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId, paragraphId: 'P-02', exactQuote: '   ', exemptionCode: 'b(4)', rationale: 'Confidential vendor pricing.' })
    ).toMatchObject({ ok: false, errorCode: 'EMPTY_QUOTE' });
    expect(
      await run(createManualRedaction as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId, paragraphId: 'P-02', exactQuote: '$48.10', startOffset: 3, exemptionCode: 'b(4)', rationale: 'Confidential vendor pricing.' })
    ).toMatchObject({ ok: false, errorCode: 'OFFSET_MISMATCH' });
    expect(
      await run(createManualRedaction as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId, paragraphId: 'P-09', exactQuote: '$48.10', exemptionCode: 'b(4)', rationale: 'Confidential vendor pricing.' })
    ).toMatchObject({ ok: false, errorCode: 'PARAGRAPH_NOT_FOUND' });
  });

  it('rejects a manual rationale that reproduces another sensitive quote', async () => {
    const { rev, recordId } = await caseWithRecord();
    expect(
      await run(createManualRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: rev,
        recordId,
        paragraphId: 'P-02',
        exactQuote: '$48.10',
        exemptionCode: 'b(4)',
        rationale: `Pricing tied to inspector ${SSN}.`
      })
    ).toMatchObject({ ok: false, errorCode: 'RATIONALE_CONTAINS_QUOTE' });
  });

  it('refuses to uphold a stored proposal rationale that reproduces another sensitive quote', async () => {
    const { rev, recordId } = await caseWithRecord();
    const pending = await injectPending(recordId, '$48.10 per ton', 'P-02', 18, `Confidential pricing tied to ${SSN}.`);
    const before = forge.snapshot();
    forge.kvsCalls.writes = [];
    expect(await run(decideRedaction as Fn, { issueKey: KEY, recordId, redactionId: pending.id, expectedCaseRevision: rev, decision: 'UPHELD' })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    expect(forge.kvsCalls.writes).toEqual([]);
    expect(forge.snapshot()).toEqual(before);
    // A clean replacement rationale lets the officer uphold it.
    const upheld = data(
      await run(decideRedaction as Fn, { issueKey: KEY, recordId, redactionId: pending.id, expectedCaseRevision: rev, decision: 'UPHELD', rationale: 'Confidential commercial pricing information.' })
    );
    expect(upheld.redactions[0]).toMatchObject({ humanDecision: 'UPHELD', rationale: 'Confidential commercial pricing information.' });
  });

  it('decides PENDING → UPHELD → REJECTED → UPHELD and guards decision notes', async () => {
    const { rev, recordId } = await caseWithRecord();
    const pending = await injectPending(recordId, '$48.10 per ton', 'P-02', 18);
    const base = { issueKey: KEY, recordId, redactionId: pending.id };

    const upheld = data(await run(decideRedaction as Fn, { ...base, expectedCaseRevision: rev, decision: 'UPHELD', decisionNote: 'Matches the vendor agreement.' }));
    expect(upheld.redactions[0]).toMatchObject({ humanDecision: 'UPHELD', decidedBy: 'acct-officer-1', decidedAt: FIXED_NOW_ISO, decisionNote: 'Matches the vendor agreement.' });
    expect(await run(decideRedaction as Fn, { ...base, expectedCaseRevision: rev + 1, decision: 'UPHELD' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_STATUS_TRANSITION'
    });
    expect(await run(decideRedaction as Fn, { ...base, expectedCaseRevision: rev + 1, decision: 'REJECTED', decisionNote: 'Price $48.10 per ton is public.' })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    expect(await run(decideRedaction as Fn, { ...base, expectedCaseRevision: rev + 1, decision: 'REJECTED', rationale: 'Rate of $48.10 per ton was published.' })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    const rejected = data(await run(decideRedaction as Fn, { ...base, expectedCaseRevision: rev + 1, decision: 'REJECTED', decisionNote: 'Already public in the bid tab.' }));
    expect(rejected.redactions[0].humanDecision).toBe('REJECTED');
    const again = data(await run(decideRedaction as Fn, { ...base, expectedCaseRevision: rev + 2, decision: 'UPHELD', exemptionCode: 'b(5)', rationale: 'Deliberative pricing analysis.' }));
    expect(again.redactions[0]).toMatchObject({ humanDecision: 'UPHELD', exemptionCode: 'b(5)', rationale: 'Deliberative pricing analysis.' });
    expect(again.revision).toBe(rev + 3);
    expect(await run(decideRedaction as Fn, { ...base, redactionId: 'red-missing', expectedCaseRevision: rev + 3, decision: 'REJECTED' })).toMatchObject({
      ok: false,
      errorCode: 'REDACTION_NOT_FOUND'
    });
  });

  it('auto-resolves identical-span PII findings (COVERED_BY_REDACTION) and supersedes pending proposals (SUPERSEDED) on uphold', async () => {
    // 1) Upholding a pending Rovo proposal on the exact SSN span resolves the matching PII hit and passes Gate 2.
    const c1 = await caseWithRecord();
    const ssnFinding = c1.view.findings[0];
    expect(ssnFinding.status).toBe('DETECTED');
    const pendingSsn = await injectPending(c1.recordId, SSN, 'P-01', ssnFinding.startOffset, GOOD_RATIONALE);
    const afterUphold = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c1.rev,
        recordId: c1.recordId,
        redactionId: pendingSsn.id,
        decision: 'UPHELD'
      })
    );
    expect(afterUphold.findings[0]).toMatchObject({
      id: ssnFinding.id,
      status: 'COVERED_BY_REDACTION',
      coveredByRedactionId: pendingSsn.id,
      resolvedBy: 'acct-officer-1'
    });
    expect(afterUphold.findings[0].resolutionNote).toContain(pendingSsn.id);
    expect(afterUphold.findings[0].resolutionNote).not.toContain(SSN);
    expect(afterUphold.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(true);
    expect(afterUphold.gates.gates.find((g: { id: string }) => g.id === 'PROPOSALS_DECIDED').passed).toBe(true);

    // 2) Converting a PII finding supersedes an identical-span pending Rovo proposal and passes Gate 3.
    forge.reset();
    const c2 = await caseWithRecord();
    const f2 = c2.view.findings[0];
    const pending2 = await injectPending(c2.recordId, SSN, 'P-01', f2.startOffset, GOOD_RATIONALE);
    const afterConvert = data(
      await run(resolvePiiFinding as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c2.rev,
        recordId: c2.recordId,
        findingId: f2.id,
        action: 'CONVERT',
        rationale: GOOD_RATIONALE
      })
    );
    const superseded = afterConvert.redactions.find((r: RedactionItem) => r.id === pending2.id);
    expect(superseded).toMatchObject({ humanDecision: 'SUPERSEDED', decidedBy: 'acct-officer-1' });
    expect(superseded.decisionNote).not.toContain(SSN);
    expect(afterConvert.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(true);
    expect(afterConvert.gates.gates.find((g: { id: string }) => g.id === 'PROPOSALS_DECIDED').passed).toBe(true);
    // Superseded items cannot be decided again.
    expect(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: afterConvert.revision,
        recordId: c2.recordId,
        redactionId: pending2.id,
        decision: 'UPHELD'
      })
    ).toMatchObject({ ok: false, errorCode: 'INVALID_STATUS_TRANSITION' });

    // 3) Manual redaction on an identical span resolves both the PII hit and any pending proposal.
    forge.reset();
    const c3 = await caseWithRecord();
    const f3 = c3.view.findings[0];
    const pending3 = await injectPending(c3.recordId, SSN, 'P-01', f3.startOffset, GOOD_RATIONALE);
    const afterManual = data(
      await run(createManualRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c3.rev,
        recordId: c3.recordId,
        paragraphId: 'P-01',
        exactQuote: SSN,
        startOffset: f3.startOffset,
        exemptionCode: 'b(6)',
        rationale: GOOD_RATIONALE
      })
    );
    expect(afterManual.findings[0].status).toBe('COVERED_BY_REDACTION');
    expect(afterManual.redactions.find((r: RedactionItem) => r.id === pending3.id).humanDecision).toBe('SUPERSEDED');
    expect(afterManual.gates.preReleasePassed).toBe(true);
  });

  it('reopens covered/converted PII findings and superseded proposals when an upheld redaction is undone', async () => {
    // 1) Uphold Rovo proposal -> Undo / Reject -> finding returns to DETECTED and Gate 2 fails.
    const c1 = await caseWithRecord();
    const f1 = c1.view.findings[0];
    const rovo1 = await injectPending(c1.recordId, SSN, 'P-01', f1.startOffset, GOOD_RATIONALE);
    const upheld1 = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c1.rev,
        recordId: c1.recordId,
        redactionId: rovo1.id,
        decision: 'UPHELD'
      })
    );
    expect(upheld1.findings[0]).toMatchObject({ status: 'COVERED_BY_REDACTION', coveredByRedactionId: rovo1.id });
    expect(upheld1.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(true);

    const undone1 = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: upheld1.revision,
        recordId: c1.recordId,
        redactionId: rovo1.id,
        decision: 'REJECTED'
      })
    );
    expect(undone1.findings[0]).toMatchObject({ id: f1.id, status: 'DETECTED' });
    expect(undone1.findings[0].coveredByRedactionId).toBeUndefined();
    expect(undone1.findings[0].resolvedBy).toBeUndefined();
    expect(undone1.findings[0].resolvedAt).toBeUndefined();
    expect(undone1.findings[0].resolutionNote).toBeUndefined();
    expect(undone1.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED')).toMatchObject({
      passed: false,
      blockingCount: 1
    });
    expect(undone1.gates.preReleasePassed).toBe(false);

    // 2) Convert PII finding -> Undo / Reject -> finding returns to DETECTED and Gate 2 fails; re-uphold restores coverage.
    forge.reset();
    const c2 = await caseWithRecord();
    const f2 = c2.view.findings[0];
    const converted = data(
      await run(resolvePiiFinding as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c2.rev,
        recordId: c2.recordId,
        findingId: f2.id,
        action: 'CONVERT',
        rationale: GOOD_RATIONALE
      })
    );
    const convertedRed = converted.redactions[0];
    expect(converted.findings[0].status).toBe('CONVERTED_TO_REDACTION');
    const undoneConvert = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: converted.revision,
        recordId: c2.recordId,
        redactionId: convertedRed.id,
        decision: 'REJECTED'
      })
    );
    expect(undoneConvert.findings[0]).toMatchObject({ id: f2.id, status: 'DETECTED' });
    expect(undoneConvert.findings[0].resolvedBy).toBeUndefined();
    expect(undoneConvert.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(false);
    const reupheld = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: undoneConvert.revision,
        recordId: c2.recordId,
        redactionId: convertedRed.id,
        decision: 'UPHELD'
      })
    );
    expect(reupheld.findings[0].status).toBe('CONVERTED_TO_REDACTION');
    expect(reupheld.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(true);

    // 3) Manual redaction supersedes a pending proposal -> Undo / Reject -> finding back to DETECTED and proposal back to PENDING.
    forge.reset();
    const c3 = await caseWithRecord();
    const f3 = c3.view.findings[0];
    const pending3 = await injectPending(c3.recordId, SSN, 'P-01', f3.startOffset, GOOD_RATIONALE);
    const afterManual = data(
      await run(createManualRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c3.rev,
        recordId: c3.recordId,
        paragraphId: 'P-01',
        exactQuote: SSN,
        startOffset: f3.startOffset,
        exemptionCode: 'b(6)',
        rationale: GOOD_RATIONALE
      })
    );
    const manualRed = afterManual.redactions.find((r: RedactionItem) => r.source === 'OFFICER_MANUAL');
    expect(afterManual.redactions.find((r: RedactionItem) => r.id === pending3.id)).toMatchObject({
      humanDecision: 'SUPERSEDED',
      supersededByRedactionId: manualRed.id
    });
    const undoneManual = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: afterManual.revision,
        recordId: c3.recordId,
        redactionId: manualRed.id,
        decision: 'REJECTED'
      })
    );
    expect(undoneManual.findings[0].status).toBe('DETECTED');
    const reopenedProposal = undoneManual.redactions.find((r: RedactionItem) => r.id === pending3.id);
    expect(reopenedProposal.humanDecision).toBe('PENDING');
    expect(reopenedProposal.decidedBy).toBeUndefined();
    expect(reopenedProposal.decidedAt).toBeUndefined();
    expect(reopenedProposal.decisionNote).toBeUndefined();
    expect(reopenedProposal.supersededByRedactionId).toBeUndefined();
    expect(undoneManual.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(false);
    expect(undoneManual.gates.gates.find((g: { id: string }) => g.id === 'PROPOSALS_DECIDED').passed).toBe(false);

    // 4) Two upheld redactions on the same span -> undo one -> finding & superseded proposal stay covered and re-point.
    forge.reset();
    const c4 = await caseWithRecord();
    const f4 = c4.view.findings[0];
    const rovoA = await injectPending(c4.recordId, SSN, 'P-01', f4.startOffset, GOOD_RATIONALE);
    const upheldA = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: c4.rev,
        recordId: c4.recordId,
        redactionId: rovoA.id,
        decision: 'UPHELD'
      })
    );
    // Inject a second proposal (e.g., an alternate exemption on the same span) and uphold it alongside rovoA, plus a third superseded proposal.
    const rovoB = await injectPending(
      c4.recordId,
      SSN,
      'P-01',
      f4.startOffset,
      'State privacy statute applies here.',
      'red-pending0000000002'
    );
    const upheldB = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: upheldA.revision,
        recordId: c4.recordId,
        redactionId: rovoB.id,
        decision: 'UPHELD',
        exemptionCode: 'STATE-PII'
      })
    );
    expect(upheldB.findings[0]).toMatchObject({ status: 'COVERED_BY_REDACTION', coveredByRedactionId: rovoA.id });
    const undoneA = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: upheldB.revision,
        recordId: c4.recordId,
        redactionId: rovoA.id,
        decision: 'REJECTED'
      })
    );
    expect(undoneA.findings[0]).toMatchObject({
      status: 'COVERED_BY_REDACTION',
      coveredByRedactionId: rovoB.id
    });
    expect(undoneA.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(true);
    expect(undoneA.gates.preReleasePassed).toBe(true);

    // Now undoing the second remaining upheld redaction reopens the finding.
    const undoneB = data(
      await run(decideRedaction as Fn, {
        issueKey: KEY,
        expectedCaseRevision: undoneA.revision,
        recordId: c4.recordId,
        redactionId: rovoB.id,
        decision: 'REJECTED'
      })
    );
    expect(undoneB.findings[0].status).toBe('DETECTED');
    expect(undoneB.gates.gates.find((g: { id: string }) => g.id === 'PII_RADAR_RESOLVED').passed).toBe(false);
  });
});

describe('precedent conflicts', () => {
  it('detects a consistency conflict on ingestion and lets the officer acknowledge it', async () => {
    await seedForeignPrecedent();
    const { rev, view } = await caseWithRecord();
    const active = view.conflicts.filter((c: { status: string }) => c.status === 'ACTIVE');
    expect(active.map((c: { type: string }) => c.type)).toEqual(['CONSISTENCY_CONFLICT']);
    const conflictId = active[0].id;

    expect(await run(acknowledgeConflict as Fn, { issueKey: KEY, expectedCaseRevision: rev, conflictId, note: 'too short' })).toMatchObject({
      ok: false,
      errorCode: 'ACK_NOTE_TOO_SHORT'
    });
    expect(await run(acknowledgeConflict as Fn, { issueKey: KEY, expectedCaseRevision: rev, conflictId, note: `Inspector ${SSN} context differs.` })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    expect(await run(acknowledgeConflict as Fn, { issueKey: KEY, expectedCaseRevision: rev, conflictId: 'conf-missing', note: 'Reviewed the earlier release.' })).toMatchObject({
      ok: false,
      errorCode: 'CONFLICT_NOT_FOUND'
    });
    const acked = data(await run(acknowledgeConflict as Fn, { issueKey: KEY, expectedCaseRevision: rev, conflictId, note: 'Pricing has since been published by the vendor.' }));
    expect(acked.conflicts.find((c: { id: string }) => c.id === conflictId)).toMatchObject({ acknowledged: true, acknowledgedBy: 'acct-officer-1' });
    expect(acked.revision).toBe(rev + 1);
  });

  it('raises a waiver warning when upholding text another case released', async () => {
    await seedForeignPrecedent();
    const { rev, recordId } = await caseWithRecord();
    const next = data(
      await run(createManualRedaction as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId, paragraphId: 'P-03', exactQuote: 'The council approved the plan.', exemptionCode: 'b(5)', rationale: 'Predecisional council deliberation.' })
    );
    expect(next.conflicts.some((c: { type: string; status: string }) => c.type === 'WAIVER_WARNING' && c.status === 'ACTIVE')).toBe(true);
  });

  it('skips the conflict ledger write when nothing changed', async () => {
    const { rev, recordId, view } = await caseWithRecord();
    forge.kvsCalls.writes = [];
    data(await run(resolvePiiFinding as Fn, { issueKey: KEY, expectedCaseRevision: rev, recordId, findingId: view.findings[0].id, action: 'DISMISS', dismissalNote: 'Reviewed and not personal data.' }));
    expect(forge.kvsCalls.writes).not.toContain(`prr:conflicts:${KEY}`);
    expect(forge.kvsCalls.writes).toEqual([`prr:case:${KEY}`, `prr:findings:${KEY}:${recordId}`]);
  });
});

describe('holds, extensions and determinations', () => {
  it('pauses and resumes a hold with today in the case time zone', async () => {
    const created = await newCase({ timeZone: 'Pacific/Auckland' });
    const today = isoDateInTimeZone(FIXED_NOW_ISO, 'Pacific/Auckland');
    const paused = data(await run(pauseHold as Fn, { issueKey: KEY, expectedCaseRevision: created.revision, reason: 'Awaiting requester clarification' }));
    expect(paused.case.status).toBe('ON_HOLD');
    expect(paused.case.holds[0]).toMatchObject({ startedOn: today, resumedOn: null, actorAccountId: 'acct-officer-1' });
    expect(paused.case.holds[0].id).toMatch(/^hold-[0-9a-f]{12}$/);
    expect(paused.clock.status).toBe('ON_HOLD');
    expect(await run(pauseHold as Fn, { issueKey: KEY, expectedCaseRevision: paused.revision, reason: 'Again' })).toMatchObject({ ok: false, errorCode: 'HOLD_ALREADY_OPEN' });
    const resumed = data(await run(resumeHold as Fn, { issueKey: KEY, expectedCaseRevision: paused.revision }));
    expect(resumed.case.status).toBe('REVIEWING');
    expect(resumed.case.holds[0].resumedOn).toBe(today);
    expect(await run(resumeHold as Fn, { issueKey: KEY, expectedCaseRevision: resumed.revision })).toMatchObject({ ok: false, errorCode: 'NO_OPEN_HOLD' });
  });

  it('rejects a hold reason that reproduces a sensitive quote', async () => {
    const { rev } = await caseWithRecord();
    expect(await run(pauseHold as Fn, { issueKey: KEY, expectedCaseRevision: rev, reason: `Clarify record for ${SSN}` })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
  });

  it('grants extensions within 1..60 days with a statutory basis', async () => {
    const created = await newCase();
    const base = { issueKey: KEY, expectedCaseRevision: created.revision, statutoryBasis: 'unusual circumstances' };
    expect(await run(grantExtension as Fn, { ...base, addedBusinessDays: 0 })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect(await run(grantExtension as Fn, { ...base, addedBusinessDays: 61 })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect(await run(grantExtension as Fn, { ...base, addedBusinessDays: 2.5 })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect(await run(grantExtension as Fn, { ...base, addedBusinessDays: 10, statutoryBasis: 'too short' })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    const next = data(await run(grantExtension as Fn, { ...base, addedBusinessDays: 10 }));
    expect(next.case.extensions[0]).toMatchObject({ addedBusinessDays: 10, statutoryBasis: 'unusual circumstances', grantedOn: next.case.receivedOn });
    expect(next.case.extensions[0].id).toMatch(/^ext-[0-9a-f]{12}$/);
    expect(next.clock.extensionBusinessDays).toBe(10);
    const sixty = data(await run(grantExtension as Fn, { ...base, expectedCaseRevision: next.revision, addedBusinessDays: 60 }));
    expect(sixty.clock.totalAllowedBusinessDays).toBe(90);
  });

  it('signs a no-responsive-records determination only for a record-less case', async () => {
    const created = await newCase();
    expect(await run(signNoResponsiveRecords as Fn, { issueKey: KEY, expectedCaseRevision: created.revision, rationale: 'short' })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_TOO_SHORT'
    });
    const signed = data(await run(signNoResponsiveRecords as Fn, { issueKey: KEY, expectedCaseRevision: created.revision, rationale: 'Searched all custodians; nothing found.' }));
    expect(signed.case.noResponsiveRecordsDetermination).toMatchObject({ signed: true, officerAccountId: 'acct-officer-1', signedAt: FIXED_NOW_ISO });
    expect(signed.gates.gates[0].passed).toBe(true);
    expect(vi.mocked(assertNoQuoteLeak)).toHaveBeenCalledWith('Searched all custodians; nothing found.', []);

    // The guard result is surfaced as-is.
    vi.mocked(assertNoQuoteLeak).mockImplementationOnce(() => {
      throw new DomainError('RATIONALE_CONTAINS_QUOTE', 'Free text must not reproduce the redacted quote', { quoteIndex: 0, form: 'FOLDED' });
    });
    expect(await run(signNoResponsiveRecords as Fn, { issueKey: KEY, expectedCaseRevision: signed.revision, rationale: 'Searched all custodians again.' })).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });

    const { rev } = await caseWithRecordOn('PRR-5');
    expect(await run(signNoResponsiveRecords as Fn, { issueKey: 'PRR-5', expectedCaseRevision: rev, rationale: 'Searched all custodians.' })).toMatchObject({
      ok: false,
      errorCode: 'RECORDS_ALREADY_INGESTED'
    });
  });
});

async function caseWithRecordOn(issueKey: string): Promise<{ rev: number }> {
  const created = await newCase({}, issueKey);
  const ing = data(await run(ingestRecord as Fn, { issueKey, expectedCaseRevision: created.revision, source: { type: 'STRUCTURED_PASTE', title: 'Memo', rawText: 'Plain text.' } }));
  return { rev: ing.view.revision };
}

describe('status transitions', () => {
  it('blocks READY_FOR_RELEASE until the pre-release gates pass, then locks the case', async () => {
    const { rev, recordId, view } = await caseWithRecord();
    const toReview = data(await run(transitionCaseStatus as Fn, { issueKey: KEY, expectedCaseRevision: rev, to: 'REVIEWING' }));
    expect(toReview.case.status).toBe('REVIEWING');
    expect(await run(transitionCaseStatus as Fn, { issueKey: KEY, expectedCaseRevision: toReview.revision, to: 'READY_FOR_RELEASE' })).toMatchObject({
      ok: false,
      errorCode: 'GATES_NOT_SATISFIED',
      details: { failingGates: ['PII_RADAR_RESOLVED'] }
    });
    const dismissed = data(
      await run(resolvePiiFinding as Fn, { issueKey: KEY, expectedCaseRevision: toReview.revision, recordId, findingId: view.findings[0].id, action: 'DISMISS', dismissalNote: 'Synthetic value, cleared.' })
    );
    const ready = data(await run(transitionCaseStatus as Fn, { issueKey: KEY, expectedCaseRevision: dismissed.revision, to: 'READY_FOR_RELEASE' }));
    expect(ready.case.status).toBe('READY_FOR_RELEASE');

    expect(await run(pauseHold as Fn, { issueKey: KEY, expectedCaseRevision: ready.revision, reason: 'Need more time' })).toMatchObject({
      ok: false,
      errorCode: 'CASE_LOCKED_FOR_RELEASE'
    });
    expect(await run(transitionCaseStatus as Fn, { issueKey: KEY, expectedCaseRevision: ready.revision, to: 'RELEASED' })).toMatchObject({
      ok: false,
      errorCode: 'CASE_LOCKED_FOR_RELEASE'
    });
    const back = data(await run(transitionCaseStatus as Fn, { issueKey: KEY, expectedCaseRevision: ready.revision, to: 'REVIEWING' }));
    expect(back.case.status).toBe('REVIEWING');
    expect(await run(transitionCaseStatus as Fn, { issueKey: KEY, expectedCaseRevision: back.revision, to: 'GATHERING' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_STATUS_TRANSITION'
    });
  });

  it('passes Jira transitions through for editors', async () => {
    await newCase();
    expect(data(await run(listIssueTransitions as Fn, { issueKey: KEY }))).toEqual({ transitions: [{ id: '21', name: 'Start review', toStatusName: 'In Review' }] });
    expect(data(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '21' }))).toEqual({ executed: true, caseStatus: 'INTAKE', gateAttachment: 'NOT_SEEN' });
    forge.site.transitionReply = { status: 400, body: { errorMessages: ['Blocked by validator'] } };
    expect(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '21' })).toMatchObject({
      ok: false,
      errorCode: 'JIRA_TRANSITION_REJECTED',
      details: { messages: ['Blocked by validator'] }
    });
    expect(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: 'x1' })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect((forge.store.get(`prr:case:${KEY}`) as { status: string }).status).toBe('INTAKE');
  });
});

describe('sealed cases and revision claims', () => {
  async function mutations(rev: number, recordId: string, findingId: string, redactionId: string, conflictId: string) {
    const base = { issueKey: KEY, expectedCaseRevision: rev };
    return [
      [ingestRecord, { ...base, source: { type: 'STRUCTURED_PASTE', title: 'More', rawText: 'More text.' } }],
      [rescanPii, { ...base, recordId }],
      [resolvePiiFinding, { ...base, recordId, findingId, action: 'DISMISS', dismissalNote: 'Reviewed and cleared.' }],
      [createManualRedaction, { ...base, recordId, paragraphId: 'P-01', exactQuote: 'signed the report', exemptionCode: 'b(5)', rationale: 'Deliberative material from the meeting.' }],
      [decideRedaction, { ...base, recordId, redactionId, decision: 'UPHELD' }],
      [acknowledgeConflict, { ...base, conflictId, note: 'Reviewed the earlier release.' }],
      [pauseHold, { ...base, reason: 'Waiting on scope' }],
      [resumeHold, { ...base }],
      [grantExtension, { ...base, addedBusinessDays: 5, statutoryBasis: 'unusual circumstances' }],
      [signNoResponsiveRecords, { ...base, rationale: 'Nothing else was found anywhere.' }],
      [transitionCaseStatus, { ...base, to: 'REVIEWING' }]
    ] as Array<[Fn, Record<string, unknown>]>;
  }

  it('rejects every mutation on a sealed case with CASE_SEALED and writes nothing', async () => {
    await seedForeignPrecedent();
    const { rev, recordId, view } = await caseWithRecord();
    const pending = await injectPending(recordId, '$48.10 per ton', 'P-02', 18);
    const stored = forge.store.get(`prr:case:${KEY}`) as Record<string, unknown>;
    forge.store.set(`prr:case:${KEY}`, { ...stored, status: 'RELEASED', finalizedAt: FIXED_NOW_ISO, finalizedOn: stored.receivedOn, officerAccountId: 'acct-officer-1' });
    forge.kvsCalls.writes = [];
    const list = await mutations(rev, recordId, view.findings[0].id, pending.id, view.conflicts[0].id);
    expect(list).toHaveLength(11);
    for (const [fn, payload] of list) {
      expect(await run(fn, payload), fn.name).toMatchObject({ ok: false, errorCode: 'CASE_SEALED' });
    }
    expect(forge.kvsCalls.writes).toEqual([]);
    const sealedView = data(await run(getCaseBundle as Fn, { issueKey: KEY }));
    expect(sealedView.clock.status).toBe('COMPLETED');
    expect(sealedView.clock.asOfDate).toBe(stored.receivedOn);
  });

  it('rejects a stale revision on every mutation with the reload message and no writes', async () => {
    await seedForeignPrecedent();
    const { rev, recordId, view } = await caseWithRecord();
    const pending = await injectPending(recordId, '$48.10 per ton', 'P-02', 18);
    forge.kvsCalls.writes = [];
    for (const [fn, payload] of await mutations(rev - 1, recordId, view.findings[0].id, pending.id, view.conflicts[0].id)) {
      expect(await run(fn, payload), fn.name).toMatchObject({ ok: false, errorCode: 'KVS_REVISION_CONFLICT', message: RELOAD_MESSAGE });
    }
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('bumps the case revision exactly once per successful mutation', async () => {
    await seedForeignPrecedent();
    const { rev, recordId, view } = await caseWithRecord();
    const pending = await injectPending(recordId, '$48.10 per ton', 'P-02', 18);
    const steps: Array<[Fn, (r: number) => Record<string, unknown>]> = [
      [ingestRecord as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, source: { type: 'STRUCTURED_PASTE', title: 'More', rawText: 'More text.' } })],
      [rescanPii as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, recordId })],
      [resolvePiiFinding as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, recordId, findingId: view.findings[0].id, action: 'DISMISS', dismissalNote: 'Reviewed and cleared.' })],
      [createManualRedaction as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, recordId, paragraphId: 'P-01', exactQuote: 'signed the report', exemptionCode: 'b(5)', rationale: 'Deliberative material from the meeting.' })],
      [decideRedaction as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, recordId, redactionId: pending.id, decision: 'REJECTED' })],
      [acknowledgeConflict as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, conflictId: view.conflicts[0].id, note: 'Reviewed the earlier release.' })],
      [pauseHold as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, reason: 'Waiting on scope' })],
      [resumeHold as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r })],
      [grantExtension as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, addedBusinessDays: 5, statutoryBasis: 'unusual circumstances' })],
      [transitionCaseStatus as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, to: 'READY_FOR_RELEASE' })],
      [transitionCaseStatus as Fn, (r) => ({ issueKey: KEY, expectedCaseRevision: r, to: 'REVIEWING' })]
    ];
    let current = rev;
    let tick = 1;
    for (const [fn, payload] of steps) {
      forge.kvsCalls.writes = [];
      const who = actor({ nowIso: new Date(FIXED_NOW_MS + tick * 1000).toISOString() });
      tick += 1;
      const res = await run(fn, payload(current), who);
      const value = data(res);
      const next = 'view' in value ? value.view : value;
      expect(next.revision, fn.name).toBe(current + 1);
      expect(caseWrites(), fn.name).toBe(1);
      current = next.revision;
    }
    const created = await newCase({}, 'PRR-7');
    forge.kvsCalls.writes = [];
    const signed = data(await run(signNoResponsiveRecords as Fn, { issueKey: 'PRR-7', expectedCaseRevision: created.revision, rationale: 'Searched all custodians.' }));
    expect(signed.revision).toBe(created.revision + 1);
    expect(forge.kvsCalls.writes.filter((k) => k === 'prr:case:PRR-7')).toHaveLength(1);
  });

  it('returns CASE_NOT_FOUND for mutations on an untracked issue', async () => {
    forge.addIssue('PRR-8');
    expect(await run(pauseHold as Fn, { issueKey: 'PRR-8', expectedCaseRevision: 1, reason: 'x' })).toMatchObject({ ok: false, errorCode: 'CASE_NOT_FOUND' });
  });
});

describe('untrackCase', () => {
  it('enforces SENSITIVE authz, confirmIssueKey match, revision check, sealed refusal, and demo refusal', async () => {
    const { rev } = await caseWithRecord();
    forge.kvsCalls.writes = [];

    // Mismatched confirmIssueKey fails before any Jira or KVS call.
    forge.httpCalls.length = 0;
    expect(
      await run(untrackCase as Fn, { issueKey: KEY, expectedCaseRevision: rev, confirmIssueKey: 'PRR-999' })
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect(forge.httpCalls).toEqual([]);
    expect(forge.kvsCalls.writes).toEqual([]);

    // Browse-only viewer (no EDIT_ISSUES) is rejected with INSUFFICIENT_PERMISSION.
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    expect(
      await run(untrackCase as Fn, { issueKey: KEY, expectedCaseRevision: rev, confirmIssueKey: KEY })
    ).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.kvsCalls.writes).toEqual([]);
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ISSUES: true };

    // Stale revision fails with KVS_REVISION_CONFLICT and verbatim reload message.
    expect(
      await run(untrackCase as Fn, { issueKey: KEY, expectedCaseRevision: rev + 1, confirmIssueKey: KEY })
    ).toMatchObject({ ok: false, errorCode: 'KVS_REVISION_CONFLICT', message: RELOAD_MESSAGE });
    expect(forge.kvsCalls.writes).toEqual([]);

    // Sealed cases (RELEASED and CLOSED) are refused with CASE_SEALED.
    const stored = forge.store.get(`prr:case:${KEY}`) as Record<string, unknown>;
    for (const status of ['RELEASED', 'CLOSED'] as const) {
      forge.store.set(`prr:case:${KEY}`, { ...stored, status });
      expect(
        await run(untrackCase as Fn, { issueKey: KEY, expectedCaseRevision: rev, confirmIssueKey: KEY })
      ).toMatchObject({ ok: false, errorCode: 'CASE_SEALED' });
    }
    // Demo cases are refused with INVALID_PAYLOAD directing to Reset Demo.
    forge.store.set(`prr:case:${KEY}`, { ...stored, status: 'REVIEWING', isDemo: true, demoSeedId: 'demo-bridge-inspection' });
    expect(
      await run(untrackCase as Fn, { issueKey: KEY, expectedCaseRevision: rev, confirmIssueKey: KEY })
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('cascade-deletes KVS keys for an unsealed non-demo case without deleting the Jira issue or other cases/precedents', async () => {
    await seedForeignPrecedent();
    const { rev } = await caseWithRecord();
    await newCase({}, 'PRR-20');
    const precedentKeysBefore = [...forge.store.keys()].filter((k) => k.slice(0, 'prr:precedent:'.length) === 'prr:precedent:');
    expect(precedentKeysBefore.length).toBeGreaterThan(0);

    forge.httpCalls.length = 0;
    const res = data(
      await run(untrackCase as Fn, { issueKey: KEY, expectedCaseRevision: rev, confirmIssueKey: KEY })
    );
    expect(res.issueKey).toBe(KEY);
    expect(res.deletedKeys).toBeGreaterThanOrEqual(6);

    // Zero Jira DELETE calls and Jira issue stays intact.
    expect(forge.callsTo('DELETE', /\/rest\/api\/3\/issue\//)).toEqual([]);
    expect(forge.site.issues.has(KEY)).toBe(true);

    // Untracked case keys are completely removed.
    const remainingKeys = [...forge.store.keys()];
    expect(remainingKeys.some((k) => k.includes(`:${KEY}:`) || k === `prr:case:${KEY}` || k === `prr:conflicts:${KEY}`)).toBe(false);

    // Other cases and all indexed precedents remain untouched.
    expect(forge.store.has('prr:case:PRR-20')).toBe(true);
    const precedentKeysAfter = [...forge.store.keys()].filter((k) => k.slice(0, 'prr:precedent:'.length) === 'prr:precedent:');
    expect(precedentKeysAfter.sort()).toEqual(precedentKeysBefore.sort());
  });

  it('preserves ascending issueNumber ordering in getWorkspaceBootstrap under bounded concurrency (>5 cases)', async () => {
    for (const key of ['PRR-12', 'PRR-3', 'PRR-1', 'PRR-9', 'PRR-2', 'PRR-7', 'PRR-5']) {
      await newCase({}, key);
    }
    const boot = data(await run(getWorkspaceBootstrap as Fn, {}));
    expect(boot.cases.map((c: { issueKey: string }) => c.issueKey)).toEqual([
      'PRR-1',
      'PRR-2',
      'PRR-3',
      'PRR-5',
      'PRR-7',
      'PRR-9',
      'PRR-12'
    ]);
  });
});
