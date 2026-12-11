import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { ACCOUNT_ID, actor, forge, kvsModule } from './support/fakeForge';
import {
  type ActorContext,
  createCase,
  createManualRedaction,
  executeIssueTransition,
  resolvePiiFinding,
  toFailure,
  transitionCaseStatus
} from '../../src/services/caseService';
import { ingestRecord } from '../../src/services/ingestionService';
import { seedRealisticDemo } from '../../src/services/demoSeeder';
import {
  buildDocumentInput,
  finalizeRelease,
  getReleasePacket,
  syncCaseClosure,
  verifyReceiptIntegrity
} from '../../src/services/releaseService';
import { buildConfluenceStorageBody, buildJiraCommentAdf, escapeHtml, recordSourceLine } from '../../src/domain/releaseDocuments';
import { makeEmlWithFiles } from '../fixtures/fileFixtures';
import { loadCaseBundle } from '../../src/storage/kvsRepository';
import type { PrrCase, ReleaseReceipt, ResponsiveRecord, VersionedList, RedactionItem, PiiFinding } from '../../src/domain/types';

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
const SPACE_ID = '5001';
const SSN = '412-55-8192';
const EMAIL = 'dana.whitfield@cityworks.example';
const PHONE = '(555) 419-7721';
const ACCOUNT = '7731-2208-5519';
const B5_QUOTE = 'recommends closing the north span early';
const RECORD_TEXT = [
  `Inspector Dana Whitfield, SSN ${SSN}, filed the bridge report.`,
  `Contact the inspector at ${EMAIL} or ${PHONE} during business hours.`,
  `Retainage payments are deposited to Account #: ${ACCOUNT} at the treasury.`,
  `The deliberative draft ${B5_QUOTE} for repairs.`,
  'The council approved the plan in open session.'
].join('\n\n');
const RATIONALE = 'Protected personal identifier of a private individual.';
const B5_RATIONALE = 'Predecisional deliberative recommendation still under internal review.';

const digits = (s: string): string => s.replace(/\D/g, '');

async function readyCase(opts: { requestTitle?: string; recordTitle?: string; issueKey?: string; source?: Record<string, unknown> } = {}): Promise<{ rev: number; recordId: string }> {
  const issueKey = opts.issueKey ?? KEY;
  forge.addIssue(issueKey, 'Request');
  const created = data(
    await run(createCase as Fn, {
      mode: 'EXISTING_ISSUE',
      issueKey,
      requestTitle: opts.requestTitle ?? 'Bridge inspection records',
      requesterLabel: 'Pat Requester'
    })
  );
  const ing = data(
    await run(ingestRecord as Fn, {
      issueKey,
      expectedCaseRevision: created.revision,
      source: opts.source ?? { type: 'STRUCTURED_PASTE', title: opts.recordTitle ?? 'Inspection memo', rawText: RECORD_TEXT }
    })
  );
  let view = ing.view;
  for (const f of view.findings.filter((x: PiiFinding) => x.status === 'DETECTED')) {
    view = data(
      await run(resolvePiiFinding as Fn, {
        issueKey,
        expectedCaseRevision: view.revision,
        recordId: ing.recordId,
        findingId: f.id,
        action: 'CONVERT',
        rationale: RATIONALE
      })
    );
  }
  view = data(
    await run(createManualRedaction as Fn, {
      issueKey,
      expectedCaseRevision: view.revision,
      recordId: ing.recordId,
      paragraphId: 'P-04',
      exactQuote: B5_QUOTE,
      exemptionCode: 'b(5)',
      rationale: B5_RATIONALE
    })
  );
  view = data(await run(transitionCaseStatus as Fn, { issueKey, expectedCaseRevision: view.revision, to: 'REVIEWING' }));
  view = data(await run(transitionCaseStatus as Fn, { issueKey, expectedCaseRevision: view.revision, to: 'READY_FOR_RELEASE' }));
  return { rev: view.revision, recordId: ing.recordId };
}

