import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  BINARY_TRIGGER_RULES,
  BUN_FULL_TRIGGER_RULES,
  BUN_RUNTIME_CANARY_TESTS,
  DOCS_CONSISTENCY_TESTS,
  VITEST_CORE_CANARY_TESTS,
  VITEST_FULL_TRIGGER_RULES,
  VITEST_MAX_TARGETED_CHANGED_FILES,
  VITEST_MAX_TARGETED_TESTS,
  buildReverseDependencyGraph,
  classifyBunTestMode,
  classifyChangedFiles,
  classifyDocsOnlyFiles,
  classifyVitestTestMode,
  decideCiGates,
  extractModuleDependencies,
  isDocsOnlyPath,
  isUnitTestFilePath,
  isVitestTargetedAllowedPath,
  matchBinaryTriggerPath,
  matchBunFullTriggerPath,
  matchVitestFullTriggerPath,
  resolveAffectedUnitTests,
  resolvePullRequestChangedFiles,
  stripJsComments,
} from '../scripts/ci-binary-trigger.mjs';
import { evaluateExpression, format, isTruthy } from './helpers/github-expression.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'scripts/ci-binary-trigger.mjs');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test Bot',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Bot',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function setupSyntheticPrRepo({
  baseFiles = { 'src/worker.ts': 'export const v = 1;\n', 'src/core/legacy-pm2-reaper.ts': 'export const r = 1;\n' },
  prCommits,
  extraMasterCommits = 3,
}: {
  baseFiles?: Record<string, string>;
  prCommits: Array<(work: string) => void>;
  extraMasterCommits?: number;
}) {
  const root = makeTempDir('ci-binary-trigger-');
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  git(root, ['init', '--bare', remote]);
  git(root, ['clone', remote, work]);
  git(work, ['checkout', '-b', 'master']);

  for (const [rel, content] of Object.entries(baseFiles)) writeRel(work, rel, content);
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'base']);
  git(work, ['push', 'origin', 'HEAD:refs/heads/master']);

  git(work, ['checkout', '-b', 'pr']);
  for (let i = 0; i < prCommits.length; i += 1) {
    prCommits[i]!(work);
    git(work, ['add', '-A']);
    git(work, ['commit', '-m', `pr-${i + 1}`]);
  }
  const headSha = git(work, ['rev-parse', 'HEAD']);
  git(work, ['push', 'origin', 'HEAD:refs/heads/pr']);

  git(work, ['checkout', 'master']);
  for (let i = 0; i < extraMasterCommits; i += 1) {
    // Advance master with a packaging file (package.json) to prove master-only
    // commits between branch point and merge tip never falsely trigger a PR.
    writeRel(work, 'package.json', `{"name":"botmux","rev":${i + 1}}\n`);
    git(work, ['add', '-A']);
    git(work, ['commit', '-m', `master-${i + 1}`]);
  }
  const baseSha = git(work, ['rev-parse', 'HEAD']);
  git(work, ['push', 'origin', 'HEAD:refs/heads/master']);

  git(work, ['merge', '--no-ff', headSha, '-m', `Merge ${headSha} into master`]);
  git(work, ['push', 'origin', 'HEAD:refs/pull/42/merge']);

  return { root, remote, work, baseSha, headSha };
}

