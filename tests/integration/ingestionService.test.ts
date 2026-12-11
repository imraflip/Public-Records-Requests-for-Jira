import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { FIXED_NOW_MS, actor, adf, forge } from './support/fakeForge';
import { type ActorContext, RELOAD_MESSAGE, createCase, toFailure } from '../../src/services/caseService';
import { ingestRecord, listConfluenceSpaces, rescanPii, searchConfluencePages } from '../../src/services/ingestionService';
import type { ResponsiveRecord } from '../../src/domain/types';

type Fn = (a: ActorContext, p: unknown) => Promise<unknown>;

async function run(fn: Fn, payload: unknown, who: ActorContext = actor()) {
  try {
    return { ok: true as const, data: (await fn(who, payload)) as any };
  } catch (e) {
    return toFailure(e);
  }
}

const later = (ms: number) => actor({ nowIso: new Date(FIXED_NOW_MS + ms).toISOString() });

async function newCase(issueKey = 'PRR-1'): Promise<number> {
  forge.addIssue(issueKey, 'Request');
  const res = await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey, requestTitle: 'Records about the bridge' });
  if (!res.ok) throw new Error(`createCase failed: ${res.errorCode}`);
  return res.data.revision as number;
}

function paste(rawText: string, title = 'Pasted memo') {
  return { type: 'STRUCTURED_PASTE', title, custodianLabel: 'Clerk office', rawText };
}

function storedRecords(): ResponsiveRecord[] {
  return [...forge.store.entries()].filter(([k]) => k.slice(0, 'prr:record:'.length) === 'prr:record:').map(([, v]) => v as ResponsiveRecord);
}

beforeEach(() => forge.reset());

describe('structured paste', () => {
  it('creates immutable P-01.. paragraphs, findings, and moves INTAKE to GATHERING', async () => {
    const rev = await newCase();
    const res = await run(ingestRecord as Fn, {
      issueKey: 'PRR-1',
      expectedCaseRevision: rev,
      source: paste('First block with SSN 412-55-8192.\n\nSecond block.\r\n\r\nThird block emails j.doe@city.example')
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.paragraphCount).toBe(3);
    expect(res.data.findingsCount).toBe(2);
    expect(res.data.view.case.status).toBe('GATHERING');
    expect(res.data.view.revision).toBe(rev + 1);
    const record = res.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.id)).toEqual(['P-01', 'P-02', 'P-03']);
    expect(record.sourceType).toBe('STRUCTURED_PASTE');
    expect(record.sourceRef).toMatch(/^paste:[0-9a-f]{16}$/);
    expect(record.custodianLabel).toBe('Clerk office');
    expect(res.data.view.findings.map((f: { piiType: string }) => f.piiType).sort()).toEqual(['EMAIL', 'SSN']);

    // Re-importing the same text later makes a new record and never rewrites the first one.
    const before = JSON.stringify(forge.store.get(`prr:record:PRR-1:${record.recordId}`));
    const again = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev + 1, source: paste('First block with SSN 412-55-8192.') }, later(1000));
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.data.recordId).not.toBe(record.recordId);
    expect(again.data.view.case.status).toBe('GATHERING');
    expect(JSON.stringify(forge.store.get(`prr:record:PRR-1:${record.recordId}`))).toBe(before);
    expect(storedRecords()).toHaveLength(2);
  });

  it('rejects a 102,401-byte paste with the size details and writes nothing', async () => {
    const rev = await newCase();
    forge.kvsCalls.writes = [];
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: paste('a'.repeat(102_401)) });
    expect(res).toMatchObject({ ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT', details: { actualBytes: 102_401, maxBytes: 102_400 } });
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('rejects oversized multi-byte UTF-8 paste immediately by byte length before hashing', async () => {
    const rev = await newCase();
    forge.kvsCalls.writes = [];
    // 'é' is 2 UTF-8 bytes: 51,201 chars = 102,402 bytes > 102,400.
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: paste('é'.repeat(51_201)) });
    expect(res).toMatchObject({ ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT', details: { actualBytes: 102_402, maxBytes: 102_400 } });
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('rejects whitespace-only text as EMPTY_RECORD', async () => {
    const rev = await newCase();
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: paste('  \n\n \t ') })).toMatchObject({
      ok: false,
      errorCode: 'EMPTY_RECORD'
    });
  });
});

