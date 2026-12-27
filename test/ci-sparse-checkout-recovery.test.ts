import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows');
const CI_WORKFLOW = join(WORKFLOWS_DIR, 'ci.yml');
const HEAL_STEP_ID = 'heal-sparse-checkout';

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  'runs-on'?: unknown;
  steps?: WorkflowStep[];
}

interface WorkflowDocument {
  jobs?: Record<string, WorkflowJob>;
}

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function workflowFiles(): string[] {
  return readdirSync(WORKFLOWS_DIR)
    .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
}

function parseWorkflow(file: string): WorkflowDocument {
  return parseYaml(readFileSync(join(WORKFLOWS_DIR, file), 'utf8')) as WorkflowDocument;
}

/**
 * The self-hosted pool is selected by a conditional expression whose branch
 * contains the label. Treating the expression as eligible is conservative: it
 * catches any job that can reach a persistent runner under a trusted trigger.
 */
function canUseSelfHostedRunner(runsOn: unknown): boolean {
  if (typeof runsOn === 'string') return runsOn.includes('self-hosted');
  if (Array.isArray(runsOn)) return runsOn.some(value => typeof value === 'string' && value.includes('self-hosted'));
  if (runsOn && typeof runsOn === 'object') {
    return JSON.stringify(runsOn).includes('self-hosted');
  }
  return false;
}

