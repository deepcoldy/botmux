import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { isDeferredFromBunLeg } from './helpers/bun-leg-selectors.js';
import { evaluateExpression } from './helpers/github-expression.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CI_YML_PATH = join(REPO_ROOT, '.github/workflows/ci.yml');
const SETUP_BUN_ACTION_PATH = join(REPO_ROOT, '.github/actions/setup-bun/action.yml');
const BWRAP_SCRIPT_PATH = join(REPO_ROOT, 'scripts/ci-enable-bwrap.sh');
const SELF_FILE_PATH = resolve(import.meta.dirname, 'ci-runner-routing.test.ts');

const SELF_HOSTED_LABELS = ['self-hosted', 'Linux', 'X64', 'botmux-ci'] as const;
const SELF_HOSTED_ELIGIBLE_JOBS = ['build', 'bun-test-shards', 'test'] as const;
const HOSTED_ONLY_AGGREGATOR_JOBS = ['bun-test', 'test-ok'] as const;
const HOSTED_ONLY_LINUX_JOBS = ['bun-binary', 'bun-binary-musl'] as const;
const HOSTED_ONLY_DARWIN_JOBS = ['bun-binary-darwin'] as const;

interface WorkflowJob {
  name?: string;
  'runs-on': string | string[];
}

interface WorkflowDoc {
  jobs: Record<string, WorkflowJob>;
}

interface ActionDoc {
  runs: {
    using: string;
    steps: Array<{
      uses?: string;
      shell?: string;
      with?: Record<string, unknown>;
      run?: string;
    }>;
  };
}

const CI = parseYaml(readFileSync(CI_YML_PATH, 'utf8')) as WorkflowDoc;

function fromJSON(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    throw new Error(`fromJSON() in runs-on expects a JSON string, got ${typeof raw}: ${String(raw)}`);
  }
  return JSON.parse(raw);
}

/**
 * Resolve a job's `runs-on` field under a given GitHub Actions context, matching
 * how GitHub evaluates `${{ ... }}` expressions on `jobs.<id>.runs-on`.
 */
function resolveRunsOn(
  rawRunsOn: string | string[],
  context: {
    vars: Record<string, unknown>;
    github: Record<string, unknown>;
    inputs?: Record<string, unknown>;
  },
): string | string[] {
  if (Array.isArray(rawRunsOn)) return rawRunsOn;
  const trimmed = rawRunsOn.trim();
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(trimmed);
  if (!match) return rawRunsOn;
  const evaluated = evaluateExpression(
    match[1]!,
    { inputs: {}, ...context },
    { fromjson: fromJSON },
  );
  if (typeof evaluated === 'string' && evaluated.length > 0) return evaluated;
  if (Array.isArray(evaluated) && evaluated.length > 0 && evaluated.every((item): item is string => typeof item === 'string' && item.length > 0)) {
    return evaluated;
  }
  throw new Error(`runs-on evaluated to invalid value: ${JSON.stringify(evaluated)}`);
}

function makeMasterPushContext(overrides: {
  vars?: Record<string, unknown>;
  ref?: string;
  actor?: string;
  repository?: string;
  eventName?: string;
  inputs?: Record<string, unknown>;
} = {}) {
  return {
    vars: overrides.vars ?? { SELF_HOSTED_TEST_RUNNERS: 'true' },
    inputs: overrides.inputs ?? {},
    github: {
      event_name: overrides.eventName ?? 'push',
      ref: overrides.ref ?? 'refs/heads/master',
      repository: overrides.repository ?? 'deepcoldy/botmux',
      actor: overrides.actor ?? 'deepcoldy',
      event: {},
    },
  };
}

function makePrContext(overrides: {
  vars?: Record<string, unknown>;
  headRepoFullName?: string | null;
  omitHeadRepo?: boolean;
  omitPullRequest?: boolean;
  repository?: string;
  actor?: string;
  eventName?: string;
  inputs?: Record<string, unknown>;
} = {}) {
  const repository = overrides.repository ?? 'deepcoldy/botmux';
  const headRepo = overrides.omitHeadRepo
    ? null
    : { full_name: overrides.headRepoFullName === undefined ? repository : overrides.headRepoFullName };
  return {
    vars: overrides.vars ?? { SELF_HOSTED_TEST_RUNNERS: 'true' },
    inputs: overrides.inputs ?? {},
    github: {
      event_name: overrides.eventName ?? 'pull_request',
      ref: 'refs/pull/9999/merge',
      repository,
      actor: overrides.actor ?? 'deepcoldy',
      event: overrides.omitPullRequest ? {} : { pull_request: { head: { repo: headRepo } } },
    },
  };
}

