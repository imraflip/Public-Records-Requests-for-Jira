import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const SRC = join(ROOT, 'src');

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listTs(full);
    return name.slice(-3) === '.ts' ? [full] : [];
  });
}

const FILES = listTs(SRC).map((full) => ({ path: relative(ROOT, full).split('\\').join('/'), text: readFileSync(full, 'utf8') }));
const DOMAIN = FILES.filter((f) => f.path.slice(0, 'src/domain/'.length) === 'src/domain/');

/** Removes comments and string/regex contents are kept; only comment noise is dropped. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function offenders(files: typeof FILES, pattern: RegExp): string[] {
  return files.filter((f) => pattern.test(stripComments(f.text))).map((f) => f.path);
}

describe('architecture guards', () => {
  it('scans the expected source tree', () => {
    const paths = FILES.map((f) => f.path);
    for (const expected of [
      'src/domain/types.ts',
      'src/domain/exemptions.ts',
      'src/domain/clockEngine.ts',
      'src/domain/piiRadar.ts',
      'src/domain/normalizer.ts',
      'src/domain/redactionEngine.ts',
      'src/domain/precedentEngine.ts',
      'src/domain/closureGate.ts',
      'src/domain/receiptEngine.ts',
      'src/storage/kvsRepository.ts'
    ]) {
      expect(paths).toContain(expected);
    }
  });

  it('never imports legacy storage from @forge/api', () => {
    expect(offenders(FILES, /import\s*\{[^}]*\bstorage\b[^}]*\}\s*from\s*['"]@forge\/api['"]/)).toEqual([]);
    expect(offenders(FILES, /import\s+storage\b[^;]*from\s*['"]@forge\/api['"]/)).toEqual([]);
    expect(offenders(FILES.filter((f) => f.path !== 'src/index.ts'), /from\s*['"]@forge\/api['"]/)).toEqual([]);
  });

  it('never calls .startsWith(', () => {
    expect(FILES.filter((f) => f.text.includes('.startsWith(')).map((f) => f.path)).toEqual([]);
  });

  it('keeps @forge imports, fetch, and nondeterminism out of the domain', () => {
    expect(offenders(DOMAIN, /from\s*['"]@forge\//)).toEqual([]);
    expect(offenders(DOMAIN, /require\(\s*['"]@forge\//)).toEqual([]);
    expect(offenders(DOMAIN, /\bfetch\s*\(/)).toEqual([]);
    expect(offenders(DOMAIN, /Date\.now\s*\(/)).toEqual([]);
    expect(offenders(DOMAIN, /Math\.random\s*\(/)).toEqual([]);
    expect(offenders(DOMAIN, /new\s+Date\s*\(\s*\)/)).toEqual([]);
    expect(offenders(DOMAIN, /\bnew\s+Date\s*;/)).toEqual([]);
  });

  it('has no top-level let or var and no module-level global regexes', () => {
    expect(offenders(FILES, /^(?:export\s+)?(?:let|var)\s/m)).toEqual([]);
    expect(offenders(FILES, /^(?:export\s+)?const\s+\w+\s*(?::[^=]+)?=\s*\/(?:\\.|[^/\n])+\/[a-z]*[gy][a-z]*\s*;/m)).toEqual([]);
  });

  it('kvsRepository uses @forge/kvs with WhereConditions.beginsWith', () => {
    const repo = FILES.find((f) => f.path === 'src/storage/kvsRepository.ts')!;
    expect(repo.text).toMatch(/import\s*\{[^}]*\bWhereConditions\b[^}]*\}\s*from\s*['"]@forge\/kvs['"]/);
    expect(repo.text).toContain('WhereConditions.beginsWith(');
    expect(repo.text).toContain('setSecret');
    expect(repo.text).toContain('transact()');
    const imports = [...repo.text.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) expect(spec).toMatch(/^(?:@forge\/kvs|node:crypto|\.\.\/domain\/\w+)$/);
  });

  it('confines hashing and randomness to their owning modules', () => {
    expect(offenders(FILES.filter((f) => f.path !== 'src/domain/normalizer.ts'), /\bcreateHash\b|\bcreateHmac\b/)).toEqual([]);
    expect(offenders(FILES.filter((f) => f.path !== 'src/storage/kvsRepository.ts'), /\brandomBytes\b/)).toEqual([]);
  });

  it('never applies a bare SHA-256 to an exact quote', () => {
    expect(FILES.filter((f) => /sha256Hex\([^)]*exactQuote/.test(f.text)).map((f) => f.path)).toEqual([]);
  });

  it('does not wire the repository into the resolver entry point', () => {
    const index = FILES.find((f) => f.path === 'src/index.ts');
    expect(index?.text ?? '').not.toMatch(/kvsRepository|@forge\/kvs/);
  });

  describe('domain import graph', () => {
    const ALLOWED: Record<string, readonly string[]> = {
      types: [],
      normalizer: ['types'],
      exemptions: ['types', 'normalizer'],
      clockEngine: ['types', 'normalizer', 'exemptions'],
      piiRadar: ['types', 'normalizer', 'exemptions'],
      redactionEngine: ['types', 'normalizer', 'exemptions'],
      precedentEngine: ['types', 'normalizer', 'exemptions', 'redactionEngine'],
      receiptEngine: ['types', 'normalizer', 'exemptions', 'redactionEngine'],
      closureGate: ['types', 'normalizer', 'exemptions', 'redactionEngine', 'receiptEngine']
    };

    const edges = new Map<string, string[]>();
    for (const f of DOMAIN) {
      const name = f.path.slice('src/domain/'.length, -3);
      const targets = [...f.text.matchAll(/(?:import|export)\s[^;]*?from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      edges.set(name, targets);
    }

    it('imports only node built-ins and sibling domain modules', () => {
      for (const [name, targets] of edges) {
        for (const t of targets) expect(`${name} -> ${t}`).toMatch(/ -> (?:node:crypto|\.\/\w+)$/);
      }
    });

    it('matches the layered graph', () => {
      expect([...edges.keys()].sort()).toEqual(Object.keys(ALLOWED).sort());
      for (const [name, targets] of edges) {
        const local = targets.filter((t) => t.slice(0, 2) === './').map((t) => t.slice(2));
        for (const dep of local) expect(ALLOWED[name], `${name} must not import ${dep}`).toContain(dep);
      }
      const normalizerLocal = (edges.get('normalizer') ?? []).filter((t) => t.slice(0, 2) === './');
      expect(normalizerLocal).toEqual(expect.arrayContaining(['./types']));
      expect(edges.get('types')).toEqual([]);
    });

    it('is acyclic (DFS)', () => {
      const state = new Map<string, 'visiting' | 'done'>();
      const cycles: string[] = [];
      const visit = (node: string, trail: string[]): void => {
        if (state.get(node) === 'done') return;
        if (state.get(node) === 'visiting') {
          cycles.push([...trail, node].join(' -> '));
          return;
        }
        state.set(node, 'visiting');
        for (const t of edges.get(node) ?? []) {
          if (t.slice(0, 2) === './') visit(t.slice(2), [...trail, node]);
        }
        state.set(node, 'done');
      };
      for (const node of edges.keys()) visit(node, []);
      expect(cycles).toEqual([]);
    });
  });
});
