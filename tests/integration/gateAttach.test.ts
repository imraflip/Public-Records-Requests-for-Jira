import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { FAKE_APP_ID, FAKE_ENVIRONMENT_ID, actor, forge, on } from './support/fakeForge';
import {
  type ActorContext,
  createCase,
  executeIssueTransition,
  getCaseBundle,
  getCaseSummary,
  getWorkspaceBootstrap,
  toFailure
} from '../../src/services/caseService';
import {
  WORKFLOW_BUSY_MESSAGE,
  WORKFLOW_CHANGED_MESSAGE,
  attachClosureGate,
  buildAttachPayload,
  buildRemovePayload,
  getGateAttachPlan,
  removeClosureGate
} from '../../src/services/gateAttachService';
import { closureGateExtensionKey } from '../../src/integrations/workflowClient';
import { GATE_SEEN_THROTTLE_MS, getGateMarkers, recordGateSeen } from '../../src/storage/kvsRepository';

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
const OUR_KEY = closureGateExtensionKey(FAKE_APP_ID, FAKE_ENVIRONMENT_ID);
const OTHER_APP_RULE = { ruleKey: 'forge:expression-validator', parameters: { key: 'ari:cloud:ecosystem::extension/other-app/env/static/other', config: '{}', id: 'keep-1' } };
const SYSTEM_RULE = { ruleKey: 'system:check-field-value', parameters: { fieldId: 'summary' } };

function workflowFixture() {
  return {
    statuses: [
      { id: '1', name: 'To Do', statusCategory: 'TODO', statusReference: '1', scope: { type: 'GLOBAL' }, description: '' },
      { id: '3', name: 'In Progress', statusCategory: 'IN_PROGRESS', statusReference: '3', scope: { type: 'GLOBAL' }, description: '' },
      { id: '10001', name: 'Done', statusCategory: 'DONE', statusReference: '10001', scope: { type: 'GLOBAL' }, description: '' },
      { id: '10002', name: 'Withdrawn', statusCategory: 'DONE', statusReference: '10002', scope: { type: 'GLOBAL' }, description: '' }
    ],
    workflows: [
      {
        id: 'wf-1',
        name: 'Records workflow',
        description: 'Shared',
        isEditable: true,
        scope: { type: 'GLOBAL' },
        startPointLayout: { x: 1, y: 2 },
        statuses: [
          { statusReference: '1', layout: { x: 0, y: 0 }, properties: {}, deprecated: false },
          { statusReference: '3', layout: { x: 1, y: 0 }, properties: {}, deprecated: false },
          { statusReference: '10001', layout: { x: 2, y: 0 }, properties: {}, deprecated: false },
          { statusReference: '10002', layout: { x: 3, y: 0 }, properties: {}, deprecated: false }
        ],
        transitions: [
          { id: '1', name: 'Create', type: 'INITIAL', toStatusReference: '1', links: [], actions: [], validators: [], triggers: [], properties: {} },
          { id: '21', name: 'Start', type: 'DIRECTED', toStatusReference: '3', links: [{ fromStatusReference: '1', fromPort: 0, toPort: 1 }], actions: [], validators: [SYSTEM_RULE], triggers: [], properties: {} },
          { id: '31', name: 'Done', type: 'GLOBAL', toStatusReference: '10001', links: [], actions: [{ ruleKey: 'system:update-field' }], validators: [OTHER_APP_RULE], triggers: [], properties: { a: 'b' } },
          { id: '41', name: 'Withdraw', type: 'DIRECTED', toStatusReference: '10002', links: [{ fromStatusReference: '3', fromPort: 0, toPort: 1 }], actions: [], validators: [], triggers: [], properties: {} }
        ],
        version: { id: 'ver-1', versionNumber: 4 }
      }
    ]
  };
}

let wf: ReturnType<typeof workflowFixture>;
let updates: any[];
let updateReply: { status: number; body?: unknown };

function installWorkflowSite(): void {
  forge.site.permissions = { ...forge.site.permissions, ADMINISTER: true };
  wf = workflowFixture();
  updates = [];
  updateReply = { status: 200, body: { workflows: [] } };
  forge.addIssue(KEY, 'Request');
  forge.addIssue('PRR-2', 'Untracked');
  on('jira', 'GET', /^\/rest\/api\/3\/issue\/(PRR-\d+)$/, (req, m) =>
    req.query.get('fields') === 'project,issuetype'
      ? { status: 200, body: { key: m[1], fields: { project: { id: '10000', key: 'PRR', name: 'Records' }, issuetype: { id: '10002' } } } }
      : {
          status: 200,
          body: {
            key: m[1],
            fields: {
              summary: forge.site.issues.get(m[1]!)?.summary ?? '',
              project: { key: 'PRR' },
              status: { statusCategory: { key: forge.site.issues.get(m[1]!)?.statusCategory ?? 'new' } }
            }
          }
        }
  );
  on('jira', 'POST', /^\/rest\/api\/3\/workflows$/, () => ({ status: 200, body: JSON.parse(JSON.stringify(wf)) }));
  on('jira', 'POST', /^\/rest\/api\/3\/workflows\/update$/, (req) => {
    updates.push(req.body);
    if (updateReply.status !== 200) return updateReply;
    const sent = (req.body as any).workflows[0];
    wf.workflows[0] = { ...wf.workflows[0]!, transitions: sent.transitions, version: { id: 'ver-2', versionNumber: sent.version.versionNumber + 1 } };
    return updateReply;
  });
  on('jira', 'GET', /^\/rest\/api\/3\/workflow\/([^/]+)\/projectUsages$/, () => ({
    status: 200,
    body: { workflowId: 'wf-1', projects: { values: [{ id: '10000' }, { id: '10077' }] } }
  }));
  on('jira', 'GET', /^\/rest\/api\/3\/project\/(\d+)$/, (_req, m) => ({ status: 200, body: { id: m[1], key: 'OPS', name: 'Operations' } }));
}

