import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  CORE_STATUS_CONTEXTS,
  GITHUB_COMPARE_FILE_CAP,
  HOSTED_RUNNER,
  SELF_HOSTED_LABELS,
  cancelSupersededDispatchRuns,
  classifySensitiveFiles,
  computeFinalStatusPayloadsFromJobs,
  computePendingStatusPayloads,
  createDispatchGeneration,
  evaluateDispatchGates,
  evaluatePreApiGate,
  extractDispatchRunIdsFromReceipts,
  extractDispatchRunIdsFromStatuses,
  formatDispatchReceiptComment,
  formatGateRejectionComment,
  isDispatchSuperseded,
  matchSensitivePath,
  normalizeRepoPath,
  parseCiCommand,
  parseLoginList,
  resolveMaintainerAllowlist,
  runDispatchGate,
  runReportStatuses,
  withCommitStatusLock,
  STATUS_LOCK_EMPTY_TREE_SHA,
} from '../scripts/ci-review-dispatch-policy.mjs';
import { synthesizePrTestMerge } from '../scripts/ci-checkout-pr-merge.mjs';
import { resolvePullRequestChangedFiles } from '../scripts/ci-binary-trigger.mjs';
import { isDeferredFromBunLeg } from './helpers/bun-leg-selectors.js';
import { evaluateExpression, format, isTruthy } from './helpers/github-expression.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SELF_FILE_PATH = resolve(import.meta.dirname, 'ci-review-dispatch-policy.test.ts');
const CI_YML_PATH = join(REPO_ROOT, '.github/workflows/ci.yml');
const DISPATCH_YML_PATH = join(REPO_ROOT, '.github/workflows/ci-dispatch.yml');
const POLICY_SCRIPT_PATH = join(REPO_ROOT, 'scripts/ci-review-dispatch-policy.mjs');
const MERGE_SCRIPT_PATH = join(REPO_ROOT, 'scripts/ci-checkout-pr-merge.mjs');

const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const OTHER_SHA = '9999999999999999999999999999999999999999';
const REPO = 'deepcoldy/botmux';
const GIT_EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const immediateLock = async ({ run }: { run: () => Promise<unknown> }) => run();

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makePr(overrides: Record<string, unknown> = {}) {
  return {
    number: 4242,
    state: 'open',
    changed_files: 2,
    user: { login: 'external-dev' },
    head: {
      sha: HEAD_SHA,
      repo: { full_name: 'external-dev/botmux' },
    },
    base: {
      sha: BASE_SHA,
      ref: 'master',
      repo: { full_name: REPO },
    },
    ...overrides,
  };
}

function makeCleanCompare(files: Array<string | { filename: string; previous_filename?: string }> = ['src/cli/example.ts', 'test/example.test.ts']) {
  return {
    ok: true,
    files: files.map((f) => (typeof f === 'string' ? { filename: f } : f)),
    totalFiles: files.length,
    truncated: false,
  };
}

describe('Gate 1 — /ci command parsing and maintainer allowlist', () => {
  it('stays Bun-compatible (never enters Vitest-only allowlist)', () => {
    expect(isDeferredFromBunLeg(readFileSync(SELF_FILE_PATH, 'utf8'))).toBe(false);
  });

  it('parses valid /ci commands on line 1 or standalone lines with optional --runner flag', () => {
    expect(parseCiCommand(`/ci ${HEAD_SHA}`)).toEqual({
      kind: 'valid',
      requestedSha: HEAD_SHA,
      requestedRunner: 'auto',
      lineNumber: 1,
      rawLine: `/ci ${HEAD_SHA}`,
    });

    expect(parseCiCommand(`  /ci   ${HEAD_SHA}\t--runner=hosted  `)).toEqual({
      kind: 'valid',
      requestedSha: HEAD_SHA,
      requestedRunner: 'hosted',
      lineNumber: 1,
      rawLine: `/ci   ${HEAD_SHA}\t--runner=hosted`,
    });

    expect(parseCiCommand(`Review looks clean.\r\n\r\n/ci ${HEAD_SHA} --runner=self-hosted\r\nThanks!`)).toEqual({
      kind: 'valid',
      requestedSha: HEAD_SHA,
      requestedRunner: 'self-hosted',
      lineNumber: 3,
      rawLine: `/ci ${HEAD_SHA} --runner=self-hosted`,
    });
  });

  it('ignores non-command prose, blockquotes, code blocks, and HTML comments', () => {
    expect(parseCiCommand('')).toEqual({ kind: 'none' });
    expect(parseCiCommand('LGTM! Ready to run CI.')).toEqual({ kind: 'none' });
    expect(parseCiCommand(`Please run /ci ${HEAD_SHA} when ready`)).toEqual({ kind: 'none' });
    const hiddenCommands = [
      `> /ci ${HEAD_SHA}`,
      `\`\`\`\n/ci ${HEAD_SHA}\n\`\`\``,
      `~~~\n/ci ${HEAD_SHA} --runner=hosted\n~~~`,
      `<!-- /ci ${HEAD_SHA} -->`,
      `<!--\n/ci ${HEAD_SHA}\n-->`,
      `    /ci ${HEAD_SHA}`,
      `\t/ci ${HEAD_SHA}`,
      `> Example:\n/ci ${HEAD_SHA}`,
    ];
    for (const body of hiddenCommands) {
      expect(parseCiCommand(body), body).toEqual({ kind: 'none' });
    }
    expect(parseCiCommand(`/CI ${HEAD_SHA}`)).toEqual({ kind: 'none' });
    // A command after a real blank-line boundary remains live.
    expect(parseCiCommand(`> Example:\n\n/ci ${HEAD_SHA}`)).toMatchObject({ kind: 'valid', requestedSha: HEAD_SHA });
    expect(parseCiCommand(`<!-- note -->\n\n/ci ${HEAD_SHA}`)).toMatchObject({ kind: 'valid', requestedSha: HEAD_SHA });
    for (const emptyComment of ['<!-->', '<!--->']) {
      expect(parseCiCommand(`${emptyComment}\n/ci ${HEAD_SHA}`)).toMatchObject({ kind: 'valid', requestedSha: HEAD_SHA });
    }
  });

  it('rejects malformed /ci directives (short SHA, uppercase SHA, extra args, invalid flag, multiple commands)', () => {
    expect(parseCiCommand('/ci')).toMatchObject({ kind: 'invalid', reason: 'missing-sha' });
    expect(parseCiCommand('/ci abc1234')).toMatchObject({ kind: 'invalid', reason: 'invalid-sha' });
    expect(parseCiCommand(`/ci ${'a'.repeat(39)}`)).toMatchObject({ kind: 'invalid', reason: 'invalid-sha' });
    expect(parseCiCommand(`/ci ${'a'.repeat(41)}`)).toMatchObject({ kind: 'invalid', reason: 'invalid-sha' });
    expect(parseCiCommand(`/ci ${'g'.repeat(40)}`)).toMatchObject({ kind: 'invalid', reason: 'invalid-sha' });
    expect(parseCiCommand(`/ci ${HEAD_SHA.toUpperCase()}`)).toMatchObject({ kind: 'invalid', reason: 'sha-not-lowercase' });
    expect(parseCiCommand(`/ci ${HEAD_SHA} --runner=fast`)).toMatchObject({ kind: 'invalid', reason: 'invalid-runner-flag' });
    expect(parseCiCommand(`/ci ${HEAD_SHA} --force`)).toMatchObject({ kind: 'invalid', reason: 'invalid-runner-flag' });
    expect(parseCiCommand(`/ci ${HEAD_SHA} --runner=hosted extra`)).toMatchObject({ kind: 'invalid', reason: 'unexpected-extra-args' });
    expect(parseCiCommand(`/ci ${HEAD_SHA}\n/ci ${OTHER_SHA}`)).toMatchObject({ kind: 'invalid', reason: 'multiple-commands' });
  });

  it('cleans, deduplicates, lowercases login lists and rejects wildcards/invalid entries', () => {
    expect(parseLoginList('  Alice, BOB , , alice\ncharlie-9\tbot-helper[bot] * ../bad ')).toEqual([
      'alice',
      'bob',
      'bot-helper[bot]',
      'charlie-9',
    ]);
    expect(resolveMaintainerAllowlist('', REPO)).toEqual(['deepcoldy']);
    expect(resolveMaintainerAllowlist('   ,  ', REPO)).toEqual(['deepcoldy']);
    expect(resolveMaintainerAllowlist('*, invalid/user', REPO)).toEqual(['deepcoldy']);
    expect(resolveMaintainerAllowlist('DeepColdy, Review-Bot', REPO)).toEqual(['deepcoldy', 'review-bot']);
  });

  it('exits silently for non-PR issue comments, non-command comments, and non-maintainers', () => {
    expect(evaluatePreApiGate({
      isPullRequest: false,
      commentBody: `/ci ${HEAD_SHA}`,
      commentAuthor: 'deepcoldy',
      repository: REPO,
    })).toMatchObject({ proceed: false, action: 'ignore', reason: 'not-pull-request', shouldComment: false });

    expect(evaluatePreApiGate({
      isPullRequest: true,
      commentBody: 'Looks good to me!',
      commentAuthor: 'deepcoldy',
      repository: REPO,
    })).toMatchObject({ proceed: false, action: 'ignore', reason: 'no-command', shouldComment: false });

    // Non-maintainer sending valid OR malformed /ci MUST exit silently with zero comment.
    for (const body of [`/ci ${HEAD_SHA}`, `/ci ${HEAD_SHA} --runner=self-hosted`, '/ci badsha']) {
      expect(evaluatePreApiGate({
        isPullRequest: true,
        commentBody: body,
        commentAuthor: 'random-outsider',
        repository: REPO,
        maintainersRaw: '',
      })).toMatchObject({ proceed: false, action: 'ignore', reason: 'not-maintainer', shouldComment: false });
    }

    // Maintainer matching is case-insensitive.
    expect(evaluatePreApiGate({
      isPullRequest: true,
      commentBody: `/ci ${HEAD_SHA}`,
      commentAuthor: 'DEEPCOLDY',
      repository: REPO,
      maintainersRaw: '',
    })).toMatchObject({ proceed: true, action: 'continue' });

    // Maintainer sending malformed /ci gets a rejection notice instead of running CI.
    expect(evaluatePreApiGate({
      isPullRequest: true,
      commentBody: '/ci abc1234',
      commentAuthor: 'deepcoldy',
      repository: REPO,
    })).toMatchObject({ proceed: false, action: 'reject', reason: 'invalid-command:invalid-sha', shouldComment: true });
  });
});

describe('Gate 2 — zero-TOCTOU exact SHA and base ancestry verification', () => {
  it('rejects closed/merged PRs, missing PRs, force-pushed SHA mismatches, and untrusted base SHAs', () => {
    const baseInput = {
      isPullRequest: true,
      commentBody: `/ci ${HEAD_SHA}`,
      commentAuthor: 'deepcoldy',
      repository: REPO,
      selfHostedEnabledRaw: 'true',
      baseAncestry: { ok: true, status: 'ahead' },
      compareDiff: makeCleanCompare(),
    };

    expect(evaluateDispatchGates({ ...baseInput, pr: null })).toMatchObject({
      approved: false,
      reason: 'pr-not-found',
      shouldComment: true,
    });

    expect(evaluateDispatchGates({ ...baseInput, pr: makePr({ state: 'closed' }) })).toMatchObject({
      approved: false,
      reason: 'pr-not-open',
      shouldComment: true,
    });

    const mismatch = evaluateDispatchGates({
      ...baseInput,
      pr: makePr({ head: { sha: OTHER_SHA, repo: { full_name: 'external-dev/botmux' } } }),
    });
    expect(mismatch).toMatchObject({
      approved: false,
      reason: 'sha-mismatch',
      shouldComment: true,
      currentHeadSha: OTHER_SHA,
    });
    expect(formatGateRejectionComment({
      reason: mismatch.reason,
      requestedSha: HEAD_SHA,
      currentHeadSha: mismatch.currentHeadSha,
    })).toContain(OTHER_SHA);

    // Base SHA not an ancestor of master (behind / diverged / API error) fails closed.
    for (const badAncestry of [
      { ok: true, status: 'diverged' },
      { ok: true, status: 'behind' },
      { ok: false, error: 'HTTP 404' },
      null,
    ]) {
      expect(evaluateDispatchGates({
        ...baseInput,
        pr: makePr(),
        baseAncestry: badAncestry,
      })).toMatchObject({
        approved: false,
        reason: 'untrusted-base-sha',
        shouldComment: true,
      });
    }
  });
});

