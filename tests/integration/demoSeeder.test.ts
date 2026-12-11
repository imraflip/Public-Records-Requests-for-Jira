import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { FIXED_NOW_ISO, FIXED_NOW_MS, actor, forge, on } from './support/fakeForge';
import { type ActorContext, createCase, createManualRedaction, getCaseBundle, simulateClosureGate, toFailure } from '../../src/services/caseService';
import { ingestRecord } from '../../src/services/ingestionService';
import {
  DEMO_ARCHIVED_COMMENT,
  DEMO_EMAIL_THREAD,
  DEMO_EXTENSION_BASIS,
  DEMO_HOLD_REASON,
  DEMO_LIVE_REVIEW_PARAGRAPH,
  DEMO_RELEASED_SENTENCE,
  DEMO_WITHHELD_FORMULA,
  resetDemo,
  seedRealisticDemo
} from '../../src/services/demoSeeder';
import { addDays, isoDateInTimeZone } from '../../src/domain/clockEngine';
import { verifyReceipt } from '../../src/domain/receiptEngine';
import { buildPrecedentEntries } from '../../src/domain/precedentEngine';
import { normalizeRecord } from '../../src/domain/normalizer';
import { appendPrecedents, getOrCreateHashKey, listAllPrecedents, loadCaseBundle } from '../../src/storage/kvsRepository';

type Fn = (a: ActorContext, p: unknown) => Promise<unknown>;

async function run(fn: Fn, payload: unknown, who: ActorContext = actor()) {
  try {
    return { ok: true as const, data: (await fn(who, payload)) as any };
  } catch (e) {
    return toFailure(e);
  }
}

function data(res: Awaited<ReturnType<typeof run>>): any {
  if (!res.ok) throw new Error(`expected success, got ${res.errorCode}: ${res.message}`);
  return res.data;
}

async function seed(who: ActorContext = actor()) {
  return data(await run(seedRealisticDemo as Fn, {}, who));
}

function keyOf(result: { entries: Array<{ demoSeedId: string; issueKey: string }> }, seedId: string): string {
  return result.entries.find((e) => e.demoSeedId === seedId)!.issueKey;
}

/** A real, non-demo case with a record and an unrelated indexed precedent. */
async function nonDemoFixture(): Promise<void> {
  forge.addIssue('PRR-500', 'Real request');
  const created = data(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: 'PRR-500', requestTitle: 'Real request' }));
  data(await run(ingestRecord as Fn, { issueKey: 'PRR-500', expectedCaseRevision: created.revision, source: { type: 'STRUCTURED_PASTE', title: 'Real', rawText: 'Water main budget memo for the east reservoir.' } }));
  const res = normalizeRecord({
    recordId: 'rec-old0000000000001',
    issueKey: 'OLD-9',
    rawText: 'The harbor dredging contract was released in full to the requester.',
    title: 'Old',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'old',
    importedAt: FIXED_NOW_ISO,
    importedBy: 'someone'
  });
  if (!res.ok) throw new Error('normalize failed');
  await appendPrecedents(buildPrecedentEntries({ caseKey: 'OLD-9', releasedAt: FIXED_NOW_ISO, records: [res.record], redactions: [], hashKey: await getOrCreateHashKey() }));
}

/**
 * Makes every issue of `projectKey` unreadable: issue-level mypermissions and issue GETs answer
 * `issueStatus`, the way Jira answers a caller who cannot browse them. `projectAccess` sets the
 * project-level mypermissions reply for that project; every other project keeps full access.
 */