describe('Jira issue thread', () => {
  it('turns summary, ADF description and comments into paragraphs with display-name prefixes only', async () => {
    const rev = await newCase();
    forge.addIssue('OPS-12', 'Crane permit dispute', {
      description: adf('Description paragraph one.', 'Description paragraph two.'),
      comments: [
        {
          id: '1',
          author: { displayName: 'Dana Clerk', emailAddress: 'dana@example.invalid', avatarUrls: { x: 'https://example.invalid/a.png' } },
          created: 'c1',
          body: adf('First comment line.', 'Second comment block.')
        },
        { id: '2', author: {}, created: 'c2', body: adf('Anonymous follow-up.') }
      ]
    });
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ISSUE_THREAD', sourceIssueKey: 'OPS-12' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const record = res.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => `${p.id} ${p.text}`)).toEqual([
      'P-01 Crane permit dispute',
      'P-02 Description paragraph one.',
      'P-03 Description paragraph two.',
      'P-04 [Comment by Dana Clerk] First comment line.',
      'P-05 Second comment block.',
      'P-06 [Comment by Unknown user] Anonymous follow-up.'
    ]);
    expect(record).toMatchObject({
      title: 'OPS-12: Crane permit dispute',
      sourceRef: 'OPS-12',
      sourceTitle: 'Crane permit dispute',
      sourceUrl: '/browse/OPS-12',
      custodianLabel: 'Jira issue OPS-12',
      sourceType: 'JIRA_ISSUE_THREAD'
    });
    const json = JSON.stringify(forge.store.get(`prr:record:PRR-1:${record.recordId}`));
    expect(json).not.toContain('avatar');
    expect(json).not.toContain('emailAddress');
    expect(json).not.toContain('example.invalid');
  });

  it('surfaces an inaccessible source issue without writing', async () => {
    const rev = await newCase();
    forge.kvsCalls.writes = [];
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ISSUE_THREAD', sourceIssueKey: 'HIDDEN-1' } });
    expect(res).toMatchObject({ ok: false, errorCode: 'ISSUE_NOT_ACCESSIBLE' });
    expect(forge.kvsCalls.writes).toEqual([]);
  });
});

