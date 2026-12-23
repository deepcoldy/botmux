/**
 * Unit tests for the auto-worktree-on-spawn helper (services/default-worktree).
 *
 * Uses REAL git against temp repos (no network) since the whole point is the
 * git precheck + createRepoWorktree behavior. Focus:
 *   - opt-in gating (isBotDefaultDir + botAutoWorktreeEnabled)
 *   - git precheck: a non-git default dir falls back WITHOUT a premature
 *     "creating…" notice (the double-notice bug the review flagged)
 *   - notify ordering on the happy path (creating → created)
 *   - fail-closed: when the file sandbox is on, a non-git dir or a worktree
 *     creation failure REFUSES (AutoWorktreeFailClosedError) instead of
 *     degrading to the real default dir (which would be a sandbox escape —
 *     the sandbox binds workingDir read-write to the host)
 *
 * Run: pnpm vitest run test/default-worktree.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as mod from '../src/services/default-worktree.js';
import * as worktrees from '../src/services/git-worktree.js';
import { attachedWorktreePaths, worktreeNoticeRedacted, scrubWorktreeNoticeText, scrubWorktreeCardForAudience } from '../src/services/worktree-notice-privacy.js';
import { t } from '../src/i18n/index.js';

let tempRoot: string;
let configPath: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

/** A cloned repo (origin/master present) usable as a worktree base. */
function makeRepo(name: string): string {
  const upstream = join(tempRoot, `${name}-upstream`);
  mkdirSync(upstream);
  git(upstream, 'init', '-b', 'master');
  git(upstream, 'commit', '--allow-empty', '-m', 'init');
  const clone = join(tempRoot, name);
  git(tempRoot, 'clone', upstream, clone);
  return clone;
}