describe('Gate 3 — sensitive path hard interception', () => {
  it('matches every required sensitive workflow, CI/test script, manifest, lockfile, and config path', () => {
    const mustBlock = [
      '.github/workflows/ci.yml',
      '.github/workflows/ci-dispatch.yml',
      '.github/actions/setup-bun/action.yml',
      '.GitHub/CODEOWNERS',
      'scripts/ci-binary-trigger.mjs',
      'scripts/ci-enable-bwrap.sh',
      'scripts/ci-net-retry.mjs',
      'scripts/ci-review-dispatch-policy.mjs',
      'scripts/ci-checkout-pr-merge.mjs',
      'scripts/run-bun-tests.mjs',
      'scripts/bun-test-shards.mjs',
      'scripts/bun-test-batch.mjs',
      'scripts/check-vitest-partition.mjs',
      'scripts/run-vitest-targeted.mjs',
      'scripts/duration-shards.mjs',
      'package.json',
      'bun.lock',
      'bun.lockb',
      'package-lock.json',
      'bunfig.toml',
      'vitest.config.ts',
      'vitest.config.mjs',
      'vitest.non-linux-probe.config.ts',
      'tsconfig.json',
      'tsconfig.typecheck.json',
      './package.json',
      '.github\\workflows\\evil.yml',
      '../package.json',
      '/etc/passwd',
    ];

    for (const path of mustBlock) {
      expect(matchSensitivePath(path), `expected sensitive match for ${path}`).toBeTruthy();
    }
  });

  it('does not flag ordinary application, test, or documentation files', () => {
    const safePaths = [
      'src/cli.ts',
      'src/core/command-router.ts',
      'src/im/lark/card-builder.ts',
      'test/command-router.test.ts',
      'README.md',
      'docs/design/ci.md',
      'scripts/update-badges.mjs',
      'packages/workflow-core/src/index.ts',
    ];
    for (const path of safePaths) {
      expect(normalizeRepoPath(path).ok).toBe(true);
      expect(matchSensitivePath(path), `unexpected sensitive match for ${path}`).toBeNull();
    }
  });

  it('catches renamed sensitive files via previous_filename', () => {
    const classified = classifySensitiveFiles([
      { filename: 'scripts/innocent.mjs', previous_filename: 'scripts/ci-enable-bwrap.sh' },
      { filename: 'src/cli.ts' },
    ]);
    expect(classified.hasSensitive).toBe(true);
    expect(classified.matched).toEqual([
      { file: 'scripts/ci-enable-bwrap.sh', rule: 'ci-and-test-runner-scripts' },
    ]);
  });
});

describe('Gate 4 — explicit self-hosted authorization & anti-escalation', () => {
  const baseArgs = {
    isPullRequest: true,
    commentAuthor: 'deepcoldy',
    repository: REPO,
    defaultBranch: 'master',
    maintainersRaw: '',
    selfHostedEnabledRaw: 'true',
    baseAncestry: { ok: true, status: 'identical' },
    compareDiff: makeCleanCompare(),
  };

  it('routes same-repo PRs to self-hosted when enabled and not downgraded', () => {
    const sameRepoPr = makePr({
      user: { login: 'deepcoldy' },
      head: { sha: HEAD_SHA, repo: { full_name: REPO } },
    });
    const decision = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA}`,
      pr: sameRepoPr,
      // Same-repo PRs authored in the canonical repo may touch workflows/configs.
      compareDiff: makeCleanCompare(['.github/workflows/ci.yml', 'package.json']),
    });
    expect(decision).toMatchObject({
      approved: true,
      isSameRepo: true,
      useSelfHosted: true,
      routingReason: 'same-repo-pr',
    });
  });

  it('defaults external forks without --runner to hosted and ignores legacy author-list fields', () => {
    const decision = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA}`,
      pr: makePr({ user: { login: 'new-contributor' } }),
      // Extra fields from older callers are harmless and confer no authority.
      trustedForkAuthorsRaw: 'new-contributor',
    });
    expect(decision).toMatchObject({
      approved: true,
      isSameRepo: false,
      useSelfHosted: false,
      routingReason: 'external-fork-default-hosted',
    });
  });

  it('routes a clean external fork to self-hosted only with explicit exact-SHA authorization', () => {
    const decision = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
      pr: makePr({ user: { login: 'new-contributor' } }),
    });
    expect(decision).toMatchObject({
      approved: true,
      isSameRepo: false,
      useSelfHosted: true,
      routingReason: 'explicit-self-hosted-external-fork',
    });

    const receipt = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: decision.useSelfHosted,
      routingReason: decision.routingReason,
      runUrl: 'https://example.invalid/run/1',
    });
    expect(receipt).toContain('maintainer explicitly selected self-hosted');
    expect(receipt).toContain('--runner=self-hosted');
  });

  it('hard-blocks external fork PRs touching any sensitive file to ubuntu-latest even with --runner=self-hosted', () => {
    for (const cmd of [`/ci ${HEAD_SHA} --runner=self-hosted`, `/ci ${HEAD_SHA}`]) {
      const decision = evaluateDispatchGates({
        ...baseArgs,
        commentBody: cmd,
        pr: makePr({ user: { login: 'external-dev' } }),
        compareDiff: makeCleanCompare(['src/cli.ts', 'scripts/run-bun-tests.mjs']),
      });
      expect(decision).toMatchObject({
        approved: true,
        useSelfHosted: false,
        routingReason: 'external-fork-sensitive-paths',
      });
      expect(decision.sensitiveFiles.map((f) => f.file)).toContain('scripts/run-bun-tests.mjs');
    }
  });

  it('fails closed to ubuntu-latest when external fork Compare API hits 300-file cap or errors', () => {
    const manyFiles = Array.from({ length: GITHUB_COMPARE_FILE_CAP }, (_, i) => ({ filename: `src/file-${i}.ts` }));
    const truncated = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
      pr: makePr({ user: { login: 'external-dev' }, changed_files: GITHUB_COMPARE_FILE_CAP }),
      compareDiff: { ok: true, files: manyFiles, totalFiles: manyFiles.length, truncated: false },
    });
    expect(truncated).toMatchObject({
      approved: true,
      useSelfHosted: false,
      routingReason: 'external-fork-diff-unverified',
    });

    const apiError = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
      pr: makePr({ user: { login: 'external-dev' } }),
      compareDiff: { ok: false, error: 'HTTP 500' },
    });
    expect(apiError).toMatchObject({
      approved: true,
      useSelfHosted: false,
      routingReason: 'external-fork-diff-unverified',
    });

    // Empty Compare API file list when PR metadata says changed_files > 0 also fails closed.
    const emptyMismatch = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
      pr: makePr({ user: { login: 'external-dev' }, changed_files: 3 }),
      compareDiff: { ok: true, files: [], totalFiles: 0, truncated: false },
    });
    expect(emptyMismatch).toMatchObject({
      approved: true,
      useSelfHosted: false,
      routingReason: 'external-fork-diff-unverified',
    });
  });

  it('fails closed to ubuntu-latest when the Compare API reports truncated even with few returned files', () => {
    const truncated = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
      pr: makePr({ user: { login: 'external-dev' } }),
      compareDiff: { ok: true, files: [{ filename: 'src/cli.ts' }], totalFiles: 1, truncated: true },
    });
    expect(truncated).toMatchObject({
      approved: true,
      useSelfHosted: false,
      routingReason: 'external-fork-diff-unverified',
    });
  });

  it('fails closed for a missing head.repo when the external diff is unverified, even with --runner=self-hosted', () => {
    const decision = evaluateDispatchGates({
      ...baseArgs,
      commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
      pr: makePr({ user: { login: 'deepcoldy' }, head: { sha: HEAD_SHA, repo: null } }),
      compareDiff: null,
    });
    expect(decision).toMatchObject({
      approved: true,
      isSameRepo: false,
      useSelfHosted: false,
      routingReason: 'external-fork-diff-unverified',
    });
  });

  it('honors --runner=hosted downgrade for both same-repo and external fork PRs', () => {
    for (const pr of [
      makePr({ user: { login: 'deepcoldy' }, head: { sha: HEAD_SHA, repo: { full_name: REPO } } }),
      makePr({ user: { login: 'external-dev' } }),
    ]) {
      const decision = evaluateDispatchGates({
        ...baseArgs,
        commentBody: `/ci ${HEAD_SHA} --runner=hosted`,
        pr,
      });
      expect(decision).toMatchObject({
        approved: true,
        useSelfHosted: false,
        routingReason: 'forced-hosted-by-flag',
      });
    }
  });

  it('falls back to ubuntu-latest whenever SELF_HOSTED_TEST_RUNNERS kill-switch is not "true", including explicit external forks', () => {
    const pullRequests = [
      makePr({ user: { login: 'new-contributor' } }),
      makePr({ user: { login: 'deepcoldy' }, head: { sha: HEAD_SHA, repo: { full_name: REPO } } }),
    ];
    for (const killSwitch of ['', 'false', '0', '1', 'yes']) {
      for (const pr of pullRequests) {
        const decision = evaluateDispatchGates({
          ...baseArgs,
          selfHostedEnabledRaw: killSwitch,
          commentBody: `/ci ${HEAD_SHA} --runner=self-hosted`,
          pr,
        });
        expect(decision).toMatchObject({
          approved: true,
          useSelfHosted: false,
          routingReason: 'kill-switch-disabled',
        });
      }
    }
  });
});

describe('Dispatch generation ordering and freshness', () => {
  const statusAtGeneration = (context: string, generation: string) => ({
    context,
    target_url: `https://example.invalid/run?botmux_ci_generation=${generation}`,
  });

  it('orders run IDs and rerun attempts without losing integer precision', () => {
    expect(createDispatchGeneration('100', '2')).toBe('100.2');
    expect(isDispatchSuperseded({
      dispatchGeneration: '100.2',
      statuses: [statusAtGeneration('build', '100.10')],
    })).toBe(true);
    expect(isDispatchSuperseded({
      dispatchGeneration: '99999999999999999999.1',
      statuses: [statusAtGeneration('build', '100000000000000000000.1')],
    })).toBe(true);
    expect(isDispatchSuperseded({
      dispatchGeneration: '100.2',
      statuses: [statusAtGeneration('build', '99.999')],
    })).toBe(false);
  });

  it('finds newer generations throughout fetched history even when legacy statuses are newest', () => {
    expect(isDispatchSuperseded({
      dispatchGeneration: '100.2',
      statuses: [
        { context: 'build', target_url: 'https://example.invalid/legacy' },
        statusAtGeneration('build', '101.1'),
        statusAtGeneration('build', '100.2'),
      ],
    })).toBe(true);
    expect(isDispatchSuperseded({
      dispatchGeneration: '100.2',
      statuses: [
        { context: 'build', target_url: 'https://example.invalid/legacy' },
        statusAtGeneration('build', '99.1'),
        statusAtGeneration('unrelated', '101.1'),
      ],
    })).toBe(false);
    expect(isDispatchSuperseded({ dispatchGeneration: 'invalid', statuses: [] })).toBe(true);
  });

});

