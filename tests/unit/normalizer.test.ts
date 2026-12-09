import { describe, expect, it } from 'vitest';
import {
  MAX_RECORD_BYTES,
  adfToText,
  assertHashKey,
  decodeHtmlEntities,
  deriveRecordId,
  formatParagraphId,
  hmacSha256Hex,
  normalizePrecedentText,
  normalizeRecord,
  sanitizeText,
  sha256Hex,
  stripOuterPunctuation,
  xhtmlStorageToText,
  type NormalizeRecordInput
} from '../../src/domain/normalizer';
import { DomainError, type ResponsiveRecord } from '../../src/domain/types';

function base(rawText: string): NormalizeRecordInput {
  return {
    recordId: 'rec-0000000000000001',
    issueKey: 'PRR-1',
    rawText,
    title: 'Bridge inspection memo',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'paste-1',
    importedAt: '2025-03-03T15:00:00.000Z',
    importedBy: 'acct-officer'
  };
}

function ok(rawText: string): ResponsiveRecord {
  const res = normalizeRecord(base(rawText));
  if (!res.ok) throw new Error(`expected ok, got ${res.errorCode}`);
  return res.record;
}

describe('digest primitives', () => {
  it('sha256Hex matches the FIPS 180-2 "abc" vector', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('hmacSha256Hex matches the cross-checked vector', () => {
    expect(hmacSha256Hex('0b'.repeat(32), 'Hi There')).toBe('198a607eb44bfbc69903a0f1cf2bbdc5ba0aa3f3d9ae3c1c7a3b1696a0b68cf7');
  });

  it('assertHashKey rejects uppercase, short and non-hex keys', () => {
    for (const bad of ['AB'.repeat(32), 'ab'.repeat(31), 'zz'.repeat(32), '', 'ab'.repeat(33), 42]) {
      expect(() => assertHashKey(bad)).toThrow(DomainError);
    }
    expect(() => assertHashKey('ab'.repeat(32))).not.toThrow();
    expect(() => hmacSha256Hex('AB'.repeat(32), 'x')).toThrow(DomainError);
  });
});

describe('sanitizeText', () => {
  it('composes NFD to NFC', () => {
    const nfd = 'Caf' + 'e\u0301';
    expect(nfd).not.toBe('Café');
    expect(sanitizeText(nfd)).toBe('Café');
  });

  it('removes all six invisible characters', () => {
    const dirty = 'a\u200Bb\u200Cc\u200Dd\u2060e\uFEFFf\u00ADg';
    expect(sanitizeText(dirty)).toBe('abcdefg');
  });

  it('is idempotent, including an invisible character between base and combining mark', () => {
    for (const s of ['plain', 'e\u00AD\u0301', 'x\u200B\u0301y', 'Cafe\u0301 \uFEFF', '412-55-\u200B8192']) {
      expect(sanitizeText(sanitizeText(s))).toBe(sanitizeText(s));
    }
    expect(sanitizeText('e\u00AD\u0301')).toBe('\u00E9');
  });
});

describe('normalizePrecedentText', () => {
  it('folds case, whitespace and outer punctuation', () => {
    expect(normalizePrecedentText('  "Hello,\n   WORLD!"  ')).toBe('hello, world');
    expect(normalizePrecedentText('(412-55-8192).')).toBe('412-55-8192');
    expect(normalizePrecedentText('...')).toBe('');
  });
});

describe('normalizeRecord', () => {
  it('normalizes CRLF and CR, splits blocks, trims and drops empties', () => {
    const r = ok('\r\n  First para line one\r\nline two  \r\n\r\n\r\nSecond\r\rThird   \n \t \nFourth\n\n\n\n');
    expect(r.paragraphs.map((p) => p.text)).toEqual(['First para line one\nline two', 'Second', 'Third', 'Fourth']);
    expect(r.paragraphs.map((p) => p.id)).toEqual(['P-01', 'P-02', 'P-03', 'P-04']);
    expect(r.paragraphs.map((p) => p.index)).toEqual([0, 1, 2, 3]);
  });

  it('keeps internal text verbatim', () => {
    const r = ok('Alpha   beta\tgamma');
    expect(r.paragraphs[0]?.text).toBe('Alpha   beta\tgamma');
  });

  it('formats ids P-01..P-09, P-10, P-100', () => {
    expect(formatParagraphId(0)).toBe('P-01');
    expect(formatParagraphId(8)).toBe('P-09');
    expect(formatParagraphId(9)).toBe('P-10');
    expect(formatParagraphId(99)).toBe('P-100');
    const r = ok(Array.from({ length: 100 }, (_, i) => `Block ${i + 1}`).join('\n\n'));
    expect(r.paragraphs).toHaveLength(100);
    expect(r.paragraphs[99]?.id).toBe('P-100');
    expect(r.paragraphs[9]?.id).toBe('P-10');
  });

  it('accepts exactly 102,400 bytes and rejects 102,401 with the exact shape', () => {
    expect(MAX_RECORD_BYTES).toBe(102_400);
    expect(normalizeRecord(base('a'.repeat(102_400))).ok).toBe(true);
    expect(normalizeRecord(base('a'.repeat(102_401)))).toEqual({
      ok: false,
      errorCode: 'RECORD_EXCEEDS_100KB_LIMIT',
      actualBytes: 102_401,
      maxBytes: 102_400
    });
  });

  it('measures UTF-8 bytes rather than characters', () => {
    const e = 'é'; // 2 bytes
    const emoji = '\u{1F600}'; // 4 bytes
    expect(normalizeRecord(base(e.repeat(51_200))).ok).toBe(true);
    expect(normalizeRecord(base(e.repeat(51_201)))).toEqual({
      ok: false,
      errorCode: 'RECORD_EXCEEDS_100KB_LIMIT',
      actualBytes: 102_402,
      maxBytes: 102_400
    });
    expect(normalizeRecord(base(emoji.repeat(25_600))).ok).toBe(true);
    const over = normalizeRecord(base(emoji.repeat(25_600) + 'a'));
    expect(over.ok).toBe(false);
    if (!over.ok && over.errorCode === 'RECORD_EXCEEDS_100KB_LIMIT') expect(over.actualBytes).toBe(102_401);
    expect(ok(e.repeat(3)).byteLength).toBe(6);
  });

  it('measures the raw size before sanitation', () => {
    const raw = 'a'.repeat(102_398) + '\u200B'; // 3-byte invisible character pushes raw size over the cap
    expect(normalizeRecord(base(raw)).ok).toBe(false);
  });

  it('returns EMPTY_RECORD for whitespace-only or invisible-only input', () => {
    expect(normalizeRecord(base('  \n\n \r\n '))).toEqual({ ok: false, errorCode: 'EMPTY_RECORD' });
    expect(normalizeRecord(base('\u200B\uFEFF'))).toEqual({ ok: false, errorCode: 'EMPTY_RECORD' });
  });

  it('freezes the record and paragraphs', () => {
    const r = ok('One\n\nTwo');
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.paragraphs)).toBe(true);
    expect(Object.isFrozen(r.paragraphs[0])).toBe(true);
    expect(() => {
      (r.paragraphs[0] as { text: string }).text = 'mutated';
    }).toThrow(TypeError);
  });

  it('hashes deterministically', () => {
    const a = ok('One\n\nTwo');
    const b = ok('One\r\n\r\nTwo');
    expect(a.sourceHash).toBe(b.sourceHash);
    expect(a.sourceHash).toBe(sha256Hex('One\n\nTwo'));
    expect(a.paragraphs[0]?.textHash).toBe(sha256Hex('One'));
    expect(ok('One\n\nThree').sourceHash).not.toBe(a.sourceHash);
  });

  it('carries optional provenance only when provided', () => {
    const r = ok('x');
    expect('custodianLabel' in r).toBe(false);
    const res = normalizeRecord({ ...base('x'), custodianLabel: 'Public Works', sourceTitle: 'Memo', sourceUrl: '/wiki/x' });
    expect(res.ok && res.record.custodianLabel).toBe('Public Works');
    expect(res.ok && res.record.sourceUrl).toBe('/wiki/x');
  });
});

