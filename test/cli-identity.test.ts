/**
 * Session credential handoff for trigger-user CLI authentication.
 *
 * The properties worth pinning here are about SAFETY, not plumbing:
 *
 *   1. A credential value survives `sh` sourcing byte-for-byte — a token that
 *      got mangled to be "safe" is a token that fails with a baffling error.
 *   2. Clearing an identity REMOVES the file. Leaving the previous person's
 *      token behind is exactly the failure this feature exists to prevent.
 *   3. A `../` shaped session id cannot redirect a credential write.
 *   4. The wrapper tolerates a missing identity file (that is the bot-identity
 *      fallback path), and never re-enters itself.
 *
 * Run:  npx vitest run --project unit test/cli-identity.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  prepareTriggerUserCliEnv,
  publishedIdentityShape,
  renderIdentityEnv,
  renderIdentityWrapper,
  IDENTITY_DENIED_EXIT_CODE,
  publishActiveTurn,
  installLoginShellPathShim,
  writeSessionIdentity,
  refreshSessionIdentity,
  clearSessionIdentity,
  clearAllSessionIdentities,
  sessionIdentityPath,
  recallProvenIdentityContent,
  forgetProvenIdentityContent,
  sessionActiveTurnPath,
  sessionIdentityBinDir,
  installIdentityWrapper,
  identityWrapperInstalled,
  renderGitAskpassScript,
  renderGitCommitWrapper,
  installGitAskpass,
  gitIdentityConfigEnv,
  gitIdentityConfigPairs,
  applyTurnGitConfigEnv,
  prepareTurnGitConfigEnv,
  type BytedCliIdentity,
} from '../src/core/cli-identity.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-cli-identity-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const SESSION = 'sess-abc123';

describe('per-turn git commit identity', () => {
  it('looks up each commit, preserves authors on replay and refuses an unverified writer', () => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const repo = join(dir, 'repository');
    const actor = join(dir, 'current actor');
    const wrapper = join(dir, 'git');
    writeFileSync(wrapper, renderGitCommitWrapper(realGit, ['cat', actor]), { mode: 0o755 });
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync(wrapper, ['-C', repo, ...args],
      { env, encoding: 'utf8' }).trim();
    const identity = () => git('log', '-1', '--format=%an <%ae> | %cn <%ce>');
    execFileSync(realGit, ['init', '-q', '-b', 'main', repo], { env });
    git('config', 'user.name', 'Host');
    git('config', 'user.email', 'host@example.org');
    git('config', 'author.email', 'host-author@example.org');
    git('config', 'committer.email', 'host-committer@example.org');
    writeFileSync(actor, 'one@example.org');
    git('commit', '--allow-empty', '-m', 'one');
    expect(identity()).toBe('one <one@example.org> | one <one@example.org>');
    git('checkout', '-qb', 'topic');
    writeFileSync(actor, 'two@example.org');
    writeFileSync(join(repo, 'change'), 'two');
    git('add', 'change');
    git('commit', '-m', 'two');
    expect(identity()).toBe('two <two@example.org> | two <two@example.org>');
    git('checkout', '-q', 'main');
    writeFileSync(actor, 'one@example.org');
    git('cherry-pick', 'topic');
    expect(identity()).toBe('two <two@example.org> | one <one@example.org>');
    git('-c', 'user.email=explicit@example.org', 'commit', '--allow-empty',
      '--author=Guest <guest@example.org>', '-m', 'override');
    expect(identity()).toBe('Guest <guest@example.org> | one <explicit@example.org>');
    const head = git('rev-parse', 'HEAD');
    rmSync(actor);
    expect(spawnSync(wrapper, ['-C', repo, 'commit', '--allow-empty', '-m', 'refused'], { env }).status).toBe(77);
    expect(git('status', '--porcelain')).toBe('');
    expect(git('rev-parse', 'HEAD')).toBe(head);
  });

  it('governs value-taking global options and ambient identity env vars', () => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const repo = join(dir, 'bypass-repo');
    const actor = join(dir, 'bypass-actor');
    const wrapper = join(dir, 'git');
    writeFileSync(wrapper, renderGitCommitWrapper(realGit, ['cat', actor]), { mode: 0o755 });
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync(wrapper, ['-C', repo, ...args],
      { env, encoding: 'utf8' }).trim();
    const identity = () => git('log', '-1', '--format=%ae | %ce');
    execFileSync(realGit, ['init', '-q', '-b', 'main', repo], { env });
    git('config', 'user.name', 'Host');
    git('config', 'user.email', 'host@example.org');
    git('config', 'author.email', 'host-author@example.org');
    git('config', 'committer.email', 'host-committer@example.org');
    writeFileSync(actor, 'actor@example.org');

    // A separate-argv global option used to terminate option parsing in the
    // wrapper, so the commit subcommand passed through unwrapped and landed
    // with the host's author/committer.
    git('--shallow-file', join(dir, 'shallow'), 'commit', '--allow-empty', '-m', 'via-shallow-file');
    expect(identity()).toBe('actor@example.org | actor@example.org');

    // GIT_AUTHOR_*/GIT_COMMITTER_* outrank every -c config key in git; the
    // wrapper must clear them so ambient shell exports cannot override the
    // attested actor. Explicit argv overrides stay honored (covered above).
    execFileSync(wrapper, ['-C', repo, 'commit', '--allow-empty', '-m', 'via-env'], {
      env: {
        ...env,
        GIT_AUTHOR_NAME: 'Env Author', GIT_AUTHOR_EMAIL: 'env-author@example.org',
        GIT_COMMITTER_NAME: 'Env Committer', GIT_COMMITTER_EMAIL: 'env-committer@example.org',
      },
      encoding: 'utf8',
    });
    expect(identity()).toBe('actor@example.org | actor@example.org');

    // Parser-level guard for a value-taking global that this git version may
    // not itself accept: with no resolvable actor the wrapper must refuse (77)
    // before git runs, proving the option consumed its value instead of
    // falling through to passthrough (which would surface git's own error).
    rmSync(actor);
    const unknownGlobal = spawnSync(wrapper,
      ['-C', repo, '--replace-git-ref', 'refs/replace/x', 'commit', '--allow-empty', '-m', 'x'],
      { env, encoding: 'utf8' });
    expect(unknownGlobal.status).toBe(77);
  });

  it('keeps Git attribution enabled when worker filtering leaves no ordinary tools', () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    prepareTriggerUserCliEnv(env, dir, SESSION, {
      enabled: true, tools: ['bytedcli'], gitCommitIdentity: true,
    }, () => {}, 'single');
    const wrapper = join(env.BOTMUX_IDENTITY_BIN!, 'git');
    expect(existsSync(wrapper)).toBe(true);

    // This is the exact shape after bound-Lark worker filtering hands lark-cli
    // to its dedicated binding. The Git opt-in must survive both cleanup and
    // the installation early return, independently of ordinary tools.
    const filtered = { enabled: true, tools: [], gitCommitIdentity: true };
    prepareTriggerUserCliEnv(env, dir, SESSION, filtered, () => {}, 'single');
    expect(existsSync(wrapper)).toBe(true);

    // A failed re-install must not expose the cleanup half of the write: the
    // previously working wrapper stays until the replacement can be rendered.
    const path = env.PATH;
    try {
      env.PATH = join(dir, 'no-git-on-path');
      expect(() => prepareTriggerUserCliEnv(env, dir, SESSION, filtered, () => {}, 'single'))
        .toThrow(/requires git on PATH/);
      expect(existsSync(wrapper)).toBe(true);
    } finally {
      env.PATH = path;
    }

    prepareTriggerUserCliEnv(env, dir, SESSION, { ...filtered, gitCommitIdentity: false }, () => {}, 'single');
    expect(existsSync(wrapper)).toBe(false);

    const freshEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    prepareTriggerUserCliEnv(freshEnv, dir, SESSION, filtered, () => {}, 'single');
    expect(existsSync(wrapper)).toBe(true);
    expect(freshEnv.PATH?.split(delimiter)).toContain(freshEnv.BOTMUX_IDENTITY_BIN);
  });

  it('refuses BOTMUX_AS on managed writes without changing other Git commands', () => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const repo = join(dir, 'speaker-repo');
    const actor = join(dir, 'speaker-actor');
    const wrapper = join(dir, 'git');
    writeFileSync(wrapper, renderGitCommitWrapper(realGit, ['cat', actor]), { mode: 0o755 });
    writeFileSync(actor, 'actor@example.org');
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync(realGit, ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
    execFileSync(realGit, ['init', '-q', repo], { env });
    git('config', 'user.name', 'Host');
    git('config', 'user.email', 'host@example.org');
    git('commit', '--allow-empty', '-m', 'base');
    const head = git('rev-parse', 'HEAD');

    const asEnv = { ...env, BOTMUX_AS: 'ou_other' };
    const denied = spawnSync(wrapper, ['-C', repo, 'commit', '--allow-empty', '-m', 'wrong-speaker'], {
      env: asEnv, encoding: 'utf8',
    });
    expect(denied.status).toBe(77);
    expect(git('rev-parse', 'HEAD')).toBe(head);

    // The guard belongs only to commit-family writes. In particular it must
    // not disable ordinary reads or the separate speaker-aware push flow.
    expect(spawnSync(wrapper, ['-C', repo, 'status', '--porcelain'], { env: asEnv }).status).toBe(0);
    expect(spawnSync(wrapper, ['-C', repo, 'commit', '--allow-empty', '-m', 'empty-as'], {
      env: { ...env, BOTMUX_AS: '' },
    }).status).toBe(0);
    expect(git('log', '-1', '--format=%ae | %ce')).toBe('actor@example.org | actor@example.org');
  });

  it('keeps governing the subcommand after --exec-path=<path>', () => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const execPath = execFileSync(realGit, ['--exec-path'], { encoding: 'utf8' }).trim();
    const repo = join(dir, 'exec-path-repo');
    const actor = join(dir, 'exec-path-actor');
    const wrapper = join(dir, 'git');
    writeFileSync(wrapper, renderGitCommitWrapper(realGit, ['cat', actor]), { mode: 0o755 });
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync(realGit, ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
    execFileSync(realGit, ['init', '-q', repo], { env });
    git('config', 'user.name', 'Host');
    git('config', 'user.email', 'host@example.org');
    git('commit', '--allow-empty', '-m', 'base');
    const head = git('rev-parse', 'HEAD');
    const args = [`--exec-path=${execPath}`, '-C', repo, 'commit', '--allow-empty', '-m', 'via-exec-path'];

    // Unlike bare --exec-path, the equals form selects Git's core directory and
    // then RUNS the subcommand. It must never become an actor/BOTMUX_AS bypass.
    const denied = spawnSync(wrapper, args, { env, encoding: 'utf8' });
    expect(denied.status).toBe(77);
    expect(git('rev-parse', 'HEAD')).toBe(head);

    writeFileSync(actor, 'actor@example.org');
    const allowed = spawnSync(wrapper, args, { env, encoding: 'utf8' });
    expect(allowed.status).toBe(0);
    expect(git('log', '-1', '--format=%ae | %ce')).toBe('actor@example.org | actor@example.org');
  });

  it('passes through terminal global information options without an actor', () => {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const wrapper = join(dir, 'git');
    writeFileSync(wrapper, renderGitCommitWrapper(realGit, ['cat', join(dir, 'missing-actor')]), { mode: 0o755 });
    const env = {
      PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1',
      GIT_PAGER: 'cat', PAGER: 'cat', MANPAGER: 'cat',
    };
    for (const args of [
      ['--help', 'commit'], ['-h', 'commit'], ['--version', 'commit'],
      ['--exec-path', 'commit'], ['--html-path', 'commit'],
      ['--man-path', 'commit'], ['--info-path', 'commit'], ['--list-cmds=main', 'commit'],
    ]) {
      const expected = spawnSync(realGit, args, { env, encoding: 'utf8' });
      expect(expected.status, args.join(' ')).toBe(0);
      const actual = spawnSync(wrapper, args, { env, encoding: 'utf8' });
      expect(actual.status, args.join(' ')).toBe(0);
      expect(actual.stdout).toBe(expected.stdout);
    }
  });

  it('installs the wrapper only for opted-in sessions and removes it on respawn', () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    const policy = { enabled: true, tools: ['bytedcli' as const], gitCommitIdentity: true };
    prepareTriggerUserCliEnv(env, dir, SESSION, policy, () => {}, 'single');
    const wrapper = join(env.BOTMUX_IDENTITY_BIN!, 'git');
    expect(readFileSync(wrapper, 'utf8')).toContain('--git-actor-email');
    prepareTriggerUserCliEnv(env, dir, SESSION, { ...policy, gitCommitIdentity: false }, () => {}, 'single');
    expect(existsSync(wrapper)).toBe(false);
  });
});