function makeDispatchContext(overrides: {
  vars?: Record<string, unknown>;
  useSelfHosted?: boolean;
  omitUseSelfHosted?: boolean;
  actor?: string;
  repository?: string;
  eventName?: string;
} = {}) {
  return {
    vars: overrides.vars ?? { SELF_HOSTED_TEST_RUNNERS: 'true' },
    inputs: overrides.omitUseSelfHosted
      ? {}
      : {
          pr_number: '9999',
          base_sha: 'a'.repeat(40),
          base_ref: 'master',
          head_sha: 'b'.repeat(40),
          use_self_hosted: overrides.useSelfHosted ?? true,
        },
    github: {
      event_name: overrides.eventName ?? 'issue_comment',
      ref: 'refs/heads/master',
      repository: overrides.repository ?? 'deepcoldy/botmux',
      actor: overrides.actor ?? 'deepcoldy',
      event: {},
    },
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ci.yml self-hosted runner routing and trust boundary', () => {
  it('keeps this test file Bun-compatible (never enters Vitest-only allowlist)', () => {
    expect(isDeferredFromBunLeg(readFileSync(SELF_FILE_PATH, 'utf8'))).toBe(false);
  });

  it('accounts for every job in ci.yml with explicit dual-pool placement', () => {
    const allExpected = [
      ...SELF_HOSTED_ELIGIBLE_JOBS,
      ...HOSTED_ONLY_AGGREGATOR_JOBS,
      ...HOSTED_ONLY_LINUX_JOBS,
      ...HOSTED_ONLY_DARWIN_JOBS,
    ].sort();
    expect(Object.keys(CI.jobs).sort()).toEqual(allExpected);
  });

  it('routes build and unit shards to self-hosted botmux-ci pool on trusted triggers and approved /ci dispatch', () => {
    const trustedContexts = [
      makeMasterPushContext({ actor: 'deepcoldy' }),
      makeMasterPushContext({ actor: 'release-maintainer' }),
      makePrContext({ headRepoFullName: 'deepcoldy/botmux', actor: 'deepcoldy' }),
      makeDispatchContext({ useSelfHosted: true, actor: 'deepcoldy' }),
      makeDispatchContext({ useSelfHosted: true, actor: 'repo-maintainer' }),
    ];

    for (const ctx of trustedContexts) {
      for (const jobId of SELF_HOSTED_ELIGIBLE_JOBS) {
        expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toEqual([...SELF_HOSTED_LABELS]);
      }
    }
  });

  it('always routes external fork PRs to ubuntu-latest even when enabled, even if re-run by deepcoldy or with forged workflow_call input', () => {
    const forkContexts = [
      makePrContext({ headRepoFullName: 'external-user/botmux', actor: 'external-user' }),
      makePrContext({ headRepoFullName: 'external-user/botmux', actor: 'deepcoldy' }),
      makePrContext({ headRepoFullName: 'external-user/botmux', actor: 'external-user', inputs: { use_self_hosted: true } }),
      makePrContext({ headRepoFullName: 'deepcoldy/botmux-fork', actor: 'deepcoldy' }),
      makePrContext({ headRepoFullName: null, actor: 'deepcoldy' }),
      makePrContext({ omitHeadRepo: true, actor: 'deepcoldy' }),
      makePrContext({ omitPullRequest: true, actor: 'deepcoldy' }),
      makeDispatchContext({ useSelfHosted: false }),
      makeDispatchContext({ omitUseSelfHosted: true }),
    ];

    for (const ctx of forkContexts) {
      for (const jobId of [...SELF_HOSTED_ELIGIBLE_JOBS, ...HOSTED_ONLY_AGGREGATOR_JOBS, ...HOSTED_ONLY_LINUX_JOBS]) {
        expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('ubuntu-latest');
      }
      for (const jobId of HOSTED_ONLY_DARWIN_JOBS) {
        expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('macos-15');
      }
    }
  });

  it('keeps untrusted same-repo actors, non-master pushes, and unknown events on ubuntu-latest even with use_self_hosted=true', () => {
    const untrustedContexts = [
      makePrContext({ headRepoFullName: 'deepcoldy/botmux', actor: 'other-collaborator' }),
      makePrContext({ headRepoFullName: 'deepcoldy/botmux', actor: 'dependabot[bot]' }),
      makePrContext({ headRepoFullName: 'deepcoldy/botmux', actor: 'other-collaborator', inputs: { use_self_hosted: true } }),
      makeMasterPushContext({ ref: 'refs/heads/feature/test', actor: 'deepcoldy' }),
      makeMasterPushContext({ ref: 'refs/tags/v1.0.0', actor: 'deepcoldy' }),
      makePrContext({ eventName: 'pull_request_target', headRepoFullName: 'deepcoldy/botmux', actor: 'deepcoldy', inputs: { use_self_hosted: true } }),
      makeMasterPushContext({ eventName: 'workflow_dispatch', ref: 'refs/heads/master', actor: 'deepcoldy', inputs: { use_self_hosted: true } }),
      makeMasterPushContext({ eventName: 'schedule', ref: 'refs/heads/master', actor: 'deepcoldy', inputs: { use_self_hosted: true } }),
      makeMasterPushContext({ eventName: 'merge_group', ref: 'refs/heads/master', actor: 'deepcoldy', inputs: { use_self_hosted: true } }),
    ];

    for (const ctx of untrustedContexts) {
      for (const jobId of SELF_HOSTED_ELIGIBLE_JOBS) {
        expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('ubuntu-latest');
      }
    }
  });

  it('falls back ALL jobs to GitHub-hosted runners whenever vars.SELF_HOSTED_TEST_RUNNERS != "true"', () => {
    const disabledVarsList: Array<Record<string, unknown>> = [
      {},
      { SELF_HOSTED_TEST_RUNNERS: '' },
      { SELF_HOSTED_TEST_RUNNERS: 'false' },
      { SELF_HOSTED_TEST_RUNNERS: '0' },
      { SELF_HOSTED_TEST_RUNNERS: '1' },
      { SELF_HOSTED_TEST_RUNNERS: 'yes' },
    ];

    for (const vars of disabledVarsList) {
      for (const ctx of [
        makeMasterPushContext({ vars }),
        makePrContext({ vars, headRepoFullName: 'deepcoldy/botmux', actor: 'deepcoldy' }),
        makeDispatchContext({ vars, useSelfHosted: true }),
      ]) {
        for (const jobId of [...SELF_HOSTED_ELIGIBLE_JOBS, ...HOSTED_ONLY_AGGREGATOR_JOBS, ...HOSTED_ONLY_LINUX_JOBS]) {
          expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('ubuntu-latest');
        }
        for (const jobId of HOSTED_ONLY_DARWIN_JOBS) {
          expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('macos-15');
        }
      }
    }
  });

  it('keeps packaging jobs and lightweight shard aggregators strictly on GitHub-hosted runners even when self-hosted pool is active', () => {
    const activeContexts = [
      makeMasterPushContext(),
      makePrContext({ headRepoFullName: 'deepcoldy/botmux', actor: 'deepcoldy' }),
      makeDispatchContext({ useSelfHosted: true }),
    ];

    for (const ctx of activeContexts) {
      for (const jobId of [...HOSTED_ONLY_AGGREGATOR_JOBS, ...HOSTED_ONLY_LINUX_JOBS]) {
        expect(CI.jobs[jobId]!['runs-on']).toBe('ubuntu-latest');
        expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('ubuntu-latest');
      }
      for (const jobId of HOSTED_ONLY_DARWIN_JOBS) {
        expect(CI.jobs[jobId]!['runs-on']).toBe('macos-15');
        expect(resolveRunsOn(CI.jobs[jobId]!['runs-on'], ctx)).toBe('macos-15');
      }
    }
  });
});

