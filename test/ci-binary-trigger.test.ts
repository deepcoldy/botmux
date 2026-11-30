import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  BINARY_TRIGGER_RULES,
  classifyChangedFiles,
  decideBinaryRun,
  matchBinaryTriggerPath,
  resolvePullRequestChangedFiles,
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
    ['scripts/install-path-entry.mjs', 'packaging-and-smoke-scripts'],
    ['src/standalone-entry.ts', 'standalone-entrypoints'],
    ['src/worker-ipc-preload.ts', 'standalone-entrypoints'],
    ['src/index-core-only.ts', 'standalone-entrypoints'],
    ['src/index-supervisor.ts', 'standalone-entrypoints'],
    ['src/index-plugin-supervisor.ts', 'standalone-entrypoints'],
    ['src/services/statusline-command.ts', 'standalone-entrypoints'],
    ['src/core/legacy-pm2-reaper.ts', 'standalone-runtime-and-musl'],
    ['src/core/self-spawn.ts', 'standalone-runtime-and-musl'],
    ['src/core/fleet-supervisor.ts', 'standalone-runtime-and-musl'],
    ['src/core/fleet-runtime.ts', 'standalone-runtime-and-musl'],
    ['src/core/botmux-wrapper.ts', 'standalone-runtime-and-musl'],
    ['src/core/plugins/service-manager.ts', 'standalone-runtime-and-musl'],
    ['src/utils/pty.ts', 'native-loaders-and-embedded-assets'],
    ['src/adapters/backend/pty-backend.ts', 'native-loaders-and-embedded-assets'],
    ['src/cli/pty-smoke.ts', 'native-loaders-and-embedded-assets'],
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
      const decision = decideBinaryRun({ eventName, runGit });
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
    const decision = decideBinaryRun({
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
    const decision = decideBinaryRun({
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
    const viaOrigin = decideBinaryRun({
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
    const viaBaseSha = decideBinaryRun({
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
    const emptyDecision = decideBinaryRun({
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
    const unicodeDecision = decideBinaryRun({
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
    const shallowDecision = decideBinaryRun({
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
    const broken = decideBinaryRun({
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

  it('writes run_binaries=false/true to GITHUB_OUTPUT when invoked as a CLI script', () => {
    const repo = setupSyntheticPrRepo({
      prCommits: [
        (w) => writeRel(w, 'src/worker.ts', 'export const v = 3;\n'),
      ],
    });
    const runner = checkoutDepth(repo.root, repo.remote, 'refs/pull/42/merge', 2);
    // Node's runtime-aware runner injects `--import tsx`; resolve it from this
    // temporary cwd without changing the repository's shared dependencies.
    symlinkSync(join(ROOT, 'node_modules'), join(runner, 'node_modules'), 'dir');
    const prOutput = join(repo.root, 'github-output-pr.txt');
    const prRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        GITHUB_EVENT_NAME: 'pull_request',
        PR_BASE_REF: 'master',
        PR_BASE_SHA: repo.baseSha,
        PR_HEAD_SHA: repo.headSha,
        GITHUB_OUTPUT: prOutput,
      },
    });
    expect(prRun.status, prRun.stderr).toBe(0);
    expect(readFileSync(prOutput, 'utf8')).toBe('run_binaries=false\n');

    const pushOutput = join(repo.root, 'github-output-push.txt');
    const pushRun = spawnSyncTsScript(SCRIPT, [], {
      cwd: runner,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_OUTPUT: pushOutput,
      },
    });
    expect(pushRun.status, pushRun.stderr).toBe(0);
    expect(readFileSync(pushOutput, 'utf8')).toBe('run_binaries=true\n');
  });
});

// 源码结构护栏(K4)：核对 ci.yml 中 build 输出与三个 bun-binary* job 的依赖和触发表达式一致性。
describe('ci.yml — binary jobs gate on build and run unconditionally on master push', () => {
  type CiJob = {
    name?: string;
    needs?: string | string[];
    if?: string;
    outputs?: Record<string, string>;
    'timeout-minutes'?: number;
    strategy?: { matrix?: { shard?: number[] } };
    steps?: Array<{ id?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }>;
  };

  const ci = parseYaml(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
    jobs: Record<string, CiJob>;
  };
  const unwrap = (expr: string) => expr.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');

  it('computes run_binaries inside build using fetch-depth: 2 (no extra runner job)', () => {
    const build = ci.jobs.build;
    expect(build).toBeDefined();
    const checkout = (build.steps ?? []).find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(2);

    const gate = (build.steps ?? []).find((s) => s.run?.includes('scripts/ci-binary-trigger.mjs'));
    expect(gate?.id).toBeTruthy();
    expect(build.outputs?.run_binaries).toBe(`\${{ steps.${gate!.id}.outputs.run_binaries }}`);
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

  it('keeps Ruleset required check names (`build`, `test`) and `bun-test` intact with reduced shard counts', () => {
    expect(ci.jobs.build.name ?? 'build').toBe('build');
    expect(ci.jobs['test-ok']?.name).toBe('test');
    expect(ci.jobs['bun-test']?.name ?? 'bun-test').toBe('bun-test');
    expect(ci.jobs.test.strategy?.matrix?.shard).toEqual([1, 2, 3]);
    expect(ci.jobs.test['timeout-minutes']).toBeGreaterThanOrEqual(55);
    expect(ci.jobs['bun-test-shards'].strategy?.matrix?.shard).toEqual([1, 2]);
    expect(ci.jobs['bun-test-shards']['timeout-minutes']).toBeGreaterThanOrEqual(55);
  });
});