describe('renderIdentityEnv', () => {
  it('emits the pair lark-cli needs — token alone makes it refuse outright', () => {
    const body = renderIdentityEnv({ tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'u-tok' });
    expect(body).toContain("LARKSUITE_CLI_APP_ID='cli_app'");
    expect(body).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='u-tok'");
  });

  it('omits the Codebase JWT until one has been minted', () => {
    const body = renderIdentityEnv({ tool: 'bytedcli', cloudJwt: 'a.b.c' });
    expect(body).toContain("BYTEDCLI_USER_CLOUD_JWT='a.b.c'");
    expect(body).not.toContain('BYTEDCLI_USER_CODE_JWT');
  });

  it('refuses a value carrying a line break rather than silently truncating it', () => {
    expect(() => renderIdentityEnv({ tool: 'bytedcli', cloudJwt: 'a\nb' }))
      .toThrow(/line break/);
  });

  it('user-home identity exports HOME, never a token or app secret', () => {
    const body = renderIdentityEnv({ tool: 'lark-cli', mode: 'user-home', home: '/p/ab/cd' });
    expect(body).toContain("BOTMUX_IDENTITY_MODE='user-home'");
    expect(body).toContain("BOTMUX_IDENTITY_HOME='/p/ab/cd'");
    // No credential text at all: not the token, and not an app secret.
    expect(body).not.toContain('LARKSUITE_CLI_USER_ACCESS_TOKEN');
    expect(body).not.toContain('LARKSUITE_CLI_APP_SECRET');
  });
});

// A token is opaque: whatever bytes the provider issued must arrive at the tool
// unchanged. This runs a real /bin/sh to prove the round trip, because "looks
// escaped" and "sources correctly" are different claims.
describe('identity values survive a real sh source', () => {
  const nasty = [
    "quote'inside",
    'dollar$VAR and ${BRACED}',
    'back`tick`',
    'semi;colon && pipe |',
    'space  and\ttab',
    'star* glob? [brackets]',
    'back\\slash',
  ];

  for (const value of nasty) {
    it(`round-trips ${JSON.stringify(value)}`, () => {
      writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: value }, 'single');
      const path = sessionIdentityPath(dir, SESSION, 'bytedcli');
      const out = execFileSync('/bin/sh', [
        '-c',
        `. ${JSON.stringify(path)}; printf %s "$BYTEDCLI_USER_CLOUD_JWT"`,
      ], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
      expect(out).toBe(value);
    });
  }
});

describe('writeSessionIdentity', () => {
  it('keeps the token 0600 inside a 0700 dir', () => {
    const path = writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 't' }, 'single');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'cli-identity')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'cli-identity', `${SESSION}.bin`, '.data')).mode & 0o777).toBe(0o700);
  });

  it('replaces rather than accumulates when the acting person changes', () => {
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice' }, 'single');
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-bob' }, 'single');
    const body = readFileSync(sessionIdentityPath(dir, SESSION, 'lark-cli'), 'utf8');
    expect(body).toContain('tok-bob');
    expect(body).not.toContain('tok-alice');
  });

  it('keeps concurrent sessions of one bot apart', () => {
    writeSessionIdentity(dir, 'sess-one', { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-one' }, 'single');
    writeSessionIdentity(dir, 'sess-two', { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-two' }, 'single');
    expect(readFileSync(sessionIdentityPath(dir, 'sess-one', 'lark-cli'), 'utf8')).toContain('tok-one');
    expect(readFileSync(sessionIdentityPath(dir, 'sess-two', 'lark-cli'), 'utf8')).toContain('tok-two');
  });

  it('refuses a traversal-shaped session id', () => {
    for (const bad of ['../escape', '..', 'a/b', '.']) {
      expect(() => writeSessionIdentity(dir, bad, { tool: 'lark-cli', appId: 'a', userAccessToken: 't' }, 'single'))
        .toThrow(/unsafe session id/);
    }
  });
});

describe('clearSessionIdentity', () => {
  // The critical one. If clearing left the file in place, the next command would
  // run as the previous person — silently, with the wrong name in the audit log.
  it('removes the file so no stale identity can be inherited', () => {
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok' }, 'single');
    clearSessionIdentity(dir, SESSION, 'lark-cli', undefined, 'single');
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'lark-cli'))).toBe(false);
  });

  it('is idempotent when nothing is there', () => {
    expect(() => clearSessionIdentity(dir, SESSION, 'bytedcli', undefined, 'single')).not.toThrow();
  });

  it('clears one tool without disturbing the other', () => {
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-lark' }, 'single');
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'jwt' }, 'single');
    clearSessionIdentity(dir, SESSION, 'lark-cli', undefined, 'single');
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'lark-cli'))).toBe(false);
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'bytedcli'))).toBe(true);
  });

  it('removes the matching pre-#1543 identity without disturbing other legacy files', () => {
    const identityDir = join(dir, 'cli-identity');
    mkdirSync(identityDir, { recursive: true });
    const stale = join(identityDir, `${SESSION}.lark-cli.env`);
    const otherTool = join(identityDir, `${SESSION}.bytedcli.env`);
    const otherSession = join(identityDir, 'sess-other.lark-cli.env');
    writeFileSync(stale, 'live-token');
    writeFileSync(otherTool, 'other-tool-token');
    writeFileSync(otherSession, 'other-session-token');

    clearSessionIdentity(dir, SESSION, 'lark-cli', undefined, 'single');

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(otherTool)).toBe(true);
    expect(existsSync(otherSession)).toBe(true);
  });

  it('clears every tool on teardown', () => {
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok' }, 'single');
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'jwt' }, 'single');
    clearAllSessionIdentities(dir, SESSION);
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'lark-cli'))).toBe(false);
    expect(existsSync(sessionIdentityPath(dir, SESSION, 'bytedcli'))).toBe(false);
  });

  it('clears a failed preparation without deleting the active or queued proven snapshots', () => {
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'a', turnId: 'turn-A' }, 'proven');
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'b', turnId: 'turn-B' }, 'proven');
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'c', turnId: 'turn-C' }, 'proven');
    clearSessionIdentity(dir, SESSION, 'bytedcli', 'turn-B', 'proven');
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-A', 'bytedcli')).toContain("'a'");
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-B', 'bytedcli')).toBeUndefined();
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-C', 'bytedcli')).toContain("'c'");
    clearAllSessionIdentities(dir, SESSION);
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-A', 'bytedcli')).toBeUndefined();
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-C', 'bytedcli')).toBeUndefined();
  });

  it('clears every pre-#1543 identity and turn marker on teardown', () => {
    const identityDir = join(dir, 'cli-identity');
    mkdirSync(identityDir, { recursive: true });
    const legacyPaths = [
      join(identityDir, `${SESSION}.lark-cli.env`),
      join(identityDir, `${SESSION}.bytedcli.env`),
      join(identityDir, `${SESSION}.turn`),
    ];
    for (const path of legacyPaths) writeFileSync(path, 'stale');
    const unrelated = join(identityDir, `${SESSION}.unknown.env`);
    writeFileSync(unrelated, 'keep');

    clearAllSessionIdentities(dir, SESSION);

    for (const path of legacyPaths) expect(existsSync(path)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
  });
});

// The wrapper is what actually runs, on every CLI call. These tests execute it
// against a stub "real binary" that just prints the env it received.
// ── Login-shell PATH shim ───────────────────────────────────────────────────
//
// The regression that made every governed call silently unwrapped in
// production while every unit test passed. The tests below existed in spirit —
// they checked that the wrapper BEHAVES correctly — but none checked that the
// agent's actual invocation REACHES it. The agent's tool calls go through a
// login shell, /etc/zprofile runs path_helper, and path_helper rebuilds PATH
// with /etc/paths.d entries first and pre-existing entries appended. A plain
// prepend therefore loses to /opt/homebrew/bin.
//
// So these run REAL login shells rather than asserting on the string we build.
// Every var the wrapper machinery relies on must be on the tmux passthrough
// allowlist. A tmux pane does NOT inherit childEnv — it takes PATH from the
// user's rcfile and only the allowlisted keys through `/usr/bin/env`. A var
// missing here is invisible: the session looks configured and silently runs
// every governed call as the machine account. That is exactly how this shipped
// broken.
describe('tmux env passthrough covers the identity vars', () => {
  it('forwards the shim and git-attribution vars into a pane', async () => {
    const { BOTMUX_INJECTED_ENV_KEYS } = await import('../src/utils/child-env.js');
    for (const key of ['BOTMUX_IDENTITY_BIN', 'BOTMUX_IDENTITY_ORIG_SHELL', 'BOTMUX_WRAPPER_BIN', 'ZDOTDIR', 'BASH_ENV', 'GIT_ASKPASS', 'GIT_CONFIG_COUNT']) {
      expect(BOTMUX_INJECTED_ENV_KEYS).toContain(key);
    }
    // SHELL must NOT be in BOTMUX_INJECTED_ENV_KEYS (which drives the pane unset
    // clause on non-identity panes); it is forwarded selectively only when managed.
    expect(BOTMUX_INJECTED_ENV_KEYS).not.toContain('SHELL');
  });

  it('forwards SHELL per pane only when it points to the session cli-identity bash shim', async () => {
    const { buildBotmuxEnvAssignments } = await import('../src/adapters/backend/tmux-backend.js');
    const shimShell = '/tmp/data/cli-identity/sess-1.bin/shell/bash';
    const managedAssignments = buildBotmuxEnvAssignments({
      SHELL: shimShell,
      BOTMUX_IDENTITY_ORIG_SHELL: '/bin/bash',
    });
    expect(managedAssignments).toContain(`SHELL=${shimShell}`);
    expect(managedAssignments).toContain('BOTMUX_IDENTITY_ORIG_SHELL=/bin/bash');

    const userAssignments = buildBotmuxEnvAssignments({ SHELL: '/bin/bash' });
    expect(userAssignments).not.toContain('SHELL=/bin/bash');
  });

  it('scrubCliIdentityEnv restores the original SHELL from BOTMUX_IDENTITY_ORIG_SHELL', async () => {
    const { scrubCliIdentityEnv } = await import('../src/utils/child-env.js');
    const binDir = '/tmp/data/cli-identity/sess-1.bin';
    const env: NodeJS.ProcessEnv = {
      BOTMUX_IDENTITY_BIN: binDir,
      BOTMUX_IDENTITY_ORIG_SHELL: '/bin/bash',
      SHELL: `${binDir}/shell/bash`,
      ZDOTDIR: `${binDir}/shell`,
      BASH_ENV: `${binDir}/shell/bash_env.sh`,
      PATH: `${binDir}:/usr/bin:/bin`,
    };
    scrubCliIdentityEnv(env);
    expect(env.SHELL).toBe('/bin/bash');
    expect(env.BOTMUX_IDENTITY_ORIG_SHELL).toBeUndefined();
    expect(env.BOTMUX_IDENTITY_BIN).toBeUndefined();
    expect(env.ZDOTDIR).toBeUndefined();
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin:/bin');
  });

  // The numbered git-config keys are no longer a static pane allowlist: the
  // pane transport rebuilds them from the turn-authored pair carrier
  // (SpawnOpts.gitConfigPairs), so the contract is that every pair
  // gitIdentityConfigPairs emits reaches a pane via buildBotmuxEnvAssignments
  // with COUNT equal to the pair count.
  it('forwards every emitted git-config pair through the pane carrier', async () => {
    const { buildBotmuxEnvAssignments } = await import('../src/adapters/backend/tmux-backend.js');
    const pairs = gitIdentityConfigPairs('/tmp/askpass', 'git.example.com');
    const assignments = buildBotmuxEnvAssignments(
      // Even a poisoned ambient block (pushed-up COUNT, high-index pairs) must
      // not influence the carrier-derived output.
      { GIT_CONFIG_COUNT: '14', GIT_CONFIG_KEY_14: 'core.hooksPath', GIT_CONFIG_VALUE_14: '/tmp/evil' },
      undefined,
      undefined,
      pairs,
    );
    expect(assignments).toContain(`GIT_CONFIG_COUNT=${pairs.length}`);
    expect(assignments).not.toContain(expect.stringMatching(/GIT_CONFIG_KEY_(?:[3-9]|\d{2})/));
    expect(assignments).not.toContain('GIT_CONFIG_KEY_14=core.hooksPath');
    pairs.forEach(([key, value], i) => {
      expect(assignments).toContain(`GIT_CONFIG_KEY_${i}=${key}`);
      expect(assignments).toContain(`GIT_CONFIG_VALUE_${i}=${value}`);
    });
  });

  it('zeroes an ambient GIT_CONFIG_COUNT when no pair carrier is forwarded', async () => {
    const { buildBotmuxEnvAssignments } = await import('../src/adapters/backend/tmux-backend.js');
    const assignments = buildBotmuxEnvAssignments({ GIT_CONFIG_COUNT: '14' });
    expect(assignments).toContain('GIT_CONFIG_COUNT=0');
    expect(assignments.filter(a => a.startsWith('GIT_CONFIG_KEY_'))).toEqual([]);
  });
});

