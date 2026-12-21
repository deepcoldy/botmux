import './helpers/require-fenced-data-dir.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { resolveNodeExecutable } from './helpers/ts-runner.js';

function descendants(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? [path, ...descendants(path)] : [];
  });
}
// Git redirects repository discovery through GIT_DIR / GIT_WORK_TREE /
// GIT_COMMON_DIR plus object/index/config routing variables. This fixture must
// create its own metadata inside the temporary cwd even when the caller injects
// one (git hooks, CI wrappers, an outer worktree); otherwise `git init` writes
// into the external target — and can reinitialize the source checkout's real
// gitdir — while the lifecycle assertions still pass. Scrub the whole GIT_*
// family for this one init spawn only; the nested receiver runs no git calls.
export function isolatedGitInitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key];
  }
  return env;
}
function initIsolatedGitRepository(cwd: string, baseEnv: NodeJS.ProcessEnv = process.env): boolean {
  const gitInit = spawnSync('git', ['init', '-q'], { cwd, env: isolatedGitInitEnv(baseEnv), stdio: 'pipe' });
  return gitInit.status === 0;
}
function exercise(options: { archive?: boolean; failFinish?: boolean }) {
  const owned = mkdtempSync(join(tmpdir(), 'birth-fixture-hygiene-'));
  const source = process.cwd(), cwd = join(owned, 'repo'), data = join(owned, 'data'), archive = join(owned, 'evidence');
  mkdirSync(cwd); mkdirSync(data); mkdirSync(archive);
  try {
    // Only this temporary cwd can be polluted by the old fixture. Source and
    // dependencies stay read-only; Git metadata is an isolated empty repo in
    // cwd rather than a recursive copy of the repository's `.git` object store
    // (hundreds of MB on CI checkouts, which caused massive synchronous disk
    // I/O across all 3 tests and pushed bun shards past the 120s timeout; #5846).
    for (const name of ['src', 'test', 'scripts', 'node_modules']) symlinkSync(join(source, name), join(cwd, name), 'dir');
    for (const name of ['package.json', 'vitest.config.ts', 'tsconfig.json', 'tsconfig.typecheck.json']) {
      if (existsSync(join(source, name))) symlinkSync(join(source, name), join(cwd, name));
    }
    if (existsSync(join(source, '.git'))) {
      if (!initIsolatedGitRepository(cwd)) mkdirSync(join(cwd, '.git'), { recursive: true });
    }
    const env: NodeJS.ProcessEnv = { ...process.env, BOTMUX_NO_CLAIM: '1', SESSION_DATA_DIR: data };
    delete env.BIRTH_DIAGNOSTIC_EVIDENCE;
    if (options.archive) env.BIRTH_DIAGNOSTIC_EVIDENCE = archive;
    delete env.BIRTH_FIXTURE_FAIL_FINISH;
    if (options.failFinish) env.BIRTH_FIXTURE_FAIL_FINISH = '1';
    const verification = join(owned, 'cleanup-verification.json');
    const verifySetup = join(cwd, 'hygiene-verify.ts');
    writeFileSync(verifySetup, `import { afterAll, expect } from 'vitest';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
const actualRoot = process.env.SESSION_DATA_DIR!;
afterAll(() => {
  const rootPresentBeforeWrapperCleanup = existsSync(actualRoot);
  const leftover = rootPresentBeforeWrapperCleanup ? readdirSync(actualRoot).filter(name => name.startsWith('birth-correlation-')) : [];
  writeFileSync(${JSON.stringify(verification)}, JSON.stringify({ actualRoot, rootPresentBeforeWrapperCleanup, leftover }));
  expect(rootPresentBeforeWrapperCleanup, 'observe inside the live native child, before fenced-run removes its home').toBe(true);
  expect(leftover, 'each joined receiver fixture cleans its own directory before the child runner exits').toEqual([]);
});\n`);
    const verifyConfig = join(cwd, 'hygiene.config.ts');
    // Vitest 4.1 has no setupFiles CLI flag. Preserve the actual unit project's
    // complete config and both fences; append only an observational afterAll.
    writeFileSync(verifyConfig, `import original from ${JSON.stringify(join(source, 'vitest.config.ts'))};
const projects = original.test!.projects!.map((project: any) => {
  if (project.test?.name !== 'unit') return project;
  if (!project.test.setupFiles.includes('./test/unit-setup.ts') || !project.test.setupFiles.includes('./test/tmux-fence-setup.ts')) throw new Error('original unit fences missing');
  return { ...project, test: { ...project.test, setupFiles: [...project.test.setupFiles, ${JSON.stringify(verifySetup)}], sequence: { ...project.test.sequence, hooks: 'stack' } } };
});
export default { ...original, test: { ...original.test, projects } };\n`);
    const output = join(owned, 'native.json');
    // This nested command is explicitly Vitest, not a Bun-native test. Under an
    // outer bun test, process.execPath would incorrectly select Bun again.
    const vitestNode = resolveNodeExecutable();
    if (!vitestNode) throw new Error('node not found on PATH for nested Vitest fixture');
    const args = [join(source, 'scripts/fenced-run.ts'), '--', vitestNode, join(source, 'node_modules/vitest/vitest.mjs'),
      'run', '--project', 'unit', '--root', cwd, '--config', verifyConfig,
      'test/execution-capacity-birth-correlation.test.ts', '-t', 'CONTROL genuine receiver-native human births',
      '--reporter=json', `--outputFile=${output}`];
    const started = Date.now();
    // Nested Vitest starts a real receiver and joins every child. Under a full
    // 12-shard self-hosted CI burst, cold startup + nested Bun/Vitest scheduling
    // can stretch past 90s even without copying `.git`; keep a real but
    // comfortable bound well inside the outer 180s test timeout (#5846).
    const observed = spawnSync('bun', args, { cwd, env, timeout: 150000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const proof = process.env.ORDINARY_CAPACITY_EVIDENCE;
    if (proof) {
      const directory = join(proof, 'hygiene-nested', options.failFinish ? 'failure' : options.archive ? 'archive' : 'default');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ cwd, argv: args, started, ended: Date.now(),
        exit: observed.status, signal: observed.signal, error: observed.error?.message, canonicalFenceWrapper: true,
        sourceSha256: createHash('sha256').update(readFileSync(join(source, 'test/execution-capacity-birth-correlation.test.ts'))).digest('hex') }));
      writeFileSync(join(directory, 'stdout'), observed.stdout ?? ''); writeFileSync(join(directory, 'stderr'), observed.stderr ?? '');
      if (existsSync(output)) cpSync(output, join(directory, 'native.json'));
      if (existsSync(verification)) cpSync(verification, join(directory, 'cleanup-verification.json'));
      if (options.archive) cpSync(archive, join(directory, 'explicit-evidence'), { recursive: true });
    }
    if (observed.error) {
      throw new Error(`nested receiver runner failed after ${Date.now() - started}ms: ${observed.error.message}\nstdout:\n${observed.stdout ?? ''}\nstderr:\n${observed.stderr ?? ''}`, { cause: observed.error });
    }
    if (observed.signal || observed.status === null) throw new Error('nested native fixture did not reach a terminal exit');
    const exit = observed.status;
    expect(existsSync(output), 'the real correlation fixture must run and emit native JSON').toBe(true);
    const native = JSON.parse(readFileSync(output, 'utf8'));
    const nestedFailures = native.testResults.flatMap((suite: any) => suite.assertionResults ?? [])
      .flatMap((test: any) => test.failureMessages ?? []).join('\n');
    const nestedDiagnostics = `nested failures:\n${nestedFailures}\nstdout:\n${observed.stdout ?? ''}\nstderr:\n${observed.stderr ?? ''}`;
    expect(native.numPassedTests + native.numFailedTests, nestedDiagnostics).toBe(1);
    if (options.failFinish) {
      expect(exit).not.toBe(0); expect(native.numFailedTests, 'the intended finish fault must actually hit').toBe(1);
      expect(native.testResults.flatMap((suite: any) => suite.assertionResults).flatMap((test: any) => test.failureMessages ?? []).join('\n'))
        .toContain('synthetic-birth-fixture-finish-failure');
    } else { expect(exit, nestedDiagnostics).toBe(0); expect(native.numPassedTests, nestedDiagnostics).toBe(1); }
    expect(existsSync(join(cwd, 'probe-data')), 'default fixture data must never be created in cwd').toBe(false);
    expect(existsSync(verification), 'native child observes cleanup before the wrapper removes its home').toBe(true);
    const cleanup = JSON.parse(readFileSync(verification, 'utf8'));
    expect(cleanup.rootPresentBeforeWrapperCleanup).toBe(true); expect(cleanup.leftover).toEqual([]);
    const archived = descendants(archive).filter(path => /\/archives\/birth-correlation-[^/]+$/.test(path));
    if (options.archive) {
      expect(archived).toHaveLength(1);
      expect(descendants(archived[0]).some(path => existsSync(join(path, 'sessions.db'))), 'explicit evidence keeps the actual receiver SQLite archive').toBe(true);
    } else expect(archived).toEqual([]);
  } finally { rmSync(owned, { recursive: true, force: true }); }
}