describe('End-to-end GitHub API gate & Commit Status writeback', () => {
  it('makes zero API requests when a non-maintainer comments /ci with --runner=self-hosted', async () => {
    let calls = 0;
    const outputs: Record<string, string> = {};
    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_RUN_ID: '12345',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: { url: 'https://api.github.com/repos/deepcoldy/botmux/pulls/4242' } },
        comment: { body: `/ci ${HEAD_SHA} --runner=self-hosted`, user: { login: 'untrusted-commenter' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('must not call GitHub API for non-maintainer');
      },
      writeOutput: (entries) => Object.assign(outputs, entries),
      log: () => {},
    });
    expect(calls).toBe(0);
    expect(res.approved).toBe(false);
    expect(outputs.approved).toBe('false');
  });

  it('writes pending build/test/bun-test statuses and receipt comment on approved dispatch', async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const outputs: Record<string, string> = {};
    const logs: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      const parsedBody = init?.body ? JSON.parse(init.body) : null;
      requests.push({ method, url, body: parsedBody });
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (method === 'GET' && url.endsWith('/pulls/4242')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(makePr()) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...master`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead' }) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...${HEAD_SHA}`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead', files: [{ filename: 'src/cli.ts' }] }) };
      }
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 1 }) };
    };

    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_API_URL: 'https://api.github.com',
        GITHUB_RUN_ID: '987654',
        DEFAULT_BRANCH: 'master',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: {} },
        comment: { body: `/ci ${HEAD_SHA} --runner=self-hosted`, user: { login: 'deepcoldy' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      writeOutput: (entries) => Object.assign(outputs, entries),
      log: (msg) => logs.push(msg),
    });

    expect(res.approved).toBe(true);
    expect(outputs).toMatchObject({
      approved: 'true',
      pr_number: '4242',
      base_sha: BASE_SHA,
      base_ref: 'master',
      head_sha: HEAD_SHA,
      use_self_hosted: 'true',
      routing_reason: 'explicit-self-hosted-external-fork',
      dispatch_generation: '987654.1',
    });

    const statusPosts = requests.filter((r) => r.method === 'POST' && r.url.endsWith(`/statuses/${HEAD_SHA}`));
    expect(statusPosts.map((r) => (r.body as { context: string }).context)).toEqual([...CORE_STATUS_CONTEXTS]);
    for (const post of statusPosts) {
      expect(post.body).toMatchObject({
        state: 'pending',
        target_url: `https://github.com/${REPO}/actions/runs/987654?botmux_ci_generation=987654.1&botmux_ci_pr=4242`,
      });
    }

    const commentPost = requests.find((r) => r.method === 'POST' && r.url.endsWith('/issues/4242/comments'));
    expect(commentPost).toBeDefined();
    const commentBody = (commentPost!.body as { body: string }).body;
    expect(commentBody).toContain(HEAD_SHA);
    expect(commentBody).toContain('self-hosted');
    expect(commentBody).toContain('maintainer explicitly selected self-hosted');
    expect(commentBody).toContain('--runner=self-hosted');
    expect(commentBody).toContain('https://github.com/deepcoldy/botmux/actions/runs/987654');
    expect(logs.some((line) => line.includes('Maintainer explicitly selected self-hosted')
      && line.includes(HEAD_SHA)
      && line.includes('--runner=self-hosted'))).toBe(true);
  });

  it('publishes dispatch outputs and tries every pending context after a partial Status API outage', async () => {
    const outputs: Record<string, string> = {};
    const statusAttempts: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (method === 'GET' && url.endsWith('/pulls/4242')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(makePr()) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...master`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead' }) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...${HEAD_SHA}`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ files: [{ filename: 'src/cli.ts' }] }) };
      }
      if (method === 'POST' && url.endsWith(`/statuses/${HEAD_SHA}`)) {
        const body = JSON.parse(init!.body!) as { context: string; target_url: string };
        statusAttempts.push(body.context);
        expect(body.target_url).toContain('botmux_ci_generation=987654.1');
        if (body.context === 'test') {
          return { ok: false, status: 500, text: async () => JSON.stringify({ message: 'injected outage' }) };
        }
      }
      return { ok: true, status: 201, text: async () => '{}' };
    };

    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_RUN_ID: '987654',
        GITHUB_RUN_ATTEMPT: '1',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: {} },
        comment: { body: `/ci ${HEAD_SHA}`, user: { login: 'deepcoldy' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      writeOutput: (entries) => Object.assign(outputs, entries),
      log: () => {},
    });

    expect(res).toMatchObject({ approved: true, dispatchGeneration: '987654.1' });
    expect(res.pendingStatusErrors).toHaveLength(1);
    expect(outputs).toMatchObject({ approved: 'true', head_sha: HEAD_SHA, dispatch_generation: '987654.1' });
    expect(statusAttempts).toEqual(['build', 'test', 'test', 'test', 'bun-test']);
  });

  it('rejects an older gate before it can replace a newer generation final status', async () => {
    const outputs: Record<string, string> = {};
    const statusPosts: unknown[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{
            context: 'build',
            state: 'success',
            target_url: 'https://example.invalid/run/987655?botmux_ci_generation=987655.1',
          }]),
        };
      }
      if (method === 'GET' && url.endsWith('/pulls/4242')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(makePr()) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...master`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead' }) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...${HEAD_SHA}`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ files: [{ filename: 'src/cli.ts' }] }) };
      }
      if (method === 'POST' && url.endsWith(`/statuses/${HEAD_SHA}`)) statusPosts.push(init?.body);
      return { ok: true, status: 201, text: async () => '{}' };
    };

    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_RUN_ID: '987654',
        GITHUB_RUN_ATTEMPT: '1',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: {} },
        comment: { body: `/ci ${HEAD_SHA}`, user: { login: 'deepcoldy' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      writeOutput: (entries) => Object.assign(outputs, entries),
      log: () => {},
    });

    expect(res).toMatchObject({ approved: false, reason: 'superseded-dispatch' });
    expect(outputs).toMatchObject({ approved: 'false', routing_reason: 'superseded-dispatch' });
    expect(statusPosts).toHaveLength(0);
  });

  it('aborts with TOCTOU rejection comment and writes zero pending statuses when PR head moved', async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const outputs: Record<string, string> = {};
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      requests.push({ method, url, body: init?.body ? JSON.parse(init.body) : null });
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (method === 'GET' && url.endsWith('/pulls/4242')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(makePr({ head: { sha: OTHER_SHA, repo: { full_name: 'external-dev/botmux' } } })),
        };
      }
      return { ok: true, status: 201, text: async () => '{}' };
    };

    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_RUN_ID: '111',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: {} },
        comment: { body: `/ci ${HEAD_SHA}`, user: { login: 'deepcoldy' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      writeOutput: (entries) => Object.assign(outputs, entries),
      log: () => {},
    });

    expect(res.approved).toBe(false);
    expect(res.reason).toBe('sha-mismatch');
    expect(outputs.approved).toBe('false');
    expect(requests.filter((r) => r.url.includes('/statuses/'))).toHaveLength(0);
    const comment = requests.find((r) => r.method === 'POST' && r.url.endsWith('/issues/4242/comments'));
    expect((comment?.body as { body: string }).body).toContain(HEAD_SHA);
    expect((comment?.body as { body: string }).body).toContain(OTHER_SHA);
  });

  it('wires the Compare API truncated flag through the runner to fail-closed hosted routing', async () => {
    const outputs: Record<string, string> = {};
    const fetchImpl = async (url: string) => {
      if (url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (url.endsWith('/pulls/4242')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(makePr()) };
      }
      if (url.includes(`/compare/${BASE_SHA}...master`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead' }) };
      }
      if (url.includes(`/compare/${BASE_SHA}...${HEAD_SHA}`)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: 'ahead', truncated: true, files: [{ filename: 'src/cli.ts' }] }),
        };
      }
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 1 }) };
    };

    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_API_URL: 'https://api.github.com',
        GITHUB_RUN_ID: '987655',
        DEFAULT_BRANCH: 'master',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: {} },
        comment: { body: `/ci ${HEAD_SHA} --runner=self-hosted`, user: { login: 'deepcoldy' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      writeOutput: (entries) => Object.assign(outputs, entries),
      log: () => {},
    });

    expect(res.approved).toBe(true);
    expect(res.useSelfHosted).toBe(false);
    expect(res.routingReason).toBe('external-fork-diff-unverified');
    expect(outputs).toMatchObject({
      approved: 'true',
      use_self_hosted: 'false',
      routing_reason: 'external-fork-diff-unverified',
    });
  });

  it('reports exact per-job Commit Statuses from Jobs API even when sibling jobs fail or binary jobs are skipped/cancelled', async () => {
    const posted: Array<{ context: string; state: string; target_url: string; description: string }> = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (method === 'GET' && url.includes('/actions/runs/555/jobs')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            jobs: [
              { name: 'ci / build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/r/j/1' },
              { name: 'ci / test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/r/j/2' },
              { name: 'ci / bun-test', status: 'completed', conclusion: 'success', html_url: 'https://github.com/r/j/3' },
              { name: 'ci / bun-binary', status: 'completed', conclusion: 'skipped', html_url: 'https://github.com/r/j/4' },
              { name: 'ci / bun-binary-musl', status: 'completed', conclusion: 'skipped', html_url: 'https://github.com/r/j/5' },
              { name: 'ci / bun-binary-darwin', status: 'completed', conclusion: 'skipped', html_url: 'https://github.com/r/j/6' },
            ],
          }),
        };
      }
      posted.push(JSON.parse(init!.body!));
      return { ok: true, status: 201, text: async () => '{}' };
    };

    await runReportStatuses({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_API_URL: 'https://api.github.com',
        GITHUB_RUN_ID: '555',
        DISPATCH_HEAD_SHA: HEAD_SHA,
        DISPATCH_PR_NUMBER: '4242',
        DISPATCH_GENERATION: '555.1',
        GITHUB_RUN_ATTEMPT: '1',
        // Even if workflow_call dropped outputs because sibling job failed, Jobs API reports exact truth!
        BUILD_RESULT: '',
        TEST_RESULT: '',
        BUN_TEST_RESULT: '',
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    });

    expect(posted).toEqual([
      expect.objectContaining({ context: 'build', state: 'success', target_url: 'https://github.com/r/j/1?botmux_ci_generation=555.1&botmux_ci_pr=4242' }),
      expect.objectContaining({ context: 'test', state: 'failure', target_url: 'https://github.com/r/j/2?botmux_ci_generation=555.1&botmux_ci_pr=4242' }),
      expect.objectContaining({ context: 'bun-test', state: 'success', target_url: 'https://github.com/r/j/3?botmux_ci_generation=555.1&botmux_ci_pr=4242' }),
    ]);

    // Merge conflict failure surfaces in description and marks core statuses failed.
    const conflictPayloads = computeFinalStatusPayloadsFromJobs({
      headSha: HEAD_SHA,
      runUrl: `https://github.com/${REPO}/actions/runs/556`,
      jobs: [
        {
          name: 'ci / build',
          status: 'completed',
          conclusion: 'failure',
          html_url: 'https://github.com/r/j/10',
          steps: [{ name: 'Synthesize verified PR test merge', conclusion: 'failure' }],
        },
        { name: 'ci / test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/r/j/11' },
        { name: 'ci / bun-test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/r/j/12' },
      ],
    });
    expect(conflictPayloads.every((p) => p.state === 'failure')).toBe(true);
    expect(conflictPayloads[0]!.description).toContain('merge conflict');
    // Reporters whose pre-existing workflow has no DISPATCH_PR_NUMBER still
    // write final statuses; only their cancellation candidacy is withheld.
    expect(conflictPayloads.every((p) => !p.target_url.includes('botmux_ci_pr='))).toBe(true);

    // Pending payloads and receipt comment formatting sanity.
    expect(computePendingStatusPayloads({ headSha: HEAD_SHA, runUrl: 'https://example.invalid/run/1', useSelfHosted: false }))
      .toHaveLength(3);
    const receipt = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: false,
      routingReason: 'external-fork-sensitive-paths',
      sensitiveFiles: [{ file: 'package.json', rule: 'manifests-lockfiles-and-test-configs' }],
      runUrl: 'https://example.invalid/run/1',
    });
    expect(receipt).toContain(HOSTED_RUNNER);
    expect(receipt).toContain('package.json');

    const hostileReceipt = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: false,
      routingReason: 'external-fork-sensitive-paths',
      sensitiveFiles: [{ file: '.github/x`\n@mentioned-user\rsuffix', rule: 'github-workflows-and-actions' }],
      runUrl: 'https://example.invalid/run/1',
    });
    expect(hostileReceipt).toContain('`` .github/x`\\n@mentioned-user\\rsuffix ``');
    expect(hostileReceipt.split('\n')).toHaveLength(receipt.split('\n').length);
  });
});