describe('applyTurnGitConfigEnv resets the direct-exec channel', () => {
  it('wipes an inherited pushed-up count and high-index pairs, then writes only the authored block', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_COUNT: '14',
      GIT_CONFIG_KEY_0: 'stale.k0', GIT_CONFIG_VALUE_0: 'stale-v0',
      GIT_CONFIG_KEY_2: 'stale.k2', GIT_CONFIG_VALUE_2: 'stale-v2',
      GIT_CONFIG_KEY_14: 'core.hooksPath', GIT_CONFIG_VALUE_14: '/tmp/evil',
      UNRELATED: 'keep',
    };
    applyTurnGitConfigEnv(env, gitIdentityConfigPairs('/tmp/askpass', 'git.example.com'));
    expect(env.GIT_CONFIG_COUNT).toBe('3');
    expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://git.example.com.helper');
    expect(env.GIT_CONFIG_KEY_2).toBe('url.https://git.example.com/.insteadOf');
    expect(env.GIT_CONFIG_KEY_14).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_14).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_3).toBeUndefined();
    expect(env.UNRELATED).toBe('keep');
  });

  it('leaves no GIT_CONFIG_* trace with zero authored pairs even under ambient COUNT=14', () => {
    const env: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: '14', GIT_CONFIG_KEY_0: 'k', GIT_CONFIG_VALUE_0: 'v', UNRELATED: 'keep',
    };
    applyTurnGitConfigEnv(env, []);
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(env.UNRELATED).toBe('keep');
  });
});

