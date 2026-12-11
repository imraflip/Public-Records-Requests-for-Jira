/**
 * Optional Confluence client (Confluence REST v2, as the signed-in user).
 * Confluence is not required on the site: every read degrades to
 * `available: false` instead of failing when the product is missing or denied.
 */
import api, { route } from '@forge/api';
import { IntegrationError, asArray, asRecord, asString, readJson } from './jiraClient';

const ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });
const JSON_HEADERS = Object.freeze({ Accept: 'application/json', 'Content-Type': 'application/json' });
export const CONFLUENCE_PAGE_SIZE = 50;

export type ConfluenceAvailability =
  | { available: true }
  | { available: false; reason: 'NOT_INSTALLED' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'ERROR' };

export interface ConfluenceListing<T> {
  available: boolean;
  items: T[];
  nextCursor: string | null;
}

export interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
}

export interface ConfluencePageRef {
  id: string;
  title: string;
  spaceId: string;
}

export interface ConfluencePageStorage {
  id: string;
  title: string;
  storageXhtml: string;
  webui: string | null;
}

function unavailableReason(status: number): Exclude<ConfluenceAvailability, { available: true }>['reason'] {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  return 'ERROR';
}

export async function detectConfluenceAvailability(): Promise<ConfluenceAvailability> {
  try {
    const res = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=1`, { headers: ACCEPT_HEADERS });
    if (res.status === 200) return { available: true };
    return { available: false, reason: unavailableReason(res.status) };
  } catch {
    return { available: false, reason: 'NOT_INSTALLED' };
  }
}

/** The `cursor` query parameter of a v2 `_links.next` link, or null. */
export function cursorFromNextLink(next: unknown): string | null {
  if (typeof next !== 'string') return null;
  const q = next.indexOf('?');
  if (q === -1) return null;
  const hash = next.indexOf('#', q);
  const query = next.slice(q + 1, hash === -1 ? undefined : hash);
  const cursor = new URLSearchParams(query).get('cursor');
  return cursor !== null && cursor.length > 0 ? cursor : null;
}

function idString(v: unknown): string | null {
  return typeof v === 'number' ? String(v) : asString(v);
}

/** Missing product, 401/403/404 → null (unavailable). Other failures throw. */
async function listingBody(request: () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>): Promise<Record<string, unknown> | null> {
  let res;
  try {
    res = await request();
  } catch {
    return null;
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) return null;
  if (!res.ok) {
    throw new IntegrationError('CONFLUENCE_REQUEST_FAILED', `Confluence request failed (HTTP ${res.status}).`, res.status);
  }
  return asRecord(await readJson(res)) ?? {};
}

export async function listSpaces(input: { cursor?: string } = {}): Promise<ConfluenceListing<ConfluenceSpace>> {
  const params = new URLSearchParams({ limit: String(CONFLUENCE_PAGE_SIZE) });
  if (input.cursor !== undefined) params.set('cursor', input.cursor);
  const body = await listingBody(() => api.asUser().requestConfluence(route`/wiki/api/v2/spaces?${params}`, { headers: ACCEPT_HEADERS }));
  if (body === null) return { available: false, items: [], nextCursor: null };
  const items: ConfluenceSpace[] = [];
  for (const raw of asArray(body.results) ?? []) {
    const s = asRecord(raw);
    const id = idString(s?.id);
    if (s === null || id === null) continue;
    items.push({ id, key: asString(s.key) ?? '', name: asString(s.name) ?? '' });
  }
  return { available: true, items, nextCursor: cursorFromNextLink(asRecord(body._links)?.next) };
}

export async function searchPages(
  input: { spaceId?: string; titleContains?: string; cursor?: string } = {}
): Promise<ConfluenceListing<ConfluencePageRef>> {
  const params = new URLSearchParams({ limit: String(CONFLUENCE_PAGE_SIZE), status: 'current', sort: '-modified-date' });
  if (input.spaceId !== undefined) params.set('space-id', input.spaceId);
  if (input.cursor !== undefined) params.set('cursor', input.cursor);
  const body = await listingBody(() => api.asUser().requestConfluence(route`/wiki/api/v2/pages?${params}`, { headers: ACCEPT_HEADERS }));
  if (body === null) return { available: false, items: [], nextCursor: null };
  const needle = input.titleContains?.trim().toLowerCase() ?? '';
  const items: ConfluencePageRef[] = [];
  for (const raw of asArray(body.results) ?? []) {
    const p = asRecord(raw);
    const id = idString(p?.id);
    if (p === null || id === null) continue;
    const title = asString(p.title) ?? '';
    if (needle.length > 0 && !title.toLowerCase().includes(needle)) continue;
    items.push({ id, title, spaceId: idString(p.spaceId) ?? '' });
  }
  return { available: true, items, nextCursor: cursorFromNextLink(asRecord(body._links)?.next) };
}

export async function getPageStorage(pageId: string): Promise<ConfluencePageStorage> {
  let res;
  try {
    res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`, { headers: ACCEPT_HEADERS });
  } catch {
    throw new IntegrationError('CONFLUENCE_UNAVAILABLE', 'Confluence is not connected on this site.', null);
  }
  if (res.status === 401) {
    throw new IntegrationError('CONFLUENCE_UNAVAILABLE', 'Confluence is not connected on this site.', res.status);
  }
  if (!res.ok) {
    throw new IntegrationError('CONFLUENCE_REQUEST_FAILED', `The Confluence page could not be read (HTTP ${res.status}).`, res.status);
  }
  const body = asRecord(await readJson(res));
  return {
    id: idString(body?.id) ?? pageId,
    title: asString(body?.title) ?? '',
    storageXhtml: asString(asRecord(asRecord(body?.body)?.storage)?.value) ?? '',
    webui: asString(asRecord(body?._links)?.webui)
  };
}

/**
 * Creates a current page in storage representation as the signed-in user.
 * Any failure (missing product, denied, rejected body) raises an IntegrationError
 * so callers can fall back without crashing.
 */
export async function createStoragePage(input: { spaceId: string; title: string; storageXhtml: string }): Promise<{ id: string; url: string | null }> {
  let res;
  try {
    res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        spaceId: input.spaceId,
        status: 'current',
        title: input.title,
        body: { representation: 'storage', value: input.storageXhtml }
      })
    });
  } catch {
    throw new IntegrationError('CONFLUENCE_UNAVAILABLE', 'Confluence is not connected on this site.', null);
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new IntegrationError('CONFLUENCE_UNAVAILABLE', 'You cannot create pages in that Confluence space.', res.status);
  }
  if (!res.ok) {
    throw new IntegrationError('CONFLUENCE_REQUEST_FAILED', `Confluence could not create the page (HTTP ${res.status}).`, res.status);
  }
  const body = asRecord(await readJson(res));
  const id = idString(body?.id);
  if (id === null || id.length === 0) {
    throw new IntegrationError('CONFLUENCE_REQUEST_FAILED', 'Confluence did not return the new page.', res.status);
  }
  const links = asRecord(body?._links);
  const base = asString(links?.base);
  const webui = asString(links?.webui);
  return { id, url: pageUrl(base, webui) };
}

/** Joins Confluence's own base and path links, accepting only an https base and a single-slash path. */
function pageUrl(base: string | null, webui: string | null): string | null {
  if (base === null || webui === null) return null;
  if (base.slice(0, 8) !== 'https://' || webui.slice(0, 1) !== '/' || webui.slice(0, 2) === '//') return null;
  return base.replace(/\/+$/, '') + webui;
}