describe('deriveRecordId', () => {
  it('is key-safe and changes with importedAt', () => {
    const parts = { issueKey: 'PRR-1', sourceType: 'CONFLUENCE_PAGE' as const, sourceRef: '98765', importedAt: '2025-03-03T00:00:00Z' };
    const id = deriveRecordId(parts);
    expect(id).toMatch(/^rec-[0-9a-f]{16}$/);
    expect(deriveRecordId(parts)).toBe(id);
    expect(deriveRecordId({ ...parts, importedAt: '2025-03-04T00:00:00Z' })).not.toBe(id);
  });
});

describe('xhtmlStorageToText', () => {
  const xhtml =
    '<h1>Title &amp; Scope</h1><p>First line<br/>second line</p>' +
    '<script type="text/javascript">alert("pwned")</script><style>p { color: red; }</style>' +
    '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Macro body &lt;safe&gt; &#169; &#x1F600; &quot;q&quot; &apos;a&apos;</p></ac:rich-text-body></ac:structured-macro>' +
    '<ul><li>One</li><li>Two</li></ul><table><tbody><tr><th>Name</th><th>Value</th></tr><tr><td>Fee</td><td>10</td></tr></tbody></table>' +
    '<div>Tail&nbsp;text</div>';

  it('splits blocks, handles br, decodes entities, removes script/style content and strips ac: tags', () => {
    const text = xhtmlStorageToText(xhtml);
    expect(text).not.toContain('alert');
    expect(text).not.toContain('color: red');
    // No residual markup tags (the decoded literal "<safe>" text is expected).
    expect(text).not.toMatch(/<\/?(?:p|h1|ac:[\w-]+|script|style|li|ul|table|tbody|tr|td|th|div|br)\b/i);
    expect(text).not.toContain('ac:');
    const r = ok(text);
    expect(r.paragraphs.map((p) => p.text)).toEqual([
      'Title & Scope',
      'First line\nsecond line',
      'Macro body <safe> © \u{1F600} "q" \'a\'',
      'One',
      'Two',
      'Name Value',
      'Fee 10',
      'Tail text'
    ]);
  });

  it('decodes entities in a single pass', () => {
    expect(decodeHtmlEntities('&amp;lt; &#38; &#x26;')).toBe('&lt; & &');
    expect(decodeHtmlEntities('&#xD800; &#0;')).toBe('\uFFFD \uFFFD');
  });

  it('keeps CDATA bodies as literal text with line breaks', () => {
    const text = xhtmlStorageToText(
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[if (a < b && c) {\n  run();\n}]]></ac:plain-text-body></ac:structured-macro>'
    );
    expect(text).toBe('if (a < b && c) {\nrun();\n}');
  });

  it('treats source newlines as spaces and ignores comments and attributes containing >', () => {
    expect(xhtmlStorageToText('<p title="a > b">Hello\n   world</p><!-- secret -->')).toBe('Hello world');
  });
});