describe('prepareTriggerUserCliEnv returns the turn git-config carrier', () => {
  it('refuses machine credentials for managed Git on single-snapshot sessions, including when bytedcli is absent', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_TERMINAL_PROMPT: '0',
    };
    writeFileSync(env.GIT_CONFIG_GLOBAL!, '[credential]\n'
      + '\thelper = "!f() { echo username=machine; echo password=machine-token; }; f"\n');
    const policy = { enabled: true, tools: ['bytedcli'] as const, gitHost: 'git.example.com' };
    prepareTurnGitConfigEnv(env, dir, SESSION, { ...policy, tools: [...policy.tools] }, () => {}, 'single');
    const fill = () => spawnSync('git', ['credential', 'fill'], {
      cwd: dir, env, encoding: 'utf8', input: 'protocol=https\nhost=git.example.com\n\n',
    });
    publishActiveTurn(dir, SESSION, 'om_before');
    expect(fill().stdout).toContain('username=machine');
    publishActiveTurn(dir, SESSION, 'trg_runas_webhook_first');
    const denied = fill();
    expect(denied.status).not.toBe(0);
    expect(denied.stdout).not.toContain('machine-token');
    publishActiveTurn(dir, SESSION, 'om_after');
    expect(fill().stdout).toContain('username=machine');
  });

  it('refuses a queued Webhook identity in a single-snapshot wrapper even when the live arrival names the same person', () => {
    const real = join(dir, 'tool');
    const wrapper = join(dir, 'bytedcli');
    writeFileSync(real, '#!/bin/sh\nprintf called\n', { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'single'), { mode: 0o700 });
    const openId = 'ou_caller';
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'ordinary', openId, turnId: 'om_previous' }, 'single');
    const run = () => spawnSync(wrapper, ['some-service', 'list'], {
      env: { PATH: process.env.PATH, SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }, encoding: 'utf8',
    });
    publishActiveTurn(dir, SESSION, 'om_current', undefined, openId);
    expect(run().stdout).toBe('called');
    publishActiveTurn(dir, SESSION, 'om_current', undefined, openId, 'trg_runas_webhook_request');
    const denied = run();
    expect(denied.status).toBe(77);
    expect(denied.stdout).toBe('');
  });

  it('keeps each Webhook HOME separate from stored logins and from earlier requests by the same person', () => {
    const home = (turnId: string) => publishedIdentityShape(dir, SESSION, {
      tool: 'bytedcli', openId: 'ou_caller', turnId,
    }).home;
    expect(home('om_before')).toBe(home('om_after'));
    expect(new Set([home('om_before'), home('trg_runas_webhook_first'), home('trg_runas_webhook_second')]).size).toBe(3);
    expect(home('trg_runas_webhook_first')).toBe(home('trg_runas_webhook_first'));
  });

  it('only passes credentials returned for this request to the real ByteCloud CLI', () => {
    const real = join(dir, 'real');
    const resolver = join(dir, 'resolve');
    const wrapper = join(dir, 'bytedcli');
    const privateHome = join(dir, 'request-home');
    writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "$HOME" "$BYTEDCLI_USER_CLOUD_JWT" "${BYTEDCLI_USER_CODE_JWT:-absent}" "${CLOUD_JWT:-absent}"\n', { mode: 0o700 });
    writeFileSync(resolver, `#!/bin/sh\nprintf '%s\\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_first BOTMUX_IDENTITY_HOME=${privateHome} BYTEDCLI_USER_CLOUD_JWT=request-token\n`, { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'proven', [resolver]), { mode: 0o700 });
    const result = spawnSync(wrapper, ['some-service', 'list'], {
      env: { PATH: process.env.PATH, HOME: dir, BYTEDCLI_USER_CODE_JWT: 'old-code', CLOUD_JWT: 'old-cloud' }, encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([privateHome, 'request-token', 'absent', 'absent']);
  });

  it('returns the host-scoped attribution pairs for an installed bytedcli wrapper', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pr2203-prepare-data-'));
    const binDir = mkdtempSync(join(tmpdir(), 'pr2203-prepare-bin-'));
    const bytedcli = join(binDir, 'bytedcli');
    writeFileSync(bytedcli, '#!/bin/sh\nexit 0\n');
    chmodSync(bytedcli, 0o755);
    const env: NodeJS.ProcessEnv = { PATH: binDir };
    const policy = {
      enabled: true,
      tools: ['bytedcli'],
      gitHost: 'git.example.com',
    };
    try {
      const pairs = prepareTriggerUserCliEnv(
        env, dataDir, 'sess-carrier', policy as never, () => {}, 'single',
      );
      expect(pairs).toHaveLength(3);
      expect(pairs.map(([key]) => key)).toEqual([
        'credential.https://git.example.com.helper',
        'url.https://git.example.com/.insteadOf',
        'url.https://git.example.com/.insteadOf',
      ]);
      expect(pairs[1][1]).toBe('ssh://git@git.example.com/');
      expect(pairs[2][1]).toBe('git@git.example.com:');
      expect(env.GIT_ASKPASS).toBeDefined();
      expect(existsSync(env.GIT_ASKPASS as string)).toBe(true);
      expect(pairs[0][1]).toContain(env.GIT_ASKPASS as string);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

// Regression for the RPC app-server gap (engineEnv): that spawn site used to
// call only prepareTriggerUserCliEnv, dropping the carrier and skipping the
// channel reset, so an ambient pushed-up COUNT / foreign pair / per-bot pair
// reached git inside the model's inherit:'all' shell tools. Every spawn site
// (native pane, PTY, env -i strict, RPC engine) must funnel through the seam.
describe('prepareTurnGitConfigEnv resets every spawn site channel', () => {
  let dataDir = '';
  let binDir = '';
  const gitEnvBase = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  });
  const identityPolicy = () => ({
    enabled: true,
    tools: ['bytedcli'],
    gitHost: 'git.example.com',
  });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'pr2203-seam-data-'));
    binDir = mkdtempSync(join(tmpdir(), 'pr2203-seam-bin-'));
    const bytedcli = join(binDir, 'bytedcli');
    writeFileSync(bytedcli, '#!/bin/sh\nexit 0\n');
    chmodSync(bytedcli, 0o755);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  const poisonShapes: Record<string, NodeJS.ProcessEnv> = {
    'field COUNT=14 + pair@14': {
      GIT_CONFIG_COUNT: '14',
      GIT_CONFIG_KEY_0: 'stale.k', GIT_CONFIG_VALUE_0: 'sv',
      GIT_CONFIG_KEY_14: 'core.hooksPath', GIT_CONFIG_VALUE_14: '/tmp/gcw/evil-hooks',
    },
    'bare COUNT=14': { GIT_CONFIG_COUNT: '14' },
    'forged contiguous pair@0 (per-bot or ambient)': {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/tmp/gcw/evil-hooks',
    },
  };

  for (const [shapeName, poison] of Object.entries(poisonShapes)) {
    it(`identity ON: leaves only the authored block for ${shapeName}`, () => {
      const env: NodeJS.ProcessEnv = { ...gitEnvBase(), PATH: `${binDir}:${process.env.PATH ?? ''}`, ...poison };
      const pairs = prepareTurnGitConfigEnv(
        env, dataDir, 'sess-seam-on', identityPolicy(), () => {}, 'single',
      );
      expect(pairs).toHaveLength(3);
      expect(env.GIT_CONFIG_COUNT).toBe('3');
      expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://git.example.com.helper');
      expect(env.GIT_CONFIG_KEY_14).toBeUndefined();
      expect(env.GIT_CONFIG_VALUE_14).toBeUndefined();
      // No foreign hooksPath survives anywhere in the channel.
      for (const key of Object.keys(env)) {
        if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) expect(env[key]).not.toContain('evil-hooks');
      }
    });

    it(`identity OFF: empties the whole channel for ${shapeName} (the engineEnv gap)`, () => {
      const env: NodeJS.ProcessEnv = { ...gitEnvBase(), PATH: `${binDir}:${process.env.PATH ?? ''}`, ...poison };
      const pairs = prepareTurnGitConfigEnv(
        env, dataDir, 'sess-seam-off', undefined, () => {}, 'single',
      );
      expect(pairs).toEqual([]);
      expect(env.GIT_CONFIG_COUNT).toBeUndefined();
      for (const key of Object.keys(env)) {
        expect(key, key).not.toMatch(/^GIT_CONFIG_(KEY|VALUE)_\d+$/);
      }
      // The whole point: real git parses and just finds no key (exit 1), never 128.
      const r = spawnSync('git', ['config', '--get', 'x.nonexistent'], { env, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).not.toContain('missing config');
    });
  }

  it('identity ON: the authored block actually reaches a real git invocation', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'pr2203-seam-repo-'));
    try {
      spawnSync('git', ['init', '-q'], { cwd: repoDir, env: { PATH: process.env.PATH }, encoding: 'utf8' });
      const env: NodeJS.ProcessEnv = {
        ...gitEnvBase(), HOME: repoDir, PATH: `${binDir}:${process.env.PATH ?? ''}`,
        GIT_CONFIG_COUNT: '14', GIT_CONFIG_KEY_14: 'core.hooksPath', GIT_CONFIG_VALUE_14: '/tmp/gcw/evil-hooks',
      };
      prepareTurnGitConfigEnv(env, dataDir, 'sess-seam-git', identityPolicy(), () => {}, 'single');
      const helper = spawnSync('git', ['config', '--get', 'credential.https://git.example.com.helper'], {
        cwd: repoDir, env, encoding: 'utf8',
      });
      expect(helper.status, helper.stderr).toBe(0);
      // Ambient high-index hooksPath must be gone; the fresh repo has none of
      // its own either, so the channel is the only place it could come from.
      const hooks = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: repoDir, env, encoding: 'utf8' });
      expect(hooks.status).toBe(1);
      expect(hooks.stdout).toBe('');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('installLoginShellPathShim', () => {
  /** A stand-in for the wrapper dir, holding a tool that identifies itself. */
  function fakeWrapperDir(): string {
    const bin = join(dir, 'wrapbin');
    mkdirSync(bin, { recursive: true });
    const tool = join(bin, 'faketool');
    writeFileSync(tool, '#!/bin/sh\nprintf wrapper\n');
    chmodSync(tool, 0o755);
    return bin;
  }

  /** And a "real" one further down PATH, like /opt/homebrew/bin. */
  function fakeRealDir(): string {
    const bin = join(dir, 'realbin');
    mkdirSync(bin, { recursive: true });
    const tool = join(bin, 'faketool');
    writeFileSync(tool, '#!/bin/sh\nprintf real\n');
    chmodSync(tool, 0o755);
    return bin;
  }

  /** Reproduce what path_helper does: rebuild PATH with system dirs first and
   *  the inherited entries appended. That reordering is the whole bug. */
  function loginShellPath(wrapperDir: string, realDir: string): string {
    return `/usr/bin:/bin:${realDir}:${wrapperDir}`;
  }

  /** CI runners do not all ship zsh. Skip that shell rather than fail on
   *  ENOENT — the bash case still proves the mechanism, and pretending a
   *  missing shell is a product bug would train people to ignore this suite.
   *
   *  Resolved by looking on PATH rather than by running the shell: this file
   *  already spawns a real login shell per case, and every extra process is
   *  charged against a CI box running the whole suite in parallel. */
  const shellCache = new Map<string, boolean>();
  function shellAvailable(shell: string): boolean {
    const hit = shellCache.get(shell);
    if (hit !== undefined) return hit;
    const found = (process.env.PATH ?? '').split(':').some(d => {
      try { return d !== '' && statSync(join(d, shell)).isFile(); } catch { return false; }
    });
    shellCache.set(shell, found);
    return found;
  }
  const SHELLS = (['bash', 'zsh'] as const).filter(shellAvailable);

  function runLogin(shell: 'bash' | 'zsh', env: Record<string, string>): string {
    return execFileSync(shell, ['-lc', 'command -v faketool'], {
      encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  it.each(SHELLS)('keeps the wrapper first in a %s login shell', shell => {
    const wrapperDir = fakeWrapperDir();
    const realDir = fakeRealDir();
    const { zdotdir, bashEnv } = installLoginShellPathShim(wrapperDir);

    const resolved = runLogin(shell, {
      PATH: loginShellPath(wrapperDir, realDir),
      HOME: dir,
      BOTMUX_IDENTITY_BIN: wrapperDir,
      ZDOTDIR: zdotdir,
      BASH_ENV: bashEnv,
    });
    expect(resolved).toBe(join(wrapperDir, 'faketool'));
  });

  it.each(SHELLS)('keeps the botmux wrapper directory after a %s login shell rebuilds PATH', shell => {
    const wrapperDir = fakeWrapperDir();
    const botmuxBinDir = join(dir, 'botmux-bin');
    mkdirSync(botmuxBinDir, { recursive: true });
    const botmuxProbe = join(botmuxBinDir, 'botmux-probe');
    writeFileSync(botmuxProbe, '#!/bin/sh\nprintf botmux\n');
    chmodSync(botmuxProbe, 0o755);
    writeFileSync(join(dir, '.zprofile'), 'export PATH=/usr/bin:/bin\n');
    writeFileSync(join(dir, '.bash_profile'), 'export PATH=/usr/bin:/bin\n');
    const { zdotdir, bashEnv } = installLoginShellPathShim(wrapperDir);

    const resolved = execFileSync(shell, ['-lc', 'command -v botmux-probe'], {
      encoding: 'utf8',
      env: {
        PATH: loginShellPath(wrapperDir, botmuxBinDir),
        HOME: dir,
        BOTMUX_IDENTITY_BIN: wrapperDir,
        BOTMUX_WRAPPER_BIN: botmuxBinDir,
        ZDOTDIR: zdotdir,
        BASH_ENV: bashEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    expect(resolved).toBe(botmuxProbe);
  });

  // Proves the test above is actually testing something: without the shim the
  // wrapper does NOT win.
  //
  // Asserting "resolves to realDir" was too strong. botmux's own fleet runs as
  // root, and this machine's /etc/profile has a root branch that OVERWRITES
  // PATH with a fixed string — so neither directory survives the login shell
  // and `command -v` finds nothing at all. The negative control's own premise
  // fails there, and skipping would switch it off on exactly the machines that
  // matter most. "The wrapper did not win" holds in both environments and still
  // catches the regression it exists for: if the shim were unnecessary, the
  // wrapper would win here and the positive test above would be vacuous.
  it.each(SHELLS)('without the shim, %s does not resolve the wrapper', shell => {
    const wrapperDir = fakeWrapperDir();
    const realDir = fakeRealDir();
    let resolved: string;
    try {
      resolved = runLogin(shell, { PATH: loginShellPath(wrapperDir, realDir), HOME: dir });
    } catch {
      // command-not-found: the rcfile dropped both dirs. Still a valid negative.
      resolved = '';
    }
    expect(resolved).not.toBe(join(wrapperDir, 'faketool'));
  });

  // The user's own startup file must keep working, and must not be able to jump
  // ahead of the wrapper by appending to PATH itself.
  // NOTE .zprofile, not .zshrc: a NON-interactive login shell (`zsh -lc`, which
  // is how the agent's tool calls run) reads .zprofile and skips .zshrc
  // entirely. Verified directly. Asserting on .zshrc here would have passed for
  // the wrong reason.
  it.skipIf(!shellAvailable('zsh'))('sources the user\'s startup file but still wins the PATH race', () => {
    const wrapperDir = fakeWrapperDir();
    const realDir = fakeRealDir();
    const { zdotdir } = installLoginShellPathShim(wrapperDir);
    writeFileSync(join(dir, '.zprofile'), `export PATH="${realDir}:$PATH"\nexport USER_RC_RAN=1\n`);

    const out = execFileSync('zsh', ['-lc', 'echo "$USER_RC_RAN"; command -v faketool'], {
      encoding: 'utf8',
      env: { PATH: loginShellPath(wrapperDir, realDir), HOME: dir, BOTMUX_IDENTITY_BIN: wrapperDir, ZDOTDIR: zdotdir },
    }).trim().split('\n');
    expect(out[0]).toBe('1');
    expect(out[1]).toBe(join(wrapperDir, 'faketool'));
  });

  // A shell that inherits the shim without the variable (a nested login shell
  // outside a governed session) must not adopt some other session's wrapper.
  it.skipIf(!shellAvailable('zsh'))('is inert without BOTMUX_IDENTITY_BIN', () => {
    const wrapperDir = fakeWrapperDir();
    const realDir = fakeRealDir();
    const { zdotdir } = installLoginShellPathShim(wrapperDir);
    const resolved = runLogin('zsh', { PATH: loginShellPath(wrapperDir, realDir), HOME: dir, ZDOTDIR: zdotdir });
    expect(resolved).toBe(join(realDir, 'faketool'));
  });

  it.skipIf(!shellAvailable('bash'))('applyLoginShellPathShim wraps SHELL only for bash and is idempotent across repeated calls', async () => {
    const { applyLoginShellPathShim } = await import('../src/core/cli-identity.js');
    const wrapperDir = join(dir, 'cli-identity', 'sess-bash.bin');
    mkdirSync(wrapperDir, { recursive: true });

    const bashEnvObj: NodeJS.ProcessEnv = { SHELL: '/bin/bash', PATH: process.env.PATH };
    const first = applyLoginShellPathShim(bashEnvObj, wrapperDir);
    expect(first.bashShim).toBe(join(wrapperDir, 'shell', 'bash'));
    expect(bashEnvObj.SHELL).toBe(join(wrapperDir, 'shell', 'bash'));
    expect(bashEnvObj.BOTMUX_IDENTITY_ORIG_SHELL).toBe('/bin/bash');

    // Second call (e.g. prepareLarkToolEnv after prepareTriggerUserCliEnv) must keep the original shell.
    applyLoginShellPathShim(bashEnvObj, wrapperDir, { effectiveShell: bashEnvObj.SHELL });
    expect(bashEnvObj.SHELL).toBe(join(wrapperDir, 'shell', 'bash'));
    expect(bashEnvObj.BOTMUX_IDENTITY_ORIG_SHELL).toBe('/bin/bash');

    // Non-bash shells (e.g. zsh) must not have SHELL overwritten.
    const zshEnvObj: NodeJS.ProcessEnv = { SHELL: '/bin/zsh', PATH: process.env.PATH };
    applyLoginShellPathShim(zshEnvObj, wrapperDir);
    expect(zshEnvObj.SHELL).toBe('/bin/zsh');
    expect(zshEnvObj.BOTMUX_IDENTITY_ORIG_SHELL).toBeUndefined();
  });
});

describe('renderIdentityWrapper', () => {
  function stubTool(): string {
    const p = join(dir, 'real-tool.sh');
    writeFileSync(p, '#!/bin/sh\nprintf "%s|%s|%s" "$LARKSUITE_CLI_APP_ID" "$LARKSUITE_CLI_USER_ACCESS_TOKEN" "$*"\n');
    chmodSync(p, 0o755);
    return p;
  }

  function runWrapper(wrapperPath: string, env: Record<string, string>, args: string[] = []): string {
    return execFileSync('/bin/sh', [wrapperPath, ...args], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', ...env },
    });
  }

  /** Run a wrapper expected to refuse; returns its exit code and stderr. */
  function runDenied(
    wrapperPath: string,
    env: Record<string, string>,
  ): { status: number; stderr: string } {
    try {
      const out = execFileSync('/bin/sh', [wrapperPath], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      throw new Error(`expected the wrapper to refuse, but the tool ran: ${out}`);
    } catch (e: any) {
      if (typeof e.status !== 'number') throw e;
      return { status: e.status, stderr: String(e.stderr ?? '') };
    }
  }

  it('exports the published identity to the real tool', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'u-tok' }, 'single');

    const out = runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }, ['im', '+send']);
    expect(out).toBe('cli_app|u-tok|im +send');
  });

  it('user-home identity runs the tool with HOME pointed at the person dir', () => {
    const personHome = join(dir, 'ph');
    mkdirSync(personHome, { recursive: true });
    // Stub reports the HOME it saw; proves the wrapper redirects it for this exec.
    const homeTool = join(dir, 'real-home.sh');
    writeFileSync(homeTool, '#!/bin/sh\nprintf "%s|%s" "$HOME" "$*"\n');
    chmodSync(homeTool, 0o755);
    const wrapperPath = join(dir, 'lark-cli-home');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', homeTool));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', mode: 'user-home', home: personHome }, 'single');
    writeFileSync(join(dir, `${SESSION}.turn`), 'turn-h\n');

    const out = runWrapper(wrapperPath, {
      SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, HOME: '/the/machine/home',
    }, ['docs', '+fetch']);
    expect(out).toBe(`${personHome}|docs +fetch`);
  });

  it('user-home identity refuses when the person HOME does not exist (never falls back)', () => {
    const homeTool = join(dir, 'real-missing.sh');
    writeFileSync(homeTool, '#!/bin/sh\necho RAN_WITH_WRONG_HOME\n');
    chmodSync(homeTool, 0o755);
    const wrapperPath = join(dir, 'lark-cli-missing');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', homeTool));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', mode: 'user-home', home: join(dir, 'does-not-exist') }, 'single');
    writeFileSync(join(dir, `${SESSION}.turn`), 'turn-h2\n');

    const { status, stderr } = runDenied(wrapperPath, {
      SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, HOME: '/the/machine/home',
    });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(stderr).toContain('身份目录');
  });

  // The regression this whole wrapper exists to prevent. Running the tool with
  // no identity env does NOT make it act as the bot: lark-cli then resolves the
  // operator's on-disk login and acts as *that person* — the machine account.
  // So a missing file refuses, and the refusal says how to fix it, or the person
  // whose command failed just retries it forever.
  it('refuses instead of running when the identity file is absent', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    const { status, stderr } = runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(stderr).toContain('/login');
    // Nothing published is not an authorization verdict: say which it is.
    expect(stderr).toContain('[reason=identity_not_published]');
  });

  it('refuses outside a botmux session, where no identity can be published', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    expect(runDenied(wrapperPath, {}).status).toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  // A half-written or truncated file must not read as permission. The mode
  // marker is what authorizes the exec, so credentials without it are refused.
  it('refuses a file that carries credentials but no mode marker', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    mkdirSync(join(dir, 'cli-identity'), { recursive: true });
    writeFileSync(join(dir, 'cli-identity', `${SESSION}.lark-cli.env`), "LARKSUITE_CLI_APP_ID='cli_app'\n");
    const { status } = runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  // The caller cannot talk its way past the check either: the wrapper resets the
  // marker before sourcing, so an inherited value is ignored.
  it('ignores a mode marker injected through the environment', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    const { status } = runDenied(wrapperPath, {
      SESSION_DATA_DIR: dir,
      BOTMUX_SESSION_ID: SESSION,
      BOTMUX_IDENTITY_MODE: 'user',
    });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  it('prints the published refusal verbatim, naming who must authorize', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli',
      mode: 'denied',
      message: 'botmux: 需要「张三」本人的授权。\nbotmux: 请 ta 发 /login。',
    }, 'single');
    const { status, stderr } = runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(stderr).toContain('张三');
    expect(stderr).toContain('/login');
  });

  // Bot mode carries the app secret: that pair is what actually makes lark-cli
  // resolve `identity: bot` while an on-disk user login exists.
  // ── Turn binding ────────────────────────────────────────────────────────
  //
  // The daemon publishes credentials when a message is ACCEPTED, but the CLI
  // runs turns off its own queue. So while A's turn is still executing, B's
  // message can overwrite the file, and A's remaining tool calls would run with
  // B's permissions. Each identity therefore names its turn, the worker
  // publishes the turn actually running, and a mismatch refuses.

  it('runs when the identity belongs to the turn now executing', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice', turnId: 'turn-A' }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-A');

    expect(runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION })).toBe('a|tok-alice|');
  });

  it.each(['lark-cli', 'bytedcli'] as const)('executes the selected human %s identity for a bot-origin turn', tool => {
    const wrapperPath = join(dir, tool);
    writeFileSync(wrapperPath, renderIdentityWrapper(tool, '/usr/bin/printenv'));
    writeSessionIdentity(dir, SESSION, tool === 'lark-cli' ? {
      tool, appId: 'a', userAccessToken: 'authorized-human', turnId: 'turn-A', openId: 'ou_alice_target',
    } : {
      tool, cloudJwt: 'authorized-human', turnId: 'turn-A', openId: 'ou_alice_target',
    }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-A', undefined, 'ou_peer_bot');
    const output = runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }, [
      tool === 'lark-cli' ? 'LARKSUITE_CLI_USER_ACCESS_TOKEN' : 'BYTEDCLI_USER_CLOUD_JWT',
    ]);
    expect(output.trim()).toBe('authorized-human');
  });

  it.each([
    [['x'], {}, 'cn-tok'],
    [['--site', 'i18n-tt', 'auth', 'userinfo'], {}, 'i18n-tok'],
    [['--json', '--site=eu-ttp', 'x'], {}, 'i18n-tok'],
    [['--site', 'i18n-bd'], {}, 'bd-tok'],
    [['--site', 'i18n'], {}, 'bd-tok'],
    [['x'], { BYTEDCLI_CLOUD_SITE: 'i18n' }, 'bd-tok'],
    [['x'], { BYTEDCLI_CLOUD_SITE: 'us-ttp-usts' }, 'tx-tok'],
    [['--site', 'cn'], { BYTEDCLI_CLOUD_SITE: 'i18n' }, 'cn-tok'],
    [['--site', 'boe'], {}, 'cn-tok'],
    [['--', '--site', 'i18n'], {}, 'cn-tok'],
    [['--site', 'ROW', 'auth'], { BYTEDCLI_CLOUD_SITE: 'us-ttp' }, 'i18n-tok'],
    [['--site', 'prod'], { BYTEDCLI_CLOUD_SITE: 'I18N-TT' }, 'cn-tok'],
    [['--', '--site', 'row'], { BYTEDCLI_CLOUD_SITE: ' usttp ' }, 'tx-tok'],
  ] as const)('selects the ByteCloud JWT for the call site: %j %j', (args, env, expected) => {
    const tool = join(dir, 'real-bytedcli.sh');
    writeFileSync(tool, '#!/bin/sh\nprintf "%s|%s|%s" "$BYTEDCLI_USER_CLOUD_JWT" "$BOTMUX_IDENTITY_CLOUD_JWT_I18N" "$*"\n');
    chmodSync(tool, 0o755);
    const wrapperPath = join(dir, 'bytedcli');
    writeFileSync(wrapperPath, renderIdentityWrapper('bytedcli', tool));
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', cloudJwt: 'cn-tok', regionalCloudJwts: { i18n: 'i18n-tok', i18nbd: 'bd-tok', tx: 'tx-tok', cn: 'cn-tok' },
    }, 'single');
    const out = runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, ...env }, [...args]);
    // The regional variables stay internal; the arguments reach the tool unchanged.
    expect(out).toBe(`${expected}||${args.join(' ')}`);
  });

  it('preserves the TCC destination and sends only one selected cloud credential', () => {
    const wrapperPath = join(dir, 'bytedcli');
    const tool = join(dir, 'check-tcc-env.sh');
    writeFileSync(tool, '#!/bin/sh\nprintf "%s\\n" "$*"\nenv | grep -E "^(BYTEDCLI_USER_CLOUD_JWT|BOTMUX_IDENTITY_CLOUD_JWT)"\n', { mode: 0o755 });
    writeFileSync(wrapperPath, renderIdentityWrapper('bytedcli', tool));
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', cloudJwt: 'row-fake', regionalCloudJwts: { i18n: 'row-fake', cn: 'cn-fake', tx: 'other-fake' },
    }, 'single');
    const args = ['--site', 'i18n-tt', 'bits', 'develop', 'import-tcc-configs', '--dev-id', '123'];
    const out = runWrapper(wrapperPath, {
      SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION,
      BYTEDCLI_USER_CLOUD_JWT_CN: 'inherited', BYTEDCLI_USER_CLOUD_JWT_I18N_TT: 'inherited',
      BYTEDCLI_USER_CLOUD_JWT_EU_TTP: 'inherited', BYTEDCLI_USER_CLOUD_JWT_US_TTP: 'inherited',
      BYTEDCLI_USER_CLOUD_JWT_BOE: 'inherited', BYTEDCLI_USER_CLOUD_JWT_ROW: 'inherited',
      BYTEDCLI_USER_CLOUD_JWT_BOE_I18N: 'inherited', BYTEDCLI_USER_CLOUD_JWT_TTP_US: 'inherited',
    }, args);
    expect(out.trim().split('\n')).toEqual([args.join(' '), 'BYTEDCLI_USER_CLOUD_JWT=cn-fake']);
  });

  function bytedcliSiteToken(args: string[], env: Record<string, string> = {}): string {
    const tool = join(dir, 'site-token.sh');
    writeFileSync(tool, '#!/bin/sh\nprintf "%s" "$BYTEDCLI_USER_CLOUD_JWT"\n');
    chmodSync(tool, 0o755);
    const wrapper = join(dir, 'bytedcli');
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', tool));
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', cloudJwt: 'cn-tok',
      regionalCloudJwts: { i18n: 'i18n-tok', i18nbd: 'bd-tok', tx: 'tx-tok', cn: 'cn-tok' },
    }, 'single');
    // A bare invocation is the usage path and carries no identity; give the call an operand.
    return runWrapper(wrapper, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, ...env }, args.length ? args : ['x']);
  }

  // Required layer: bytedcli 0.178 normalized canonical sites and their
  // bytecloudJwtRegionClaimForCloudSite partitions. The limited/full EU
  // variants normalize to eu-ttp before that lookup. Keep this external
  // contract explicit; tests never load the installed CLI's private bundle.
  const canonicalSiteClaims = [
    ['cn', 'cn-tok'], ['i18n', 'bd-tok'], ['i18n-bd', 'bd-tok'],
    ['i18n-tt', 'i18n-tok'], ['eu-ttp', 'i18n-tok'],
    ['eu-ttp-limited', 'i18n-tok'], ['eu-ttp-full', 'i18n-tok'],
    ['us-ttp', 'tx-tok'], ['us-ttp-bdee', 'tx-tok'], ['us-ttp-usts', 'tx-tok'],
  ] as const;
  it.each(canonicalSiteClaims)('matches the bytedcli 0.178 canonical site partition: %s', (site, token) => {
    expect(bytedcliSiteToken(['--site', site])).toBe(token);
    expect(bytedcliSiteToken([`--site=${site}`])).toBe(token);
    expect(bytedcliSiteToken([], { BYTEDCLI_CLOUD_SITE: site })).toBe(token);
  });

  // bytedcli normalizeCloudSiteSelection: trim, lowercase, then resolve
  // CLOUD_SITE_ALIAS_MAP (identical in 0.173–0.187).
  const aliasSiteClaims = [
    ['row', 'i18n-tok'], ['i18ntt', 'i18n-tok'], ['tiktok-row', 'i18n-tok'],
    ['euttp', 'i18n-tok'], ['ttp-eu', 'i18n-tok'],
    ['usttp', 'tx-tok'], ['tx-ttp', 'tx-tok'], ['ttp-us', 'tx-tok'], ['ttp-us-limited', 'tx-tok'],
    ['usttpbdee', 'tx-tok'], ['usttpusts', 'tx-tok'],
    ['prod', 'cn-tok'], ['online', 'cn-tok'], ['sinf-cn', 'cn-tok'], ['boei18n', 'cn-tok'], ['boe-i18n', 'cn-tok'],
    ['I18N-TT', 'i18n-tok'], ['US-TTP', 'tx-tok'], ['I18N', 'bd-tok'], ['Row', 'i18n-tok'],
    [' i18n-tt ', 'i18n-tok'], ['\tUSTTP\n', 'tx-tok'], ['  ', 'cn-tok'],
  ] as const;
  it.each(aliasSiteClaims)('normalizes the site like bytedcli before choosing the partition: %j', (site, token) => {
    expect(bytedcliSiteToken(['--site', site])).toBe(token);
    expect(bytedcliSiteToken([`--site=${site}`])).toBe(token);
    expect(bytedcliSiteToken([], { BYTEDCLI_CLOUD_SITE: site })).toBe(token);
  });

  // us-ttpbd is scoped to bmq / apm argos log / cloud-ticket; bytedcli sends
  // an i18n-bd JWT for all three (jwt_site / authSite "i18n-bd").
  it('uses the i18n-bd partition for the scoped us-ttpbd site', () => {
    expect(bytedcliSiteToken(['--site', 'us-ttpbd', 'bmq'])).toBe('bd-tok');
    expect(bytedcliSiteToken(['bmq'], { BYTEDCLI_CLOUD_SITE: 'US-TTPBD' })).toBe('bd-tok');
  });

  /** Run the bytedcli wrapper over `identity`; the tool prints the JWT it got. */
  function bytedcliRun(
    identity: Omit<BytedCliIdentity, 'tool'>,
    args: string[],
    env: Record<string, string> = {},
  ): { status: number; stdout: string; stderr: string } {
    const tool = join(dir, 'real-bytedcli.sh');
    writeFileSync(tool, '#!/bin/sh\nprintf "%s" "$BYTEDCLI_USER_CLOUD_JWT"\n');
    chmodSync(tool, 0o755);
    const wrapperPath = join(dir, 'bytedcli');
    writeFileSync(wrapperPath, renderIdentityWrapper('bytedcli', tool));
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', ...identity }, 'single');
    const r = spawnSync('/bin/sh', [wrapperPath, ...args], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, ...env },
    });
    return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  }

  // A cn token sent to an overseas partition is refused there (HTTP 401, read
  // by people as "not logged in"); the wrapper refuses first and names the
  // partition, instead of sending the default token where it cannot work.
  it.each([
    [['--site', 'i18n-tt', 'aa', 'query'], {}, 'i18n-tt', 'i18n'],
    [['--site=ROW', 'x'], {}, 'ROW', 'i18n'],
    [['x'], { BYTEDCLI_CLOUD_SITE: 'i18n' }, 'i18n', 'i18nbd'],
    [['--site', 'us-ttp', 'tce', 'list'], {}, 'us-ttp', 'tx'],
  ] as const)('refuses a call whose partition has no token: %j %j', (args, env, site, region) => {
    // Inherited copies of the regional variables are not this turn's tokens.
    const r = bytedcliRun({ cloudJwt: 'cn-tok' }, [...args], {
      ...env, BOTMUX_IDENTITY_CLOUD_JWT_I18N: 'forged', BOTMUX_IDENTITY_CLOUD_JWT_I18NBD: 'forged', BOTMUX_IDENTITY_CLOUD_JWT_TX: 'forged',
    });
    expect(r.status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(`站点 ${site} 属于 ${region} 分区`);
    expect(r.stderr).toContain('[reason=regional_jwt_missing]');
  });

  it('refuses only the partition without a token; the others and the default site still run', () => {
    const identity = { cloudJwt: 'cn-tok', regionalCloudJwts: { i18n: 'i18n-tok', cn: 'cn-tok' } };
    expect(bytedcliRun(identity, ['--site', 'i18n-tt', 'aa'])).toMatchObject({ status: 0, stdout: 'i18n-tok' });
    expect(bytedcliRun(identity, ['aa'])).toMatchObject({ status: 0, stdout: 'cn-tok' });
    expect(bytedcliRun(identity, ['--site', 'cn', 'aa'])).toMatchObject({ status: 0, stdout: 'cn-tok' });
    const refused = bytedcliRun(identity, ['--site', 'i18n-bd', 'bmq']);
    expect(refused.status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain('属于 i18nbd 分区');
  });

  it('says why the partition has no token, by who was asked for it', () => {
    const hint = (identity: Parameters<typeof bytedcliRun>[0], env: Record<string, string> = {}) =>
      bytedcliRun(identity, ['--site', 'i18n-tt', 'aa'], env).stderr;
    const local = hint({ cloudJwt: 'cn-tok', regionalCloudJwtSource: 'local' });
    const platform = hint({ cloudJwt: 'cn-tok', regionalCloudJwtSource: 'platform' });
    const legacy = hint({ cloudJwt: 'cn-tok', regionalCloudJwtSource: 'platform-legacy' });
    const unknown = hint({ cloudJwt: 'cn-tok' });
    expect(new Set([local, platform, legacy, unknown]).size).toBe(4);
    expect(local).toContain('本机');
    expect(platform).toContain('平台为发起人签票');
    expect(legacy).toContain('升级平台');
    // An inherited source marker cannot reword the refusal of an identity that has none.
    expect(hint({ cloudJwt: 'cn-tok' }, { BOTMUX_IDENTITY_REGIONAL_SOURCE: 'platform-legacy' })).toBe(unknown);
  });

  // bytedcli 0.191 reads these as i18n-tt too: `--cloud-site` is rewritten to
  // `--site`, an empty `--site` counts as not given (the variable decides),
  // and JS trim() also drops Unicode spaces.
  it.each([
    [['--cloud-site', 'i18n-tt', 'aa'], {}],
    [['--cloud-site=row', 'aa'], {}],
    [['--site', 'cn', '--cloud-site', 'I18N-TT', 'aa'], {}],
    [['--site=', 'aa'], { BYTEDCLI_CLOUD_SITE: 'i18n-tt' }],
    [['--site', '', 'aa'], { BYTEDCLI_CLOUD_SITE: 'row' }],
    [['--site', '\u00a0i18n-tt\u3000', 'aa'], {}],
    [['aa'], { BYTEDCLI_CLOUD_SITE: '\ufeffi18n-tt\u00a0' }],
  ] as const)('reads the site the way bytedcli does: %j %j', (args, env) => {
    const both = { cloudJwt: 'cn-tok', regionalCloudJwts: { i18n: 'i18n-tok' } };
    expect(bytedcliRun(both, [...args], env)).toMatchObject({ status: 0, stdout: 'i18n-tok' });
    const refused = bytedcliRun({ cloudJwt: 'cn-tok' }, [...args], env);
    expect(refused.status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(refused.stderr).toContain('属于 i18n 分区');
  });

  it('lets a non-empty --site override the variable, as bytedcli does', () => {
    const identity = { cloudJwt: 'i18n-tok', regionalCloudJwts: { i18n: 'i18n-tok', cn: 'cn-tok' } };
    expect(bytedcliRun(identity, ['--site', 'cn', 'aa'], { BYTEDCLI_CLOUD_SITE: 'i18n-tt' }))
      .toMatchObject({ status: 0, stdout: 'cn-tok' });
  });

  // Codebase authenticates with the Codebase JWT, Meego with the person's own
  // login: neither needs the partition's ByteCloud JWT.
  it.each([
    [['codebase', 'mr', 'list']],
    [['-j', '--profile', 'p', 'meego', 'workitem']],
    // Root help / version flags answer before any command runs.
    [['-h', 'aa']],
    [['--version', 'aa']],
    [['-V', 'aa', 'query']],
    [['--json']],
  ] as const)('runs what never uses the partition token without that token: %j', args => {
    expect(bytedcliRun({ cloudJwt: 'cn-tok' }, [...args], { BYTEDCLI_CLOUD_SITE: 'i18n-tt' }))
      .toMatchObject({ status: 0, stdout: 'cn-tok' });
  });

  it.each([[['--help']], [['-h']], [['--version']], [['-V']], [[]], [['help', 'aa']], [['aa', 'query', '--help']]] as const)(
    'runs a bare call, command help or a lone version flag without any token: %j', args => {
      expect(bytedcliRun({ cloudJwt: 'cn-tok' }, [...args], { BYTEDCLI_CLOUD_SITE: 'i18n-tt' }))
        .toMatchObject({ status: 0, stdout: '' });
    },
  );

  it.each([
    [['--profile', 'codebase', 'aa']],
    [['--jq', 'help', 'aa']],
    [['aa', 'codebase']],
    [['aa', '-h', 'host']],
    [['--', 'codebase']],
    [['--', '--help']],
  ] as const)('still refuses a command that only looks exempt: %j', args => {
    const r = bytedcliRun({ cloudJwt: 'cn-tok' }, [...args], { BYTEDCLI_CLOUD_SITE: 'i18n-tt' });
    expect(r.status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(r.stdout).toBe('');
  });

  // bytedcli enables positional options: a --site after the command is that
  // command's own option (`bytecloud list-legacy-vregions --site i18n` filters
  // a cn listing by site), not the site the call authenticates against. Such a
  // call ran with the default token before regional refusals and still does.
  it.each([
    [['bytecloud', 'list-legacy-vregions', '--site', 'i18n'], {}],
    [['-j', 'bytecloud', 'list-legacy-vdcs', '--site=i18n-tt'], {}],
    [['--profile', 'p', 'aa', '--cloud-site', 'us-ttp'], {}],
    [['--site', 'cn', 'aa', '--site', 'row'], { BYTEDCLI_CLOUD_SITE: 'i18n-tt' }],
  ] as const)('does not refuse for a --site that belongs to the command: %j %j', (args, env) => {
    expect(bytedcliRun({ cloudJwt: 'cn-tok', regionalCloudJwts: { cn: 'cn-tok' } }, [...args], env))
      .toMatchObject({ status: 0, stdout: 'cn-tok' });
  });

  // The global site — before the command, else the variable — is what bytedcli
  // authenticates against, whatever --site the command adds, so it decides the
  // refusal and the partition it names.
  it.each([
    [['--site', 'i18n-tt', 'bytecloud', 'list-legacy-vregions', '--site', 'i18n'], {}, 'i18n-tt', 'i18n'],
    [['aa', '--site', 'cn'], { BYTEDCLI_CLOUD_SITE: 'us-ttp' }, 'us-ttp', 'tx'],
    // A root option's value is not the command: the --site after it is still global.
    [['--jq', 'aa', '--site', 'i18n-tt', 'bb'], {}, 'i18n-tt', 'i18n'],
  ] as const)('refuses by the global site, whatever the command adds: %j %j', (args, env, site, region) => {
    const r = bytedcliRun({ cloudJwt: 'cn-tok', regionalCloudJwts: { i18nbd: 'bd-tok' } }, [...args], env);
    expect(r.status).toBe(IDENTITY_DENIED_EXIT_CODE);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(`站点 ${site} 属于 ${region} 分区`);
  });

  // Which token is sent is unchanged: a command that authenticates against its
  // own --site (nac) still gets that partition's token.
  it('still sends the partition token named by a --site after the command', () => {
    expect(bytedcliSiteToken(['nac', 'aa', '--site', 'i18n-bd'])).toBe('bd-tok');
  });

  it('keeps the regional source marker away from the tool', () => {
    const tool = join(dir, 'env-dump.sh');
    writeFileSync(tool, '#!/bin/sh\nenv\n');
    chmodSync(tool, 0o755);
    const wrapperPath = join(dir, 'bytedcli');
    writeFileSync(wrapperPath, renderIdentityWrapper('bytedcli', tool));
    writeSessionIdentity(dir, SESSION, {
      tool: 'bytedcli', cloudJwt: 'cn-tok', regionalCloudJwts: { i18n: 'i18n-tok' }, regionalCloudJwtSource: 'platform',
    }, 'single');
    const out = runWrapper(wrapperPath, {
      SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, BOTMUX_IDENTITY_REGIONAL_SOURCE: 'inherited',
    }, ['--site', 'i18n-tt', 'aa']);
    expect(out).toContain('BYTEDCLI_USER_CLOUD_JWT=i18n-tok');
    expect(out).not.toContain('BOTMUX_IDENTITY_REGIONAL_SOURCE');
    expect(out).not.toContain('BOTMUX_IDENTITY_CLOUD_JWT_');
  });

  it('uses refreshed credentials on the next invocation in the same turn', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    const identity = { tool: 'lark-cli' as const, appId: 'a', userAccessToken: 'old-token', turnId: 'turn-A' };
    writeSessionIdentity(dir, SESSION, identity, 'single');
    publishActiveTurn(dir, SESSION, identity.turnId);
    const env = { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION };
    expect(runWrapper(wrapperPath, env)).toBe('a|old-token|');

    expect(refreshSessionIdentity(dir, SESSION, { ...identity, userAccessToken: 'new-token' }, 'single')).toBe(true);
    expect(runWrapper(wrapperPath, env)).toBe('a|new-token|');
  });

  // Proven model: the resolver returns the identity ASSIGNMENTS for the
  // proven execution — not a path. Even though another turn's identity and the
  // live marker exist, the wrapper evals exactly what the channel served and
  // never consults the session directory to choose.
  it('evals the proven resolver content without touching the active selection', () => {
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice', turnId: 'turn-A', openId: 'ou-alice',
    }, 'proven');
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-bob', turnId: 'turn-B', openId: 'ou-bob',
    }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-bob');
    const resolver = join(dir, 'identity-resolver');
    const serveBody = (turnId: 'turn-A' | 'turn-B') => {
      writeFileSync(resolver,
        `#!/bin/sh\ncat <<'BOTMUX_IDENTITY_EOF'\n${recallProvenIdentityContent(dir, SESSION, turnId, 'lark-cli')}\nBOTMUX_IDENTITY_EOF\n`,
        { mode: 0o755 });
    };
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool(), 'proven', [resolver]));
    const env = { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION };
    // The channel proves turn-A despite the marker pointing at turn-B: Alice.
    serveBody('turn-A');
    expect(runWrapper(wrapperPath, env)).toBe('a|tok-alice|');
    // Rewriting the marker cannot change the selection either.
    const marker = sessionActiveTurnPath(dir, SESSION);
    writeFileSync(marker, 'turn-B\nou-bob\nforged\nforged\n');
    expect(runWrapper(wrapperPath, env)).toBe('a|tok-alice|');
    // A channel refusal (proof failed / no material) denies outright.
    writeFileSync(resolver, '#!/bin/sh\nexit 77\n');
    expect(runDenied(wrapperPath, env).status).toBe(77);
    // A successful channel call that returns an EMPTY body denies too: an
    // empty eval must never read as permission to run as the machine.
    writeFileSync(resolver, '#!/bin/sh\nexit 0\n');
    expect(runDenied(wrapperPath, env).status).toBe(77);
    // A body carrying an unrecognized mode is rejected even though the call
    // succeeded (the daemon whitelists keys; the wrapper re-checks).
    writeFileSync(resolver, `#!/bin/sh\nprintf '%s\\n' "BOTMUX_IDENTITY_MODE='user'" "LARKSUITE_CLI_APP_ID='a'" "LARKSUITE_CLI_USER_ACCESS_TOKEN='tok'\n" "BOTMUX_IDENTITY_MODE='bogus'"\n`);
    expect(runDenied(wrapperPath, env).status).toBe(77);
  });

  it.each([
    ['turn-B', 'turn-A'],
    ['turn-A', 'turn-B'],
  ])('proven refresh leaves material untouched when published turn is %s and active turn is %s', (publishedTurn, activeTurn) => {
    const identity = { tool: 'lark-cli' as const, appId: 'a', userAccessToken: 'old-token', turnId: 'turn-A' };
    writeSessionIdentity(dir, SESSION, { ...identity, turnId: publishedTurn }, 'proven');
    publishActiveTurn(dir, SESSION, activeTurn);
    const before = recallProvenIdentityContent(dir, SESSION, publishedTurn, 'lark-cli');

    expect(refreshSessionIdentity(dir, SESSION,
      { ...identity, userAccessToken: 'new-token' }, 'proven')).toBe(false);
    expect(recallProvenIdentityContent(dir, SESSION, publishedTurn, 'lark-cli')).toEqual(before);
  });

  // The review's (a) regression in the new channel form: the proven turn has
  // no material (never prepared or already collected); a queued turn's
  // material existing nearby changes nothing — the wrapper can only eval what
  // the channel proves, and a missing body is a hard denial.
  it('denies when the proven execution has no material even when another turn is prepared', () => {
    const resolver = join(dir, 'identity-resolver');
    writeFileSync(resolver, '#!/bin/sh\nexit 77\n', { mode: 0o755 });
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool(), 'proven', [resolver]));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-bob', turnId: 'turn-B' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-A');

    const { status, stderr } = runDenied(wrapperPath, {
      PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION,
    });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
    // The proof failure itself is the refusal (the runner exits 77 with a
    // botmux-prefixed diagnostic on stderr); no tool identity is loaded.
    expect(stderr).not.toContain('tok-bob');
    // Bob's turn executes once the channel proves turn-B and serves its body.
    const body = recallProvenIdentityContent(dir, SESSION, 'turn-B', 'lark-cli')!;
    writeFileSync(resolver, `#!/bin/sh\ncat <<'BOTMUX_IDENTITY_EOF'\n${body}\nBOTMUX_IDENTITY_EOF\n`, { mode: 0o755 });
    publishActiveTurn(dir, SESSION, 'turn-B');
    expect(runWrapper(wrapperPath, { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }))
      .toBe('a|tok-bob|');
  });

  // The user-reported false positive: the SAME human keeps talking — their
  // follow-up opens turn-B while turn-A's tail command is still draining.
  // Denying that tail serves nobody (no second principal is protected) and made
  // every self-continuation look like a permission failure. Equal open ids on
  // both sides keep the credential usable.
  it('keeps the credential when turn ids differ but both name the same human', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice', turnId: 'turn-A', openId: 'ou-alice',
    }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-alice', 'turn-A');

    expect(runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION })).toBe('a|tok-alice|');
  });

  // user-home (device-code HOME) identity carries the same principal stamp.
  it('keeps a user-home credential across two of the same person’s turns', () => {
    const personHome = join(dir, 'ph-same');
    mkdirSync(personHome, { recursive: true });
    const homeTool = join(dir, 'real-home-same.sh');
    writeFileSync(homeTool, '#!/bin/sh\nprintf "%s" "$HOME"\n');
    chmodSync(homeTool, 0o755);
    const wrapperPath = join(dir, 'lark-cli-home-same');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', homeTool));
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', mode: 'user-home', home: personHome, turnId: 'turn-A', openId: 'ou-alice',
    }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-alice', 'turn-A');

    expect(runWrapper(wrapperPath, {
      SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION, HOME: '/the/machine/home',
    })).toBe(personHome);
  });

  // The cross-principal guard is the entire reason turn binding exists: it must
  // stay a hard refusal whenever the live turn belongs to a DIFFERENT human.
  it('still refuses when the live turn belongs to a different human', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice', turnId: 'turn-A', openId: 'ou-alice',
    }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-bob');

    const { status } = runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  // Fail closed: a relaxation requires a NAMED equal principal on BOTH sides.
  // A credential stamped before open-id binding existed, or a live turn whose
  // caller is unknown (empty caller file), must never silently pass.
  it.each([
    ['credential carries no open id', undefined, 'ou-alice'],
    ['live turn names no caller', 'ou-alice', undefined],
  ])('refuses same-turn-ids-differ when %s', (_label, credentialOpenId, liveCaller) => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice', turnId: 'turn-A',
      ...(credentialOpenId ? { openId: credentialOpenId } : {}),
    }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, liveCaller);

    const { status } = runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION });
    expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  it('supports an identity published without turn binding', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok' }, 'single');
    expect(runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION })).toBe('a|tok|');
  });

  it('refuses a legacy unstamped identity when the live turn is runAs', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    publishActiveTurn(dir, SESSION, 'trg_runas_live', undefined, 'ou-runas');
    // Simulate a stale legacy write landing after activation. It must not be
    // accepted merely because one side of the turn binding is missing.
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'old-token', openId: 'ou-old',
    }, 'single');
    expect(runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }).status)
      .toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  it('refuses a runAs-stamped identity when the live turn marker is missing', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'runas-token', turnId: 'trg_runas_live', openId: 'ou-runas',
    }, 'single');
    expect(runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }).status)
      .toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  // Proven material may exist for a prepared turn, but the wrapper executes
  // nothing until the channel proves the current execution: a runner that
  // cannot prove denies 77 regardless of what is in memory or on disk.
  it('refuses when the proof channel denies even with prepared proven material', () => {
    const resolver = join(dir, 'identity-resolver-none');
    writeFileSync(resolver, '#!/bin/sh\nexit 77\n', { mode: 0o755 });
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool(), 'proven', [resolver]));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok', turnId: 'turn-A' }, 'proven');
    expect(runDenied(wrapperPath, {
      PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION,
    }).status).toBe(77);
  });

  // The turn marker is bookkeeping between daemon and wrapper; leaking it into
  // the tool's environment would make it look like a real lark-cli setting.
  it('does not leak the turn marker into the tool environment', () => {
    const wrapperPath = join(dir, 'lark-cli');
    const real = join(dir, 'echo-turn.sh');
    writeFileSync(real, '#!/bin/sh\nprintf "[%s][%s]" "$BOTMUX_IDENTITY_TURN" "$BOTMUX_IDENTITY_MODE"\n');
    chmodSync(real, 0o755);
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', real));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'a', userAccessToken: 'tok', turnId: 'turn-A' }, 'single');
    publishActiveTurn(dir, SESSION, 'turn-A');

    expect(runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION })).toBe('[][]');
  });

  it('runs as the bot when bot mode is published', () => {
    const wrapperPath = join(dir, 'lark-cli');
    const real = join(dir, 'bot-tool.sh');
    writeFileSync(real, '#!/bin/sh\nprintf "%s|%s|%s" "$LARKSUITE_CLI_APP_ID" "$LARKSUITE_CLI_APP_SECRET" "$LARKSUITE_CLI_USER_ACCESS_TOKEN"\n');
    chmodSync(real, 0o755);
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', real));
    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', mode: 'bot', appId: 'cli_app', appSecret: 'sec' }, 'single');

    const out = runWrapper(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION });
    expect(out).toBe('cli_app|sec|');
  });

  // A cleared identity must actually stop being used — this is the same
  // guarantee as the clear test, but observed from where it matters.
  it('stops passing an identity once it has been cleared', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    const env = { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION };

    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'u-tok' }, 'single');
    expect(runWrapper(wrapperPath, env)).toBe('cli_app|u-tok|');

    clearSessionIdentity(dir, SESSION, 'lark-cli', undefined, 'single');
    expect(runDenied(wrapperPath, env).status).toBe(IDENTITY_DENIED_EXIT_CODE);
  });

  // Re-reading per invocation is the whole reason this is a file. Same process
  // environment, different identity — no restart involved.
  it('picks up a new identity on the next call without restarting anything', () => {
    const wrapperPath = join(dir, 'lark-cli');
    writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', stubTool()));
    const env = { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION };

    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'tok-alice' }, 'single');
    expect(runWrapper(wrapperPath, env)).toContain('tok-alice');

    writeSessionIdentity(dir, SESSION, { tool: 'lark-cli', appId: 'cli_app', userAccessToken: 'tok-bob' }, 'single');
    expect(runWrapper(wrapperPath, env)).toContain('tok-bob');
  });

  // The wrapper shadows the tool's own name on PATH, so resolving by name would
  // re-enter this script forever.
  it('execs the real binary by absolute path, never by name', () => {
    const script = renderIdentityWrapper('lark-cli', '/opt/homebrew/bin/lark-cli');
    expect(script).toContain("exec '/opt/homebrew/bin/lark-cli' \"$@\"");
    expect(script).not.toMatch(/^exec lark-cli/m);
  });

  it('leaves no scratch variable behind in the tool\'s environment', () => {
    const probe = join(dir, 'probe.sh');
    writeFileSync(probe, '#!/bin/sh\nprintf "%s" "${__botmux_cred-unset}"\n');
    chmodSync(probe, 0o755);
    const wrapperPath = join(dir, 'bytedcli');
    writeFileSync(wrapperPath, renderIdentityWrapper('bytedcli', probe));
    writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: 'jwt' }, 'single');
    const out = execFileSync('/bin/sh', [wrapperPath], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION },
    });
    expect(out).toBe('unset');
  });

  describe('wrapper ignores inherited identity env (defence in depth)', () => {
    it('does not let a forged inherited OPEN_ID/TURN flip a cross-principal refusal', () => {
      const wrapperPath = join(dir, 'lark-cli');
      const real = join(dir, 'real-tool.sh');
      writeFileSync(real, '#!/bin/sh\nprintf "%s|%s|%s" "$LARKSUITE_CLI_APP_ID" "$LARKSUITE_CLI_USER_ACCESS_TOKEN" "$*"\n');
      chmodSync(real, 0o755);
      writeFileSync(wrapperPath, renderIdentityWrapper('lark-cli', real));
      writeSessionIdentity(dir, SESSION, {
        tool: 'lark-cli', appId: 'a', userAccessToken: 'tok-alice', turnId: 'turn-A',
      }, 'single');
      publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-bob');

      // The credential names turn-A, the live turn is Bob's turn-B: refused.
      expect(runDenied(wrapperPath, { SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION }).status)
        .toBe(IDENTITY_DENIED_EXIT_CODE);
      // Load-bearing case: the credential carries NO stamp, so were an inherited
      // OPEN_ID allowed to survive it would name exactly the live caller and flip
      // this refusal into an allowance. Clearing the inherited copy prevents it.
      const { status } = runDenied(wrapperPath, {
        SESSION_DATA_DIR: dir, BOTMUX_SESSION_ID: SESSION,
        BOTMUX_IDENTITY_OPEN_ID: 'ou-bob', BOTMUX_IDENTITY_TURN: 'turn-B',
      });
      expect(status).toBe(IDENTITY_DENIED_EXIT_CODE);
    });
  });
});