describe.skipIf(process.platform !== 'linux')('scripts/ci-enable-bwrap.sh non-sudo self-hosted runner behavior', () => {
  it('exits 0 quickly without invoking sudo when single and nested bwrap already work', () => {
    const sandbox = makeTempDir('botmux-bwrap-fastpath-');
    const fakeBin = join(sandbox, 'bin');
    const sudoLog = join(sandbox, 'sudo.log');
    mkdirSync(fakeBin);

    writeExecutable(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n');
    writeExecutable(join(fakeBin, 'bwrap'), '#!/bin/sh\nexit 0\n');
    writeExecutable(
      join(fakeBin, 'sudo'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sudoLog}'\necho "unexpected sudo call" >&2\nexit 99\n`,
    );

    const started = Date.now();
    const res = spawnSync('bash', [BWRAP_SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        // The privileged repair branch is only allowed on throwaway GitHub-hosted runners.
        RUNNER_ENVIRONMENT: 'github-hosted',
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });
    const elapsedMs = Date.now() - started;

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(existsSync(sudoLog)).toBe(false);
    expect(res.stdout).toContain('bwrap userns OK');
    expect(res.stdout).toContain('nested bwrap OK');
    expect(res.stdout + res.stderr).not.toContain('::warning');
  });

  it('uses non-interactive sudo -n and exits 0 quickly with warning when bwrap is unavailable without passwordless sudo', () => {
    const sandbox = makeTempDir('botmux-bwrap-nosudo-');
    const fakeBin = join(sandbox, 'bin');
    const sudoLog = join(sandbox, 'sudo.log');
    mkdirSync(fakeBin);

    writeExecutable(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n');
    writeExecutable(join(fakeBin, 'bwrap'), '#!/bin/sh\necho "userns denied" >&2\nexit 1\n');
    writeExecutable(
      join(fakeBin, 'sudo'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${sudoLog}'`,
        'if [ "$1" != "-n" ]; then echo "missing -n flag" >&2; exit 88; fi',
        'echo "sudo: a password is required" >&2',
        'exit 1',
      ].join('\n') + '\n',
    );

    const started = Date.now();
    const res = spawnSync('bash', [BWRAP_SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        // The privileged repair branch is only allowed on throwaway GitHub-hosted runners.
        RUNNER_ENVIRONMENT: 'github-hosted',
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });
    const elapsedMs = Date.now() - started;

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(existsSync(sudoLog)).toBe(true);
    const sudoCalls = readFileSync(sudoLog, 'utf8').trim().split('\n');
    expect(sudoCalls.length).toBeGreaterThan(0);
    for (const call of sudoCalls) {
      expect(call.startsWith('-n ')).toBe(true);
    }
    expect(res.stdout).toContain('::warning title=bwrap unavailable::');
  });

  it('still runs privileged setup via sudo -n when single-level passes but nested bwrap initially fails', () => {
    const sandbox = makeTempDir('botmux-bwrap-nested-fix-');
    const fakeBin = join(sandbox, 'bin');
    const fixedFlag = join(sandbox, 'fixed');
    mkdirSync(fakeBin);

    writeExecutable(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n');
    writeExecutable(
      join(fakeBin, 'bwrap'),
      [
        '#!/bin/sh',
        'case " $* " in',
        '  *" bwrap "*)',
        `    if [ -f '${fixedFlag}' ]; then exit 0; fi`,
        '    echo "nested denied" >&2',
        '    exit 1',
        '    ;;',
        '  *) exit 0 ;;',
        'esac',
      ].join('\n') + '\n',
    );
    writeExecutable(
      join(fakeBin, 'sudo'),
      [
        '#!/bin/sh',
        'if [ "$1" != "-n" ]; then exit 88; fi',
        `touch '${fixedFlag}'`,
        'exit 0',
      ].join('\n') + '\n',
    );

    const res = spawnSync('bash', [BWRAP_SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        // The privileged repair branch is only allowed on throwaway GitHub-hosted runners.
        RUNNER_ENVIRONMENT: 'github-hosted',
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(existsSync(fixedFlag)).toBe(true);
    expect(res.stdout).toContain('bwrap userns OK');
    expect(res.stdout).toContain('nested bwrap OK');
    expect(res.stdout + res.stderr).not.toContain('::warning');
  });

  it('never mutates a persistent self-hosted host (even as root) when bwrap fails', () => {
    const sandbox = makeTempDir('botmux-bwrap-selfhosted-root-');
    const fakeBin = join(sandbox, 'bin');
    const callDir = join(sandbox, 'calls');
    mkdirSync(fakeBin);
    mkdirSync(callDir);

    writeExecutable(join(fakeBin, 'id'), '#!/bin/sh\necho 0\n');
    writeExecutable(join(fakeBin, 'bwrap'), '#!/bin/sh\necho "userns denied" >&2\nexit 1\n');
    for (const cmd of ['sysctl', 'apt-get', 'apparmor_parser', 'sudo']) {
      const log = join(callDir, `${cmd}.log`);
      writeExecutable(
        join(fakeBin, cmd),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`,
      );
    }

    const started = Date.now();
    const res = spawnSync('bash', [BWRAP_SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_ENVIRONMENT: 'self-hosted',
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });
    const elapsedMs = Date.now() - started;

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(elapsedMs).toBeLessThan(5_000);
    // A persistent slot host must never receive the global repair mutations.
    for (const cmd of ['sysctl', 'apt-get', 'apparmor_parser', 'sudo']) {
      expect(existsSync(join(callDir, `${cmd}.log`))).toBe(false);
    }
    expect(res.stdout).toContain('bwrap setup skipped on self-hosted runner');
    // The tail probes still run and report the unavailable sandbox loudly.
    expect(res.stdout).toContain('::warning title=bwrap unavailable::');
  });

  it('does not invoke sudo for a non-root self-hosted runner when bwrap fails', () => {
    const sandbox = makeTempDir('botmux-bwrap-selfhosted-nonroot-');
    const fakeBin = join(sandbox, 'bin');
    const sudoLog = join(sandbox, 'sudo.log');
    mkdirSync(fakeBin);

    writeExecutable(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n');
    writeExecutable(join(fakeBin, 'bwrap'), '#!/bin/sh\nexit 1\n');
    writeExecutable(
      join(fakeBin, 'sudo'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sudoLog}'\nexit 0\n`,
    );

    const res = spawnSync('bash', [BWRAP_SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_ENVIRONMENT: 'self-hosted',
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(existsSync(sudoLog)).toBe(false);
    expect(res.stdout).toContain('bwrap setup skipped on self-hosted runner');
  });

  it('still runs the privileged repair on throwaway github-hosted runners as root (positive control)', () => {
    const sandbox = makeTempDir('botmux-bwrap-githubhosted-root-');
    const fakeBin = join(sandbox, 'bin');
    const callDir = join(sandbox, 'calls');
    const fakeProfile = join(sandbox, 'bwrap-userns-restrict');
    mkdirSync(fakeBin);
    mkdirSync(callDir);
    writeFileSync(fakeProfile, 'profile bwrap-userns-restrict {}\n', 'utf8');

    writeExecutable(join(fakeBin, 'id'), '#!/bin/sh\necho 0\n');
    writeExecutable(join(fakeBin, 'bwrap'), '#!/bin/sh\nexit 1\n');
    // Every privileged mutation is a recording fake shadowing the real PATH, so
    // this root-shaped hosted path can never invoke the real host commands —
    // especially `apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict`.
    for (const cmd of ['sysctl', 'apt-get', 'apparmor_parser', 'sudo']) {
      const log = join(callDir, `${cmd}.log`);
      writeExecutable(
        join(fakeBin, cmd),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`,
      );
    }

    const res = spawnSync('bash', [BWRAP_SCRIPT_PATH], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_ENVIRONMENT: 'github-hosted',
        // Exercise the AppArmor unload branch against a sandbox profile seam.
        BOTMUX_CI_BWRAP_APPARMOR_PROFILE: fakeProfile,
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(readFileSync(join(callDir, 'sysctl.log'), 'utf8').trim()).toBe(
      '-w kernel.apparmor_restrict_unprivileged_userns=0',
    );
    // The AppArmor branch runs with the exact -R argument against the sandbox
    // profile; the real /etc profile and the real apparmor_parser are untouched.
    expect(readFileSync(join(callDir, 'apparmor_parser.log'), 'utf8').trim()).toBe(
      `-R ${fakeProfile}`,
    );
    // Fake bwrap is on PATH so the apt install branch is skipped; the root path
    // calls privileged commands directly, so sudo is never invoked.
    expect(existsSync(join(callDir, 'apt-get.log'))).toBe(false);
    expect(existsSync(join(callDir, 'sudo.log'))).toBe(false);
    expect(res.stdout).toContain('unloaded AppArmor profile bwrap-userns-restrict');
    expect(res.stdout).not.toContain('bwrap setup skipped on self-hosted runner');
  });
});

describe.skipIf(process.platform !== 'linux')('.github/actions/setup-bun/action.yml self-hosted isolation', () => {
  const action = parseYaml(readFileSync(SETUP_BUN_ACTION_PATH, 'utf8')) as ActionDoc;
  const cacheStep = action.runs.steps.find(step => step.uses?.startsWith('actions/cache@'));
  const installStep = action.runs.steps.find(step => step.shell === 'bash' && typeof step.run === 'string');

  it('caches inside user HOME (~/.bun/bin/bun) so per-slot HOME isolation applies', () => {
    expect(cacheStep?.with?.path).toBe('~/.bun/bin/bun');
    expect(installStep?.run).toBeTruthy();
  });

  it('reuses a matching pre-existing $HOME/.bun/bin/bun without invoking node/npm', () => {
    const sandbox = makeTempDir('botmux-setup-bun-reuse-');
    const fakeHome = join(sandbox, 'home');
    const fakeRunnerTemp = join(sandbox, 'runner-temp');
    const fakeBin = join(sandbox, 'bin');
    const githubPathFile = join(sandbox, 'github-path');
    mkdirSync(join(fakeHome, '.bun', 'bin'), { recursive: true });
    mkdirSync(fakeRunnerTemp, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(githubPathFile, '', 'utf8');

    writeExecutable(
      join(fakeHome, '.bun', 'bin', 'bun'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; else echo "1.4.4+test"; fi\n',
    );
    writeExecutable(join(fakeBin, 'node'), '#!/bin/sh\necho "should not download" >&2\nexit 99\n');

    const res = spawnSync('bash', ['-c', installStep!.run!], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        RUNNER_TEMP: fakeRunnerTemp,
        RUNNER_OS: 'Linux',
        RUNNER_ARCH: 'X64',
        BUN_VERSION: '1.4.4',
        GITHUB_ACTION_PATH: join(REPO_ROOT, '.github/actions/setup-bun'),
        GITHUB_PATH: githubPathFile,
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 10_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(readFileSync(githubPathFile, 'utf8').trim()).toBe(join(fakeHome, '.bun', 'bin'));
    expect(lstatSync(join(fakeHome, '.bun', 'bin', 'bunx')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(fakeHome, '.bun', 'bin', 'bunx'))).toBe('bun');
    expect(readdirSync(fakeRunnerTemp)).toEqual([]);
  });

  it('stages downloads and npm cache inside $RUNNER_TEMP, installs atomically into $HOME, and leaves zero temp residue', () => {
    const sandbox = makeTempDir('botmux-setup-bun-install-');
    const fakeHome = join(sandbox, 'home');
    const fakeRunnerTemp = join(sandbox, 'runner-temp');
    const fakeBin = join(sandbox, 'bin');
    const githubPathFile = join(sandbox, 'github-path');
    const packRecordFile = join(sandbox, 'pack-record.json');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeRunnerTemp, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(githubPathFile, '', 'utf8');

    // Fake `node` intercepting `ci-net-retry.mjs npm pack @oven/<pkg>@1.4.4 --pack-destination <dir>`
    const realNode = process.execPath;
    writeExecutable(
      join(fakeBin, 'node'),
      `#!${realNode}\n` + [
        "const { execFileSync } = require('node:child_process');",
        "const { chmodSync, mkdirSync, writeFileSync } = require('node:fs');",
        "const { join } = require('node:path');",
        'const args = process.argv.slice(2);',
        "const pkgSpec = args[args.indexOf('pack') + 1];",
        "const dest = args[args.indexOf('--pack-destination') + 1];",
        `writeFileSync(${JSON.stringify(packRecordFile)}, JSON.stringify({ pkgSpec, dest, npmCache: process.env.npm_config_cache ?? null }));`,
        'const match = /^@oven\\/([^@]+)@(.+)$/.exec(pkgSpec);',
        'if (!match) process.exit(2);',
        "const stage = join(dest, 'build-tgz');",
        "mkdirSync(join(stage, 'package', 'bin'), { recursive: true });",
        "const fakeBun = join(stage, 'package', 'bin', 'bun');",
        "writeFileSync(fakeBun, '#!/bin/sh\\nif [ \"$1\" = \"--version\" ]; then echo \"' + match[2] + '\"; else echo \"' + match[2] + '+packed\"; fi\\n');",
        'chmodSync(fakeBun, 0o755);',
        "execFileSync('tar', ['-czf', join(dest, 'oven-' + match[1] + '-' + match[2] + '.tgz'), '-C', stage, 'package']);",
      ].join('\n') + '\n',
    );

    const res = spawnSync('bash', ['-c', installStep!.run!], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        RUNNER_TEMP: fakeRunnerTemp,
        RUNNER_OS: 'Linux',
        RUNNER_ARCH: 'X64',
        BUN_VERSION: '1.4.4',
        GITHUB_ACTION_PATH: join(REPO_ROOT, '.github/actions/setup-bun'),
        GITHUB_PATH: githubPathFile,
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      timeout: 15_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);

    const record = JSON.parse(readFileSync(packRecordFile, 'utf8')) as {
      pkgSpec: string;
      dest: string;
      npmCache: string | null;
    };
    expect(record.dest.startsWith(fakeRunnerTemp + '/')).toBe(true);
    expect(record.npmCache?.startsWith(fakeRunnerTemp + '/')).toBe(true);
    expect(existsSync(join(fakeHome, '.npm'))).toBe(false);
    expect(readdirSync(fakeRunnerTemp)).toEqual([]);
    expect(readdirSync(join(fakeHome, '.bun', 'bin')).sort()).toEqual(['bun', 'bunx']);
    expect(readFileSync(githubPathFile, 'utf8').trim()).toBe(join(fakeHome, '.bun', 'bin'));
  });
});

describe.skipIf(process.platform !== 'linux')('ci.yml Vitest shard worker cap on self-hosted runners', () => {
  interface CiStep {
    name?: string;
    run?: string;
  }
  const testJob = CI.jobs.test as unknown as {
    strategy?: { matrix?: { shard?: unknown[] } };
    steps?: CiStep[];
  };
  const shardCount = Array.isArray(testJob.strategy?.matrix?.shard) ? testJob.strategy.matrix.shard.length : 0;
  const shardStep = testJob.steps?.find(step => step.name?.startsWith('Unit tests (shard'));

  it('pins the --maxWorkers=6 conditional to the self-hosted pool in the shard step', () => {
    expect(shardStep?.run).toBeTruthy();
    const runScript = shardStep!.run!;
    // Static guard: the cap is decided from the runner-injected environment.
    expect(runScript).toContain('${RUNNER_ENVIRONMENT:-}');
    expect(runScript).toContain('"self-hosted"');
    expect(runScript).toContain('worker_flag="--maxWorkers=6"');
    // The cap is only appended inside the self-hosted branch.
    const selfBranch = runScript.slice(runScript.indexOf('if ['), runScript.indexOf('fi'));
    expect(selfBranch).toContain('--maxWorkers=6');
  });

  it('passes --maxWorkers=6 to vitest only when RUNNER_ENVIRONMENT=self-hosted', () => {
    const sandbox = makeTempDir('botmux-ci-worker-cap-');
    const fakeBin = join(sandbox, 'bin');
    mkdirSync(fakeBin);
    writeExecutable(
      join(fakeBin, 'bun'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$BUN_ARGS_LOG"\nexit 0\n`,
    );
    // Simulate GitHub's matrix interpolation; the rest is real shell.
    const script = shardStep!.run!.replaceAll('${{ matrix.shard }}', '1');
    const pathEnv = `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;
    const { RUNNER_ENVIRONMENT: _inheritedRunnerEnv, ...baseEnv } = process.env;

    const probe = (runnerEnv: string | undefined, logFile: string) =>
      spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...baseEnv,
          ...(runnerEnv === undefined ? {} : { RUNNER_ENVIRONMENT: runnerEnv }),
          BUN_ARGS_LOG: logFile,
          PATH: pathEnv,
        },
        timeout: 10_000,
      });

    const selfLog = join(sandbox, 'bun-self.log');
    const self = probe('self-hosted', selfLog);
    expect(self.error).toBeUndefined();
    expect(self.status).toBe(0);
    const selfArgs = readFileSync(selfLog, 'utf8').trim();
    expect(shardCount).toBeGreaterThan(0);
    expect(selfArgs).toContain(`run test -- --shard=1/${shardCount}`);
    expect(selfArgs).toContain('--maxWorkers=6');

    const hostedLog = join(sandbox, 'bun-hosted.log');
    const hosted = probe('github-hosted', hostedLog);
    expect(hosted.error).toBeUndefined();
    expect(hosted.status).toBe(0);
    const hostedArgs = readFileSync(hostedLog, 'utf8').trim();
    expect(hostedArgs).toContain(`run test -- --shard=1/${shardCount}`);
    expect(hostedArgs).not.toContain('--maxWorkers');

    const unsetLog = join(sandbox, 'bun-unset.log');
    const unset = probe(undefined, unsetLog);
    expect(unset.error).toBeUndefined();
    expect(unset.status).toBe(0);
    expect(readFileSync(unsetLog, 'utf8').trim()).not.toContain('--maxWorkers');
  });
});

describe.skipIf(process.platform !== 'linux')('ci.yml Bun shard step keeps the runner default concurrency', () => {
  interface CiStep {
    name?: string;
    run?: string;
  }
  const bunJob = CI.jobs['bun-test-shards'] as unknown as {
    strategy?: { matrix?: { shard?: unknown[] } };
    steps?: CiStep[];
  };
  const shardCount = Array.isArray(bunJob.strategy?.matrix?.shard) ? bunJob.strategy.matrix.shard.length : 0;
  const shardStep = bunJob.steps?.find(step => step.name?.startsWith('Bun tests (shard'));

  // 源码结构护栏(K4)：GitHub workflow 的两个 Bun 执行入口必须共用同一个
  // PID 隔离启动器；只测 full shard 会让 targeted 入口静默漂移。
  it('uses the private PID launcher for targeted and full Bun execution', () => {
    const steps = bunJob.steps ?? [];
    const targeted = steps.find(step => step.name === 'Bun targeted tests (changed tests + runtime canaries)');
    expect(targeted?.run).toBeTruthy();
    for (const step of [targeted, shardStep]) {
      expect(step!.run).toMatch(/^bash scripts\/ci-private-pid-run\.sh bun run test:bun /);
    }
  });

  it('does not override BOTMUX_BUN_TEST_CONCURRENCY for any runner environment', () => {
    expect(shardStep?.run).toBeTruthy();
    expect(shardCount).toBe(12);
    // The step must stay a single bun invocation. Re-adding a conditional
    // export of BOTMUX_BUN_TEST_CONCURRENCY=6 recreates the first-wave
    // contention that lost heavy Traex/Grok/AGY integration files in run
    // 47111895453 (7 files across shards 1/2); the runner default (4 on the
    // 8-core affinity slots) is the proven setting.
    expect(shardStep!.run).not.toContain('BOTMUX_BUN_TEST_CONCURRENCY');
    const sandbox = makeTempDir('botmux-ci-bun-concurrency-');
    const fakeBin = join(sandbox, 'bin');
    mkdirSync(fakeBin);
    const namespaceShim = '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--" ]; then shift; break; fi\n  shift\ndone\nexec "$@"\n';
    for (const tool of ['unshare', 'bwrap']) {
      writeExecutable(join(fakeBin, tool), namespaceShim);
    }
    writeExecutable(
      join(fakeBin, 'bun'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$BUN_ARGS_LOG"\nprintf '%s\\n' "\${BOTMUX_BUN_TEST_CONCURRENCY-<unset>}" >> "$BUN_CONCURRENCY_LOG"\nexit 0\n`,
    );
    // Simulate GitHub's matrix interpolation; the rest is real shell.
    const script = shardStep!.run!.replaceAll('${{ matrix.shard }}', '1');
    const pathEnv = `${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;
    const {
      RUNNER_ENVIRONMENT: _inheritedRunnerEnv,
      BOTMUX_BUN_TEST_CONCURRENCY: _inheritedBunConcurrency,
      ...baseEnv
    } = process.env;

    const probe = (runnerEnv: string | undefined, argsLog: string, concurrencyLog: string) =>
      spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...baseEnv,
          ...(runnerEnv === undefined ? {} : { RUNNER_ENVIRONMENT: runnerEnv }),
          BUN_ARGS_LOG: argsLog,
          BUN_CONCURRENCY_LOG: concurrencyLog,
          PATH: pathEnv,
        },
        timeout: 10_000,
      });

    const runProbe = (runnerEnv: string | undefined, label: string) => {
      const argsLog = join(sandbox, `bun-${label}-args.log`);
      const concurrencyLog = join(sandbox, `bun-${label}-concurrency.log`);
      const result = probe(runnerEnv, argsLog, concurrencyLog);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      return {
        args: readFileSync(argsLog, 'utf8').trim(),
        concurrency: readFileSync(concurrencyLog, 'utf8').trim(),
      };
    };

    const expectedArgs = `run test:bun -- --shard=1/${shardCount} --timings-output=artifacts/bun-shard-1.json`;
    for (const [label, runnerEnv] of [['self', 'self-hosted'], ['hosted', 'github-hosted'], ['unset', undefined]] as const) {
      const probed = runProbe(runnerEnv, label);
      expect(probed.args).toBe(expectedArgs);
      // No workflow-level override: the runner's own concurrency formula
      // decides (default 4 on the self-hosted 8-core affinity slots).
      expect(probed.concurrency).toBe('<unset>');
    }
  });
});