/** Register one bot pointing defaultWorkingDir at `dir`, toggle configurable. */
async function loadWithBot(
  dir: string,
  autoWorktree: boolean,
  agent: {
    cliId?: string;
    backendType?: string;
    sandbox?: boolean | 'oncall' | 'scratch';
    readIsolation?: boolean;
    apiOnly?: boolean;
    wrapperCli?: string;
    env?: Record<string, string>;
    mojo?: Record<string, unknown>;
    defaultWorkingDirAutoWorktreeNotify?: boolean;
    defaultWorkingDirAutoWorktreeFailClosed?: boolean;
    hideLocalAddresses?: boolean;
    allowedUsers?: string[];
  } = {},
) {
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'app_wt',
    larkAppSecret: 'secret',
    cliId: agent.cliId ?? 'claude-code',
    ...(agent.backendType ? { backendType: agent.backendType } : {}),
    ...(agent.allowedUsers ? { allowedUsers: agent.allowedUsers } : {}),
    ...(agent.hideLocalAddresses ? { hideLocalAddresses: true } : {}),
    defaultWorkingDir: dir,
    ...(autoWorktree ? { defaultWorkingDirAutoWorktree: true } : {}),
    ...(agent.defaultWorkingDirAutoWorktreeNotify !== undefined ? { defaultWorkingDirAutoWorktreeNotify: agent.defaultWorkingDirAutoWorktreeNotify } : {}),
    ...(agent.defaultWorkingDirAutoWorktreeFailClosed !== undefined ? { defaultWorkingDirAutoWorktreeFailClosed: agent.defaultWorkingDirAutoWorktreeFailClosed } : {}),
    ...(agent.sandbox ? { sandbox: agent.sandbox } : {}),
    ...(agent.readIsolation ? { readIsolation: true } : {}),
    ...(agent.apiOnly ? { apiOnly: true } : {}),
    ...(agent.wrapperCli ? { wrapperCli: agent.wrapperCli } : {}),
    ...(agent.env ? { env: agent.env } : {}),
    ...(agent.mojo ? { mojo: agent.mojo } : {}),
  }], null, 2), 'utf-8');
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  return { registry, mod };
}

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'default-worktree-test-')));
  configPath = join(tempRoot, 'bots.json');
  process.env.BOTS_CONFIG = configPath;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.BOTS_CONFIG;
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe('maybeCreateDefaultWorktree', () => {
  it.each([
    { cliId: 'claude-code', backendType: 'pty' },
    { cliId: 'codex', backendType: 'tmux' },
  ])('silently creates a real worktree for $cliId/$backendType when notices are off', async agent => {
    const repo = makeRepo('silent');
    await loadWithBot(repo, true, { ...agent, defaultWorkingDirAutoWorktreeNotify: false });
    const notify = vi.fn();
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify,
    });
    expect(result.dir).not.toBe(repo);
    expect(git(result.dir, 'rev-parse', '--show-toplevel')).toBe(result.dir);
    expect(git(result.dir, 'rev-parse', '--git-common-dir')).toBe(join(repo, '.git'));
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps explicit creation feedback even when automatic notices are off', async () => {
    const repo = makeRepo('explicit-notice');
    await loadWithBot(repo, false, { defaultWorkingDirAutoWorktreeNotify: false });
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force: true, notify: message => { notices.push(message); },
    });
    expect(result.dir).not.toBe(repo);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toBe(t('worktree.auto_creating', undefined, 'zh'));
    expect(notices[1]).toContain(result.dir);
  });

  it('suppresses the duplicate explicit failure notice when the preparation card owns it', async () => {
    const repo = makeRepo('explicit-card-failure');
    await loadWithBot(repo, false);
    const notify = vi.fn();
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(new Error('checkout failed'));
    await expect(mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force: true, suppressCreatingNotice: true, suppressFailureNotice: true, notify,
    })).rejects.toThrow('checkout failed');
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps the initial notice preference (%s) through an in-flight configuration change', async enabled => {
    const repo = makeRepo('notice-snapshot');
    await loadWithBot(repo, true, { defaultWorkingDirAutoWorktreeNotify: enabled });
    const precheck = worktrees.isGitWorkTree;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(worktrees, 'isGitWorkTree').mockImplementationOnce(async dir => {
      await waiting;
      return precheck(dir);
    });
    const notices: string[] = [];
    const pending = mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify: message => { notices.push(message); },
    });
    registry.getBot('app_wt').config.defaultWorkingDirAutoWorktreeNotify = !enabled;
    release();
    const result = await pending;
    expect(result.dir).not.toBe(repo);
    expect(notices).toHaveLength(enabled ? 2 : 0);
  });

  it('still reports a failed creation and base-directory fallback when normal notices are off', async () => {
    const repo = makeRepo('silent-failure');
    await loadWithBot(repo, true, { defaultWorkingDirAutoWorktreeNotify: false });
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(new Error('checkout failed'));
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify: message => { notices.push(message); },
    });
    expect(result.dir).toBe(repo);
    expect(notices).toEqual([t('worktree.auto_fallback', { dir: repo, error: 'checkout failed' }, 'zh')]);
  });

  it('still refuses an unsafe fallback with the file sandbox when notices are off', async () => {
    const repo = makeRepo('silent-sandbox-failure');
    await loadWithBot(repo, true, { sandbox: 'oncall', defaultWorkingDirAutoWorktreeNotify: false });
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(new Error('checkout failed'));
    await expect(mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('refuses a Riff branch push failure under the bot fail-closed policy', async () => {
    const repo = makeRepo('policy-push-failure');
    await loadWithBot(repo, true, { cliId: 'riff', defaultWorkingDirAutoWorktreeFailClosed: true });
    vi.spyOn(worktrees, 'pushWorktreeBranch').mockRejectedValueOnce(new Error('push denied'));
    const error = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify: vi.fn(),
    }).catch(actual => actual);
    expect(error).toBeInstanceOf(mod.AutoWorktreeFailClosedError);
    expect(error).toMatchObject({ cause: 'bot_config', stage: 'push', reasonCode: 'git_failed', stderrSummary: 'push denied' });
  });

  it('still reports a Riff branch push failure when normal notices are off', async () => {
    const repo = makeRepo('silent-push-failure');
    await loadWithBot(repo, true, { cliId: 'riff', defaultWorkingDirAutoWorktreeNotify: false });
    vi.spyOn(worktrees, 'pushWorktreeBranch').mockRejectedValueOnce(new Error('push failed'));
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify: message => { notices.push(message); },
    });
    expect(result.dir).not.toBe(repo);
    const branch = git(result.dir, 'branch', '--show-current');
    expect(notices).toEqual([t('card.repo.riff_worktree_push_failed', { branch, error: 'push failed' }, 'zh')]);
  });

  it.each([
    { cliId: 'claude-code', backendType: 'pty', sandbox: 'oncall' as const },
    { cliId: 'codex', backendType: 'tmux', sandbox: 'scratch' as const },
  ])('waits for a checkout hook within the configured budget for $cliId/$backendType', async agent => {
    const repo = makeRepo('hook-success');
    const { mod } = await loadWithBot(repo, true, agent);
    vi.stubEnv('BOTMUX_WORKTREE_CREATE_TIMEOUT_MS', '5000');
    writeFileSync(join(repo, '.git/hooks/post-checkout'), '#!/bin/sh\nsleep 0.2\ntouch hook-completed\n', { mode: 0o755 });

    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    });

    expect(result.dir).not.toBe(repo);
    expect(existsSync(join(result.dir, 'hook-completed'))).toBe(true);
    expect(git(result.dir, 'branch', '--show-current')).toMatch(/^wt\//);
  });

  it.each([
    { sandbox: false as const, force: false, outcome: 'fallback' },
    { sandbox: 'scratch' as const, force: false, outcome: 'fallback' },
    { sandbox: 'oncall' as const, force: false, outcome: 'fail-closed' },
    { sandbox: false as const, force: true, outcome: 'explicit-error' },
  ])('preserves $outcome when a checkout hook exceeds the configured budget', async ({ sandbox, force, outcome }) => {
    const repo = makeRepo('hook-timeout');
    const { mod } = await loadWithBot(repo, true, { sandbox });
    vi.stubEnv('BOTMUX_WORKTREE_CREATE_TIMEOUT_MS', '100');
    // exec avoids leaving a shell waiting for sleep when Git is terminated.
    writeFileSync(join(repo, '.git/hooks/post-checkout'), '#!/bin/sh\nexec sleep 0.5\n', { mode: 0o755 });
    const notices: string[] = [];
    const pending = mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force,
      notify: message => { notices.push(message); },
    });

    if (outcome === 'fallback') {
      expect((await pending).dir).toBe(repo);
      expect(notices).toHaveLength(2);
    } else if (outcome === 'fail-closed') {
      await expect(pending).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
      expect(notices).toHaveLength(1);
    } else {
      await expect(pending).rejects.toThrow();
      expect(notices).toHaveLength(2);
    }
  });

  it('creates a worktree off a git default dir and notifies creating→created in order', async () => {
    const repo = makeRepo('proj');
    const { mod } = await loadWithBot(repo, true);
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).not.toBe(repo);       // landed in the new worktree, not the base repo
    expect(r.dir).toMatch(/proj-wt/);   // sibling <repo>-wt-… naming
    // Two notices, in order: the "creating…" heads-up THEN the "created" result.
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain(r.dir);
  });

  it('records the worktree it created so the closed card can offer cleanup, but not a reused one', async () => {
    const repo = makeRepo('recorded');
    const { mod } = await loadWithBot(repo, false);
    const { findBotmuxWorktreeFor, deleteBotmuxWorktree } = await import('../src/services/botmux-worktree-store.js');
    const { config } = await import('../src/config.js');
    const target = join(tempRoot, 'recorded-shared');
    const ctx = {
      isBotDefaultDir: true, locale: 'zh' as const, force: true,
      worktreePath: target, branch: 'wt/botmux-topic', reuseExisting: true,
    };

    const first = await mod.maybeCreateDefaultWorktree('app_wt', repo, ctx);
    expect(findBotmuxWorktreeFor(config.session.dataDir, first.dir)).toMatchObject({
      dir: target, main: repo, branch: 'wt/botmux-topic', larkAppId: 'app_wt',
    });

    deleteBotmuxWorktree(config.session.dataDir, target);
    const second = await mod.maybeCreateDefaultWorktree('app_wt', repo, ctx);
    expect(second.dir).toBe(target);
    expect(findBotmuxWorktreeFor(config.session.dataDir, target)).toBeUndefined();
  });

  it('does not push for an invalid codex-app + riff backend pair', async () => {
    const repo = makeRepo('codex-invalid-riff');
    const { mod } = await loadWithBot(repo, true, { cliId: 'codex-app', backendType: 'riff' });

    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    });

    const branch = git(r.dir, 'branch', '--show-current');
    expect(git(repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`)).toBe('');
  });

  it('pushes when a Riff CLI is paired with a stale local backend', async () => {
    const repo = makeRepo('riff-invalid-local');
    const { mod } = await loadWithBot(repo, true, { cliId: 'riff', backendType: 'pty' });

    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    });

    const branch = git(r.dir, 'branch', '--show-current');
    expect(git(repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`)).toContain(`refs/heads/${branch}`);
  });

  it('non-git default dir falls back WITHOUT a premature "creating" notice (single fallback notice)', async () => {
    const plain = join(tempRoot, 'not-a-repo');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true);
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).toBe(plain);          // degrades to the base dir, session still starts
    expect(notices).toHaveLength(1);    // ONLY the fallback — no misleading "creating…" first
  });

  it('an explicit force request fails closed for a non-git directory', async () => {
    const plain = join(tempRoot, 'forced-not-a-repo');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, false);
    const notices: string[] = [];

    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true,
      locale: 'zh',
      force: true,
      notify: (m) => { notices.push(m); },
    })).rejects.toThrow();

    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain(`\`${plain}\``);
  });

  it('an explicit force request creates and then reuses the deterministic topic worktree when the toggle is off', async () => {
    const repo = makeRepo('forced-topic');
    const { mod } = await loadWithBot(repo, false);
    const target = join(tempRoot, 'forced-topic-shared');
    const ctx = {
      isBotDefaultDir: true,
      locale: 'zh' as const,
      force: true,
      worktreePath: target,
      branch: 'wt/botmux-topic',
      reuseExisting: true,
    };

    const first = await mod.maybeCreateDefaultWorktree('app_wt', repo, ctx);
    const second = await mod.maybeCreateDefaultWorktree('app_wt', repo, ctx);

    expect(first.dir).toBe(target);
    expect(second.dir).toBe(target);
    expect(git(target, 'branch', '--show-current')).toBe('wt/botmux-topic');
  });

  it('fail-closed: sandbox on + non-git default dir REFUSES (throws, no fallback to the real dir)', async () => {
    const plain = join(tempRoot, 'not-a-repo-sbx');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { sandbox: true });
    const notices: string[] = [];

    // The sandbox binds workingDir read-write to the real host dir (DIRECT mode),
    // so a fallback to baseDir would be a sandbox escape — the spawn is refused.
    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);

    // No fallback notice from the service — the caller (runAutoWorktreeCommit)
    // surfaces the refusal + recovery hint and closes the pending session.
    expect(notices).toHaveLength(0);
  });

  it('fail-closed: sandbox on + worktree creation failure REFUSES (throws, only the creating notice)', async () => {
    // An empty git repo (init, no commits) passes isGitWorkTree but make
    // createRepoWorktree throw ("fatal: not a valid object name: 'HEAD'").
    const empty = join(tempRoot, 'empty-repo');
    mkdirSync(empty);
    execFileSync('git', ['init', '-b', 'master'], { cwd: empty, stdio: 'ignore' });
    const { mod } = await loadWithBot(empty, true, { sandbox: true });
    const notices: string[] = [];

    await expect(mod.maybeCreateDefaultWorktree('app_wt', empty, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);

    // Only the "creating…" heads-up went out; NO fallback-to-real-dir notice.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('worktree');
  });

  it('policy fail-closed: a non-git default dir is refused with a structured precheck reason', async () => {
    const plain = join(tempRoot, 'not-a-repo-policy');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { defaultWorkingDirAutoWorktreeFailClosed: true });
    const error = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh',
    }).catch(value => value);
    expect(error).toBeInstanceOf(mod.AutoWorktreeFailClosedError);
    expect(error).toMatchObject({
      cause: 'bot_config', stage: 'precheck', reasonCode: 'not_git',
    });
  });

  it.each([
    {
      name: 'fetch timeout',
      args: ['fetch', 'origin', 'master'],
      stderr: 'fatal: unable to access remote: Connection timed out',
      stage: 'fetch', reasonCode: 'fetch_failed',
    },
    {
      name: 'branch conflict',
      args: ['worktree', 'add', '-b', 'wt/demo', '/tmp/wt-demo', 'origin/master'],
      stderr: "fatal: 'wt/demo' is already checked out at another worktree",
      stage: 'worktree_add', reasonCode: 'branch_conflict',
    },
    {
      name: 'new branch already exists',
      args: ['branch', 'wt/demo', 'origin/master'],
      stderr: "fatal: a branch named 'wt/demo' already exists",
      stage: 'worktree_add', reasonCode: 'branch_conflict',
    },
    {
      name: 'permission denied',
      args: ['worktree', 'add', '/tmp/wt-demo', 'wt/demo'],
      stderr: 'fatal: could not create leading directories: Permission denied',
      stage: 'worktree_add', reasonCode: 'permission_denied',
    },
  ])('policy fail-closed: $name includes stage, code and raw stderr and never falls back', async ({ args, stderr, stage, reasonCode }) => {
    const repo = makeRepo(`policy-${reasonCode}`);
    const { mod } = await loadWithBot(repo, true, { defaultWorkingDirAutoWorktreeFailClosed: true });
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(
      new worktrees.GitWorktreeCommandError(stderr, args, stderr),
    );
    const error = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    }).catch(value => value);
    expect(error).toBeInstanceOf(mod.AutoWorktreeFailClosedError);
    expect(error).toMatchObject({
      cause: 'bot_config', stage, reasonCode, stderrSummary: stderr,
    });
  });

  it('policy fail-closed: a real fetch failure is surfaced instead of silently using the local ref', async () => {
    const name = 'fetch-strict-policy';
    const repo = makeRepo(name);
    rmSync(join(tempRoot, `${name}-upstream`), { recursive: true, force: true });
    const { mod } = await loadWithBot(repo, true, { defaultWorkingDirAutoWorktreeFailClosed: true });
    const error = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    }).catch(value => value);
    expect(error).toBeInstanceOf(mod.AutoWorktreeFailClosedError);
    expect(error).toMatchObject({ cause: 'bot_config', stage: 'fetch', reasonCode: 'fetch_failed' });
  });

  it('keeps the historical fallback when the per-bot fail-closed policy is absent', async () => {
    const repo = makeRepo('policy-default-off');
    const { mod } = await loadWithBot(repo, true);
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(new Error('checkout failed'));
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh',
    });
    expect(result.dir).toBe(repo);
  });

  it('fail-closed: BOTMUX_SANDBOX=1 env also refuses even without the bot config flag', async () => {
    const plain = join(tempRoot, 'not-a-repo-env');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true); // sandbox config flag OFF
    process.env.BOTMUX_SANDBOX = '1';
    try {
      await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
        isBotDefaultDir: true, locale: 'zh',
      })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('fail-closed: legacy readIsolation=true also refuses (worker treats it as sandbox-on)', async () => {
    // The worker's sandboxRequested unions sandbox || readIsolation || BOTMUX_SANDBOX,
    // so a legacy readIsolation bot IS sandboxed even when the new `sandbox` flag is
    // absent (unmigrated read-only BOTS_CONFIG). fail-closed must track that union.
    const plain = join(tempRoot, 'not-a-repo-riso');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { readIsolation: true });
    const notices: string[] = [];

    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);

    expect(notices).toHaveLength(0); // no fallback-to-real-dir notice
  });

  it('sandbox off: worktree creation failure still DEGRADES to base dir (no refusal)', async () => {
    const empty = join(tempRoot, 'empty-repo-nosbx');
    mkdirSync(empty);
    execFileSync('git', ['init', '-b', 'master'], { cwd: empty, stdio: 'ignore' });
    const { mod } = await loadWithBot(empty, true); // sandbox off
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', empty, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).toBe(empty); // degraded to the base dir — session still starts
    expect(notices.some(n => n.includes('回退'))).toBe(true); // fallback notice posted
  });

  it('fail-open window: sandbox off→on flip DURING the build is ignored — the gate consumes the frozen session snapshot', async () => {
    // R3 regression: the gate used to compute fail-closed from LIVE bot config
    // before any await, while the fork adopted the live value later. A dashboard
    // PUT /api/bot-sandbox flipping sandbox off→on while the "creating…" notice
    // was in flight made the gate degrade on the OLD value (fallback to the real
    // default dir) while the fork engaged the local sandbox on the NEW value
    // there — the write-escape the gate exists to prevent. The decision is now
    // frozen at pending-session establishment (freezeSessionSandboxDecision) and
    // handed to the gate via sandboxSnapshot; a mid-build flip changes
    // neither the gate nor the fork (both read the session snapshot).
    const empty = join(tempRoot, 'empty-repo-flip');
    mkdirSync(empty);
    execFileSync('git', ['init', '-b', 'master'], { cwd: empty, stdio: 'ignore' });
    const { registry, mod } = await loadWithBot(empty, true); // sandbox OFF at freeze time

    // Simulate the pending-session freeze (runAutoWorktreeCommit does this before
    // any git/notice await): snapshot the decision inputs ONCE.
    const liveCfg = registry.getBot('app_wt').config;
    const frozen = { sandbox: liveCfg.sandbox === true };
    expect(frozen.sandbox).toBe(false);

    const notices: string[] = [];
    // Flip the LIVE config while the "creating…" notice is in flight — exactly
    // what updateBotSandbox's in-memory publish does (bot.config.sandbox = true).
    const flipDuringNotice = (m: string) => {
      notices.push(m);
      if (notices.length === 1) {
        registry.getBot('app_wt').config.sandbox = true;
      }
    };

    const r = await mod.maybeCreateDefaultWorktree('app_wt', empty, {
      isBotDefaultDir: true, locale: 'zh', notify: flipDuringNotice,
      sandboxSnapshot: frozen,
    });

    // The flip really happened on the live config…
    expect(registry.getBot('app_wt').config.sandbox).toBe(true);
    // …but the gate consumed the FROZEN snapshot (sandbox:false), so it degrades
    // instead of refusing — and the fork would read the same frozen session
    // fields, so no sandbox engages on the real dir (no fallback escape).
    expect(r.dir).toBe(empty);
    expect(notices.some(n => n.includes('回退'))).toBe(true);

    // Contrast: a decision computed from the NEW live config (what the OLD gate
    // would have re-read after the fallback) now REFUSES — proving the flip is
    // real and the freeze is what kept this build on the degraded path.
    await expect(mod.maybeCreateDefaultWorktree('app_wt', empty, {
      isBotDefaultDir: true, locale: 'zh',
      sandboxSnapshot: { sandbox: true },
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('fail-open window: sandbox on→off flip DURING the build is ignored — the gate still refuses on the frozen snapshot', async () => {
    // The symmetric direction: frozen ON, live flips OFF mid-build. The gate must
    // still refuse (fail-closed) — degrading would hand the fork a real dir while
    // the frozen decision (which the fork consumes) keeps the sandbox engaged.
    const empty = join(tempRoot, 'empty-repo-flip-off');
    mkdirSync(empty);
    execFileSync('git', ['init', '-b', 'master'], { cwd: empty, stdio: 'ignore' });
    const { registry, mod } = await loadWithBot(empty, true, { sandbox: true });

    const liveCfg = registry.getBot('app_wt').config;
    const frozen = { sandbox: liveCfg.sandbox === true };
    expect(frozen.sandbox).toBe(true);

    const notices: string[] = [];
    const flipDuringNotice = (m: string) => {
      notices.push(m);
      if (notices.length === 1) {
        registry.getBot('app_wt').config.sandbox = false;
      }
    };

    await expect(mod.maybeCreateDefaultWorktree('app_wt', empty, {
      isBotDefaultDir: true, locale: 'zh', notify: flipDuringNotice,
      sandboxSnapshot: frozen,
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);

    // The flip really happened…
    expect(registry.getBot('app_wt').config.sandbox).toBe(false);
    // …but the gate refused on the frozen ON decision (only the creating notice).
    expect(notices).toHaveLength(1);
  });

  it('snapshot ON / live OFF when ENTERING the gate: the gate refuses on the frozen snapshot', async () => {
    // Divergence exists BEFORE the gate decides (unlike the flip-in-notify
    // tests, where the verdict is already computed). A gate that re-read live
    // config would degrade here; the frozen snapshot must win.
    const plain = join(tempRoot, 'not-a-repo-snap-on-live-off');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true); // live: sandbox OFF
    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: true },
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('snapshot OFF / live ON when ENTERING the gate: the gate degrades on the frozen snapshot', async () => {
    const plain = join(tempRoot, 'not-a-repo-snap-off-live-on');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { sandbox: true }); // live: oncall
    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: false },
    });
    expect(r.dir).toBe(plain);
  });

  it('mojo remote proof voided mid-build: the gate degrades at T0, the fork-side guard refuses oncall at T1', async () => {
    // Reproduction of the reported TOCTOU: mojo{cloud:true} + oncall + non-git
    // default dir. T0 gate: provably remote → no local sandbox → degrade to the
    // real dir. Mid-build the mojo block flips to cloud:false. T1 (worker):
    // resolves to LOCAL oncall in that real dir → must be refused, never run.
    const plain = join(tempRoot, 'not-a-repo-mojo-flip');
    mkdirSync(plain);
    const { registry, mod } = await loadWithBot(plain, true, {
      cliId: 'mojo', backendType: 'mojo', sandbox: true, mojo: { cloud: true },
    });
    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: true, cliId: 'mojo' },
    });
    expect(r.dir).toBe(plain); // T0: degraded (gate judged remote)

    // Mid-build config edit voids the remote proof.
    const cfg = registry.getBot('app_wt').config as any;
    cfg.mojo = { ...cfg.mojo, cloud: false };

    // T1: what the worker resolves (same helpers as worker.ts spawnCli).
    const { resolveLocalSandboxMode, autoWorktreeFallbackSandboxError } = await import('../src/adapters/backend/sandbox.js');
    const { buildEffectiveMojoConfig, normalizeMojoConfig } = await import('../src/adapters/backend/mojo-types.js');
    const v = normalizeMojoConfig(cfg.mojo);
    const sandboxMode = resolveLocalSandboxMode({
      backendType: 'mojo',
      mojoConfig: buildEffectiveMojoConfig(v.ok ? v.value : undefined, {}),
      configSandbox: true,
    });
    expect(sandboxMode).toBe('oncall'); // the escape the guard must stop
    expect(autoWorktreeFallbackSandboxError({ sandboxMode, workingDir: plain, fallbackDir: plain })).toMatch(/Refusing/);
  });

  it('scratch sandbox does NOT fail closed: the COW overlay keeps the real dir untouched, so it DEGRADES', async () => {
    // scratch (full-root COW overlay / APFS clone) routes every write — cwd
    // included — into a throwaway per-session layer; the host stays unchanged.
    // The real-dir write-escape rationale only holds for oncall (DIRECT bind).
    const empty = join(tempRoot, 'empty-repo-scratch');
    mkdirSync(empty);
    execFileSync('git', ['init', '-b', 'master'], { cwd: empty, stdio: 'ignore' });
    const { mod } = await loadWithBot(empty, true, { sandbox: 'scratch' });
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', empty, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
      sandboxSnapshot: { sandbox: 'scratch' },
    });

    expect(r.dir).toBe(empty);
    expect(notices.some(n => n.includes('回退'))).toBe(true);
  });

  it('BOTMUX_SANDBOX=scratch overrides a frozen oncall decision the same way the worker does → DEGRADES', async () => {
    const plain = join(tempRoot, 'not-a-repo-env-scratch');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { sandbox: true });
    process.env.BOTMUX_SANDBOX = 'scratch';
    try {
      const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
        isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: true },
      });
      expect(r.dir).toBe(plain);
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('an unparseable BOTMUX_SANDBOX fails CLOSED (the worker would refuse; the gate must not permit the real dir)', async () => {
    const plain = join(tempRoot, 'not-a-repo-env-bad');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true);
    process.env.BOTMUX_SANDBOX = 'yes-please';
    try {
      await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
        isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: false },
      })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('frozen snapshot scratch vs live oncall: the gate follows the FROZEN mode the fork will use', async () => {
    const plain = join(tempRoot, 'not-a-repo-frozen-scratch');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { sandbox: true }); // live: oncall
    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: 'scratch' },
    });
    expect(r.dir).toBe(plain);
  });

  it('session CLI snapshot decides the backend: a local CLI on a riff bot is NOT remote-exempt', async () => {
    // reconcileRiffBackendType: a remote backend only sticks when the CLI is the
    // remote CLI itself. A session whose own CLI is local resolves to a LOCAL
    // backend at fork, so the oncall sandbox applies there and the gate must
    // judge with the session's CLI, not the bot's.
    const plain = join(tempRoot, 'not-a-repo-riff-local-cli');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { cliId: 'riff', sandbox: true });
    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', sandboxSnapshot: { sandbox: true, cliId: 'claude-code' },
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('explicit force (/tw) keeps its own fail-closed contract (plain error, session stays pending) under oncall', async () => {
    const plain = join(tempRoot, 'forced-not-a-repo-sbx');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, false, { sandbox: true });
    const err = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', force: true, sandboxSnapshot: { sandbox: true },
    }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('fail-closed does NOT apply to the riff remote backend: sandbox on still DEGRADES', async () => {
    // The worker's sandboxRequested excludes riff (`!riffRemoteBackend` —
    // localSandboxApplies): riff has no local CLI process, the agent runs in
    // riff's own remote sandbox and its writes never touch the real local dir.
    // fail-closed must track that REAL sandbox state — refusing a riff session
    // on a worktree failure would brick a supported config (sandbox + riff) for
    // a local-escape rationale that does not exist there.
    const plain = join(tempRoot, 'not-a-repo-riff');
    mkdirSync(plain);
    // cliId 'riff' forces the riff backend through reconcileRiffBackendType.
    const { mod } = await loadWithBot(plain, true, { cliId: 'riff', sandbox: true });
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).toBe(plain); // degraded to the base dir — riff session still starts
    expect(notices.some(n => n.includes('回退'))).toBe(true); // fallback notice posted
    expect(notices.some(n => n.includes('沙盒已开启'))).toBe(false); // no fail-closed refusal
  });

  it('fail-closed does NOT apply to riff even with BOTMUX_SANDBOX=1 (env must not bypass the riff exemption)', async () => {
    // Regression: the BOTMUX_SANDBOX env check was short-circuiting OUTSIDE the
    // riff guard, so a riff bot + BOTMUX_SANDBOX=1 fail-closed on a worktree
    // failure — bricking a session the worker deliberately leaves unsandboxed
    // (sandboxRequested = !riffRemoteBackend && (... || BOTMUX_SANDBOX)). The
    // riff exemption must wrap the WHOLE union, env included.
    const plain = join(tempRoot, 'not-a-repo-riff-env');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { cliId: 'riff' }); // no sandbox flag
    process.env.BOTMUX_SANDBOX = '1';
    try {
      const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
        isBotDefaultDir: true, locale: 'zh',
      });
      expect(r.dir).toBe(plain); // degraded — riff session still starts
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('fail-closed does NOT apply to a PROVABLY REMOTE mojo session (cloud on) — sandbox on still DEGRADES', async () => {
    // Regression (maintainer review): the fail-closed predicate only exempted
    // backend==='riff' and bricked a mojo {cloud:true} + sandbox bot on a
    // worktree failure, even though the worker applies NO local sandbox to a
    // provably-remote mojo session (localSandboxApplies → false). The gate now
    // reuses the worker's shared resolveLocalSandboxMode resolver.
    const plain = join(tempRoot, 'not-a-repo-mojo-remote');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, {
      cliId: 'mojo', backendType: 'mojo', sandbox: true, mojo: { cloud: true },
    });
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).toBe(plain); // degraded — the remote mojo session still starts
    expect(notices.some(n => n.includes('回退'))).toBe(true); // fallback notice posted
    expect(notices.some(n => n.includes('沙盒已开启'))).toBe(false); // no fail-closed refusal
  });

  it('fail-closed does NOT apply to remote mojo even with BOTMUX_SANDBOX=1 (exemption wraps the whole union)', async () => {
    const plain = join(tempRoot, 'not-a-repo-mojo-remote-env');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, {
      cliId: 'mojo', backendType: 'mojo', mojo: { cloud: true },
    });
    process.env.BOTMUX_SANDBOX = '1';
    try {
      const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
        isBotDefaultDir: true, locale: 'zh',
      });
      expect(r.dir).toBe(plain); // degraded — remote mojo session still starts
    } finally {
      delete process.env.BOTMUX_SANDBOX;
    }
  });

  it('fail-closed DOES apply to a LOCAL mojo session (cloud off) — the name alone must not exempt', async () => {
    // mojo is NOT unconditionally remote: without cloud:true the agent's tools
    // run on the bot host, so the local sandbox (and the fail-closed gate) must
    // stay engaged.
    const plain = join(tempRoot, 'not-a-repo-mojo-local');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, {
      cliId: 'mojo', backendType: 'mojo', sandbox: true, mojo: {}, // no cloud → local execution
    });

    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh',
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('fail-closed DOES apply to mojo cloud when a top-level wrapperCli voids the remote proof', async () => {
    // The remote proof needs the SAME effective config the worker builds: a
    // top-level wrapperCli runs before the binary and can rewrite the env the
    // decision depends on, so it voids the cloud proof. A narrower snapshot
    // (mojo block only) would have missed this and skipped the local sandbox.
    const plain = join(tempRoot, 'not-a-repo-mojo-wrapper');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, {
      cliId: 'mojo', backendType: 'mojo', sandbox: true, wrapperCli: 'env AGENT_LOCAL_DAEMON=1 mojo',
      mojo: { cloud: true },
    });

    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh',
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('fail-closed DOES apply to mojo cloud when the merged env voids the remote proof', async () => {
    // Same proof rule via the merged top-level/mojo env: any env key besides the
    // canonical JWT name can redirect execution (PATH / loader hooks), so it
    // voids the cloud proof and the local sandbox stays engaged.
    const plain = join(tempRoot, 'not-a-repo-mojo-env');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, {
      cliId: 'mojo', backendType: 'mojo', sandbox: true,
      mojo: { cloud: true, env: { MOJO_PROOF_TEST_VAR: 'x' } },
    });

    await expect(mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh',
    })).rejects.toBeInstanceOf(mod.AutoWorktreeFailClosedError);
  });

  it('apiOnly bot with NO explicit sandbox flag DEGRADES (no-transport sessions are no longer force-isolated)', async () => {
    // #899 removed forkWorker's forced readIsolation for a no-transport session
    // (apiOnly bot or HTTP virtual chat): disk read scope now follows the owner's
    // own sandbox config, symmetric with a normal chat session. The worker
    // therefore engages NO local sandbox here, so the fail-closed gate must not
    // refuse either — degrading to the base dir is safe (nothing to escape from).
    const plain = join(tempRoot, 'not-a-repo-apionly');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { apiOnly: true }); // no sandbox flag
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).toBe(plain); // degraded — no local sandbox would have engaged
    expect(notices.some(n => n.includes('回退'))).toBe(true);
  });

  it('HTTP virtual chat with NO explicit sandbox flag DEGRADES (no forced isolation)', async () => {
    // Same rule for a synthetic HTTP virtual chat (webhook / trigger session):
    // no forced readIsolation anymore, so no fail-closed refusal.
    const plain = join(tempRoot, 'not-a-repo-httpvirtual');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true); // no sandbox flag

    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh',
    });

    expect(r.dir).toBe(plain); // degraded — no local sandbox would have engaged
  });

  it('fail-closed does NOT apply to apiOnly + riff (the remote exemption wraps the no-transport arm too)', async () => {
    // A no-transport session on a REMOTE backend still has no local CLI process,
    // so the remote exemption must wrap the no-transport arm as well — refusing
    // here would brick a supported config for a local-escape rationale that does
    // not exist on riff.
    const plain = join(tempRoot, 'not-a-repo-apionly-riff');
    mkdirSync(plain);
    const { mod } = await loadWithBot(plain, true, { cliId: 'riff', apiOnly: true });

    const r = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh',
    });

    expect(r.dir).toBe(plain); // degraded — riff session still starts
  });

  it('no-ops (no notice, dir unchanged) when the dir did not come from the bot default', async () => {
    const repo = makeRepo('proj');
    const { mod } = await loadWithBot(repo, true);
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: false, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r).toEqual({ dir: repo });
    expect(notices).toHaveLength(0);
  });

  it('no-ops when the toggle is off even if isBotDefaultDir is true', async () => {
    const repo = makeRepo('proj');
    const { mod } = await loadWithBot(repo, false); // toggle off
    expect(mod.botAutoWorktreeEnabled('app_wt')).toBe(false);

    const notices: string[] = [];
    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', notify: (m) => { notices.push(m); },
    });

    expect(r).toEqual({ dir: repo });
    expect(notices).toHaveLength(0);
  });
});