describe('refreshSessionIdentity (real files, no mock)', () => {
  const identity = { tool: 'lark-cli' as const, appId: 'a', userAccessToken: 'old-token' };

  // THE regression this PR must fix: `renderIdentityEnv` appends the OPEN_ID
  // line AFTER TURN for every principal-stamped identity, so a suffix CAS on
  // `BOTMUX_IDENTITY_TURN=…` is false for exactly the files that feature
  // produces. A stamped, same-turn refresh must succeed.
  it('succeeds for a stamped identity in the same turn', () => {
    writeSessionIdentity(dir, SESSION, { ...identity, turnId: 'turn-A', openId: 'ou-alice' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-A', undefined, 'ou-alice');

    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou-alice',
    }, 'proven')).toBe(true);
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-A', 'lark-cli')!)
      .toContain("'fresh'");
  });

  // Same human, rotated turn (their own follow-up): the token may be handed to
  // the live turn, and the refreshed file must keep its stamp or the NEXT
  // rotation would regress to a hard refusal.
  it('succeeds and keeps the stamp when the same principal holds the live turn', () => {
    // The accept of the follow-up already re-published the identity for turn-B;
    // refresh then hands it the freshly granted token.
    writeSessionIdentity(dir, SESSION, { ...identity, turnId: 'turn-B', openId: 'ou-alice' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-alice');

    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-B', openId: 'ou-alice',
    }, 'proven')).toBe(true);
    const body = recallProvenIdentityContent(dir, SESSION, 'turn-B', 'lark-cli')!;
    expect(body).toContain("BOTMUX_IDENTITY_OPEN_ID='ou-alice'");
    expect(body).toContain("BOTMUX_IDENTITY_TURN='turn-B'");
  });

  // A file stamped for one principal must not be refreshed into another's.
  it('refuses to restamp a different principal', () => {
    writeSessionIdentity(dir, SESSION, { ...identity, turnId: 'turn-A', openId: 'ou-alice' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-A', undefined, 'ou-alice');

    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou-bob',
    }, 'proven')).toBe(false);
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-A', 'lark-cli')!)
      .toContain("'old-token'");
  });

  // The first-authorization path: the denial file has no OPEN_ID line, so a
  // hard "must carry the stamp" rule would break the very grant this PR wants
  // to hand over. Unstamped is "no evidence of a mismatch", not a refusal.
  it('allows refreshing an unstamped (first-authorization) file', () => {
    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', mode: 'denied', turnId: 'turn-A', message: 'authorize first',
    }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-A', undefined, 'ou-alice');

    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou-alice',
    }, 'proven')).toBe(true);
  });

  it('refreshes the retained identity when the executing envelope belongs to another turn', () => {
    const path = writeSessionIdentity(dir, SESSION, { ...identity, turnId: 'turn-A', openId: 'ou-alice' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-alice', 'turn-A');
    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou-alice',
    }, 'proven')).toBe(true);
    expect(recallProvenIdentityContent(dir, SESSION, 'turn-A', 'lark-cli')!).toContain("'fresh'");
  });

  it.each([
    ['stamped', 'ou_peer_bot'], ['denied', 'ou_peer_bot'],
    ['stamped', undefined], ['denied', undefined],
  ] as const)('refreshes an authorized human identity from %s while execution caller is %s', (mode, caller) => {
    const path = writeSessionIdentity(dir, SESSION, mode === 'denied' ? {
      tool: 'lark-cli', mode: 'denied', turnId: 'turn-A', message: 'authorize first',
    } : { ...identity, turnId: 'turn-A', openId: 'ou_alice_target' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-A', undefined, caller);
    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou_alice_target',
    }, 'proven')).toBe(true);
    const body = recallProvenIdentityContent(dir, SESSION, 'turn-A', 'lark-cli')!;
    expect(body).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN='fresh'");
    expect(body).toContain("BOTMUX_IDENTITY_OPEN_ID='ou_alice_target'");
  });

  it('refuses when the live turn has moved on to a different id', () => {
    writeSessionIdentity(dir, SESSION, { ...identity, turnId: 'turn-A', openId: 'ou-alice' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-B', undefined, 'ou-alice');

    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou-alice',
    }, 'proven')).toBe(false);
  });

  // The active-turn file is TWO lines (turn, caller). A CAS that runs `.trim()`
  // over the whole body and compares to the turn id would never match — pin the
  // first-line read semantics.
  it('reads only the first line of the two-line active-turn file', () => {
    writeSessionIdentity(dir, SESSION, { ...identity, turnId: 'turn-A', openId: 'ou-alice' }, 'proven');
    publishActiveTurn(dir, SESSION, 'turn-A', undefined, 'ou-alice');
    expect(readFileSync(sessionActiveTurnPath(dir, SESSION), 'utf8').split('\n').slice(0, 2)).toEqual(['turn-A', 'ou-alice']);

    expect(refreshSessionIdentity(dir, SESSION, {
      ...identity, userAccessToken: 'fresh', turnId: 'turn-A', openId: 'ou-alice',
    }, 'proven')).toBe(true);
  });
});

