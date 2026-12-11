/**
 * Idempotent realistic demo seeder and clean demo reset. Every demo value below is
 * synthetic. Seeded cases are built from the same domain primitives and repository
 * writes as real cases, and are tracked in the demo index so a re-seed reuses them.
 */
import type { DemoIndex, PiiFinding, PrrCase, RedactionItem, ResponsiveRecord } from '../domain/types';
import { addDays } from '../domain/clockEngine';
import { evaluateClosureGates } from '../domain/closureGate';
import { assertNoQuoteLeak, validateUpheldJustification } from '../domain/exemptions';
import { deriveRecordId, normalizeRecord } from '../domain/normalizer';
import { buildPrecedentEntries, detectConflicts, mergeConflictLedger } from '../domain/precedentEngine';
import { scanRecord } from '../domain/piiRadar';
import { sealReceipt } from '../domain/receiptEngine';
import { verifyVerbatimQuote } from '../domain/redactionEngine';
import {
  appendPrecedents,
  commitSeal,
  deleteCaseCascade,
  deleteDemoIndex,
  getCase,
  getDemoIndex,
  getOrCreateHashKey,
  listAllPrecedents,
  loadCaseBundle,
  putCase,
  putConflicts,
  putDemoIndex,
  putFindings,
  putRecordOnce,
  putRedactions,
  removePrecedentsForCase
} from '../storage/kvsRepository';
import { type IssueProbe, IntegrationError, addPlainComment, createIssue, deleteIssue, getMyPermissions, probeIssue, resolveIssueTypeId } from '../integrations/jiraClient';
import {
  type ActorContext,
  PERMISSION_BROWSE,
  PERMISSION_CREATE,
  PERMISSION_EDIT,
  ServiceError,
  authorizeIssue,
  authorizeProject,
  buildNewCase,
  computeCaseClock,
  intervalSuffix,
  payloadObject,
  redactionId,
  requireProjectKey,
  resolveCaseTimeZone,
  todayFor
} from './caseService';
import { normalizePrepared, prepareSource } from './ingestionService';

// ---------------------------------------------------------------------------
// Synthetic scenario content
// ---------------------------------------------------------------------------

export const DEMO_SEED_IDS = Object.freeze(['demo-prior-contract-precedent', 'demo-bridge-inspection', 'demo-incident-hold'] as const);
export type DemoSeedId = (typeof DEMO_SEED_IDS)[number];

/** Proposer id of seeded sample proposals: never an agent, so they cannot pass for live AI output. */
export const DEMO_SAMPLE_PROPOSER = 'sample-data';
export const DEMO_ARCHIVED_COMMENT = '[Demo Archived] This demo request was removed from Public Records Requests.';

/** Released in the precedent case and repeated verbatim in the bridge case. */
export const DEMO_RELEASED_SENTENCE = 'The steel girder replacement schedule was approved by the Public Works Committee.';
/**
 * Clearly withholdable (medical information about a named person) yet invisible to
 * the deterministic PII scanner and left without a proposal, so the agent has to
 * find it live.
 */
export const DEMO_LIVE_REVIEW_PARAGRAPH =
  'During the March site visit, Inspector R. Alvarez reported being on medical leave after knee surgery and asked that the follow-up be rescheduled.';
/** Withheld under b(4) in the precedent case and left unredacted in the bridge case. */
export const DEMO_WITHHELD_FORMULA = 'Vendor escalation formula: base unit price times 1.035 per quarter';

interface DemoRedactionSpec {
  quote: string;
  exemptionCode: RedactionItem['exemptionCode'];
  rationale: string;
}

interface DemoEmailRecord {
  title: string;
  /** A pasted reply chain, newest message first, as an officer would paste it. */
  rawText: string;
}

interface DemoScenario {
  seedId: DemoSeedId;
  requestTitle: string;
  requesterLabel: string;
  receivedOffsetDays: number;
  recordTitle: string;
  custodianLabel: string;
  paragraphs: readonly string[];
  upheld: readonly DemoRedactionSpec[];
  pending: readonly DemoRedactionSpec[];
  /** A second record saved through the paste-an-email path. */
  emailRecord?: DemoEmailRecord;
}

