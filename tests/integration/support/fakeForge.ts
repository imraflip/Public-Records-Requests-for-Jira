/**
 * Shared in-memory fakes for @forge/kvs and @forge/api, plus a small stateful
 * Jira/Confluence site. One instance per test file (module singleton). Wire with:
 *
 *   vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
 *   vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);
 */
import { route } from '@forge/api/out/safeUrl';

// ---------------------------------------------------------------------------
// Fixed instant (no calendar literal): UTC and Pacific/Auckland dates differ here.
// ---------------------------------------------------------------------------

export const FIXED_NOW_MS = 1_900_000_000_000;
export const FIXED_NOW_ISO = new Date(FIXED_NOW_MS).toISOString();
export const ACCOUNT_ID = 'acct-officer-1';
export const PROJECT_KEY = 'PRR';

// ---------------------------------------------------------------------------
// @forge/kvs
// ---------------------------------------------------------------------------

type Item = { key: string };

const store = new Map<string, unknown>();
const secrets = new Map<string, unknown>();
const kvsCalls = { writes: [] as string[], getMany: 0 };
const kvsFaults = { failSetKeys: new Set<string>() };

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
const hasPrefix = (key: string, prefix: string): boolean => key.slice(0, prefix.length) === prefix;

function validateBatch(items: Item[]): void {
  if (items.length === 0) throw new Error('BATCH_EMPTY');
  if (items.length > 25) throw new Error('BATCH_TOO_LARGE');
  if (new Set(items.map((i) => i.key)).size !== items.length) throw new Error('BATCH_DUPLICATE_KEYS');
}

function write(key: string, value: unknown): void {
  if (kvsFaults.failSetKeys.has(key)) throw new Error('injected write failure');
  kvsCalls.writes.push(key);
  store.set(key, clone(value));
}

function remove(key: string): void {
  kvsCalls.writes.push(key);
  store.delete(key);
}

function query() {
  const state: { prefix: string | null; limit: number; cursor: string | null } = { prefix: null, limit: 10, cursor: null };
  const builder = {
    where(property: string, clause: { condition: string; values: [string] }) {
      if (property !== 'key' || clause.condition !== 'BEGINS_WITH') throw new Error('QUERY_WHERE_INVALID');
      state.prefix = clause.values[0];
      return builder;
    },
    limit(n: number) {
      if (n > 100) throw new Error('LIST_QUERY_LIMIT_EXCEEDED');
      state.limit = n;
      return builder;
    },
    cursor(c: string) {
      state.cursor = c;
      return builder;
    },
    async getMany() {
      kvsCalls.getMany += 1;
      const keys = [...store.keys()]
        .filter((k) => state.prefix === null || hasPrefix(k, state.prefix))
        .sort()
        .filter((k) => state.cursor === null || k > state.cursor);
      const page = keys.slice(0, state.limit);
      const results = page.map((key) => ({ key, value: clone(store.get(key)) }));
      const last = page[page.length - 1];
      return keys.length > page.length && last !== undefined ? { results, nextCursor: last } : { results };
    }
  };
  return builder;
}