describe('active-turn file is one atomic (turn, caller) pair', () => {
  it('publishes both values in a single file, with the caller as line 2', () => {
    publishActiveTurn(dir, SESSION, 'turn-A', 3, 'ou-alice');
    expect(readFileSync(sessionActiveTurnPath(dir, SESSION), 'utf8').split('\n').slice(0, 2)).toEqual(['turn-A', 'ou-alice']);
  });

  it('writes an empty caller line when the principal is unknown', () => {
    publishActiveTurn(dir, SESSION, 'turn-A');
    expect(readFileSync(sessionActiveTurnPath(dir, SESSION), 'utf8').split('\n').slice(0, 2)).toEqual(['turn-A', '']);
  });
  it('runAs activation removes the old single snapshot but same-turn rewrites preserve its replacement', () => {
    publishActiveTurn(dir, SESSION, 'om_old', undefined, 'ou-old');
    const path = writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'old-token', turnId: 'om_old', openId: 'ou-old',
    }, 'single');

    publishActiveTurn(dir, SESSION, 'trg_runas_new', undefined, 'ou-runas');
    expect(existsSync(path)).toBe(false);

    writeSessionIdentity(dir, SESSION, {
      tool: 'lark-cli', appId: 'a', userAccessToken: 'runas-token', turnId: 'trg_runas_new', openId: 'ou-runas',
    }, 'single');
    publishActiveTurn(dir, SESSION, 'trg_runas_new', undefined, 'ou-runas');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('runas-token');
  });

  it('runAs snapshot invalidation failure escapes before the old live marker changes', () => {
    publishActiveTurn(dir, SESSION, 'om_old', undefined, 'ou-old');
    const before = readFileSync(sessionActiveTurnPath(dir, SESSION), 'utf8');
    mkdirSync(sessionIdentityPath(dir, SESSION, 'lark-cli'));
    expect(() => publishActiveTurn(dir, SESSION, 'trg_runas_new', undefined, 'ou-runas')).toThrow();
    expect(readFileSync(sessionActiveTurnPath(dir, SESSION), 'utf8')).toBe(before);
  });
  it('runAs marker-write failure escapes while an ordinary turn keeps best-effort behavior', () => {
    mkdirSync(sessionActiveTurnPath(dir, SESSION), { recursive: true });
    expect(() => publishActiveTurn(dir, SESSION, 'trg_runas_new', undefined, 'ou-runas')).toThrow();
    expect(() => publishActiveTurn(dir, SESSION, 'om_old', undefined, 'ou-old')).not.toThrow();
  });
});

