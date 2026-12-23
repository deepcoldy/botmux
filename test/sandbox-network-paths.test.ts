import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { evaluateExpression, format, isTruthy } from './helpers/github-expression.js';

const ROOT = resolve(import.meta.dirname, '..');
const WORKFLOW_PATH = join(ROOT, '.github/workflows/sandbox-network.yml');

/**
 * Known lazy `import()` edges inside the traced modules that live exclusively
 * in non-network code paths (not invoked by `prepareDirectSandbox` or
 * `test/sandbox-network-linux.test.ts`). Any NEW dynamic local import in the
 * closure must either be covered by `sandbox-network.yml` paths or explicitly
 * audited here; stale entries fail the test too.
 */
const AUDITED_NON_NETWORK_LAZY_IMPORTS = new Set([
  // `sandbox.ts` → `startSendRelay()` → `serveSessionTool()` (outbox relay, not network boundary)
  'src/adapters/backend/sandbox.ts->src/services/remote-runner-session-tool.ts',
  // Only an actual hc release download reaches global release/proxy settings;
  // archive verification, offline tests and the sandbox boundary never invoke it.
  'src/setup/hc-prebuilt.ts->src/core/release-download.ts',
]);

/**
 * Non-literal dynamic imports that have been manually proven unreachable from
 * the network boundary. Keys are `<file>-><expression>`; unresolved expressions
 * not registered here fail closed instead of disappearing from the closure.
 * Keep this empty unless a real dynamic-loading case cannot be made static.
 */
const AUDITED_UNRESOLVED_DYNAMIC_IMPORTS = new Set<string>([]);

function normalizePosix(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Compile a GitHub Actions `paths:` glob pattern to a RegExp.
 * Supports `**`, `*`, `?` (without negation — workflow paths here are strictly positive).
 */
function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePosix(pattern);
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function matchesWorkflowPaths(filePath: string, patterns: readonly string[]): boolean {
  const normalized = normalizePosix(filePath);
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const body = negated ? raw.slice(1) : raw;
    if (globToRegExp(body).test(normalized)) {
      matched = !negated;
    }
  }
  return matched;
}

