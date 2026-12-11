import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { ACCOUNT_ID, PROJECT_KEY, actor, forge, kvsModule } from './support/fakeForge';
import {
  type ActorContext,
  createCase,
  createManualRedaction,
  getCaseBundle,
  getCaseSummary,
  getWorkspaceBootstrap,
  toFailure,
  untrackCase
} from '../../src/services/caseService';
import { ingestRecord } from '../../src/services/ingestionService';
import { resetDemo, seedRealisticDemo } from '../../src/services/demoSeeder';
import { loadCaseBundle, summarizeRefusals } from '../../src/storage/kvsRepository';
import { handler as rovoHandler } from '../../src/rovo/router';

type Fn = (a: ActorContext, p: unknown) => Promise<unknown>;

const RATIONALE = 'Personal privacy identifier whose release invades personal privacy.';
const PARAPHRASE = 'Lead inspector Jane Miller SSN 412-55-8192';

function liveActor(): ActorContext {
  return actor({ nowIso: new Date().toISOString() });
}

async function run(fn: Fn, payload: unknown, who: ActorContext = liveActor()) {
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

/** Runtime context Rovo passes when our own agent calls an action. */
function agentContext(moduleKey: string) {
  return { moduleKey, principal: { accountId: ACCOUNT_ID }, extension: { project: { key: PROJECT_KEY } } };
}

/**
 * Shape a `rovo:mcp` tool call delivers (Forge docs, "Build a Rovo MCP hello world app"):
 * the tool inputs at the top level plus `payload.context` with the product context,
 * `cloudId` and `moduleKey` (the action key). The runtime context carries the caller.
 */
function mcpCall(moduleKey: string, inputs: Record<string, unknown>, issueKey: string) {
  const payload = {
    ...inputs,
    context: {
      jira: { url: `https://example.invalid/browse/${issueKey}`, resourceType: 'issue', issueKey, projectKey: PROJECT_KEY },
      cloudId: '00000000-0000-4000-8000-000000000000',
      moduleKey
    }
  };
  const runtime = { principal: { accountId: ACCOUNT_ID }, installContext: 'ari:cloud:jira::site/00000000-0000-4000-8000-000000000000' };
  return rovoHandler(payload, runtime);
}

async function seedBridge() {
  const seeded = await seedRealisticDemo(liveActor(), {});
  const bySeed = new Map(seeded.entries.map((e) => [e.demoSeedId, e.issueKey] as const));
  const bridgeKey = bySeed.get('demo-bridge-inspection')!;
  const precedentKey = bySeed.get('demo-prior-contract-precedent')!;
  const loaded = await loadCaseBundle(bridgeKey);
  const record = loaded!.bundle.records[0]!;
  return { bridgeKey, precedentKey, record, counterKey: `prr:refusals:${bridgeKey}:${record.recordId}` };
}

function propose(issueKey: string, recordId: string, over: Record<string, unknown> = {}) {
  return rovoHandler(
    { issueKey, recordId, paragraphId: 'P-03', exactQuote: '412-55-8192', exemptionCode: 'b(6)', rationale: RATIONALE, ...over },
    agentContext('prr-propose-redaction')
  );
}

function redactionKeys(): Record<string, string> {
  const snap = forge.snapshot();
  return Object.fromEntries(Object.entries(snap).filter(([k]) => k.slice(0, 'prr:redactions:'.length) === 'prr:redactions:'));
}

function refusalKeys(): string[] {
  return [...forge.store.keys()].filter((k) => k.slice(0, 'prr:refusals:'.length) === 'prr:refusals:');
}

beforeEach(() => forge.reset());
afterEach(() => vi.restoreAllMocks());

describe('rovo:mcp tool calls share the router guards', () => {
  it('refuses a paraphrased quote through MCP exactly as through our agent, and counts both', async () => {
    const { bridgeKey, record, counterKey } = await seedBridge();
    const inputs = {
      issueKey: bridgeKey,
      recordId: record.recordId,
      paragraphId: 'P-03',
      exactQuote: PARAPHRASE,
      exemptionCode: 'b(6)',
      rationale: RATIONALE
    };
    const before = redactionKeys();

    const viaAgent = await rovoHandler(inputs, agentContext('prr-propose-redaction'));
    const viaMcp = await mcpCall('prr-propose-redaction', inputs, bridgeKey);

    expect(viaAgent).toMatchObject({ ok: false, errorCode: 'NON_VERBATIM_QUOTE' });
    expect(viaMcp).toEqual(viaAgent);
    expect(redactionKeys()).toEqual(before);
    expect(forge.store.get(counterKey)).toEqual({ total: 2, byCode: { NON_VERBATIM_QUOTE: 2 } });
  });

  it('serves read tools through MCP and still enforces the caller permission', async () => {
    const { bridgeKey } = await seedBridge();
    const ctx = await mcpCall('prr-get-case-context', { issueKey: bridgeKey }, bridgeKey);
    expect(ctx).toMatchObject({ ok: true });

    forge.site.permissions = { BROWSE_PROJECTS: false, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const denied = await mcpCall('prr-get-case-context', { issueKey: bridgeKey }, bridgeKey);
    expect(denied).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('fails closed on an MCP call for a key outside the 5 router actions', async () => {
    const res = await mcpCall('prr-decide-redaction', { issueKey: 'PRR-1' }, 'PRR-1');
    expect(res).toMatchObject({ ok: false, errorCode: 'UNKNOWN_ROVO_ACTION' });
    expect(forge.kvsCalls.writes).toEqual([]);
  });
});

describe('refused suggestion counter', () => {
  it('counts each of the four codes on the record, with no quote, rationale or caller stored', async () => {
    const { bridgeKey, record, counterKey } = await seedBridge();
    const before = redactionKeys();

    expect(await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE })).toMatchObject({ errorCode: 'NON_VERBATIM_QUOTE' });
    expect(await propose(bridgeKey, record.recordId, { exactQuote: '  ​ ' })).toMatchObject({ errorCode: 'EMPTY_QUOTE' });
    expect(await propose(bridgeKey, record.recordId, { exemptionCode: 'b(99)' })).toMatchObject({ errorCode: 'INVALID_EXEMPTION_CODE' });
    expect(await propose(bridgeKey, record.recordId, { paragraphId: 'P-99' })).toMatchObject({ errorCode: 'PARAGRAPH_NOT_FOUND' });
    expect(await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE })).toMatchObject({ errorCode: 'NON_VERBATIM_QUOTE' });

    const counter = forge.store.get(counterKey);
    expect(counter).toEqual({
      total: 5,
      byCode: { NON_VERBATIM_QUOTE: 2, EMPTY_QUOTE: 1, INVALID_EXEMPTION_CODE: 1, PARAGRAPH_NOT_FOUND: 1 }
    });
    expect(summarizeRefusals(counter as never)).toEqual({ quote: 3, other: 2 });
    const stored = JSON.stringify(counter);
    for (const secret of [PARAPHRASE, '412-55-8192', RATIONALE, ACCOUNT_ID, 'b(99)']) expect(stored).not.toContain(secret);
    expect(redactionKeys()).toEqual(before);
  });

  it('does not count missing records, rationale refusals, permission or sealed refusals, bad payloads, or accepted proposals', async () => {
    const { bridgeKey, precedentKey, record } = await seedBridge();
    const precedent = (await loadCaseBundle(precedentKey))!.bundle.records[0]!;

    expect(await propose(bridgeKey, 'rec-missing')).toMatchObject({ errorCode: 'RECORD_NOT_FOUND' });
    expect(await propose(bridgeKey, record.recordId, { rationale: 'too short' })).toMatchObject({ errorCode: 'RATIONALE_TOO_SHORT' });
    expect(await propose(bridgeKey, record.recordId, { rationale: 'The number 412558192 identifies the inspector.' })).toMatchObject({
      errorCode: 'RATIONALE_CONTAINS_QUOTE'
    });
    expect(await propose(bridgeKey, record.recordId, { paragraphId: 'not-a-paragraph' })).toMatchObject({ errorCode: 'INVALID_PAYLOAD' });
    expect(
      await propose(precedentKey, precedent.recordId, { paragraphId: 'P-01', exactQuote: PARAPHRASE, exemptionCode: 'b(4)' })
    ).toMatchObject({ errorCode: 'CASE_SEALED' });

    const accepted = await propose(bridgeKey, record.recordId);
    expect(accepted).toMatchObject({ ok: true });
    const duplicate = await propose(bridgeKey, record.recordId);
    expect(duplicate).toMatchObject({ ok: true, data: { deduplicated: true } });

    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    expect(await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE })).toMatchObject({ errorCode: 'INSUFFICIENT_PERMISSION' });

    expect(refusalKeys()).toEqual([]);
  });

  it('never counts officer actions in the workbench', async () => {
    const { bridgeKey, record } = await seedBridge();
    const rev = (await loadCaseBundle(bridgeKey))!.revisions.case;
    const res = await run(createManualRedaction as Fn, {
      issueKey: bridgeKey,
      expectedCaseRevision: rev,
      recordId: record.recordId,
      paragraphId: 'P-03',
      exactQuote: PARAPHRASE,
      exemptionCode: 'b(6)',
      rationale: RATIONALE
    });
    expect(res.ok).toBe(false);
    expect(refusalKeys()).toEqual([]);
  });

  it('returns the identical response when the counter write fails, and logs only the error name', async () => {
    const { bridgeKey, record, counterKey } = await seedBridge();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    forge.kvsFaults.failSetKeys.add(counterKey);
    const failed = await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE });
    expect(forge.store.has(counterKey)).toBe(false);
    expect(errors).toHaveBeenCalledWith('PRR refusal counter write failed', 'Error');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('412-55-8192');

    forge.kvsFaults.failSetKeys.clear();
    const counted = await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE });
    expect(failed).toEqual(counted);
    expect(forge.store.get(counterKey)).toEqual({ total: 1, byCode: { NON_VERBATIM_QUOTE: 1 } });
  });
});