function hideProjectIssues(projectKey: string, issueStatus: 403 | 404, projectAccess: 'GRANTED' | 'DENIED' | 'NOT_FOUND'): void {
  const inProject = (issueKey: string | null) => issueKey !== null && issueKey.slice(0, issueKey.lastIndexOf('-')) === projectKey;
  on('jira', 'GET', new RegExp(`^/rest/api/3/issue/(${projectKey}-\\d+)$`), () => ({ status: issueStatus, body: { errorMessages: ['Issue does not exist'] } }));
  on('jira', 'GET', /^\/rest\/api\/3\/mypermissions$/, (req) => {
    if (inProject(req.query.get('issueKey'))) return { status: issueStatus, body: { errorMessages: ['Issue does not exist'] } };
    const lockedProject = req.query.get('projectKey') === projectKey;
    if (lockedProject && projectAccess === 'NOT_FOUND') return { status: 404, body: { errorMessages: ['No project could be found'] } };
    const keys = (req.query.get('permissions') ?? '').split(',').filter((k) => k.length > 0);
    const permissions: Record<string, unknown> = {};
    for (const k of keys) permissions[k] = { key: k, havePermission: !(lockedProject && projectAccess === 'DENIED') };
    return { status: 200, body: { permissions } };
  });
}

const OUTSIDER = actor({ accountId: 'acct-outsider-1', projectKey: 'OTHER' });

beforeEach(() => forge.reset());