function resolveLocalSpecifier(fromRelFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const targetAbs = resolve(dirname(resolve(ROOT, fromRelFile)), specifier);
  const rawRel = normalizePosix(relative(ROOT, targetAbs));
  // `test/sandbox-network-linux.test.ts` imports `../dist/adapters/backend/sandbox.js`
  // so the real built artifact is exercised; always prefer the `src/*` source
  // over generated `dist/*` whether or not `bun run build` has run.
  const baseCandidates = rawRel.startsWith('dist/')
    ? [`src/${rawRel.slice('dist/'.length)}`, rawRel]
    : [rawRel];
  const expanded: string[] = [];
  for (const candidate of baseCandidates) {
    if (candidate.endsWith('.js')) {
      const stem = candidate.slice(0, -3);
      expanded.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, candidate, `${stem}.mjs`);
    } else if (/\.(?:ts|tsx|mts|cts|mjs|cjs|json)$/.test(candidate)) {
      expanded.push(candidate);
    } else {
      expanded.push(
        `${candidate}.ts`,
        `${candidate}.tsx`,
        `${candidate}.js`,
        `${candidate}.mjs`,
        `${candidate}/index.ts`,
        `${candidate}/index.js`,
      );
    }
  }
  for (const candidate of expanded) {
    const abs = resolve(ROOT, candidate);
    if (existsSync(abs) && statSync(abs).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Unresolved local specifier "${specifier}" from ${fromRelFile}`);
}

interface DynamicImportEdge {
  specifier: string;
  resolved: string | null;
  auditKey: string;
}

interface ExtractedImports {
  staticRuntime: string[];
  dynamicLocal: DynamicImportEdge[];
  typeOnly: string[];
}

function staticallyKnownSpecifier(expression: ts.Expression): string | null {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) current = current.expression;
  return ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current) ? current.text : null;
}

function extractLocalImportsFromSource(relFile: string, code: string): ExtractedImports {
  const abs = resolve(ROOT, relFile);
  const scriptKind = relFile.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : relFile.endsWith('.ts') || relFile.endsWith('.mts')
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(abs, code, ts.ScriptTarget.Latest, true, scriptKind);

  const staticRuntime = new Set<string>();
  const typeOnly = new Set<string>();
  const dynamicLocal = new Map<string, DynamicImportEdge>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          if (clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((el) => el.isTypeOnly)) {
            isTypeOnly = true;
          }
        }
      }
      const resolved = resolveLocalSpecifier(relFile, spec);
      if (resolved) (isTypeOnly ? typeOnly : staticRuntime).add(resolved);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      let isTypeOnly = node.isTypeOnly;
      if (!isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
        if (node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly)) {
          isTypeOnly = true;
        }
      }
      const resolved = resolveLocalSpecifier(relFile, spec);
      if (resolved) (isTypeOnly ? typeOnly : staticRuntime).add(resolved);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynamicImport || isRequire) {
        const argument = node.arguments[0];
        const spec = argument ? staticallyKnownSpecifier(argument) : null;
        if (spec !== null) {
          const resolved = resolveLocalSpecifier(relFile, spec);
          if (resolved) {
            const auditKey = `${relFile}->${resolved}`;
            dynamicLocal.set(auditKey, { specifier: spec, resolved, auditKey });
          }
        } else {
          const expressionText = argument?.getText(sf).replace(/\s+/g, ' ') ?? '<missing>';
          const auditKey = `${relFile}->${expressionText}`;
          if (!AUDITED_UNRESOLVED_DYNAMIC_IMPORTS.has(auditKey)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            throw new Error(
              `Unresolvable dynamic ${isDynamicImport ? 'import' : 'require'} at ${relFile}:${line} `
              + `(${expressionText}); use a string literal or explicitly audit ${auditKey}`,
            );
          }
          dynamicLocal.set(auditKey, { specifier: expressionText, resolved: null, auditKey });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return {
    staticRuntime: [...staticRuntime].sort(),
    dynamicLocal: [...dynamicLocal.values()],
    typeOnly: [...typeOnly].sort(),
  };
}

function extractLocalImports(relFile: string): ExtractedImports {
  return extractLocalImportsFromSource(relFile, readFileSync(resolve(ROOT, relFile), 'utf8'));
}

function propertyName(property: ts.PropertyName): string | undefined {
  return ts.isIdentifier(property) || ts.isStringLiteralLike(property) ? property.text : undefined;
}

function objectProperty(object: ts.ObjectLiteralExpression, name: string): ts.PropertyAssignment | undefined {
  return object.properties.find((entry): entry is ts.PropertyAssignment => (
    ts.isPropertyAssignment(entry) && propertyName(entry.name) === name
  ));
}

/** Resolve the unit project's configured setup/globalSetup files as execution edges. */
function extractVitestUnitSetupFiles(relFile: string): string[] {
  const code = readFileSync(resolve(ROOT, relFile), 'utf8');
  const sf = ts.createSourceFile(relFile, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let unitProject: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const name = objectProperty(node, 'name');
      if (name && ts.isStringLiteralLike(name.initializer) && name.initializer.text === 'unit') {
        unitProject = node;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!unitProject) throw new Error(`No Vitest unit project found in ${relFile}`);

  const resolvedSeeds = new Set<string>();
  for (const key of ['globalSetup', 'setupFiles'] as const) {
    const property = objectProperty(unitProject, key);
    if (!property) continue;
    if (!ts.isArrayLiteralExpression(property.initializer)) {
      throw new Error(`Vitest unit ${key} in ${relFile} must be a static array`);
    }
    for (const element of property.initializer.elements) {
      if (!ts.isStringLiteralLike(element)) {
        throw new Error(`Vitest unit ${key} in ${relFile} contains a non-literal entry: ${element.getText(sf)}`);
      }
      const resolved = resolveLocalSpecifier(relFile, element.text);
      if (!resolved) throw new Error(`Vitest unit ${key} entry is not local: ${element.text}`);
      resolvedSeeds.add(resolved);
    }
  }
  return [...resolvedSeeds].sort();
}

function collectRuntimeClosure(seeds: readonly string[]) {
  const visited = new Set<string>();
  const edges = new Map<string, string[]>();
  const dynamicEdges: Array<{ from: string; to: string | null; specifier: string; key: string }> = [];
  const queue = [...seeds];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (current.endsWith('.json')) continue;

    const extracted = extractLocalImports(current);
    edges.set(current, extracted.staticRuntime);
    for (const target of extracted.staticRuntime) {
      if (!visited.has(target)) queue.push(target);
    }
    for (const dyn of extracted.dynamicLocal) {
      dynamicEdges.push({ from: current, to: dyn.resolved, specifier: dyn.specifier, key: dyn.auditKey });
      if (dyn.resolved && !AUDITED_NON_NETWORK_LAZY_IMPORTS.has(dyn.auditKey) && !visited.has(dyn.resolved)) {
        queue.push(dyn.resolved);
      }
    }
  }

  return {
    files: [...visited].sort(),
    edges,
    dynamicEdges,
  };
}

function listRepoFiles(dirRel: string): string[] {
  const abs = join(ROOT, dirRel);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.push(normalizePosix(relative(ROOT, child)));
    }
  };
  walk(abs);
  return out;
}

// 源码结构护栏(K4)：机器可校验的一致性——通过 TypeScript AST 解析沙盒网络边界测试链路的全部
// 本地运行时传递导入，以及 standalone-entry 的 `__sandbox-network-runner` 入口分发，核对每一个
// 真实运行时依赖都命中 `.github/workflows/sandbox-network.yml` 的 `paths` 规则，防止未来新增依赖
// 却漏配触发路径造成安全盲区。
describe('sandbox-network.yml paths — transitive runtime dependency guard', () => {
  type SandboxWorkflow = {
    on: {
      pull_request?: { paths?: string[] };
      push?: { branches?: string[]; paths?: string[] };
    };
    concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string };
  };

  const workflow = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')) as SandboxWorkflow;
  const prPaths = workflow.on.pull_request?.paths ?? [];
  const pushPaths = workflow.on.push?.paths ?? [];

  const sandboxNetworkCoreFiles = readdirSync(join(ROOT, 'src/core'))
    .filter((name) => name.startsWith('sandbox-network-') && name.endsWith('.ts'))
    .map((name) => `src/core/${name}`)
    .sort();

  const vitestUnitSetupFiles = extractVitestUnitSetupFiles('vitest.config.ts');
  const seeds = [
    'test/sandbox-network-linux.test.ts',
    'src/adapters/backend/sandbox.ts',
    'src/sandbox-network-runner.ts',
    ...sandboxNetworkCoreFiles,
    'scripts/build-bun-binary.mjs',
    'vitest.config.ts',
    ...vitestUnitSetupFiles,
  ];

  const closure = collectRuntimeClosure(seeds);

  it('discovers the Vitest unit setup/globalSetup execution edges', () => {
    expect(vitestUnitSetupFiles).toEqual(expect.arrayContaining([
      'test/unit-global-setup.ts',
      'test/tmux-fence-global-setup.ts',
      'test/hc-fence-global-setup.ts',
      'test/tmux-fence-setup.ts',
      'test/hc-fence-setup.ts',
      'test/unit-setup.ts',
    ]));
  });

  it('fails closed on dynamic imports/requires whose specifier is not static', () => {
    const from = 'src/sandbox-network-runner.ts';
    expect(() => extractLocalImportsFromSource(from, `const specifier = './cli.js'; void import(specifier);`))
      .toThrow(/Unresolvable dynamic import.*sandbox-network-runner/);
    expect(() => extractLocalImportsFromSource(from, `const specifier = './cli.js'; require(specifier);`))
      .toThrow(/Unresolvable dynamic require.*sandbox-network-runner/);
    expect(() => extractLocalImportsFromSource(from, 'void import(`./cli-${kind}.js`);'))
      .toThrow(/Unresolvable dynamic import/);

    for (const source of [
      `void import('./cli.js');`,
      'void import(`./cli.js`);',
      `void import('./cli.js' as string);`,
    ]) {
      const extracted = extractLocalImportsFromSource(from, source);
      expect(extracted.dynamicLocal.map(edge => edge.resolved)).toEqual(['src/cli.ts']);
    }
  });

  it('covers every transitive local runtime dependency of the sandbox-network execution chain', () => {
    const standaloneStaticDeps = collectRuntimeClosure(extractLocalImports('src/standalone-entry.ts').staticRuntime).files;
    const requiredFiles = [
      ...new Set([
        ...closure.files,
        ...standaloneStaticDeps,
        '.github/workflows/sandbox-network.yml',
        '.github/actions/setup-bun/action.yml',
        'package.json',
        'bun.lock',
        'bunfig.toml',
        'tsconfig.json',
        'vitest.config.ts',
        'scripts/ci-net-retry.mjs',
        'src/standalone-entry.ts',
      ]),
    ].sort();
    const uncovered = requiredFiles.filter((file) => !matchesWorkflowPaths(file, prPaths));
    expect(uncovered, 'Files in sandbox-network runtime closure missing from sandbox-network.yml paths').toEqual([]);
  });

  it('keeps audited non-network lazy imports accurate and non-stale', () => {
    const observedKeys = new Set(closure.dynamicEdges.map(edge => edge.key));
    const stale = [
      ...AUDITED_NON_NETWORK_LAZY_IMPORTS,
      ...AUDITED_UNRESOLVED_DYNAMIC_IMPORTS,
    ].filter(key => !observedKeys.has(key));
    expect(stale).toEqual([]);
  });

  it('keeps compiled __sandbox-network-runner routed directly in standalone-entry.ts (mutually exclusive from src/cli.ts)', () => {
    const abs = join(ROOT, 'src/standalone-entry.ts');
    const source = readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(abs, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    const dynamicImportsIn = (rootNode: ts.Node): string[] => {
      const specs: string[] = [];
      const walk = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments.length >= 1) {
          const arg = n.arguments[0]!;
          if (ts.isStringLiteral(arg)) specs.push(arg.text);
        }
        ts.forEachChild(n, walk);
      };
      walk(rootNode);
      return specs;
    };

    const stmts = sf.statements;
    const dispatchIndex = stmts.findIndex(
      (stmt) => ts.isIfStatement(stmt) && dynamicImportsIn(stmt).includes('./sandbox-network-runner.js'),
    );
    expect(dispatchIndex).toBeGreaterThanOrEqual(0);
    // No top-level code after the dispatch chain may fall through and load cli.js.
    expect(dispatchIndex).toBe(stmts.length - 1);

    // Every earlier top-level statement (e.g. __worker preload) must NOT import cli.js.
    for (let i = 0; i < dispatchIndex; i += 1) {
      expect(dynamicImportsIn(stmts[i]!)).not.toContain('./cli.js');
    }

    // Walk the exclusive if / else-if / else chain and verify __sandbox-network-runner
    // imports only ./sandbox-network-runner.js and never ./cli.js.
    let runnerBranchImports: string[] | null = null;
    let cliOnlyInOtherBranch = false;
    let cur: ts.Statement | undefined = stmts[dispatchIndex];
    while (cur && ts.isIfStatement(cur)) {
      const condText = cur.expression.getText(sf);
      const thenImports = dynamicImportsIn(cur.thenStatement);
      if (condText.includes('__sandbox-network-runner')) {
        runnerBranchImports = thenImports;
      } else if (thenImports.includes('./cli.js')) {
        cliOnlyInOtherBranch = true;
      }
      cur = cur.elseStatement;
    }
    if (cur) {
      if (dynamicImportsIn(cur).includes('./cli.js')) cliOnlyInOtherBranch = true;
    }

    expect(runnerBranchImports).toEqual(['./sandbox-network-runner.js']);
    expect(cliOnlyInOtherBranch).toBe(true);
  });

  it('keeps pull_request and master push paths aligned and never cancels master boundary runs', () => {
    expect(workflow.on.push?.branches).toEqual(['master']);
    expect(pushPaths).toEqual(prPaths);

    const cancel = workflow.concurrency?.['cancel-in-progress'];
    const unwrap = (value: string) => value.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
    const evalCancel = (eventName: string) => (typeof cancel === 'string'
      ? isTruthy(evaluateExpression(unwrap(cancel), { github: { event_name: eventName } }, { format }))
      : cancel === true);

    expect(evalCancel('pull_request')).toBe(true);
    expect(evalCancel('push')).toBe(false);
  });

  it('has no dead/typo path patterns and excludes unrelated hot business files', () => {
    const repoFiles = [
      ...listRepoFiles('.github'),
      ...listRepoFiles('scripts'),
      ...listRepoFiles('src'),
      ...listRepoFiles('test'),
      'package.json',
      'bun.lock',
      'bunfig.toml',
      'tsconfig.json',
      'vitest.config.ts',
    ];
    const deadPatterns = prPaths.filter((pattern) => !repoFiles.some((file) => globToRegExp(pattern).test(file)));
    expect(deadPatterns, 'Stale/unmatched patterns in sandbox-network.yml paths').toEqual([]);

    const excludedHotPaths = [
      'src/worker.ts',
      'src/core/worker-pool.ts',
      'src/daemon.ts',
      'src/cli.ts',
      'src/types.ts',
      'src/services/session-store.ts',
      'src/workflows/v3/dag.ts',
      'src/i18n/zh.ts',
      'src/i18n/en.ts',
      'README.md',
      'docs/bun-ci-shards.md',
      'docs-site/docs/zh/slash-commands.md',
    ];
    for (const hotPath of excludedHotPaths) {
      expect(matchesWorkflowPaths(hotPath, prPaths), `${hotPath} should not trigger sandbox-network.yml`).toBe(false);
    }
  });
});