describe('Commit Status finalization freshness and partial failures', () => {
  const reportEnv = (runId: string) => ({
    GITHUB_REPOSITORY: REPO,
    GITHUB_TOKEN: 'test-token',
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: '1',
    DISPATCH_HEAD_SHA: HEAD_SHA,
    DISPATCH_PR_NUMBER: '4242',
    DISPATCH_GENERATION: `${runId}.1`,
  });
  const jobsPayload = (conclusion: string) => JSON.stringify({
    jobs: CORE_STATUS_CONTEXTS.map((name) => ({
      name: `ci / ${name}`,
      status: 'completed',
      conclusion,
      html_url: `https://example.invalid/job/${name}`,
    })),
  });

  it('keeps the newer final result when the old reporter runs last for the same head', async () => {
    const latestStatuses = new Map<string, { context: string; state: string; target_url: string }>();
    const writes: string[] = [];

    const report = async (runId: string, conclusion: string) => {
      const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
          return { ok: true, status: 200, text: async () => JSON.stringify([...latestStatuses.values()]) };
        }
        if (method === 'GET' && url.includes(`/actions/runs/${runId}/jobs`)) {
          return { ok: true, status: 200, text: async () => jobsPayload(conclusion) };
        }
        const body = JSON.parse(init!.body!) as { context: string; state: string; target_url: string };
        latestStatuses.set(body.context, body);
        writes.push(`${runId}:${body.context}=${body.state}`);
        return { ok: true, status: 201, text: async () => '{}' };
      };
      return runReportStatuses({
        env: reportEnv(runId),
        withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
        sleepImpl: async () => {},
        log: () => {},
      });
    };

    await report('200', 'failure');
    const stalePayloads = await report('100', 'success');

    expect(stalePayloads).toEqual([]);
    expect(writes).toEqual([
      '200:build=failure',
      '200:test=failure',
      '200:bun-test=failure',
    ]);
    expect(Object.fromEntries([...latestStatuses].map(([context, status]) => [context, status.state]))).toEqual({
      build: 'failure',
      test: 'failure',
      'bun-test': 'failure',
    });
  });

  function createRefLockBackend() {
    const commits = new Map<string, { message: string; parents: string[]; tree: string }>();
    const commitBodies: Array<{ message: string; parents: string[]; tree: string }> = [];
    let headTreeLookups = 0;
    let lock: { commitSha: string } | null = null;
    let nextCommit = 0;
    let createRefCalls = 0;
    let deleteCalls = 0;
    const refWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
    let ambiguousCreate = false;
    let patchBarrier: { arrivals: number; promise: Promise<void>; release: () => void } | null = null;
    const reply = (status: number, data: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => typeof data === 'string' ? data : JSON.stringify(data),
    });
    const wrap = (fallback: (url: string, init?: { method?: string; body?: string }) => Promise<unknown>) =>
      async (url: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes(`/git/ref/ci-dispatch-locks/${HEAD_SHA}`)) {
          return lock
            ? reply(200, { object: { sha: lock.commitSha } })
            : reply(404, { message: 'Not Found' });
        }
        if (method === 'DELETE' && url.includes(`/git/refs/ci-dispatch-locks/${HEAD_SHA}`)) {
          deleteCalls += 1;
          if (!lock) return reply(404, { message: 'Not Found' });
          lock = null;
          return reply(204, '');
        }
        if (method === 'PATCH' && url.includes(`/git/refs/ci-dispatch-locks/${HEAD_SHA}`)) {
          if (patchBarrier) {
            const barrier = patchBarrier;
            barrier.arrivals += 1;
            if (barrier.arrivals === 2) barrier.release();
            await barrier.promise;
          }
          const body = JSON.parse(init!.body!) as { sha: string; force: boolean };
          refWrites.push({ method: 'PATCH', body });
          const parents = commits.get(body.sha)?.parents ?? [];
          // This models the *intended* strict fast-forward CAS (a successor
          // whose sole parent is not the observed tip -> 422). Real GitHub
          // does NOT enforce FF on the custom refs/ci-dispatch-locks/*
          // namespace even with force:false: sibling PATCHes both succeed and
          // last-writer-wins (verified 2026-12-18; only refs/heads/* returns
          // 422). This backend therefore proves the client's 409/422 and retry
          // branching against an ideal CAS, not platform mutual exclusion; the
          // platform gap is tracked as a separate follow-up.
          if (!lock || body.force || !parents.includes(lock.commitSha)) {
            return reply(422, { message: 'Reference is not a fast-forward' });
          }
          lock = { commitSha: body.sha };
          return reply(200, { object: { sha: body.sha } });
        }
        if (method === 'POST' && url.endsWith('/git/refs')) {
          createRefCalls += 1;
          const body = JSON.parse(init!.body!) as { sha: string; ref?: string };
          refWrites.push({ method: 'POST', body });
          if (lock) return reply(422, { message: 'Reference already exists' });
          lock = { commitSha: body.sha };
          if (ambiguousCreate) {
            ambiguousCreate = false;
            return reply(500, { message: 'response lost after ref creation' });
          }
          return reply(201, { object: { sha: body.sha } });
        }
        if (method === 'POST' && url.endsWith('/git/commits')) {
          const body = JSON.parse(init!.body!) as { message: string; parents: string[]; tree: string };
          const sha = (++nextCommit).toString(16).padStart(40, '0');
          const record = { message: body.message, parents: body.parents ?? [], tree: body.tree };
          commits.set(sha, record);
          commitBodies.push(record);
          return reply(201, { sha });
        }
        if (method === 'GET' && url.includes('/git/commits/')) {
          const sha = url.slice(url.lastIndexOf('/') + 1);
          if (sha === HEAD_SHA) {
            headTreeLookups += 1;
            return reply(200, { tree: { sha: BASE_SHA } });
          }
          const commit = commits.get(sha);
          return commit ? reply(200, { message: commit.message }) : reply(404, { message: 'Not Found' });
        }
        return fallback(url, init);
      };
    return {
      wrap,
      ownerGeneration: () => lock ? JSON.parse(commits.get(lock.commitSha)!.message).dispatchGeneration : null,
      ownerAcquisitionId: () => lock ? JSON.parse(commits.get(lock.commitSha)!.message).acquisitionId : null,
      commitBodies: () => commitBodies.map((body) => ({ ...body, parents: [...body.parents] })),
      headTreeLookups: () => headTreeLookups,
      createRefCalls: () => createRefCalls,
      deleteCalls: () => deleteCalls,
      refWrites: () => refWrites.map((write) => ({ method: write.method, body: { ...write.body } })),
      currentTip: () => lock?.commitSha ?? null,
      // Seed a lock commit directly, optionally in the OLD pre-fix shape
      // (head tree + head parent) to exercise legacy-lock compatibility.
      seedLock: (opts: {
        createdAt: string;
        acquisitionId?: string;
        generation?: string;
        tree?: string;
        parents?: string[];
      }) => {
        const sha = (++nextCommit).toString(16).padStart(40, '0');
        commits.set(sha, {
          message: JSON.stringify({
            dispatchGeneration: opts.generation ?? '100.1',
            createdAt: opts.createdAt,
            acquisitionId: opts.acquisitionId ?? 'legacy-owner',
          }),
          tree: opts.tree ?? BASE_SHA,
          parents: opts.parents ?? [HEAD_SHA],
        });
        lock = { commitSha: sha };
        return sha;
      },
      // Simulate another writer moving the ref to an unrelated commit while a
      // lock holder is inside its critical section.
      takeOverTip: () => {
        const sha = (++nextCommit).toString(16).padStart(40, '0');
        commits.set(sha, {
          message: JSON.stringify({
            dispatchGeneration: '999.1',
            createdAt: new Date().toISOString(),
            acquisitionId: 'intruder',
          }),
          tree: STATUS_LOCK_EMPTY_TREE_SHA,
          parents: [],
        });
        lock = { commitSha: sha };
        return sha;
      },
      loseFirstCreateResponse: () => { ambiguousCreate = true; },
      blockPatchesUntilTwo: () => {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => { release = resolve; });
        patchBarrier = {
          arrivals: 0,
          promise,
          release: () => { patchBarrier = null; release(); },
        };
      },
    };
  }

  it('blocks a newer writer until the paused older reporter releases the ref lock', async () => {
    type Status = { context: string; state: string; target_url: string; description?: string };
    const history: Status[] = CORE_STATUS_CONTEXTS.map((context) => ({
      context,
      state: 'pending',
      target_url: `https://example.invalid/run/100?botmux_ci_generation=100.1`,
    }));
    const writes: string[] = [];
    const backend = createRefLockBackend();
    let releaseOld!: () => void;
    let oldReachedWrite!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const oldWriting = new Promise<void>((resolve) => { oldReachedWrite = resolve; });
    let notifyWaiting!: () => void;
    let resumeWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
    const resume = new Promise<void>((resolve) => { resumeWaiting = resolve; });

    const makeFetch = (runId: string, conclusion: string, holdOldWrite: boolean) => backend.wrap(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify(history) };
      }
      if (method === 'GET' && url.includes(`/actions/runs/${runId}/jobs`)) {
        return { ok: true, status: 200, text: async () => jobsPayload(conclusion) };
      }
      const body = JSON.parse(init!.body!) as Status;
      if (holdOldWrite && body.context === 'build' && body.state === 'success') {
        oldReachedWrite();
        await oldGate;
      }
      history.unshift(body);
      writes.push(`${runId}:${body.context}=${body.state}`);
      return { ok: true, status: 201, text: async () => '{}' };
    });

    const oldReport = runReportStatuses({
      env: reportEnv('100'),
      fetchImpl: makeFetch('100', 'success', true) as unknown as typeof fetch,
      sleepImpl: async () => {},
      nowImpl: () => 0,
      retryDelayMs: 0,
      maxAttempts: 10,
      log: () => {},
    });
    await oldWriting;
    const newReport = runReportStatuses({
      env: reportEnv('200'),
      fetchImpl: makeFetch('200', 'failure', false) as unknown as typeof fetch,
      sleepImpl: async (ms: number) => {
        if (ms === 0) {
          notifyWaiting();
          await resume;
        }
      },
      nowImpl: () => 0,
      retryDelayMs: 0,
      maxAttempts: 10,
      log: () => {},
    });
    await waiting;
    expect(backend.ownerGeneration()).toBe('100.1');
    expect(writes).toEqual([]);

    releaseOld();
    await oldReport;
    resumeWaiting();
    await newReport;

    const latest = new Map<string, Status>();
    for (const status of history) if (!latest.has(status.context)) latest.set(status.context, status);
    for (const context of CORE_STATUS_CONTEXTS) {
      expect(latest.get(context)).toMatchObject({ state: 'failure' });
      expect(latest.get(context)!.target_url).toContain('botmux_ci_generation=200.1');
    }
    expect(writes).toEqual([
      '100:build=success', '100:test=success', '100:bun-test=success',
      '200:build=failure', '200:test=failure', '200:bun-test=failure',
    ]);
    expect(backend.ownerGeneration()).toBeNull();
  });

  it('times out on an active lock and recovers an expired lock without deleting its successor', async () => {
    const backend = createRefLockBackend();
    const fetchImpl = backend.wrap(async () => { throw new Error('unexpected non-lock API call'); });
    let now = 0;
    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '100.1',
      nowImpl: () => now,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {
        now = 1000;
        await expect(withCommitStatusLock({
          fetchImpl: fetchImpl as unknown as typeof fetch,
          sleepImpl: async () => {},
          token: 'test-token',
          repository: REPO,
          headSha: HEAD_SHA,
          dispatchGeneration: '150.1',
          nowImpl: () => now,
          retryDelayMs: 0,
          maxAttempts: 1,
          run: async () => { throw new Error('must not enter an active lock'); },
        })).rejects.toThrow(/Timed out waiting/);
        now = 16 * 60 * 1000;
        await withCommitStatusLock({
          fetchImpl: fetchImpl as unknown as typeof fetch,
          sleepImpl: async () => {},
          token: 'test-token',
          repository: REPO,
          headSha: HEAD_SHA,
          dispatchGeneration: '200.1',
          nowImpl: () => now,
          retryDelayMs: 0,
          maxAttempts: 1,
          run: async () => {},
        });
      },
    });
    expect(backend.ownerGeneration()).toBeNull();
  });

  it('allows only one critical section when two waiters steal the same expired lock', async () => {
    const backend = createRefLockBackend();
    const fetchImpl = backend.wrap(async () => { throw new Error('unexpected non-lock API call'); });
    let now = 0;
    let active = 0;
    let maxActive = 0;
    const entered: string[] = [];
    const acquire = (dispatchGeneration: string, acquisitionId: string) => withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration,
      acquisitionId,
      nowImpl: () => now,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {
        entered.push(dispatchGeneration);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
      },
    });

    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '50.1',
      acquisitionId: 'expired-owner',
      nowImpl: () => now,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {
        now = 16 * 60 * 1000;
        backend.blockPatchesUntilTwo();
        const results = await Promise.allSettled([
          acquire('100.1', 'stealer-100'),
          acquire('200.1', 'stealer-200'),
        ]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      },
    });
    expect(maxActive).toBe(1);
    expect(entered).toHaveLength(1);
    expect(backend.ownerGeneration()).toBeNull();
  });

  it('recognizes its own acquisition after an ambiguous create-ref response', async () => {
    const backend = createRefLockBackend();
    backend.loseFirstCreateResponse();
    const fetchImpl = backend.wrap(async () => { throw new Error('unexpected non-lock API call'); });
    let entered = false;
    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '100.1',
      acquisitionId: 'ambiguous-acquisition',
      nowImpl: () => 0,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {
        entered = true;
        expect(backend.ownerAcquisitionId()).toBe('ambiguous-acquisition');
      },
    });
    expect(entered).toBe(true);
    expect(backend.createRefCalls()).toBe(2);
    expect(backend.ownerGeneration()).toBeNull();
  });

  it('builds the first lock commit on the content-free empty tree with no head parent', async () => {
    const backend = createRefLockBackend();
    const fetchImpl = backend.wrap(async () => { throw new Error('unexpected non-lock API call'); });
    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '100.1',
      acquisitionId: 'first-shape',
      nowImpl: () => 0,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {},
    });
    // The head commit tree must never be resolved for the lock payload.
    expect(backend.headTreeLookups()).toBe(0);
    const bodies = backend.commitBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tree).toBe(GIT_EMPTY_TREE_SHA);
    expect(bodies[0].tree).not.toBe(BASE_SHA);
    expect(bodies[0].parents).toEqual([]);
    const createWrite = backend.refWrites().find((write) => write.method === 'POST');
    expect(createWrite?.body.ref).toBe(`refs/ci-dispatch-locks/${HEAD_SHA}`);
    expect(createWrite?.body.sha).toMatch(/^[0-9a-f]{40}$/);
    // Happy-path release deletes the ref exactly once.
    expect(backend.deleteCalls()).toBe(1);
    expect(backend.currentTip()).toBeNull();
  });

  it('takes over an expired legacy lock with an empty-tree successor parented only to the observed lock', async () => {
    const fixedNow = 1_700_000_000_000;
    const backend = createRefLockBackend();
    // Old-format lock: PR/head tree + head parent (the shape that 403s for
    // workflow-touching fork PRs when a NEW ref is created).
    const legacySha = backend.seedLock({
      createdAt: new Date(fixedNow - 16 * 60 * 1000).toISOString(),
      acquisitionId: 'legacy-owner',
      generation: '1.1',
      tree: BASE_SHA,
      parents: [HEAD_SHA],
    });
    const fetchImpl = backend.wrap(async () => { throw new Error('unexpected non-lock API call'); });
    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '200.1',
      acquisitionId: 'stealer',
      nowImpl: () => fixedNow,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {},
    });
    const bodies = backend.commitBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tree).toBe(GIT_EMPTY_TREE_SHA);
    expect(bodies[0].tree).not.toBe(BASE_SHA);
    expect(bodies[0].parents).toEqual([legacySha]);
    const patchWrite = backend.refWrites().find((write) => write.method === 'PATCH');
    expect(patchWrite?.body.force).toBe(false);
    expect(patchWrite?.body.sha).toMatch(/^[0-9a-f]{40}$/);
    // The successor is owned and released.
    expect(backend.currentTip()).toBeNull();
    expect(backend.deleteCalls()).toBe(1);
  });

  it('does not delete a lock ref another writer has since moved', async () => {
    const backend = createRefLockBackend();
    const fetchImpl = backend.wrap(async () => { throw new Error('unexpected non-lock API call'); });
    let intruderSha = '';
    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '100.1',
      acquisitionId: 'owner-a',
      nowImpl: () => 0,
      retryDelayMs: 0,
      maxAttempts: 1,
      run: async () => {
        intruderSha = backend.takeOverTip();
      },
    });
    expect(intruderSha).toMatch(/^[0-9a-f]{40}$/);
    // Our release must compare commit SHAs and skip the unconditional DELETE.
    expect(backend.deleteCalls()).toBe(0);
    expect(backend.currentTip()).toBe(intruderSha);
  });

  it('retries after a 422 create conflict and acquires once the contender clears the ref', async () => {
    const lockRefPath = `/repos/${REPO}/git/ref/ci-dispatch-locks/${HEAD_SHA}`;
    const lockRefsPath = `/repos/${REPO}/git/refs/ci-dispatch-locks/${HEAD_SHA}`;
    let refGetCount = 0;
    const OUR_SHA = 'b'.repeat(40);
    const CONTENDER_SHA = 'c'.repeat(40);
    const reply = (status: number, data: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(data),
    });
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(init.body) as { sha?: string } : {};
      if (method === 'POST' && url.endsWith('/git/commits')) {
        return reply(201, { sha: OUR_SHA });
      }
      if (method === 'POST' && url.endsWith('/git/refs')) {
        // First create races a contender (422); the retry after the contender
        // releases succeeds.
        return refGetCount <= 2 ? reply(422, { message: 'Reference already exists' }) : reply(201, { sha: body.sha });
      }
      if (method === 'GET' && url.includes(lockRefPath)) {
        refGetCount += 1;
        // 1st read: absent; post-422 re-read: fresh contender; 2nd attempt read: absent;
        // release read: our own commit.
        if (refGetCount === 1 || refGetCount === 3) return reply(404, { message: 'Not Found' });
        if (refGetCount === 2) return reply(200, { object: { sha: CONTENDER_SHA } });
        return reply(200, { object: { sha: OUR_SHA } });
      }
      if (method === 'GET' && url.includes('/git/commits/')) {
        const sha = url.slice(url.lastIndexOf('/') + 1);
        if (sha === CONTENDER_SHA) {
          return reply(200, { message: JSON.stringify({ dispatchGeneration: '7.1', createdAt: new Date().toISOString(), acquisitionId: 'contender' }) });
        }
        return reply(200, { message: JSON.stringify({ dispatchGeneration: '100.1', createdAt: '1970-01-01T00:00:00.000Z', acquisitionId: 'retry-owner' }) });
      }
      if (method === 'DELETE' && url.includes(lockRefsPath)) return reply(204, '');
      throw new Error(`unexpected call ${method} ${url}`);
    };
    let entered = false;
    await withCommitStatusLock({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 'test-token',
      repository: REPO,
      headSha: HEAD_SHA,
      dispatchGeneration: '100.1',
      acquisitionId: 'retry-owner',
      nowImpl: () => 0,
      retryDelayMs: 0,
      maxAttempts: 3,
      run: async () => { entered = true; },
    });
    expect(entered).toBe(true);
  });

  it('attempts every final context and aggregates an isolated Status API failure', async () => {
    const attempts: string[] = [];
    const succeeded: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (method === 'GET' && url.includes('/actions/runs/555/jobs')) {
        return { ok: true, status: 200, text: async () => jobsPayload('success') };
      }
      const body = JSON.parse(init!.body!) as { context: string };
      attempts.push(body.context);
      if (body.context === 'test') {
        return { ok: false, status: 500, text: async () => JSON.stringify({ message: 'injected outage' }) };
      }
      succeeded.push(body.context);
      return { ok: true, status: 201, text: async () => '{}' };
    };

    await expect(runReportStatuses({
      // Re-running only the failed reporter increments run_attempt but keeps
      // the successful gate's original generation output.
      env: { ...reportEnv('555'), GITHUB_RUN_ATTEMPT: '2' },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    })).rejects.toThrow(/test: HTTP 500/);

    expect(attempts).toEqual(['build', 'test', 'test', 'test', 'bun-test']);
    expect(succeeded).toEqual(['build', 'bun-test']);
  });

  it('paginates status history so a newer marker cannot hide behind legacy entries', async () => {
    const pages: number[] = [];
    const posts: unknown[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        const page = Number(new URL(url).searchParams.get('page'));
        pages.push(page);
        const data = page === 1
          ? Array.from({ length: 100 }, (_, index) => ({ context: `unrelated-${index}`, target_url: 'https://example.invalid/legacy' }))
          : [
              { context: 'build', target_url: 'https://example.invalid/legacy' },
              { context: 'test', target_url: 'https://example.invalid/new?botmux_ci_generation=556.1' },
            ];
        return { ok: true, status: 200, text: async () => JSON.stringify(data) };
      }
      if (method === 'GET' && url.includes('/actions/runs/555/jobs')) {
        return { ok: true, status: 200, text: async () => jobsPayload('success') };
      }
      posts.push(init?.body);
      return { ok: true, status: 201, text: async () => '{}' };
    };

    const payloads = await runReportStatuses({
      env: reportEnv('555'),
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    });
    expect(payloads).toEqual([]);
    expect(pages).toEqual([1, 2]);
    expect(posts).toHaveLength(0);
  });

  it('fails closed when status-history pagination cannot prove freshness', async () => {
    let statusPages = 0;
    const posts: unknown[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        statusPages += 1;
        const data = Array.from({ length: 100 }, (_, index) => ({ context: `unrelated-${index}` }));
        return { ok: true, status: 200, text: async () => JSON.stringify(data) };
      }
      if (method === 'GET' && url.includes('/actions/runs/555/jobs')) {
        return { ok: true, status: 200, text: async () => jobsPayload('success') };
      }
      posts.push(init?.body);
      return { ok: true, status: 201, text: async () => '{}' };
    };

    await expect(runReportStatuses({
      env: reportEnv('555'),
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    })).rejects.toThrow(/exceeds 1000 entries/);
    expect(statusPages).toBe(10);
    expect(posts).toHaveLength(0);
  });

  it('rejects malformed gate generations before making any API request', async () => {
    let calls = 0;
    await expect(runReportStatuses({
      env: { ...reportEnv('555'), DISPATCH_GENERATION: 'not-a-generation' },
      withLockImpl: immediateLock,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('must not call the API');
      },
      sleepImpl: async () => {},
      log: () => {},
    })).rejects.toThrow(/Invalid DISPATCH_GENERATION/);
    expect(calls).toBe(0);
  });
});