/**
 * 话题指令头 `/repo wt <目标> [分支]` 的 git 腿复用 `/tw` 的 force 路径：force 让失败即抛
 * （fail closed，设计 R9），branch 让目录命名走 createRepoWorktree 的显式分支规则。
 */
describe('maybeCreateDefaultWorktree with force + explicit branch (header /repo wt)', () => {
  it('explicit branch → <repo>-<branch suffix> sibling dir, notices creating→created', async () => {
    const repo = makeRepo('proj');
    const { mod } = await loadWithBot(repo, false);
    const notices: string[] = [];

    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force: true, branch: 'ci/temp_split', notify: (m) => { notices.push(m); },
    });

    expect(r.dir).toBe(join(tempRoot, 'proj-ci-temp_split'));
    expect(git(r.dir, 'branch', '--show-current')).toBe('ci/temp_split');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('正在');
    expect(notices[1]).toContain(r.dir);
  });

  it('no branch → auto-named wt/… worktree (semantic slug when latin text is available)', async () => {
    const repo = makeRepo('proj');
    const { mod } = await loadWithBot(repo, false);

    const r = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force: true, title: 'bun version check',
    });

    expect(r.dir).toMatch(/proj-wt/);
    expect(git(r.dir, 'branch', '--show-current')).toMatch(/^wt\//);
  });

  it('target dir already taken → throws (fail closed, no fallback to the base dir)', async () => {
    const repo = makeRepo('proj');
    const { mod } = await loadWithBot(repo, false);
    mkdirSync(join(tempRoot, 'proj-feat-taken'));
    const notices: string[] = [];

    await expect(mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force: true, branch: 'feat/taken', notify: (m) => { notices.push(m); },
    })).rejects.toThrow(/already exists/);
    // "creating…" then the raw error (force path notifies the error instead of a fallback line).
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('正在');
    expect(notices[1]).toMatch(/already exists/);
  });
});

