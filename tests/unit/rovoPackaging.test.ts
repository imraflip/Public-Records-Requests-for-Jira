import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROVO_ACTION_KEYS } from '../../src/rovo/router';

const ROOT = resolve(__dirname, '../..');
const MANIFEST = readFileSync(join(ROOT, 'manifest.yml'), 'utf8');
const LINES = MANIFEST.split(/\r?\n/);
const SKILL_DIR = join(ROOT, 'skills', 'foia-redaction-review');
const DISCLAIMER = 'Decision support, not legal advice. A person approves every redaction.';

/** Lines nested under the first line equal to `header` (by indentation), without the header itself. */
function block(header: string): string[] {
  const start = LINES.indexOf(header);
  if (start < 0) return [];
  const indent = header.length - header.trimStart().length;
  const out: string[] = [];
  for (const line of LINES.slice(start + 1)) {
    if (line.trim() !== '' && line.length - line.trimStart().length <= indent) break;
    out.push(line);
  }
  return out;
}

/** `- item` values directly under `key:` inside a block. */
function listUnder(lines: readonly string[], key: string): string[] {
  const at = lines.findIndex((l) => l.trim() === `${key}:`);
  if (at < 0) return [];
  const indent = lines[at]!.length - lines[at]!.trimStart().length;
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const lineIndent = line.length - line.trimStart().length;
    if (line.trim() === '' || lineIndent <= indent) break;
    const m = /^\s*-\s+(.+)$/.exec(line);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

function scalar(lines: readonly string[], key: string): string | undefined {
  const re = new RegExp(`^\\s*(?:-\\s+)?${key}:\\s+(.+)$`);
  for (const line of lines) {
    const m = re.exec(line);
    if (m) return m[1]!.trim();
  }
  return undefined;
}

/** Every file below `root`, as a forward-slash path relative to `root`. */
function filesUnder(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(root, full) : [relative(root, full).split('\\').join('/')];
  });
}

function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error('SKILL.md has no YAML frontmatter');
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.trim();
  }
  return { fields, body: m[2]! };
}

/** `app.rovo` is the only two-space `rovo:` key, and it sits below `app:`. */
const hasAppRovo = LINES.includes('app:') && LINES.indexOf('  rovo:') > LINES.indexOf('app:');
const appRovo = hasAppRovo ? block('  rovo:') : [];
const skillModule = block('  rovo:skill:');
const hasSkillModule = skillModule.length > 0;

describe('Rovo packaging guardrails', () => {
  it('declares app.rovo if and only if a rovo:skill module is declared', () => {
    expect(hasAppRovo).toBe(hasSkillModule);
  });

  it('keeps app.rovo within the platform limits when present', () => {
    if (!hasAppRovo) return;
    const tag = scalar(appRovo, 'tag');
    const description = scalar(appRovo, 'description');
    const keywords = listUnder(appRovo, 'keywords');
    expect(tag).toBe('prr');
    expect(tag!.length).toBeLessThanOrEqual(8);
    expect(description).toBeDefined();
    expect(description!.length).toBeLessThanOrEqual(100);
    expect(keywords.length).toBeGreaterThan(0);
    expect(keywords.join('').length).toBeLessThanOrEqual(50);
  });

  it('wires the skill to its directory, the 5 actions and the agent when it ships', () => {
    if (!hasSkillModule) return;
    expect(scalar(skillModule, 'key')).toBe('foia-redaction-review');
    expect(scalar(skillModule, 'dir')).toBe('skills/foia-redaction-review');
    expect(scalar(skillModule, 'name')).toBeUndefined();
    expect(scalar(skillModule, 'description')).toBeUndefined();
    expect(listUnder(skillModule, 'tools')).toEqual([...ROVO_ACTION_KEYS]);
    expect(listUnder(block('  rovo:agent:'), 'skills')).toEqual(['foia-redaction-review']);
  });

  it('exposes exactly the 5 router actions through one rovo:mcp module and adds no function', () => {
    const mcp = block('  rovo:mcp:');
    expect(mcp.filter((l) => /^\s{4}- key:/.test(l))).toHaveLength(1);
    expect(scalar(mcp, 'key')).toBe('prr-records-tools');
    const name = scalar(mcp, 'name');
    expect(name).toBe('Public Records Tools');
    expect(name!.length).toBeLessThanOrEqual(30);
    expect(listUnder(mcp, 'tools')).toEqual([...ROVO_ACTION_KEYS]);

    // Every tool is an action bound to the one shared router (same guards as the agent).
    const actions = block('  action:').join('\n');
    for (const key of ROVO_ACTION_KEYS) {
      const entry = new RegExp(`- key: ${key}\\n(?:\\s{6}.*\\n)*?\\s{6}function: rovo-action-router\\n`);
      expect(actions + '\n', key).toMatch(entry);
    }
    // The MCP module adds no function: the four are the resolver, the router, the validator and the AI review queue worker.
    expect(block('  function:').filter((l) => /^\s{4}- key:/.test(l)).map((l) => l.trim())).toEqual([
      '- key: resolver',
      '- key: rovo-action-router',
      '- key: closure-gate-validator',
      '- key: prr-ai-review-worker'
    ]);
  });
});