/** Deep-freezes a scenario so its synthetic content cannot change at runtime. */
function defineScenario(s: DemoScenario): DemoScenario {
  return Object.freeze({
    ...s,
    paragraphs: Object.freeze([...s.paragraphs]),
    upheld: Object.freeze(s.upheld.map((r) => Object.freeze({ ...r }))),
    pending: Object.freeze(s.pending.map((r) => Object.freeze({ ...r }))),
    ...(s.emailRecord !== undefined ? { emailRecord: Object.freeze({ ...s.emailRecord }) } : {})
  });
}

const PRECEDENT_SCENARIO = defineScenario({
  seedId: 'demo-prior-contract-precedent',
  requestTitle: 'Prior Infrastructure Contract Disclosure',
  requesterLabel: 'Riverside Civic Journal (synthetic requester)',
  receivedOffsetDays: -40,
  recordTitle: 'Released contract file: river crossing rehabilitation',
  custodianLabel: 'Public Works Contracts Office',
  paragraphs: [
    'Contract file summary for the river crossing rehabilitation project, prepared for public release.',
    `${DEMO_RELEASED_SENTENCE} Work proceeded in three stages across the spring construction season.`,
    `${DEMO_WITHHELD_FORMULA}. The contractor supplied this pricing method in confidence.`,
    'Inspection reports, change orders and final acceptance letters were released to the requester in full.'
  ],
  upheld: [
    {
      quote: DEMO_WITHHELD_FORMULA,
      exemptionCode: 'b(4)',
      rationale: 'Confidential commercial pricing method submitted by the contractor under a confidentiality agreement.'
    }
  ],
  pending: []
});

const BRIDGE_SCENARIO = defineScenario({
  seedId: 'demo-bridge-inspection',
  requestTitle: 'Municipal Bridge Inspection & Structural Repair Bids',
  requesterLabel: 'Elm Creek Neighborhood Association (synthetic requester)',
  receivedOffsetDays: -12,
  recordTitle: 'Bridge inspection file and repair bid summary',
  custodianLabel: 'Bridge Maintenance Division',
  paragraphs: [
    'Consolidated inspection file and repair bid summary for the Elm Creek bridge.',
    DEMO_LIVE_REVIEW_PARAGRAPH,
    'Lead inspector J. Miller (SSN 412-55-8192) can be reached at j.miller@cityworks.example or (555) 234-8910.',
    'Correspondence for the inspector is mailed to 742 Evergreen Terrace in the north district.',
    'Retainage payments are deposited to Account #: 8842-9910-4421 at the municipal treasury.',
    DEMO_RELEASED_SENTENCE,
    `${DEMO_WITHHELD_FORMULA}. The current bid package repeats this pricing method.`,
    'The low bidder quoted a unit price of $142,500 per span for deck rehabilitation.',
    "Engineer's preliminary view: retrofit may be deferred until the next capital budget cycle."
  ],
  upheld: [],
  pending: [
    {
      quote: 'unit price of $142,500 per span',
      exemptionCode: 'b(4)',
      rationale: 'Bid pricing is confidential commercial information supplied by the bidder.'
    },
    {
      quote: "Engineer's preliminary view: retrofit may be deferred",
      exemptionCode: 'b(5)',
      rationale: 'Predecisional engineering opinion that forms part of the deliberative process.'
    }
  ]
});

/**
 * Three-message reply chain (dispatcher, fleet manager, risk office), newest first. The
 * fleet manager repeats the dispatcher's first paragraph, so one repeat is removed. It holds
 * one email address and one phone number for the PII Radar.
 */