async function trackCase(): Promise<void> {
  data(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: KEY, requestTitle: 'Bridge records', requesterLabel: 'Pat' }));
}

const version = { issueKey: KEY, workflowId: 'wf-1', versionId: 'ver-1', versionNumber: 4 };

beforeEach(async () => {
  forge.reset();
  installWorkflowSite();
  await trackCase();
});

describe('gate attachment markers', () => {
  it('reports NOT_SEEN, then MISSING when Jira closes a blocked case, then SEEN once the gate runs', async () => {
    expect(data(await run(getCaseBundle as Fn, { issueKey: KEY })).gateAttachment).toBe('NOT_SEEN');
    forge.site.transitions = [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }];
    expect(data(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '31' })).gateAttachment).toBe('MISSING');
    expect(data(await run(getCaseSummary as Fn, { issueKey: KEY })).gateAttachment).toBe('MISSING');
    const boot = data(await run(getWorkspaceBootstrap as Fn, {}));
    expect(boot.cases[0].gateAttachment).toBe('MISSING');

    expect(await recordGateSeen('PRR', actor().nowIso, { transitionId: '31' })).toBe(true);
    expect(await getGateMarkers('PRR')).toEqual({ seen: { lastSeenAt: actor().nowIso, transitionId: '31' }, missing: null });
    expect(data(await run(getCaseBundle as Fn, { issueKey: KEY })).gateAttachment).toBe('SEEN');
  });

  it('throttles the seen marker to one write a day unless a missing marker needs clearing', async () => {
    const t0 = actor().nowIso;
    expect(await recordGateSeen('PRR', t0)).toBe(true);
    const later = new Date(Date.parse(t0) + GATE_SEEN_THROTTLE_MS - 1000).toISOString();
    expect(await recordGateSeen('PRR', later)).toBe(false);
    expect(await recordGateSeen('PRR', new Date(Date.parse(t0) + GATE_SEEN_THROTTLE_MS + 1000).toISOString())).toBe(true);
  });

  it('writes no marker for a transition that does not reach done or an untracked issue', async () => {
    data(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '21' }));
    forge.site.transitions = [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }];
    data(await run(executeIssueTransition as Fn, { issueKey: 'PRR-2', transitionId: '31' }));
    expect(Object.keys(forge.snapshot()).filter((k) => k.startsWith('prr:gate-'))).toEqual([]);
  });

  it('exposes the admin flag only to Jira administrators', async () => {
    expect(data(await run(getCaseSummary as Fn, { issueKey: KEY })).canManageGate).toBe(true);
    expect(data(await run(getWorkspaceBootstrap as Fn, {})).permissions.canManageGate).toBe(true);
    forge.site.permissions = { ...forge.site.permissions, ADMINISTER: false };
    expect(data(await run(getCaseSummary as Fn, { issueKey: KEY })).canManageGate).toBe(false);
  });
});