describe('seedRealisticDemo', () => {
  it('creates three issues and three cases with one createmeta lookup', async () => {
    const result = await seed();
    expect(result).toMatchObject({ created: 3, reused: 0, rebuilt: 0 });
    expect(result.entries.map((e: { demoSeedId: string }) => e.demoSeedId)).toEqual(['demo-prior-contract-precedent', 'demo-bridge-inspection', 'demo-incident-hold']);
    const posts = forge.callsTo('POST', /^\/rest\/api\/3\/issue$/);
    expect(posts).toHaveLength(3);
    expect(posts.map((p) => (p.body as any).fields.summary)).toEqual([
      '[Demo] Prior Infrastructure Contract Disclosure',
      '[Demo] Municipal Bridge Inspection & Structural Repair Bids',
      '[Demo] Public Works Fleet Incident Memo & Dispatch Log'
    ]);
    expect(forge.callsTo('GET', /createmeta/).length).toBeLessThanOrEqual(1);
    const cases = [...forge.store.keys()].filter((k) => k.slice(0, 9) === 'prr:case:');
    expect(cases).toHaveLength(3);
    for (const k of cases) expect(forge.store.get(k)).toMatchObject({ isDemo: true, timeZone: 'UTC', useFederalHolidays: true });
    expect(forge.store.get('prr:demo:index')).toMatchObject({ entries: result.entries });
  });

  it('stores no seeded redaction as an agent proposal: pending samples are SAMPLE_PROPOSAL, upheld ones are manual', async () => {
    await seed();
    const stored = Object.entries(forge.snapshot())
      .filter(([k]) => k.startsWith('prr:redactions:'))
      .flatMap(([, v]) => (JSON.parse(v) as { items: Array<{ source: string; humanDecision: string; proposedBy: string }> }).items);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.filter((r) => r.source === 'ROVO_AGENT')).toEqual([]);
    expect(stored.filter((r) => r.proposedBy === 'rovo-agent')).toEqual([]);
    for (const r of stored) expect(r.source).toBe(r.humanDecision === 'PENDING' ? 'SAMPLE_PROPOSAL' : 'OFFICER_MANUAL');
  });

  it('re-seeding makes no Jira issues and leaves every stored byte unchanged', async () => {
    await seed();
    const before = forge.snapshot();
    forge.httpCalls.length = 0;
    forge.kvsCalls.writes = [];
    const again = await seed(actor({ nowIso: new Date(FIXED_NOW_MS + 60_000).toISOString() }));
    expect(again).toMatchObject({ created: 0, reused: 3, rebuilt: 0 });
    expect(forge.callsTo('POST', /^\/rest\/api\/3\/issue$/)).toHaveLength(0);
    expect(forge.callsTo('GET', /createmeta/)).toHaveLength(0);
    expect(forge.kvsCalls.writes).toEqual([]);
    expect(forge.snapshot()).toEqual(before);
  });

  it('seals the precedent case: all six gates pass, the receipt verifies, precedents are indexed', async () => {
    const result = await seed();
    const key = keyOf(result, 'demo-prior-contract-precedent');
    const loaded = (await loadCaseBundle(key))!;
    const hashKey = await getOrCreateHashKey();
    expect(loaded.bundle.case).toMatchObject({ status: 'RELEASED', demoSeedId: 'demo-prior-contract-precedent', finalizedOn: isoDateInTimeZone(FIXED_NOW_ISO, 'UTC') });
    expect(loaded.bundle.case.receivedOn).toBe(addDays(isoDateInTimeZone(FIXED_NOW_ISO, 'UTC'), -40));
    expect(verifyReceipt(loaded.bundle, hashKey).valid).toBe(true);
    const gates = data(await run(simulateClosureGate as Fn, { issueKey: key }));
    expect(gates.passed).toBe(true);
    expect(gates.gates.map((g: { passed: boolean }) => g.passed)).toEqual([true, true, true, true, true, true]);
    expect(loaded.bundle.findings.filter((f) => f.status === 'DETECTED')).toEqual([]);
    expect(loaded.bundle.redactions.map((r) => [r.humanDecision, r.exemptionCode, r.exactQuote])).toEqual([['UPHELD', 'b(4)', DEMO_WITHHELD_FORMULA]]);
    expect(loaded.bundle.records[0]!.paragraphs.length).toBeGreaterThanOrEqual(4);
    const precedents = (await listAllPrecedents()).filter((p) => p.caseKey === key);
    expect(precedents.some((p) => p.disposition === 'UPHELD_REDACTION' && p.exemptionCode === 'b(4)')).toBe(true);
    expect(precedents.some((p) => p.disposition === 'RELEASED_UNREDACTED' && p.normalizedText === DEMO_RELEASED_SENTENCE.toLowerCase().slice(0, -1))).toBe(true);
    expect(JSON.stringify(precedents)).not.toContain(DEMO_WITHHELD_FORMULA.toLowerCase());
    const view = data(await run(getCaseBundle as Fn, { issueKey: key }));
    expect(Object.keys(view.receipt).sort()).toEqual(['sealedAt', 'sha256']);
    expect(view.clock.status).toBe('COMPLETED');
  });

  it('builds the bridge case with five PII types, two pending sample proposals and a live consistency conflict', async () => {
    const result = await seed();
    const key = keyOf(result, 'demo-bridge-inspection');
    const view = data(await run(getCaseBundle as Fn, { issueKey: key }));
    expect(view.case.status).toBe('REVIEWING');
    expect(view.case.receivedOn).toBe(addDays(isoDateInTimeZone(FIXED_NOW_ISO, 'UTC'), -12));
    const detected = view.findings.filter((f: { status: string }) => f.status === 'DETECTED');
    expect([...new Set(detected.map((f: { piiType: string }) => f.piiType))].sort()).toEqual(['ACCOUNT_NUMBER', 'EMAIL', 'PHONE', 'SSN', 'STREET_ADDRESS']);
    expect(detected.map((f: { exactQuote: string }) => f.exactQuote)).toEqual(
      expect.arrayContaining(['412-55-8192', 'j.miller@cityworks.example', '(555) 234-8910', '742 Evergreen Terrace', '8842-9910-4421'])
    );
    const pending = view.redactions.filter((r: { humanDecision: string }) => r.humanDecision === 'PENDING');
    expect(pending).toHaveLength(2);
    expect(pending.map((r: any) => [r.source, r.proposedBy, r.exemptionCode, r.exactQuote])).toEqual([
      ['SAMPLE_PROPOSAL', 'sample-data', 'b(4)', 'unit price of $142,500 per span'],
      ['SAMPLE_PROPOSAL', 'sample-data', 'b(5)', "Engineer's preliminary view: retrofit may be deferred"]
    ]);
    const paragraphs = view.records[0].paragraphs;
    // The live-review paragraph follows the summary, has no PII finding and no redaction of any kind.
    const live = paragraphs.find((p: { text: string }) => p.text === DEMO_LIVE_REVIEW_PARAGRAPH);
    expect(live.id).toBe(paragraphs[1].id);
    expect(view.findings.filter((f: { paragraphId: string }) => f.paragraphId === live.id)).toEqual([]);
    expect(view.redactions.filter((r: { paragraphId: string }) => r.paragraphId === live.id)).toEqual([]);
    expect(DEMO_LIVE_REVIEW_PARAGRAPH).not.toContain(DEMO_RELEASED_SENTENCE);
    expect(DEMO_LIVE_REVIEW_PARAGRAPH).not.toContain(DEMO_WITHHELD_FORMULA);
    for (const r of pending) expect(paragraphs.find((p: { id: string }) => p.id === r.paragraphId).text.slice(r.startOffset, r.endOffset)).toBe(r.exactQuote);
    expect(paragraphs.some((p: { text: string }) => p.text === DEMO_RELEASED_SENTENCE)).toBe(true);
    expect(view.conflicts.some((c: { type: string; status: string }) => c.type === 'CONSISTENCY_CONFLICT' && c.status === 'ACTIVE')).toBe(true);
    expect(view.redactions.some((r: { humanDecision: string }) => r.humanDecision === 'UPHELD')).toBe(false);

    // Withholding the sentence the precedent case already released raises a waiver warning.
    const sentence = paragraphs.find((p: { text: string }) => p.text === DEMO_RELEASED_SENTENCE);
    const next = data(
      await run(createManualRedaction as Fn, {
        issueKey: key,
        expectedCaseRevision: view.revision,
        recordId: view.records[0].recordId,
        paragraphId: sentence.id,
        exactQuote: DEMO_RELEASED_SENTENCE,
        exemptionCode: 'b(5)',
        rationale: 'Predecisional scheduling material from the committee.'
      })
    );
    expect(next.conflicts.some((c: { type: string; status: string }) => c.type === 'WAIVER_WARNING' && c.status === 'ACTIVE')).toBe(true);
  });

  it('builds the hold case with an open hold, a ten-day extension and three failing gates', async () => {
    const result = await seed();
    const key = keyOf(result, 'demo-incident-hold');
    const view = data(await run(getCaseBundle as Fn, { issueKey: key }));
    const receivedOn = addDays(isoDateInTimeZone(FIXED_NOW_ISO, 'UTC'), -30);
    expect(view.case).toMatchObject({ status: 'ON_HOLD', receivedOn });
    expect(view.case.extensions).toEqual([expect.objectContaining({ addedBusinessDays: 10, statutoryBasis: DEMO_EXTENSION_BASIS, grantedOn: addDays(receivedOn, 8) })]);
    expect(view.case.holds).toEqual([expect.objectContaining({ startedOn: addDays(receivedOn, 14), resumedOn: null, reason: DEMO_HOLD_REASON })]);
    expect(view.clock).toMatchObject({ status: 'ON_HOLD', extensionBusinessDays: 10 });
    expect(view.findings.some((f: { status: string }) => f.status === 'DETECTED')).toBe(true);
    expect(view.redactions.some((r: { humanDecision: string }) => r.humanDecision === 'PENDING')).toBe(true);
    const gates = data(await run(simulateClosureGate as Fn, { issueKey: key }));
    const failing = gates.gates.filter((g: { passed: boolean }) => !g.passed).map((g: { id: string }) => g.id);
    expect(failing).toEqual(expect.arrayContaining(['NO_ACTIVE_HOLD', 'PII_RADAR_RESOLVED', 'PROPOSALS_DECIDED']));
  });

  it('adds a sample email record to the hold case through the paste-an-email path, with real PII hits', async () => {
    const result = await seed();
    const key = keyOf(result, 'demo-incident-hold');
    const view = data(await run(getCaseBundle as Fn, { issueKey: key }));
    expect(view.records).toHaveLength(2);
    const email = view.records[1];
    expect(email).toMatchObject({
      title: 'Email thread: Plow 14 trailer contact',
      sourceType: 'EMAIL_PASTE',
      sourceRef: 'email:paste',
      email: { messageCount: 3, removedRepeatedParagraphs: 1, removedQuotedLines: 0 }
    });
    expect(view.case.records.map((r: { sourceType: string }) => r.sourceType)).toEqual(['STRUCTURED_PASTE', 'EMAIL_PASTE']);
    const texts = email.paragraphs.map((p: { text: string }) => p.text);
    expect(texts.filter((t: string) => t.slice(0, 8) === 'Message ')).toEqual([
      'Message 1 | From: Priya Nand, Dispatch | To: Marcus Hale, Fleet Manager | Date: Tuesday 6:42 AM | Subject: Plow 14 trailer contact',
      'Message 2 | From: Marcus Hale, Fleet Manager | To: Dana Ortiz, Risk Management Office | Date: Tuesday 9:15 AM | Subject: RE: Plow 14 trailer contact',
      'Message 3'
    ]);
    expect(texts.join('\n')).not.toContain('Original Message');
    const hits = view.findings.filter((f: { recordId: string }) => f.recordId === email.recordId);
    expect(hits.map((f: { piiType: string; exactQuote: string; status: string }) => [f.piiType, f.exactQuote, f.status]).sort()).toEqual([
      ['EMAIL', 'claims.desk@cityworks.example', 'DETECTED'],
      ['PHONE', '(555) 381-4410', 'DETECTED']
    ]);
    for (const f of hits) expect(email.paragraphs.find((p: { id: string }) => p.id === f.paragraphId).text.slice(f.startOffset, f.endOffset)).toBe(f.exactQuote);

    // The same text pasted by an officer becomes the same paragraphs.
    const rev = data(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: (forge.addIssue('PRR-600', 'Officer paste'), 'PRR-600'), requestTitle: 'Officer paste' })).revision;
    const pasted = data(await run(ingestRecord as Fn, { issueKey: 'PRR-600', expectedCaseRevision: rev, source: { type: 'EMAIL_PASTE', format: 'PASTE', rawText: DEMO_EMAIL_THREAD } }));
    expect(pasted.view.records[0].paragraphs.map((p: { text: string }) => p.text)).toEqual(texts);
  });

  it('recreates a demo whose Jira issue was deleted', async () => {
    const first = await seed();
    const oldKey = keyOf(first, 'demo-bridge-inspection');
    forge.site.issues.delete(oldKey);
    forge.httpCalls.length = 0;
    const again = await seed(actor({ nowIso: new Date(FIXED_NOW_MS + 60_000).toISOString() }));
    expect(again).toMatchObject({ created: 1, reused: 2, rebuilt: 0 });
    const newKey = keyOf(again, 'demo-bridge-inspection');
    expect(newKey).not.toBe(oldKey);
    expect([...forge.store.keys()].filter((k) => k.includes(`${oldKey}:`) || k.slice(-oldKey.length - 1) === `:${oldKey}`)).toEqual([]);
    expect(forge.store.get(`prr:case:${newKey}`)).toMatchObject({ demoSeedId: 'demo-bridge-inspection' });
    expect(forge.callsTo('POST', /^\/rest\/api\/3\/issue$/)).toHaveLength(1);
    expect(forge.callsTo('GET', /createmeta/)).toHaveLength(1);
  });

  it('rebuilds a missing case on its existing issue without a new issue', async () => {
    const first = await seed();
    const key = keyOf(first, 'demo-incident-hold');
    for (const k of [...forge.store.keys()]) if (k.includes(key)) forge.store.delete(k);
    forge.httpCalls.length = 0;
    const again = await seed(actor({ nowIso: new Date(FIXED_NOW_MS + 60_000).toISOString() }));
    expect(again).toMatchObject({ created: 0, reused: 2, rebuilt: 1 });
    expect(keyOf(again, 'demo-incident-hold')).toBe(key);
    expect(forge.callsTo('POST', /^\/rest\/api\/3\/issue$/)).toHaveLength(0);
    expect(forge.store.get(`prr:case:${key}`)).toMatchObject({ status: 'ON_HOLD', demoSeedId: 'demo-incident-hold' });
  });

  it.each([
    [404, 'DENIED'],
    [404, 'NOT_FOUND'],
    [403, 'DENIED'],
    [403, 'GRANTED']
  ] as const)(
    'refuses to purge demo cases it cannot see (issue HTTP %i, project access %s) and changes nothing',
    async (issueStatus, projectAccess) => {
      await seed();
      hideProjectIssues('PRR', issueStatus, projectAccess);
      const before = forge.snapshot();
      forge.kvsCalls.writes = [];
      forge.httpCalls.length = 0;
      expect(await run(seedRealisticDemo as Fn, {}, OUTSIDER)).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
      expect(forge.kvsCalls.writes).toEqual([]);
      expect(forge.snapshot()).toEqual(before);
      expect(forge.callsTo('POST', /^\/rest\/api\/3\/issue$/)).toHaveLength(0);
    }
  );

  it('re-creates deleted demo issues from another project when the caller can edit the demo project', async () => {
    const first = await seed();
    for (const e of first.entries) forge.site.issues.delete(e.issueKey);
    const again = await seed(OUTSIDER);
    expect(again).toMatchObject({ created: 3, reused: 0, rebuilt: 0 });
    for (const e of first.entries) expect([...forge.store.keys()].filter((k) => k.includes(e.issueKey))).toEqual([]);
    expect(again.entries.every((e: { issueKey: string }) => e.issueKey.slice(0, 6) === 'OTHER-')).toBe(true);
  });

  it('rebuilds a missing case only for a caller who can edit that issue', async () => {
    const first = await seed();
    const key = keyOf(first, 'demo-incident-hold');
    for (const k of [...forge.store.keys()]) if (k.includes(key)) forge.store.delete(k);
    forge.site.issuePermissionOverrides.set(key, { EDIT_ISSUES: false });
    const before = forge.snapshot();
    forge.kvsCalls.writes = [];
    expect(await run(seedRealisticDemo as Fn, {})).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.kvsCalls.writes).toEqual([]);
    expect(forge.snapshot()).toEqual(before);
  });

  it('requires a project and create permission', async () => {
    expect(await run(seedRealisticDemo as Fn, {}, actor({ projectKey: null }))).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    forge.site.permissions.CREATE_ISSUES = false;
    expect(await run(seedRealisticDemo as Fn, {})).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.store.size).toBe(0);
  });
});

