/**
 * Jira REST client. Every call runs as the signed-in user and every path is
 * built with the `route` tagged template, so user input is always escaped.
 * Only display names are read from user objects; avatar, email and self URLs
 * are never copied out of a response.
 */
import api, { route } from '@forge/api';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type IntegrationErrorCode =
  | 'ISSUE_NOT_ACCESSIBLE'
  | 'JIRA_REQUEST_FAILED'
  | 'NO_CREATABLE_ISSUE_TYPE'
  | 'JIRA_TRANSITION_REJECTED'
  | 'CONFLUENCE_UNAVAILABLE'
  | 'CONFLUENCE_REQUEST_FAILED';

export class IntegrationError extends Error {
  readonly code: IntegrationErrorCode;
  readonly status: number | null;
  readonly details?: Record<string, unknown>;

  constructor(code: IntegrationErrorCode, message: string, status: number | null, details?: Record<string, unknown>) {
    super(message);
    this.name = 'IntegrationError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export interface ProductResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

const JSON_HEADERS = Object.freeze({ Accept: 'application/json', 'Content-Type': 'application/json' });
const ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });

export function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function asArray(v: unknown): unknown[] | null {
  return Array.isArray(v) ? v : null;
}

export function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Response bodies that are absent or not JSON read as null. */
export async function readJson(res: ProductResponse): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function isDenied(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function failed(status: number, what: string): IntegrationError {
  return new IntegrationError('JIRA_REQUEST_FAILED', `Jira could not ${what} (HTTP ${status}).`, status);
}

function notAccessible(status: number | null): IntegrationError {
  return new IntegrationError('ISSUE_NOT_ACCESSIBLE', 'The Jira issue does not exist or you do not have access to it.', status);
}

/** Plain text to ADF: one paragraph per blank-line separated block, hard breaks for single newlines. */
export function textToAdf(text: string): { type: 'doc'; version: 1; content: unknown[] } {
  const blankLines = /\n{2,}/;
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .split(blankLines)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
  const content = blocks.map((block) => {
    const inline: unknown[] = [];
    block.split('\n').forEach((line, i) => {
      if (i > 0) inline.push({ type: 'hardBreak' });
      if (line.length > 0) inline.push({ type: 'text', text: line });
    });
    return { type: 'paragraph', content: inline };
  });
  return { type: 'doc', version: 1, content };
}

// ---------------------------------------------------------------------------
// Issue type resolution (dynamic createmeta)
// ---------------------------------------------------------------------------

/** Ranking hint only: never sent to Jira. The chosen type's id always comes from the API. */
export const ISSUE_TYPE_RANKING_HINT: readonly string[] = Object.freeze(['task', 'request', 'story', 'public records request']);

export interface ResolvedIssueType {
  id: string;
  name: string;
  source: 'CREATEMETA' | 'PROJECT_FALLBACK';
}

interface IssueTypeCandidate {
  id: string;
  name: string;
}

function creatableTypes(list: unknown[] | null): IssueTypeCandidate[] {
  const out: IssueTypeCandidate[] = [];
  for (const raw of list ?? []) {
    const t = asRecord(raw);
    if (t === null || t.subtask === true) continue;
    const id = typeof t.id === 'number' ? String(t.id) : asString(t.id);
    const name = asString(t.name);
    if (id === null || id.length === 0 || name === null) continue;
    out.push({ id, name });
  }
  return out;
}

function rankIssueTypes(candidates: readonly IssueTypeCandidate[]): IssueTypeCandidate | null {
  let best: IssueTypeCandidate | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const idx = ISSUE_TYPE_RANKING_HINT.indexOf(c.name.toLowerCase());
    const score = idx === -1 ? Number.POSITIVE_INFINITY : idx;
    if (best === null || score < bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

async function createmetaTypes(projectKey: string): Promise<IssueTypeCandidate[]> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`, { headers: ACCEPT_HEADERS });
    if (!res.ok) return [];
    const body = asRecord(await readJson(res));
    if (body === null) return [];
    return creatableTypes(asArray(body.issueTypes) ?? asArray(body.values));
  } catch {
    return [];
  }
}

async function projectTypes(projectKey: string): Promise<IssueTypeCandidate[]> {
  const res = await api.asUser().requestJira(route`/rest/api/3/project/${projectKey}`, { headers: ACCEPT_HEADERS });
  if (!res.ok) return [];
  const body = asRecord(await readJson(res));
  return body === null ? [] : creatableTypes(asArray(body.issueTypes));
}

export async function resolveIssueTypeId(projectKey: string): Promise<ResolvedIssueType> {
  const fromMeta = rankIssueTypes(await createmetaTypes(projectKey));
  if (fromMeta !== null) return { id: fromMeta.id, name: fromMeta.name, source: 'CREATEMETA' };
  const fromProject = rankIssueTypes(await projectTypes(projectKey));
  if (fromProject !== null) return { id: fromProject.id, name: fromProject.name, source: 'PROJECT_FALLBACK' };
  throw new IntegrationError('NO_CREATABLE_ISSUE_TYPE', 'This project has no issue type you can create.', null);
}

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

/** issueTypeId lets a caller reuse one resolved type for several issues; otherwise it is resolved here. */
export async function createIssue(input: {
  projectKey: string;
  summary: string;
  descriptionText: string;
  issueTypeId?: string;
}): Promise<{ key: string; id: string }> {
  const issueTypeId = input.issueTypeId ?? (await resolveIssueTypeId(input.projectKey)).id;
  const payload = {
    fields: {
      project: { key: input.projectKey },
      issuetype: { id: issueTypeId },
      summary: input.summary,
      description: textToAdf(input.descriptionText)
    }
  };
  const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw failed(res.status, 'create the issue');
  const body = asRecord(await readJson(res));
  const key = asString(body?.key);
  const id = typeof body?.id === 'number' ? String(body.id) : asString(body?.id);
  if (key === null || id === null) throw failed(res.status, 'create the issue');
  return { key, id };
}

export interface IssueBasics {
  key: string;
  summary: string;
  projectKey: string | null;
}

/**
 * NOT_FOUND (HTTP 404) is kept apart from DENIED (401/403). A 404 alone still does not prove
 * the issue is gone, because Jira also answers 404 for issues the caller cannot browse; a
 * caller that wants to treat an issue as deleted must also prove access to its project.
 */
export type IssueProbe = { kind: 'FOUND'; basics: IssueBasics } | { kind: 'NOT_FOUND' } | { kind: 'DENIED' };

export async function probeIssue(issueKey: string): Promise<IssueProbe> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,project`, { headers: ACCEPT_HEADERS });
  if (res.status === 404) return { kind: 'NOT_FOUND' };
  if (res.status === 403 || res.status === 401) return { kind: 'DENIED' };
  if (!res.ok) throw failed(res.status, 'read the issue');
  const body = asRecord(await readJson(res));
  const fields = asRecord(body?.fields);
  return {
    kind: 'FOUND',
    basics: {
      key: asString(body?.key) ?? issueKey,
      summary: asString(fields?.summary) ?? '',
      projectKey: asString(asRecord(fields?.project)?.key)
    }
  };
}

/** Any issue the caller cannot read (404, 403 or 401) yields null. */
export async function getIssueBasics(issueKey: string): Promise<IssueBasics | null> {
  const probe = await probeIssue(issueKey);
  return probe.kind === 'FOUND' ? probe.basics : null;
}

export interface IssueThreadComment {
  id: string;
  authorDisplayName: string;
  created: string;
  bodyAdf: unknown;
}

export interface IssueThread {
  key: string;
  summary: string;
  descriptionAdf: unknown | null;
  comments: IssueThreadComment[];
  truncated: boolean;
}

export const COMMENT_PAGE_SIZE = 100;
export const MAX_COMMENT_PAGES = 20;

function toComment(raw: unknown): IssueThreadComment | null {
  const c = asRecord(raw);
  if (c === null) return null;
  const id = typeof c.id === 'number' ? String(c.id) : asString(c.id);
  if (id === null) return null;
  const displayName = asString(asRecord(c.author)?.displayName);
  return {
    id,
    authorDisplayName: displayName !== null && displayName.trim().length > 0 ? displayName : 'Unknown user',
    created: asString(c.created) ?? '',
    bodyAdf: c.body ?? null
  };
}

export async function getIssueThread(issueKey: string): Promise<IssueThread> {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,reporter,created`, { headers: ACCEPT_HEADERS });
  if (isDenied(res.status)) throw notAccessible(res.status);
  if (!res.ok) throw failed(res.status, 'read the issue');
  const body = asRecord(await readJson(res));
  const fields = asRecord(body?.fields);
  const key = asString(body?.key) ?? issueKey;

  const comments: IssueThreadComment[] = [];
  let startAt = 0;
  let truncated = false;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_COMMENT_PAGES) {
      truncated = true;
      break;
    }
    const cres = await api
      .asUser()
      .requestJira(route`/rest/api/3/issue/${issueKey}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE_SIZE}&orderBy=created`, {
        headers: ACCEPT_HEADERS
      });
    if (isDenied(cres.status)) throw notAccessible(cres.status);
    if (!cres.ok) throw failed(cres.status, 'read the issue comments');
    const cbody = asRecord(await readJson(cres));
    const values = asArray(cbody?.comments) ?? asArray(cbody?.values) ?? [];
    for (const raw of values) {
      const c = toComment(raw);
      if (c !== null) comments.push(c);
    }
    const total = typeof cbody?.total === 'number' ? cbody.total : startAt + values.length;
    if (values.length === 0 || startAt + values.length >= total) break;
    startAt += values.length;
  }

  return {
    key,
    summary: asString(fields?.summary) ?? '',
    descriptionAdf: fields?.description ?? null,
    comments,
    truncated
  };
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

export interface IssueAttachmentMeta {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  created: string;
  authorDisplayName: string;
}

function toAttachment(raw: unknown): IssueAttachmentMeta | null {
  const a = asRecord(raw);
  if (a === null) return null;
  const id = typeof a.id === 'number' ? String(a.id) : asString(a.id);
  const filename = asString(a.filename);
  if (id === null || id.length === 0 || filename === null) return null;
  const displayName = asString(asRecord(a.author)?.displayName);
  return {
    id,
    filename,
    mimeType: asString(a.mimeType) ?? '',
    size: typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : 0,
    created: asString(a.created) ?? '',
    authorDisplayName: displayName !== null && displayName.trim().length > 0 ? displayName : 'Unknown user'
  };
}

/** The issue's attachments, read as the user (an issue they cannot browse is refused). */
export async function listIssueAttachments(issueKey: string): Promise<IssueAttachmentMeta[]> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=attachment`, { headers: ACCEPT_HEADERS });
  if (isDenied(res.status)) throw notAccessible(res.status);
  if (!res.ok) throw failed(res.status, 'read the issue attachments');
  const fields = asRecord(asRecord(await readJson(res))?.fields);
  const out: IssueAttachmentMeta[] = [];
  for (const raw of asArray(fields?.attachment) ?? []) {
    const a = toAttachment(raw);
    if (a !== null) out.push(a);
  }
  return out;
}