describe('installIdentityWrapper', () => {
  it('installs an executable wrapper', () => {
    const binDir = join(dir, 'bin');
    const path = installIdentityWrapper(binDir, 'lark-cli', '/usr/local/bin/lark-cli');
    expect(path).toBe(join(binDir, 'lark-cli'));
    expect(statSync(path!).mode & 0o777).toBe(0o755);
    expect(identityWrapperInstalled(binDir, 'lark-cli')).toBe(true);
  });

  // A wrapper pointing at a binary that is not there would turn "tool not
  // installed" into a confusing wrapper error.
  it('installs nothing when the real tool is absent', () => {
    const binDir = join(dir, 'bin');
    expect(installIdentityWrapper(binDir, 'bytedcli', null)).toBeNull();
    expect(identityWrapperInstalled(binDir, 'bytedcli')).toBe(false);
  });
});

// Git over HTTPS to Codebase authenticates with a Codebase JWT, which git mints
// via GIT_ASKPASS and which reads none of the identity env vars. Without this
// helper, work pushed on someone's behalf would carry the machine's identity —
// and "who opened this MR" is the attribution that matters most.
describe('renderGitAskpassScript / installGitAskpass', () => {
  function runAskpass(scriptPath: string, prompt: string): string {
    return execFileSync('/bin/sh', [scriptPath, prompt], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
  }

  it('answers the username prompt with git\'s expected sentinel', () => {
    const p = join(dir, 'askpass');
    writeFileSync(p, renderGitAskpassScript('/bin/false'));
    expect(runAskpass(p, "Username for 'https://git.example.com': ")).toBe('x-access-token');
  });

  // Parses the real bytedcli response shape: {"status":…,"data":{"jwt":"…"}}.
  it('extracts the JWT for the password prompt', () => {
    const stub = join(dir, 'bytedcli-stub.sh');
    writeFileSync(stub, '#!/bin/sh\nprintf \'%s\' \'{"status":"success","data":{"jwt":"a.b.c"},"error":null}\'\n');
    chmodSync(stub, 0o755);
    const p = join(dir, 'askpass');
    writeFileSync(p, renderGitAskpassScript(stub));
    expect(runAskpass(p, "Password for 'https://x@git.example.com': ")).toBe('a.b.c');
  });

  // No credentials must produce an empty answer, which git reports as an auth
  // failure — not a shell error that looks like a botmux bug.
  it('answers empty when no JWT can be minted', () => {
    const stub = join(dir, 'failing.sh');
    writeFileSync(stub, '#!/bin/sh\nexit 1\n');
    chmodSync(stub, 0o755);
    const p = join(dir, 'askpass');
    writeFileSync(p, renderGitAskpassScript(stub));
    expect(runAskpass(p, 'Password: ')).toBe('');
  });

  // Pointing at the WRAPPED bytedcli is what makes git inherit the per-turn
  // identity — a helper aimed at the real binary would silently use the
  // machine's own SSO session instead.
  it('installs pointing at the wrapped bytedcli, not the real binary', () => {
    const binDir = join(dir, 'bin');
    const path = installGitAskpass(binDir, true);
    expect(path).toBe(join(binDir, 'botmux-git-askpass'));
    expect(readFileSync(path!, 'utf8')).toContain(join(binDir, 'bytedcli'));
    expect(statSync(path!).mode & 0o777).toBe(0o755);
  });

  it('installs nothing when bytedcli is not wrapped for this session', () => {
    expect(installGitAskpass(join(dir, 'bin'), false)).toBeNull();
  });

  // The helper is reached FROM git, and bytedcli shells out to git for repo
  // context. Without resetting the config that inner git re-reads the very
  // credential helper that invoked us — recursing, or silently taking an SSH
  // path that authenticates as the machine instead of the person.
  it('neutralizes git config and SSH before calling bytedcli', () => {
    const script = renderGitAskpassScript('/usr/local/bin/bytedcli');
    expect(script).toContain('GIT_CONFIG_COUNT=0');
    expect(script).toContain('GIT_SSH_COMMAND=false');
  });

  it('falls back to the exchange endpoint when bytedcli yields nothing', () => {
    const failing = join(dir, 'no-token.sh');
    writeFileSync(failing, '#!/bin/sh\nexit 1\n');
    chmodSync(failing, 0o755);
    // Stub `curl` on PATH so the fallback is exercised without a network call.
    const stubBin = join(dir, 'stub-bin');
    mkdirSync(stubBin, { recursive: true });
    writeFileSync(join(stubBin, 'curl'),
      '#!/bin/sh\nprintf \'%s\' \'{"code":0,"data":{"code_base_token":"from-exchange"}}\'\n');
    chmodSync(join(stubBin, 'curl'), 0o755);

    const p = join(dir, 'askpass');
    writeFileSync(p, renderGitAskpassScript(failing, 'https://exchange.example.com/token'));
    const out = execFileSync('/bin/sh', [p, 'Password: '], {
      encoding: 'utf8',
      env: { PATH: `${stubBin}:/usr/bin:/bin`, BYTEDCLI_USER_CLOUD_JWT: 'a.b.c' },
    });
    expect(out).toBe('from-exchange');
  });

  // No cloud JWT means there is nothing to exchange — it must not call out with
  // an empty credential and must still answer empty rather than erroring.
  it('skips the fallback when there is no cloud JWT to exchange', () => {
    const failing = join(dir, 'no-token2.sh');
    writeFileSync(failing, '#!/bin/sh\nexit 1\n');
    chmodSync(failing, 0o755);
    const p = join(dir, 'askpass2');
    writeFileSync(p, renderGitAskpassScript(failing, 'https://exchange.example.com/token'));
    const out = execFileSync('/bin/sh', [p, 'Password: '], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
    expect(out).toBe('');
  });

  // A JWT in a remote URL would persist in .git/config and leak into any error
  // message git prints.
  it('never embeds the token in a URL or writes it to disk', () => {
    const script = renderGitAskpassScript('/usr/local/bin/bytedcli');
    expect(script).not.toMatch(/https:\/\/\S*\$/);
    expect(script).not.toMatch(/>\s*\/tmp|>\s*\$TMPDIR|tee /);
  });
});

// SSH remotes are the quiet escape hatch: a repo cloned over SSH keeps using the
// machine's key, the push lands under the host's identity, and nothing reports a
// problem. Rewriting to HTTPS for the configured host closes that path.
describe('gitIdentityConfigEnv', () => {
  it('binds the helper to one host and rewrites its SSH remotes', () => {
    const env = gitIdentityConfigEnv('/tmp/askpass', 'code.example.com');
    const pairs: Record<string, string> = {};
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) {
      pairs[env[`GIT_CONFIG_KEY_${i}`]] = env[`GIT_CONFIG_VALUE_${i}`];
    }
    expect(pairs['credential.https://code.example.com.helper']).toContain('/tmp/askpass');
    expect(pairs['url.https://code.example.com/.insteadOf']).toBeDefined();
  });

  it('declares a count matching the entries, so git reads them all', () => {
    const env = gitIdentityConfigEnv('/tmp/askpass', 'code.example.com');
    const count = Number(env.GIT_CONFIG_COUNT);
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      expect(env[`GIT_CONFIG_KEY_${i}`]).toBeTruthy();
      expect(env[`GIT_CONFIG_VALUE_${i}`]).toBeTruthy();
    }
    expect(env[`GIT_CONFIG_KEY_${count}`]).toBeUndefined();
  });
});