export const DEMO_EMAIL_THREAD = [
  'Thanks, both. Risk will open a claim file for the trailer owner and keep the operator interview notes with it until the review is complete.',
  'Please send any further photographs to claims.desk@cityworks.example so they stay with the claim.',
  '-----Original Message-----',
  'From: Marcus Hale, Fleet Manager\nSent: Tuesday 9:15 AM\nTo: Dana Ortiz, Risk Management Office\nSubject: RE: Plow 14 trailer contact',
  'Dana, plow 14 is out of service until the mirror bracket is replaced. The operator had worked a double shift before the call.',
  'Dispatch confirmed the contact at 2:10 AM on the Route 9 run.',
  '-----Original Message-----',
  'From: Priya Nand, Dispatch\nSent: Tuesday 6:42 AM\nTo: Marcus Hale, Fleet Manager\nSubject: Plow 14 trailer contact',
  'Dispatch confirmed the contact at 2:10 AM on the Route 9 run.',
  'The operator called the dispatch desk at (555) 381-4410 right after the contact and stayed on scene until the trailer owner arrived.'
].join('\n\n');

const HOLD_SCENARIO = defineScenario({
  seedId: 'demo-incident-hold',
  requestTitle: 'Public Works Fleet Incident Memo & Dispatch Log',
  requesterLabel: 'Synthetic insurance adjuster',
  receivedOffsetDays: -30,
  recordTitle: 'Fleet incident memo and dispatch log',
  custodianLabel: 'Fleet Services',
  paragraphs: [
    'Fleet incident memo: a plow truck sideswiped a parked trailer during overnight snow operations.',
    'Dispatch log: the operator radioed the yard supervisor at (555) 381-2297 immediately after the incident.',
    "Supervisor's draft finding: operator fatigue likely contributed to the incident.",
    'Repair estimates and photographs are attached to the claim file.'
  ],
  upheld: [],
  pending: [
    {
      quote: "Supervisor's draft finding: operator fatigue likely contributed",
      exemptionCode: 'b(5)',
      rationale: 'Draft supervisory conclusion that remains predecisional and deliberative.'
    }
  ],
  emailRecord: {
    title: 'Email thread: Plow 14 trailer contact',
    rawText: DEMO_EMAIL_THREAD
  }
});

export const DEMO_HOLD_REASON = 'Awaiting requester clarification of date range';
export const DEMO_EXTENSION_BASIS = 'unusual circumstances';
export const DEMO_EXTENSION_DAYS = 10;
const DEMO_DISMISSAL_NOTE = 'Synthetic demo value reviewed and cleared for release.';

const SCENARIOS: Readonly<Record<DemoSeedId, DemoScenario>> = Object.freeze({
  'demo-prior-contract-precedent': PRECEDENT_SCENARIO,
  'demo-bridge-inspection': BRIDGE_SCENARIO,
  'demo-incident-hold': HOLD_SCENARIO
});

// ---------------------------------------------------------------------------
// Case construction
// ---------------------------------------------------------------------------

interface SeedRun {
  actor: ActorContext;
  projectKey: string;
  hashKey: string;
  timeZone: () => Promise<string>;
  issueTypeId: () => Promise<string>;
}

function demoRecord(issueKey: string, scenario: DemoScenario, actor: ActorContext): ResponsiveRecord {
  const sourceRef = 'demo:' + scenario.seedId;
  const recordId = deriveRecordId({ issueKey, sourceType: 'STRUCTURED_PASTE', sourceRef, importedAt: actor.nowIso });
  const res = normalizeRecord({
    recordId,
    issueKey,
    rawText: scenario.paragraphs.join('\n\n'),
    title: scenario.recordTitle,
    sourceType: 'STRUCTURED_PASTE',
    sourceRef,
    importedAt: actor.nowIso,
    importedBy: actor.accountId,
    custodianLabel: scenario.custodianLabel
  });
  if (!res.ok) throw new ServiceError('INVALID_PAYLOAD', 'Demo content could not be normalized.');
  return res.record;
}