/**
 * #4961 privacy: with hideLocalAddresses on, host-generated auto-worktree
 * notices posted to shared group/topic chats must never carry host absolute
 * paths or raw fs/git error text. The redaction decision is audience-aware:
 * group chats are always redacted; a private chat keeps raw diagnostics only
 * for a strict allowlist admin; the switch off preserves the old copy exactly.
 */
describe('worktree notice privacy decision (#4961)', () => {
  it('switch off → never redact, even for a group', async () => {
    await loadWithBot(tempRoot, true, { allowedUsers: ['ou_admin'] });
    expect(worktreeNoticeRedacted('app_wt', 'group', 'ou_any')).toBe(false);
    expect(worktreeNoticeRedacted('app_wt', 'p2p', 'ou_admin')).toBe(false);
  });

  it('switch on + group/topic chat → always redact, even when the operator is an admin', async () => {
    await loadWithBot(tempRoot, true, { hideLocalAddresses: true, allowedUsers: ['ou_admin'] });
    expect(worktreeNoticeRedacted('app_wt', 'group', 'ou_admin')).toBe(true);
    expect(worktreeNoticeRedacted('app_wt', 'group', undefined)).toBe(true);
  });

  it('switch on + private chat → raw only for a strict allowlist admin; redact otherwise', async () => {
    await loadWithBot(tempRoot, true, { hideLocalAddresses: true, allowedUsers: ['ou_admin'] });
    expect(worktreeNoticeRedacted('app_wt', 'p2p', 'ou_admin')).toBe(false);
    expect(worktreeNoticeRedacted('app_wt', 'p2p', 'ou_stranger')).toBe(true);
    expect(worktreeNoticeRedacted('app_wt', 'p2p', undefined)).toBe(true);
  });

  it('unknown audience fails closed (redact) when the switch is on', async () => {
    await loadWithBot(tempRoot, true, { hideLocalAddresses: true, allowedUsers: ['ou_admin'] });
    expect(worktreeNoticeRedacted('app_wt', undefined, 'ou_admin')).toBe(true);
  });
});