function finalize(rev: number | undefined, delivery: Record<string, unknown> = { channel: 'CONFLUENCE_PAGE', spaceId: SPACE_ID }, issueKey = KEY) {
  return run(finalizeRelease as Fn, rev === undefined ? { issueKey, delivery } : { issueKey, expectedCaseRevision: rev, delivery });
}

const pagePosts = () => forge.callsTo('POST', /^\/wiki\/api\/v2\/pages$/);
const commentPosts = () => forge.callsTo('POST', /\/comment$/);
const storedCase = (k = KEY) => forge.store.get(`prr:case:${k}`) as PrrCase;
const storedReceipt = (k = KEY) => forge.store.get(`prr:receipt:${k}`) as ReleaseReceipt | undefined;
const precedentValues = () =>
  Object.fromEntries([...forge.store.entries()].filter(([k]) => k.slice(0, 14) === 'prr:precedent:').map(([k, v]) => [k, JSON.stringify(v)]));
const upheldQuotes = (): string[] =>
  [...forge.store.entries()]
    .filter(([k]) => k.slice(0, 15) === 'prr:redactions:')
    .flatMap(([, v]) => (v as VersionedList<RedactionItem>).items)
    .filter((r) => r.humanDecision === 'UPHELD')
    .map((r) => r.exactQuote);

