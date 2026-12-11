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
      'src/storage/kvsRepository.ts',
      'src/integrations/jiraClient.ts',
      'src/integrations/confluenceClient.ts',
      'src/services/caseService.ts',
      'src/services/ingestionService.ts',
      'src/services/demoSeeder.ts'
    ]) {
      expect(paths).toContain(expected);
    }
  });

  it('never imports legacy storage from @forge/api', () => {
    expect(offenders(FILES, /import\s*\{[^}]*\bstorage\b[^}]*\}\s*from\s*['"]@forge\/api['"]/)).toEqual([]);
    expect(offenders(FILES, /import\s+storage\b[^;]*from\s*['"]@forge\/api['"]/)).toEqual([]);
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

  describe('layering', () => {
    const INTEGRATIONS = ['src/integrations/jiraClient.ts', 'src/integrations/confluenceClient.ts', 'src/integrations/workflowClient.ts'];
    const SERVICES = FILES.filter((f) => f.path.slice(0, 'src/services/'.length) === 'src/services/');

    it('imports @forge/api only from the integration clients', () => {
      expect(offenders(FILES.filter((f) => !INTEGRATIONS.includes(f.path)), /from\s*['"]@forge\/api['"]/)).toEqual([]);
      expect(offenders(FILES, /require\(\s*['"]@forge\/api['"]/)).toEqual([]);
    });

    it('imports @forge/kvs only from the repository', () => {
      expect(offenders(FILES.filter((f) => f.path !== 'src/storage/kvsRepository.ts'), /from\s*['"]@forge\/kvs['"]/)).toEqual([]);
    });

    it('keeps services free of direct @forge imports', () => {
      expect(SERVICES.map((f) => f.path).sort()).toEqual([
        'src/services/aiReviewService.ts',
        'src/services/caseService.ts',
        'src/services/demoSeeder.ts',
        'src/services/fileReaders.ts',
        'src/services/gateAttachService.ts',
        'src/services/ingestionService.ts',
        'src/services/proposeGuard.ts',
        'src/services/releaseService.ts'
      ]);
      expect(offenders(SERVICES, /from\s*['"]@forge\//)).toEqual([]);
    });

    it('lets the entry point import only the resolver package and services', () => {
      const index = FILES.find((f) => f.path === 'src/index.ts')!;
      const specs = [...index.text.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
      expect(specs.length).toBeGreaterThan(0);
      for (const spec of specs) expect(spec).toMatch(/^(?:@forge\/resolver|\.\/services\/\w+)$/);
      expect(stripComments(index.text)).not.toMatch(/import\s*\(/);
    });

    it('builds every product request path with the route tag', () => {
      for (const f of FILES) {
        const text = stripComments(f.text);
        const calls = [...text.matchAll(/request(?:Jira|Confluence)\(/g)];
        for (const m of calls) {
          expect(text.slice(m.index + m[0].length, m.index + m[0].length + 6), `${f.path} at ${m.index}`).toBe('route`');
        }
      }
    });

    it('keeps the workflow validator on storage and pure domain code only', () => {
      const validator = FILES.find((f) => f.path === 'src/workflow/closureGateValidator.ts');
      expect(validator).toBeDefined();
      const specs = [...validator!.text.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
      expect(specs.sort()).toEqual(['../domain/closureGate', '../domain/types', '../storage/kvsRepository']);
      const text = stripComments(validator!.text);
      expect(text).not.toMatch(/@forge\/api|services\/|integrations\/|request(?:Jira|Confluence)/);
      // The one permitted write is the throttled per-project gate-seen marker.
      const withoutMarker = text.replace(/\b(?:recordGateSeen|markGateSeen)\(/g, 'MARKER(');
      expect(withoutMarker).not.toMatch(/\b(?:put|commit|append|record|mark|claim|delete|batchSet)\w*\(/);
      expect(text.match(/\brecordGateSeen\(/g)).toHaveLength(1);
    });

    it('makes no app-scoped product calls', () => {
      expect(offenders(FILES, /\.asApp\(/)).toEqual([]);
    });

    it('keeps the issue-type ranking hint strings in one declaration', () => {
      const hints = ['task', 'request', 'story', 'public records request'];
      const literal = new RegExp(`['"\`](?:${hints.join('|')})['"\`]`, 'gi');
      const hits = FILES.flatMap((f) => [...stripComments(f.text).matchAll(literal)].map(() => f.path));
      expect(hits).toEqual(hints.map(() => 'src/integrations/jiraClient.ts'));
      const client = FILES.find((f) => f.path === 'src/integrations/jiraClient.ts')!;
      expect(client.text).toMatch(/ISSUE_TYPE_RANKING_HINT[^=]*=\s*Object\.freeze\(\[\s*'task',\s*'request',\s*'story',\s*'public records request'\s*\]\)/);
    });
  });

  describe('manifest', () => {
    const manifest = readFileSync(join(ROOT, 'manifest.yml'), 'utf8');
    const lines = manifest.split(/\r?\n/);

    /** Items of the YAML block list under `permissions:` → `scopes:` (the only list shape the manifest uses there). */
    function manifestScopes(): string[] {
      const start = lines.findIndex((l) => /^permissions:\s*$/.test(l));
      expect(start).toBeGreaterThanOrEqual(0);
      const scopesAt = lines.findIndex((l, i) => i > start && /^\s+scopes:\s*$/.test(l));
      expect(scopesAt).toBeGreaterThan(start);
      const out: string[] = [];
      for (let i = scopesAt + 1; i < lines.length; i += 1) {
        const m = /^\s+-\s+(\S+)\s*$/.exec(lines[i]!);
        if (m === null) break;
        out.push(m[1]!);
      }
      return out;
    }

    function reachableFromIndex(): string[] {
      const byPath = new Map(FILES.map((f) => [f.path, f] as const));
      const seen = new Set<string>();
      const visit = (path: string): void => {
        if (seen.has(path)) return;
        const file = byPath.get(path);
        if (file === undefined) return;
        seen.add(path);
        const dir = path.slice(0, path.lastIndexOf('/'));
        for (const m of file.text.matchAll(/(?:import|export)\s[^;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
          const parts = `${dir}/${m[1]!}`.split('/');
          const resolved: string[] = [];
          for (const part of parts) {
            if (part === '..') resolved.pop();
            else if (part !== '.') resolved.push(part);
          }
          visit(`${resolved.join('/')}.ts`);
        }
      };
      visit('src/index.ts');
      return [...seen];
    }

    it('declares storage:app whenever the entry point reaches key-value storage', () => {
      const reachable = reachableFromIndex();
      expect(reachable).toContain('src/storage/kvsRepository.ts');
      const usesKvs = reachable.some((p) => /from\s*['"](?:@forge\/kvs|[^'"]*kvsRepository)['"]/.test(byText(p)));
      expect(usesKvs).toBe(true);
      expect(manifestScopes()).toContain('storage:app');
    });

    function byText(path: string): string {
      return FILES.find((f) => f.path === path)?.text ?? '';
    }

    it('declares exactly the required scopes', () => {
      expect(manifestScopes()).toEqual([
        'storage:app',
        'read:jira-work',
        'write:jira-work',
        'read:jira-user',
        'manage:jira-configuration',
        'read:page:confluence',
        'write:page:confluence',
        'read:space:confluence'
      ]);
    });

    it('declares no external egress permissions', () => {
      expect(lines.some((l) => /^\s+external:/.test(l))).toBe(false);
    });
  });

  describe('domain import graph', () => {
    const ALLOWED: Record<string, readonly string[]> = {
      types: [],
      normalizer: ['types'],
      emailThread: ['types', 'normalizer'],
      recordParts: ['normalizer'],
      pdfText: [],
      exemptions: ['types', 'normalizer'],
      clockEngine: ['types', 'normalizer', 'exemptions'],
      piiRadar: ['types', 'normalizer', 'exemptions'],
      redactionEngine: ['types', 'normalizer', 'exemptions'],
      precedentEngine: ['types', 'normalizer', 'exemptions', 'redactionEngine'],
      receiptEngine: ['types', 'normalizer', 'exemptions', 'redactionEngine'],
      closureGate: ['types', 'normalizer', 'exemptions', 'redactionEngine', 'receiptEngine'],
      releaseDocuments: ['types', 'normalizer', 'exemptions', 'redactionEngine', 'clockEngine']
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

  describe('per-case UI state', () => {
    const UI = join(ROOT, 'static/workbench/src/components');
    const cases: Array<{ file: string; component: string; key: string }> = [
      { file: 'ClosureGatePanel.tsx', component: 'ClosureGatePanel', key: 'props.issueKey' },
      { file: 'ReleaseDeliverablesPanel.tsx', component: 'ReceiptVerifier', key: 'props.issueKey' },
      { file: 'ReleaseDeliverablesPanel.tsx', component: 'ReleaseDeliverablesPanel', key: 'props.bundle.case.issueKey' }
    ];

    it.each(cases)('$component remounts per case and drops late responses', ({ file, component, key }) => {
      const text = readFileSync(join(UI, file), 'utf8');
      const exported = new RegExp(
        `export function ${component}\\(props: ${component}Props\\): React\\.ReactElement \\{\\s*return <${component}Body key=\\{${key.split('.').join('\\.')}\\} \\{\\.\\.\\.props\\} />;`
      );
      expect(text).toMatch(exported);
      const body = text.slice(text.indexOf(`function ${component}Body(`));
      const awaits = body.match(/= await prrApi\.\w+\(/g) ?? [];
      const guarded = body.match(/= await prrApi\.\w+\([^\n]*\);\n\s*if \(!liveRef\.current\)/g) ?? [];
      expect(awaits.length).toBeGreaterThan(0);
      expect(guarded).toHaveLength(awaits.length);
    });
  });
});