describe('worktree notice text scrubber (#4961)', () => {
  it('masks standard host roots and the workspace root while keeping non-path error text', async () => {
    await loadWithBot('/data00/worktrees/proj', true, { hideLocalAddresses: true });
    const out = scrubWorktreeNoticeText(
      'app_wt',
      'fatal: could not create /data00/worktrees/proj-wt-x and /root/.cache/x: Permission denied',
      '/data00/worktrees/proj',
    );
    expect(out).not.toContain('/data00/worktrees/proj-wt-x');
    expect(out).not.toContain('/root/.cache/x');
    expect(out).toContain('Permission denied');
  });

  it('backstops absolute paths under roots the finite policy list does not enumerate', async () => {
    await loadWithBot('/weirdroot/proj', true, { hideLocalAddresses: true });
    const out = scrubWorktreeNoticeText('app_wt', "cannot lock '/zz-custom-root/secret-wt/.git': denied", '/weirdroot/proj');
    expect(out).not.toContain('/zz-custom-root/secret-wt');
    expect(out).toContain('denied');
  });

  it('leaves remote https URLs and relative paths intact', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const out = scrubWorktreeNoticeText(
      'app_wt',
      'push failed for https://github.com/owner/repo.git (see .git/config)',
      '/data00/proj',
    );
    expect(out).toContain('https://github.com/owner/repo.git');
    expect(out).toContain('.git/config');
  });

  it('is a no-op when the switch is off', async () => {
    await loadWithBot('/data00/proj', true);
    const raw = 'path /data00/proj-wt-x leak';
    expect(scrubWorktreeNoticeText('app_wt', raw, '/data00/proj')).toBe(raw);
  });

  it('masks quoted paths containing spaces (the policy tokenizer truncates at whitespace)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const out = scrubWorktreeNoticeText('app_wt',
      "cannot lock '/data00/My Projects/secret-wt/.git': denied", '/data00/proj');
    expect(out).not.toContain('secret-wt');
    expect(out).not.toContain('My Projects');
    expect(out).toContain('denied');
  });

  it('masks empty-host scheme URLs (git:///abs/path) but keeps real remote URLs', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const local = scrubWorktreeNoticeText('app_wt', 'fatal: git:///data00/secret-wt/repo.git not found');
    expect(local).not.toContain('/data00/secret-wt');
    const remote = scrubWorktreeNoticeText('app_wt', 'push to https://github.com/owner/repo.git ok');
    expect(remote).toContain('https://github.com/owner/repo.git');
  });

  it('keeps /dev/null readable while masking a real adjacent path', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const out = scrubWorktreeNoticeText('app_wt', 'git ... 2>/dev/null failed at /zz-root/wt/x');
    expect(out).toContain('/dev/null');
    expect(out).not.toContain('/zz-root/wt/x');
  });

  it('replaces a known unquoted space-containing path whole via literalPaths (Kimi P2-1)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const secret = '/data00/Secret Team/private-project';
    const out = scrubWorktreeNoticeText(
      'app_wt',
      `工作目录已切换到 ${secret}，下次恢复。`,
      undefined,
      'zh',
      [secret],
    );
    expect(out).not.toContain('Secret Team');
    expect(out).not.toContain('private-project');
    expect(out).not.toMatch(/Team\/private-project/);
    expect(out).toContain('【内部文件】');
  });

  it('does not let a short literal path corrupt a longer sibling path (prefix boundary)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const out = scrubWorktreeNoticeText(
      'app_wt',
      'base /data00/repo ok; sibling /data00/repo-wt-x bad; dot /data00/repo.old too',
      undefined,
      'zh',
      ['/data00/repo'],
    );
    expect(out).not.toContain('/data00/repo-wt-x');
    expect(out).not.toContain('repo-wt-x');
    expect(out).not.toContain('repo.old');
    // The exact base value is still masked.
    expect(out).not.toContain('base /data00/repo');
  });

  it('preserves single-segment slash-command examples in instructional prose (Kimi P2-2)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const opening = '在本话题发送 `/repo <路径|项目名>` 选一个目录';
    const restart = '也可以用 `/cd <路径>` 换目录';
    expect(scrubWorktreeNoticeText('app_wt', opening)).toBe(opening);
    expect(scrubWorktreeNoticeText('app_wt', restart)).toBe(restart);
    // Lifecycle aliases are commands too.
    expect(scrubWorktreeNoticeText('app_wt', '用 /tw 显式创建')).toBe('用 /tw 显式创建');
    // A real multi-segment path is still backstopped even without literalPaths.
    const out = scrubWorktreeNoticeText('app_wt', 'see /zz-custom-root/wt/.git now');
    expect(out).not.toContain('/zz-custom-root/wt/.git');
  });

  it('masks a one-segment generated target while protecting the /repo command token (Kimi R2 P2-2)', async () => {
    await loadWithBot('/repo', true, { hideLocalAddresses: true });
    // `/repo-wt-1` is a generated one-segment path at the filesystem root and
    // must be masked even though it starts with the protected command `/repo`.
    const pathOut = scrubWorktreeNoticeText('app_wt', 'worktree created: `/repo-wt-1` branch wt/1');
    expect(pathOut).not.toContain('/repo-wt-1');
    expect(pathOut).toContain('【内部文件】');
    // The bare command example is preserved (boundary: `-` continues the name).
    expect(scrubWorktreeNoticeText('app_wt', '发送 `/repo <路径|项目名>`')).toContain('/repo <路径|项目名>');
  });

  it('does not protect a command prefix followed by @ or Unicode path chars (Kimi R3 P2-2)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    expect(scrubWorktreeNoticeText('app_wt', 'see /repo@x now')).not.toContain('/repo@x');
    expect(scrubWorktreeNoticeText('app_wt', 'see /repo中文 dir')).not.toContain('/repo中文');
    expect(scrubWorktreeNoticeText('app_wt', 'see /repo+backup')).not.toContain('/repo+backup');
    // A real command token followed by whitespace/argument still survives.
    expect(scrubWorktreeNoticeText('app_wt', 'run /repo now')).toBe('run /repo now');
    expect(scrubWorktreeNoticeText('app_wt', '`/cd <路径>`')).toContain('/cd <路径>');
  });

  it('fails closed on every punctuation continuation of a command-like path (Kimi R4)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    for (const tail of ['!backup', '=old', '$bak', '%old', '&old', ';x', ':y', '.old', '-wt', '_x']) {
      const token = `/repo${tail}`;
      const out = scrubWorktreeNoticeText('app_wt', `see ${token} now`);
      expect(out, token).not.toContain(token);
    }
    // Genuine command examples (space / end / hard delimiter) are preserved.
    expect(scrubWorktreeNoticeText('app_wt', '发送 `/repo <路径|项目名>`')).toContain('/repo <路径|项目名>');
    expect(scrubWorktreeNoticeText('app_wt', '用 /cd 切换')).toContain('/cd');
  });

  it('redacts every path attached to a multi-path WorktreePathError (Kimi R3 P2-1)', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    const root = '/data00/Secret Root';
    const target = '/data00/Secret Root/Target Dir';
    const err = new worktrees.WorktreePathError(
      `worktreeRoot is unavailable: ${root}. Restore the directory before retrying ${target}`,
      [root, target],
    );
    const paths = attachedWorktreePaths(err);
    expect(paths).toEqual([root, target]);
    const out = scrubWorktreeNoticeText('app_wt', err.message, undefined, 'zh', paths);
    expect(out).not.toContain('Secret Root');
    expect(out).not.toContain('Target Dir');
  });
});