beforeEach(() => {
  forge.reset();
  forge.site.spaces = [{ id: SPACE_ID, key: 'REL', name: 'Releases' }];
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('finalizeRelease: seal, index, deliver', () => {
  it('seals atomically, indexes precedents, publishes a storage page and records the delivery', async () => {
    const { rev } = await readyCase();
    const transact = vi.spyOn(kvsModule.kvs, 'transact');
    const res = data(await finalize(rev));

    expect(transact).toHaveBeenCalledTimes(1);
    expect(storedCase().status).toBe('RELEASED');
    expect(storedReceipt()).toBeDefined();
    expect(res.sealed).toBe('NEWLY_SEALED');
    expect(res.view.case.status).toBe('RELEASED');
    expect(res.precedentsIndexed).toBeGreaterThan(0);
    const precedents = Object.values(precedentValues()).flatMap((v) => JSON.parse(v) as Array<{ caseKey: string }>);
    expect(precedents.filter((p) => p.caseKey === KEY)).toHaveLength(res.precedentsIndexed);

    const posts = pagePosts();
    expect(posts).toHaveLength(1);
    const body = posts[0]!.body as { spaceId: string; status: string; title: string; body: { representation: string } };
    expect(body).toMatchObject({ spaceId: SPACE_ID, status: 'current', body: { representation: 'storage' } });
    expect(body.title).toBe(`PRR ${KEY} Release Package · ${storedReceipt()!.sha256.slice(0, 12)}`);

    expect(res.delivery).toMatchObject({
      channel: 'CONFLUENCE_PAGE',
      ref: '9001',
      url: `https://example.invalid/wiki/spaces/${SPACE_ID}/pages/9001`,
      deliveredBy: ACCOUNT_ID,
      fallbackReason: null
    });
    expect(res.deliveryError).toBeNull();
    expect(storedReceipt()!.delivery).toEqual(res.delivery);
    expect(storedReceipt()!.deliveryClaim).toBeUndefined();
    expect(res.view.receipt.delivery).toEqual(res.delivery);
    expect(commentPosts()).toHaveLength(0);

    const verified = data(await run(verifyReceiptIntegrity as Fn, { issueKey: KEY }));
    expect(verified.verification).toMatchObject({ valid: true, storedPayloadIntact: true, stateMatchesReceipt: true });
    expect(verified.gates.passed).toBe(true);
  });

  it('falls back to a Jira comment when Confluence is unavailable', async () => {
    const { rev } = await readyCase();
    forge.site.confluenceStatus = 401;
    const res = data(await finalize(rev));
    expect(res.delivery).toMatchObject({ channel: 'JIRA_COMMENT_FALLBACK', ref: '1', url: null, fallbackReason: 'CONFLUENCE_UNAVAILABLE' });
    expect(pagePosts()).toHaveLength(0);
    expect(forge.site.issues.get(KEY)!.comments).toHaveLength(1);
  });

  it('falls back when Confluence is not installed at all', async () => {
    const { rev } = await readyCase();
    forge.httpFaults.confluenceThrows = true;
    const res = data(await finalize(rev));
    expect(res.delivery).toMatchObject({ channel: 'JIRA_COMMENT_FALLBACK', fallbackReason: 'CONFLUENCE_UNAVAILABLE' });
  });

  it('falls back with CONFLUENCE_PUBLISH_FAILED when the page POST is refused', async () => {
    const { rev } = await readyCase();
    forge.site.pageCreateStatus = 404;
    const res = data(await finalize(rev));
    expect(pagePosts()).toHaveLength(1);
    expect(res.delivery).toMatchObject({ channel: 'JIRA_COMMENT_FALLBACK', fallbackReason: 'CONFLUENCE_PUBLISH_FAILED' });
  });

  it('posts the comment directly when the officer picks Jira', async () => {
    const { rev } = await readyCase();
    const res = data(await finalize(rev, { channel: 'JIRA_COMMENT' }));
    expect(res.delivery).toMatchObject({ channel: 'JIRA_COMMENT_FALLBACK', fallbackReason: 'OFFICER_SELECTED_JIRA' });
    expect(forge.callsTo('GET', /^\/wiki\/api\/v2\/spaces$/)).toHaveLength(0);
    expect(pagePosts()).toHaveLength(0);
  });

  it('keeps the case sealed when every channel fails, then delivers exactly once on retry', async () => {
    const { rev } = await readyCase();
    forge.site.pageCreateStatus = 500;
    forge.site.commentStatus = 500;
    const failed = data(await finalize(rev));
    expect(failed.sealed).toBe('NEWLY_SEALED');
    expect(failed.delivery).toBeNull();
    expect(failed.deliveryError).toMatchObject({ errorCode: 'JIRA_REQUEST_FAILED' });
    expect(storedCase().status).toBe('RELEASED');
    expect(storedReceipt()!.delivery).toBeUndefined();
    expect(storedReceipt()!.deliveryClaim).toBeUndefined();

    forge.site.pageCreateStatus = 200;
    forge.site.commentStatus = 201;
    const retried = data(await finalize(undefined));
    expect(retried.sealed).toBe('ALREADY_SEALED');
    expect(retried.delivery).toMatchObject({ channel: 'CONFLUENCE_PAGE' });
    expect(pagePosts()).toHaveLength(2);

    const again = data(await finalize(rev));
    expect(again.delivery).toEqual(retried.delivery);
    expect(pagePosts()).toHaveLength(2);
  });

  it('lets only one of two concurrent retries publish', async () => {
    const { rev } = await readyCase();
    forge.site.pageCreateStatus = 500;
    forge.site.commentStatus = 500;
    data(await finalize(rev));
    forge.site.pageCreateStatus = 200;
    forge.site.commentStatus = 201;
    const before = pagePosts().length;

    const [a, b] = await Promise.all([finalize(undefined), finalize(undefined)]);
    expect(pagePosts().length - before).toBe(1);
    const outcomes = [data(a), data(b)];
    expect(outcomes.filter((o) => o.delivery !== null)).toHaveLength(1);
    expect(outcomes.filter((o) => o.deliveryError?.errorCode === 'DELIVERY_IN_PROGRESS')).toHaveLength(1);
    expect(data(await finalize(undefined)).delivery).toMatchObject({ channel: 'CONFLUENCE_PAGE' });
    expect(pagePosts().length - before).toBe(1);
  });

  it('builds the deliverables once on a fresh seal, looking up display names once', async () => {
    const { rev } = await readyCase();
    const lookupsBefore = forge.callsTo('GET', /^\/rest\/api\/3\/user$/).length;
    data(await finalize(rev));
    expect(forge.callsTo('GET', /^\/rest\/api\/3\/user$/).length - lookupsBefore).toBe(1);
  });

  it('records no page link unless Confluence returns an https base and a single-slash path', async () => {
    const cases: Array<{ base: string; webui: string | null; issueKey: string }> = [
      { base: 'http://example.invalid/wiki', webui: null, issueKey: 'PRR-11' },
      { base: 'https://example.invalid/wiki', webui: '//elsewhere.invalid/x', issueKey: 'PRR-12' },
      { base: 'https://example.invalid/wiki', webui: 'spaces/x', issueKey: 'PRR-13' }
    ];
    for (const c of cases) {
      forge.site.pageCreateLinks = { base: c.base, webui: c.webui };
      const { rev } = await readyCase({ issueKey: c.issueKey });
      const res = data(await finalize(rev, { channel: 'CONFLUENCE_PAGE', spaceId: SPACE_ID }, c.issueKey));
      expect(res.delivery).toMatchObject({ channel: 'CONFLUENCE_PAGE', url: null });
    }
  });

  it('treats a delivery claim stamped slightly ahead by another clock as in progress', async () => {
    const { rev } = await readyCase();
    forge.site.pageCreateStatus = 500;
    forge.site.commentStatus = 500;
    data(await finalize(rev));
    forge.site.pageCreateStatus = 200;
    forge.site.commentStatus = 201;
    const ahead = new Date(Date.parse(actor().nowIso) + 5_000).toISOString();
    forge.store.set(`prr:receipt:${KEY}`, { ...storedReceipt()!, deliveryClaim: { by: 'other-account', at: ahead, token: 'other-token' } });
    const before = pagePosts().length;

    const res = data(await finalize(undefined));
    expect(res.delivery).toBeNull();
    expect(res.deliveryError).toMatchObject({ errorCode: 'DELIVERY_IN_PROGRESS' });
    expect(pagePosts().length - before).toBe(0);
  });

  it('is idempotent on a sealed case: no new receipt write, byte-identical precedents, no second delivery', async () => {
    const { rev } = await readyCase();
    data(await finalize(rev));
    const precedentsBefore = precedentValues();
    const receiptBefore = JSON.stringify(storedReceipt());
    forge.kvsCalls.writes = [];

    const res = data(await finalize(rev));
    expect(res.sealed).toBe('ALREADY_SEALED');
    expect(forge.kvsCalls.writes.filter((k) => k === `prr:receipt:${KEY}` || k === `prr:case:${KEY}`)).toEqual([]);
    expect(JSON.stringify(storedReceipt())).toBe(receiptBefore);
    expect(precedentValues()).toEqual(precedentsBefore);
    expect(pagePosts()).toHaveLength(1);
    expect(commentPosts()).toHaveLength(0);
  });
});

describe('attachment records in the release bundle', () => {
  it('names the file and the email it came from in the packet and the Confluence package', async () => {
    const eml = makeEmlWithFiles({ from: 'a@x.example', to: 'b@x.example', subject: 'Memo', date: 'Mon, 2 Feb 2026 09:00:00 +0000' }, 'Memo attached.', [
      { filename: 'inspection-memo.txt', mimeType: 'text/plain', data: new TextEncoder().encode(RECORD_TEXT) }
    ]);
    forge.addIssue('OPS-7', 'Custodian').attachments = [{ id: '951', filename: 'bridge-claim.eml', mimeType: 'message/rfc822', content: eml }];
    const { rev } = await readyCase({ source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '951', nestedIndex: 0 } });
    data(await finalize(rev));
    const html = data(await run(getReleasePacket as Fn, { issueKey: KEY })).html as string;
    expect(html).toContain('Record 1: inspection-memo.txt</h3>');
    expect(html).toContain('Jira attachment: bridge-claim.eml, file inspection-memo.txt · 5 paragraphs');
    const page = (pagePosts()[0]!.body as { body: { value: string } }).body.value;
    expect(page).toContain('<h3>inspection-memo.txt</h3><p><em>Jira attachment: bridge-claim.eml, file inspection-memo.txt</em></p>');
    for (const q of upheldQuotes()) expect(html).not.toContain(q);
  });

  it('adds the part number for a record that is one part of a long file', () => {
    expect(recordSourceLine({ sourceType: 'JIRA_ATTACHMENT', attachment: { filename: 'Contract.pdf' }, part: { index: 2, total: 3 } })).toBe('Jira attachment: Contract.pdf · part 2 of 3');
    expect(recordSourceLine({ sourceType: 'EMAIL_PASTE', part: { index: 1, total: 2 } })).toBe('Email thread · part 1 of 2');
    expect(recordSourceLine({ sourceType: 'STRUCTURED_PASTE' })).toBe('Submitted document');
  });
});

describe('finalizeRelease guards', () => {
  it('requires READY_FOR_RELEASE', async () => {
    forge.addIssue(KEY, 'Request');
    const created = data(await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey: KEY, requestTitle: 'Bridge records' }));
    expect(await finalize(created.revision)).toMatchObject({ ok: false, errorCode: 'CASE_NOT_READY_FOR_RELEASE' });
    expect(storedReceipt()).toBeUndefined();
  });

  it('rejects a stale revision', async () => {
    const { rev } = await readyCase();
    expect(await finalize(rev - 1)).toMatchObject({ ok: false, errorCode: 'KVS_REVISION_CONFLICT' });
    expect(storedReceipt()).toBeUndefined();
  });

  it('refuses a viewer without edit permission before writing anything', async () => {
    const { rev } = await readyCase();
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    const snapshot = forge.snapshot();
    expect(await finalize(rev)).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.snapshot()).toEqual(snapshot);
    expect(pagePosts()).toHaveLength(0);
  });

  it('refuses when a pre-release gate fails', async () => {
    const { rev, recordId } = await readyCase();
    const key = `prr:findings:${KEY}:${recordId}`;
    const list = forge.store.get(key) as VersionedList<PiiFinding>;
    forge.store.set(key, { ...list, items: list.items.map((f, i) => (i === 0 ? { ...f, status: 'DETECTED' } : f)) });
    const snapshot = forge.snapshot();
    expect(await finalize(rev)).toMatchObject({ ok: false, errorCode: 'GATES_NOT_SATISFIED', details: { failingGates: ['PII_RADAR_RESOLVED'] } });
    expect(forge.snapshot()).toEqual(snapshot);
  });

  it('refuses with REDACTED_OUTPUT_LEAK when a record title repeats an upheld quote, writing nothing and echoing no quote', async () => {
    const { rev } = await readyCase({ recordTitle: `Memo about ${SSN}` });
    const snapshot = forge.snapshot();
    const res = await finalize(rev);
    expect(res).toMatchObject({ ok: false, errorCode: 'REDACTED_OUTPUT_LEAK' });
    if (res.ok) throw new Error('unreachable');
    expect(res.details).toEqual({ occurrences: [expect.objectContaining({ paragraphId: 'TITLE' })] });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(SSN);
    expect(serialized).not.toContain(digits(SSN));
    expect(forge.snapshot()).toEqual(snapshot);
    expect(pagePosts()).toHaveLength(0);
  });

  it('refuses with REDACTED_OUTPUT_LEAK when the request title repeats an upheld quote', async () => {
    const { rev } = await readyCase({ requestTitle: `Records naming ${EMAIL}` });
    const snapshot = forge.snapshot();
    const res = await finalize(rev);
    expect(res).toMatchObject({ ok: false, errorCode: 'REDACTED_OUTPUT_LEAK' });
    expect(JSON.stringify(res)).not.toContain(EMAIL);
    expect(forge.snapshot()).toEqual(snapshot);
  });
});