describe('foia-redaction-review SKILL.md', () => {
  const present = existsSync(join(SKILL_DIR, 'SKILL.md'));

  it('exists whenever the skill module ships', () => {
    if (hasSkillModule) expect(present).toBe(true);
  });

  it('passes the frontmatter and body rules', () => {
    if (!present) return;
    const text = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const { fields, body } = frontmatter(text);
    expect(fields.name).toBe('foia-redaction-review');
    expect(fields.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(fields.name!.length).toBeGreaterThanOrEqual(1);
    expect(fields.name!.length).toBeLessThanOrEqual(55);
    expect(fields.description!.length).toBeGreaterThanOrEqual(50);
    expect(fields.description!.length).toBeLessThanOrEqual(1024);
    const allowed = fields['allowed-tools']!.split(' ');
    expect(allowed).toEqual([...ROVO_ACTION_KEYS]);
    if (hasSkillModule) expect(allowed).toEqual(listUnder(skillModule, 'tools'));
    expect(body.split('\n').length).toBeLessThanOrEqual(500);
    for (const key of ROVO_ACTION_KEYS) expect(body, key).toContain(key);
    expect(body.trimEnd().split('\n').at(-1)).toBe(DISCLAIMER);
  });

  it('references only files that exist and holds no scripts', () => {
    if (!present) return;
    const files = filesUnder(SKILL_DIR);
    expect(files.every((f) => f.slice(-3) === '.md')).toBe(true);
    const text = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const referenced = [...text.matchAll(/references\/[A-Za-z0-9._-]+\.md/g)].map((m) => m[0]);
    expect(referenced.length).toBeGreaterThan(0);
    for (const ref of referenced) expect(files, ref).toContain(ref);
    for (const f of files) expect(readFileSync(join(SKILL_DIR, f), 'utf8'), f).not.toContain('\u2014');
  });
});

describe('agent prompt style rules', () => {
  const prompt = readFileSync(join(ROOT, 'prompts', 'foia-redaction-review.md'), 'utf8');

  it('asks for plain sentences, no em dashes, no filler, and paragraph IDs', () => {
    expect(prompt).toContain('Write plain sentences. Do not use em dashes');
    expect(prompt).toContain('No filler openers or closers');
    expect(prompt).toContain('Cite the paragraph ID (for example `P-03`) for every finding');
    expect(prompt).not.toContain('\u2014');
  });

  it('keeps the seeded-sample rule and ends review replies with the disclaimer', () => {
    expect(prompt).toContain('"Sample proposal (seeded)"');
    expect(prompt.trimEnd().split('\n').at(-1)).toBe(DISCLAIMER);
  });
});