describe('refusals in case views', () => {
  it('puts per-record counts on the editor bundle only, never on summaries', async () => {
    const { bridgeKey, record } = await seedBridge();
    let view = data(await run(getCaseBundle as Fn, { issueKey: bridgeKey }));
    expect(view.refusals).toEqual({});

    await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE });
    await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE });
    await propose(bridgeKey, record.recordId, { exemptionCode: 'b(99)' });
    view = data(await run(getCaseBundle as Fn, { issueKey: bridgeKey }));
    expect(view.refusals).toEqual({ [record.recordId]: { quote: 2, other: 1 } });

    const summary = data(await run(getCaseSummary as Fn, { issueKey: bridgeKey }));
    expect(summary).not.toHaveProperty('refusals');
    const boot = data(await run(getWorkspaceBootstrap as Fn, {}));
    expect(JSON.stringify(boot)).not.toContain('refusals');

    // A browse-only viewer gets the summary, and the bundle is refused.
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    expect(data(await run(getCaseSummary as Fn, { issueKey: bridgeKey }))).not.toHaveProperty('refusals');
    expect(await run(getCaseBundle as Fn, { issueKey: bridgeKey })).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
  });

  it('leaves the field out when the counters cannot be read, instead of failing the view', async () => {
    const { bridgeKey } = await seedBridge();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const original = kvsModule.kvs.batchGet.bind(kvsModule.kvs);
    vi.spyOn(kvsModule.kvs, 'batchGet').mockImplementation(async (items: Array<{ key: string }>) => {
      if (items[0]!.key.slice(0, 'prr:refusals:'.length) === 'prr:refusals:') throw new TypeError('unavailable');
      return original(items);
    });
    const view = data(await run(getCaseBundle as Fn, { issueKey: bridgeKey }));
    expect(view.case.issueKey).toBe(bridgeKey);
    expect(view).not.toHaveProperty('refusals');
    expect(errors).toHaveBeenCalledWith('PRR refusal counter read failed', 'TypeError');
  });
});