const kvs = {
  async get(key: string) {
    return clone(store.get(key));
  },
  async set(key: string, value: unknown, options?: { keyPolicy?: string }) {
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && store.has(key)) throw new Error('vendor collision');
    write(key, value);
  },
  async delete(key: string) {
    remove(key);
  },
  query,
  async batchGet(items: Item[]) {
    validateBatch(items);
    // Like the live service, an absent key is reported as a KEY_NOT_FOUND item failure.
    const successfulKeys: Array<{ key: string; value: unknown }> = [];
    const failedKeys: Array<{ key: string; error: { code: string; message: string } }> = [];
    for (const { key } of items) {
      if (store.has(key)) successfulKeys.push({ key, value: clone(store.get(key)) });
      else failedKeys.push({ key, error: { code: 'KEY_NOT_FOUND', message: 'Key not found' } });
    }
    return { successfulKeys, failedKeys };
  },
  async batchSet(items: Array<{ key: string; value: unknown }>) {
    validateBatch(items);
    const totalBytes = Buffer.byteLength(JSON.stringify(items), 'utf8');
    if (totalBytes > 4 * 1024 * 1024) throw new Error('BATCH_PAYLOAD_TOO_LARGE');
    for (const { key, value } of items) write(key, value);
    return { successfulKeys: items.map(({ key }) => ({ key })), failedKeys: [] };
  },
  async batchDelete(items: Item[]) {
    validateBatch(items);
    const successfulKeys: Item[] = [];
    const failedKeys: Array<{ key: string; error: { code: string; message: string } }> = [];
    for (const { key } of items) {
      if (store.has(key)) {
        remove(key);
        successfulKeys.push({ key });
      } else {
        failedKeys.push({ key, error: { code: 'KEY_NOT_FOUND', message: 'Key not found' } });
      }
    }
    return { successfulKeys, failedKeys };
  },
  async getSecret(key: string) {
    return clone(secrets.get(key));
  },
  async setSecret(key: string, value: unknown, options?: { keyPolicy?: string }) {
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && secrets.has(key)) throw new Error('vendor collision');
    kvsCalls.writes.push(`secret:${key}`);
    secrets.set(key, clone(value));
  },
  transact() {
    const ops: Array<{ key: string; value: unknown }> = [];
    const builder = {
      set(key: string, value: unknown) {
        ops.push({ key, value });
        return builder;
      },
      async execute() {
        for (const op of ops) write(op.key, op.value);
      }
    };
    return builder;
  }
};

const WhereConditions = { beginsWith: (value: string) => ({ condition: 'BEGINS_WITH', values: [value] }) };

export const kvsModule = { kvs, WhereConditions, default: kvs };

// ---------------------------------------------------------------------------
// @forge/api (programmable HTTP)
// ---------------------------------------------------------------------------

export type Product = 'jira' | 'confluence';

export interface FakeRequest {
  product: Product;
  method: string;
  path: string;
  query: URLSearchParams;
  url: string;
  body: unknown;
  /** The fetch `redirect` mode the caller asked for, if any. */
  redirect?: string;
}

export interface FakeReply {
  status: number;
  body?: unknown;
  /** Raw response bytes (attachment content); `body` is ignored when set. */
  raw?: Uint8Array;
}

type Handler = (req: FakeRequest, match: RegExpExecArray) => FakeReply | Promise<FakeReply>;

const routes: Array<{ product: Product; method: string; pattern: RegExp; handler: Handler }> = [];
const httpCalls: FakeRequest[] = [];
const httpFaults = { confluenceThrows: false };

/** Later registrations win, so a test can override one endpoint of the default site. */
export function on(product: Product, method: string, pattern: RegExp, handler: Handler): void {
  routes.unshift({ product, method, pattern, handler });
}

