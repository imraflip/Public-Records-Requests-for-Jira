import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { adf, forge, on } from './support/fakeForge';
import {
  ISSUE_TYPE_RANKING_HINT,
  IntegrationError,
  MAX_COMMENT_PAGES,
  createIssue,
  deleteIssue,
  executeTransition,
  getIssueBasics,
  getIssueThread,
  getMyPermissions,
  getMyTimeZone,
  listTransitions,
  resolveIssueTypeId
} from '../../src/integrations/jiraClient';

const t = (id: string, name: string, subtask = false) => ({ id, name, subtask });

beforeEach(() => forge.reset());

describe('resolveIssueTypeId (dynamic createmeta)', () => {
  it('prefers Task over Bug and never picks a subtask', async () => {
    forge.site.createmetaTypes = [t('1', 'Sub-task', true), t('2', 'Bug'), t('3', 'Task')];
    expect(await resolveIssueTypeId('PRR')).toEqual({ id: '3', name: 'Task', source: 'CREATEMETA' });
  });

  it('prefers Request over Story', async () => {
    forge.site.createmetaTypes = [t('5', 'Story'), t('6', 'Request')];
    expect((await resolveIssueTypeId('PRR')).id).toBe('6');
  });

  it('takes index 0 when no candidate matches the hint, and keeps API order on ties', async () => {
    forge.site.createmetaTypes = [t('7', 'Epic'), t('8', 'Incident')];
    expect((await resolveIssueTypeId('PRR')).id).toBe('7');
    forge.site.createmetaTypes = [t('9', 'TASK'), t('10', 'task')];
    expect((await resolveIssueTypeId('PRR')).id).toBe('9');
  });

  it('excludes subtasks even when only a subtask matches the hint', async () => {
    forge.site.createmetaTypes = [t('11', 'Task', true), t('12', 'Change')];
    expect((await resolveIssueTypeId('PRR')).id).toBe('12');
  });

  it('falls back to the project on a createmeta 404', async () => {
    forge.site.createmetaStatus = 404;
    forge.site.projectTypes = [t('20', 'Story'), t('21', 'Task')];
    expect(await resolveIssueTypeId('PRR')).toEqual({ id: '21', name: 'Task', source: 'PROJECT_FALLBACK' });
    expect(forge.callsTo('GET', /^\/rest\/api\/3\/project\/PRR$/)).toHaveLength(1);
  });

  it('falls back to the project when createmeta lists only subtasks or nothing', async () => {
    forge.site.createmetaTypes = [t('1', 'Sub-task', true)];
    forge.site.projectTypes = [t('30', 'Custom')];
    expect(await resolveIssueTypeId('PRR')).toEqual({ id: '30', name: 'Custom', source: 'PROJECT_FALLBACK' });
    forge.site.createmetaTypes = [];
    expect((await resolveIssueTypeId('PRR')).source).toBe('PROJECT_FALLBACK');
  });

  it('reads the `values` array shape of createmeta', async () => {
    on('jira', 'GET', /^\/rest\/api\/3\/issue\/createmeta\/PRR\/issuetypes$/, () => ({ status: 200, body: { values: [t('40', 'Task')] } }));
    expect((await resolveIssueTypeId('PRR')).id).toBe('40');
  });

  it('throws NO_CREATABLE_ISSUE_TYPE when both sources are empty', async () => {
    forge.site.createmetaTypes = [];
    forge.site.projectTypes = [t('1', 'Sub-task', true)];
    await expect(resolveIssueTypeId('PRR')).rejects.toMatchObject({ code: 'NO_CREATABLE_ISSUE_TYPE' });
  });
});