describe('adfToText', () => {
  it('extracts paragraphs, headings, list items, hard breaks, mentions and emoji, ignoring media', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Heading' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hello ' },
            { type: 'mention', attrs: { id: 'abc', text: '@Jane Doe' } },
            { type: 'text', text: ' see' },
            { type: 'hardBreak' },
            { type: 'text', text: 'next', marks: [{ type: 'strong' }] }
          ]
        },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item one' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item two' }] }] }
          ]
        },
        {
          type: 'mediaSingle',
          content: [{ type: 'media', attrs: { type: 'external', url: 'https://avatar.example/secret.png' } }]
        },
        { type: 'paragraph', content: [{ type: 'emoji', attrs: { shortName: ':smile:', text: '\u{1F604}' } }] },
        { type: 'paragraph', content: [{ type: 'emoji', attrs: { shortName: ':custom:' } }] }
      ]
    };
    const text = adfToText(doc);
    expect(text).toBe('Heading\n\nHello @Jane Doe see\nnext\n\nItem one\n\nItem two\n\n\u{1F604}\n\n:custom:');
    expect(text).not.toContain('http');
  });

  it('tolerates malformed input', () => {
    expect(adfToText(null)).toBe('');
    expect(adfToText({ type: 'doc', content: 'nope' })).toBe('');
    expect(adfToText({ type: 'paragraph', content: [{ type: 'text', text: 5 }] })).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Linear-time parsing on adversarial input
// ---------------------------------------------------------------------------

/**
 * The regex formulation the linear scanners replace. It is correct but backtracks
 * quadratically on adversarial input, so it is only run on short strings, as an oracle.
 */
function referenceXhtmlToText(xhtml: string): string {
  const literal = (b: string): string =>
    b.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n?|\n/g, '<br/>');
  let s = xhtml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, b: string) => literal(b));
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<(?:script|style)\b[^>]*\/>/gi, '');
  s = s.replace(/(<pre\b[^>]*>)([\s\S]*?)(<\/pre\s*>)/gi, (_m, o: string, b: string, c: string) => o + b.replace(/\r\n?|\n/g, '<br/>') + c);
  s = s.replace(/[ \t]*(?:\r\n?|\n)[ \t]*/g, ' ');
  s = s.replace(/<br\b(?:"[^"]*"|'[^']*'|[^'">])*\/?>/gi, '\n');
  s = s.replace(/<\/?(?:p|h[1-6]|li|tr|blockquote|pre|div|table|hr)\b(?:"[^"]*"|'[^']*'|[^'">])*\/?>/gi, '\n\n');
  s = s.replace(/<t[dh]\b(?:"[^"]*"|'[^']*'|[^'">])*\/?>/gi, ' ');
  s = s.replace(/<\/?[A-Za-z!?][^\s/>]*(?:"[^"]*"|'[^']*'|[^'">])*>/g, '');
  s = s.replace(/<(?=[A-Za-z/!?])/g, '');
  s = decodeHtmlEntities(s);
  return s.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function seededPicker(seed: number): <T>(items: readonly T[]) => T {
  let state = seed;
  return <T>(items: readonly T[]): T => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return items[state % items.length]!;
  };
}

