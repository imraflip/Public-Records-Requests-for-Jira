import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../integration/support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('../integration/support/fakeForge')).apiModule);

import { ACCOUNT_ID, PROJECT_KEY, actor, forge } from '../integration/support/fakeForge';
import { evaluateClosureGates } from '../../src/domain/closureGate';
import { VALID_EXEMPTION_CODES } from '../../src/domain/exemptions';
import { buildPrecedentEntries } from '../../src/domain/precedentEngine';
import { normalizeRecord } from '../../src/domain/normalizer';
import { acknowledgeConflict, decideRedaction } from '../../src/services/caseService';
import { DEMO_RELEASED_SENTENCE, DEMO_WITHHELD_FORMULA, seedRealisticDemo } from '../../src/services/demoSeeder';
import { appendPrecedents, getOrCreateHashKey, loadCaseBundle } from '../../src/storage/kvsRepository';
import { handler as rovoHandler } from '../../src/rovo/router';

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

describe('prr-search-precedents', () => {
  it('fails closed with INSUFFICIENT_PERMISSION before any KVS read when no issueKey or projectKey exists', async () => {
    await seedDemoCases();
    const beforeGetMany = forge.kvsCalls.getMany;
    const res = await rovoHandler(
      { queryText: DEMO_RELEASED_SENTENCE },
      rovoContext('prr-search-precedents', { projectKey: null, issueKey: null })
    );
    expect(res).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.kvsCalls.getMany).toBe(beforeGetMany);
  });

  it('rejects invalid exemptionCode with self-correcting validExemptionCodes', async () => {
    const { bridgeKey } = await seedDemoCases();
    const res = await rovoHandler(
      { queryText: DEMO_WITHHELD_FORMULA, exemptionCode: 'b(42)', issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(res).toMatchObject({
      ok: false,
      errorCode: 'INVALID_EXEMPTION_CODE',
      validExemptionCodes: [...VALID_EXEMPTION_CODES]
    });
  });

  it('detects WAIVER_WARNING for released text and CONSISTENCY_CONFLICT / PRECEDENT_MATCH for withheld text via token-window search', async () => {
    const { precedentKey, bridgeKey } = await seedDemoCases();

    // Substring of previously released sentence triggers WAIVER_WARNING.
    const waiverRes = await rovoHandler(
      { queryText: 'steel girder replacement schedule', issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(waiverRes.ok).toBe(true);
    if (!waiverRes.ok) return;
    expect(waiverRes.data.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          riskType: 'WAIVER_WARNING',
          caseKey: precedentKey,
          disposition: 'RELEASED_UNREDACTED'
        })
      ])
    );

    // Full paragraph containing previously withheld b(4) formula matches via token window!
    const consistencyRes = await rovoHandler(
      {
        queryText: `Paragraph text: ${DEMO_WITHHELD_FORMULA}. The current bid package repeats this pricing method.`,
        issueKey: bridgeKey
      },
      rovoContext('prr-search-precedents')
    );
    expect(consistencyRes.ok).toBe(true);
    if (!consistencyRes.ok) return;
    expect(consistencyRes.data.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          riskType: 'CONSISTENCY_CONFLICT',
          caseKey: precedentKey,
          disposition: 'UPHELD_REDACTION',
          exemptionCode: 'b(4)'
        })
      ])
    );
    // Active conflicts on PRR-2 are also returned quote-free.
    expect(consistencyRes.data.activeCaseConflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'CONSISTENCY_CONFLICT',
          precedentCaseKey: precedentKey,
          precedentExemptionCode: 'b(4)',
          acknowledged: false
        })
      ])
    );

    // Querying with matching exemptionCode marks exact exemption alignment as PRECEDENT_MATCH and populates exemptionMatches.
    const alignedRes = await rovoHandler(
      { queryText: DEMO_WITHHELD_FORMULA, exemptionCode: 'b(4)', issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(alignedRes.ok).toBe(true);
    if (!alignedRes.ok) return;
    expect(alignedRes.data.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          riskType: 'PRECEDENT_MATCH',
          caseKey: precedentKey,
          exemptionCode: 'b(4)'
        })
      ])
    );
    expect(alignedRes.data.exemptionMatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          riskType: 'PRECEDENT_MATCH',
          caseKey: precedentKey,
          exemptionCode: 'b(4)'
        })
      ])
    );

    // Verify zero hashKey or withheld quote text leakage.
    const hashKey = forge.secrets.get('prr:secret:hash-key') as string;
    const serialized = JSON.stringify(alignedRes);
    expect(serialized).not.toContain(hashKey);
    expect(serialized).not.toContain(DEMO_WITHHELD_FORMULA);
    expect(serialized).not.toContain('normalizedText');
  });

  it('filters out precedents from restricted Jira projects the caller cannot browse', async () => {
    const { precedentKey, bridgeKey } = await seedDemoCases();
    const hashKey = await getOrCreateHashKey();

    // Add a restricted Jira project issue SEC-99 with a matching b(4) precedent and a released phrase.
    forge.addIssue('SEC-99', 'Restricted Security Contract');
    forge.site.issuePermissionOverrides.set('SEC-99', { BROWSE_PROJECTS: false, EDIT_ISSUES: false });

    const restrictedQuote = 'Proprietary security sensor calibration coefficient alpha-9';
    const restrictedReleased = 'The restricted facility perimeter inspection log was archived.';
    const norm = normalizeRecord({
      recordId: 'rec-sec-1',
      issueKey: 'SEC-99',
      rawText: `${restrictedQuote}.\n\n${restrictedReleased}`,
      title: 'Restricted Contract',
      sourceType: 'STRUCTURED_PASTE',
      sourceRef: 'paste:sec',
      importedAt: '2026-01-01T00:00:00.000Z',
      importedBy: 'sec-officer'
    });
    if (!norm.ok) throw new Error('normalize failed');

    const entries = buildPrecedentEntries({
      caseKey: 'SEC-99',
      releasedAt: '2026-01-02T00:00:00.000Z',
      records: [norm.record],
      redactions: [
        {
          id: 'red-sec-1',
          issueKey: 'SEC-99',
          recordId: 'rec-sec-1',
          paragraphId: 'P-01',
          exactQuote: restrictedQuote,
          startOffset: 0,
          endOffset: restrictedQuote.length,
          exemptionCode: 'b(4)',
          rationale: 'Confidential security vendor commercial formula.',
          source: 'OFFICER_MANUAL',
          humanDecision: 'UPHELD',
          proposedBy: 'sec-officer',
          proposedAt: '2026-01-01T00:00:00.000Z',
          decidedBy: 'sec-officer',
          decidedAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      hashKey
    });
    await appendPrecedents(entries);

    // Searching restricted quote or b(4) must NEVER expose SEC-99 while still returning authorized PRR-1.
    const res1 = await rovoHandler(
      { queryText: restrictedQuote, exemptionCode: 'b(4)', issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(res1.data.matches).toEqual([]);
    const exMatches = res1.data.exemptionMatches as Array<{ caseKey: string }>;
    expect(exMatches.some((m) => m.caseKey === precedentKey)).toBe(true);
    expect(exMatches.some((m) => m.caseKey === 'SEC-99')).toBe(false);
    expect(JSON.stringify(res1)).not.toContain('SEC-99');

    // Searching restricted released sentence also returns zero matches.
    const res2 = await rovoHandler(
      { queryText: restrictedReleased, issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.data.matches).toEqual([]);
    expect(JSON.stringify(res2)).not.toContain('SEC-99');
  });

  it('requires SENSITIVE (EDIT_ISSUES) to match UPHELD_REDACTION text while allowing SUMMARY (BROWSE_PROJECTS) waiver checks', async () => {
    const { precedentKey, bridgeKey } = await seedDemoCases();
    const hashKey = await getOrCreateHashKey();

    // 1. BROWSE-only caller on target issue cannot confirm withheld UPHELD_REDACTION text.
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const browseUpheldProbe = await rovoHandler(
      { queryText: DEMO_WITHHELD_FORMULA, exemptionCode: 'b(4)', issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(browseUpheldProbe.ok).toBe(true);
    if (!browseUpheldProbe.ok) return;
    expect(browseUpheldProbe.data.upheldTextSearchAuthorized).toBe(false);
    expect(browseUpheldProbe.data.matches).toEqual([]);
    // Quote-free exemption metadata and active conflict summaries remain available to SUMMARY callers.
    expect(browseUpheldProbe.data.exemptionMatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ caseKey: precedentKey, exemptionCode: 'b(4)' })])
    );

    // BROWSE-only caller can still run RELEASED_UNREDACTED waiver checks.
    const browseWaiver = await rovoHandler(
      { queryText: 'steel girder replacement schedule', issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(browseWaiver.ok).toBe(true);
    if (!browseWaiver.ok) return;
    expect(browseWaiver.data.upheldTextSearchAuthorized).toBe(false);
    expect(browseWaiver.data.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          riskType: 'WAIVER_WARNING',
          caseKey: precedentKey,
          disposition: 'RELEASED_UNREDACTED'
        })
      ])
    );

    // 2. Editor on target issue still cannot confirm UPHELD_REDACTION text in another case where they only have BROWSE_PROJECTS.
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ISSUES: true };
    forge.addIssue('RO-55', 'Read-Only External Project Case');
    forge.site.issuePermissionOverrides.set('RO-55', { BROWSE_PROJECTS: true, EDIT_ISSUES: false });

    const roWithheld = 'Confidential external vendor calibration formula zeta-4';
    const roReleased = 'The external bridge repainting timeline was published publicly.';
    const norm = normalizeRecord({
      recordId: 'rec-ro-1',
      issueKey: 'RO-55',
      rawText: `${roWithheld}.\n\n${roReleased}`,
      title: 'Read-Only External Record',
      sourceType: 'STRUCTURED_PASTE',
      sourceRef: 'paste:ro',
      importedAt: '2026-01-01T00:00:00.000Z',
      importedBy: 'ext-officer'
    });
    if (!norm.ok) throw new Error('normalize failed');

    await appendPrecedents(
      buildPrecedentEntries({
        caseKey: 'RO-55',
        releasedAt: '2026-01-02T00:00:00.000Z',
        records: [norm.record],
        redactions: [
          {
            id: 'red-ro-1',
            issueKey: 'RO-55',
            recordId: 'rec-ro-1',
            paragraphId: 'P-01',
            exactQuote: roWithheld,
            startOffset: 0,
            endOffset: roWithheld.length,
            exemptionCode: 'b(4)',
            rationale: 'Confidential commercial vendor methodology.',
            source: 'OFFICER_MANUAL',
            humanDecision: 'UPHELD',
            proposedBy: 'ext-officer',
            proposedAt: '2026-01-01T00:00:00.000Z',
            decidedBy: 'ext-officer',
            decidedAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        hashKey
      })
    );

    const crossProjectWithheldProbe = await rovoHandler(
      { queryText: roWithheld, issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(crossProjectWithheldProbe.ok).toBe(true);
    if (!crossProjectWithheldProbe.ok) return;
    expect(crossProjectWithheldProbe.data.upheldTextSearchAuthorized).toBe(true);
    expect(crossProjectWithheldProbe.data.matches).toEqual([]);

    const crossProjectReleased = await rovoHandler(
      { queryText: roReleased, issueKey: bridgeKey },
      rovoContext('prr-search-precedents')
    );
    expect(crossProjectReleased.ok).toBe(true);
    if (!crossProjectReleased.ok) return;
    expect(crossProjectReleased.data.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          riskType: 'WAIVER_WARNING',
          caseKey: 'RO-55',
          disposition: 'RELEASED_UNREDACTED'
        })
      ])
    );
  });
});