describe('createIssue', () => {
  it('posts exactly project key, dynamic issue type id, summary and an ADF description', async () => {
    forge.site.createmetaTypes = [t('101', 'Bug'), t('102', 'Task')];
    const created = await createIssue({ projectKey: 'PRR', summary: 'Records request', descriptionText: 'First block\nline two\n\nSecond block' });
    expect(created).toEqual({ key: 'PRR-1', id: '10001' });
    const [post] = forge.callsTo('POST', /^\/rest\/api\/3\/issue$/);
    expect(post!.body).toEqual({
      fields: {
        project: { key: 'PRR' },
        issuetype: { id: '102' },
        summary: 'Records request',
        description: {
          type: 'doc',
          version: 1,
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'First block' }, { type: 'hardBreak' }, { type: 'text', text: 'line two' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'Second block' }] }
          ]
        }
      }
    });
    const serialized = JSON.stringify(post!.body).toLowerCase();
    for (const hint of ISSUE_TYPE_RANKING_HINT) expect(serialized).not.toContain(`"${hint}"`);
    expect(serialized).not.toContain('"name"');
  });

  it('reuses a caller-resolved issue type id without another createmeta lookup', async () => {
    await createIssue({ projectKey: 'PRR', summary: 'A', descriptionText: '', issueTypeId: '555' });
    expect(forge.callsTo('GET', /createmeta/)).toHaveLength(0);
    expect((forge.callsTo('POST', /^\/rest\/api\/3\/issue$/)[0]!.body as { fields: { issuetype: unknown } }).fields.issuetype).toEqual({ id: '555' });
  });

  it('maps a failed create to JIRA_REQUEST_FAILED', async () => {
    on('jira', 'POST', /^\/rest\/api\/3\/issue$/, () => ({ status: 400, body: { errors: { summary: 'required' } } }));
    await expect(createIssue({ projectKey: 'PRR', summary: '', descriptionText: '', issueTypeId: '1' })).rejects.toMatchObject({
      code: 'JIRA_REQUEST_FAILED',
      status: 400
    });
  });
});

describe('issue reads', () => {
  it('getIssueBasics returns key, summary and project; null on 404 and 403', async () => {
    forge.addIssue('PRR-7', 'Seven');
    expect(await getIssueBasics('PRR-7')).toEqual({ key: 'PRR-7', summary: 'Seven', projectKey: 'PRR' });
    expect(await getIssueBasics('PRR-8')).toBeNull();
    on('jira', 'GET', /^\/rest\/api\/3\/issue\/PRR-7$/, () => ({ status: 403, body: {} }));
    expect(await getIssueBasics('PRR-7')).toBeNull();
  });

  it('getIssueThread paginates comments until total and copies only display names', async () => {
    const comments = Array.from({ length: 230 }, (_, i) => ({
      id: String(i + 1),
      author: {
        displayName: i % 2 === 0 ? 'Dana Clerk' : '',
        emailAddress: 'dana@example.invalid',
        avatarUrls: { '48x48': 'https://example.invalid/avatar.png' },
        self: 'https://example.invalid/user'
      },
      created: 'created',
      body: adf(`Comment ${i + 1}`),
      self: 'https://example.invalid/comment'
    }));
    forge.addIssue('SRC-3', 'Custodian thread', { description: adf('Description text'), comments });
    const thread = await getIssueThread('SRC-3');
    expect(thread.comments).toHaveLength(230);
    expect(thread.truncated).toBe(false);
    expect(forge.callsTo('GET', /^\/rest\/api\/3\/issue\/SRC-3\/comment$/).map((c) => c.query.get('startAt'))).toEqual(['0', '100', '200']);
    expect(thread.comments[0]).toEqual({ id: '1', authorDisplayName: 'Dana Clerk', created: 'created', bodyAdf: adf('Comment 1') });
    expect(thread.comments[1]!.authorDisplayName).toBe('Unknown user');
    const json = JSON.stringify(thread);
    expect(json).not.toContain('avatarUrls');
    expect(json).not.toContain('emailAddress');
    expect(json).not.toContain('http');
  });

  it('getIssueThread stops after the page safety bound and flags truncation', async () => {
    on('jira', 'GET', /^\/rest\/api\/3\/issue\/BIG-1\/comment$/, (req) => ({
      status: 200,
      body: { startAt: Number(req.query.get('startAt')), total: 1_000_000, comments: [{ id: req.query.get('startAt'), author: {}, body: adf('x') }] }
    }));
    forge.addIssue('BIG-1');
    const thread = await getIssueThread('BIG-1');
    expect(thread.truncated).toBe(true);
    expect(forge.callsTo('GET', /^\/rest\/api\/3\/issue\/BIG-1\/comment$/)).toHaveLength(MAX_COMMENT_PAGES);
  });

  it('getIssueThread maps a missing issue to ISSUE_NOT_ACCESSIBLE', async () => {
    await expect(getIssueThread('NOPE-1')).rejects.toMatchObject({ code: 'ISSUE_NOT_ACCESSIBLE' });
  });
});