describe('scripts/ci-checkout-pr-merge.mjs — verified synthetic 2-parent merge', () => {
  // Put the fork or the sync past the first shallow fetch in one Git process.
  function extendMaster(work: string, count = 100) {
    const input = Array.from({ length: count }, (_, i) => [
      'commit refs/heads/master',
      `committer Test <test@example.invalid> ${1700000000 + i} +0000`,
      'data 0',
      '',
      ...(i === 0 ? ['from refs/heads/master^0'] : []),
      '',
    ].join('\n')).join('\n');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: work, env: GIT_ENV, input });
  }

  function initRemoteWithPr(opts: {
    longSharedHistory?: boolean;
    baseUpdate?: (work: string) => void;
    prCommit: (work: string) => void;
  }) {
    const root = makeTempDir('botmux-ci-merge-');
    const remote = join(root, 'remote.git');
    const seed = join(root, 'seed');
    mkdirSync(remote);
    mkdirSync(seed);
    git(remote, ['init', '--bare', '--initial-branch=master']);
    git(seed, ['init', '--initial-branch=master']);
    git(seed, ['remote', 'add', 'origin', remote]);

    writeRel(seed, 'shared.txt', 'line-1\nline-2\n');
    writeRel(seed, 'scripts/ci-binary-trigger.mjs', 'export const trusted = true;\n');
    git(seed, ['add', '.']);
    git(seed, ['commit', '-m', 'base init']);
    if (opts.longSharedHistory) extendMaster(seed);
    git(seed, ['push', 'origin', 'master']);

    git(seed, ['checkout', '-b', 'pr-branch']);
    opts.prCommit(seed);
    git(seed, ['add', '.']);
    git(seed, ['commit', '-m', 'pr change']);
    const headSha = git(seed, ['rev-parse', 'HEAD']);
    git(seed, ['push', 'origin', `HEAD:refs/pull/42/head`]);

    git(seed, ['checkout', 'master']);
    if (opts.baseUpdate) {
      opts.baseUpdate(seed);
      git(seed, ['add', '.']);
      git(seed, ['commit', '-m', 'master advance']);
      git(seed, ['push', 'origin', 'master']);
    }
    const baseSha = git(seed, ['rev-parse', 'HEAD']);

    const cloneCheckout = (name: string, depth = 1) => {
      const work = join(root, name);
      mkdirSync(work);
      git(work, ['init']);
      git(work, ['remote', 'add', 'origin', remote]);
      git(work, ['fetch', `--depth=${depth}`, 'origin', baseSha]);
      git(work, ['checkout', '--detach', 'FETCH_HEAD']);
      return work;
    };

    return { root, remote, seed, baseSha, headSha, cloneCheckout };
  }

  it('synthesizes a deterministic 2-parent merge commit compatible with ci-binary-trigger Strategy 1', () => {
    const repo = initRemoteWithPr({
      baseUpdate: (work) => writeRel(work, 'master-only.txt', 'from master\n'),
      prCommit: (work) => {
        writeRel(work, 'src/feature.ts', 'export const feature = 1;\n');
        writeRel(work, 'scripts/ci-binary-trigger.mjs', 'export const tampered = true;\n');
      },
    });

    const job1 = repo.cloneCheckout('job1');
    const job2 = repo.cloneCheckout('job2');
    const res1 = synthesizePrTestMerge({ cwd: job1, baseSha: repo.baseSha, headSha: repo.headSha, prNumber: 42, log: () => {} });
    const res2 = synthesizePrTestMerge({ cwd: job2, baseSha: repo.baseSha, headSha: repo.headSha, prNumber: 42, log: () => {} });

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(res1.mergeSha).toBe(res2.mergeSha);
    expect(git(job1, ['rev-parse', 'HEAD^1'])).toBe(repo.baseSha);
    expect(git(job1, ['rev-parse', 'HEAD^2'])).toBe(repo.headSha);
    // Trusted base classifier stays readable from HEAD^1 even when the PR tampered with it.
    expect(git(job1, ['show', 'HEAD^1:scripts/ci-binary-trigger.mjs'])).toContain('trusted = true');
    expect(readFileSync(join(job1, 'src/feature.ts'), 'utf8')).toContain('feature = 1');

    // ci-binary-trigger.mjs Strategy 1 resolves the exact PR diff from HEAD^1..HEAD.
    const resolved = resolvePullRequestChangedFiles({
      cwd: job1,
      baseRef: 'master',
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    });
    expect(resolved).toEqual({
      ok: true,
      strategy: 'pr-merge-commit',
      files: ['scripts/ci-binary-trigger.mjs', 'src/feature.ts'],
    });
  });

  function initSyncedPr(count: number, change: 'revert' | 'delete') {
    const { seed, baseSha, cloneCheckout } = initRemoteWithPr({
      baseUpdate: (work) => writeRel(work, 'shared.txt', 'master edit\n'),
      prCommit: (work) => writeRel(work, 'feature.txt', 'PR only\n'),
    });
    // Using the old fork as merge base silently resurrects the reverted edit
    // or reports a spurious modify/delete conflict after the file is retired.
    if (change === 'revert') {
      git(seed, ['revert', '--no-edit', baseSha]);
    } else {
      git(seed, ['rm', 'shared.txt']);
      git(seed, ['commit', '-m', 'retire shared file']);
    }
    extendMaster(seed, count);
    git(seed, ['checkout', 'pr-branch']);
    git(seed, ['merge', '--no-edit', 'master']);
    const headSha = git(seed, ['rev-parse', 'HEAD']);
    git(seed, ['push', 'origin', 'HEAD:refs/pull/42/head']);
    expect(git(seed, ['merge-base', baseSha, headSha])).toBe(baseSha);

    return { seed, baseSha, headSha, cwd: cloneCheckout('synced', 2) };
  }

  function expectSyncedTree({ seed, baseSha, headSha, cwd }: ReturnType<typeof initSyncedPr>) {
    const result = synthesizePrTestMerge({ cwd, baseSha, headSha, prNumber: 42, log: () => {} });
    expect(result.ok, result.error).toBe(true);
    expect(git(cwd, ['show', '-s', '--format=%P', 'HEAD'])).toBe(`${baseSha} ${headSha}`);
    expect(git(cwd, ['rev-parse', 'HEAD^{tree}'])).toBe(git(seed, ['rev-parse', 'HEAD^{tree}']));
  }

  it('does not silently restore an edit reverted on master before the PR synced', () => {
    expectSyncedTree(initSyncedPr(100, 'revert'));
  });

  it('avoids a false modify/delete conflict when the PR synced beyond the depth limit', () => {
    expectSyncedTree(initSyncedPr(1200, 'delete'));
  });

  it('does not report a conflict when the sync history cannot be deepened', () => {
    const { baseSha, headSha, cwd } = initSyncedPr(100, 'delete');
    git(cwd, ['fetch', '--depth=3', 'origin', headSha]);
    expect(git(cwd, ['merge-base', baseSha, headSha])).toBe(git(cwd, ['rev-parse', 'HEAD^']));
    git(cwd, ['remote', 'remove', 'origin']);

    const result = synthesizePrTestMerge({ cwd, baseSha, headSha, prNumber: 42, log: () => {} });
    expect(result).toMatchObject({ ok: false, mergeConflict: false });
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(baseSha);
  });

  it('keeps a normal divergent PR shallow once both sides reach their fork', () => {
    const { baseSha, headSha, cloneCheckout } = initRemoteWithPr({
      longSharedHistory: true,
      baseUpdate: (work) => writeRel(work, 'master.txt', 'base\n'),
      prCommit: (work) => writeRel(work, 'feature.txt', 'PR\n'),
    });
    const cwd = cloneCheckout('divergent', 2);
    const result = synthesizePrTestMerge({ cwd, baseSha, headSha, prNumber: 42, log: () => {} });
    expect(result.ok, result.error).toBe(true);
    expect(git(cwd, ['rev-parse', '--is-shallow-repository'])).toBe('true');
    expect(git(cwd, ['diff', '--name-only', baseSha, 'HEAD'])).toBe('feature.txt');
  });

  it('fails closed with explicit mergeConflict when base and head conflict and aborts merge cleanly', () => {
    const repo = initRemoteWithPr({
      baseUpdate: (work) => writeRel(work, 'shared.txt', 'master-edit\nline-2\n'),
      prCommit: (work) => writeRel(work, 'shared.txt', 'pr-edit\nline-2\n'),
    });

    const work = repo.cloneCheckout('conflict-job');
    const outFile = join(repo.root, 'github-output.txt');
    writeFileSync(outFile, '', 'utf8');

    const res = synthesizePrTestMerge({
      cwd: work,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      prNumber: 42,
      githubOutputPath: outFile,
      log: () => {},
    });

    expect(res.ok).toBe(false);
    expect(res.mergeConflict).toBe(true);
    expect(res.error).toContain('shared.txt');
    expect(readFileSync(outFile, 'utf8')).toContain('merge_conflict=true');
    // Merge was aborted cleanly so working tree is not left half-merged.
    expect(git(work, ['status', '--porcelain'])).toBe('');
    expect(git(work, ['rev-parse', 'HEAD'])).toBe(repo.baseSha);
  });

  it('refuses TOCTOU force-push commit when requested head_sha is replaced on refs/pull/42/head', () => {
    const repo = initRemoteWithPr({
      prCommit: (work) => writeRel(work, 'src/safe.ts', 'export const safe = true;\n'),
    });
    // Force-push a brand-new commit to refs/pull/42/head while asking for an unrelated SHA.
    const unpushedSha = 'deadbeef'.repeat(5);
    const work = repo.cloneCheckout('toctou-job');
    const res = synthesizePrTestMerge({
      cwd: work,
      baseSha: repo.baseSha,
      headSha: unpushedSha,
      prNumber: 42,
      log: () => {},
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Failed to fetch exact requested head_sha');
    expect(git(work, ['rev-parse', 'HEAD'])).toBe(repo.baseSha);
  });
});