/**
 * Downloads an attachment's bytes as the user. `redirect=false` makes Jira answer with the
 * content itself, and the request never follows a redirect: a redirect would lead to
 * another host, which this app never contacts.
 */
export async function getAttachmentContent(attachmentId: string): Promise<Uint8Array> {
  const res = await api.asUser().requestJira(route`/rest/api/3/attachment/content/${attachmentId}?redirect=false`, {
    headers: { Accept: '*/*' },
    redirect: 'manual'
  });
  if (res.status >= 300 && res.status < 400) {
    throw new IntegrationError('JIRA_REQUEST_FAILED', 'Jira offered the attachment only through a redirect, which this app does not follow.', res.status);
  }
  if (isDenied(res.status)) throw notAccessible(res.status);
  if (!res.ok) throw failed(res.status, 'download the attachment');
  return new Uint8Array(await res.arrayBuffer());
}

export async function deleteIssue(issueKey: string): Promise<'DELETED' | 'FORBIDDEN' | 'NOT_FOUND'> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, { method: 'DELETE', headers: ACCEPT_HEADERS });
  if (res.status === 204 || res.status === 200) return 'DELETED';
  if (res.status === 401 || res.status === 403) return 'FORBIDDEN';
  if (res.status === 404) return 'NOT_FOUND';
  throw failed(res.status, 'delete the issue');
}