describe('Rovo proposals triggering WAIVER_WARNING & CONSISTENCY_CONFLICT and officer acknowledgment unlocking Gate 4', () => {
  it('raises WAIVER_WARNING on a Rovo proposal for previously released text and requires human acknowledgment before Gate 4 passes', async () => {
    const { precedentKey, bridgeKey } = await seedDemoCases();
    const hashKey = await getOrCreateHashKey();
    const beforeBundle = (await loadCaseBundle(bridgeKey))!.bundle;
    const record = beforeBundle.records[0]!;

    // Initially, PRR-2 has 1 active CONSISTENCY_CONFLICT on P-07 (DEMO_WITHHELD_FORMULA).
    const initialConflicts = beforeBundle.conflicts.filter((c) => c.status === 'ACTIVE');
    expect(initialConflicts).toHaveLength(1);
    expect(initialConflicts[0]).toMatchObject({
      type: 'CONSISTENCY_CONFLICT',
      paragraphId: 'P-07',
      precedentCaseKey: precedentKey,
      precedentExemptionCode: 'b(4)',
      acknowledged: false
    });

    // Rovo proposes redacting DEMO_RELEASED_SENTENCE in P-06 -> immediately triggers WAIVER_WARNING!
    const propRes = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-06',
        exactQuote: DEMO_RELEASED_SENTENCE,
        exemptionCode: 'b(5)',
        rationale: 'Deliberative committee scheduling note withheld pending legal review.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(propRes.ok).toBe(true);
    if (!propRes.ok) return;

    const proposal = propRes.data.proposal as { id: string; humanDecision: string };
    expect(proposal.humanDecision).toBe('PENDING');
    const returnedConflicts = propRes.data.conflicts as Array<{ type: string; precedentCaseKey: string; id: string }>;
    expect(returnedConflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'WAIVER_WARNING',
          precedentCaseKey: precedentKey
        })
      ])
    );

    // Gate 4 (CONFLICTS_ACKNOWLEDGED) is now blocked on 2 active unacknowledged conflicts.
    const midLoaded = (await loadCaseBundle(bridgeKey))!;
    const midGates = evaluateClosureGates(midLoaded.bundle, hashKey);
    const gate4Before = midGates.gates.find((g) => g.id === 'CONFLICTS_ACKNOWLEDGED')!;
    expect(gate4Before.passed).toBe(false);
    expect(gate4Before.blockingCount).toBe(2);

    // Rovo proposes redacting DEMO_WITHHELD_FORMULA in P-07 -> officer UPHOLDS it -> CONSISTENCY_CONFLICT becomes RESOLVED!
    const propFormula = await rovoHandler(
      {
        issueKey: bridgeKey,
        recordId: record.recordId,
        paragraphId: 'P-07',
        exactQuote: DEMO_WITHHELD_FORMULA,
        exemptionCode: 'b(4)',
        rationale: 'Confidential commercial contractor pricing method protected under trade secret law.'
      },
      rovoContext('prr-propose-redaction')
    );
    expect(propFormula.ok).toBe(true);
    if (!propFormula.ok) return;
    const formulaProposalId = (propFormula.data.proposal as { id: string }).id;

    const afterFormulaLoad = (await loadCaseBundle(bridgeKey))!;
    const afterUpholdFormula = await decideRedaction(liveActor(), {
      issueKey: bridgeKey,
      expectedCaseRevision: afterFormulaLoad.revisions.case,
      recordId: record.recordId,
      redactionId: formulaProposalId,
      decision: 'UPHELD'
    });
    const resolvedConsistency = afterUpholdFormula.conflicts.find((c) => c.type === 'CONSISTENCY_CONFLICT')!;
    expect(resolvedConsistency.status).toBe('RESOLVED');

    // WAIVER_WARNING still blocks Gate 4 until officer acknowledges it with a legal note.
    const gate4Mid = afterUpholdFormula.gates.gates.find((g) => g.id === 'CONFLICTS_ACKNOWLEDGED')!;
    expect(gate4Mid.passed).toBe(false);
    expect(gate4Mid.blockingCount).toBe(1);

    const waiverConflict = afterUpholdFormula.conflicts.find((c) => c.type === 'WAIVER_WARNING' && c.status === 'ACTIVE')!;
    const afterAck = await acknowledgeConflict(liveActor(), {
      issueKey: bridgeKey,
      expectedCaseRevision: afterUpholdFormula.revision,
      conflictId: waiverConflict.id,
      note: 'Reviewed prior disclosure; waiver risk documented and cleared by municipal counsel.'
    });

    // Gate 4 now passes!
    const gate4After = afterAck.gates.gates.find((g) => g.id === 'CONFLICTS_ACKNOWLEDGED')!;
    expect(gate4After.passed).toBe(true);
    expect(gate4After.blockingCount).toBe(0);
  });
});