// 源码结构护栏(K4)：核对 ci-dispatch.yml 与 ci.yml 的权限边界、触发条件、无硬编码敏感标识及零写权自建池不变量。
describe('Superseded /ci dispatch cancellation', () => {
  const receipt = (runId: number) => formatDispatchReceiptComment({
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    useSelfHosted: false,
    routingReason: 'same-repo-pr',
    runUrl: `https://github.com/${REPO}/actions/runs/${runId}`,
  });
  const botReceipt = (runId: number) => ({ user: { login: 'github-actions[bot]' }, body: receipt(runId) });
  const dispatchRunJson = (runId: number, status = 'in_progress', path = '.github/workflows/ci-dispatch.yml') => ({
    id: runId, status, path,
  });

  it('extracts run ids only from bot-authored approved-dispatch receipts, deduped and sorted', () => {
    const ids = extractDispatchRunIdsFromReceipts([
      botReceipt(5002),
      botReceipt(5001),
      botReceipt(5002),
      // A raw /ci command or a maintainer-pasted arbitrary run link is not a
      // receipt and must never be treated as a cancellation target.
      { user: { login: 'deepcoldy' }, body: `/ci ${HEAD_SHA}` },
      { user: { login: 'deepcoldy' }, body: `look at https://github.com/${REPO}/actions/runs/9999` },
      // Injection attempt: anyone can post the receipt marker with a run URL,
      // but a non-bot author must be ignored.
      { user: { login: 'attacker' }, body: `CI dispatched for \`x\` https://github.com/${REPO}/actions/runs/8888` },
      // Rejection comments belong to gates that never start CI.
      { user: { login: 'github-actions[bot]' }, body: formatGateRejectionComment({ reason: 'superseded-dispatch', runUrl: `https://github.com/${REPO}/actions/runs/5003` }) },
      { user: { login: 'github-actions[bot]' }, body: 'no run link here' },
      { body: null },
    ]);
    expect(ids).toEqual([5001, 5002]);
    expect(extractDispatchRunIdsFromReceipts(null)).toEqual([]);
    expect(extractDispatchRunIdsFromReceipts({})).toEqual([]);
  });

  it('ignores run ids smuggled through PR-controlled receipt fields such as sensitive file paths', () => {
    // External-fork PRs echo attacker-controlled Compare filenames on the
    // "Sensitive paths matched" line. A path containing an /actions/runs/<id>
    // fragment must not become a cancellation target; only the canonical
    // Workflow run line is trusted.
    const poisoned = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: false,
      routingReason: 'external-fork-sensitive-paths',
      sensitiveFiles: [
        { file: '.github/actions/runs/88888888888/step.sh' },
        { file: 'scripts/ci-foo/actions/runs/77777777777/bar.mjs' },
      ],
      runUrl: `https://github.com/${REPO}/actions/runs/5002`,
    });
    expect(poisoned).toContain('/actions/runs/88888888888');
    const ids = extractDispatchRunIdsFromReceipts([
      { user: { login: 'github-actions[bot]' }, body: poisoned },
    ]);
    // Positive control: the genuine run line is still extracted.
    expect(ids).toEqual([5002]);

    // A forged bot-shaped line inside a file path on another line is ignored.
    const crlf = poisoned.replace(/\n/g, '\r\n');
    expect(extractDispatchRunIdsFromReceipts([
      { user: { login: 'github-actions[bot]' }, body: crlf },
    ])).toEqual([5002]);

    // A non-bot user can forge the whole receipt shape, including a canonical
    // "Workflow run" line; the bot-author gate is what rejects that.
    const forgedByUser = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: false,
      routingReason: 'same-repo-pr',
      runUrl: `https://github.com/${REPO}/actions/runs/99999999999`,
    });
    expect(extractDispatchRunIdsFromReceipts([
      { user: { login: 'attacker' }, body: forgedByUser },
      { user: { login: 'github-actions[bot]' }, body: poisoned },
    ])).toEqual([5002]);

    // The label must be anchored to the START of the structural run line, and
    // the anchor is what rejects a filename that embeds the *full structural
    // label* (`**Workflow run**:`) mid-line. A plain substring fixture cannot
    // kill a mutation that only drops the leading/trailing anchors while keeping
    // the bold-label shape, so the filename below carries the exact label.
    const labelInFilename = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: false,
      routingReason: 'external-fork-sensitive-paths',
      sensitiveFiles: [
        { file: '.github/**Workflow run**:/actions/runs/66666666666/step.sh' },
      ],
      runUrl: `https://github.com/${REPO}/actions/runs/5002`,
    });
    expect(labelInFilename).toContain('**Workflow run**:');
    expect(extractDispatchRunIdsFromReceipts([
      { user: { login: 'github-actions[bot]' }, body: labelInFilename },
    ])).toEqual([5002]);

    // The non-structural wording alone is also ignored (no bold/colon shape).
    const plainLabelInFilename = formatDispatchReceiptComment({
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      useSelfHosted: false,
      routingReason: 'external-fork-sensitive-paths',
      sensitiveFiles: [
        { file: '.github/Workflow run/actions/runs/66666666666/step.sh' },
      ],
      runUrl: `https://github.com/${REPO}/actions/runs/5002`,
    });
    expect(extractDispatchRunIdsFromReceipts([
      { user: { login: 'github-actions[bot]' }, body: plainLabelInFilename },
    ])).toEqual([5002]);
  });

  it('extracts only canonical generation-bound core status run URLs', () => {
    const status = (runId: number, suffix = '') => ({
      context: 'build',
      target_url: `https://github.com/${REPO}/actions/runs/${runId}${suffix}?botmux_ci_generation=${runId}.1&botmux_ci_pr=4242`,
    });
    expect(extractDispatchRunIdsFromStatuses([
      status(100),
      status(101, '/job/999'),
      { ...status(102), context: 'unrelated' },
      { ...status(103), target_url: `https://example.invalid/${REPO}/actions/runs/103?botmux_ci_generation=103.1&botmux_ci_pr=4242` },
      { ...status(104), target_url: `https://github.com/other/repo/actions/runs/104?botmux_ci_generation=104.1&botmux_ci_pr=4242` },
      { ...status(105), target_url: `https://github.com/${REPO}/actions/runs/105` },
      { ...status(106), target_url: `https://github.com/${REPO}/actions/runs/106/logs?botmux_ci_generation=106.1&botmux_ci_pr=4242` },
      { ...status(107), target_url: status(107).target_url.replace('botmux_ci_pr=4242', 'botmux_ci_pr=4243') },
      // Legacy statuses have a generation but no PR binding. They remain valid
      // for freshness/writeback, but are not safe same-PR cancellation evidence.
      { ...status(108), target_url: `https://github.com/${REPO}/actions/runs/108?botmux_ci_generation=108.1` },
      null,
    ], { serverUrl: 'https://github.com', repository: REPO, prNumber: 4242 })).toEqual([100, 101]);
  });

  it('cancels queued, pending, waiting, requested, and in_progress runs recovered from statuses without receipts', async () => {
    const states = ['queued', 'pending', 'waiting', 'requested', 'in_progress'];
    const statusFor = (runId: number) => ({
      context: CORE_STATUS_CONTEXTS[(runId - 100) % CORE_STATUS_CONTEXTS.length],
      target_url: `https://github.com/${REPO}/actions/runs/${runId}?botmux_ci_generation=${runId}.1&botmux_ci_pr=4242`,
    });
    const canceled: number[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/issues/4242/comments')) {
        // No receipt was posted (or it is not visible yet); status candidates
        // must still reach the workflow-path verification below.
        return { ok: true, status: 200, text: async () => '[]' };
      }
      const runMatch = url.match(/\/actions\/runs\/(\d+)(?:\/cancel)?/);
      if (method === 'GET' && runMatch) {
        const runId = Number(runMatch[1]);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(dispatchRunJson(runId, runId <= 104 ? states[runId - 100] : 'completed')),
        };
      }
      if (method === 'POST' && url.endsWith('/cancel')) {
        canceled.push(Number(runMatch![1]));
        return { ok: true, status: 202, text: async () => '' };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };

    const result = await cancelSupersededDispatchRuns({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 't',
      repository: REPO,
      serverUrl: 'https://github.com',
      prNumber: 4242,
      currentRunId: 200,
      statuses: [...states.map((_, index) => statusFor(100 + index)), statusFor(105)],
    });

    expect(result.candidates).toEqual([100, 101, 102, 103, 104, 105]);
    expect(result.canceled).toEqual([100, 101, 102, 103, 104]);
    expect(canceled).toEqual([100, 101, 102, 103, 104]);
    expect(result.alreadyFinished).toEqual([105]);
    expect(result.errors).toEqual([]);
  });

  it('cancels only receipt run ids strictly older than the current run after workflow-path verification', async () => {
    const cancelCalls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/issues/4242/comments')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([botReceipt(100), botReceipt(101), botReceipt(200), botReceipt(150)]),
        };
      }
      const runMatch = url.match(/\/actions\/runs\/(\d+)(?:\/cancel)?/);
      if (method === 'GET' && runMatch) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(Number(runMatch[1]))) };
      }
      if (method === 'POST' && url.includes('/actions/runs/')) {
        const runId = url.match(/\/runs\/(\d+)\/cancel/)?.[1];
        cancelCalls.push(runId!);
        return { ok: true, status: 202, text: async () => '' };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };

    const result = await cancelSupersededDispatchRuns({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      apiBase: 'https://api.github.com',
      token: 't',
      repository: REPO,
      prNumber: 4242,
      currentRunId: 150,
    });

    expect(result.candidates).toEqual([100, 101]);
    expect(result.canceled).toEqual([100, 101]);
    expect(cancelCalls.sort()).toEqual(['100', '101']);
    expect(result.errors).toHaveLength(0);
  });

  it('refuses to cancel a run whose workflow path is not ci-dispatch.yml', async () => {
    const cancelCalls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/issues/4242/comments')) {
        return { ok: true, status: 200, text: async () => JSON.stringify([botReceipt(100)]) };
      }
      if (method === 'GET' && url.includes('/actions/runs/100')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(100, 'in_progress', '.github/workflows/release.yml')) };
      }
      if (method === 'POST') cancelCalls.push(url);
      return { ok: true, status: 202, text: async () => '' };
    };

    const result = await cancelSupersededDispatchRuns({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 't',
      repository: REPO,
      prNumber: 4242,
      currentRunId: 200,
    });

    expect(result.canceled).toEqual([]);
    expect(cancelCalls).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ runId: 100 });
  });

  it('skips runs already completed and classifies cancel races/forbidden errors', async () => {
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/issues/4242/comments')) {
        return { ok: true, status: 200, text: async () => JSON.stringify([botReceipt(100), botReceipt(101), botReceipt(102)]) };
      }
      if (method === 'GET' && url.includes('/actions/runs/100')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(100, 'completed')) };
      }
      if (method === 'GET' && url.includes('/actions/runs/101')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(101, 'in_progress')) };
      }
      if (method === 'GET' && url.includes('/actions/runs/102')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(102, 'in_progress')) };
      }
      if (method === 'POST' && url.includes('/actions/runs/101/cancel')) {
        return { ok: false, status: 409, text: async () => JSON.stringify({ message: 'Cannot cancel a completed run' }) };
      }
      if (method === 'POST' && url.includes('/actions/runs/102/cancel')) {
        return { ok: false, status: 403, text: async () => JSON.stringify({ message: 'forbidden' }) };
      }
      throw new Error(`unexpected ${method} ${url}`);
    };

    const result = await cancelSupersededDispatchRuns({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 't',
      repository: REPO,
      prNumber: 4242,
      currentRunId: 200,
    });

    expect(result.alreadyFinished).toEqual([100, 101]);
    expect(result.canceled).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ stage: 'cancel-run', runId: 102 });
  });

  it('does not cancel anything when the comments API is unavailable or non-array', async () => {
    const fetchImpl = async () => ({ ok: false, status: 500, text: async () => '{}' });
    const result = await cancelSupersededDispatchRuns({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 't',
      repository: REPO,
      prNumber: 4242,
      currentRunId: 200,
    });
    expect(result.receiptScanFailed).toBe(true);
    expect(result.candidates).toEqual([]);
    expect(result.canceled).toEqual([]);
  });

  it('paginates receipt comments and aborts safely at the page cap', async () => {
    let page = 0;
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      const runMatch = url.match(/\/actions\/runs\/(\d+)(?:\/cancel)?/);
      if (method === 'GET' && runMatch) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(Number(runMatch[1]))) };
      }
      if (method === 'POST' && url.includes('/actions/runs/')) {
        return { ok: true, status: 202, text: async () => '' };
      }
      if (!url.includes('/issues/4242/comments')) throw new Error(`unexpected ${method} ${url}`);
      page += 1;
      if (page === 1) {
        return { ok: true, status: 200, text: async () => JSON.stringify(Array.from({ length: 100 }, (_, i) => botReceipt(1000 + i))) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify([botReceipt(9999)]) };
    };
    const result = await cancelSupersededDispatchRuns({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      token: 't',
      repository: REPO,
      prNumber: 4242,
      currentRunId: 10000,
    });
    expect(page).toBe(2);
    expect(result.candidates).toContain(9999);
    expect(result.candidates).toHaveLength(101);
    expect(result.canceled).toHaveLength(101);
  });

  it('runs the sweep end-to-end inside the approved gate without blocking on cancel errors', async () => {
    const cancelCalls: number[] = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${HEAD_SHA}/statuses`)) {
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (method === 'GET' && url.endsWith('/pulls/4242')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(makePr()) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...master`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead' }) };
      }
      if (method === 'GET' && url.includes(`/compare/${BASE_SHA}...${HEAD_SHA}`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ahead', files: [{ filename: 'src/cli.ts' }] }) };
      }
      if (method === 'GET' && url.includes('/issues/4242/comments')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([
            botReceipt(987600),
            botReceipt(987654),
            botReceipt(987700),
          ]),
        };
      }
      const runMatch = url.match(/\/actions\/runs\/(\d+)(?:\/cancel)?/);
      if (method === 'GET' && runMatch) {
        return { ok: true, status: 200, text: async () => JSON.stringify(dispatchRunJson(Number(runMatch[1]))) };
      }
      if (method === 'POST' && url.includes('/actions/runs/')) {
        const runId = Number(url.match(/\/runs\/(\d+)\/cancel/)?.[1]);
        cancelCalls.push(runId);
        return { ok: false, status: 403, text: async () => JSON.stringify({ message: 'missing actions:write' }) };
      }
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 1 }) };
    };

    const res = await runDispatchGate({
      env: {
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: 'test-token',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_API_URL: 'https://api.github.com',
        GITHUB_RUN_ID: '987654',
        DEFAULT_BRANCH: 'master',
        SELF_HOSTED_TEST_RUNNERS: 'true',
      },
      eventPayload: {
        issue: { number: 4242, pull_request: {} },
        comment: { body: `/ci ${HEAD_SHA}`, user: { login: 'deepcoldy' } },
      },
      withLockImpl: immediateLock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => {},
      writeOutput: () => {},
      log: () => {},
    });

    expect(res.approved).toBe(true);
    // Only the strictly older run is targeted; current and newer runs are safe.
    expect(cancelCalls).toEqual([987600]);
    expect(res.supersededCancellation?.errors).toHaveLength(1);
  });
});