function checkoutPath(step: WorkflowStep): string {
  const path = step.with?.path;
  if (path === undefined || path === null) return '';
  return String(path).trim().replace(/^\.\//, '').replace(/\/+$/, '');
}

function isRootCheckout(step: WorkflowStep): boolean {
  const raw = checkoutPath(step);
  if (raw === '') return true;

  const workspace = process.env.GITHUB_WORKSPACE ? resolve(process.env.GITHUB_WORKSPACE) : REPO_ROOT;
  const expressionPrefix = '${{ github.workspace }}';
  let pathValue = raw;
  if (pathValue.startsWith(expressionPrefix)) {
    pathValue = pathValue.slice(expressionPrefix.length).trim();
  } else if (pathValue.startsWith('$GITHUB_WORKSPACE')) {
    pathValue = pathValue.slice('$GITHUB_WORKSPACE'.length).trim();
  }
  return resolve(workspace, pathValue) === workspace;
}

function isCheckout(step: WorkflowStep): boolean {
  return Boolean(step.uses?.startsWith('actions/checkout@'));
}

// 源码结构护栏(K4)：断言 GitHub Actions YAML 的 runner 放置与 checkout 顺序，
// 属于机器可校验的 CI 一致性；真实 git 状态由下面的临时仓库用例执行验证。
describe('sparse checkout isolation on persistent self-hosted runners', () => {
  it('never sparse-checks out the shared root workspace on a self-hosted job', () => {
    const violations: string[] = [];
    let sparseCheckoutCount = 0;

    for (const file of workflowFiles()) {
      const doc = parseWorkflow(file);
      for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
        if (!canUseSelfHostedRunner(job['runs-on'])) continue;
        for (const [index, step] of (job.steps ?? []).entries()) {
          const sparse = step.with?.['sparse-checkout'];
          if (!isCheckout(step) || sparse === undefined || String(sparse).trim() === '') continue;
          sparseCheckoutCount += 1;
          if (isRootCheckout(step)) {
            violations.push(`${file}:jobs.${jobId}.steps[${index}] uses root sparse-checkout`);
          }
        }
      }
    }

    expect(sparseCheckoutCount, 'test did not inspect the self-hosted sparse checkout').toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('keeps the trusted timing scripts in an isolated checkout path', () => {
    const ci = parseYaml(readFileSync(CI_WORKFLOW, 'utf8')) as WorkflowDocument;
    const aggregate = ci.jobs?.['bun-test'];
    const checkout = aggregate?.steps?.find(step => isCheckout(step));

    expect(checkout?.with?.path).toBe('.ci-trusted-scripts');
    expect(String(checkout?.with?.['sparse-checkout'] ?? '')).toContain('scripts/merge-bun-test-timings.mjs');

    const merge = aggregate?.steps?.find(step => step.run?.includes('merge-bun-test-timings.mjs'));
    expect(merge?.run).toContain('.ci-trusted-scripts/scripts/merge-bun-test-timings.mjs');
  });

  it('heals stale sparse state immediately before every root checkout in ci.yml', () => {
    const ci = parseYaml(readFileSync(CI_WORKFLOW, 'utf8')) as WorkflowDocument;
    const violations: string[] = [];
    let rootCheckoutCount = 0;

    for (const [jobId, job] of Object.entries(ci.jobs ?? {})) {
      const steps = job.steps ?? [];
      steps.forEach((step, index) => {
        if (!isCheckout(step) || !isRootCheckout(step)) return;
        rootCheckoutCount += 1;
        const previous = steps[index - 1];
        if (previous?.id !== HEAL_STEP_ID || !previous.run?.includes('core.sparseCheckout')) {
          violations.push(`${jobId}: checkout at steps[${index}] is not preceded by ${HEAL_STEP_ID}`);
        }
      });
    }

    expect(rootCheckoutCount).toBeGreaterThanOrEqual(6);
    expect(violations).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('stale sparse-checkout workspace recovery', () => {
  function makeGitRepo(): { root: string; repo: string; env: NodeJS.ProcessEnv } {
    const root = mkdtempSync(join(tmpdir(), 'botmux-sparse-recovery-'));
    tempRoots.push(root);
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });

    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    writeFileSync(env.GIT_CONFIG_GLOBAL!, '[user]\n\temail = ci@example.invalid\n\tname = CI Test\n');

    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
    git(['init', '-q']);

    const files: Record<string, string> = {
      'scripts/merge-bun-test-timings.mjs': 'merge\n',
      'scripts/bun-test-shards.mjs': 'shards\n',
      'scripts/duration-shards.mjs': 'durations\n',
      'scripts/ci-enable-bwrap.sh': '#!/bin/sh\nexit 0\n',
      'test/vitest-only-allowlist.json': '[]\n',
      'src/core/pi-dm-reset.ts': 'export const value = 1;\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const full = join(repo, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
    git(['add', '.']);
    git(['commit', '-qm', 'base']);

    return { root, repo, env };
  }

  function git(repo: string, env: NodeJS.ProcessEnv, args: string[]): void {
    execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  }

  function healCommands(): Array<{ jobId: string; command: string }> {
    const ci = parseYaml(readFileSync(CI_WORKFLOW, 'utf8')) as WorkflowDocument;
    return Object.entries(ci.jobs ?? {}).flatMap(([jobId, job]) =>
      (job.steps ?? [])
        .filter(step => step.id === HEAL_STEP_ID && step.run)
        .map(step => ({ jobId, command: step.run! })),
    );
  }

  function contaminate(repo: string, env: NodeJS.ProcessEnv): void {
    git(repo, env, ['config', 'core.sparseCheckout', 'true']);
    const sparseFile = join(repo, '.git', 'info', 'sparse-checkout');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(sparseFile, [
      '',
      'scripts/merge-bun-test-timings.mjs',
      'scripts/bun-test-shards.mjs',
      'scripts/duration-shards.mjs',
      '',
    ].join('\n'));
    git(repo, env, ['read-tree', '-mu', 'HEAD']);
  }

  type ContaminationState = 'non-cone' | 'disable-residual' | 'interrupted-cleanup';

  function prepareState(repo: string, env: NodeJS.ProcessEnv, state: ContaminationState): void {
    contaminate(repo, env);
    if (state === 'disable-residual') {
      // The exact intermediate state left by checkout@v6's disable step before
      // it unsets extensions.worktreeConfig.
      git(repo, env, ['sparse-checkout', 'disable']);
      return;
    }
    if (state === 'interrupted-cleanup') {
      // A killed/interrupted heal can remove config and the pattern file while
      // leaving skip-worktree bits and missing worktree files behind.
      git(repo, env, ['config', '--local', '--unset-all', 'core.sparseCheckout']);
      rmSync(join(repo, '.git', 'info', 'sparse-checkout'), { force: true });
    }
  }

  function localConfig(repo: string, env: NodeJS.ProcessEnv, key: string): string | null {
    try {
      return execFileSync('git', ['config', '--local', '--get', key], {
        cwd: repo,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return null;
    }
  }

  function skipWorktreePaths(repo: string, env: NodeJS.ProcessEnv): string[] {
    return execFileSync('git', ['ls-files', '-v'], { cwd: repo, env, encoding: 'utf8' })
      .split('\n')
      .filter(line => line.startsWith('S '))
      .map(line => line.slice(2));
  }

  function runHeal(root: string, repo: string, env: NodeJS.ProcessEnv, command: string): void {
    const script = join(root, 'heal-sparse.sh');
    writeFileSync(script, command);
    const result = spawnSync('bash', [script], { cwd: repo, env, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  }

  function emulateCheckoutV6(repo: string, env: NodeJS.ProcessEnv): void {
    // The relevant post-fetch git sequence from actions/checkout@v6. The v6
    // implementation disables sparse checkout and then unsets the extension;
    // reproducing that exact order is what exposes the common-config trap.
    git(repo, env, ['sparse-checkout', 'disable']);
    git(repo, env, ['config', '--local', '--unset-all', 'extensions.worktreeConfig']);
    git(repo, env, ['checkout', '--progress', '--force', 'HEAD']);
  }

  it('checkout@v6 sequence alone reproduces the sparse worktree (positive control)', () => {
    const { repo, env } = makeGitRepo();
    contaminate(repo, env);

    emulateCheckoutV6(repo, env);

    expect(existsSync(join(repo, 'scripts', 'ci-enable-bwrap.sh'))).toBe(false);
    expect(existsSync(join(repo, 'test', 'vitest-only-allowlist.json'))).toBe(false);
    expect(localConfig(repo, env, 'core.sparseCheckout')).toBe('true');
  });

  it('every workflow heal command recovers all contamination states', () => {
    const commands = healCommands();
    expect(commands.length).toBeGreaterThanOrEqual(6);
    const states: ContaminationState[] = ['non-cone', 'disable-residual', 'interrupted-cleanup'];

    for (const { jobId, command } of commands) {
      for (const state of states) {
        const { root, repo, env } = makeGitRepo();
        prepareState(repo, env, state);

        if (state !== 'disable-residual') {
          expect(existsSync(join(repo, 'scripts', 'ci-enable-bwrap.sh')), `${jobId}/${state}`).toBe(false);
          expect(existsSync(join(repo, 'test', 'vitest-only-allowlist.json')), `${jobId}/${state}`).toBe(false);
        }

        runHeal(root, repo, env, command);

        expect(existsSync(join(repo, 'scripts', 'ci-enable-bwrap.sh')), `${jobId}/${state}`).toBe(true);
        expect(existsSync(join(repo, 'test', 'vitest-only-allowlist.json')), `${jobId}/${state}`).toBe(true);
        expect(localConfig(repo, env, 'core.sparseCheckout'), `${jobId}/${state}`).toBeNull();
        expect(skipWorktreePaths(repo, env), `${jobId}/${state}`).toEqual([]);

        emulateCheckoutV6(repo, env);

        expect(existsSync(join(repo, 'scripts', 'ci-enable-bwrap.sh')), `${jobId}/${state}`).toBe(true);
        expect(existsSync(join(repo, 'test', 'vitest-only-allowlist.json')), `${jobId}/${state}`).toBe(true);
        expect(existsSync(join(repo, 'src', 'core', 'pi-dm-reset.ts')), `${jobId}/${state}`).toBe(true);

        // Idempotent on an already restored workspace.
        runHeal(root, repo, env, command);
      }
    }
  });

  it('is a no-op when the workspace has no git directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-sparse-empty-'));
    tempRoots.push(root);
    const command = healCommands()[0]?.command;
    expect(command).toBeTruthy();
    const script = join(root, 'heal-sparse.sh');
    writeFileSync(script, command!);
    const result = spawnSync('bash', [script], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('treats index inspection failures as best-effort before checkout recovery', () => {
    for (const { jobId, command } of healCommands()) {
      const { root, repo, env } = makeGitRepo();
      contaminate(repo, env);
      writeFileSync(join(repo, '.git', 'index'), 'corrupt-index');

      const script = join(root, 'heal-sparse.sh');
      writeFileSync(script, command);
      const result = spawnSync('bash', [script], { cwd: repo, env, encoding: 'utf8' });

      expect(result.status, `${jobId}: ${result.stderr}`).toBe(0);
    }
  });
});
