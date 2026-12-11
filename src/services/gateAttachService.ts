/**
 * Attach and remove the Closure Gate validator on the workflow a case's issue
 * uses. Jira administrators only (checked here and again by Jira, because every
 * workflow call runs as the user). Only this app's validator rule is ever added
 * or removed; every other rule, status and transition is sent back unchanged,
 * and the workflow version guards against overwriting a concurrent edit.
 */
import { randomUUID } from 'node:crypto';
import type { GateAttachment } from '../domain/types';
import { clearGateSeen, getCase, getGateAttachment, recordGateSeen } from '../storage/kvsRepository';
import { getMyPermissions } from '../integrations/jiraClient';
import {
  FORGE_VALIDATOR_RULE_KEY,
  type WorkflowDetails,
  type WorkflowRead,
  type WorkflowRule,
  type WorkflowTransition,
  currentClosureGateExtensionKey,
  getIssueWorkflowContext,
  getProjectLabel,
  listWorkflowProjectIds,
  readWorkflowFor,
  updateWorkflows
} from '../integrations/workflowClient';
import {
  type ActorContext,
  PERMISSION_ADMINISTER,
  PERMISSION_BROWSE,
  ServiceError,
  caseNotFound,
  invalidPayload,
  issueKeyField,
  payloadObject,
  stringField
} from './caseService';

// ---------------------------------------------------------------------------
// Pure workflow helpers
// ---------------------------------------------------------------------------

export function isClosureGateRule(rule: WorkflowRule, extensionKey: string): boolean {
  return rule.ruleKey === FORGE_VALIDATOR_RULE_KEY && rule.parameters?.key === extensionKey;
}

/** Same shape Jira stores when an admin adds the validator in the workflow editor. */
export function newClosureGateRule(extensionKey: string, ruleId: string): WorkflowRule {
  return {
    ruleKey: FORGE_VALIDATOR_RULE_KEY,
    parameters: { key: extensionKey, config: '', id: ruleId }
  };
}

/** Transitions into a status of the Done category (the initial create transition never counts). */
export function doneTransitions(read: WorkflowRead): WorkflowTransition[] {
  const done = new Set(read.statuses.filter((s) => s.statusCategory === 'DONE').map((s) => s.statusReference));
  return read.workflow.transitions.filter((t) => t.type !== 'INITIAL' && done.has(t.toStatusReference));
}

function statusName(read: WorkflowRead, ref: string): string {
  return read.statuses.find((s) => s.statusReference === ref)?.name ?? '';
}

/** The workflow as the update API takes it: Jira's own objects, minus read-only fields. */
function updatableWorkflow(workflow: WorkflowDetails, transitions: WorkflowTransition[]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: workflow.id,
    statuses: workflow.statuses,
    transitions,
    version: workflow.version
  };
  for (const field of ['description', 'startPointLayout', 'loopedTransitionContainerLayout'] as const) {
    if (workflow[field] !== undefined) out[field] = workflow[field];
  }
  return out;
}

function updatePayload(read: WorkflowRead, transitions: WorkflowTransition[], changeSummary: string): Record<string, unknown> {
  return {
    statuses: read.statuses,
    workflows: [{ ...updatableWorkflow(read.workflow, transitions), changeSummary }]
  };
}

export const ATTACH_CHANGE_SUMMARY = 'Added the Public Records Closure Gate validator to transitions into Done.';
export const REMOVE_CHANGE_SUMMARY = 'Removed the Public Records Closure Gate validator.';

/** Adds exactly one closure gate rule to each Done transition that lacks it; everything else is kept. */
export function buildAttachPayload(
  read: WorkflowRead,
  extensionKey: string,
  newRuleId: () => string
): { payload: Record<string, unknown>; changedTransitionIds: string[] } {
  const targets = new Set(doneTransitions(read).map((t) => t.id));
  const changed: string[] = [];
  const transitions = read.workflow.transitions.map((t) => {
    const validators = t.validators ?? [];
    if (!targets.has(t.id) || validators.some((v) => isClosureGateRule(v, extensionKey))) return t;
    changed.push(t.id);
    return { ...t, validators: [...validators, newClosureGateRule(extensionKey, newRuleId())] };
  });
  return { payload: updatePayload(read, transitions, ATTACH_CHANGE_SUMMARY), changedTransitionIds: changed };
}