export async function addPlainComment(issueKey: string, text: string): Promise<void> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ body: textToAdf(text) })
  });
  if (isDenied(res.status)) throw notAccessible(res.status);
  if (!res.ok) throw failed(res.status, 'add the comment');
}

/** Posts a prebuilt ADF document as a comment and returns the new comment id. */
export async function addAdfComment(issueKey: string, adf: unknown): Promise<{ id: string }> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ body: adf })
  });
  if (isDenied(res.status)) throw notAccessible(res.status);
  if (!res.ok) throw failed(res.status, 'add the comment');
  const body = asRecord(await readJson(res));
  const id = typeof body?.id === 'number' ? String(body.id) : asString(body?.id);
  if (id === null || id.length === 0) throw failed(res.status, 'add the comment');
  return { id };
}

/** The issue's status category key (`new`, `indeterminate`, `done`), or null when unreadable. */
export async function getIssueStatusCategory(issueKey: string): Promise<string | null> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=status`, { headers: ACCEPT_HEADERS });
  if (!res.ok) return null;
  const fields = asRecord(asRecord(await readJson(res))?.fields);
  return asString(asRecord(asRecord(fields?.status)?.statusCategory)?.key);
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

export interface IssueTransition {
  id: string;
  name: string;
  toStatusName: string;
}

export async function listTransitions(issueKey: string): Promise<IssueTransition[]> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, { headers: ACCEPT_HEADERS });
  if (isDenied(res.status)) throw notAccessible(res.status);
  if (!res.ok) throw failed(res.status, 'list the transitions');
  const body = asRecord(await readJson(res));
  const out: IssueTransition[] = [];
  for (const raw of asArray(body?.transitions) ?? []) {
    const t = asRecord(raw);
    const id = asString(t?.id);
    if (t === null || id === null) continue;
    out.push({ id, name: asString(t.name) ?? '', toStatusName: asString(asRecord(t.to)?.name) ?? '' });
  }
  return out;
}

function errorStrings(body: Record<string, unknown> | null): string[] {
  const out: string[] = [];
  for (const m of asArray(body?.errorMessages) ?? []) if (typeof m === 'string') out.push(m);
  const errors = asRecord(body?.errors);
  if (errors !== null) for (const v of Object.values(errors)) if (typeof v === 'string') out.push(v);
  return out;
}

export async function executeTransition(issueKey: string, transitionId: string): Promise<void> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ transition: { id: transitionId } })
  });
  if (res.status === 204 || res.ok) return;
  if (res.status === 400 || res.status === 409) {
    const body = asRecord(await readJson(res));
    throw new IntegrationError('JIRA_TRANSITION_REJECTED', 'Jira rejected the transition.', res.status, { messages: errorStrings(body) });
  }
  if (isDenied(res.status)) throw notAccessible(res.status);
  throw failed(res.status, 'run the transition');
}

// ---------------------------------------------------------------------------
// Permissions & user profile
// ---------------------------------------------------------------------------

export type PermissionTarget = { issueKey: string } | { projectKey: string };

export async function getMyPermissions(target: PermissionTarget, keys: readonly string[]): Promise<Record<string, boolean>> {
  const params = new URLSearchParams();
  if ('issueKey' in target) params.set('issueKey', target.issueKey);
  else params.set('projectKey', target.projectKey);
  params.set('permissions', keys.join(','));
  const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?${params}`, { headers: ACCEPT_HEADERS });
  if (res.status !== 200) throw notAccessible(res.status);
  const perms = asRecord(asRecord(await readJson(res))?.permissions);
  const out: Record<string, boolean> = {};
  for (const k of keys) out[k] = asRecord(perms?.[k])?.havePermission === true;
  return out;
}