function demoRedaction(
  record: ResponsiveRecord,
  spec: DemoRedactionSpec,
  decision: 'UPHELD' | 'PENDING',
  actor: ActorContext
): RedactionItem {
  const paragraph = record.paragraphs.find((p) => p.text.includes(spec.quote));
  if (paragraph === undefined) throw new ServiceError('PARAGRAPH_NOT_FOUND', 'Demo quote is missing from the demo record.');
  const verified = verifyVerbatimQuote(paragraph.text, spec.quote);
  if (!verified.ok) throw new ServiceError(verified.errorCode, 'Demo quote failed verbatim verification.');
  validateUpheldJustification(spec.exemptionCode, spec.rationale, verified.exactQuote);
  const source: RedactionItem['source'] = decision === 'UPHELD' ? 'OFFICER_MANUAL' : 'SAMPLE_PROPOSAL';
  const item: RedactionItem = {
    id: redactionId({
      issueKey: record.issueKey,
      recordId: record.recordId,
      paragraphId: paragraph.id,
      start: verified.startOffset,
      end: verified.endOffset,
      source,
      nowIso: actor.nowIso
    }),
    issueKey: record.issueKey,
    recordId: record.recordId,
    paragraphId: paragraph.id,
    exactQuote: verified.exactQuote,
    startOffset: verified.startOffset,
    endOffset: verified.endOffset,
    exemptionCode: spec.exemptionCode,
    rationale: spec.rationale,
    source,
    humanDecision: decision,
    proposedBy: decision === 'UPHELD' ? actor.accountId : DEMO_SAMPLE_PROPOSER,
    proposedAt: actor.nowIso
  };
  if (decision === 'UPHELD') {
    item.decidedBy = actor.accountId;
    item.decidedAt = actor.nowIso;
  }
  return item;
}

/** The scenario's sample email, prepared and normalized exactly like a pasted email. */
async function demoEmailRecord(issueKey: string, scenario: DemoScenario, actor: ActorContext): Promise<ResponsiveRecord | null> {
  if (scenario.emailRecord === undefined) return null;
  const prepared = await prepareSource({ type: 'EMAIL_PASTE', title: scenario.emailRecord.title, rawText: scenario.emailRecord.rawText, format: 'PASTE' });
  const recordId = deriveRecordId({ issueKey, sourceType: prepared.sourceType, sourceRef: prepared.sourceRef, importedAt: actor.nowIso });
  return normalizePrepared(prepared, { recordId, issueKey, actor });
}

function recordSummary(record: ResponsiveRecord): PrrCase['records'][number] {
  return {
    recordId: record.recordId,
    title: record.title,
    sourceType: record.sourceType,
    sourceHash: record.sourceHash,
    paragraphCount: record.paragraphs.length
  };
}