describe('ci-dispatch.yml and ci.yml workflow security & hygiene invariants', () => {
  const dispatchRaw = readFileSync(DISPATCH_YML_PATH, 'utf8');
  const dispatch = parseYaml(dispatchRaw) as {
    on: { issue_comment?: { types?: string[] } };
    permissions: Record<string, string>;
    jobs: Record<string, {
      if?: string;
      uses?: string;
      'runs-on'?: string;
      permissions?: Record<string, string>;
      with?: Record<string, unknown>;
      outputs?: Record<string, string>;
      concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
      steps?: Array<{ uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }>;
    }>;
  };
  const ci = parseYaml(readFileSync(CI_YML_PATH, 'utf8')) as {
    on: { workflow_call?: { inputs?: Record<string, unknown>; outputs?: Record<string, unknown> } };
    permissions: Record<string, string>;
    jobs: Record<string, {
      if?: string;
      needs?: string | string[];
      'runs-on'?: string | string[];
      permissions?: Record<string, string>;
      steps?: Array<{ name?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown> }>;
    }>;
  };

  it('triggers ci-dispatch.yml strictly on issue_comment created with minimal permissions', () => {
    expect(Object.keys(dispatch.on)).toEqual(['issue_comment']);
    expect(dispatch.on.issue_comment?.types).toEqual(['created']);
    expect(dispatch.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'write',
      statuses: 'write',
    });
  });

  it('enforces Zero-Write-Token Self-Hosted Invariant and isolates untrusted PR code to contents: read', () => {
    expect(dispatch.jobs.gate?.['runs-on']).toBe('ubuntu-latest');
    expect(dispatch.jobs['report-status']?.['runs-on']).toBe('ubuntu-latest');
    expect(dispatch.jobs.ci?.uses).toBe('./.github/workflows/ci.yml');
    expect(dispatch.jobs.ci?.permissions).toEqual({ contents: 'read' });
    // Lock refs are writable only in trusted hosted gate/report jobs. The
    // reusable CI that executes PR code remains read-only.
    expect(dispatch.jobs.gate?.permissions?.contents).toBe('write');
    expect(dispatch.jobs.gate?.permissions?.actions).toBe('write');
    expect(dispatch.jobs['report-status']?.permissions?.contents).toBe('write');
    // The extra Actions write scope must stay confined to the trusted gate; the
    // workflow-level token and the untrusted CI job stay minimal/read-only.
    expect(dispatch.permissions).not.toHaveProperty('actions');
    expect(dispatch.jobs.ci?.permissions).toEqual({ contents: 'read' });
    expect(ci.permissions).toEqual({ contents: 'read' });

    // Gate and report-status only check out trusted master policy.
    for (const jobId of ['gate', 'report-status'] as const) {
      const checkoutStep = dispatch.jobs[jobId]?.steps?.find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkoutStep?.with?.ref).toBeUndefined();
      expect(String(checkoutStep?.with?.['sparse-checkout'] ?? '')).toContain('scripts/ci-review-dispatch-policy.mjs');
    }

    // Never interpolate untrusted comment body into any shell `run:` block.
    for (const job of Object.values(dispatch.jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? '').not.toContain('github.event.comment.body');
      }
    }
  });

  it('pre-filters arbitrary public commenters before runner allocation while allowing trusted associations', () => {
    const gateIf = dispatch.jobs.gate?.if ?? '';
    const contains = (haystack: unknown, needle: unknown) => String(haystack ?? '').includes(String(needle ?? ''));
    const evalGateIf = (isPr: boolean, body: string, authorAssociation = 'OWNER') => isTruthy(evaluateExpression(gateIf, {
      github: {
        event: {
          issue: { pull_request: isPr ? {} : null },
          comment: { body, author_association: authorAssociation },
        },
      },
    }, {
      contains,
      format,
      fromjson: (value) => JSON.parse(String(value)),
      startswith: (haystack, needle) => String(haystack ?? '').toLowerCase().startsWith(String(needle ?? '').toLowerCase()),
    }));

    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(evalGateIf(true, `/ci ${HEAD_SHA}`, association)).toBe(true);
    }
    for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', '']) {
      expect(evalGateIf(true, `/ci ${HEAD_SHA}`, association)).toBe(false);
    }
    for (const body of [
      `LGTM\n/ci ${HEAD_SHA} --runner=hosted`,
      `Review looks clean.\r\n\r\n/ci ${HEAD_SHA} --runner=self-hosted\r\nThanks!`,
      `  /ci ${HEAD_SHA}`,
      `Reviewed.\n   /ci ${HEAD_SHA} --runner=hosted`,
      '/ci',
    ]) {
      expect(evalGateIf(true, body), body).toBe(true);
    }
    for (const body of [
      `<!-- reviewed -->/ci ${HEAD_SHA}`,
      `<!-- reviewed -->  /ci ${HEAD_SHA} --runner=self-hosted`,
      `<!--\nnote\n-->/ci ${HEAD_SHA}`,
      `<!-->/ci ${HEAD_SHA}`,
      `<!--->   /ci ${HEAD_SHA} --runner=hosted`,
      `  <!-- one --><!-- two --> /ci ${HEAD_SHA}`,
    ]) {
      // Joint contract: the zero-runner prefilter must never swallow a command
      // that the authoritative Markdown/HTML parser accepts.
      expect(parseCiCommand(body), body).toMatchObject({ kind: 'valid', requestedSha: HEAD_SHA });
      expect(evalGateIf(true, body), body).toBe(true);
    }
    for (const body of [
      `Please run /ci ${HEAD_SHA} when ready`,
      `<!-- reviewed --> Please run /ci ${HEAD_SHA}`,
      `Use /ci <sha> --runner=self-hosted after review`,
      `LGTM\n    /ci ${HEAD_SHA}`,
      `LGTM\n> /ci ${HEAD_SHA}`,
      'See https://example.invalid/ci for the syntax',
      'Looks good!',
    ]) {
      expect(evalGateIf(true, body), body).toBe(false);
    }
    expect(evalGateIf(false, `/ci ${HEAD_SHA}`)).toBe(false);
  });

  it('avoids lossy cross-run pending slots and keeps approved CI running after gate side-effect failures', () => {
    expect(dispatch.jobs.prepare).toBeUndefined();
    expect(dispatch.jobs.gate?.concurrency).toBeUndefined();
    expect(dispatch.jobs['report-status']?.concurrency).toBeUndefined();
    expect(dispatch.jobs.gate?.if).toContain('github.event.comment.author_association');
    expect(dispatch.jobs.ci?.if).toBe("always() && needs.gate.outputs.approved == 'true'");
    expect(dispatch.jobs['report-status']?.if).toBe("always() && needs.gate.outputs.approved == 'true'");
    expect(dispatch.jobs.gate?.outputs?.dispatch_generation).toBe('${{ steps.evaluate.outputs.dispatch_generation }}');
    expect(dispatch.jobs.ci?.with?.dispatch_generation).toBe('${{ needs.gate.outputs.dispatch_generation }}');

    const gateStep = dispatch.jobs.gate?.steps?.find((step) => step.run?.includes(' gate'));
    const reportStep = dispatch.jobs['report-status']?.steps?.find((step) => step.run?.includes('report-status'));
    expect(gateStep?.env?.GITHUB_RUN_ATTEMPT).toBe('${{ github.run_attempt }}');
    expect(reportStep?.env).toMatchObject({
      DISPATCH_PR_NUMBER: '${{ needs.gate.outputs.pr_number }}',
      DISPATCH_GENERATION: '${{ needs.gate.outputs.dispatch_generation }}',
    });
    expect(reportStep?.env).not.toHaveProperty('GITHUB_RUN_ATTEMPT');
  });

  it('wires workflow_call synthetic merge into every PR execution job of ci.yml and supports issue_comment binary gating', () => {
    expect(ci.on.workflow_call?.inputs).toHaveProperty('base_sha');
    expect(ci.on.workflow_call?.inputs).toHaveProperty('head_sha');
    expect(ci.on.workflow_call?.inputs).toHaveProperty('pr_number');
    expect(ci.on.workflow_call?.inputs).toHaveProperty('use_self_hosted');
    expect(ci.on.workflow_call?.inputs).toHaveProperty('dispatch_generation');

    for (const jobId of ['build', 'test', 'bun-test-shards', 'bun-binary', 'bun-binary-musl', 'bun-binary-darwin']) {
      const steps = ci.jobs[jobId]?.steps ?? [];
      const mergeStep = steps.find((s) => s.name === 'Synthesize verified PR test merge');
      expect(mergeStep, `${jobId} must synthesize verified PR test merge in workflow_call mode`).toBeDefined();
      expect(mergeStep?.if).toBe("inputs.head_sha != ''");
    }

    // Aggregators stay read-only. bun-test may read trusted base merge scripts,
    // but neither aggregator checks out or synthesizes the exact PR head.
    for (const jobId of ['test-ok', 'bun-test']) {
      expect(ci.jobs[jobId]?.permissions).toEqual({ contents: 'read' });
      expect(ci.jobs[jobId]?.steps?.some((step) => step.name === 'Synthesize verified PR test merge')).toBe(false);
    }
    expect(ci.jobs['test-ok']?.steps?.some((step) => step.uses?.startsWith('actions/checkout@'))).toBe(false);
    const aggregateCheckout = ci.jobs['bun-test']?.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(aggregateCheckout?.with?.ref).toBe('${{ inputs.base_sha || github.event.pull_request.base.sha || github.sha }}');

    // Binary jobs honor run_binaries gating under issue_comment just like pull_request.
    const unwrap = (expr: string) => expr.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
    for (const binJob of ['bun-binary', 'bun-binary-musl', 'bun-binary-darwin']) {
      const expr = unwrap(ci.jobs[binJob]!.if!);
      const evalIf = (eventName: string, runBinaries: string) => isTruthy(evaluateExpression(expr, {
        github: { event_name: eventName },
        needs: { build: { outputs: { run_binaries: runBinaries } } },
      }));
      expect(evalIf('issue_comment', 'false')).toBe(false);
      expect(evalIf('issue_comment', 'true')).toBe(true);
      expect(evalIf('issue_comment', '')).toBe(true);
      expect(evalIf('push', 'false')).toBe(true);
    }
  });

  it('keeps new scripts and workflows free of hardcoded corporate domains', () => {
    const corporateHostRe = /\b(?:[a-z0-9-]+\.)+(?:bytedance\.net|byted\.org)\b/i;
    for (const filePath of [POLICY_SCRIPT_PATH, MERGE_SCRIPT_PATH, DISPATCH_YML_PATH, SELF_FILE_PATH]) {
      const content = readFileSync(filePath, 'utf8');
      expect(content, filePath).not.toMatch(corporateHostRe);
    }
    expect(SELF_HOSTED_LABELS).toEqual(['self-hosted', 'Linux', 'X64', 'botmux-ci']);
  });
});