describe('attach the Closure Gate', () => {
  it('refuses non-administrators before reading any workflow', async () => {
    forge.site.permissions = { ...forge.site.permissions, ADMINISTER: false };
    for (const [fn, payload] of [
      [getGateAttachPlan, { issueKey: KEY }],
      [attachClosureGate, version],
      [removeClosureGate, version]
    ] as const) {
      const res = await run(fn as Fn, payload);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errorCode).toBe('INSUFFICIENT_PERMISSION');
    }
    expect(forge.callsTo('POST', /\/workflows/)).toEqual([]);
  });

  it('plans the Done transitions and every other project sharing the workflow', async () => {
    const plan = data(await run(getGateAttachPlan as Fn, { issueKey: KEY }));
    expect(plan).toMatchObject({
      projectKey: 'PRR',
      projectName: 'Records',
      workflow: { id: 'wf-1', name: 'Records workflow', versionId: 'ver-1', versionNumber: 4, teamManaged: false },
      transitions: [
        { id: '31', name: 'Done', toStatusName: 'Done', hasGate: false },
        { id: '41', name: 'Withdraw', toStatusName: 'Withdrawn', hasGate: false }
      ],
      otherProjects: [{ key: 'OPS', name: 'Operations' }],
      otherProjectsMore: 0,
      attachable: true,
      removable: false,
      blockedReason: null
    });
  });

  it('adds exactly one rule per Done transition, keeps every other rule, and marks the project seen', async () => {
    forge.store.set('prr:gate-missing:PRR', { detectedAt: 'x', issueKey: KEY });
    const res = data(await run(attachClosureGate as Fn, version));
    expect(res.changedTransitions).toBe(2);
    expect(res.gateAttachment).toBe('SEEN');
    expect(updates).toHaveLength(1);
    const sent = updates[0].workflows[0];
    expect(sent.version).toEqual({ id: 'ver-1', versionNumber: 4 });
    expect(sent.id).toBe('wf-1');
    expect(updates[0].statuses).toHaveLength(4);
    const before = workflowFixture().workflows[0]!.transitions;
    for (const t of sent.transitions) {
      const old = before.find((b) => b.id === t.id)!;
      const ours = t.validators.filter((v: any) => v.parameters?.key === OUR_KEY);
      expect(ours).toHaveLength(t.id === '31' || t.id === '41' ? 1 : 0);
      expect(t.validators.filter((v: any) => v.parameters?.key !== OUR_KEY)).toEqual(old.validators);
      expect({ ...t, validators: undefined }).toEqual({ ...old, validators: undefined });
    }
    expect(sent.transitions.find((t: any) => t.id === '31').validators[1]).toMatchObject({
      ruleKey: 'forge:expression-validator',
      parameters: { key: OUR_KEY, config: '' }
    });
    expect(await getGateMarkers('PRR')).toEqual({ seen: { lastSeenAt: actor().nowIso, attachedByApp: true }, missing: null });
    expect(res.plan.transitions.every((t: any) => t.hasGate)).toBe(true);
    expect(res.plan.removable).toBe(true);

    // A second attach on the new version changes nothing.
    const again = data(await run(attachClosureGate as Fn, { ...version, versionId: 'ver-2', versionNumber: 5 }));
    expect(again.changedTransitions).toBe(0);
    expect(updates).toHaveLength(1);
  });

  it('remove deletes only this app rules and returns the workflow to its earlier rules', async () => {
    data(await run(attachClosureGate as Fn, version));
    const res = data(await run(removeClosureGate as Fn, { ...version, versionId: 'ver-2', versionNumber: 5 }));
    expect(res.changedTransitions).toBe(2);
    expect(res.gateAttachment).toBe('NOT_SEEN');
    const sent = updates[1].workflows[0];
    expect(sent.transitions).toEqual(workflowFixture().workflows[0]!.transitions);
    expect((await getGateMarkers('PRR')).seen).toBeNull();
  });

  it('builds payloads with pure helpers that never touch other rules', () => {
    const read = { workflow: workflowFixture().workflows[0] as any, statuses: workflowFixture().statuses as any };
    const attach = buildAttachPayload(read, OUR_KEY, () => 'rule-id');
    expect(attach.changedTransitionIds).toEqual(['31', '41']);
    const removeOnUntouched = buildRemovePayload(read, OUR_KEY);
    expect(removeOnUntouched.changedTransitionIds).toEqual([]);
  });

  it('returns a clear retry message on a version conflict, before and during the update', async () => {
    const stale = await run(attachClosureGate as Fn, { ...version, versionNumber: 3 });
    expect(stale).toMatchObject({ ok: false, errorCode: 'WORKFLOW_CHANGED', message: WORKFLOW_CHANGED_MESSAGE });
    expect(updates).toHaveLength(0);

    updateReply = { status: 400, body: { errorMessages: ['The workflow version does not match the latest version.'] } };
    expect(await run(attachClosureGate as Fn, version)).toMatchObject({ ok: false, errorCode: 'WORKFLOW_CHANGED', message: WORKFLOW_CHANGED_MESSAGE });

    updateReply = { status: 409, body: { errorMessages: ['Another update is in progress.'] } };
    expect(await run(attachClosureGate as Fn, version)).toMatchObject({ ok: false, errorCode: 'WORKFLOW_CHANGED', message: WORKFLOW_BUSY_MESSAGE });
    expect((await getGateMarkers('PRR')).seen).toBeNull();
  });

  it('falls back to manual steps with Jira reason when the update is refused', async () => {
    updateReply = { status: 400, body: { errorMessages: ['Team-managed workflows cannot be changed here.'] } };
    const res = await run(attachClosureGate as Fn, version);
    expect(res).toMatchObject({ ok: false, errorCode: 'GATE_ATTACH_REFUSED' });
    if (!res.ok) expect(res.details?.reasons).toEqual(['Team-managed workflows cannot be changed here.']);
    expect((await getGateMarkers('PRR')).seen).toBeNull();
  });

  it('refuses an untracked issue', async () => {
    expect(await run(getGateAttachPlan as Fn, { issueKey: 'PRR-2' })).toMatchObject({ ok: false, errorCode: 'CASE_NOT_FOUND' });
  });
});
