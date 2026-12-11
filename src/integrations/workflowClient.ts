/**
 * Jira workflow configuration client, used only by the attach and remove
 * Closure Gate actions. Every call runs as the signed-in user, so Jira's own
 * administrator checks apply on top of the app's. Workflow objects are passed
 * through as Jira returned them; callers change only the closure gate rule.
 */
import api, { getAppContext, route } from '@forge/api';
import { IntegrationError, asArray, asRecord, asString, readJson } from './jiraClient';

const JSON_HEADERS = Object.freeze({ Accept: 'application/json', 'Content-Type': 'application/json' });
const ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });

export const CLOSURE_GATE_MODULE_KEY = 'prr-closure-gate-validator';
export const FORGE_VALIDATOR_RULE_KEY = 'forge:expression-validator';

/** Extension key Jira stores on a Forge validator rule: app id, environment id, module key. */
export function closureGateExtensionKey(appId: string, environmentId: string): string {
  return `ari:cloud:ecosystem::extension/${appId}/${environmentId}/static/${CLOSURE_GATE_MODULE_KEY}`;
}

/** The extension key of this app's closure gate in the running environment. */
export function currentClosureGateExtensionKey(): string {
  const ctx = getAppContext();
  return closureGateExtensionKey(ctx.appAri.appId, ctx.environmentAri.environmentId);
}

export interface WorkflowStatusDefinition {
  id?: string;
  name: string;
  statusCategory: 'TODO' | 'IN_PROGRESS' | 'DONE';
  statusReference: string;
  description?: string;
}

export interface WorkflowRule {
  id?: string;
  ruleKey: string;
  parameters?: Record<string, unknown>;
}

export interface WorkflowTransition extends Record<string, unknown> {
  id: string;
  name: string;
  toStatusReference: string;
  type: string;
  validators?: WorkflowRule[];
}

export interface WorkflowDetails extends Record<string, unknown> {
  id: string;
  name: string;
  isEditable?: boolean;
  scope?: { type?: string };
  statuses: Array<Record<string, unknown>>;
  transitions: WorkflowTransition[];
  version: { id: string; versionNumber: number };
}

export interface WorkflowRead {
  workflow: WorkflowDetails;
  statuses: WorkflowStatusDefinition[];
}

function errorStrings(body: Record<string, unknown> | null): string[] {
  const out: string[] = [];
  for (const m of asArray(body?.errorMessages) ?? []) if (typeof m === 'string') out.push(m);
  const errors = asRecord(body?.errors);
  if (errors !== null) for (const v of Object.values(errors)) if (typeof v === 'string') out.push(v);
  return out.slice(0, 10).map((m) => m.slice(0, 500));
}

function refused(status: number, what: string, reasons: string[]): IntegrationError {
  return new IntegrationError('JIRA_REQUEST_FAILED', `Jira did not let the app ${what} (HTTP ${status}).`, status, { reasons });
}

export interface IssueWorkflowContext {
  projectId: string;
  projectKey: string;
  projectName: string;
  issueTypeId: string;
}