describe('scrubWorktreeCardForAudience (#4961)', () => {
  it('masks path prose in a closed-session-shaped card but preserves action values/buttons', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true, allowedUsers: ['ou_admin'] });
    const card = JSON.stringify({
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: '会话已关闭' } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: '📁 工作目录：`/data00/secret-wt-abc`' } },
        { tag: 'action', actions: [{
          tag: 'button', text: { tag: 'plain_text', content: '恢复' },
          value: { action: 'resume', cwd: '/data00/secret-wt-abc' },
        }] },
      ],
    });
    const outGroup = scrubWorktreeCardForAudience('app_wt', 'group', 'ou_admin', card);
    // The RENDERED path row is masked...
    expect(outGroup).not.toContain('工作目录：`/data00/secret-wt-abc`');
    expect(outGroup).toContain('工作目录：`【内部文件】`');
    // ...while the opaque callback value (never rendered) is preserved so the
    // resume action still works.
    expect(outGroup).toContain('"cwd":"/data00/secret-wt-abc"');
    // Admin private chat keeps the raw card.
    const outP2pAdmin = scrubWorktreeCardForAudience('app_wt', 'p2p', 'ou_admin', card);
    expect(outP2pAdmin).toBe(card);
  });

  it('returns non-JSON input as scrubbed text instead of throwing', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true });
    expect(scrubWorktreeCardForAudience('app_wt', 'group', 'ou_x', '/data00/wt text')).not.toContain('/data00/wt');
  });

  it('masks a space-containing path whole in card prose while keeping opaque callback values', async () => {
    await loadWithBot('/data00/proj', true, { hideLocalAddresses: true, allowedUsers: ['ou_admin'] });
    const secret = '/data00/Secret Team/card-wt';
    const card = JSON.stringify({
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: `会话的工作目录已不存在：**${secret}**` } },
        { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '恢复' }, value: { action: 'resume', cwd: secret } }] },
      ],
    });
    const out = scrubWorktreeCardForAudience('app_wt', 'group', 'ou_admin', card, secret);
    const parsed = JSON.parse(out);
    // The rendered markdown prose is masked whole (no space-path tail)...
    const prose = parsed.elements[0].text.content as string;
    expect(prose).toContain('【内部文件】');
    expect(prose).not.toContain('Secret Team');
    expect(prose).not.toContain('card-wt');
    // ...while the opaque callback cwd stays byte-identical so the action works.
    expect(parsed.elements[1].actions[0].value.cwd).toBe(secret);
  });
});

