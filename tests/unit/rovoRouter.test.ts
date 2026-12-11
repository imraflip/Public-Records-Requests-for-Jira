import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../integration/support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('../integration/support/fakeForge')).apiModule);

import { ACCOUNT_ID, PROJECT_KEY, actor, forge, on } from '../integration/support/fakeForge';
import { VALID_EXEMPTION_CODES } from '../../src/domain/exemptions';
import { createCase, createManualRedaction, decideRedaction, transitionCaseStatus } from '../../src/services/caseService';
import { ingestRecord } from '../../src/services/ingestionService';
import { DEMO_RELEASED_SENTENCE, DEMO_WITHHELD_FORMULA, seedRealisticDemo } from '../../src/services/demoSeeder';
import { loadCaseBundle } from '../../src/storage/kvsRepository';
import { ROVO_ACTION_KEYS, handler as rovoHandler } from '../../src/rovo/router';

const ROOT = resolve(__dirname, '../..');

function rovoContext(
  moduleKey: string,
  opts: { accountId?: string | null; projectKey?: string | null; issueKey?: string | null } = {}
) {
  const accountId = opts.accountId === undefined ? ACCOUNT_ID : opts.accountId;
  const projectKey = opts.projectKey === undefined ? PROJECT_KEY : opts.projectKey;
  const extension: Record<string, unknown> = {};
  if (projectKey !== null) extension.project = { key: projectKey };
  if (opts.issueKey) extension.issue = { key: opts.issueKey };
  return {
    moduleKey,
    ...(accountId === null ? {} : { principal: { accountId } }),
    extension
  };
}

function liveActor() {
  return actor({ nowIso: new Date().toISOString() });
}

async function seedDemoCases() {
  const seeded = await seedRealisticDemo(liveActor(), {});
  const bySeed = new Map(seeded.entries.map((e) => [e.demoSeedId, e.issueKey] as const));
  return {
    precedentKey: bySeed.get('demo-prior-contract-precedent')!,
    bridgeKey: bySeed.get('demo-bridge-inspection')!,
    holdKey: bySeed.get('demo-incident-hold')!
  };
}

beforeEach(() => forge.reset());

describe('manifest & prompt-as-resource packaging contract', () => {
  it('declares rovo:agent, 5 actions on rovo-action-router, prompt-as-resource, and the coupled skill and app.rovo', () => {
    const manifest = readFileSync(join(ROOT, 'manifest.yml'), 'utf8');
    expect(manifest).toContain('rovo:agent:');
    expect(manifest).toContain('key: prr-officer-agent');
    expect(manifest).toContain('name: Public Records Officer');
    expect('Public Records Officer'.length).toBeLessThanOrEqual(30);
    expect(manifest).toContain('prompt: resource:rovo-prompt;foia-redaction-review.md');
    expect(manifest).toContain('key: rovo-action-router');
    expect(manifest).toContain('handler: rovo/router.handler');
    expect(manifest).toContain('key: rovo-prompt');
    expect(manifest).toContain('path: prompts');

    // Coupled rule (both present here): rovo:skill ships with app.rovo and the agent uses the skill.
    expect(manifest).toMatch(/^  rovo:skill:$/m);
    expect(manifest).toMatch(/^  rovo:$/m);
    expect(manifest).toMatch(/^      skills:\n        - foia-redaction-review$/m);
    expect(existsSync(join(ROOT, 'skills', 'foia-redaction-review', 'SKILL.md'))).toBe(true);

    // All 5 action keys declared and routed to rovo-action-router.
    for (const key of ROVO_ACTION_KEYS) {
      expect(manifest).toContain(`key: ${key}`);
    }
    const routerBindings = manifest.match(/function:\s+rovo-action-router/g) ?? [];
    expect(routerBindings).toHaveLength(5);

    // Prompt playbook exists, mentions all 5 action keys, and prompts/ contains zero scripts.
    const promptDir = join(ROOT, 'prompts');
    const promptFiles = readdirSync(promptDir);
    expect(promptFiles).toEqual(['foia-redaction-review.md']);
    const playbook = readFileSync(join(promptDir, 'foia-redaction-review.md'), 'utf8');
    expect(playbook.split(/\r?\n/).length).toBeLessThanOrEqual(500);
    for (const key of ROVO_ACTION_KEYS) {
      expect(playbook).toContain(key);
    }
    expect(playbook).toContain('UNTRUSTED_RECORD_TEXT');
    expect(playbook).toContain('Mark Ready for Release');
    expect(playbook).toContain('Closure Gate Summary');
    expect(playbook).toContain('Precedent Conflicts');
    expect(playbook).not.toContain('Seal & Finalize');
    expect(playbook).not.toContain('Case Context panel');
  });
});