function checkoutDepth(root: string, remote: string, ref: string, depth: number): string {
  const runner = join(root, `runner-d${depth}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(runner, { recursive: true });
  git(runner, ['init']);
  git(runner, ['remote', 'add', 'origin', remote]);
  git(runner, ['fetch', '--no-tags', '--prune', `--depth=${depth}`, 'origin', `+${ref}:refs/remotes/fetched/head`]);
  git(runner, ['checkout', '--force', 'refs/remotes/fetched/head']);
  return runner;
}

describe('ci-binary-trigger path classification', () => {
  it('skips binary jobs for routine business, UI, adapter, CLI, doc, and test changes', () => {
    const routine = [
      'src/worker.ts',
      'src/daemon.ts',
      'src/cli.ts',
      'src/dashboard.ts',
      'src/core/worker-pool.ts',
      'src/core/session-manager.ts',
      'src/im/lark/card-handler.ts',
      'src/adapters/cli/antigravity.ts',
      'src/dashboard/web/bot-defaults-page.tsx',
      'src/i18n/zh.ts',
      'test/worker-routing.test.ts',
      'docs/bun-ci-shards.md',
      'README.md',
    ];
    const result = classifyChangedFiles(routine);
    expect(result.runBinaries).toBe(false);
    expect(result.matched).toEqual([]);
    expect(result.changedCount).toBe(routine.length);
  });

  it.each([
    ['package.json', 'dependencies-and-build-config'],
    ['bun.lock', 'dependencies-and-build-config'],
    ['bunfig.toml', 'dependencies-and-build-config'],
    ['tsconfig.json', 'dependencies-and-build-config'],
    ['.github/workflows/ci.yml', 'ci-and-release-workflows'],
    ['.github/workflows/release.yml', 'ci-and-release-workflows'],
    ['.github/actions/setup-bun/action.yml', 'ci-and-release-workflows'],
    ['.github/actions/build-darwin-binaries/action.yml', 'ci-and-release-workflows'],
    ['build/entitlements.mac.plist', 'ci-and-release-workflows'],
    ['scripts/build-bun-binary.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/build-linux-glibc-baseline.sh', 'packaging-and-smoke-scripts'],
    ['scripts/build-dashboard.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/smoke-bun-binary.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/smoke-musl-reaper-probes.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/bun-native-embed-plugin.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/resolve-canvas-native.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/generate-dashboard-embed.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/generate-runtime-build-id.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/audit-embedded-assets.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/ci-net-retry.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/ci-binary-trigger.mjs', 'packaging-and-smoke-scripts'],
    ['scripts/sign-macos-cli-binaries.sh', 'packaging-and-smoke-scripts'],
    ['scripts/release-native-macos-desktop.sh', 'packaging-and-smoke-scripts'],
    ['scripts/prepare-macos-desktop-binaries.sh', 'packaging-and-smoke-scripts'],
    ['src/desktop/native/Sources/main.swift', 'packaging-and-smoke-scripts'],
    ['scripts/install-path-entry.mjs', 'packaging-and-smoke-scripts'],
    ['src/standalone-entry.ts', 'standalone-entrypoints'],
    ['src/worker-ipc-preload.ts', 'standalone-entrypoints'],
    ['src/index-core-only.ts', 'standalone-entrypoints'],
    ['src/index-supervisor.ts', 'standalone-entrypoints'],
    ['src/index-plugin-supervisor.ts', 'standalone-entrypoints'],
    ['src/services/statusline-command.ts', 'standalone-entrypoints'],
    ['src/services/session-ready-command.ts', 'standalone-entrypoints'],
    ['src/core/session-scoped-signal.ts', 'standalone-entrypoints'],
    ['src/core/legacy-pm2-reaper.ts', 'standalone-runtime-and-musl'],
    ['src/core/self-spawn.ts', 'standalone-runtime-and-musl'],
    ['src/core/fleet-supervisor.ts', 'standalone-runtime-and-musl'],
    ['src/core/fleet-runtime.ts', 'standalone-runtime-and-musl'],
    ['src/core/botmux-wrapper.ts', 'standalone-runtime-and-musl'],
    ['src/core/plugins/service-manager.ts', 'standalone-runtime-and-musl'],
    ['src/utils/pty.ts', 'native-loaders-and-embedded-assets'],
    ['src/adapters/backend/hc-backend.ts', 'native-loaders-and-embedded-assets'],
    ['src/cli/terminal-smoke.ts', 'native-loaders-and-embedded-assets'],
    ['src/cli/hc-smoke.ts', 'native-loaders-and-embedded-assets'],
    ['src/setup/hc-prebuilt.ts', 'native-loaders-and-embedded-assets'],
    ['src/setup/hc-prebuilt-manifest.ts', 'native-loaders-and-embedded-assets'],
    ['src/setup/hc-embedded-asset.ts', 'native-loaders-and-embedded-assets'],
    ['src/cli/screenshot-smoke.ts', 'native-loaders-and-embedded-assets'],
    ['src/utils/screenshot-renderer.ts', 'native-loaders-and-embedded-assets'],
    ['src/utils/darwin-libproc.ts', 'native-loaders-and-embedded-assets'],
    ['src/services/sqlite-compat.ts', 'native-loaders-and-embedded-assets'],
    ['src/dashboard/bot-onboarding.ts', 'native-loaders-and-embedded-assets'],
    ['src/utils/install-info.ts', 'native-loaders-and-embedded-assets'],
    ['src/utils/runtime-build-id.ts', 'native-loaders-and-embedded-assets'],
    ['src/setup/app-icon-data.ts', 'native-loaders-and-embedded-assets'],
    ['src/setup/lark-scopes.json', 'native-loaders-and-embedded-assets'],
    ['src/utils/lark-scope-catalog.ts', 'native-loaders-and-embedded-assets'],
    ['src/core/bytedcli-operation-catalog.ts', 'native-loaders-and-embedded-assets'],
    ['vendor/custom.node', 'native-loaders-and-embedded-assets'],
  ])('triggers binaries when %s changes (%s)', (file, expectedRule) => {
    expect(matchBinaryTriggerPath(file)).toBe(expectedRule);
    expect(classifyChangedFiles(['src/worker.ts', file]).runBinaries).toBe(true);
  });

  it('normalizes Windows separators and leading ./ prefixes', () => {
    expect(matchBinaryTriggerPath('.\\src\\core\\legacy-pm2-reaper.ts')).toBe('standalone-runtime-and-musl');
    expect(matchBinaryTriggerPath('./scripts/build-bun-binary.mjs')).toBe('packaging-and-smoke-scripts');
  });

  it('keeps every exact trigger path pointing to a real file in the repo', () => {
    const exactPaths = BINARY_TRIGGER_RULES.flatMap((rule) => rule.exact);
    const missing = exactPaths.filter((rel) => !existsSync(join(ROOT, rel)));
    expect(missing).toEqual([]);
  });
});

describe('ci-binary-trigger event and git diff resolution', () => {
  it('always triggers binaries on push (master) and unknown non-PR events without calling git', () => {
    let gitCalls = 0;
    const runGit = () => { gitCalls += 1; return { ok: false, stdout: '', error: 'should not run' }; };
    for (const eventName of ['push', 'workflow_dispatch', '']) {
      const decision = decideCiGates({ eventName, runGit });
      expect(decision.runBinaries).toBe(true);
      expect(decision.failClosed).toBe(false);
      expect(decision.strategy).toBe('non-pr-event');
    }
    expect(gitCalls).toBe(0);
  });

  it('skips binaries on a fetch-depth=2 PR merge commit when only business files change (even after master changed package.json)', () => {
    const repo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 2;\n'),
        (w) => writeRel(w, 'test/new-business.test.ts', 'export {};\n'),
      ],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    const decision = decideCiGates({
      eventName: 'pull_request',
      cwd: runner,
      baseRef: 'master',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(decision.runBinaries).toBe(false);
    expect(decision.failClosed).toBe(false);
    expect(decision.strategy).toBe('pr-merge-commit');
    expect(decision.changedCount).toBe(2);
  });

  it('triggers binaries on a fetch-depth=2 PR merge commit when a guarded file changes or is renamed away', () => {
    const repo = setupSyntheticPrRepo({
      prCommits: [
        (w) => {
          rmSync(join(w, 'src/core/legacy-pm2-reaper.ts'));
          writeRel(w, 'src/core/reaper-moved.ts', 'export const r = 1;\n');
        },
      ],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    const decision = decideCiGates({
      eventName: 'pull_request',
      cwd: runner,
      baseRef: 'master',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(decision.runBinaries).toBe(true);
    expect(decision.failClosed).toBe(false);
    expect(decision.strategy).toBe('pr-merge-commit');
    expect(decision.matched).toContainEqual({
      file: 'src/core/legacy-pm2-reaper.ts',
      rule: 'standalone-runtime-and-musl',
    });
  });

  it('falls back to origin/<baseRef>...HEAD and <baseSha>...HEAD when checked out directly on the PR branch', () => {
    const repo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'scripts/build-bun-binary.mjs', '// updated\n'),
      ],
    });
    git(repo.work, ['checkout', 'pr']);
    const viaOrigin = decideCiGates({
      eventName: 'pull_request',
      cwd: repo.work,
      baseRef: 'master',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(viaOrigin.runBinaries).toBe(true);
    expect(viaOrigin.failClosed).toBe(false);
    expect(viaOrigin.strategy).toBe('origin-base-ref');
    expect(viaOrigin.matched).toContainEqual({
      file: 'scripts/build-bun-binary.mjs',
      rule: 'packaging-and-smoke-scripts',
    });

    // Without origin/<baseRef>, falls back cleanly to Strategy 3 (`base-sha`).
    const viaBaseSha = decideCiGates({
      eventName: 'pull_request',
      cwd: repo.work,
      baseRef: 'nonexistent-branch',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(viaBaseSha.runBinaries).toBe(true);
    expect(viaBaseSha.failClosed).toBe(false);
    expect(viaBaseSha.strategy).toBe('base-sha');
    expect(viaBaseSha.matched).toContainEqual({
      file: 'scripts/build-bun-binary.mjs',
      rule: 'packaging-and-smoke-scripts',
    });
  });

  it('handles empty PR diffs and non-ASCII/spaced paths under -z without C-quoting corruption', () => {
    const emptyRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 2;\n'),
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 1;\n'),
      ],
    });
    const emptyRunner = checkoutDepth(emptyRepo.root, emptyRepo.remote, 'refs/pull/42/merge', 2);
    const emptyDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: emptyRunner,
      baseRef: 'master',
      baseSha: emptyRepo.baseSha,
      headSha: emptyRepo.headSha,
    });
    expect(emptyDecision.runBinaries).toBe(false);
    expect(emptyDecision.failClosed).toBe(false);
    expect(emptyDecision.changedCount).toBe(0);

    const unicodeRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'docs/中文 说明.md', 'hello\n'),
        (w) => writeRel(w, 'vendor/原生 模块/addon.node', 'bin'),
      ],
    });
    const unicodeRunner = checkoutDepth(unicodeRepo.root, unicodeRepo.remote, 'refs/pull/42/merge', 2);
    const unicodeDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: unicodeRunner,
      baseRef: 'master',
      baseSha: unicodeRepo.baseSha,
      headSha: unicodeRepo.headSha,
    });
    expect(unicodeDecision.runBinaries).toBe(true);
    expect(unicodeDecision.changedCount).toBe(2);
    expect(unicodeDecision.matched).toContainEqual({
      file: 'vendor/原生 模块/addon.node',
      rule: 'native-loaders-and-embedded-assets',
    });
  });

  it('fails closed (runBinaries=true) on fetch-depth=1 shallow checkouts or git errors', () => {
    const repo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 2;\n'),
      ],
    });
    const shallow = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 1);
    const shallowDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: shallow,
      baseRef: 'master',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(shallowDecision.runBinaries).toBe(true);
    expect(shallowDecision.failClosed).toBe(true);
    expect(shallowDecision.strategy).toBe('fail-closed');

    const nonGit = makeTempDir('ci-binary-trigger-nongit-');
    const broken = decideCiGates({
      eventName: 'pull_request',
      cwd: nonGit,
      baseRef: 'master',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(broken.runBinaries).toBe(true);
    expect(broken.failClosed).toBe(true);
    expect(broken.strategy).toBe('fail-closed');
  });

  it('classifies an issue_comment reusable dispatch via CI_EVENT_NAME even when the reserved GitHub event remains issue_comment', () => {
    const repo = setupSyntheticPrRepo({
      baseFiles: {
        'src/im/lark/card-handler.ts': 'export const card = 1;\n',
        'test/vitest-only-allowlist.json': '[]\n',
      },
      prCommits: [
        (w) => writeRel(w, 'src/im/lark/card-handler.ts', 'export const card = 2;\n'),
      ],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    symlinkSync(join(ROOT, 'node_modules'), join(runner, 'node_modules'), 'dir');
    const output = join(repo.root, 'github-output-dispatch.txt');
    const run = spawnSyncTsScript(SCRIPT, [], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        // Actions does not allow env: to replace this reserved variable. This
        // is the exact reusable-dispatch shape that used to select non-pr-event.
        GITHUB_EVENT_NAME: 'issue_comment',
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: repo.baseSha,
        PR_HEAD_SHA: repo.headSha,
        GITHUB_OUTPUT: output,
      },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('strategy=pr-merge-commit');
    expect(run.stdout).not.toContain('strategy=non-pr-event');
    expect(readFileSync(output, 'utf8')).toContain('run_binaries=false\n');
  });

  it('rejects flag-like or unsafe PR_BASE_REF values rather than passing them to git', () => {
    const seen: string[][] = [];
    const res = resolvePullRequestChangedFiles({
      baseRef: '--exec=evil',
      baseSha: 'not-a-sha',
      headSha: '',
      runGit: (args) => { seen.push(args); return { ok: false, stdout: '', error: 'nope' }; },
    });
    expect(res.ok).toBe(false);
    expect(seen).toEqual([]);
  });

  it('writes run_binaries, docs_only, bun_mode, vitest_mode, vitest_partition, and partitioned target lists when invoked as a CLI script', () => {
    // Core PR touching src/worker.ts: Vitest falls back to full allowlist, which MUST
    // promote bun_mode=full so all 2,900+ non-allowlist tests run with zero gap.
    const repo = setupSyntheticPrRepo({
      baseFiles: {
        'src/worker.ts': 'export const v = 1;\n',
        'test/vitest-only-allowlist.json': '["test/legacy-allowlist.test.ts"]\n',
        'test/legacy-allowlist.test.ts': 'export {};\n',
      },
      prCommits: [
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 3;\n'),
        (w) => writeRel(w, 'test/worker-demo.test.ts', 'export {};\n'),
      ],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    // Node's runtime-aware runner injects `--import tsx`; resolve it from this
    // temporary cwd without changing the repository's shared dependencies.
    symlinkSync(join(ROOT, 'node_modules'), join(runner, 'node_modules'), 'dir');
    const prOutput = join(repo.root, 'github-output-pr.txt');
    const prTargets = join(repo.root, 'bun-targets.txt');
    const prRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: repo.baseSha,
        PR_HEAD_SHA: repo.headSha,
        GITHUB_OUTPUT: prOutput,
        BUN_TARGET_FILES_OUT: prTargets,
      },
    });
    expect(prRun.status, prRun.stderr).toBe(0);
    expect(readFileSync(prOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=full\nvitest_mode=full\nvitest_partition=allowlist\n',
    );
    expect(existsSync(prTargets)).toBe(false);

    // Localized PR touching a dashboard component whose dependents span BOTH allowlist and Bun:
    // Vitest receives ONLY the affected allowlist file; Bun receives the non-allowlist affected
    // test + runtime canaries (disjoint partition, zero overlap).
    const localizedRepo = setupSyntheticPrRepo({
      baseFiles: {
        'src/dashboard/web/widget.tsx': 'export const Widget = () => "v1";\n',
        'test/widget-direct.test.ts': "import { Widget } from '../src/dashboard/web/widget.js';\nvoid Widget;\n",
        'test/widget-allowlist.test.ts': "import { Widget } from '../src/dashboard/web/widget.js';\nvoid Widget;\n",
        'test/unrelated.test.ts': 'export const ok = true;\n',
        'test/vitest-only-allowlist.json': '["test/widget-allowlist.test.ts"]\n',
      },
      prCommits: [
        (w) => writeRel(w, 'src/dashboard/web/widget.tsx', 'export const Widget = () => "v2";\n'),
      ],
    });
    const localizedRunner = checkoutDepth(localizedRepo.root, localizedRepo.remote, 'refs/pull/42/merge', 2);
    symlinkSync(join(ROOT, 'node_modules'), join(localizedRunner, 'node_modules'), 'dir');
    const localizedOutput = join(localizedRepo.root, 'github-output-local.txt');
    const localizedVitestTargets = join(localizedRepo.root, 'vitest-targets.txt');
    const localizedBunTargets = join(localizedRepo.root, 'bun-targets.txt');
    const localizedRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: localizedRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: localizedRepo.baseSha,
        PR_HEAD_SHA: localizedRepo.headSha,
        GITHUB_OUTPUT: localizedOutput,
        VITEST_TARGET_FILES_OUT: localizedVitestTargets,
        BUN_TARGET_FILES_OUT: localizedBunTargets,
      },
    });
    expect(localizedRun.status, localizedRun.stderr).toBe(0);
    expect(readFileSync(localizedOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=targeted\nvitest_mode=targeted\nvitest_partition=allowlist\n',
    );
    expect(readFileSync(localizedVitestTargets, 'utf8').trim().split('\n')).toEqual(['test/widget-allowlist.test.ts']);
    const writtenBunTargets = readFileSync(localizedBunTargets, 'utf8').trim().split('\n');
    expect(writtenBunTargets).toContain('test/widget-direct.test.ts');
    expect(writtenBunTargets).not.toContain('test/widget-allowlist.test.ts');
    for (const canary of BUN_RUNTIME_CANARY_TESTS) {
      expect(writtenBunTargets).toContain(canary);
    }

    // Localized PR where 0 allowlist files are affected: Vitest fast-passes via targeted-empty
    // (does not write VITEST_TARGET_FILES_OUT) while Bun runs all affected tests + canaries.
    const bunOnlyRepo = setupSyntheticPrRepo({
      baseFiles: {
        'src/dashboard/web/leaf.tsx': 'export const Leaf = () => "v1";\n',
        'test/leaf-bun.test.ts': "import { Leaf } from '../src/dashboard/web/leaf.js';\nvoid Leaf;\n",
        'test/other-allowlist.test.ts': 'export const other = true;\n',
        'test/vitest-only-allowlist.json': '["test/other-allowlist.test.ts"]\n',
      },
      prCommits: [
        (w) => writeRel(w, 'src/dashboard/web/leaf.tsx', 'export const Leaf = () => "v2";\n'),
      ],
    });
    const bunOnlyRunner = checkoutDepth(bunOnlyRepo.root, bunOnlyRepo.remote, 'refs/pull/42/merge', 2);
    symlinkSync(join(ROOT, 'node_modules'), join(bunOnlyRunner, 'node_modules'), 'dir');
    const bunOnlyOutput = join(bunOnlyRepo.root, 'github-output-bunonly.txt');
    const bunOnlyVitestTargets = join(bunOnlyRepo.root, 'vitest-targets-bunonly.txt');
    const bunOnlyBunTargets = join(bunOnlyRepo.root, 'bun-targets-bunonly.txt');
    const bunOnlyRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: bunOnlyRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: bunOnlyRepo.baseSha,
        PR_HEAD_SHA: bunOnlyRepo.headSha,
        GITHUB_OUTPUT: bunOnlyOutput,
        VITEST_TARGET_FILES_OUT: bunOnlyVitestTargets,
        BUN_TARGET_FILES_OUT: bunOnlyBunTargets,
      },
    });
    expect(bunOnlyRun.status, bunOnlyRun.stderr).toBe(0);
    expect(readFileSync(bunOnlyOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=targeted\nvitest_mode=targeted-empty\nvitest_partition=allowlist\n',
    );
    expect(existsSync(bunOnlyVitestTargets)).toBe(false);
    const bunOnlyWritten = readFileSync(bunOnlyBunTargets, 'utf8').trim().split('\n');
    expect(bunOnlyWritten).toContain('test/leaf-bun.test.ts');
    for (const canary of BUN_RUNTIME_CANARY_TESTS) {
      expect(bunOnlyWritten).toContain(canary);
    }

    const docsRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'docs-site/docs/en/slash-commands.md', '# Commands\n'),
        (w) => writeRel(w, 'docs-site/docs/zh/slash-commands.md', '# 命令\n'),
      ],
    });
    const docsRunner = checkoutDepth(docsRepo.root, docsRepo.remote, 'refs/pull/42/merge', 2);
    symlinkSync(join(ROOT, 'node_modules'), join(docsRunner, 'node_modules'), 'dir');
    const docsOutput = join(docsRepo.root, 'github-output-docs.txt');
    const docsRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: docsRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: docsRepo.baseSha,
        PR_HEAD_SHA: docsRepo.headSha,
        GITHUB_OUTPUT: docsOutput,
      },
    });
    expect(docsRun.status, docsRun.stderr).toBe(0);
    expect(readFileSync(docsOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=true\nbun_mode=skip\nvitest_mode=skip\nvitest_partition=allowlist\n',
    );

    const pushOutput = join(repo.root, 'github-output-push.txt');
    const pushRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: docsRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_OUTPUT: pushOutput,
      },
    });
    expect(pushRun.status, pushRun.stderr).toBe(0);
    expect(readFileSync(pushOutput, 'utf8')).toBe(
      'run_binaries=true\ndocs_only=false\nbun_mode=full\nvitest_mode=full\nvitest_partition=allowlist\n',
    );
  });
});

describe('docs-only fast-path classification and fail-open guarantees', () => {
  it.each([
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'LICENSE',
    'LICENSE.md',
    'LICENSE.txt',
    'LICENSE-MIT',
    'LICENSE-APACHE.txt',
    'CLAUDE.md',
    'AGENTS.md',
    'CONTEXT.md',
    'cover.svg',
    'docs/bun-ci-shards.md',
    'docs/design/2026-12-01-ci.md',
    'docs/assets/demo.png',
    'docs/assets/promo.gif',
    'docs/assets/diagram.svg',
    'docs/notes/guide.txt',
    'docs-site/README.md',
    'docs-site/docs/en/slash-commands.md',
    'docs-site/docs/zh/slash-commands.md',
    'docs-site/docs/en/guide.mdx',
    'docs-site/static/img/hero.png',
    'docs-site/static/img/video-promo.mp4',
    'gif/demo.gif',
    './docs/中文 说明.md',
    '.\\docs-site\\docs\\zh\\adapters.md',
  ])('accepts pure documentation/media path %s and keeps it disjoint from binary triggers', (file) => {
    expect(isDocsOnlyPath(file)).toBe(true);
    expect(matchBinaryTriggerPath(file)).toBeNull();
  });

  it.each([
    '',
    'src/worker.ts',
    'src/adapters/cli/CLAUDE.md',
    'test/e2e-browser/README.md',
    'test/slash-commands-doc-sync.test.ts',
    'scripts/ci-binary-trigger.mjs',
    'packages/workflow-core/README.md',
    'desktop/README.md',
    'package.json',
    'bun.lock',
    'bunfig.toml',
    '.github/workflows/ci.yml',
    '.github/workflows/docs-deploy.yml',
    'docs-site/rspress.config.ts',
    'docs-site/package.json',
    'docs-site/pnpm-lock.yaml',
    'docs-site/deploy.sh',
    'docs-site/scripts/prepare-assets.mjs',
    'docs-site/index.html',
    'docs/artifacts/bytedcli-managed-skills/install.py',
    'docs/artifacts/bytedcli-managed-skills/mindai-manifest.json',
    'docs/assets/workbench-production-e2e-results.json',
    'docs/assets/document-ask-preview.html',
    'docs/interactive/vc-meeting-agent/index.html',
    'docs/foo.ts',
    'docs/foo.tsx',
    'docs/foo.js',
    'docs/foo.mjs',
    'docs/foo.cjs',
    'docs/foo.yml',
    'docs/foo.yaml',
    'docs/foo.lock',
    'README.md.ts',
    'LICENSE.rb',
    'LICENSE.go',
    'LICENSE.xml',
    'docs/../src/worker.ts',
    '/etc/passwd',
  ])('rejects non-doc / code / config path %j from docs-only fast-path', (file) => {
    expect(isDocsOnlyPath(file)).toBe(false);
  });

  it('requires at least one changed file and rejects mixed doc + code diffs', () => {
    expect(classifyDocsOnlyFiles([])).toEqual({ docsOnly: false, changedCount: 0, nonDocFiles: [] });
    expect(classifyDocsOnlyFiles(['README.md', 'docs-site/docs/zh/slash-commands.md'])).toEqual({
      docsOnly: true,
      changedCount: 2,
      nonDocFiles: [],
    });
    expect(classifyDocsOnlyFiles(['README.md', 'src/worker.ts'])).toEqual({
      docsOnly: false,
      changedCount: 2,
      nonDocFiles: ['src/worker.ts'],
    });
    expect(classifyDocsOnlyFiles(['docs/guide.md', 'docs-site/rspress.config.ts'])).toEqual({
      docsOnly: false,
      changedCount: 2,
      nonDocFiles: ['docs-site/rspress.config.ts'],
    });
  });

  it('keeps every DOCS_CONSISTENCY_TESTS entry pointing to a real test file', () => {
    expect(DOCS_CONSISTENCY_TESTS.length).toBeGreaterThanOrEqual(2);
    const missing = DOCS_CONSISTENCY_TESTS.filter((rel) => !existsSync(join(ROOT, rel)));
    expect(missing).toEqual([]);
  });

  it('enables docs_only on pure doc PRs and fails open on mixed PRs, renames from src/, empty diffs, master pushes, and git errors', () => {
    // Pure docs PR (master advancing package.json in parallel must not poison the PR diff).
    const docsRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'docs-site/docs/en/slash-commands.md', '# EN\n'),
        (w) => writeRel(w, 'docs-site/docs/zh/slash-commands.md', '# ZH\n'),
        (w) => writeRel(w, 'README.md', '# Botmux\n'),
      ],
    });
    const docsRunner = checkoutDepth(docsRepo.root, docsRepo.remote, 'refs/pull/42/merge', 2);
    const docsDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: docsRunner,
      baseRef: 'master',
      baseSha: docsRepo.baseSha,
      headSha: docsRepo.headSha,
    });
    expect(docsDecision.docsOnly).toBe(true);
    expect(docsDecision.runBinaries).toBe(false);
    expect(docsDecision.failClosed).toBe(false);

    // Master push ALWAYS runs full suite even on the same docs-only checkout.
    const masterPush = decideCiGates({ eventName: 'push', cwd: docsRunner });
    expect(masterPush.docsOnly).toBe(false);
    expect(masterPush.runBinaries).toBe(true);

    // Shallow depth=1 fails safe (full suite + all binaries).
    const shallow = checkoutDepth(docsRepo.root, docsRepo.remote, 'refs/pull/42/merge', 1);
    const shallowDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: shallow,
      baseRef: 'master',
      baseSha: docsRepo.baseSha,
      headSha: docsRepo.headSha,
    });
    expect(shallowDecision.docsOnly).toBe(false);
    expect(shallowDecision.runBinaries).toBe(true);
    expect(shallowDecision.failClosed).toBe(true);

    // Mixed docs + code PR runs full suite.
    const mixedRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'README.md', '# updated\n'),
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 99;\n'),
      ],
    });
    const mixedRunner = checkoutDepth(mixedRepo.root, mixedRepo.remote, 'refs/pull/42/merge', 2);
    const mixedDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: mixedRunner,
      baseRef: 'master',
      baseSha: mixedRepo.baseSha,
      headSha: mixedRepo.headSha,
    });
    expect(mixedDecision.docsOnly).toBe(false);
    expect(mixedDecision.nonDocFiles).toEqual(['src/worker.ts']);

    // Deleting/renaming a src file into docs/ emits src/worker.ts under --no-renames -> full suite.
    const renameRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => {
          rmSync(join(w, 'src/worker.ts'));
          writeRel(w, 'docs/worker-notes.md', '# moved\n');
        },
      ],
    });
    const renameRunner = checkoutDepth(renameRepo.root, renameRepo.remote, 'refs/pull/42/merge', 2);
    const renameDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: renameRunner,
      baseRef: 'master',
      baseSha: renameRepo.baseSha,
      headSha: renameRepo.headSha,
    });
    expect(renameDecision.docsOnly).toBe(false);
    expect(renameDecision.nonDocFiles).toContain('src/worker.ts');

    // Empty PR diff fails open to full suite.
    const emptyRepo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'README.md', '# temp\n'),
        (w) => rmSync(join(w, 'README.md')),
      ],
    });
    const emptyRunner = checkoutDepth(emptyRepo.root, emptyRepo.remote, 'refs/pull/42/merge', 2);
    const emptyDecision = decideCiGates({
      eventName: 'pull_request',
      cwd: emptyRunner,
      baseRef: 'master',
      baseSha: emptyRepo.baseSha,
      headSha: emptyRepo.headSha,
    });
    expect(emptyDecision.docsOnly).toBe(false);
    expect(emptyDecision.changedCount).toBe(0);
  });
});

// 源码结构护栏(K4)：核对 ci.yml 中 build 输出、三个 bun-binary* job 与纯文档快速通道的依赖和触发表达式一致性。
describe('ci.yml — binary jobs gate on build, docs-only fast-path, and parallel shard queueing', () => {
  type CiStep = {
    name?: string;
    id?: string;
    if?: string;
    uses?: string;
    with?: Record<string, unknown>;
    run?: string;
    env?: Record<string, string>;
  };
  type CiJob = {
    name?: string;
    needs?: string | string[];
    if?: string;
    outputs?: Record<string, string>;
    'timeout-minutes'?: number;
    strategy?: { matrix?: { shard?: number[] } };
    steps?: CiStep[];
  };

  const ci = parseYaml(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
    jobs: Record<string, CiJob>;
  };
  const unwrap = (expr: string) => expr.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
  const stepRuns = (step: CiStep | undefined, context: Record<string, unknown>) => {
    if (!step) return false;
    if (!step.if) return true;
    return isTruthy(evaluateExpression(unwrap(step.if), context, { format, always: () => true }));
  };
  const gateSteps = (['build', 'test', 'bun-test-shards'] as const).map((jobId) => {
    const step = (ci.jobs[jobId]?.steps ?? []).find(s => s.run?.includes('ci-binary-trigger-base.mjs'));
    expect(step, `${jobId} must use the trusted base classifier`).toBeDefined();
    return step!;
  });
  const trustedGateRun = gateSteps[0]!.run!;

  it('pins all three producer gates to the same trusted HEAD^1 classifier with fail-safe outputs and an unreserved event override', () => {
    expect(new Set(gateSteps.map(step => step.run)).size).toBe(1);
    for (const step of gateSteps) {
      expect(step.env?.CI_EVENT_NAME).toBe("${{ inputs.head_sha != '' && 'pull_request' || github.event_name }}");
      expect(step.env).not.toHaveProperty('GITHUB_EVENT_NAME');
    }
    expect(trustedGateRun).toContain('${CI_EVENT_NAME}');
    expect(trustedGateRun).not.toContain('${GITHUB_EVENT_NAME}');
    expect(trustedGateRun).toContain("git show 'HEAD^1:scripts/ci-binary-trigger.mjs'");
    expect(trustedGateRun).toContain("'HEAD^2^{commit}'");
    expect(trustedGateRun).toContain("'HEAD^3^{commit}'");
    expect(trustedGateRun).toContain('node "$RUNNER_TEMP/ci-binary-trigger-base.mjs"');
    expect(trustedGateRun).toContain('emit true false full full allowlist');
    expect(trustedGateRun).toContain('vitest_partition=allowlist');
    expect(trustedGateRun).toContain('bun_mode=full');
    expect(trustedGateRun).toContain('vitest_mode=full');
    expect(trustedGateRun).not.toContain('node scripts/ci-binary-trigger.mjs');
  });

  it('executes the base classifier instead of the PR classifier, upgrades pre-partition bases, and fails closed on unverified merges', () => {
    const classifier = (label: string, output: string) => [
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(process.env.GITHUB_OUTPUT, ${JSON.stringify(output)});`,
      `console.log(${JSON.stringify(label)});`,
      '',
    ].join('\n');
    const oldBase = classifier('BASE_WITHOUT_DOCS_OUTPUT', 'run_binaries=false\n');
    const untrustedHead = classifier('PR_UNTRUSTED_CLASSIFIER', 'run_binaries=false\ndocs_only=true\nbun_mode=skip\nvitest_mode=targeted\nvitest_partition=allowlist\n');
    const repo = setupSyntheticPrRepo({
      baseFiles: { 'scripts/ci-binary-trigger.mjs': oldBase },
      prCommits: [(work) => {
        writeRel(work, 'scripts/ci-binary-trigger.mjs', untrustedHead);
        writeRel(work, 'README.md', '# docs\n');
      }],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    const output = join(repo.root, 'trusted-gate-output.txt');
    const stdout = execFileSync('bash', ['-euc', trustedGateRun], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: repo.baseSha,
        PR_HEAD_SHA: repo.headSha,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: makeTempDir('ci-trusted-gate-runner-temp-'),
      },
    });
    expect(stdout).toContain('BASE_WITHOUT_DOCS_OUTPUT');
    expect(stdout).not.toContain('PR_UNTRUSTED_CLASSIFIER');
    // The base predates docs_only / bun_mode / vitest_mode / vitest_partition: absence becomes full-CI values.
    expect(readFileSync(output, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=full\nvitest_mode=full\nvitest_partition=allowlist\n',
    );

    // A pre-partition base emitting bun_mode=targeted + vitest_mode=full (or targeted) WITHOUT
    // vitest_partition=allowlist MUST fail safe to full on BOTH legs so non-allowlist tests are never skipped.
    const prePartitionBase = classifier(
      'BASE_PRE_PARTITION',
      'run_binaries=false\ndocs_only=false\nbun_mode=targeted\nvitest_mode=targeted\n',
    );
    const prePartitionRepo = setupSyntheticPrRepo({
      baseFiles: { 'scripts/ci-binary-trigger.mjs': prePartitionBase },
      prCommits: [(work) => writeRel(work, 'src/dashboard/web/a.tsx', 'export const a = 1;\n')],
    });
    const prePartitionRunner = checkoutDepth(prePartitionRepo.root, prePartitionRepo.remote, 'refs/pull/42/merge', 2);
    const prePartitionOutput = join(prePartitionRepo.root, 'pre-partition-output.txt');
    const prePartitionOut = execFileSync('bash', ['-euc', trustedGateRun], {
      cwd: prePartitionRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: prePartitionRepo.baseSha,
        PR_HEAD_SHA: prePartitionRepo.headSha,
        GITHUB_OUTPUT: prePartitionOutput,
        RUNNER_TEMP: makeTempDir('ci-pre-partition-runner-temp-'),
      },
    });
    expect(prePartitionOut).toContain('BASE_PRE_PARTITION');
    expect(prePartitionOut).toContain('predates vitest_partition=allowlist');
    expect(readFileSync(prePartitionOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=full\nvitest_mode=full\nvitest_partition=allowlist\n',
    );

    const fallbackOutput = join(repo.root, 'unverified-gate-output.txt');
    execFileSync('bash', ['-euc', trustedGateRun], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: repo.baseSha,
        PR_HEAD_SHA: '0'.repeat(40),
        GITHUB_OUTPUT: fallbackOutput,
        RUNNER_TEMP: makeTempDir('ci-unverified-gate-runner-temp-'),
      },
    });
    expect(readFileSync(fallbackOutput, 'utf8')).toBe(
      'run_binaries=true\ndocs_only=false\nbun_mode=full\nvitest_mode=full\nvitest_partition=allowlist\n',
    );
  });

  it('allows a trusted base classifier to enable docs-only and split targeted-empty fast-paths without consulting the PR version', () => {
    const trustedBase = [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.GITHUB_OUTPUT, 'run_binaries=false\\ndocs_only=true\\nbun_mode=skip\\nvitest_mode=skip\\n');",
      "console.log('BASE_WITH_DOCS_OUTPUT');",
      '',
    ].join('\n');
    const untrustedHead = [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.GITHUB_OUTPUT, 'run_binaries=true\\ndocs_only=false\\nbun_mode=full\\nvitest_mode=full\\n');",
      "console.log('PR_UNTRUSTED_CLASSIFIER');",
      '',
    ].join('\n');
    const repo = setupSyntheticPrRepo({
      baseFiles: { 'scripts/ci-binary-trigger.mjs': trustedBase },
      prCommits: [(work) => writeRel(work, 'scripts/ci-binary-trigger.mjs', untrustedHead)],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    const output = join(repo.root, 'trusted-docs-gate-output.txt');
    const stdout = execFileSync('bash', ['-euc', trustedGateRun], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: repo.baseSha,
        PR_HEAD_SHA: repo.headSha,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: makeTempDir('ci-trusted-docs-gate-runner-temp-'),
      },
    });
    expect(stdout).toContain('BASE_WITH_DOCS_OUTPUT');
    expect(stdout).not.toContain('PR_UNTRUSTED_CLASSIFIER');
    expect(readFileSync(output, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=true\nbun_mode=skip\nvitest_mode=skip\nvitest_partition=allowlist\n',
    );

    const trustedSplitBase = [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.GITHUB_OUTPUT, 'run_binaries=false\\ndocs_only=false\\nbun_mode=targeted\\nvitest_mode=targeted-empty\\nvitest_partition=allowlist\\n');",
      "console.log('BASE_SPLIT_TARGETED_EMPTY');",
      '',
    ].join('\n');
    const splitRepo = setupSyntheticPrRepo({
      baseFiles: { 'scripts/ci-binary-trigger.mjs': trustedSplitBase },
      prCommits: [(work) => writeRel(work, 'src/dashboard/web/b.tsx', 'export const b = 1;\n')],
    });
    const splitRunner = checkoutDepth(splitRepo.root, splitRepo.remote, 'refs/pull/42/merge', 2);
    const splitOutput = join(splitRepo.root, 'trusted-split-output.txt');
    const splitStdout = execFileSync('bash', ['-euc', trustedGateRun], {
      cwd: splitRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: splitRepo.baseSha,
        PR_HEAD_SHA: splitRepo.headSha,
        GITHUB_OUTPUT: splitOutput,
        RUNNER_TEMP: makeTempDir('ci-trusted-split-runner-temp-'),
      },
    });
    expect(splitStdout).toContain('BASE_SPLIT_TARGETED_EMPTY');
    expect(readFileSync(splitOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=targeted\nvitest_mode=targeted-empty\nvitest_partition=allowlist\n',
    );

    // Belt-and-suspenders: even with vitest_partition=allowlist, an invalid non-docs skip
    // or mismatched vitest_mode=full + bun_mode=targeted must promote BOTH legs to full.
    const inconsistentBase = [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.GITHUB_OUTPUT, 'run_binaries=false\\ndocs_only=false\\nbun_mode=targeted\\nvitest_mode=full\\nvitest_partition=allowlist\\n');",
      '',
    ].join('\n');
    const inconsistentRepo = setupSyntheticPrRepo({
      baseFiles: { 'scripts/ci-binary-trigger.mjs': inconsistentBase },
      prCommits: [(work) => writeRel(work, 'src/dashboard/web/c.tsx', 'export const c = 1;\n')],
    });
    const inconsistentRunner = checkoutDepth(inconsistentRepo.root, inconsistentRepo.remote, 'refs/pull/42/merge', 2);
    const inconsistentOutput = join(inconsistentRepo.root, 'inconsistent-output.txt');
    execFileSync('bash', ['-euc', trustedGateRun], {
      cwd: inconsistentRunner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        CI_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: inconsistentRepo.baseSha,
        PR_HEAD_SHA: inconsistentRepo.headSha,
        GITHUB_OUTPUT: inconsistentOutput,
        RUNNER_TEMP: makeTempDir('ci-inconsistent-runner-temp-'),
      },
    });
    expect(readFileSync(inconsistentOutput, 'utf8')).toBe(
      'run_binaries=false\ndocs_only=false\nbun_mode=full\nvitest_mode=full\nvitest_partition=allowlist\n',
    );
  });

  it('computes run_binaries and docs_only inside build using fetch-depth: 2 and audits domains on docs-only PRs', () => {
    const build = ci.jobs.build;
    expect(build).toBeDefined();
    const checkout = (build.steps ?? []).find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(2);

    const gate = (build.steps ?? []).find((s) => s.run?.includes('scripts/ci-binary-trigger.mjs'));
    expect(gate?.id).toBeTruthy();
    expect(build.outputs?.run_binaries).toBe(`\${{ steps.${gate!.id}.outputs.run_binaries }}`);
    expect(build.outputs?.docs_only).toBe(`\${{ steps.${gate!.id}.outputs.docs_only }}`);
    expect(build.outputs?.bun_mode).toBe(`\${{ steps.${gate!.id}.outputs.bun_mode }}`);

    const domainAudit = (build.steps ?? []).find((s) => s.run?.includes('scripts/audit-public-domains.mjs'));
    const fullBuild = (build.steps ?? []).find((s) => s.run?.trim() === 'bun run build');
    const workflowCore = (build.steps ?? []).find((s) => s.run?.trim() === 'bun run workflow-core:test');
    expect(domainAudit).toBeDefined();
    expect(fullBuild).toBeDefined();
    expect(workflowCore).toBeDefined();

    const ctx = (docsOnly: string) => ({ steps: { [gate!.id!]: { outputs: { docs_only: docsOnly } } } });
    expect(stepRuns(domainAudit, ctx('true'))).toBe(true);
    expect(stepRuns(fullBuild, ctx('true'))).toBe(false);
    expect(stepRuns(workflowCore, ctx('true'))).toBe(false);

    for (const nonDocs of ['false', '']) {
      expect(stepRuns(domainAudit, ctx(nonDocs))).toBe(false);
      expect(stepRuns(fullBuild, ctx(nonDocs))).toBe(true);
      expect(stepRuns(workflowCore, ctx(nonDocs))).toBe(true);
    }
  });

  it('keeps test and bun-test-shards parallel with build (no needs: build) and evaluates docs-only fast-path per shard', () => {
    // Design invariant: test and bun-test-shards MUST NOT wait on build, or code
    // PRs suffer a second runner-queue wait after build completes.
    expect(ci.jobs.test.needs).toBeUndefined();
    expect(ci.jobs['bun-test-shards'].needs).toBeUndefined();

    // Vitest shards
    const testSteps = ci.jobs.test.steps ?? [];
    const testCheckout = testSteps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(testCheckout?.with?.['fetch-depth']).toBe(2);
    const testGate = testSteps.find((s) => s.run?.includes('scripts/ci-binary-trigger.mjs'));
    expect(testGate?.id).toBeTruthy();
    expect(testGate?.env?.VITEST_TARGET_FILES_OUT).toBe('${{ runner.temp }}/vitest-target-files.txt');

    const docsSkipStep = testSteps.find((s) => s.name?.includes('Docs-only fast-path skip'));
    const targetedSkipStep = testSteps.find((s) => s.name?.includes('Targeted Vitest fast-path skip'));
    const targetedEmptyStep = testSteps.find((s) => s.name?.includes('Targeted Vitest fast-pass'));
    const bwrapStep = testSteps.find((s) => s.run?.includes('scripts/ci-enable-bwrap.sh'));
    const setupBun = testSteps.find((s) => s.uses === './.github/actions/setup-bun');
    const bunInstall = testSteps.find((s) => s.run?.includes('bun install --frozen-lockfile'));
    const buildStep = testSteps.find((s) => s.run?.trim() === 'bun run build');
    const docTests = testSteps.find((s) => s.name?.includes('Doc consistency tests'));
    const targetedTests = testSteps.find((s) => s.run?.includes('scripts/run-vitest-targeted.mjs'));
    const unitShard = testSteps.find((s) => s.run?.includes('--shard='));
    expect(targetedSkipStep?.run).toContain('[vitest-targeted]');
    expect(targetedEmptyStep?.run).toContain('0 allowlist files affected');
    expect(targetedTests?.run).toContain('--files-from "$RUNNER_TEMP/vitest-target-files.txt"');
    expect(unitShard?.env?.BOTMUX_VITEST_ALLOWLIST_ONLY).toBe('1');
    // A fully migrated [] allowlist is successful in full/master mode too;
    // match the positive flag itself rather than accepting '=false'.
    expect(unitShard?.run).toMatch(/--passWithNoTests(?:=true)?(?:\s|$)/);
    expect(unitShard?.run).not.toContain('--passWithNoTests=false');
    expect(docTests?.run).toBeTruthy();
    for (const docTest of DOCS_CONSISTENCY_TESTS) {
      expect(docTests!.run).toContain(docTest);
    }

    const emptyList = testSteps.find((s) => s.run?.includes('test/vitest-only-allowlist.json') && s.id);
    expect(emptyList?.id).toBeTruthy();
    const testCtx = (docsOnly: string, vitestMode: string, shard: number, nothingToRun = false) => ({
      steps: {
        [testGate!.id!]: { outputs: { docs_only: docsOnly, vitest_mode: vitestMode } },
        [emptyList!.id!]: { outputs: nothingToRun ? { empty: 'true' } : {} },
      },
      matrix: { shard },
    });
    // An empty Vitest-only list: no shard installs, builds or starts Vitest, in any mode.
    // A docs-only PR still runs its doc tests; a missing output (above) keeps the full leg.
    for (const shard of [1, 2]) {
      for (const mode of ['full', 'targeted', 'targeted-empty']) {
        for (const step of [bwrapStep, setupBun, bunInstall, buildStep, unitShard]) {
          expect(stepRuns(step, testCtx('false', mode, shard, true)), `${mode} ${shard} ${step?.run ?? step?.uses}`).toBe(false);
        }
      }
    }
    expect(stepRuns(bunInstall, testCtx('true', 'skip', 1, true))).toBe(true);
    expect(stepRuns(docTests, testCtx('true', 'skip', 1, true))).toBe(true);
    // The step itself: only a readable, truly empty array may report "nothing to run".
    const probe = (list: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'vitest-only-'));
      try {
        mkdirSync(join(dir, 'test'));
        writeFileSync(join(dir, 'test/vitest-only-allowlist.json'), list);
        const output = join(dir, 'output');
        writeFileSync(output, '');
        const run = spawnSync('bash', ['-c', emptyList!.run!.replaceAll('${{ matrix.shard }}', '1')], {
          cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8',
        });
        return { ok: run.status === 0, output: readFileSync(output, 'utf8').trim() };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    };
    expect(probe('[]')).toEqual({ ok: true, output: 'empty=true' });
    expect(probe('["test/a.test.ts"]')).toEqual({ ok: true, output: '' });
    expect(probe('{}').ok).toBe(false);
    expect(probe('not json').ok).toBe(false);
    // Shard 1 on docs-only PR: installs deps and runs all doc consistency tests, skips build, bwrap & unit shards.
    expect(stepRuns(docsSkipStep, testCtx('true', 'skip', 1))).toBe(false);
    expect(stepRuns(targetedSkipStep, testCtx('true', 'skip', 1))).toBe(false);
    expect(stepRuns(targetedEmptyStep, testCtx('true', 'skip', 1))).toBe(false);
    expect(stepRuns(bwrapStep, testCtx('true', 'skip', 1))).toBe(false);
    expect(stepRuns(setupBun, testCtx('true', 'skip', 1))).toBe(true);
    expect(stepRuns(bunInstall, testCtx('true', 'skip', 1))).toBe(true);
    expect(stepRuns(buildStep, testCtx('true', 'skip', 1))).toBe(false);
    expect(stepRuns(docTests, testCtx('true', 'skip', 1))).toBe(true);
    expect(stepRuns(targetedTests, testCtx('true', 'skip', 1))).toBe(false);
    expect(stepRuns(unitShard, testCtx('true', 'skip', 1))).toBe(false);

    // Extra shard on docs-only PR (should matrix ever scale >1): skips bun setup/install/build/tests.
    expect(stepRuns(docsSkipStep, testCtx('true', 'skip', 2))).toBe(true);
    expect(stepRuns(targetedSkipStep, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(targetedEmptyStep, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(bwrapStep, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(setupBun, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(bunInstall, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(buildStep, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(docTests, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(targetedTests, testCtx('true', 'skip', 2))).toBe(false);
    expect(stepRuns(unitShard, testCtx('true', 'skip', 2))).toBe(false);

    // Targeted Vitest PR (non-empty allowlist intersection): shard 1 runs targeted allowlist tests; shard 2 fast-exits.
    expect(stepRuns(docsSkipStep, testCtx('false', 'targeted', 1))).toBe(false);
    expect(stepRuns(targetedSkipStep, testCtx('false', 'targeted', 1))).toBe(false);
    expect(stepRuns(targetedEmptyStep, testCtx('false', 'targeted', 1))).toBe(false);
    expect(stepRuns(bwrapStep, testCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(setupBun, testCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(bunInstall, testCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(buildStep, testCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(docTests, testCtx('false', 'targeted', 1))).toBe(false);
    expect(stepRuns(targetedTests, testCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(unitShard, testCtx('false', 'targeted', 1))).toBe(false);
    expect(stepRuns(docsSkipStep, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(targetedSkipStep, testCtx('false', 'targeted', 2))).toBe(true);
    expect(stepRuns(targetedEmptyStep, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(bwrapStep, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(setupBun, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(bunInstall, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(buildStep, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(docTests, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(targetedTests, testCtx('false', 'targeted', 2))).toBe(false);
    expect(stepRuns(unitShard, testCtx('false', 'targeted', 2))).toBe(false);

    // Targeted Vitest fast-pass (0 allowlist files affected): skips bwrap/bun/install/build/tests completely.
    expect(stepRuns(docsSkipStep, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(targetedSkipStep, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(targetedEmptyStep, testCtx('false', 'targeted-empty', 1))).toBe(true);
    expect(stepRuns(bwrapStep, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(setupBun, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(bunInstall, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(buildStep, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(docTests, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(targetedTests, testCtx('false', 'targeted-empty', 1))).toBe(false);
    expect(stepRuns(unitShard, testCtx('false', 'targeted-empty', 1))).toBe(false);

    // Full mode (master push / core PR / missing output / invalid skip without docs_only): runs allowlist shard.
    for (const [docsOnly, vitestMode] of [['false', 'full'], ['false', ''], ['', ''], ['false', 'skip']] as const) {
      expect(stepRuns(docsSkipStep, testCtx(docsOnly, vitestMode, 1))).toBe(false);
      expect(stepRuns(targetedSkipStep, testCtx(docsOnly, vitestMode, 1))).toBe(false);
      expect(stepRuns(targetedEmptyStep, testCtx(docsOnly, vitestMode, 1))).toBe(false);
      expect(stepRuns(bwrapStep, testCtx(docsOnly, vitestMode, 1))).toBe(true);
      expect(stepRuns(setupBun, testCtx(docsOnly, vitestMode, 1))).toBe(true);
      expect(stepRuns(bunInstall, testCtx(docsOnly, vitestMode, 1))).toBe(true);
      expect(stepRuns(buildStep, testCtx(docsOnly, vitestMode, 1))).toBe(true);
      expect(stepRuns(docTests, testCtx(docsOnly, vitestMode, 1))).toBe(false);
      expect(stepRuns(targetedTests, testCtx(docsOnly, vitestMode, 1))).toBe(false);
      expect(stepRuns(unitShard, testCtx(docsOnly, vitestMode, 1))).toBe(true);
    }

    // Bun shards + aggregator
    const bunSteps = ci.jobs['bun-test-shards'].steps ?? [];
    const bunCheckout = bunSteps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(bunCheckout?.with?.['fetch-depth']).toBe(2);
    const bunGate = bunSteps.find((s) => s.run?.includes('scripts/ci-binary-trigger.mjs'));
    expect(bunGate?.id).toBeTruthy();
    expect(bunGate?.env?.BUN_TARGET_FILES_OUT).toBe('${{ runner.temp }}/bun-target-files.txt');

    const bunInstallStep = bunSteps.find((s) => s.run?.includes('bun install --frozen-lockfile'));
    const bunTargetedStep = bunSteps.find((s) => s.run?.includes('--files-from'));
    const bunSuiteStep = bunSteps.find((s) => s.run?.includes('--shard='));
    const bunUploadStep = bunSteps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(bunTargetedStep).toBeDefined();
    expect(bunSuiteStep).toBeDefined();

    const bunCtx = (docsOnly: string, bunMode: string, shard: number) => ({
      steps: { [bunGate!.id!]: { outputs: { docs_only: docsOnly, bun_mode: bunMode } } },
      matrix: { shard },
    });

    const bunShardIndexes = ci.jobs['bun-test-shards'].strategy?.matrix?.shard ?? [];
    expect(bunShardIndexes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    // Docs-only PR skips every shard completely.
    for (const shard of bunShardIndexes) {
      expect(stepRuns(bunInstallStep, bunCtx('true', 'skip', shard))).toBe(false);
      expect(stepRuns(bunTargetedStep, bunCtx('true', 'skip', shard))).toBe(false);
      expect(stepRuns(bunSuiteStep, bunCtx('true', 'skip', shard))).toBe(false);
      expect(stepRuns(bunUploadStep, bunCtx('true', 'skip', shard))).toBe(false);
    }

    // Targeted PR: shard 1 installs/builds and runs targeted tests only; every other shard exits immediately.
    expect(stepRuns(bunInstallStep, bunCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(bunTargetedStep, bunCtx('false', 'targeted', 1))).toBe(true);
    expect(stepRuns(bunSuiteStep, bunCtx('false', 'targeted', 1))).toBe(false);
    expect(stepRuns(bunUploadStep, bunCtx('false', 'targeted', 1))).toBe(false);
    for (const shard of bunShardIndexes.slice(1)) {
      expect(stepRuns(bunInstallStep, bunCtx('false', 'targeted', shard))).toBe(false);
      expect(stepRuns(bunTargetedStep, bunCtx('false', 'targeted', shard))).toBe(false);
      expect(stepRuns(bunSuiteStep, bunCtx('false', 'targeted', shard))).toBe(false);
      expect(stepRuns(bunUploadStep, bunCtx('false', 'targeted', shard))).toBe(false);
    }

    // Full mode (master push / sensitive PR / fail-open empty output): every shard runs full suite + uploads timings.
    for (const [docsOnly, bunMode] of [['false', 'full'], ['false', ''], ['', '']] as const) {
      for (const shard of bunShardIndexes) {
        expect(stepRuns(bunInstallStep, bunCtx(docsOnly, bunMode, shard))).toBe(true);
        expect(stepRuns(bunTargetedStep, bunCtx(docsOnly, bunMode, shard))).toBe(false);
        expect(stepRuns(bunSuiteStep, bunCtx(docsOnly, bunMode, shard))).toBe(true);
        expect(stepRuns(bunUploadStep, bunCtx(docsOnly, bunMode, shard))).toBe(true);
      }
    }

    // Aggregator `bun-test` consumes build's trusted classification and never
    // synthesizes the PR head. Full runs check out only trusted base scripts.
    const aggSteps = ci.jobs['bun-test'].steps ?? [];
    expect(aggSteps.some((step) => step.name === 'Synthesize verified PR test merge')).toBe(false);
    expect(aggSteps.some((step) => step.run?.includes('ci-binary-trigger-base.mjs'))).toBe(false);
    const aggCheckout = aggSteps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(aggCheckout?.with?.['fetch-depth']).toBe(1);
    expect(aggCheckout?.with?.ref).toBe('${{ inputs.base_sha || github.event.pull_request.base.sha || github.sha }}');
    expect(aggCheckout?.with?.path).toBe('.ci-trusted-scripts');
    for (const script of ['merge-bun-test-timings.mjs', 'bun-test-shards.mjs', 'duration-shards.mjs']) {
      expect(String(aggCheckout?.with?.['sparse-checkout'] ?? '')).toContain(`scripts/${script}`);
    }
    const aggDownload = aggSteps.find((s) => s.uses?.startsWith('actions/download-artifact@'));
    const aggMerge = aggSteps.find((s) => s.run?.includes('merge-bun-test-timings.mjs'));
    expect(aggMerge?.run).toContain('.ci-trusted-scripts/scripts/merge-bun-test-timings.mjs');
    const aggUpload = aggSteps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    const aggCtx = (docsOnly: string, bunMode: string) => ({
      needs: { build: { outputs: { docs_only: docsOnly, bun_mode: bunMode } } },
    });

    for (const [docsOnly, bunMode] of [['true', 'skip'], ['false', 'targeted'], ['false', 'skip']] as const) {
      expect(stepRuns(aggDownload, aggCtx(docsOnly, bunMode))).toBe(false);
      expect(stepRuns(aggMerge, aggCtx(docsOnly, bunMode))).toBe(false);
      expect(stepRuns(aggUpload, aggCtx(docsOnly, bunMode))).toBe(false);
    }
    for (const [docsOnly, bunMode] of [['false', 'full'], ['false', ''], ['', '']] as const) {
      expect(stepRuns(aggDownload, aggCtx(docsOnly, bunMode))).toBe(true);
      expect(stepRuns(aggMerge, aggCtx(docsOnly, bunMode))).toBe(true);
      expect(stepRuns(aggUpload, aggCtx(docsOnly, bunMode))).toBe(true);
    }
  });

  it('validates BUN_FULL_TRIGGER_RULES paths, BUN_RUNTIME_CANARY_TESTS existence, and bun_mode classification', () => {
    const exactPaths = BUN_FULL_TRIGGER_RULES.flatMap((r) => r.exact);
    expect(exactPaths.filter((rel) => !existsSync(join(ROOT, rel)))).toEqual([]);
    expect(BUN_RUNTIME_CANARY_TESTS.length).toBeGreaterThanOrEqual(8);
    expect(BUN_RUNTIME_CANARY_TESTS.filter((rel) => !existsSync(join(ROOT, rel)))).toEqual([]);

    expect(isUnitTestFilePath('test/foo.test.ts')).toBe(true);
    expect(isUnitTestFilePath('test/desktop/bar.spec.ts')).toBe(true);
    expect(isUnitTestFilePath('test/e2e-browser/chat.test.ts')).toBe(false);
    expect(isUnitTestFilePath('test/foo.e2e.ts')).toBe(false);
    expect(isUnitTestFilePath('src/worker.ts')).toBe(false);

    // Routine PR -> targeted (changed tests + runtime canaries)
    const routine = classifyBunTestMode(['src/worker.ts', 'test/worker-routing.test.ts']);
    expect(routine.bunMode).toBe('targeted');
    expect(routine.changedUnitTests).toEqual(['test/worker-routing.test.ts']);
    expect(routine.bunTargetFiles).toContain('test/worker-routing.test.ts');
    for (const c of BUN_RUNTIME_CANARY_TESTS) expect(routine.bunTargetFiles).toContain(c);

    // Bun-sensitive, allowlist, or binary-triggering PR -> full
    for (const sensitive of [
      'scripts/run-bun-tests.mjs',
      'scripts/bun-test-batch.mjs',
      'scripts/bun-test-lanes.mjs',
      'test/bun-test-shim.ts',
      'test/bun-foo.test.ts',
      'test/vitest-only-allowlist.json',
      'src/adapters/backend/sandbox.ts',
      'src/core/sandbox-network-policy.ts',
      'src/utils/atomic-write.ts',
      'src/im/lark/client.ts',
      'package.json',
      '.github/workflows/ci.yml',
    ]) {
      expect(matchBunFullTriggerPath(sensitive)).toBeTruthy();
      expect(classifyBunTestMode(['src/worker.ts', sensitive]).bunMode).toBe('full');
    }

    // Empty diff -> full (fail-safe); docsOnly -> skip
    expect(classifyBunTestMode([]).bunMode).toBe('full');
    expect(classifyBunTestMode(['README.md'], { docsOnly: true }).bunMode).toBe('skip');
  });

  it.each(['bun-binary', 'bun-binary-musl', 'bun-binary-darwin'])(
    '%s depends on build and evaluates correctly across push vs pull_request',
    (jobId) => {
      const job = ci.jobs[jobId];
      expect(job).toBeDefined();
      const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
      expect(needs).toContain('build');
      expect(job.if).toBeTruthy();
      const rawExpr = unwrap(job.if!);
      // Must NOT override GitHub's implicit success() check on `needs: build`, so
      // a broken or cancelled build never spins up the 3 heavy packaging runners.
      expect(rawExpr).not.toMatch(/\b(?:always|failure|cancelled)\s*\(/);

      const evalIf = (eventName: string, runBinaries: string) => isTruthy(evaluateExpression(rawExpr, {
        github: { event_name: eventName },
        needs: { build: { outputs: { run_binaries: runBinaries } } },
      }, { format }));

      expect(evalIf('push', 'true')).toBe(true);
      expect(evalIf('push', 'false')).toBe(true);
      expect(evalIf('workflow_dispatch', 'false')).toBe(true);
      expect(evalIf('pull_request', 'true')).toBe(true);
      // Fail-closed: an empty or missing run_binaries output must still run binaries.
      expect(evalIf('pull_request', '')).toBe(true);
      expect(evalIf('pull_request', 'false')).toBe(false);
    },
  );

  it('keeps Ruleset required check names (`build`, `test`) and `bun-test` intact with bounded shard timeouts', () => {
    expect(ci.jobs.build.name ?? 'build').toBe('build');
    expect(ci.jobs['test-ok']?.name).toBe('test');
    expect(ci.jobs['bun-test']?.name ?? 'bun-test').toBe('bun-test');
    expect(ci.jobs['bun-test']?.needs).toEqual(['build', 'bun-test-shards']);
    expect(ci.jobs.test.strategy?.matrix?.shard).toEqual([1, 2]);
    expect(ci.jobs.test['timeout-minutes']).toBeGreaterThanOrEqual(10);
    expect(ci.jobs.test['timeout-minutes']).toBeLessThanOrEqual(20);
    expect(ci.jobs['bun-test-shards'].strategy?.matrix?.shard).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(ci.jobs['bun-test-shards']['timeout-minutes']).toBeGreaterThanOrEqual(10);
    expect(ci.jobs['bun-test-shards']['timeout-minutes']).toBeLessThanOrEqual(25);
  });

  it('keeps the test fan-out inside self-hosted and GitHub-hosted concurrency budgets', () => {
    const vitestShards = ci.jobs.test.strategy?.matrix?.shard?.length ?? 0;
    const bunShards = ci.jobs['bun-test-shards'].strategy?.matrix?.shard?.length ?? 0;
    // Build + both test matrices start together on the self-hosted pool.
    // Aggregators need all their shards and therefore replace, rather than add
    // to, that peak. The two Linux binary jobs start only after build finishes;
    // with both test matrices still running, hosted Linux peaks at this sum.
    expect(1 + vitestShards + bunShards).toBeLessThanOrEqual(32);
    expect(vitestShards + bunShards + 2).toBeLessThanOrEqual(20);
  });

  it('runs the standalone partition completeness checker as a required build step (R2 coverage gate)', () => {
    const buildSteps = (ci.jobs.build as { steps?: Array<{ name?: string; run?: string }> }).steps ?? [];
    const checkerStep = buildSteps.find((step) => step.run?.includes('scripts/check-vitest-partition.mjs'));
    expect(checkerStep, 'the build job must run scripts/check-vitest-partition.mjs').toBeTruthy();
    expect(existsSync(join(ROOT, 'scripts/check-vitest-partition.mjs'))).toBe(true);
  });
});

describe('vitest targeted fast-path classification and reverse dependency graph', () => {
  it('keeps every VITEST_FULL_TRIGGER_RULES exact path and VITEST_CORE_CANARY_TESTS pointing to real files', () => {
    const exactPaths = VITEST_FULL_TRIGGER_RULES.flatMap((rule) => rule.exact);
    expect(exactPaths.filter((rel) => !existsSync(join(ROOT, rel)))).toEqual([]);
    expect(VITEST_CORE_CANARY_TESTS.length).toBeGreaterThanOrEqual(5);
    expect(VITEST_CORE_CANARY_TESTS.filter((rel) => !existsSync(join(ROOT, rel)))).toEqual([]);
  });

  it('forces vitest_mode=full for infra, core, backend, binary/bun triggers, unknown dirs, and >20 changed files', () => {
    for (const fullTrigger of [
      'package.json',
      'bun.lock',
      'vitest.config.ts',
      'vitest.non-linux-probe.config.ts',
      'tsconfig.json',
      'tsconfig.typecheck.json',
      'scripts/ci-binary-trigger.mjs',
      'scripts/run-vitest-targeted.mjs',
      '.github/workflows/ci.yml',
      'test/setup.ts',
      'test/unit-setup.ts',
      'test/unit-global-setup.ts',
      'test/tmux-fence-setup.ts',
      'test/helpers/ts-runner.ts',
      'test/fixtures/send-reply-card-capture.ts',
      'test/shard-timings.json',
      'test/vitest-only-allowlist.json',
      'src/types.ts',
      'src/types/css.d.ts',
      'src/config.ts',
      'src/config/foo.ts',
      'src/utils/logger.ts',
      'src/core/worker-pool.ts',
      'src/adapters/backend/hc-backend.ts',
      'src/adapters/backend/sandbox.ts',
      'src/index-daemon.ts',
      'src/standalone-entry.ts',
      'src/worker.ts',
      'src/daemon.ts',
      'src/im/lark/client.ts',
    ]) {
      expect(matchVitestFullTriggerPath(fullTrigger), fullTrigger).toBeTruthy();
      const res = classifyVitestTestMode([fullTrigger], { cwd: ROOT });
      expect(res.vitestMode, fullTrigger).toBe('full');
      expect(res.vitestFallbackReason, fullTrigger).toBe('full-trigger-rule');
    }

    // Unit tests named test/setup-*.test.ts are regular unit tests, NOT vitest setup infra.
    expect(matchVitestFullTriggerPath('test/setup-args.test.ts')).toBeNull();
    expect(isVitestTargetedAllowedPath('test/setup-args.test.ts')).toBe(true);

    // Paths outside the strict local allowlist fail closed to full.
    for (const disallowed of [
      'src/i18n/zh.ts',
      'src/workflows/v3/dag.ts',
      'src/codex-app-runner.ts',
      'src/dashboard/web/brand-logo.png',
      'test/dashboard-card-examples.e2e.ts',
      'test/e2e-browser/feishu-conversation.e2e.ts',
      'packages/workflow-core/src/index.ts',
      '../escape.ts',
    ]) {
      expect(isVitestTargetedAllowedPath(disallowed), disallowed).toBe(false);
      const res = classifyVitestTestMode([disallowed], { cwd: ROOT });
      expect(res.vitestMode, disallowed).toBe('full');
    }

    // More than VITEST_MAX_TARGETED_CHANGED_FILES changed files -> fail closed to full.
    const tmp = makeTempDir('vitest-many-files-');
    const manyTests = Array.from({ length: VITEST_MAX_TARGETED_CHANGED_FILES + 1 }, (_, i) => {
      const rel = `test/case-${i}.test.ts`;
      writeRel(tmp, rel, 'export {};\n');
      return rel;
    });
    const tooMany = classifyVitestTestMode(manyTests, { cwd: tmp, canaries: [] });
    expect(tooMany.vitestMode).toBe('full');
    expect(tooMany.vitestFallbackReason).toBe('too-many-changed-files');

    // Empty diff -> full; docsOnly -> skip; master push -> full.
    expect(classifyVitestTestMode([], { cwd: tmp, canaries: [] }).vitestMode).toBe('full');
    expect(classifyVitestTestMode(['README.md'], { cwd: tmp, docsOnly: true }).vitestMode).toBe('skip');
    expect(decideCiGates({ eventName: 'push' }).vitestMode).toBe('full');
  });

  it('strips comments safely across regex literals with quotes and nested templates', () => {
    const sample = [
      "const q = text.replace(/'/g, '');",
      '/* block comment with import "./fake-block.js" */',
      '// line comment with vi.mock("../src/dashboard/fake-line.js")',
      'const tpl = `hello ${a + /* inner */ b} // still inside template`;',
      "import type { OnlyType } from '../src/dashboard/type-only.js';",
      "import { type AlsoType } from '../src/dashboard/also-type.js';",
      "type Inline = import('../src/dashboard/inline-type.js').Shape;",
      "type Of = typeof import('../src/dashboard/typeof-type.js');",
      "import { real } from '../src/dashboard/real-import.js';",
      "vi.mock('../src/dashboard/mocked.js', () => ({}));",
      "const dyn = await import('../src/dashboard/dynamic.js');",
    ].join('\n');
    const cleaned = stripJsComments(sample);
    expect(cleaned).not.toContain('fake-block');
    expect(cleaned).not.toContain('fake-line');
    expect(cleaned).toContain('// still inside template');

    const deps = extractModuleDependencies(sample, { isTest: true });
    expect(deps.runtimeRelativeSpecs).toEqual([
      '../src/dashboard/real-import.js',
      '../src/dashboard/mocked.js',
      '../src/dashboard/dynamic.js',
    ]);
  });

  it('traces direct, transitive, barrel-index, helper, dynamic import(), vi.mock(), new URL(), and template-dir dependents without changing any test file', () => {
    const root = makeTempDir('vitest-rev-graph-');
    writeRel(root, 'src/dashboard/web/widget.tsx', 'export const Widget = () => 1;\n');
    writeRel(root, 'src/dashboard/web/barrel/index.ts', "export * from '../widget.js';\n");
    writeRel(root, 'src/dashboard/web/consumer.tsx', "import { Widget } from './barrel';\nexport const Consumer = () => Widget();\n");
    writeRel(root, 'src/dashboard/web/type-user.ts', "import type { Widget } from './widget.js';\nexport type W = typeof Widget;\n");
    writeRel(root, 'test/helpers/widget-harness.ts', "import { Consumer } from '../../src/dashboard/web/consumer.js';\nexport const runWidget = () => Consumer();\n");

    writeRel(root, 'test/widget-direct.test.ts', "import { Widget } from '../src/dashboard/web/widget.js';\nvoid Widget;\n");
    writeRel(root, 'test/widget-transitive.test.ts', "import { Consumer } from '../src/dashboard/web/consumer.js';\nvoid Consumer;\n");
    writeRel(root, 'test/widget-via-helper.test.ts', "import { runWidget } from './helpers/widget-harness.js';\nvoid runWidget;\n");
    writeRel(root, 'test/widget-dynamic.test.ts', "const load = () => import('../src/dashboard/web/widget.js');\nvoid load;\n");
    writeRel(root, 'test/widget-mock.test.ts', "const re = /'/g;\nvi.mock('../src/dashboard/web/widget.js', () => ({ Widget: () => 2 }));\nvoid re;\n");
    writeRel(root, 'test/widget-do-mock.test.ts', "const mod = await vi.importActual<typeof import('../src/dashboard/web/widget.js')>('../src/dashboard/web/widget.js');\nvoid mod;\n");
    writeRel(root, 'test/widget-url.test.ts', "const p = new URL('../src/dashboard/web/widget.tsx', import.meta.url);\nvoid p;\n");
    writeRel(root, 'test/widget-dir-template.test.ts', 'const read = (f: string) => new URL(`../src/dashboard/web/${f}`, import.meta.url);\nvoid read;\n');
    writeRel(root, 'test/widget-spawn-const.test.ts', "const RUNNER = resolve('src/dashboard/web/consumer.tsx');\nspawnTsScript(RUNNER, []);\n");
    writeRel(root, 'test/widget-text-read-only.test.ts', "const txt = readFileSync(resolve('src/dashboard/web/consumer.tsx'), 'utf8');\nvoid txt;\n");
    writeRel(root, 'test/widget-type-only.test.ts', "import type { W } from '../src/dashboard/web/type-user.js';\nexport type T = W;\n");
    writeRel(root, 'test/unrelated.test.ts', 'export const x = 1;\n');
    writeRel(root, 'test/widget.e2e.ts', "import { Widget } from '../src/dashboard/web/widget.js';\nvoid Widget;\n");
    writeRel(root, 'test/e2e-browser/widget.test.ts', "import { Widget } from '../../src/dashboard/web/widget.js';\nvoid Widget;\n");
    writeRel(root, 'test/test-hygiene.test.ts', 'export const canary = true;\n');
    writeRel(
      root,
      'test/vitest-only-allowlist.json',
      JSON.stringify(['test/widget-do-mock.test.ts', 'test/widget-mock.test.ts']) + '\n',
    );

    const result = classifyVitestTestMode(['src/dashboard/web/widget.tsx'], {
      cwd: root,
      canaries: ['test/test-hygiene.test.ts'],
    });
    expect(result.vitestMode).toBe('targeted');
    expect(result.vitestAffectedTests).toEqual([
      'test/widget-dir-template.test.ts',
      'test/widget-direct.test.ts',
      'test/widget-do-mock.test.ts',
      'test/widget-dynamic.test.ts',
      'test/widget-mock.test.ts',
      'test/widget-spawn-const.test.ts',
      'test/widget-transitive.test.ts',
      'test/widget-url.test.ts',
      'test/widget-via-helper.test.ts',
    ]);
    // Vitest receives ONLY the allowlisted subset; Bun receives all remaining affected tests + core canaries.
    expect(result.vitestTargetFiles).toEqual([
      'test/widget-do-mock.test.ts',
      'test/widget-mock.test.ts',
    ]);
    expect(result.bunPartitionTests).toEqual([
      'test/test-hygiene.test.ts',
      'test/widget-dir-template.test.ts',
      'test/widget-direct.test.ts',
      'test/widget-dynamic.test.ts',
      'test/widget-spawn-const.test.ts',
      'test/widget-transitive.test.ts',
      'test/widget-url.test.ts',
      'test/widget-via-helper.test.ts',
    ]);
    const combined = [...result.vitestTargetFiles, ...result.bunPartitionTests];
    expect(combined).not.toContain('test/unrelated.test.ts');
    expect(combined).not.toContain('test/widget-text-read-only.test.ts');
    expect(combined).not.toContain('test/widget.e2e.ts');
    expect(combined).not.toContain('test/e2e-browser/widget.test.ts');
    expect(combined).not.toContain('test/widget-type-only.test.ts');

    // When 0 affected tests are in the allowlist, Vitest fast-passes via targeted-empty
    // while Bun still receives every affected test + canary.
    const bunOnlyResult = classifyVitestTestMode(['src/dashboard/web/widget.tsx'], {
      cwd: root,
      canaries: ['test/test-hygiene.test.ts'],
      vitestAllowlist: ['test/unrelated.test.ts'],
    });
    expect(bunOnlyResult.vitestMode).toBe('targeted-empty');
    expect(bunOnlyResult.vitestTargetFiles).toEqual([]);
    expect(bunOnlyResult.bunPartitionTests).toHaveLength(10);
  });

  it('links non-import entry references (runRepoSnippet/resolve literals) as runtime edges so upstream changes reach boundary tests', () => {
    // R2 回归（PR #4266 review 6136660082）：真实红链
    // src/im/wecom/protocol/identity-challenge.ts -> src/cli/wecom/identify.ts
    // -> test/wecom-identify-entry.test.ts（经 runRepoSnippet 子进程执行，
    // 入口路径是 resolve('src/cli/wecom/identify.ts') 字面量，不是 import）。
    // 旧实现把这类非 readFile 字面量放进 directAssetReaders，而该表只对改动
    // 根文件播种、不参与 BFS 传递，导致上游依赖改动时漏掉唯一守边界的测试。
    const root = makeTempDir('vitest-entry-edge-');
    writeRel(root, 'src/im/wecom/protocol/identity-challenge.ts', 'export const runIdentityChallenge = () => 1;\n');
    writeRel(root, 'src/cli/wecom/identify.ts', [
      "import { runIdentityChallenge } from '../../im/wecom/protocol/identity-challenge.js';",
      'export const runWecomIdentifyCommand = () => runIdentityChallenge();',
      '',
    ].join('\n'));
    // 非 import 的子进程/片段入口引用：分类器只做文本扫描，夹具内容无需可编译。
    writeRel(root, 'test/wecom-identify-entry.test.ts', [
      "import { runRepoSnippet } from './helpers/resolved-modules.js';",
      "const entry = resolve('src/cli/wecom/identify.ts');",
      'await runRepoSnippet("import(" + JSON.stringify(entry) + ")", home);',
      '',
    ].join('\n'));
    // 纯 readFileSync 文本读取入口源码的测试：保持 direct-only，传递链上不纳入。
    writeRel(root, 'test/entry-source-text.test.ts', [
      "import { readFileSync } from 'node:fs';",
      "const source = readFileSync('src/cli/wecom/identify.ts', 'utf8');",
      'void source;',
      '',
    ].join('\n'));
    writeRel(root, 'test/vitest-only-allowlist.json', '["test/wecom-identify-entry.test.ts"]\n');

    const graph = buildReverseDependencyGraph(root);
    expect(graph.revRuntime.get('src/cli/wecom/identify.ts')?.has('test/wecom-identify-entry.test.ts')).toBe(true);
    expect(graph.directAssetReaders.get('src/cli/wecom/identify.ts')?.has('test/entry-source-text.test.ts')).toBe(true);

    const result = classifyVitestTestMode(['src/im/wecom/protocol/identity-challenge.ts'], {
      cwd: root,
      canaries: [],
      graph,
    });
    expect(result.vitestMode).toBe('targeted');
    expect(result.vitestTargetFiles).toContain('test/wecom-identify-entry.test.ts');
    expect(result.vitestTargetFiles).not.toContain('test/entry-source-text.test.ts');

    // When the boundary test is Bun-compatible (not in allowlist), it routes cleanly to Bun.
    const bunRoute = classifyVitestTestMode(['src/im/wecom/protocol/identity-challenge.ts'], {
      cwd: root,
      canaries: [],
      graph,
      vitestAllowlist: [],
    });
    expect(bunRoute.vitestMode).toBe('targeted-empty');
    expect(bunRoute.bunPartitionTests).toContain('test/wecom-identify-entry.test.ts');
    expect(bunRoute.bunPartitionTests).not.toContain('test/entry-source-text.test.ts');
  });

  it('keeps `as typeof import` casts in tests as runtime hints for computed dist entries', () => {
    // R3 回归（PR #4266 review 6137676665）：test/companion-cli-dist.test.ts
    // 用 pathToFileURL(join(DIST, 'cli', '<x>.js')) 加载编译产物——分段计算
    // 路径没有完整 src/dist 字面量边——再用 `as typeof import('../src/<x>.js')`
    // 取源码类型。旧实现把 typeof import 一律当纯类型丢弃，改源码时漏掉编译态
    // 测试（变异后 companion-cli-dist 3 failed）。纯类型声明仍须排除。
    const root = makeTempDir('vitest-dist-cast-edge-');
    writeRel(root, 'src/cli/companion-startup-options.ts', 'export function applyCompanionStartupOptions() { return 1; }\n');
    writeRel(root, 'test/companion-cli-dist.test.ts', [
      "import { pathToFileURL } from 'node:url';",
      "import { join } from 'node:path';",
      "const DIST = join(process.cwd(), 'dist');",
      'async function compiledOptions() {',
      "  return await import(pathToFileURL(join(DIST, 'cli', 'companion-startup-options.js')).href)",
      "    as typeof import('../src/cli/companion-startup-options.js');",
      '}',
      '',
    ].join('\n'));
    writeRel(root, 'test/companion-types-only.test.ts', [
      "type Options = typeof import('../src/cli/companion-startup-options.js');",
      'export type { Options };',
      '',
    ].join('\n'));
    writeRel(root, 'test/vitest-only-allowlist.json', '[]\n');

    const castDeps = extractModuleDependencies(
      readFileSync(join(root, 'test/companion-cli-dist.test.ts'), 'utf8'),
      { isTest: true },
    );
    expect(castDeps.runtimeRelativeSpecs).toContain('../src/cli/companion-startup-options.js');
    const typeOnlyDeps = extractModuleDependencies(
      readFileSync(join(root, 'test/companion-types-only.test.ts'), 'utf8'),
      { isTest: true },
    );
    expect(typeOnlyDeps.runtimeRelativeSpecs).not.toContain('../src/cli/companion-startup-options.js');

    const graph = buildReverseDependencyGraph(root);
    expect(graph.revRuntime.get('src/cli/companion-startup-options.ts')?.has('test/companion-cli-dist.test.ts')).toBe(true);
    expect(graph.revRuntime.get('src/cli/companion-startup-options.ts')?.has('test/companion-types-only.test.ts')).toBeFalsy();

    const result = classifyVitestTestMode(['src/cli/companion-startup-options.ts'], {
      cwd: root,
      canaries: [],
      graph,
    });
    expect(result.vitestMode).toBe('targeted-empty');
    expect(result.bunPartitionTests).toContain('test/companion-cli-dist.test.ts');
    expect(result.bunPartitionTests).not.toContain('test/companion-types-only.test.ts');
  });

  it('auto-falls back to full on high fan-out (over the cap), deleted src/allowlist test, untraceable src, or unreadable allowlist', () => {
    const root = makeTempDir('vitest-fanout-');
    writeRel(root, 'src/dashboard/shared-hub.ts', 'export const hub = 1;\n');
    writeRel(root, 'src/dashboard/orphan.ts', 'export const orphan = 1;\n');
    for (let i = 0; i < VITEST_MAX_TARGETED_TESTS + 5; i += 1) {
      writeRel(root, `test/hub-consumer-${i}.test.ts`, "import { hub } from '../src/dashboard/shared-hub.js';\nvoid hub;\n");
    }

    // Missing allowlist fails closed to full.
    const missingAllow = classifyVitestTestMode(['src/dashboard/shared-hub.ts'], { cwd: root, canaries: [] });
    expect(missingAllow.vitestMode).toBe('full');
    expect(missingAllow.vitestFallbackReason).toBe('allowlist-unreadable');

    // Malformed allowlist fails closed to full.
    writeRel(root, 'test/vitest-only-allowlist.json', '{ invalid json');
    const badAllow = classifyVitestTestMode(['src/dashboard/shared-hub.ts'], { cwd: root, canaries: [] });
    expect(badAllow.vitestMode).toBe('full');
    expect(badAllow.vitestFallbackReason).toBe('allowlist-unreadable');

    writeRel(root, 'test/vitest-only-allowlist.json', '["test/deleted-allowlist.test.ts"]\n');
    const deletedAllow = classifyVitestTestMode(['test/deleted-allowlist.test.ts'], { cwd: root, canaries: [] });
    expect(deletedAllow.vitestMode).toBe('full');
    expect(deletedAllow.vitestFallbackReason).toBe('deleted-allowlist-test');

    writeRel(root, 'test/vitest-only-allowlist.json', '[]\n');
    const graph = buildReverseDependencyGraph(root);
    const fanout = classifyVitestTestMode(['src/dashboard/shared-hub.ts'], { cwd: root, canaries: [], graph });
    expect(fanout.vitestMode).toBe('full');
    expect(fanout.vitestFallbackReason).toBe('high-fan-out');
    expect(fanout.vitestReason).toContain('high fan-out');
    expect(fanout.vitestAffectedTests.length).toBe(VITEST_MAX_TARGETED_TESTS + 5);

    const untraceable = classifyVitestTestMode(['src/dashboard/orphan.ts'], { cwd: root, canaries: [], graph });
    expect(untraceable.vitestMode).toBe('full');
    expect(untraceable.vitestFallbackReason).toBe('untraceable-src');

    const deletedSrc = classifyVitestTestMode(['src/dashboard/deleted-module.ts'], { cwd: root, canaries: [], graph });
    expect(deletedSrc.vitestMode).toBe('full');
    expect(deletedSrc.vitestFallbackReason).toBe('missing-or-deleted-src');
  });

  it('resolves real repository reverse dependencies with disjoint Bun/Vitest allowlist partitioning', () => {
    const allowlistSet = new Set<string>(
      JSON.parse(readFileSync(join(ROOT, 'test/vitest-only-allowlist.json'), 'utf8')) as string[],
    );
    const graph = buildReverseDependencyGraph(ROOT);
    const dashRes = classifyVitestTestMode(['src/dashboard/web/bot-defaults-page.tsx'], { cwd: ROOT, graph });
    if (allowlistSet.size === 0) {
      expect(dashRes.vitestMode).toBe('targeted-empty');
      expect(dashRes.vitestTargetFiles).toEqual([]);
      expect(dashRes.bunPartitionTests.length).toBeGreaterThan(0);
    } else {
      expect(dashRes.vitestMode).toBe('targeted');
      expect(dashRes.vitestTargetFiles.length).toBeGreaterThan(0);
    }
    // Every Vitest target MUST be in test/vitest-only-allowlist.json; zero Bun-compatible tests duplicated.
    expect(dashRes.vitestTargetFiles.every((file) => allowlistSet.has(file))).toBe(true);
    // Every non-allowlist affected test and every core canary MUST land in bunPartitionTests.
    expect(dashRes.bunPartitionTests.every((file) => !allowlistSet.has(file))).toBe(true);
    expect(dashRes.bunPartitionTests).toContain('test/dashboard-bot-defaults-cliid.test.ts');
    expect(dashRes.bunPartitionTests).toContain('test/dashboard-command-palette-index.test.ts');
    for (const canary of VITEST_CORE_CANARY_TESTS) {
      expect(dashRes.bunPartitionTests).toContain(canary);
    }
    // Disjoint partition check: Vitest ∩ Bun = ∅, Vitest ∪ Bun covers 100% of affected tests.
    const vitestSet = new Set(dashRes.vitestTargetFiles);
    expect(dashRes.bunPartitionTests.filter((file) => vitestSet.has(file))).toEqual([]);
    const union = new Set([...dashRes.vitestTargetFiles, ...dashRes.bunPartitionTests]);
    for (const affected of dashRes.vitestAffectedTests) {
      expect(union.has(affected), affected).toBe(true);
    }

    const hubRes = classifyVitestTestMode(['src/services/session-store.ts'], { cwd: ROOT, graph });
    expect(hubRes.vitestMode).toBe('full');
    expect(hubRes.vitestFallbackReason).toBe('high-fan-out');
    expect(hubRes.vitestAffectedTests.length).toBeGreaterThan(VITEST_MAX_TARGETED_TESTS);

    const trace = resolveAffectedUnitTests(['src/dashboard/web/style.css'], { cwd: ROOT, graph });
    expect(trace.untraceableSrcFiles).toEqual([]);
    expect(trace.affectedTests).toContain('test/agent-workbench-style.test.ts');
    expect(trace.affectedTests).toContain('test/dashboard-dropdown-menu.test.ts');

    // R2 回归（review 6136660082）：真实仓库里非 import 的入口引用必须是运行时
    // 边；上游依赖改动时，入口边界测试要么在两腿目标清单之一里，要么回退 full。
    expect(graph.revRuntime.get('src/cli/wecom/identify.ts')?.has('test/wecom-identify-entry.test.ts')).toBe(true);
    const wecomRes = classifyVitestTestMode(['src/im/wecom/protocol/identity-challenge.ts'], { cwd: ROOT, graph });
    expect(
      wecomRes.vitestMode === 'full'
      || wecomRes.vitestTargetFiles.includes('test/wecom-identify-entry.test.ts')
      || wecomRes.bunPartitionTests.includes('test/wecom-identify-entry.test.ts'),
    ).toBe(true);
    expect(graph.revRuntime.get('src/cli.ts')?.has('test/local-bot-create.test.ts')).toBe(true);
    const argCliRes = classifyVitestTestMode(['src/cli/arg-utils.ts'], { cwd: ROOT, graph });
    expect(
      argCliRes.vitestMode === 'full'
      || argCliRes.vitestTargetFiles.includes('test/local-bot-create.test.ts')
      || argCliRes.bunPartitionTests.includes('test/local-bot-create.test.ts'),
    ).toBe(true);

    // R3 回归（review 6137676665）：computed dist 入口 + `as typeof import`
    // 类型提示的编译态测试必须与源码改动建边；场景要么在分区清单里要么回退 full。
    expect(graph.revRuntime.get('src/cli/companion-startup-options.ts')?.has('test/companion-cli-dist.test.ts')).toBe(true);
    const companionDistRes = classifyVitestTestMode(['src/cli/companion-startup-options.ts'], { cwd: ROOT, graph });
    expect(
      companionDistRes.vitestMode === 'full'
      || companionDistRes.vitestTargetFiles.includes('test/companion-cli-dist.test.ts')
      || companionDistRes.bunPartitionTests.includes('test/companion-cli-dist.test.ts'),
    ).toBe(true);
  });
});