describe('resetDemo', () => {
  it('removes every demo key and issue while leaving real cases, precedents and the key untouched', async () => {
    await nonDemoFixture();
    const realBefore = forge.snapshot();
    expect(Object.keys(realBefore)).toContain('secret:prr:secret:hash-key');
    await seed();
    expect(Object.keys(forge.snapshot()).length).toBeGreaterThan(Object.keys(realBefore).length);

    const result = data(await run(resetDemo as Fn, {}));
    expect(result).toEqual({ removedCases: 3, deletedIssues: 3, archivedIssues: 0 });
    expect(forge.snapshot()).toEqual(realBefore);
    expect(forge.store.has('prr:demo:index')).toBe(false);
    expect([...forge.site.issues.keys()]).toEqual(['PRR-500']);
  });

  it('archives with a comment when deletion is forbidden, and a second reset is a no-op', async () => {
    const seeded = await seed();
    forge.site.deleteStatus = 403;
    const result = data(await run(resetDemo as Fn, {}));
    expect(result).toEqual({ removedCases: 3, deletedIssues: 0, archivedIssues: 3 });
    for (const e of seeded.entries) {
      const issue = forge.site.issues.get(e.issueKey)!;
      expect(JSON.stringify(issue.comments.at(-1)!.body)).toContain(DEMO_ARCHIVED_COMMENT);
    }
    expect([...forge.store.keys()].filter((k) => k.slice(0, 4) === 'prr:')).toEqual([]);

    const snapshot = forge.snapshot();
    forge.httpCalls.length = 0;
    forge.kvsCalls.writes = [];
    expect(data(await run(resetDemo as Fn, {}))).toEqual({ removedCases: 0, deletedIssues: 0, archivedIssues: 0 });
    expect(forge.kvsCalls.writes).toEqual([]);
    // Only the caller's project permission check reaches Jira.
    expect(forge.httpCalls.map((c) => [c.method, c.path, c.query.get('projectKey')])).toEqual([['GET', '/rest/api/3/mypermissions', 'PRR']]);
    expect(forge.snapshot()).toEqual(snapshot);
  });

  it('refuses to reset when the caller cannot edit a demo issue, before changing anything', async () => {
    const seeded = await seed();
    forge.site.issuePermissionOverrides.set(seeded.entries[1].issueKey, { EDIT_ISSUES: false });
    const before = forge.snapshot();
    expect(await run(resetDemo as Fn, {})).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.snapshot()).toEqual(before);
    expect(forge.callsTo('DELETE', /issue/)).toHaveLength(0);
  });

  it('needs browse and edit on the caller’s project before reading the demo index', async () => {
    await seed();
    forge.site.permissions.EDIT_ISSUES = false;
    const before = forge.snapshot();
    expect(await run(resetDemo as Fn, {})).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.snapshot()).toEqual(before);
    expect(await run(resetDemo as Fn, {}, actor({ projectKey: null }))).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
  });

  it.each([
    [404, 'DENIED'],
    [404, 'NOT_FOUND'],
    [403, 'DENIED'],
    [403, 'GRANTED']
  ] as const)(
    'refuses a reset from a caller who cannot see the demo issues (issue HTTP %i, project access %s) and changes nothing',
    async (issueStatus, projectAccess) => {
      await seed();
      hideProjectIssues('PRR', issueStatus, projectAccess);
      const before = forge.snapshot();
      forge.kvsCalls.writes = [];
      expect(await run(resetDemo as Fn, {}, OUTSIDER)).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
      expect(forge.kvsCalls.writes).toEqual([]);
      expect(forge.snapshot()).toEqual(before);
      expect(forge.callsTo('DELETE', /issue/)).toHaveLength(0);
      expect(forge.callsTo('POST', /comment/)).toHaveLength(0);
    }
  );

  it('lets an editor of the demo project clean up demo issues deleted in Jira from another project', async () => {
    const seeded = await seed();
    for (const e of seeded.entries) forge.site.issues.delete(e.issueKey);
    const result = data(await run(resetDemo as Fn, {}, OUTSIDER));
    expect(result).toEqual({ removedCases: 3, deletedIssues: 0, archivedIssues: 0 });
    expect([...forge.store.keys()].filter((k) => k.slice(0, 4) === 'prr:')).toEqual([]);
    expect(forge.callsTo('GET', /^\/rest\/api\/3\/mypermissions$/).some((c) => c.query.get('projectKey') === 'PRR')).toBe(true);
  });

  it('cleans storage for a demo issue someone already deleted in Jira', async () => {
    const seeded = await seed();
    const gone = seeded.entries[2].issueKey;
    forge.site.issues.delete(gone);
    const result = data(await run(resetDemo as Fn, {}));
    expect(result).toEqual({ removedCases: 3, deletedIssues: 2, archivedIssues: 0 });
    expect([...forge.store.keys()].filter((k) => k.includes(gone))).toEqual([]);
  });

  it('never removes a non-demo case that now sits on an indexed issue key', async () => {
    const seeded = await seed();
    const key = seeded.entries[1].issueKey;
    const stored = forge.store.get(`prr:case:${key}`) as Record<string, unknown>;
    forge.store.set(`prr:case:${key}`, { ...stored, isDemo: false, demoSeedId: null });
    const result = data(await run(resetDemo as Fn, {}));
    expect(result).toEqual({ removedCases: 2, deletedIssues: 2, archivedIssues: 0 });
    expect(forge.store.has(`prr:case:${key}`)).toBe(true);
    expect(forge.site.issues.has(key)).toBe(true);
    expect(forge.callsTo('DELETE', new RegExp(`/issue/${key}$`))).toHaveLength(0);
  });
});