describe('maybeCreateDefaultWorktree privacy copy (#4961)', () => {
  it('group success: branch+base-only copy without the worktree/base absolute paths', async () => {
    const repo = makeRepo('priv-success');
    await loadWithBot(repo, true, { hideLocalAddresses: true });
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: true, notify: m => notices.push(m),
    });
    expect(notices).toHaveLength(2);
    const created = notices[1]!;
    const branch = git(result.dir, 'branch', '--show-current');
    expect(created).not.toContain(repo);
    expect(created).not.toContain(result.dir);
    expect(created).toContain(branch);
    expect(created).toMatch(/分支 `[^`]+`/);
    expect(created).toMatch(/基于 `[^`]+`/);
    // The redacted copy must NOT be the raw template that interpolates the path.
    expect(created).not.toContain('`' + result.dir + '`');
  });

  it('admin-private success keeps the raw path when redaction is not requested', async () => {
    const repo = makeRepo('priv-admin-raw');
    await loadWithBot(repo, true, { hideLocalAddresses: true, allowedUsers: ['ou_admin'] });
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: false, notify: m => notices.push(m),
    });
    expect(notices[1]).toContain(result.dir);
  });

  it('group fallback after a path-bearing create error hides dir and error paths but keeps the reason', async () => {
    const repo = makeRepo('priv-fallback');
    await loadWithBot(repo, true, { hideLocalAddresses: true });
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(
      new Error('fatal: cannot create /zz-secret-root/priv-fallback-wt: Permission denied'),
    );
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: true, notify: m => notices.push(m),
    });
    expect(result.dir).toBe(repo);
    const fallback = notices.find(n => n.includes('回退'))!;
    expect(fallback).toBeTruthy();
    expect(fallback).not.toContain(repo);
    expect(fallback).not.toContain('/zz-secret-root/priv-fallback-wt');
    expect(fallback).toContain('Permission denied');
  });

  it('group fallback masks a space-containing generated target attached to the error (Kimi R2 P2-1)', async () => {
    const repo = makeRepo('priv-space-target');
    await loadWithBot(repo, true, { hideLocalAddresses: true });
    const wtPath = '/data00/Secret Team/proj-feat-taken';
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(
      new worktrees.WorktreePathError(`worktree target already exists: ${wtPath}`, wtPath),
    );
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: true, notify: m => notices.push(m),
    });
    expect(result.dir).toBe(repo);
    const fallback = notices.find(n => n.includes('回退'))!;
    expect(fallback).toBeTruthy();
    expect(fallback).not.toContain('Secret Team');
    expect(fallback).not.toContain('proj-feat-taken');
    expect(fallback).not.toMatch(/Team\/proj/);
  });

  it('masks every attached root+target path in the worktreeRoot error fallback (Kimi R3 P2-1)', async () => {
    const repo = makeRepo('priv-root-error');
    await loadWithBot(repo, true, { hideLocalAddresses: true });
    const root = '/data00/Secret Root';
    const target = '/data00/Secret Root/Target Dir';
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(
      new worktrees.WorktreePathError(
        `worktreeRoot is unavailable: ${root}. Restore the directory before retrying ${target}`,
        [root, target],
      ),
    );
    const notices: string[] = [];
    await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: true, notify: m => notices.push(m),
    });
    const fallback = notices.find(n => n.includes('回退'))!;
    expect(fallback).toBeTruthy();
    expect(fallback).not.toContain('Secret Root');
    expect(fallback).not.toContain('Target Dir');
  });

  it('group non-git fallback omits the base directory', async () => {
    const plain = join(tempRoot, 'priv-nongit');
    mkdirSync(plain);
    await loadWithBot(plain, true, { hideLocalAddresses: true });
    const notices: string[] = [];
    const result = await mod.maybeCreateDefaultWorktree('app_wt', plain, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: true, notify: m => notices.push(m),
    });
    expect(result.dir).toBe(plain);
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain(plain);
  });

  it('forced creation error: the chat notice is scrubbed but the thrown error stays raw for logs/callers', async () => {
    const repo = makeRepo('priv-force-error');
    await loadWithBot(repo, false, { hideLocalAddresses: true });
    const rawError = new Error('git failed at /zz-secret-root/force-wt: boom');
    vi.spyOn(worktrees, 'createRepoWorktree').mockRejectedValueOnce(rawError);
    const notices: string[] = [];
    const caught = await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', force: true, redactPaths: true, notify: m => notices.push(m),
    }).catch(e => e);
    expect(caught).toBe(rawError); // raw error retained for server logs / card-handler
    const errorNotice = notices[notices.length - 1]!;
    expect(errorNotice).not.toContain('/zz-secret-root/force-wt');
    expect(errorNotice).toContain('boom');
  });

  it('riff push-failed error with a local path is scrubbed for the group', async () => {
    const repo = makeRepo('priv-riff-push');
    await loadWithBot(repo, true, { cliId: 'riff', hideLocalAddresses: true });
    vi.spyOn(worktrees, 'pushWorktreeBranch').mockRejectedValueOnce(
      new Error('ssh: Could not resolve /zz-secret-root/ssh-key path'),
    );
    const notices: string[] = [];
    await mod.maybeCreateDefaultWorktree('app_wt', repo, {
      isBotDefaultDir: true, locale: 'zh', redactPaths: true, notify: m => notices.push(m),
    });
    const pushNotice = notices.find(n => n.includes('推送远端失败'))!;
    expect(pushNotice).toBeTruthy();
    expect(pushNotice).not.toContain('/zz-secret-root/ssh-key');
  });
});
