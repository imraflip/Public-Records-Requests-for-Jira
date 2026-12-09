import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { forge, on } from './support/fakeForge';
import {
  cursorFromNextLink,
  detectConfluenceAvailability,
  getPageStorage,
  listSpaces,
  searchPages
} from '../../src/integrations/confluenceClient';

beforeEach(() => forge.reset());

describe('detectConfluenceAvailability', () => {
  it.each([
    [200, { available: true }],
    [401, { available: false, reason: 'UNAUTHORIZED' }],
    [403, { available: false, reason: 'FORBIDDEN' }],
    [404, { available: false, reason: 'NOT_FOUND' }],
    [500, { available: false, reason: 'ERROR' }]
  ])('maps HTTP %i', async (status, expected) => {
    forge.site.confluenceStatus = status;
    expect(await detectConfluenceAvailability()).toEqual(expected);
    expect(forge.callsTo('GET', /^\/wiki\/api\/v2\/spaces$/)[0]!.query.get('limit')).toBe('1');
  });

  it('maps a thrown product error to NOT_INSTALLED without throwing', async () => {
    forge.httpFaults.confluenceThrows = true;
    expect(await detectConfluenceAvailability()).toEqual({ available: false, reason: 'NOT_INSTALLED' });
  });
});

describe('listings degrade when Confluence is unavailable', () => {
  it.each([401, 403, 404])('returns available:false and no items on HTTP %i', async (status) => {
    forge.site.confluenceStatus = status;
    expect(await listSpaces()).toEqual({ available: false, items: [], nextCursor: null });
    expect(await searchPages({ titleContains: 'x' })).toEqual({ available: false, items: [], nextCursor: null });
  });

  it('returns available:false when the product is not installed', async () => {
    forge.httpFaults.confluenceThrows = true;
    expect(await listSpaces()).toEqual({ available: false, items: [], nextCursor: null });
    expect(await searchPages()).toEqual({ available: false, items: [], nextCursor: null });
  });

  it('surfaces a server error as CONFLUENCE_REQUEST_FAILED', async () => {
    forge.site.confluenceStatus = 500;
    await expect(listSpaces()).rejects.toMatchObject({ code: 'CONFLUENCE_REQUEST_FAILED', status: 500 });
  });
});

describe('listSpaces', () => {
  it('maps items and parses the next cursor from _links.next', async () => {
    on('confluence', 'GET', /^\/wiki\/api\/v2\/spaces$/, (req) => ({
      status: 200,
      body: {
        results: [{ id: 123, key: 'OPS', name: 'Operations', icon: { path: '/x.png' } }],
        _links: { next: `/wiki/api/v2/spaces?limit=50&cursor=abc%2Bdef${req.query.get('cursor') ?? ''}` }
      }
    }));
    const first = await listSpaces();
    expect(first).toEqual({ available: true, items: [{ id: '123', key: 'OPS', name: 'Operations' }], nextCursor: 'abc+def' });
    await listSpaces({ cursor: 'abc+def' });
    const calls = forge.callsTo('GET', /^\/wiki\/api\/v2\/spaces$/);
    expect(calls[1]!.query.get('cursor')).toBe('abc+def');
    expect(calls[1]!.query.get('limit')).toBe('50');
  });

  it('cursorFromNextLink handles absent and cursor-less links', () => {
    expect(cursorFromNextLink(undefined)).toBeNull();
    expect(cursorFromNextLink('/wiki/api/v2/spaces?limit=50')).toBeNull();
    expect(cursorFromNextLink('/wiki/api/v2/pages?cursor=zz#frag')).toBe('zz');
  });
});

describe('searchPages', () => {
  it('sends the v2 query and filters titles case-insensitively on the returned batch', async () => {
    forge.site.pages.set('1', { id: '1', title: 'Bridge Inspection Memo', spaceId: '9', storage: '', webui: null });
    forge.site.pages.set('2', { id: '2', title: 'Budget', spaceId: '9', storage: '', webui: null });
    const res = await searchPages({ spaceId: '9', titleContains: 'INSPECTION' });
    expect(res).toEqual({ available: true, items: [{ id: '1', title: 'Bridge Inspection Memo', spaceId: '9' }], nextCursor: null });
    const [call] = forge.callsTo('GET', /^\/wiki\/api\/v2\/pages$/);
    expect(Object.fromEntries(call!.query)).toEqual({ limit: '50', status: 'current', sort: '-modified-date', 'space-id': '9' });
  });
});

describe('getPageStorage', () => {
  it('returns the storage body and webui link', async () => {
    forge.site.pages.set('77', { id: '77', title: 'Memo', spaceId: '9', storage: '<p>Hello</p>', webui: '/spaces/OPS/pages/77' });
    expect(await getPageStorage('77')).toEqual({ id: '77', title: 'Memo', storageXhtml: '<p>Hello</p>', webui: '/spaces/OPS/pages/77' });
    expect(forge.callsTo('GET', /^\/wiki\/api\/v2\/pages\/77$/)[0]!.query.get('body-format')).toBe('storage');
  });

  it('maps not-installed to CONFLUENCE_UNAVAILABLE and 404/403 to CONFLUENCE_REQUEST_FAILED', async () => {
    forge.httpFaults.confluenceThrows = true;
    await expect(getPageStorage('77')).rejects.toMatchObject({ code: 'CONFLUENCE_UNAVAILABLE' });
    forge.httpFaults.confluenceThrows = false;
    await expect(getPageStorage('404')).rejects.toMatchObject({ code: 'CONFLUENCE_REQUEST_FAILED', status: 404 });
    forge.site.confluenceStatus = 403;
    await expect(getPageStorage('77')).rejects.toMatchObject({ code: 'CONFLUENCE_REQUEST_FAILED', status: 403 });
  });
});