function response(reply: FakeReply) {
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    statusText: String(reply.status),
    headers: new Map<string, string>(),
    json: async () => {
      if (reply.body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return clone(reply.body);
    },
    text: async () => (reply.raw !== undefined ? new TextDecoder().decode(reply.raw) : reply.body === undefined ? '' : JSON.stringify(reply.body)),
    arrayBuffer: async () => {
      const bytes = reply.raw ?? new TextEncoder().encode(reply.body === undefined ? '' : JSON.stringify(reply.body));
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
  };
}

async function dispatch(product: Product, r: { value: string }, init?: { method?: string; body?: unknown; redirect?: string }) {
  if (typeof r !== 'object' || r === null || typeof r.value !== 'string') throw new Error('requests must use a route');
  const url = r.value;
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const req: FakeRequest = {
    product,
    method: (init?.method ?? 'GET').toUpperCase(),
    path,
    query: new URLSearchParams(q === -1 ? '' : url.slice(q + 1)),
    url,
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    ...(init?.redirect !== undefined ? { redirect: init.redirect } : {})
  };
  httpCalls.push(req);
  if (product === 'confluence' && httpFaults.confluenceThrows) throw new Error('Confluence is not installed on this site');
  for (const rt of routes) {
    if (rt.product !== product || rt.method !== req.method) continue;
    const m = rt.pattern.exec(path);
    if (m !== null) return response(await rt.handler(req, m));
  }
  return response({ status: 404, body: { errorMessages: ['not found'] } });
}

const userClient = {
  requestJira: (r: { value: string }, init?: { method?: string; body?: unknown; redirect?: string }) => dispatch('jira', r, init),
  requestConfluence: (r: { value: string }, init?: { method?: string; body?: unknown }) => dispatch('confluence', r, init)
};

const api = { asUser: () => userClient };

export const FAKE_APP_ID = '0f0e0d0c-0000-4000-8000-000000000001';
export const FAKE_ENVIRONMENT_ID = '0f0e0d0c-0000-4000-8000-000000000002';

const getAppContext = () => ({
  appAri: { appId: FAKE_APP_ID, toString: () => `ari:cloud:ecosystem::app/${FAKE_APP_ID}` },
  environmentAri: { environmentId: FAKE_ENVIRONMENT_ID },
  environmentType: 'DEVELOPMENT',
  moduleKey: 'resolver'
});

export const apiModule = { default: api, route, getAppContext };

// ---------------------------------------------------------------------------
// Stateful site
// ---------------------------------------------------------------------------

export interface FakeIssue {
  key: string;
  id: string;
  projectKey: string;
  summary: string;
  description: unknown | null;
  comments: Array<{ id: string; author: Record<string, unknown>; created: string; body: unknown }>;
  /** Status category key: new, indeterminate or done. */
  statusCategory?: string;
  attachments?: FakeAttachment[];
}

export interface FakeAttachment {
  id: string;
  filename: string;
  mimeType: string;
  content: string | Uint8Array;
  /** Size Jira reports in the metadata; defaults to the content length. */
  size?: number;
  authorDisplayName?: string;
}

function attachmentBytes(a: FakeAttachment): Uint8Array {
  return typeof a.content === 'string' ? new TextEncoder().encode(a.content) : a.content;
}

export const site = {
  issues: new Map<string, FakeIssue>(),
  nextIssueNumber: 1,
  issueTypes: [] as Array<{ id: string; name: string; subtask: boolean }>,
  createmetaStatus: 200,
  createmetaTypes: null as null | Array<{ id: string; name: string; subtask: boolean }>,
  projectTypes: null as null | Array<{ id: string; name: string; subtask: boolean }>,
  permissions: { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ISSUES: true } as Record<string, boolean>,
  issuePermissionOverrides: new Map<string, Record<string, boolean>>(),
  timeZone: 'UTC' as string | null,
  displayName: 'Officer One' as string | null,
  users: new Map<string, { displayName: string }>(),
  deleteStatus: 204,
  transitions: [{ id: '21', name: 'Start review', to: { name: 'In Review' } }] as Array<{
    id: string;
    name: string;
    to: { name: string; statusCategory?: { key: string } };
  }>,
  transitionReply: { status: 204 } as FakeReply,
  confluenceStatus: 200,
  spaces: [] as Array<{ id: string; key: string; name: string }>,
  pages: new Map<string, { id: string; title: string; spaceId: string; storage: string; webui: string | null }>(),
  nextPageId: 9001,
  /** Status for POST /wiki/api/v2/pages (201/200 create the page). */
  pageCreateStatus: 200,
  /** `_links` returned by POST /wiki/api/v2/pages; `webui: null` means the real page path. */
  pageCreateLinks: { base: 'https://example.invalid/wiki', webui: null } as { base: string; webui: string | null },
  /** Status for POST comment (201 creates the comment). */
  commentStatus: 201,
  /** Issues the signed-in user cannot browse: issue and attachment reads answer 404. */
  hiddenIssues: new Set<string>(),
  /** When set, attachment content answers 303 to another host instead of the bytes. */
  attachmentRedirect: false
};

function issueTypesFor(kind: 'createmeta' | 'project') {
  const override = kind === 'createmeta' ? site.createmetaTypes : site.projectTypes;
  return override ?? site.issueTypes;
}

function permsFor(req: FakeRequest): FakeReply {
  const issueKey = req.query.get('issueKey');
  if (issueKey !== null && !site.issues.has(issueKey)) return { status: 404, body: { errorMessages: ['Issue does not exist'] } };
  const overrides = issueKey !== null ? (site.issuePermissionOverrides.get(issueKey) ?? {}) : {};
  const keys = (req.query.get('permissions') ?? '').split(',').filter((k) => k.length > 0);
  const permissions: Record<string, unknown> = {};
  for (const k of keys) permissions[k] = { key: k, havePermission: overrides[k] ?? site.permissions[k] ?? false };
  return { status: 200, body: { permissions } };
}

function installDefaultSite(): void {
  on('jira', 'GET', /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes$/, () =>
    site.createmetaStatus === 200
      ? { status: 200, body: { issueTypes: issueTypesFor('createmeta'), maxResults: 50, startAt: 0, total: issueTypesFor('createmeta').length } }
      : { status: site.createmetaStatus, body: { errorMessages: ['nope'] } }
  );
  on('jira', 'GET', /^\/rest\/api\/3\/project\/([^/]+)$/, (_req, m) => ({
    status: 200,
    body: { key: m[1], issueTypes: issueTypesFor('project') }
  }));
  on('jira', 'POST', /^\/rest\/api\/3\/issue$/, (req) => {
    const fields = (req.body as { fields: { project: { key: string }; summary: string; description: unknown } }).fields;
    const n = site.nextIssueNumber;
    site.nextIssueNumber += 1;
    const key = `${fields.project.key}-${n}`;
    site.issues.set(key, { key, id: String(10_000 + n), projectKey: fields.project.key, summary: fields.summary, description: fields.description, comments: [] });
    return { status: 201, body: { id: String(10_000 + n), key, self: 'https://example.invalid/rest/api/3/issue/1' } };
  });
  on('jira', 'GET', /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]+-\d+)$/, (_req, m) => {
    const issue = site.issues.get(m[1]!);
    if (issue === undefined || site.hiddenIssues.has(m[1]!)) return { status: 404, body: { errorMessages: ['Issue does not exist'] } };
    return {
      status: 200,
      body: {
        key: issue.key,
        id: issue.id,
        self: 'https://example.invalid/rest/api/3/issue/' + issue.id,
        fields: {
          summary: issue.summary,
          description: issue.description,
          project: { key: issue.projectKey, avatarUrls: { '48x48': 'https://example.invalid/avatar.png' } },
          reporter: { displayName: 'Reporter', emailAddress: 'reporter@example.invalid', avatarUrls: { '48x48': 'https://example.invalid/a.png' } },
          created: 'created-at',
          status: { name: 'Status', statusCategory: { key: issue.statusCategory ?? 'new' } },
          attachment: (issue.attachments ?? []).map((a) => ({
            self: 'https://example.invalid/rest/api/3/attachment/' + a.id,
            id: a.id,
            filename: a.filename,
            author: { displayName: a.authorDisplayName ?? 'Uploader', emailAddress: 'uploader@example.invalid', avatarUrls: { '48x48': 'https://example.invalid/u.png' } },
            created: 'attached-at',
            size: a.size ?? attachmentBytes(a).byteLength,
            mimeType: a.mimeType,
            content: 'https://example.invalid/rest/api/3/attachment/content/' + a.id
          }))
        }
      }
    };
  });
  on('jira', 'DELETE', /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]+-\d+)$/, (_req, m) => {
    if (!site.issues.has(m[1]!)) return { status: 404, body: { errorMessages: ['Issue does not exist'] } };
    if (site.deleteStatus === 204) site.issues.delete(m[1]!);
    return { status: site.deleteStatus };
  });
  on('jira', 'GET', /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]+-\d+)\/comment$/, (req, m) => {
    const issue = site.issues.get(m[1]!);
    if (issue === undefined) return { status: 404, body: {} };
    const startAt = Number(req.query.get('startAt') ?? '0');
    const max = Number(req.query.get('maxResults') ?? '50');
    return {
      status: 200,
      body: { startAt, maxResults: max, total: issue.comments.length, comments: issue.comments.slice(startAt, startAt + max) }
    };
  });
  on('jira', 'POST', /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]+-\d+)\/comment$/, (req, m) => {
    const issue = site.issues.get(m[1]!);
    if (issue === undefined) return { status: 404, body: {} };
    if (site.commentStatus !== 201) return { status: site.commentStatus, body: { errorMessages: ['comment refused'] } };
    issue.comments.push({
      id: String(issue.comments.length + 1),
      author: { displayName: 'Officer' },
      created: 'now',
      body: (req.body as { body: unknown }).body
    });
    return { status: 201, body: { id: String(issue.comments.length) } };
  });
  on('jira', 'GET', /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]+-\d+)\/transitions$/, (_req, m) =>
    site.issues.has(m[1]!) ? { status: 200, body: { transitions: site.transitions } } : { status: 404, body: {} }
  );
  on('jira', 'POST', /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]+-\d+)\/transitions$/, (req, m) => {
    const reply = site.transitionReply;
    const issue = site.issues.get(m[1]!);
    if (reply.status >= 200 && reply.status < 300 && issue !== undefined) {
      const id = (req.body as { transition?: { id?: string } } | undefined)?.transition?.id;
      const target = site.transitions.find((t) => t.id === id);
      if (target?.to.statusCategory !== undefined) issue.statusCategory = target.to.statusCategory.key;
    }
    return reply;
  });
  on('jira', 'GET', /^\/rest\/api\/3\/attachment\/content\/(\d+)$/, (_req, m) => {
    for (const issue of site.issues.values()) {
      const found = (issue.attachments ?? []).find((a) => a.id === m[1]);
      if (found === undefined) continue;
      if (site.hiddenIssues.has(issue.key)) return { status: 404, body: { errorMessages: ['not found'] } };
      if (site.attachmentRedirect) return { status: 303, body: { location: 'https://api.media.atlassian.com/file/x/binary' } };
      return { status: 200, raw: attachmentBytes(found) };
    }
    return { status: 404, body: { errorMessages: ['not found'] } };
  });
  on('jira', 'GET', /^\/rest\/api\/3\/mypermissions$/, (req) => permsFor(req));
  on('jira', 'GET', /^\/rest\/api\/3\/myself$/, () => ({
    status: 200,
    body: {
      accountId: ACCOUNT_ID,
      ...(site.displayName === null ? {} : { displayName: site.displayName }),
      emailAddress: 'officer@example.invalid',
      avatarUrls: { '48x48': 'https://example.invalid/me.png' },
      ...(site.timeZone === null ? {} : { timeZone: site.timeZone })
    }
  }));
  on('jira', 'GET', /^\/rest\/api\/3\/user$/, (req) => {
    const id = req.query.get('accountId') ?? '';
    const found = site.users.get(id);
    if (found !== undefined) {
      return {
        status: 200,
        body: {
          accountId: id,
          displayName: found.displayName,
          emailAddress: 'user@example.invalid',
          avatarUrls: { '48x48': 'https://example.invalid/u.png' }
        }
      };
    }
    if (id === ACCOUNT_ID && site.displayName !== null) {
      return {
        status: 200,
        body: {
          accountId: id,
          displayName: site.displayName,
          emailAddress: 'officer@example.invalid',
          avatarUrls: { '48x48': 'https://example.invalid/me.png' }
        }
      };
    }
    return { status: 404, body: { errorMessages: ['User does not exist'] } };
  });

  on('confluence', 'GET', /^\/wiki\/api\/v2\/spaces$/, (req) => {
    if (site.confluenceStatus !== 200) return { status: site.confluenceStatus, body: {} };
    const limit = Number(req.query.get('limit') ?? '25');
    return { status: 200, body: { results: site.spaces.slice(0, limit), _links: {} } };
  });
  on('confluence', 'GET', /^\/wiki\/api\/v2\/pages$/, () => {
    if (site.confluenceStatus !== 200) return { status: site.confluenceStatus, body: {} };
    return {
      status: 200,
      body: { results: [...site.pages.values()].map((p) => ({ id: p.id, title: p.title, spaceId: p.spaceId })), _links: {} }
    };
  });
  on('confluence', 'POST', /^\/wiki\/api\/v2\/pages$/, (req) => {
    if (site.confluenceStatus !== 200) return { status: site.confluenceStatus, body: {} };
    if (site.pageCreateStatus !== 200) return { status: site.pageCreateStatus, body: { errors: [{ title: 'refused' }] } };
    const b = req.body as { spaceId: string; title: string; body: { representation: string; value: string } };
    if (!site.spaces.some((sp) => sp.id === b.spaceId)) return { status: 404, body: {} };
    const id = String(site.nextPageId);
    site.nextPageId += 1;
    const webui = `/spaces/${b.spaceId}/pages/${id}`;
    site.pages.set(id, { id, title: b.title, spaceId: b.spaceId, storage: b.body.value, webui });
    const links = { base: site.pageCreateLinks.base, webui: site.pageCreateLinks.webui ?? webui };
    return { status: 200, body: { id, title: b.title, spaceId: b.spaceId, _links: links } };
  });
  on('confluence', 'GET', /^\/wiki\/api\/v2\/pages\/(\d+)$/, (_req, m) => {
    if (site.confluenceStatus !== 200) return { status: site.confluenceStatus, body: {} };
    const page = site.pages.get(m[1]!);
    if (page === undefined) return { status: 404, body: {} };
    return {
      status: 200,
      body: { id: page.id, title: page.title, spaceId: page.spaceId, body: { storage: { value: page.storage, representation: 'storage' } }, _links: { webui: page.webui } }
    };
  });
}