describe('deleteIssue', () => {
  it('maps 204/403/401/404 and throws on anything else', async () => {
    forge.addIssue('PRR-1');
    expect(await deleteIssue('PRR-1')).toBe('DELETED');
    expect(await deleteIssue('PRR-1')).toBe('NOT_FOUND');
    forge.addIssue('PRR-2');
    forge.site.deleteStatus = 403;
    expect(await deleteIssue('PRR-2')).toBe('FORBIDDEN');
    forge.site.deleteStatus = 401;
    expect(await deleteIssue('PRR-2')).toBe('FORBIDDEN');
    forge.site.deleteStatus = 500;
    await expect(deleteIssue('PRR-2')).rejects.toBeInstanceOf(IntegrationError);
  });
});

describe('transitions', () => {
  it('lists transitions with their target status name', async () => {
    forge.addIssue('PRR-1');
    expect(await listTransitions('PRR-1')).toEqual([{ id: '21', name: 'Start review', toStatusName: 'In Review' }]);
  });

  it('maps 400 to JIRA_TRANSITION_REJECTED with string messages only', async () => {
    forge.site.transitionReply = {
      status: 400,
      body: { errorMessages: ['Closure gate failed'], errors: { resolution: 'Resolution is required', nested: { x: 1 } } }
    };
    const err = await executeTransition('PRR-1', '21').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrationError);
    expect(err).toMatchObject({ code: 'JIRA_TRANSITION_REJECTED', status: 400, details: { messages: ['Closure gate failed', 'Resolution is required'] } });
    expect((forge.callsTo('POST', /transitions$/)[0]!.body as unknown)).toEqual({ transition: { id: '21' } });
  });

  it('accepts 204', async () => {
    await expect(executeTransition('PRR-1', '21')).resolves.toBeUndefined();
  });
});

describe('permissions and profile', () => {
  it('queries mypermissions by issue or project and returns booleans per key', async () => {
    forge.addIssue('PRR-4');
    forge.site.issuePermissionOverrides.set('PRR-4', { EDIT_ISSUES: false });
    expect(await getMyPermissions({ issueKey: 'PRR-4' }, ['BROWSE_PROJECTS', 'EDIT_ISSUES'])).toEqual({ BROWSE_PROJECTS: true, EDIT_ISSUES: false });
    const [call] = forge.callsTo('GET', /mypermissions$/);
    expect(call!.query.get('issueKey')).toBe('PRR-4');
    expect(call!.query.get('permissions')).toBe('BROWSE_PROJECTS,EDIT_ISSUES');
    expect(await getMyPermissions({ projectKey: 'PRR' }, ['CREATE_ISSUES'])).toEqual({ CREATE_ISSUES: true });
  });

  it('treats a non-200 permission response as ISSUE_NOT_ACCESSIBLE', async () => {
    await expect(getMyPermissions({ issueKey: 'GONE-1' }, ['BROWSE_PROJECTS'])).rejects.toMatchObject({ code: 'ISSUE_NOT_ACCESSIBLE' });
  });

  it('reads only the time zone from the profile and degrades to null', async () => {
    forge.site.timeZone = 'America/Chicago';
    expect(await getMyTimeZone()).toBe('America/Chicago');
    forge.site.timeZone = null;
    expect(await getMyTimeZone()).toBeNull();
    on('jira', 'GET', /^\/rest\/api\/3\/myself$/, () => ({ status: 500 }));
    expect(await getMyTimeZone()).toBeNull();
  });

  it('escapes path parameters through the route tag', async () => {
    await expect(getIssueBasics('../../admin')).rejects.toThrow(/path manipulation/i);
  });
});