describe('reset and untrack delete the counters', () => {
  it('Reset Demo removes the counters of the demo cases', async () => {
    const { bridgeKey, record, counterKey } = await seedBridge();
    await propose(bridgeKey, record.recordId, { exactQuote: PARAPHRASE });
    expect(forge.store.has(counterKey)).toBe(true);
    data(await run(resetDemo as Fn, {}));
    expect(refusalKeys()).toEqual([]);
  });

  it('untrack removes every counter of that issue and no other', async () => {
    const created = data(await run(createCase as Fn, { mode: 'CREATE_ISSUE', requestTitle: 'Counter cleanup case' }));
    const issueKey = created.case.issueKey as string;
    const ingested = data(
      await run(ingestRecord as Fn, {
        issueKey,
        expectedCaseRevision: created.revision,
        source: { type: 'STRUCTURED_PASTE', title: 'Memo', rawText: 'Routine public works schedule notice for spring.' }
      })
    );
    const res = await rovoHandler(
      {
        issueKey,
        recordId: ingested.recordId,
        paragraphId: 'P-01',
        exactQuote: 'schedule for spring',
        exemptionCode: 'b(5)',
        rationale: 'Internal planning notation exempt as deliberative content.'
      },
      agentContext('prr-propose-redaction')
    );
    expect(res).toMatchObject({ errorCode: 'NON_VERBATIM_QUOTE' });
    // A counter on another issue whose key shares the prefix must survive.
    const neighbour = `prr:refusals:${issueKey}0:rec-x`;
    forge.store.set(neighbour, { total: 1, byCode: { NON_VERBATIM_QUOTE: 1 } });
    expect(refusalKeys()).toContain(`prr:refusals:${issueKey}:${ingested.recordId}`);

    data(await run(untrackCase as Fn, { issueKey, expectedCaseRevision: ingested.view.revision, confirmIssueKey: issueKey }));
    expect(refusalKeys()).toEqual([neighbour]);
  });
});