/** Reads only time zone and display name from the profile; any failure yields nulls so callers fall back. */
export async function getMyProfile(): Promise<{ timeZone: string | null; displayName: string | null }> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/myself`, { headers: ACCEPT_HEADERS });
    if (!res.ok) return { timeZone: null, displayName: null };
    const body = asRecord(await readJson(res));
    const tz = asString(body?.timeZone);
    const name = asString(body?.displayName);
    return {
      timeZone: tz !== null && tz.trim().length > 0 ? tz : null,
      displayName: name !== null && name.trim().length > 0 ? name.trim() : null
    };
  } catch {
    return { timeZone: null, displayName: null };
  }
}

/** Reads only the time zone from the profile; any failure yields null so callers fall back. */
export async function getMyTimeZone(): Promise<string | null> {
  const profile = await getMyProfile();
  return profile.timeZone;
}

/**
 * Resolves Jira display names for account IDs as the signed-in user (`read:jira-user`).
 * Reads only `displayName`; avatar URLs, email addresses, and self links are never copied.
 * Failed or inaccessible lookups are omitted so callers fall back safely.
 */
export async function getUserDisplayNames(accountIds: readonly string[]): Promise<Record<string, string>> {
  const unique = [...new Set(accountIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (unique.length === 0) return {};
  const entries = await Promise.all(
    unique.map(async (accountId): Promise<[string, string] | null> => {
      try {
        const res = await api.asUser().requestJira(route`/rest/api/3/user?accountId=${accountId}`, { headers: ACCEPT_HEADERS });
        if (!res.ok) return null;
        const name = asString(asRecord(await readJson(res))?.displayName);
        if (name === null || name.trim().length === 0) return null;
        return [accountId, name.trim()];
      } catch {
        return null;
      }
    })
  );
  const out: Record<string, string> = {};
  for (const entry of entries) {
    if (entry !== null) out[entry[0]] = entry[1];
  }
  return out;
}