export async function getIssueWorkflowContext(issueKey: string): Promise<IssueWorkflowContext> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=project,issuetype`, { headers: ACCEPT_HEADERS });
  if (!res.ok) throw new IntegrationError('ISSUE_NOT_ACCESSIBLE', 'The Jira issue does not exist or you do not have access to it.', res.status);
  const fields = asRecord(asRecord(await readJson(res))?.fields);
  const project = asRecord(fields?.project);
  const projectId = asString(project?.id);
  const projectKey = asString(project?.key);
  const issueTypeId = asString(asRecord(fields?.issuetype)?.id);
  if (projectId === null || projectKey === null || issueTypeId === null) {
    throw new IntegrationError('JIRA_REQUEST_FAILED', 'Jira did not return the project and work type of this issue.', res.status);
  }
  return { projectId, projectKey, projectName: asString(project?.name) ?? projectKey, issueTypeId };
}

function parseWorkflow(raw: unknown): WorkflowDetails | null {
  const w = asRecord(raw);
  const id = asString(w?.id);
  const version = asRecord(w?.version);
  const versionId = asString(version?.id);
  const versionNumber = version?.versionNumber;
  if (w === null || id === null || versionId === null || typeof versionNumber !== 'number') return null;
  const transitions: WorkflowTransition[] = [];
  for (const t of asArray(w.transitions) ?? []) {
    const tr = asRecord(t);
    const tid = asString(tr?.id);
    if (tr === null || tid === null) continue;
    transitions.push({
      ...tr,
      id: tid,
      name: asString(tr.name) ?? '',
      toStatusReference: asString(tr.toStatusReference) ?? '',
      type: asString(tr.type) ?? '',
      validators: (asArray(tr.validators) ?? []).map((v) => asRecord(v)).filter((v): v is WorkflowRule & Record<string, unknown> => v !== null && typeof v.ruleKey === 'string')
    });
  }
  const statuses = (asArray(w.statuses) ?? []).map((st) => asRecord(st)).filter((st): st is Record<string, unknown> => st !== null);
  return { ...w, id, name: asString(w.name) ?? id, statuses, transitions, version: { id: versionId, versionNumber } };
}

/** The workflow used by one project and work type, with the status definitions it references. */
export async function readWorkflowFor(projectId: string, issueTypeId: string): Promise<WorkflowRead> {
  const res = await api.asUser().requestJira(route`/rest/api/3/workflows`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ projectAndIssueTypes: [{ projectId, issueTypeId }] })
  });
  const body = asRecord(await readJson(res));
  if (!res.ok) throw refused(res.status, 'read this workflow', errorStrings(body));
  const workflow = parseWorkflow((asArray(body?.workflows) ?? [])[0]);
  if (workflow === null) throw new IntegrationError('JIRA_REQUEST_FAILED', 'Jira returned no workflow for this project and work type.', res.status);
  const statuses: WorkflowStatusDefinition[] = [];
  for (const raw of asArray(body?.statuses) ?? []) {
    const st = asRecord(raw);
    const name = asString(st?.name);
    const category = asString(st?.statusCategory);
    const ref = asString(st?.statusReference);
    if (name === null || ref === null || (category !== 'TODO' && category !== 'IN_PROGRESS' && category !== 'DONE')) continue;
    const def: WorkflowStatusDefinition = { name, statusCategory: category, statusReference: ref };
    const id = asString(st?.id);
    if (id !== null) def.id = id;
    const description = asString(st?.description);
    if (description !== null) def.description = description;
    statuses.push(def);
  }
  return { workflow, statuses };
}

export type WorkflowUpdateOutcome =
  | { ok: true }
  | { ok: false; kind: 'CONFLICT' | 'BUSY' | 'REFUSED'; status: number; reasons: string[] };

export async function updateWorkflows(payload: unknown): Promise<WorkflowUpdateOutcome> {
  const res = await api.asUser().requestJira(route`/rest/api/3/workflows/update`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });
  if (res.ok) return { ok: true };
  const reasons = errorStrings(asRecord(await readJson(res)));
  if (res.status === 409) return { ok: false, kind: 'BUSY', status: res.status, reasons };
  if (res.status === 400 && reasons.some((r) => /version/i.test(r))) return { ok: false, kind: 'CONFLICT', status: res.status, reasons };
  return { ok: false, kind: 'REFUSED', status: res.status, reasons };
}

export const MAX_PROJECT_USAGES = 200;

/** Ids of the projects using a workflow (first page, at most 200), and whether more exist. */
export async function listWorkflowProjectIds(workflowId: string): Promise<{ ids: string[]; more: boolean }> {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/workflow/${workflowId}/projectUsages?maxResults=${MAX_PROJECT_USAGES}`, { headers: ACCEPT_HEADERS });
  if (!res.ok) throw refused(res.status, 'list the projects using this workflow', errorStrings(asRecord(await readJson(res))));
  const projects = asRecord(asRecord(await readJson(res))?.projects);
  const ids: string[] = [];
  for (const raw of asArray(projects?.values) ?? []) {
    const id = asString(asRecord(raw)?.id);
    if (id !== null) ids.push(id);
  }
  return { ids, more: typeof projects?.nextPageToken === 'string' && projects.nextPageToken.length > 0 };
}

export async function getProjectLabel(projectId: string): Promise<{ key: string; name: string } | null> {
  const res = await api.asUser().requestJira(route`/rest/api/3/project/${projectId}`, { headers: ACCEPT_HEADERS });
  if (!res.ok) return null;
  const body = asRecord(await readJson(res));
  const key = asString(body?.key);
  if (key === null) return null;
  return { key, name: asString(body?.name) ?? key };
}