describe('deliverables never carry withheld text', () => {
  it('keeps every upheld quote out of the packet, the storage body and the ADF comment', async () => {
    const { rev } = await readyCase();
    data(await finalize(rev, { channel: 'JIRA_COMMENT' }));
    const packet = data(await run(getReleasePacket as Fn, { issueKey: KEY }));
    const adfComment = JSON.stringify(forge.site.issues.get(KEY)!.comments[0]!.body);
    const loaded = (await loadCaseBundle(KEY))!;
    const input = buildDocumentInput(loaded.bundle, loaded.bundle.receipt!, {});
    const storage = buildConfluenceStorageBody(input);
    const adfBuilt = JSON.stringify(buildJiraCommentAdf(input));

    const quotes = upheldQuotes();
    expect(quotes).toEqual(expect.arrayContaining([SSN, EMAIL, PHONE, ACCOUNT, B5_QUOTE]));
    for (const artifact of [packet.html as string, storage, adfComment, adfBuilt]) {
      for (const q of quotes) {
        expect(artifact).not.toContain(q);
        expect(artifact).not.toContain(escapeHtml(q));
        if (digits(q).length >= 4) expect(artifact).not.toContain(digits(q));
      }
      for (const m of artifact.match(/\d{3}-\d{2}-\d{4}/g) ?? []) expect(quotes).not.toContain(m);
      for (const m of artifact.match(/@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []) expect(EMAIL).not.toContain(m);
    }
    expect(storage).toContain('<code>[REDACTED - b(6)]</code>');
    expect(adfComment).toContain('Vaughn-Style Exemption Log');
    expect(adfComment).not.toContain('council approved');
  });

  it('builds a self-contained, print-ready packet with both appendices', async () => {
    const { rev } = await readyCase();
    data(await finalize(rev));
    const packet = data(await run(getReleasePacket as Fn, { issueKey: KEY }));
    const receipt = storedReceipt()!;
    const html = packet.html as string;

    expect(packet.fileName).toBe(`PRR-${KEY}-Release-Packet.html`);
    expect(packet.sha256).toBe(receipt.sha256);
    expect(packet.byteLength).toBe(Buffer.byteLength(html, 'utf8'));
    expect(html.slice(0, 15)).toBe('<!DOCTYPE html>');
    for (const needle of [
      'print-color-adjust: exact',
      '-webkit-print-color-adjust: exact',
      '[REDACTED - b(6)]',
      '[REDACTED - b(5)]',
      'P-01',
      'Appendix A',
      'Appendix B',
      'class="no-print"',
      'onclick="window.print()"',
      '@page { size: letter; margin: 0.75in; }',
      'canonicalization: prr-canonical-json-v1',
      'HMAC-SHA-256 keyed with a secret held by the agency',
      'The council approved the plan in open session.',
      'PRR Public Records Office',
      receipt.sha256,
      escapeHtml(receipt.canonicalJson)
    ]) {
      expect(html).toContain(needle);
    }
    for (const banned of [/<script\b/i, /<link\b/i, /@import/i, /url\(/i, /\ssrc\s*=/i, /<img\b/i, /<iframe\b/i]) {
      expect(html).not.toMatch(banned);
    }
    expect(html.indexOf('Appendix A')).toBeLessThan(html.indexOf('Appendix B'));
  });

  it('escapes HTML in case text', async () => {
    const { rev } = await readyCase({ requestTitle: '<img src=x onerror=alert(1)> & "records"' });
    data(await finalize(rev));
    const html = data(await run(getReleasePacket as Fn, { issueKey: KEY })).html as string;
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;records&quot;');
    expect(html).not.toMatch(/<img\b/i);
    const page = [...forge.site.pages.values()][0]!;
    expect(page.storage).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(page.storage).not.toMatch(/<img\b/i);
  });

  it('serves the packet only for sealed cases and only to editors', async () => {
    const { rev } = await readyCase();
    expect(await run(getReleasePacket as Fn, { issueKey: KEY })).toMatchObject({ ok: false, errorCode: 'CASE_NOT_SEALED' });
    data(await finalize(rev));
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    expect(await run(getReleasePacket as Fn, { issueKey: KEY })).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(data(await run(verifyReceiptIntegrity as Fn, { issueKey: KEY })).verification.valid).toBe(true);
  });
});

describe('tamper detection', () => {
  async function sealed(): Promise<{ recordId: string }> {
    const { rev, recordId } = await readyCase();
    data(await finalize(rev));
    return { recordId };
  }

  async function verification() {
    return data(await run(verifyReceiptIntegrity as Fn, { issueKey: KEY }));
  }

  function mutate<T>(key: string, change: (v: T) => T): () => void {
    const original = JSON.stringify(forge.store.get(key));
    forge.store.set(key, change(JSON.parse(original) as T));
    return () => forge.store.set(key, JSON.parse(original));
  }

  it('detects an edited paragraph, moved redaction offsets and a rewritten payload, and recovers on restore', async () => {
    const { recordId } = await sealed();
    expect((await verification()).verification.valid).toBe(true);

    const tampers: Array<{ restore: () => void; flag: 'stateMatchesReceipt' | 'storedPayloadIntact' }> = [
      {
        restore: mutate<ResponsiveRecord>(`prr:record:${KEY}:${recordId}`, (r) => {
          r.paragraphs[4]!.text = 'The council rejected the plan in open session.';
          return r;
        }),
        flag: 'stateMatchesReceipt'
      }
    ];
    for (const t of tampers) {
      const v = await verification();
      expect(v.verification).toMatchObject({ valid: false, [t.flag]: false });
      expect(v.gates.gates.find((g: { id: string }) => g.id === 'RECEIPT_SEALED_AND_VALID').passed).toBe(false);
      expect(await run(getReleasePacket as Fn, { issueKey: KEY })).toMatchObject({ ok: false, errorCode: 'RECEIPT_INTEGRITY_FAILED' });
      t.restore();
      expect((await verification()).verification.valid).toBe(true);
    }

    const restoreOffsets = mutate<VersionedList<RedactionItem>>(`prr:redactions:${KEY}:${recordId}`, (list) => {
      const target = list.items.find((r) => r.humanDecision === 'UPHELD')!;
      target.startOffset += 1;
      return list;
    });
    expect((await verification()).verification).toMatchObject({ valid: false, stateMatchesReceipt: false, storedPayloadIntact: true });
    restoreOffsets();
    expect((await verification()).verification.valid).toBe(true);

    const restorePayload = mutate<ReleaseReceipt>(`prr:receipt:${KEY}`, (r) => {
      r.payload.officerAccountId = 'acct-impostor';
      return r;
    });
    const v = await verification();
    expect(v.verification).toMatchObject({ valid: false, storedPayloadIntact: false });
    expect(v.gates.passed).toBe(false);
    restorePayload();
    expect((await verification()).verification.valid).toBe(true);
  });

  it('refuses to index or deliver from a tampered sealed case', async () => {
    const { rev, recordId } = await readyCase();
    forge.site.pageCreateStatus = 500;
    forge.site.commentStatus = 500;
    data(await finalize(rev));
    forge.site.pageCreateStatus = 200;
    forge.site.commentStatus = 201;
    const key = `prr:redactions:${KEY}:${recordId}`;
    const list = forge.store.get(key) as VersionedList<RedactionItem>;
    forge.store.set(key, { ...list, items: list.items.map((r) => (r.exemptionCode === 'b(5)' ? { ...r, humanDecision: 'REJECTED' } : r)) });
    const posts = pagePosts().length;
    const res = data(await finalize(undefined));
    expect(res).toMatchObject({ sealed: 'ALREADY_SEALED', delivery: null, precedentsIndexed: 0, deliveryError: { errorCode: 'RECEIPT_INTEGRITY_FAILED' } });
    expect(pagePosts()).toHaveLength(posts);
    expect(commentPosts()).toHaveLength(1);
  });
});

describe('RELEASED -> CLOSED sync', () => {
  beforeEach(() => {
    forge.site.transitions = [
      { id: '21', name: 'Start review', to: { name: 'In Review', statusCategory: { key: 'indeterminate' } } },
      { id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }
    ];
  });

  it('closes a released case once its issue is done, keeping the receipt valid', async () => {
    const { rev } = await readyCase();
    data(await finalize(rev));
    expect(data(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '21' }))).toEqual({ executed: true, caseStatus: 'RELEASED', gateAttachment: 'NOT_SEEN' });
    expect(storedCase().status).toBe('RELEASED');

    const receiptBefore = JSON.stringify(storedReceipt());
    expect(data(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '31' }))).toEqual({ executed: true, caseStatus: 'CLOSED', gateAttachment: 'NOT_SEEN' });
    expect(storedCase()).toMatchObject({ status: 'CLOSED', closedAt: actor().nowIso });
    expect(JSON.stringify(storedReceipt())).toBe(receiptBefore);
    expect(data(await run(verifyReceiptIntegrity as Fn, { issueKey: KEY })).verification.valid).toBe(true);
    expect(data(await run(syncCaseClosure as Fn, { issueKey: KEY }))).toEqual({ status: 'CLOSED', changed: false, gateAttachment: 'NOT_SEEN' });
    // A sealed, closed case still resumes delivery without re-sealing.
    expect(data(await finalize(undefined)).sealed).toBe('ALREADY_SEALED');
  });

  it('syncs on demand and is a no-op before release', async () => {
    const { rev } = await readyCase();
    expect(data(await run(syncCaseClosure as Fn, { issueKey: KEY }))).toEqual({ status: 'READY_FOR_RELEASE', changed: false, gateAttachment: 'NOT_SEEN' });
    // Done in Jira while the gates still block: the validator is not on that transition.
    forge.site.issues.get(KEY)!.statusCategory = 'done';
    expect(data(await run(syncCaseClosure as Fn, { issueKey: KEY }))).toEqual({ status: 'READY_FOR_RELEASE', changed: false, gateAttachment: 'MISSING' });
    expect(JSON.parse(forge.snapshot()['prr:gate-missing:PRR']!)).toEqual({ detectedAt: actor().nowIso, issueKey: KEY });
    data(await finalize(rev));
    expect(data(await run(syncCaseClosure as Fn, { issueKey: KEY }))).toEqual({ status: 'CLOSED', changed: true, gateAttachment: 'MISSING' });
  });

  it('never fails a transition because the sync failed', async () => {
    const { rev } = await readyCase();
    data(await finalize(rev));
    forge.kvsFaults.failSetKeys.add(`prr:case:${KEY}`);
    expect(data(await run(executeIssueTransition as Fn, { issueKey: KEY, transitionId: '31' }))).toEqual({ executed: true, caseStatus: 'RELEASED', gateAttachment: 'NOT_SEEN' });
  });
});

describe('demo precedent case', () => {
  it('stays sealed and valid, and resumes delivery without re-sealing or re-writing precedents', async () => {
    const seeded = data(await run(seedRealisticDemo as Fn, {}));
    const key = seeded.entries.find((e: { demoSeedId: string }) => e.demoSeedId === 'demo-prior-contract-precedent').issueKey as string;
    const verified = data(await run(verifyReceiptIntegrity as Fn, { issueKey: key }));
    expect(verified.verification.valid).toBe(true);
    expect(verified.gates.passed).toBe(true);

    const before = precedentValues();
    const res = data(await finalize(undefined, { channel: 'JIRA_COMMENT' }, key));
    expect(res.sealed).toBe('ALREADY_SEALED');
    expect(res.delivery).toMatchObject({ channel: 'JIRA_COMMENT_FALLBACK', fallbackReason: 'OFFICER_SELECTED_JIRA' });
    expect(precedentValues()).toEqual(before);
    expect(data(await run(verifyReceiptIntegrity as Fn, { issueKey: key })).verification.valid).toBe(true);
  });
});