/** Best of three runs, so scheduler noise cannot fail a linear-time budget; a superlinear regression still takes seconds. */
function elapsedMs(fn: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run += 1) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

const ADVERSARIAL_100K: ReadonlyArray<readonly [string, string]> = [
  ['unclosed tag name', '<' + 'a'.repeat(100_000)],
  ['repeated unclosed tags', '<a'.repeat(50_000)],
  ['repeated unclosed br', '<br'.repeat(33_000)],
  ['repeated unclosed block tags', '<p '.repeat(33_000)],
  ['repeated unclosed cells', '<td'.repeat(33_000)],
  ['unclosed quotes in tags', '<a "'.repeat(25_000)],
  ['quotes inside a tag name', '<a' + '"'.repeat(100_000)],
  ['repeated unclosed comments', '<!--'.repeat(25_000)],
  ['repeated unclosed CDATA', '<![CDATA['.repeat(11_000)],
  ['script openers without >', '<script '.repeat(12_500)],
  ['script openers without closers', '<script>'.repeat(12_500)],
  ['pre openers without closers', '<pre>'.repeat(20_000)],
  ['long space run without a newline', 'a' + ' '.repeat(100_000) + 'a'],
  ['long space run after a newline', '\n' + ' \t'.repeat(50_000)]
];