describe('Confluence page', () => {
  const XHTML = [
    '<h2>Inspection &amp; Repair</h2>',
    '<p>Deck condition is <strong>fair</strong>.</p>',
    '<ul><li>Joint seals</li><li>Bearings</li></ul>',
    '<table><tbody><tr><th>Span</th><td>North</td></tr><tr><th>Rating</th><td>6</td></tr></tbody></table>',
    '<script>globalThis.__prrExecuted = true;</script>',
    '<p>Closing note.</p>'
  ].join('');

  it('strips storage XHTML into clean paragraphs and records provenance', async () => {
    const rev = await newCase();
    forge.site.pages.set('4242', { id: '4242', title: 'Bridge memo', spaceId: '9', storage: XHTML, webui: '/spaces/OPS/pages/4242/Bridge+memo' });
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'CONFLUENCE_PAGE', pageId: '4242' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const record = res.data.view.records[0] as ResponsiveRecord;
    const texts = record.paragraphs.map((p) => p.text);
    expect(texts[0]).toBe('Inspection & Repair');
    expect(texts).toContain('Deck condition is fair.');
    expect(texts).toContain('Joint seals');
    expect(texts).toContain('Bearings');
    expect(texts).toContain('Closing note.');
    expect(texts.some((t) => t.includes('Span') && t.includes('North'))).toBe(true);
    expect(texts.join('\n')).not.toMatch(/<[a-z/]/i);
    expect((globalThis as Record<string, unknown>).__prrExecuted).toBeUndefined();
    expect(record).toMatchObject({ sourceType: 'CONFLUENCE_PAGE', sourceRef: '4242', title: 'Bridge memo', sourceTitle: 'Bridge memo', sourceUrl: '/wiki/spaces/OPS/pages/4242/Bridge+memo' });
  });

  it('omits sourceUrl when webui is absolute', async () => {
    const rev = await newCase();
    forge.site.pages.set('5', { id: '5', title: 'Abs', spaceId: '9', storage: '<p>Body</p>', webui: '//evil.example.invalid/x' });
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'CONFLUENCE_PAGE', pageId: '5' } });
    expect(res.ok && (res.data.view.records[0] as ResponsiveRecord).sourceUrl).toBeUndefined();
  });

  it('rejects storage XHTML over 1 MiB as SOURCE_TOO_LARGE', async () => {
    const rev = await newCase();
    forge.site.pages.set('6', { id: '6', title: 'Huge', spaceId: '9', storage: '<p>' + 'x'.repeat(1_048_577) + '</p>', webui: null });
    forge.kvsCalls.writes = [];
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'CONFLUENCE_PAGE', pageId: '6' } })).toMatchObject({
      ok: false,
      errorCode: 'SOURCE_TOO_LARGE'
    });
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('reports CONFLUENCE_UNAVAILABLE when Confluence is missing while other sources keep working', async () => {
    const rev = await newCase();
    forge.httpFaults.confluenceThrows = true;
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'CONFLUENCE_PAGE', pageId: '7' } })).toMatchObject({
      ok: false,
      errorCode: 'CONFLUENCE_UNAVAILABLE'
    });
    expect(await run(listConfluenceSpaces as Fn, {})).toEqual({ ok: true, data: { available: false, items: [], nextCursor: null } });
    expect(await run(searchConfluencePages as Fn, { titleContains: 'memo' })).toEqual({ ok: true, data: { available: false, items: [], nextCursor: null } });
    const ok = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: paste('Still works.') });
    expect(ok.ok).toBe(true);
  });

  it('validates picker payloads', async () => {
    expect(await run(searchConfluencePages as Fn, { spaceId: 'abc' })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
  });
});

describe('concurrency and compensation', () => {
  it('rejects a stale revision with the reload message and writes nothing', async () => {
    const rev = await newCase();
    forge.kvsCalls.writes = [];
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev + 5, source: paste('Text') });
    expect(res).toMatchObject({ ok: false, errorCode: 'KVS_REVISION_CONFLICT', message: RELOAD_MESSAGE });
    expect(res.ok === false && res.message).toBe('This case changed since you loaded it. Reload the case and try again.');
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('deletes the record and findings keys when the case claim fails', async () => {
    const rev = await newCase();
    forge.kvsFaults.failSetKeys.add('prr:case:PRR-1');
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: paste('SSN 412-55-8192') });
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.errorCode).toBe('INTERNAL_ERROR');
    const leftovers = [...forge.store.keys()].filter((k) => /^prr:(record|findings):PRR-1:/.test(k));
    expect(leftovers).toEqual([]);
    expect((forge.store.get('prr:case:PRR-1') as { revision: number }).revision).toBe(rev);
  });

  it('rescanPii keeps resolved findings and claims the case revision once', async () => {
    const rev = await newCase();
    const ing = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: paste('Call (555) 234-8910 today.') });
    if (!ing.ok) throw new Error('ingest failed');
    const res = await run(rescanPii as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev + 1, recordId: ing.data.recordId });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.revision).toBe(rev + 2);
    expect(res.data.findings).toHaveLength(1);
    expect(await run(rescanPii as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev + 2, recordId: 'rec-missing' })).toMatchObject({
      ok: false,
      errorCode: 'RECORD_NOT_FOUND'
    });
  });
});