async function buildDemoCase(run: SeedRun, scenario: DemoScenario, issueKey: string): Promise<void> {
  const { actor, hashKey } = run;
  const timeZone = await run.timeZone();
  const today = todayFor({ timeZone }, actor.nowIso);
  const receivedOn = addDays(today, scenario.receivedOffsetDays);
  const record = demoRecord(issueKey, scenario, actor);
  const emailRecord = await demoEmailRecord(issueKey, scenario, actor);
  const records = emailRecord === null ? [record] : [record, emailRecord];

  const redactions = [
    ...scenario.upheld.map((s) => demoRedaction(record, s, 'UPHELD', actor)),
    ...scenario.pending.map((s) => demoRedaction(record, s, 'PENDING', actor))
  ];
  const quotes = redactions.map((r) => r.exactQuote);
  let findings: PiiFinding[] = scanRecord(record);
  const emailFindings: PiiFinding[] = emailRecord === null ? [] : scanRecord(emailRecord);
  for (const r of redactions) assertNoQuoteLeak(r.rationale, [...quotes, ...findings.map((f) => f.exactQuote), ...emailFindings.map((f) => f.exactQuote)]);

  let caseRecord: PrrCase = buildNewCase({
    issueKey,
    requestTitle: scenario.requestTitle,
    requesterLabel: scenario.requesterLabel,
    timeZone,
    receivedOn,
    baseBusinessDays: 20,
    useFederalHolidays: true,
    customHolidays: [],
    actor,
    isDemo: true,
    demoSeedId: scenario.seedId
  });
  caseRecord.records = records.map(recordSummary);

  const isPrecedent = scenario.seedId === 'demo-prior-contract-precedent';
  if (isPrecedent) {
    // A released precedent carries no open radar work.
    findings = findings.map((f) => ({ ...f, status: 'DISMISSED', resolvedBy: actor.accountId, resolvedAt: actor.nowIso, dismissalNote: DEMO_DISMISSAL_NOTE }));
    caseRecord = { ...caseRecord, status: 'READY_FOR_RELEASE' };
  } else if (scenario.seedId === 'demo-bridge-inspection') {
    caseRecord = { ...caseRecord, status: 'REVIEWING' };
  } else {
    const suffix = intervalSuffix(issueKey, actor.nowIso);
    caseRecord = {
      ...caseRecord,
      status: 'ON_HOLD',
      extensions: [
        {
          id: 'ext-' + suffix,
          addedBusinessDays: DEMO_EXTENSION_DAYS,
          statutoryBasis: DEMO_EXTENSION_BASIS,
          grantedOn: addDays(receivedOn, 8),
          actorAccountId: actor.accountId
        }
      ],
      holds: [{ id: 'hold-' + suffix, startedOn: addDays(receivedOn, 14), resumedOn: null, reason: DEMO_HOLD_REASON, actorAccountId: actor.accountId }]
    };
  }
  computeCaseClock(caseRecord, actor.nowIso);

  // Conflicts against the precedent memory (the precedent case itself is sealed with an empty ledger).
  const conflicts = isPrecedent
    ? []
    : mergeConflictLedger(
        [],
        detectConflicts({ caseKey: issueKey, records, redactions, precedents: await listAllPrecedents(), nowIso: actor.nowIso, hashKey }),
        actor.nowIso
      );

  await putRecordOnce(record);
  await putFindings(issueKey, record.recordId, findings, 0);
  if (emailRecord !== null) {
    await putRecordOnce(emailRecord);
    await putFindings(issueKey, emailRecord.recordId, emailFindings, 0);
  }
  if (redactions.length > 0) await putRedactions(issueKey, record.recordId, redactions, 0);
  if (conflicts.length > 0) await putConflicts(issueKey, conflicts, 0);
  const stored = await putCase(caseRecord, null);

  if (!isPrecedent) return;

  const loaded = await loadCaseBundle(issueKey);
  if (loaded === null) throw new ServiceError('CASE_NOT_FOUND', 'Demo precedent case vanished while sealing.');
  const sealedCase: PrrCase = {
    ...stored,
    status: 'RELEASED',
    finalizedAt: actor.nowIso,
    finalizedOn: today,
    officerAccountId: actor.accountId
  };
  const sealedBundle = { ...loaded.bundle, case: sealedCase };
  const receipt = sealReceipt(
    sealedBundle,
    { finalizedAt: actor.nowIso, officerAccountId: actor.accountId, statutoryClockSnapshot: computeCaseClock(sealedCase, actor.nowIso) },
    actor.nowIso,
    hashKey
  );
  await commitSeal({ caseRecord: sealedCase, expectedCaseRevision: stored.revision, receipt });
  const gates = evaluateClosureGates({ ...sealedBundle, receipt }, hashKey);
  if (!gates.passed) throw new ServiceError('GATES_NOT_SATISFIED', 'Demo precedent case failed its own closure gates.');
  await appendPrecedents(
    buildPrecedentEntries({ caseKey: issueKey, releasedAt: actor.nowIso, records: loaded.bundle.records, redactions: loaded.bundle.redactions, hashKey })
  );
}

/** FOREIGN: a case that is not this demo owns the issue key, so nothing is touched. */
async function purgeDemoCase(issueKey: string, seedId: string): Promise<'REMOVED' | 'ABSENT' | 'FOREIGN'> {
  const existing = await getCase(issueKey);
  if (existing !== null && (existing.isDemo !== true || existing.demoSeedId !== seedId)) return 'FOREIGN';
  await removePrecedentsForCase(issueKey);
  await deleteCaseCascade(issueKey);
  return existing === null ? 'ABSENT' : 'REMOVED';
}