describe('birth correlation fixture ownership and cleanup', () => {
  it('default real receiver lifecycle leaves no cwd or owned temporary data', () => exercise({}), 180000);
  it('explicit evidence archives the actual receiver data without retaining its working directory', () => exercise({ archive: true }), 180000);
  it('a real finish failure still joins the receiver and cleans only its owned temporary data', () => exercise({ failFinish: true }), 180000);
});

describe('isolated git init environment', () => {
  it('keeps git metadata in cwd and never writes an ambient GIT_DIR decoy', () => {
    const owned = mkdtempSync(join(tmpdir(), 'git-init-env-isolation-'));
    const cwd = join(owned, 'repo');
    const decoyGitDir = join(owned, 'decoy.git');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(decoyGitDir, { recursive: true });
    try {
      const ok = initIsolatedGitRepository(cwd, { ...process.env, GIT_DIR: decoyGitDir });
      expect(ok, 'git init must succeed with the GIT_*-scrubbed environment').toBe(true);
      expect(existsSync(join(cwd, '.git', 'HEAD')), 'git metadata must be created inside the temporary cwd').toBe(true);
      expect(readdirSync(decoyGitDir), 'an ambient GIT_DIR decoy must not receive any metadata').toEqual([]);
    } finally {
      rmSync(owned, { recursive: true, force: true });
    }
  });
});

describe('isolatedGitInitEnv scrubbing', () => {
  it('removes the whole GIT_* family regardless of case, keeps unrelated vars, and does not mutate input', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin', HOME: '/home/tester',
      GIT_DIR: '/decoy/dir',
      GIT_WORK_TREE: '/decoy/work',
      GIT_COMMON_DIR: '/decoy/common',
      GIT_OBJECT_DIRECTORY: '/decoy/objects',
      GIT_INDEX_FILE: '/decoy/index',
      GIT_CONFIG_GLOBAL: '/decoy/gitconfig',
      git_dir: '/decoy/lower-dir',
      Git_Config: '/decoy/mixed-config',
      GIT_AUTHOR_NAME: 'Not The Reviewer',
    };
    const snapshot = { ...base };
    const env = isolatedGitInitEnv(base);
    expect(Object.keys(env).every(key => !key.toUpperCase().startsWith('GIT_')), 'every GIT_* route/identity variable must be stripped').toBe(true);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/tester');
    expect(base).toEqual(snapshot);
  });
});