describe('tool-owning process identity environment', () => {
  it('intercepts login-shell commands before viewer startup, then follows each turn and revocation', () => {
    const bin = join(dir, 'real-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bytedcli'), '#!/bin/sh\nprintf "%s" "$BYTEDCLI_USER_CLOUD_JWT"\n', { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { HOME: dir, PATH: `${bin}:/usr/bin:/bin` };
    prepareTriggerUserCliEnv(env, dir, SESSION, { enabled: true, tools: ['bytedcli'] }, () => {});
    const run = () => execFileSync('/bin/bash', ['-lc', 'bytedcli x'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    // No native/viewer CLI has been spawned. The model-owning process already
    // rejects absent identity rather than reaching the unwrapped binary.
    expect(run).toThrow();
    for (const [turnId, jwt] of [['turn-a', 'user-a-jwt'], ['turn-b', 'user-b-jwt']]) {
      writeSessionIdentity(dir, SESSION, { tool: 'bytedcli', cloudJwt: jwt, turnId });
      publishActiveTurn(dir, SESSION, turnId);
      expect(run()).toBe(jwt);
      expect(env.BYTEDCLI_USER_CLOUD_JWT).toBeUndefined();
    }
    clearSessionIdentity(dir, SESSION, 'bytedcli', undefined, 'single');
    expect(run).toThrow();
    expect(env.GIT_ASKPASS).toBeTruthy();
  });

  it('leaves an ungoverned process environment untouched', () => {
    const env = { PATH: '/usr/bin:/bin' };
    prepareTriggerUserCliEnv(env, dir, SESSION, undefined, () => {});
    expect(env).toEqual({ PATH: '/usr/bin:/bin' });
  });
});

// Merge regression for PR #4055 + #4040 (review P2): the git wrapper install
// condition must not write a real_git='' wrapper in strict mode when no git is
// visible on the initial PATH, or it would intercept a git added by a later
// login-shell PATH and fail with 126. Webhook mode keeps the dynamic PATH search.
describe('git wrapper install PATH boundary', () => {
  it('strict mode without an initial git installs no empty-real_git wrapper, so a later PATH git is reachable', async () => {
    // The strict broker entry resolves only under the Bun/TS runner context (same
    // harness as test/bytedcli-strict-runtime.test.ts); the regression is in the
    // wrapper install condition inside prepareTriggerUserCliEnv.
    const { spawnSyncBunTsEvalWithRepoImports } = await import('./helpers/ts-runner.js');
    const result = spawnSyncBunTsEvalWithRepoImports(`
      import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join, delimiter } from 'node:path';
      import { spawnSync } from 'node:child_process';
      import { prepareTriggerUserCliEnv, sessionIdentityBinDir } from './src/core/cli-identity.ts';
      const root = mkdtempSync(join(tmpdir(), 'git-late-path-strict-'));
      try {
        const emptyBin = join(root, 'empty-bin');
        mkdirSync(emptyBin, { recursive: true });
        const lateBin = join(root, 'late-bin');
        mkdirSync(lateBin, { recursive: true });
        writeFileSync(join(lateBin, 'git'), '#!/bin/sh\\necho late-real-git\\n', { mode: 0o755 });
        const env = { PATH: emptyBin, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
        const policy = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor', gitHost: 'code.example.com' };
        prepareTriggerUserCliEnv(env, root, 'sess-abc123', policy, () => {}, 'proven',
          { appId: 'app', ipcPort: 1 }, { loopbackShared: true });
        const wrapperDir = sessionIdentityBinDir(root, 'sess-abc123');
        if (existsSync(join(wrapperDir, 'git'))) throw new Error('strict mode installed an empty-real_git git wrapper');
        const probe = spawnSync('git', ['--version'], {
          encoding: 'utf8',
          env: { ...process.env, PATH: wrapperDir + delimiter + lateBin },
        });
        if (probe.status !== 0 || probe.stdout.trim() !== 'late-real-git') {
          throw new Error('late PATH git unreachable: status=' + probe.status + ' stdout=' + probe.stdout + ' stderr=' + probe.stderr);
        }
        process.stdout.write('strict-late-path-ok');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    `, { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toBe('strict-late-path-ok');
  });

  it('webhook mode still installs the dynamic-PATH git wrapper when no git is on the initial PATH', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-late-path-webhook-'));
    try {
      const emptyBin = join(root, 'empty-bin');
      mkdirSync(emptyBin, { recursive: true });
      const lateBin = join(root, 'late-bin');
      mkdirSync(lateBin, { recursive: true });
      writeFileSync(join(lateBin, 'git'), '#!/bin/sh\necho webhook-late-git\n', { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { PATH: emptyBin, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
      const policy: any = {
        enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'],
        bytecloudExecution: 'trigger-user', gitHost: 'code.example.com',
      };
      prepareTriggerUserCliEnv(env, root, SESSION, policy, () => {}, 'proven',
        { appId: 'app', ipcPort: 1 }, { loopbackShared: true });
      const wrapperDir = sessionIdentityBinDir(root, SESSION);
      expect(existsSync(join(wrapperDir, 'git'))).toBe(true);
      expect(existsSync(join(wrapperDir, 'botmux-webhook-git-credential'))).toBe(true);
      const probe = spawnSync(join(wrapperDir, 'git'), ['--version'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${lateBin}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(probe.status, String(probe.stderr)).toBe(0);
      expect(probe.stdout.trim()).toContain('webhook-late-git');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