function demoDenied(): ServiceError {
  return new ServiceError('INSUFFICIENT_PERMISSION', 'You need browse and edit permission on every demo issue and its project to change the demo.');
}

function projectKeyOf(issueKey: string): string {
  return issueKey.slice(0, issueKey.lastIndexOf('-'));
}

/**
 * Lets an unreadable demo issue count as deleted in Jira, or fails closed with
 * INSUFFICIENT_PERMISSION. Jira answers 404 both for a deleted issue and for an issue in a
 * project the caller cannot browse, so the caller must hold browse and edit on the issue's own
 * project, and the issue lookup must be a 404 (a 401 or 403 never counts as deleted).
 */
async function confirmIssueDeleted(issueKey: string, probe?: IssueProbe): Promise<void> {
  try {
    await authorizeProject(projectKeyOf(issueKey), [PERMISSION_BROWSE, PERMISSION_EDIT]);
  } catch (err) {
    if (err instanceof IntegrationError && err.code === 'ISSUE_NOT_ACCESSIBLE') throw demoDenied();
    throw err;
  }
  const seen = probe ?? (await probeIssue(issueKey));
  if (seen.kind !== 'NOT_FOUND') throw demoDenied();
}

function descriptionFor(scenario: DemoScenario): string {
  return [
    `Synthetic demonstration request: ${scenario.requestTitle}.`,
    `Requester: ${scenario.requesterLabel}.`,
    'All names, numbers and addresses in this demo are fictional.'
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// Seed & reset
// ---------------------------------------------------------------------------

export interface SeedResult {
  entries: DemoIndex['entries'];
  created: number;
  reused: number;
  rebuilt: number;
}

type SeedStep = { action: 'REUSE' } | { action: 'REBUILD'; issueKey: string } | { action: 'CREATE'; purgeIssueKey: string | null };

/** Reads only; throws INSUFFICIENT_PERMISSION for any step the caller may not take. */
async function planSeedStep(entry: DemoIndex['entries'][number] | undefined, seedId: DemoSeedId): Promise<SeedStep> {
  if (entry === undefined) return { action: 'CREATE', purgeIssueKey: null };
  const probe = await probeIssue(entry.issueKey);
  if (probe.kind !== 'FOUND') {
    // The tracked issue is gone: its stale demo keys are purged only after proof of project access.
    await confirmIssueDeleted(entry.issueKey, probe);
    return { action: 'CREATE', purgeIssueKey: entry.issueKey };
  }
  const existing = await getCase(entry.issueKey);
  if (existing === null) {
    // Rebuilding writes a full case (with record text) onto that issue.
    await authorizeIssue(entry.issueKey, 'SENSITIVE');
    return { action: 'REBUILD', issueKey: entry.issueKey };
  }
  if (existing.isDemo === true && existing.demoSeedId === seedId) return { action: 'REUSE' };
  // A non-demo case now owns that issue: leave it alone and seed a fresh issue instead.
  return { action: 'CREATE', purgeIssueKey: null };
}

export async function seedRealisticDemo(actor: ActorContext, raw: unknown): Promise<SeedResult> {
  payloadObject(raw ?? {});
  const projectKey = requireProjectKey(actor);
  await authorizeProject(projectKey, [PERMISSION_BROWSE, PERMISSION_CREATE]);

  const hashKey = await getOrCreateHashKey();
  const stored = await getDemoIndex();
  const index: DemoIndex = stored ?? { seededAt: actor.nowIso, entries: [] };
  let timeZone: string | null = null;
  let issueTypeId: string | null = null;
  const run: SeedRun = {
    actor,
    projectKey,
    hashKey,
    timeZone: async () => (timeZone ??= await resolveCaseTimeZone(undefined)),
    issueTypeId: async () => (issueTypeId ??= (await resolveIssueTypeId(projectKey)).id)
  };

  // Plan and authorize every scenario concurrently before the first write, so a refusal changes nothing.
  const steps = await Promise.all(
    DEMO_SEED_IDS.map(async (seedId) => ({
      seedId,
      step: await planSeedStep(index.entries.find((e) => e.demoSeedId === seedId), seedId)
    }))
  );

  let created = 0;
  let reused = 0;
  let rebuilt = 0;
  for (const { seedId, step } of steps) {
    const scenario = SCENARIOS[seedId];
    if (step.action === 'REUSE') {
      reused += 1;
      continue;
    }
    if (step.action === 'REBUILD') {
      // The issue survived but its case did not: clear any partial keys, then rebuild on the same issue.
      await removePrecedentsForCase(step.issueKey);
      await deleteCaseCascade(step.issueKey);
      await buildDemoCase(run, scenario, step.issueKey);
      rebuilt += 1;
      continue;
    }
    if (step.purgeIssueKey !== null) await purgeDemoCase(step.purgeIssueKey, seedId);

    const issue = await createIssue({
      projectKey,
      summary: `[Demo] ${scenario.requestTitle}`,
      descriptionText: descriptionFor(scenario),
      issueTypeId: await run.issueTypeId()
    });
    index.entries = [...index.entries.filter((e) => e.demoSeedId !== seedId), { demoSeedId: seedId, issueKey: issue.key }];
    await putDemoIndex(index);
    await buildDemoCase(run, scenario, issue.key);
    created += 1;
  }

  return { entries: index.entries, created, reused, rebuilt };
}

export interface ResetResult {
  removedCases: number;
  deletedIssues: number;
  archivedIssues: number;
}

export async function resetDemo(actor: ActorContext, raw: unknown): Promise<ResetResult> {
  payloadObject(raw ?? {});
  await authorizeProject(requireProjectKey(actor), [PERMISSION_BROWSE, PERMISSION_EDIT]);
  const index = await getDemoIndex();
  const result: ResetResult = { removedCases: 0, deletedIssues: 0, archivedIssues: 0 };
  if (index === null) return result;

  // Authorize every entry concurrently before changing anything. An unreadable issue is skipped only once
  // confirmIssueDeleted proves it is really gone; otherwise the whole reset is refused.
  const checkedKeys = await Promise.all(
    index.entries.map(async (entry) => {
      let perms: Record<string, boolean>;
      try {
        perms = await getMyPermissions({ issueKey: entry.issueKey }, [PERMISSION_BROWSE, PERMISSION_EDIT]);
      } catch (err) {
        if (!(err instanceof IntegrationError && err.code === 'ISSUE_NOT_ACCESSIBLE')) throw err;
        await confirmIssueDeleted(entry.issueKey);
        return null;
      }
      if (perms[PERMISSION_BROWSE] !== true || perms[PERMISSION_EDIT] !== true) {
        throw demoDenied();
      }
      return entry.issueKey;
    })
  );
  const reachable = new Set(checkedKeys.filter((key): key is string => key !== null));

  for (const entry of index.entries) {
    const purged = await purgeDemoCase(entry.issueKey, entry.demoSeedId);
    if (purged === 'REMOVED') result.removedCases += 1;
    // Never delete or annotate an issue that a real case now tracks.
    if (purged === 'FOREIGN' || !reachable.has(entry.issueKey)) continue;
    const outcome = await deleteIssue(entry.issueKey);
    if (outcome === 'DELETED') result.deletedIssues += 1;
    else if (outcome === 'FORBIDDEN') {
      await addPlainComment(entry.issueKey, DEMO_ARCHIVED_COMMENT);
      result.archivedIssues += 1;
    }
  }
  await deleteDemoIndex();
  return result;
}

/** Exposed for tests: the fixed synthetic content per scenario. */
export function demoScenarioText(seedId: DemoSeedId): { paragraphs: readonly string[]; pendingQuotes: string[]; upheldQuotes: string[] } {
  const s = SCENARIOS[seedId];
  return { paragraphs: s.paragraphs, pendingQuotes: s.pending.map((p) => p.quote), upheldQuotes: s.upheld.map((p) => p.quote) };
}