/** Removes only this app's closure gate rules, from any transition; everything else is kept. */
export function buildRemovePayload(read: WorkflowRead, extensionKey: string): { payload: Record<string, unknown>; changedTransitionIds: string[] } {
  const changed: string[] = [];
  const transitions = read.workflow.transitions.map((t) => {
    const validators = t.validators ?? [];
    const kept = validators.filter((v) => !isClosureGateRule(v, extensionKey));
    if (kept.length === validators.length) return t;
    changed.push(t.id);
    return { ...t, validators: kept };
  });
  return { payload: updatePayload(read, transitions, REMOVE_CHANGE_SUMMARY), changedTransitionIds: changed };
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export interface GateAttachPlan {
  issueKey: string;
  projectKey: string;
  projectName: string;
  workflow: { id: string; name: string; versionId: string; versionNumber: number; teamManaged: boolean };
  /** Transitions into Done-category statuses, and whether each already carries the gate. */
  transitions: Array<{ id: string; name: string; toStatusName: string; hasGate: boolean }>;
  /** Every other transition that carries the gate (removed together with the Done ones). */
  otherGatedTransitions: Array<{ id: string; name: string }>;
  /** Other projects that use the same workflow and would change too. */
  otherProjects: Array<{ key: string; name: string }>;
  /** Projects sharing the workflow whose names were not looked up. */
  otherProjectsMore: number;
  attachable: boolean;
  removable: boolean;
  /** Plain reason when nothing can be attached. */
  blockedReason: string | null;
}

export const MAX_PROJECT_LABELS = 10;

async function requireJiraAdmin(issueKey: string): Promise<void> {
  const perms = await getMyPermissions({ issueKey }, [PERMISSION_BROWSE, PERMISSION_ADMINISTER]);
  if (perms[PERMISSION_BROWSE] !== true || perms[PERMISSION_ADMINISTER] !== true) {
    throw new ServiceError('INSUFFICIENT_PERMISSION', 'Only Jira administrators can attach or remove the Closure Gate.');
  }
}

interface Loaded {
  context: Awaited<ReturnType<typeof getIssueWorkflowContext>>;
  read: WorkflowRead;
  extensionKey: string;
}

async function loadWorkflow(issueKey: string): Promise<Loaded> {
  await requireJiraAdmin(issueKey);
  if ((await getCase(issueKey)) === null) throw caseNotFound();
  const context = await getIssueWorkflowContext(issueKey);
  const read = await readWorkflowFor(context.projectId, context.issueTypeId);
  return { context, read, extensionKey: currentClosureGateExtensionKey() };
}

async function buildPlan(issueKey: string, loaded: Loaded): Promise<GateAttachPlan> {
  const { context, read, extensionKey } = loaded;
  const targets = doneTransitions(read);
  const targetIds = new Set(targets.map((t) => t.id));
  const hasGate = (t: WorkflowTransition): boolean => (t.validators ?? []).some((v) => isClosureGateRule(v, extensionKey));

  const usage = await listWorkflowProjectIds(read.workflow.id).catch(() => ({ ids: [] as string[], more: false }));
  const otherIds = usage.ids.filter((id) => id !== context.projectId);
  const labels = await Promise.all(otherIds.slice(0, MAX_PROJECT_LABELS).map((id) => getProjectLabel(id).catch(() => null)));
  const otherProjects = labels.filter((l): l is { key: string; name: string } => l !== null);

  const transitions = targets.map((t) => ({ id: t.id, name: t.name, toStatusName: statusName(read, t.toStatusReference), hasGate: hasGate(t) }));
  const otherGated = read.workflow.transitions.filter((t) => !targetIds.has(t.id) && hasGate(t)).map((t) => ({ id: t.id, name: t.name }));
  const editable = read.workflow.isEditable !== false;
  let blockedReason: string | null = null;
  if (!editable) blockedReason = 'Jira marks this workflow as not editable, so the app cannot change it.';
  else if (targets.length === 0) blockedReason = 'This workflow has no transition into a Done status.';

  return {
    issueKey,
    projectKey: context.projectKey,
    projectName: context.projectName,
    workflow: {
      id: read.workflow.id,
      name: read.workflow.name,
      versionId: read.workflow.version.id,
      versionNumber: read.workflow.version.versionNumber,
      teamManaged: read.workflow.scope?.type === 'PROJECT'
    },
    transitions,
    otherGatedTransitions: otherGated,
    otherProjects,
    otherProjectsMore: otherIds.length - otherProjects.length + (usage.more ? 1 : 0),
    attachable: blockedReason === null && transitions.some((t) => !t.hasGate),
    removable: editable && (transitions.some((t) => t.hasGate) || otherGated.length > 0),
    blockedReason
  };
}

export async function getGateAttachPlan(_actor: ActorContext, raw: unknown): Promise<GateAttachPlan> {
  const issueKey = issueKeyField(payloadObject(raw));
  return buildPlan(issueKey, await loadWorkflow(issueKey));
}

// ---------------------------------------------------------------------------
// Attach & remove
// ---------------------------------------------------------------------------

export const WORKFLOW_CHANGED_MESSAGE = 'The workflow changed since you reviewed it. Review the changes again and confirm.';
export const WORKFLOW_BUSY_MESSAGE = 'Jira is still applying another workflow change. Wait a minute and try again.';

export interface GateChangeResult {
  changedTransitions: number;
  gateAttachment: GateAttachment;
  /** The workflow as Jira reports it after the change; null if it could not be read back. */
  plan: GateAttachPlan | null;
}

async function planAfterChange(issueKey: string): Promise<GateAttachPlan | null> {
  try {
    return await buildPlan(issueKey, await loadWorkflow(issueKey));
  } catch (err) {
    console.error('PRR gate plan reread failed', err instanceof Error ? err.name : typeof err);
    return null;
  }
}

const VERSION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

function expectedVersion(raw: unknown): { issueKey: string; workflowId: string; versionId: string; versionNumber: number } {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const workflowId = stringField(p, 'workflowId', { max: 128, min: 1 });
  const versionId = stringField(p, 'versionId', { max: 64, min: 1 });
  if (!VERSION_ID_PATTERN.test(versionId)) throw invalidPayload('versionId', 'malformed workflow version');
  const versionNumber = p.versionNumber;
  if (typeof versionNumber !== 'number' || !Number.isInteger(versionNumber) || versionNumber < 0) {
    throw invalidPayload('versionNumber', 'expected a non-negative integer');
  }
  return { issueKey, workflowId, versionId, versionNumber };
}

function assertSameVersion(loaded: Loaded, expected: ReturnType<typeof expectedVersion>): void {
  const v = loaded.read.workflow.version;
  if (loaded.read.workflow.id !== expected.workflowId || v.id !== expected.versionId || v.versionNumber !== expected.versionNumber) {
    throw new ServiceError('WORKFLOW_CHANGED', WORKFLOW_CHANGED_MESSAGE);
  }
}

async function applyUpdate(payload: Record<string, unknown>): Promise<void> {
  const outcome = await updateWorkflows(payload);
  if (outcome.ok) return;
  if (outcome.kind === 'CONFLICT') throw new ServiceError('WORKFLOW_CHANGED', WORKFLOW_CHANGED_MESSAGE);
  if (outcome.kind === 'BUSY') throw new ServiceError('WORKFLOW_CHANGED', WORKFLOW_BUSY_MESSAGE);
  throw new ServiceError('GATE_ATTACH_REFUSED', 'Jira refused to change this workflow. Attach the Closure Gate by hand with the steps below.', {
    reasons: outcome.reasons,
    httpStatus: outcome.status
  });
}

export async function attachClosureGate(actor: ActorContext, raw: unknown): Promise<GateChangeResult> {
  const expected = expectedVersion(raw);
  const loaded = await loadWorkflow(expected.issueKey);
  assertSameVersion(loaded, expected);
  if (loaded.read.workflow.isEditable === false) {
    throw new ServiceError('GATE_ATTACH_REFUSED', 'Jira marks this workflow as not editable. Attach the Closure Gate by hand with the steps below.', { reasons: [] });
  }
  const { payload, changedTransitionIds } = buildAttachPayload(loaded.read, loaded.extensionKey, randomUUID);
  if (changedTransitionIds.length > 0) await applyUpdate(payload);
  await recordGateSeen(loaded.context.projectKey, actor.nowIso, { attachedByApp: true, force: true });
  return { changedTransitions: changedTransitionIds.length, gateAttachment: 'SEEN', plan: await planAfterChange(expected.issueKey) };
}

export async function removeClosureGate(_actor: ActorContext, raw: unknown): Promise<GateChangeResult> {
  const expected = expectedVersion(raw);
  const loaded = await loadWorkflow(expected.issueKey);
  assertSameVersion(loaded, expected);
  const { payload, changedTransitionIds } = buildRemovePayload(loaded.read, loaded.extensionKey);
  if (changedTransitionIds.length > 0) await applyUpdate(payload);
  await clearGateSeen(loaded.context.projectKey);
  return {
    changedTransitions: changedTransitionIds.length,
    gateAttachment: await getGateAttachment(loaded.context.projectKey),
    plan: await planAfterChange(expected.issueKey)
  };
}