describe('linear-time parsing on adversarial input', () => {
  for (const [name, input] of ADVERSARIAL_100K) {
    it(`xhtmlStorageToText handles ${name} (100 KB) well under 200 ms`, () => {
      xhtmlStorageToText(input.slice(0, 2_000));
      expect(elapsedMs(() => xhtmlStorageToText(input))).toBeLessThan(200);
    });
  }

  it('adfToText trims break padding linearly on 100 KB of spaces', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' + ' '.repeat(100_000) + 'a' }] }] };
    expect(elapsedMs(() => adfToText(doc))).toBeLessThan(200);
  });

  it('stripOuterPunctuation and normalizePrecedentText scan 100 KB punctuation/space runs linearly', () => {
    for (const input of ['a' + ' '.repeat(100_000) + 'a', 'a' + '.,'.repeat(50_000) + 'a', '!'.repeat(100_000)]) {
      expect(elapsedMs(() => stripOuterPunctuation(input))).toBeLessThan(200);
      expect(elapsedMs(() => normalizePrecedentText(input))).toBeLessThan(200);
    }
  });

  it('stripOuterPunctuation keeps its contract on code point edges', () => {
    expect(stripOuterPunctuation('  ¿Qué?!  ')).toBe('Qué');
    expect(stripOuterPunctuation('\u{1F600} hi \u{1F600}')).toBe('hi');
    expect(stripOuterPunctuation('... ,,, !!!')).toBe('');
    expect(stripOuterPunctuation('\uD83D tail')).toBe('\uD83D tail');
  });

  it('xhtmlStorageToText matches the reference regex formulation on 3,000 seeded short inputs', () => {
    const pick = seededPicker(20_240);
    const atoms = [
      '<', '>', '/', '"', "'", ' ', '\t', '\n', '\r', 'a', 'p', 'br', 'td', '<p>', '</p>', '<br/>', '<br>', '<td>', '<TH class="x">',
      '<script>', '</script>', '<style >', '</STYLE>', '<SCRIPT/>', '<pre>', '</pre >', '<!--', '-->', '<![CDATA[', ']]>',
      '&amp;', '&lt;', '&#10;', '!', '?', 'x=', '"a>b"', "'q'", '<h1', 'div', '<!x', '<?x', 'hr', '<a href="x">', '</a>', 'prefix', '\u00A0', '\u3000', '\u2028', '\u000B', 'BLOCKQUOTE', 'blockquotes', '<Pre\u3000>'
    ];
    for (let i = 0; i < 3_000; i += 1) {
      const length = 1 + (i % 30);
      const input = Array.from({ length }, () => pick(atoms)).join('');
      expect(xhtmlStorageToText(input), JSON.stringify(input)).toBe(referenceXhtmlToText(input));
    }
  });

  it('stripOuterPunctuation classifies every ASCII code unit exactly like the reference class', () => {
    for (let c = 0; c < 0x80; c += 1) {
      const ch = String.fromCharCode(c);
      const input = `${ch}${ch}x${ch}x${ch}${ch}`;
      const expected = input.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
      expect(stripOuterPunctuation(input), `U+${c.toString(16).padStart(4, '0')}`).toBe(expected);
    }
  });

  it('stripOuterPunctuation matches the reference regex on 3,000 seeded short inputs', () => {
    const pick = seededPicker(7);
    const atoms = [' ', '.', ',', '!', 'a', 'b', '€', '\u{1F600}', '\u0301', '-', '§', 'x y', ':)', '\uD83D', '\uDE00'];
    for (let i = 0; i < 3_000; i += 1) {
      const input = Array.from({ length: i % 12 }, () => pick(atoms)).join('');
      expect(stripOuterPunctuation(input), JSON.stringify(input)).toBe(input.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, ''));
    }
  });
});