// ---------------------------------------------------------------------------
// Control surface
// ---------------------------------------------------------------------------

export const forge = {
  store,
  secrets,
  kvsCalls,
  kvsFaults,
  httpCalls,
  httpFaults,
  site,
  reset(): void {
    store.clear();
    secrets.clear();
    kvsCalls.writes = [];
    kvsCalls.getMany = 0;
    kvsFaults.failSetKeys.clear();
    routes.length = 0;
    httpCalls.length = 0;
    httpFaults.confluenceThrows = false;
    site.issues.clear();
    site.nextIssueNumber = 1;
    site.issueTypes = [
      { id: '10003', name: 'Sub-task', subtask: true },
      { id: '10001', name: 'Bug', subtask: false },
      { id: '10002', name: 'Task', subtask: false }
    ];
    site.createmetaStatus = 200;
    site.createmetaTypes = null;
    site.projectTypes = null;
    site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ISSUES: true };
    site.issuePermissionOverrides.clear();
    site.timeZone = 'UTC';
    site.displayName = 'Officer One';
    site.users.clear();
    site.deleteStatus = 204;
    site.transitions = [{ id: '21', name: 'Start review', to: { name: 'In Review' } }];
    site.transitionReply = { status: 204 };
    site.confluenceStatus = 200;
    site.spaces = [];
    site.pages.clear();
    site.nextPageId = 9001;
    site.pageCreateStatus = 200;
    site.pageCreateLinks = { base: 'https://example.invalid/wiki', webui: null };
    site.commentStatus = 201;
    site.hiddenIssues.clear();
    site.attachmentRedirect = false;
    installDefaultSite();
  },
  /** Adds an issue to the fake site without going through the API. */
  addIssue(key: string, summary = 'Existing issue', extra: Partial<FakeIssue> = {}): FakeIssue {
    const issue: FakeIssue = {
      key,
      id: String(20_000 + site.issues.size),
      projectKey: key.slice(0, key.lastIndexOf('-')),
      summary,
      description: null,
      comments: [],
      ...extra
    };
    site.issues.set(key, issue);
    return issue;
  },
  callsTo(method: string, pathPattern: RegExp): FakeRequest[] {
    return httpCalls.filter((c) => c.method === method && pathPattern.test(c.path));
  },
  /** Every KVS key and Secret Store key with its serialized value. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of store) out[k] = JSON.stringify(v);
    for (const [k, v] of secrets) out[`secret:${k}`] = JSON.stringify(v);
    return out;
  }
};

export function actor(overrides: Partial<{ accountId: string; nowIso: string; projectKey: string | null }> = {}) {
  return { accountId: ACCOUNT_ID, nowIso: FIXED_NOW_ISO, projectKey: PROJECT_KEY, ...overrides };
}

/** Simple ADF document with one paragraph per string. */
export function adf(...paragraphs: string[]): unknown {
  return { type: 'doc', version: 1, content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })) };
}