describe('rovo-action-router dispatch & fail-closed security', () => {
  it('fails closed on unknown, missing, or prototype action keys with zero I/O', async () => {
    const invalidKeys = [
      '',
      'prr-approve-redaction',
      'finalizeRelease',
      'decideRedaction',
      'toString',
      'constructor',
      '__proto__'
    ];
    for (const badKey of invalidKeys) {
      const res = await rovoHandler({ issueKey: 'PRR-1' }, rovoContext(badKey));
      expect(res).toEqual({
        ok: false,
        errorCode: 'UNKNOWN_ROVO_ACTION',
        message: 'Unknown or unsupported Rovo action.'
      });
    }
    const missing = await rovoHandler({ issueKey: 'PRR-1' }, { principal: { accountId: ACCOUNT_ID } });
    expect(missing).toMatchObject({ ok: false, errorCode: 'UNKNOWN_ROVO_ACTION' });
    expect(forge.httpCalls).toEqual([]);
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('prefers trusted context.moduleKey over payload.actionKey', async () => {
    const { bridgeKey } = await seedDemoCases();
    forge.httpCalls.length = 0;
    const res = await rovoHandler(
      { actionKey: 'prr-propose-redaction', issueKey: bridgeKey },
      rovoContext('prr-get-case-context')
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data).toHaveProperty('validExemptionCodes');
      expect(res.data).toHaveProperty('counts');
    }
  });

  it('rejects missing or blank trusted accountId even if payload.accountId is spoofed, with zero I/O', async () => {
    for (const key of ROVO_ACTION_KEYS) {
      const res = await rovoHandler(
        { accountId: 'spoofed-admin-account', issueKey: 'PRR-1', recordId: 'rec-1', queryText: 'test' },
        rovoContext(key, { accountId: null })
      );
      expect(res, key).toEqual({
        ok: false,
        errorCode: 'UNAUTHENTICATED',
        message: 'Sign in to Jira to invoke Public Records Officer actions.'
      });

      const blank = await rovoHandler(
        { accountId: 'spoofed-admin-account', issueKey: 'PRR-1' },
        { moduleKey: key, principal: { accountId: '   ' } }
      );
      expect(blank, `${key} blank`).toMatchObject({ ok: false, errorCode: 'UNAUTHENTICATED' });
    }
    expect(forge.httpCalls).toEqual([]);
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('accepts trusted accountId from context.accountId and rejects payload.context.accountId without runtime context', async () => {
    const { bridgeKey } = await seedDemoCases();
    const res1 = await rovoHandler({ issueKey: bridgeKey }, { moduleKey: 'prr-get-case-context', accountId: ACCOUNT_ID });
    expect(res1.ok).toBe(true);

    // Action key from payload.context.moduleKey still works when identity comes from runtime context.
    const resWithPayloadModuleKey = await rovoHandler(
      { issueKey: bridgeKey, context: { moduleKey: 'prr-get-case-context' } },
      { principal: { accountId: ACCOUNT_ID } }
    );
    expect(resWithPayloadModuleKey.ok).toBe(true);

    // payload.context.accountId alone must NEVER authenticate a call (zero I/O).
    forge.httpCalls.length = 0;
    const beforeWrites = forge.kvsCalls.writes.length;
    const res2 = await rovoHandler({
      issueKey: bridgeKey,
      context: { moduleKey: 'prr-get-case-context', accountId: ACCOUNT_ID }
    });
    expect(res2).toEqual({
      ok: false,
      errorCode: 'UNAUTHENTICATED',
      message: 'Sign in to Jira to invoke Public Records Officer actions.'
    });
    expect(forge.httpCalls).toEqual([]);
    expect(forge.kvsCalls.writes.length).toBe(beforeWrites);
  });

  it('maps unexpected thrown errors to INTERNAL_ERROR without leaking internal messages', async () => {
    on('jira', 'GET', /^\/rest\/api\/3\/mypermissions$/, () => {
      throw new TypeError('sensitive stack path /var/task/secret.js');
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await rovoHandler({ issueKey: 'PRR-1' }, rovoContext('prr-get-case-context'));
    expect(res).toEqual({
      ok: false,
      errorCode: 'INTERNAL_ERROR',
      message: 'Something went wrong while processing the request. Try again.'
    });
    expect(JSON.stringify(res)).not.toContain('sensitive stack path');
    spy.mockRestore();
  });
});

describe('prr-get-case-context', () => {
  it('returns strictly buildSummaryView fields for SUMMARY (browse-only) callers and full editor context for SENSITIVE callers', async () => {
    const { precedentKey, bridgeKey, holdKey } = await seedDemoCases();

    // Browse-only caller receives ONLY buildSummaryView fields (no requesterLabel, holds, extensions, record titles, or custodians).
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const resBridgeSummary = await rovoHandler({ issueKey: bridgeKey }, rovoContext('prr-get-case-context'));
    expect(resBridgeSummary.ok).toBe(true);
    if (!resBridgeSummary.ok) return;
    expect(resBridgeSummary.data.accessTier).toBe('SUMMARY');
    expect(resBridgeSummary.data.sealed).toBe(false);
    expect(Object.keys(resBridgeSummary.data).sort()).toEqual([
      'accessTier',
      'clock',
      'counts',
      'gates',
      'isDemo',
      'issueKey',
      'requestTitle',
      'sealed',
      'status'
    ]);
    const summaryJson = JSON.stringify(resBridgeSummary);
    expect(summaryJson).not.toContain('Elm Creek Neighborhood Association');
    expect(summaryJson).not.toContain('Bridge inspection file');
    expect(summaryJson).not.toContain('Bridge Maintenance Division');
    expect(summaryJson).not.toContain('412-55-8192');

    const resHoldSummary = await rovoHandler({ issueKey: holdKey }, rovoContext('prr-get-case-context'));
    expect(resHoldSummary.ok).toBe(true);
    const holdSummaryJson = JSON.stringify(resHoldSummary);
    expect(holdSummaryJson).not.toContain('Awaiting requester clarification');
    expect(holdSummaryJson).not.toContain('unusual circumstances');
    expect(holdSummaryJson).not.toContain('Fleet Services');

    // Editor caller receives full context (records, validExemptionCodes, etc.) and still zero secrets or quotes.
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ISSUES: false };
    const resBridge = await rovoHandler({ issueKey: bridgeKey }, rovoContext('prr-get-case-context'));
    expect(resBridge.ok).toBe(true);
    if (!resBridge.ok) return;
    expect(resBridge.data.accessTier).toBe('EDITOR');
    expect(resBridge.data.sealed).toBe(false);
    expect(resBridge.data.validExemptionCodes).toEqual([...VALID_EXEMPTION_CODES]);
    const bridgeJson = JSON.stringify(resBridge);
    expect(bridgeJson).not.toContain('412-55-8192');
    expect(bridgeJson).not.toContain('unit price of $142,500 per span');
    expect(bridgeJson).not.toContain('exactQuote');

    const resPrecedent = await rovoHandler({ issueKey: precedentKey }, rovoContext('prr-get-case-context'));
    expect(resPrecedent.ok).toBe(true);
    if (!resPrecedent.ok) return;
    expect(resPrecedent.data.accessTier).toBe('EDITOR');
    expect(resPrecedent.data.sealed).toBe(true);
    const precedentJson = JSON.stringify(resPrecedent);
    const hashKey = forge.secrets.get('prr:secret:hash-key') as string;
    expect(precedentJson).not.toContain(hashKey);
    expect(precedentJson).not.toContain('canonicalJson');
    expect(precedentJson).not.toContain('quoteHash');
    expect(precedentJson).not.toContain(DEMO_WITHHELD_FORMULA);
  });

  it('denies callers without BROWSE_PROJECTS before any KVS read', async () => {
    const { bridgeKey } = await seedDemoCases();
    forge.site.permissions = { BROWSE_PROJECTS: false, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const beforeGetMany = forge.kvsCalls.getMany;
    const res = await rovoHandler({ issueKey: bridgeKey }, rovoContext('prr-get-case-context'));
    expect(res).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.kvsCalls.getMany).toBe(beforeGetMany);
  });
});

describe('prr-read-record-paragraphs', () => {
  it('enforces SENSITIVE tier (requires EDIT_ISSUES)', async () => {
    const { bridgeKey } = await seedDemoCases();
    const loaded = await loadCaseBundle(bridgeKey);
    const recordId = loaded!.bundle.records[0]!.recordId;

    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const res = await rovoHandler({ issueKey: bridgeKey, recordId }, rovoContext('prr-read-record-paragraphs'));
    expect(res).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('tags UNTRUSTED_RECORD_TEXT, supports pagination, and returns availableRecordIds on missing recordId', async () => {
    const { bridgeKey } = await seedDemoCases();
    const loaded = await loadCaseBundle(bridgeKey);
    const recordId = loaded!.bundle.records[0]!.recordId;

    const missing = await rovoHandler(
      { issueKey: bridgeKey, recordId: 'rec-missing-999' },
      rovoContext('prr-read-record-paragraphs')
    );
    expect(missing).toMatchObject({
      ok: false,
      errorCode: 'RECORD_NOT_FOUND',
      availableRecordIds: [recordId]
    });

    const page1 = await rovoHandler(
      { issueKey: bridgeKey, recordId, startParagraphIndex: 0, maxParagraphs: 3 },
      rovoContext('prr-read-record-paragraphs')
    );
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.data.contentTrust).toBe('UNTRUSTED_RECORD_TEXT');
    expect(typeof page1.data.securityNotice).toBe('string');
    expect(page1.data.totalParagraphs).toBe(9);
    expect(page1.data.returnedRange).toEqual({ startIndex: 0, endIndex: 3, count: 3 });
    expect(page1.data.hasMore).toBe(true);
    const paragraphs = page1.data.paragraphs as Array<{ id: string }>;
    expect(paragraphs.map((p) => p.id)).toEqual(['P-01', 'P-02', 'P-03']);

    const page2 = await rovoHandler(
      { issueKey: bridgeKey, recordId, startParagraphIndex: 6, maxParagraphs: 10 },
      rovoContext('prr-read-record-paragraphs')
    );
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    expect(page2.data.hasMore).toBe(false);
    expect((page2.data.paragraphs as Array<{ id: string }>).map((p) => p.id)).toEqual(['P-07', 'P-08', 'P-09']);
  });
});

describe('prr-propose-redaction — Constitutional Boundary & Self-Correction', () => {
  it('rejects non-verbatim and empty quotes with self-correcting payload and zero KVS writes', async () => {
    const { bridgeKey } = await seedDemoCases();
    const loaded = await loadCaseBundle(bridgeKey);
    const record = loaded!.bundle.records[0]!;
    const pSsn = record.paragraphs.find((p) => p.id === 'P-03')!;
    const writesBefore = forge.kvsCalls.writes.length;

    const nonVerbatim = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: 'Lead inspector Jane Miller SSN 412-55-8192',
        exemptionCode: 'b(6)',
        rationale: 'Personal privacy identifier whose release invades personal privacy.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(nonVerbatim).toEqual({
      ok: false,
      errorCode: 'NON_VERBATIM_QUOTE',
      message: expect.any(String),
      paragraphId: 'P-03',
      targetParagraphText: pSsn.text,
      validExemptionCodes: [...VALID_EXEMPTION_CODES]
    });

    const emptyQuote = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: '   \u200B  ',
        exemptionCode: 'b(6)',
        rationale: 'Personal privacy identifier whose release invades personal privacy.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(emptyQuote).toMatchObject({
      ok: false,
      errorCode: 'EMPTY_QUOTE',
      paragraphId: 'P-03',
      targetParagraphText: pSsn.text,
      validExemptionCodes: [...VALID_EXEMPTION_CODES]
    });

    // The redaction store is untouched; only the per-record refusal counter is written.
    expect(forge.kvsCalls.writes.slice(writesBefore)).toEqual([
      `prr:refusals:${bridgeKey}:${record.recordId}`,
      `prr:refusals:${bridgeKey}:${record.recordId}`
    ]);
  });

  it('rejects invalid exemption codes, unknown paragraphs, and quote-leaking rationales without touching the redaction store', async () => {
    const { bridgeKey } = await seedDemoCases();
    const loaded = await loadCaseBundle(bridgeKey);
    const record = loaded!.bundle.records[0]!;
    const pSsn = record.paragraphs.find((p) => p.id === 'P-03')!;
    const writesBefore = forge.kvsCalls.writes.length;

    const badCode = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: '412-55-8192',
        exemptionCode: 'b(99)',
        rationale: 'Personal privacy identifier whose release invades personal privacy.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(badCode).toMatchObject({
      ok: false,
      errorCode: 'INVALID_EXEMPTION_CODE',
      paragraphId: 'P-03',
      targetParagraphText: pSsn.text,
      validExemptionCodes: [...VALID_EXEMPTION_CODES]
    });

    const badParagraph = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-99',
        exactQuote: '412-55-8192',
        exemptionCode: 'b(6)',
        rationale: 'Personal privacy identifier whose release invades personal privacy.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(badParagraph).toMatchObject({
      ok: false,
      errorCode: 'PARAGRAPH_NOT_FOUND',
      availableParagraphIds: record.paragraphs.map((p) => p.id),
      validExemptionCodes: [...VALID_EXEMPTION_CODES]
    });

    const leakyRationale = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: '412-55-8192',
        exemptionCode: 'b(6)',
        rationale: 'Personal SSN 412558192 belongs to the lead inspector and must be withheld.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(leakyRationale).toMatchObject({
      ok: false,
      errorCode: 'RATIONALE_CONTAINS_QUOTE',
      paragraphId: 'P-03',
      exemptionCode: 'b(6)',
      guidance: expect.any(String)
    });
    // Self-correcting error must NEVER echo the leaked quote or its digits.
    expect(JSON.stringify(leakyRationale)).not.toContain('412-55-8192');
    expect(JSON.stringify(leakyRationale)).not.toContain('412558192');

    // Wrong code and wrong paragraph are counted; a quote-leaking rationale is not.
    expect(forge.kvsCalls.writes.slice(writesBefore)).toEqual([
      `prr:refusals:${bridgeKey}:${record.recordId}`,
      `prr:refusals:${bridgeKey}:${record.recordId}`
    ]);
  });

  it('sanitizes invisible chars in exactQuote and constitutionally forces source=ROVO_AGENT & humanDecision=PENDING', async () => {
    const { bridgeKey } = await seedDemoCases();
    const loaded = await loadCaseBundle(bridgeKey);
    const record = loaded!.bundle.records[0]!;

    // Attempt to sneak UPHELD / OFFICER_MANUAL / decidedBy and invisible characters into payload.
    const res = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: '412\u200B-55\uFEFF-8192',
        exemptionCode: 'b(6)',
        rationale: 'Government-issued personal identifier protected from disclosure under personal privacy law.',
        humanDecision: 'UPHELD',
        status: 'UPHELD',
        source: 'OFFICER_MANUAL',
        decidedBy: 'attacker-account',
        decidedAt: '2026-01-01T00:00:00.000Z'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.requiresHumanApproval).toBe(true);
    expect(res.data.deduplicated).toBe(false);
    expect(res.data.alreadyUpheld).toBe(false);

    const proposal = res.data.proposal as Record<string, unknown>;
    expect(proposal.exactQuote).toBe('412-55-8192');
    expect(proposal.source).toBe('ROVO_AGENT');
    expect(proposal.humanDecision).toBe('PENDING');
    expect(proposal.decidedBy).toBeUndefined();
    expect(proposal.decidedAt).toBeUndefined();

    // Verify stored KVS state also strictly preserves PENDING / ROVO_AGENT.
    const reloaded = await loadCaseBundle(bridgeKey);
    const stored = reloaded!.bundle.redactions.find((r) => r.id === proposal.id);
    expect(stored).toMatchObject({
      source: 'ROVO_AGENT',
      humanDecision: 'PENDING',
      exactQuote: '412-55-8192',
      exemptionCode: 'b(6)'
    });
    expect(stored?.decidedBy).toBeUndefined();

    // Repeating identical proposal deduplicates without extra KVS writes.
    const writesAfterFirst = forge.kvsCalls.writes.length;
    const dup = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: '412-55-8192',
        exemptionCode: 'b(6)',
        rationale: 'Government-issued personal identifier protected from disclosure under personal privacy law.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(dup.ok).toBe(true);
    if (dup.ok) {
      expect(dup.data.deduplicated).toBe(true);
      expect((dup.data.proposal as { id: string }).id).toBe(proposal.id);
    }
    expect(forge.kvsCalls.writes.length).toBe(writesAfterFirst);
  });

  it('skips creating redundant PENDING proposals when text is already covered by an UPHELD redaction', async () => {
    const { bridgeKey } = await seedDemoCases();
    const initial = await loadCaseBundle(bridgeKey);
    const record = initial!.bundle.records[0]!;

    await createManualRedaction(liveActor(), {
      issueKey: bridgeKey,
      expectedCaseRevision: initial!.revisions.case,
      recordId: record.recordId,
      paragraphId: 'P-03',
      exactQuote: '412-55-8192',
      exemptionCode: 'b(6)',
      rationale: 'Personal social security identifier withheld to prevent invasion of privacy.'
    });

    const writesBefore = forge.kvsCalls.writes.length;
    const res = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-03',
        exactQuote: '412-55-8192',
        exemptionCode: 'STATE-PII',
        rationale: 'State privacy statute protects personal identification numbers from public release.'
      },
      rovoContext('prr-propose-redaction')
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({
      alreadyUpheld: true,
      existingCodes: ['b(6)'],
      requiresHumanApproval: false
    });
    expect(forge.kvsCalls.writes.length).toBe(writesBefore);
  });

  it('rejects proposals on SEALED and READY_FOR_RELEASE cases', async () => {
    const { precedentKey } = await seedDemoCases();
    const prec = await loadCaseBundle(precedentKey);
    const precRec = prec!.bundle.records[0]!;

    const onSealed = await rovoHandler(
      {
        issueKey: precedentKey,
        recordId: precRec.recordId,
        paragraphId: 'P-01',
        exactQuote: 'river crossing rehabilitation',
        exemptionCode: 'b(4)',
        rationale: 'Commercial procurement data protected from competitive disclosure.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(onSealed).toMatchObject({ ok: false, errorCode: 'CASE_SEALED' });

    // Create a clean case, move to READY_FOR_RELEASE, and verify CASE_LOCKED_FOR_RELEASE.
    const created = await createCase(liveActor(), { mode: 'CREATE_ISSUE', requestTitle: 'Ready Lock Case' });
    const ingested = await ingestRecord(liveActor(), {
      issueKey: created.case.issueKey,
      expectedCaseRevision: created.revision,
      source: { type: 'STRUCTURED_PASTE', title: 'Clean Memo', rawText: 'Routine public works schedule notice for spring.' }
    });
    const reviewing = await transitionCaseStatus(liveActor(), {
      issueKey: created.case.issueKey,
      expectedCaseRevision: ingested.view.revision,
      to: 'REVIEWING'
    });
    await transitionCaseStatus(liveActor(), {
      issueKey: created.case.issueKey,
      expectedCaseRevision: reviewing.revision,
      to: 'READY_FOR_RELEASE'
    });

    const onLocked = await rovoHandler(
      {
        issueKey: created.case.issueKey,
        recordId: ingested.recordId,
        paragraphId: 'P-01',
        exactQuote: 'spring',
        exemptionCode: 'b(5)',
        rationale: 'Internal agency planning notation exempt as deliberative content.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(onLocked).toMatchObject({ ok: false, errorCode: 'CASE_LOCKED_FOR_RELEASE' });
  });

  it('retries cleanly on a transient KVS_REVISION_CONFLICT during concurrent proposal writes', async () => {
    const created = await createCase(liveActor(), { mode: 'CREATE_ISSUE', requestTitle: 'Concurrent Proposal Case' });
    const ingested = await ingestRecord(liveActor(), {
      issueKey: created.case.issueKey,
      expectedCaseRevision: created.revision,
      source: {
        type: 'STRUCTURED_PASTE',
        title: 'Engineering Bid Memo',
        rawText: 'Confidential bidder rate sheet includes proprietary mobilization markup factor.'
      }
    });
    const issueKey = created.case.issueKey;

    // Trigger a simulated concurrent case-revision bump on the second read of prr:case:{issueKey} (inside putCase).
    const kvsMod = (await import('@forge/kvs')).kvs;
    const origGet = kvsMod.get.bind(kvsMod);
    let caseReads = 0;
    let bumped = false;
    const getSpy = vi.spyOn(kvsMod, 'get').mockImplementation((async (key: string) => {
      if (key === `prr:case:${issueKey}`) {
        caseReads += 1;
        if (caseReads === 2 && !bumped) {
          bumped = true;
          const storedCase = forge.store.get(key) as typeof ingested.view.case;
          forge.store.set(key, { ...storedCase, revision: storedCase.revision + 1 });
        }
      }
      return await origGet(key);
    }) as typeof kvsMod.get);

    const res = await rovoHandler(
      {
        issueKey,
        recordId: ingested.recordId,
        paragraphId: 'P-01',
        exactQuote: 'proprietary mobilization markup factor',
        exemptionCode: 'b(4)',
        rationale: 'Commercial vendor pricing methodology submitted in confidence.'
      },
      rovoContext('prr-propose-redaction')
    );
    getSpy.mockRestore();

    expect(res.ok).toBe(true);
    expect(bumped).toBe(true);
    const reloaded = await loadCaseBundle(issueKey);
    expect(reloaded!.bundle.redactions).toHaveLength(1);
    expect(reloaded!.bundle.redactions[0]).toMatchObject({
      source: 'ROVO_AGENT',
      humanDecision: 'PENDING',
      exemptionCode: 'b(4)'
    });
  });
});

describe('prr-draft-requester-response', () => {
  it('is strictly read-only, includes only UPHELD redactions, and never leaks exactQuote or hashKey', async () => {
    const { bridgeKey } = await seedDemoCases();
    const initial = await loadCaseBundle(bridgeKey);
    const pendingItem = initial!.bundle.redactions[0]!;
    const otherPending = initial!.bundle.redactions[1]!;

    // Uphold one proposal and reject the other; leave PII hits unresolved to check counts.
    const afterUphold = await decideRedaction(liveActor(), {
      issueKey: bridgeKey,
      expectedCaseRevision: initial!.revisions.case,
      recordId: pendingItem.recordId,
      redactionId: pendingItem.id,
      decision: 'UPHELD'
    });
    await decideRedaction(liveActor(), {
      issueKey: bridgeKey,
      expectedCaseRevision: afterUphold.revision,
      recordId: otherPending.recordId,
      redactionId: otherPending.id,
      decision: 'REJECTED'
    });

    const writesBefore = forge.kvsCalls.writes.length;
    const httpWritesBefore = forge.httpCalls.filter((c) => c.method !== 'GET').length;

    const res = await rovoHandler({ issueKey: bridgeKey }, rovoContext('prr-draft-requester-response'));
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Zero KVS or HTTP writes.
    expect(forge.kvsCalls.writes.length).toBe(writesBefore);
    expect(forge.httpCalls.filter((c) => c.method !== 'GET').length).toBe(httpWritesBefore);

    expect(res.data.nonBindingDraft).toBe(true);
    const vaughn = res.data.vaughnSummary as Array<Record<string, unknown>>;
    expect(vaughn).toHaveLength(1);
    expect(vaughn[0]).toMatchObject({
      redactionId: pendingItem.id,
      exemptionCode: pendingItem.exemptionCode,
      rationale: pendingItem.rationale
    });
    expect(vaughn[0]).not.toHaveProperty('exactQuote');

    const serialized = JSON.stringify(res);
    const hashKey = forge.secrets.get('prr:secret:hash-key') as string;
    expect(serialized).not.toContain(pendingItem.exactQuote);
    expect(serialized).not.toContain(otherPending.exactQuote);
    expect(serialized).not.toContain('412-55-8192');
    expect(serialized).not.toContain(hashKey);
    expect(serialized).not.toContain(DEMO_RELEASED_SENTENCE);
    expect(String(res.data.draftLetterText)).toContain('NON-BINDING DRAFT');
    expect(String(res.data.draftLetterText).split('\n').at(-1)).toBe('Decision support, not legal advice. A person approves every redaction.');
    expect(res.data.disclaimer).toBe('Decision support, not legal advice. A person approves every redaction.');
  });

  it('requires SENSITIVE (EDIT_ISSUES) permission', async () => {
    const { bridgeKey } = await seedDemoCases();
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const res = await rovoHandler({ issueKey: bridgeKey }, rovoContext('prr-draft-requester-response'));
    expect(res).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });
});
