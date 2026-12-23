/**
 * Regression test: tmux subcommands must not inherit `$TMUX` / `$TMUX_PANE`
 * from the parent process.
 *
 * Failure mode this guards against:
 *   - User starts `botmux start` from inside a tmux session.
 *   - tmux exports TMUX=/tmp/tmux-1001/default,<pid>,<id> to the daemon env.
 *   - Daemon spawns worker → worker inherits TMUX.
 *   - User's terminal tmux later dies (logged out / server killed / /tmp wiped).
 *   - Every `tmux <cmd>` from worker walks TMUX first → "error connecting to
 *     /tmp/tmux-1001/default (No such file or directory)" gets emitted to
 *     stderr, which the daemon's worker.stderr handler logs every poll.
 *   - User's own `tmux -V` / `tmux new-session` works fine from a fresh shell
 *     (no stale TMUX), so the bug looks unreproducible from their side.
 *
 * The fix is `tmuxEnv(env?)` — strips TMUX / TMUX_PANE and is the env every
 * tmux invocation in the codebase MUST pass.
 */
import { describe, it, expect } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeTmuxFunctional, scrubTmuxServerGlobalEnv, tmuxEnv } from '../src/setup/ensure-tmux.js';
import { installLoginShellPathShim } from '../src/core/cli-identity.js';
import { isExecutable } from '../src/utils/executable.js';
import {
  BOTMUX_INJECTED_ENV_KEYS,
  PROXY_ENV_KEYS,
  REDACTED_CHILD_ENV_KEYS,
  isBotmuxManagedTmuxEnvKey,
  isBotmuxManagedTmuxServerGlobalEnvKey,
} from '../src/utils/child-env.js';

describe('tmuxEnv()', () => {
  it('strips TMUX and TMUX_PANE from the env', () => {
    const stripped = tmuxEnv({
      TMUX: '/tmp/tmux-99999/missing,12345,0',
      TMUX_PANE: '%99',
      PATH: '/usr/bin',
      LANG: 'en_US.UTF-8',
    });
    expect(stripped.TMUX).toBeUndefined();
    expect(stripped.TMUX_PANE).toBeUndefined();
    expect(stripped.PATH?.split(':')[0]).toBe('/usr/bin');
    expect(stripped.PATH).toContain('/opt/homebrew/bin');
    expect(stripped.LANG).toBe('en_US.UTF-8');
  });

  it('strips only Trae git-attribution injection before contacting tmux', () => {
    const stripped = tmuxEnv({
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '.githooks',
      TRAE_GIT_ATTRIBUTION_HELPER: '/old/traex',
    });
    // The Trae entry is filtered first; tmuxEnv then applies its pre-existing
    // rule that no per-turn GIT_CONFIG slots may seed a shared tmux server.
    expect(stripped.GIT_CONFIG_COUNT).toBeUndefined();
    expect(stripped.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(stripped.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(stripped.GIT_CONFIG_KEY_1).toBeUndefined();
    expect(stripped.TRAE_GIT_ATTRIBUTION_HELPER).toBeUndefined();
  });

  it('leaves TMUX_TMPDIR alone (user override, not tmux-injected)', () => {
    const stripped = tmuxEnv({
      TMUX: '/tmp/tmux-99999/missing,12345,0',
      TMUX_TMPDIR: '/custom/tmp',
    });
    expect(stripped.TMUX).toBeUndefined();
    expect(stripped.TMUX_TMPDIR).toBe('/custom/tmp');
  });

  it('strips botmux session/bot-scoped vars so they never seed the tmux server global env', () => {
    // The leak this guards against: the first `tmux new-session` copies its
    // client env into the server's *global* env, which then bleeds into the
    // user's own co-tenant tmux sessions → a plain Claude Code there inherits
    // BOTMUX_SESSION_ID/CHAT_ID and misroutes its AskUserQuestion hook to Lark.
    const stripped = tmuxEnv({
      BOTMUX: '1',
      BOTMUX_SESSION_ID: '190222fc-bc5f-4481-849b-6161901b8506',
      BOTMUX_CHAT_ID: 'oc_abc',
      BOTMUX_MCP_GATEWAY_SOCKET: '/tmp/botmux-mcp/session/gateway.sock',
      BOTMUX_MCP_GATEWAY_REQUIRED: '1',
      BOTMUX_LARK_APP_ID: 'cli_x',
      BOTMUX_ROOT_MESSAGE_ID: 'om_x',
      BOTMUX_BOT_INDEX: '12',           // daemon-internal, swept by the BOTMUX prefix
      BOTMUX_QUIET_RESTART: '1',
      SESSION_DATA_DIR: '/root/.botmux/data',
      IS_SANDBOX: '1',
      CLAUDE_CONFIG_DIR: '/root/.seed/.claude-runtime',
      CODEX_HOME: '/root/.codex-bot',
      HERMES_HOME: '/root/.hermes-bot',
      HERMES_BOTMUX_SOURCE_HOME: '/root/.hermes-source',
      HERMES_BOTMUX_PROFILES_ROOT: '/root/.hermes-profiles',
      CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: '2147483647',
      CJADK_INTERACTIVE: '0',
      __OWNER_OPEN_ID: 'ou_x',
      LARK_APP_ID: 'cli_bot',           // bare creds must not seed the global either
      LARK_APP_SECRET: 'secret',
      CLAUDECODE: '1',
      // Claude session markers: seeded into the server global they flip
      // transcript saving OFF in every pane's CLI (CLAUDE_CODE_CHILD_SESSION).
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_SESSION_ID: 'e48f97c3-dead-dead-dead-parent-session',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_EXECPATH: '/stale/claude.exe',
      CLAUDE_PID: '41028',
      // Legit passthrough — the tmux client still needs these.
      PATH: '/usr/bin',
      HOME: '/root',
      LANG: 'en_US.UTF-8',
      TERM: 'tmux-256color',
    });
    for (const leaked of [
      'BOTMUX', 'BOTMUX_SESSION_ID', 'BOTMUX_CHAT_ID', 'BOTMUX_LARK_APP_ID',
      'BOTMUX_MCP_GATEWAY_SOCKET', 'BOTMUX_MCP_GATEWAY_REQUIRED',
      'BOTMUX_LINK_REF_TURN_MODE', 'BOTMUX_HOST_RELAY_AUTHORIZED',
      'BOTMUX_ROOT_MESSAGE_ID', 'BOTMUX_BOT_INDEX', 'BOTMUX_QUIET_RESTART',
      'SESSION_DATA_DIR', 'IS_SANDBOX', 'CLAUDE_CONFIG_DIR', '__OWNER_OPEN_ID',
      'CODEX_HOME', 'HERMES_HOME', 'HERMES_BOTMUX_SOURCE_HOME',
      'HERMES_BOTMUX_PROFILES_ROOT', 'CLAUDE_CODE_RESUME_TOKEN_THRESHOLD',
      'CJADK_INTERACTIVE',
      'LARK_APP_ID', 'LARK_APP_SECRET', 'CLAUDECODE',
      'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID',
    ]) {
      expect(stripped[leaked]).toBeUndefined();
    }
    // Non-botmux env the tmux client legitimately needs survives.
    expect(stripped.HOME).toBe('/root');
    expect(stripped.LANG).toBe('en_US.UTF-8');
    expect(stripped.TERM).toBe('tmux-256color');
    expect(stripped.PATH?.split(':')[0]).toBe('/usr/bin');
  });

  it('restores only a managed identity SHELL for the client and drops it when no original is usable', () => {
    const shim = '/tmp/data/cli-identity/one.bin/shell/bash';
    expect(tmuxEnv({ PATH: '/usr/bin', SHELL: shim, BOTMUX_IDENTITY_ORIG_SHELL: '/bin/bash' }).SHELL)
      .toBe('/bin/bash');
    expect(tmuxEnv({ PATH: '/usr/bin', SHELL: shim }).SHELL).toBeUndefined();
    expect(tmuxEnv({
      PATH: '/usr/bin', SHELL: shim,
      BOTMUX_IDENTITY_ORIG_SHELL: '/tmp/data/cli-identity/other.bin/shell/bash',
    }).SHELL).toBeUndefined();
    expect(tmuxEnv({ PATH: '/usr/bin', SHELL: '/bin/zsh', BOTMUX_IDENTITY_ORIG_SHELL: '/bin/bash' }).SHELL)
      .toBe('/bin/zsh');
  });

  it('does not strip lookalike keys that merely contain "BOTMUX" mid-name', () => {
    // The sweep is a prefix match (startsWith), not a substring match, so a
    // user var like MY_BOTMUX_HINT is left untouched.
    const stripped = tmuxEnv({ MY_BOTMUX_HINT: 'keep', PATH: '/usr/bin' });
    expect(stripped.MY_BOTMUX_HINT).toBe('keep');
  });

  it('classifies every per-pane and redacted key as tmux-managed', () => {
    for (const key of [...BOTMUX_INJECTED_ENV_KEYS, ...REDACTED_CHILD_ENV_KEYS]) {
      expect(isBotmuxManagedTmuxEnvKey(key), key).toBe(true);
    }
  });

  it('strips SSL_CERT_FILE from the tmux CLIENT env but never from the server global env', () => {
    // Client-side strip: a daemon-side CA bundle must not be seeded into the
    // shared server's global table. Server-global scrub: must NOT include it,
    // or daemon startup would delete a CA bundle the user set on their own tmux
    // server — for every CLI, on every platform (same rule as the proxy keys).
    expect(isBotmuxManagedTmuxEnvKey('SSL_CERT_FILE')).toBe(true);
    expect(isBotmuxManagedTmuxServerGlobalEnvKey('SSL_CERT_FILE')).toBe(false);
    for (const key of PROXY_ENV_KEYS) {
      expect(isBotmuxManagedTmuxEnvKey(key), key).toBe(true);
      expect(isBotmuxManagedTmuxServerGlobalEnvKey(key), key).toBe(false);
    }
  });

  it('does not classify GitHub tokens as botmux-owned tmux server-global keys', () => {
    expect(isBotmuxManagedTmuxServerGlobalEnvKey('GITHUB_TOKEN')).toBe(false);
    expect(isBotmuxManagedTmuxServerGlobalEnvKey('GH_TOKEN')).toBe(false);
    for (const key of [
      'BOTMUX_SESSION_ID', 'LARK_APP_ID', 'LARK_APP_SECRET', 'CLAUDECODE',
      // Claude session markers ARE repairable out of a running server: in a
      // GLOBAL env table they can only be stale (seeded by whatever process
      // booted the server), unlike a user's general-purpose tokens.
      'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID',
    ]) {
      expect(isBotmuxManagedTmuxServerGlobalEnvKey(key), key).toBe(true);
    }
  });

  it('classifies every proxy key as tmux client-managed (stripped by tmuxEnv)', () => {
    // PROXY_ENV_KEYS are in TMUX_CLIENT_STRIP_KEYS so botmux never seeds the
    // shared tmux server's global env with daemon-side proxy (which may carry
    // embedded credentials) and leaks it to the user's own interactive panes.
    for (const key of PROXY_ENV_KEYS) {
      expect(isBotmuxManagedTmuxEnvKey(key), key).toBe(true);
    }
  });

  it('does not classify proxy keys as botmux-owned tmux server-global keys', () => {
    // PROXY_ENV_KEYS are deliberately NOT in TMUX_SERVER_GLOBAL_SCRUB_KEYS:
    // scrubTmuxServerGlobalEnv must not delete proxy config the user set on
    // their own tmux server. Per-pane injection reads opts.env directly, so
    // the client-side strip above doesn't affect botmux's own sessions.
    for (const key of PROXY_ENV_KEYS) {
      expect(isBotmuxManagedTmuxServerGlobalEnvKey(key), key).toBe(false);
    }
  });

  it('is safe to call with no args (defaults to process.env)', () => {
    const stripped = tmuxEnv();
    expect(stripped.TMUX).toBeUndefined();
    expect(stripped.TMUX_PANE).toBeUndefined();
    expect(stripped.PATH).toContain('/opt/homebrew/bin');
    if (process.env.PATH) {
      expect(stripped.PATH?.startsWith(process.env.PATH.split(':')[0]!)).toBe(true);
    }
  });

  it('does not mutate the input env', () => {
    const input: NodeJS.ProcessEnv = { TMUX: '/dead/socket,1,1', PATH: '/usr/bin' };
    tmuxEnv(input);
    expect(input.TMUX).toBe('/dead/socket,1,1');
  });

  it('adds common Homebrew tmux paths for daemon/pm2 environments with a sparse PATH', () => {
    const stripped = tmuxEnv({ PATH: '/usr/bin' });
    expect(stripped.PATH).toBe('/usr/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/bin:/usr/sbin:/sbin');
  });
});

describe('tmux subcommand with stale $TMUX', () => {
  // Only run when tmux is actually available — CI containers may not have it.
  const tmuxAvailable = (() => {
    try {
      execSync('tmux -V', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!tmuxAvailable)(
    'reproduces the bug: bare execSync with stale TMUX leaks stderr to parent',
    () => {
      // This is the BEFORE state — proves the failure mode is real.
      const result = spawnSync('node', ['-e', `
        process.env.TMUX = '/tmp/tmux-99999/missing,12345,0';
        try {
          require('node:child_process').execSync('tmux display-message -p "#{pane_pid}"', {
            encoding: 'utf-8',
            timeout: 3000,
          });
        } catch { /* expected: status 1 */ }
      `], { encoding: 'utf-8', timeout: 10_000 });
      // Bug: tmux's "error connecting to" message lands in parent stderr.
      expect(result.stderr).toMatch(/error connecting to .*missing/);
    },
  );

  it.skipIf(!tmuxAvailable)(
    'fix: tmuxEnv() + explicit pipe stdio keeps parent stderr clean',
    () => {
      // This is the AFTER state — the helper plus explicit stdio together.
      const result = spawnSync('node', [
        '--import',
        'data:text/javascript,import { register } from "node:module"; import { pathToFileURL } from "node:url"; register("ts-node/esm", pathToFileURL("./"));',
        '-e', `
          process.env.TMUX = '/tmp/tmux-99999/missing,12345,0';
          const { execSync } = require('node:child_process');
          // Same call shape used in tmux-backend.getChildPid after the fix.
          try {
            execSync('tmux display-message -p "#{pane_pid}"', {
              encoding: 'utf-8',
              stdio: ['pipe', 'pipe', 'pipe'],
              timeout: 3000,
              env: (() => { const { TMUX, TMUX_PANE, ...rest } = process.env; return rest; })(),
            });
          } catch (err) {
            // Stderr should be in err.stderr (captured), NOT leaked to parent.
            process.stdout.write('captured-stderr-len=' + (err.stderr || '').length + '\\n');
          }
        `,
      ], { encoding: 'utf-8', timeout: 10_000 });
      // The fix: parent stderr is clean even when the child errors out.
      expect(result.stderr).not.toMatch(/error connecting to/);
    },
  );

  it.skipIf(!tmuxAvailable)(
    'probeTmuxFunctional() ignores stale $TMUX and reports the real install state',
    () => {
      // The probe used to be `tmux -V` (already version-only, but still
      // inherited TMUX which is fine for -V). After the helper it explicitly
      // strips TMUX so even if a future probe added a `new-session` step
      // (which we DID add), it doesn't accidentally target a dead server.
      const before = process.env.TMUX;
      process.env.TMUX = '/tmp/tmux-99999/missing,12345,0';
      try {
        const result = probeTmuxFunctional();
        // Either ok (most CI machines) or a *reason* — but never the stale
        // socket path, which would prove we still walked $TMUX.
        if (!result.ok) {
          expect(result.reason).not.toMatch(/\/tmp\/tmux-99999/);
        }
      } finally {
        if (before === undefined) delete process.env.TMUX;
        else process.env.TMUX = before;
      }
    },
  );

  it.skipIf(!tmuxAvailable)(
    'probeTmuxFunctional() removes its disposable probe socket',
    () => {
      const beforeTmpdir = process.env.TMUX_TMPDIR;
      const probeTmpdir = mkdtempSync(join(tmpdir(), 'botmux-tmux-probe-'));
      process.env.TMUX_TMPDIR = probeTmpdir;

      try {
        const result = probeTmuxFunctional();
        if (!result.ok) return;

        const socketDir = join(probeTmpdir, `tmux-${process.getuid?.() ?? 0}`);
        const probeSockets = readdirSync(socketDir, { withFileTypes: true })
          .filter(entry => entry.name.startsWith('bmx-probe-'))
          .map(entry => entry.name);
        expect(probeSockets).toEqual([]);
      } finally {
        if (beforeTmpdir === undefined) delete process.env.TMUX_TMPDIR;
        else process.env.TMUX_TMPDIR = beforeTmpdir;
        rmSync(probeTmpdir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!tmuxAvailable)(
    'identity Bash shim stays pane-local and the running-server scrub removes only managed SHELL values',
    () => {
      const sock = `bmx-identity-shell-${process.pid}-${Date.now()}`;
      const dir = mkdtempSync(join(tmpdir(), 'botmux-tmux-identity-shell-'));
      const shim = join(dir, 'cli-identity', 'first.bin', 'shell', 'bash');
      const secondOut = join(dir, 'second.env');
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: tmuxEnv({ ...process.env, SHELL: shim, BOTMUX_IDENTITY_ORIG_SHELL: '/bin/bash' }),
          encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);
        const globalShellAtBoot = spawnSync('tmux', ['-L', sock, 'show-environment', '-g', 'SHELL'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        });
        expect(globalShellAtBoot.stdout.trim()).toBe('SHELL=/bin/bash');

        const second = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', 'second', '--', '/bin/sh', '-c',
          '/usr/bin/env > "$1"; tmux -L "$2" wait-for -S bmx-second-done; sleep 30',
          '_', secondOut, sock,
        ], { env: tmuxEnv({ ...process.env, SHELL: '/bin/zsh' }), encoding: 'utf-8', timeout: 10_000 });
        expect(second.status, second.stderr).toBe(0);
        expect(spawnSync('tmux', ['-L', sock, 'wait-for', 'bmx-second-done'], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        const secondShell = readFileSync(secondOut, 'utf-8').split('\n').find(line => line.startsWith('SHELL='));
        expect(secondShell).toBe('SHELL=/bin/bash');

        // Simulate a server polluted by the affected build. There is no trusted
        // ORIG_SHELL in its shared table, so the managed value is removed.
        expect(spawnSync('tmux', ['-L', sock, 'set-environment', '-g', 'SHELL', shim], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        const scrub = scrubTmuxServerGlobalEnv(sock);
        expect(scrub.failed).toEqual([]);
        expect(scrub.removed).toContain('SHELL');
        const globalShellAfterScrub = spawnSync('tmux', ['-L', sock, 'show-environment', '-g', 'SHELL'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        });
        expect(globalShellAfterScrub.status).not.toBe(0);
        expect(globalShellAfterScrub.stdout).toBe('');

        // The value predicate must never delete an ordinary user shell.
        expect(spawnSync('tmux', ['-L', sock, 'set-environment', '-g', 'SHELL', '/bin/zsh'], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        const userScrub = scrubTmuxServerGlobalEnv(sock);
        expect(userScrub.removed).not.toContain('SHELL');
        expect(spawnSync('tmux', ['-L', sock, 'show-environment', '-g', 'SHELL'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        }).stdout.trim()).toBe('SHELL=/bin/zsh');
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!tmuxAvailable)(
    'scrub repairs a default-shell captured from a polluted cold boot even after the global SHELL is gone',
    () => {
      const sock = `bmx-default-shell-${process.pid}-${Date.now()}`;
      const dir = mkdtempSync(join(tmpdir(), 'botmux-tmux-default-shell-'));
      const identityBin = join(dir, 'cli-identity', 'legacy.bin');
      mkdirSync(identityBin, { recursive: true });
      const { bashShim: shim, bashEnv } = installLoginShellPathShim(identityBin, { realBash: '/bin/bash' });
      expect(shim).toBeTruthy();
      const windowOut = join(dir, 'window.env');
      const sessionOut = join(dir, 'session.env');
      const rawPollutedEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: dir,
        TMUX_TMPDIR: process.env.TMUX_TMPDIR,
        SHELL: shim,
        BOTMUX_IDENTITY_BIN: identityBin,
        BOTMUX_IDENTITY_ORIG_SHELL: '/bin/bash',
        BASH_ENV: bashEnv,
      };
      const defaultShell = () => spawnSync('tmux', ['-L', sock, 'show-options', '-gv', 'default-shell'], {
        env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
      }).stdout.trim();
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: rawPollutedEnv, encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);
        expect(defaultShell()).toBe(shim);

        const first = scrubTmuxServerGlobalEnv(sock);
        expect(first.failed).toEqual([]);
        expect(first.removed).toContain('SHELL');
        expect(first.updated).toContain('default-shell');
        const repaired = defaultShell();
        expect(repaired).not.toBe(shim);
        expect(isExecutable(repaired)).toBe(true);

        // The option must be checked independently of the environment table:
        // after the first scrub there is no global SHELL left to guide a second.
        expect(spawnSync('tmux', ['-L', sock, 'set-option', '-g', 'default-shell', shim], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        const second = scrubTmuxServerGlobalEnv(sock);
        expect(second.failed).toEqual([]);
        expect(second.updated).toContain('default-shell');
        expect(defaultShell()).toBe(repaired);

        const newWindow = spawnSync('tmux', [
          '-L', sock, 'new-window', '-t', 'holder', '-n', 'repaired', '--', '/bin/sh', '-c',
          '/usr/bin/env > "$1"; tmux -L "$2" wait-for -S bmx-window-done; sleep 30',
          '_', windowOut, sock,
        ], { env: tmuxEnv(), encoding: 'utf-8', timeout: 10_000 });
        expect(newWindow.status, newWindow.stderr).toBe(0);
        const newSession = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', 'ordinary', '--', '/bin/sh', '-c',
          '/usr/bin/env > "$1"; tmux -L "$2" wait-for -S bmx-session-done; sleep 30',
          '_', sessionOut, sock,
        ], { env: tmuxEnv(), encoding: 'utf-8', timeout: 10_000 });
        expect(newSession.status, newSession.stderr).toBe(0);
        for (const channel of ['bmx-window-done', 'bmx-session-done']) {
          expect(spawnSync('tmux', ['-L', sock, 'wait-for', channel], { env: tmuxEnv(), timeout: 5000 }).status).toBe(0);
        }
        for (const out of [windowOut, sessionOut]) {
          const shell = readFileSync(out, 'utf-8').split('\n').find(line => line.startsWith('SHELL='));
          expect(shell).toBe(`SHELL=${repaired}`);
        }

        const ordinary = repaired === '/bin/bash' ? '/bin/sh' : '/bin/bash';
        expect(spawnSync('tmux', ['-L', sock, 'set-option', '-g', 'default-shell', ordinary], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        scrubTmuxServerGlobalEnv(sock);
        expect(defaultShell()).toBe(ordinary);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!tmuxAvailable)(
    'startup scrub cleans a legacy server without mutating already-running panes',
    () => {
      const sock = `bmx-scrub-${process.pid}-${Date.now()}`;
      const dir = mkdtempSync(join(tmpdir(), 'botmux-tmux-scrub-'));
      const existingOut = join(dir, 'existing.env');
      const freshOut = join(dir, 'fresh.env');
      const pollutedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        BOTMUX_SESSION_ID: 'stale-session',
        BOTMUX_CHAT_ID: 'stale-chat',
        CODEX_HOME: '/stale/codex',
        HERMES_HOME: '/stale/hermes',
        LARK_APP_ID: 'stale-app',
        GITHUB_TOKEN: 'ghp_server_global',
        GH_TOKEN: 'ghs_server_global',
        // The 2026-07 incident shape: a tmux server born from a daemon that was
        // pm2-restarted inside a Claude session carries the issuing session's
        // markers in its global env, and every pane's CLI stops saving
        // transcripts (CLAUDE_CODE_CHILD_SESSION → nested-child mode).
        CLAUDE_CODE_CHILD_SESSION: '1',
        CLAUDE_CODE_SESSION_ID: 'stale-claude-session',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'Example User',
        GIT_CONFIG_KEY_1: 'core.hooksPath',
        GIT_CONFIG_VALUE_1: '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a',
        GIT_CONFIG_PARAMETERS:
          "'user.email=dev@example.com' 'core.hookspath=/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a'",
        TRAE_GIT_ATTRIBUTION_HELPER: '/old/traex',
        HOME: '/safe/home',
      };
      delete pollutedEnv.TMUX;
      delete pollutedEnv.TMUX_PANE;

      try {
        const started = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', 'holder', '--',
          '/bin/sh', '-c',
          'tmux -L "$1" wait-for bmx-go; /usr/bin/env > "$2"; tmux -L "$1" wait-for -S bmx-existing-done; sleep 60',
          '_', sock, existingOut,
        ], { env: pollutedEnv, encoding: 'utf-8', timeout: 10_000 });
        expect(started.status, started.stderr).toBe(0);

        const scrub = scrubTmuxServerGlobalEnv(sock);
        expect(scrub.serverFound).toBe(true);
        expect(scrub.failed).toEqual([]);
        expect(scrub.removed).toEqual(expect.arrayContaining([
          'BOTMUX_SESSION_ID', 'BOTMUX_CHAT_ID', 'CODEX_HOME', 'HERMES_HOME', 'LARK_APP_ID',
          'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
        ]));
        expect(scrub.removed).not.toContain('GITHUB_TOKEN');
        expect(scrub.removed).not.toContain('GH_TOKEN');
        expect(scrub.removed).toEqual(expect.arrayContaining([
          'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'TRAE_GIT_ATTRIBUTION_HELPER',
        ]));
        expect(scrub.updated).toEqual(expect.arrayContaining([
          'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
        ]));

        const globalEnv = spawnSync('tmux', ['-L', sock, 'show-environment', '-g'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        });
        expect(globalEnv.status, globalEnv.stderr).toBe(0);
        expect(globalEnv.stdout).toContain('HOME=/safe/home');
        expect(globalEnv.stdout).toContain('GITHUB_TOKEN=ghp_server_global');
        expect(globalEnv.stdout).toContain('GH_TOKEN=ghs_server_global');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_COUNT=1');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_KEY_0=user.name');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_VALUE_0=Example User');
        expect(globalEnv.stdout).toContain("GIT_CONFIG_PARAMETERS='user.email=dev@example.com'");
        expect(globalEnv.stdout).not.toContain('commit-attribution');
        expect(globalEnv.stdout).not.toContain('TRAE_GIT_ATTRIBUTION_HELPER');
        for (const key of [
          'BOTMUX_SESSION_ID', 'BOTMUX_CHAT_ID', 'CODEX_HOME', 'HERMES_HOME', 'LARK_APP_ID',
          'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
        ]) {
          expect(globalEnv.stdout).not.toMatch(new RegExp(`(?:^|\\n)-?${key}(?:=|\\n|$)`));
        }

        const strippedClientEnv = tmuxEnv(pollutedEnv);
        expect(strippedClientEnv.GITHUB_TOKEN).toBeUndefined();
        expect(strippedClientEnv.GH_TOKEN).toBeUndefined();

        // The holder existed before the global-table repair, so its process
        // environment remains untouched.
        expect(spawnSync('tmux', ['-L', sock, 'wait-for', '-S', 'bmx-go'], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        expect(spawnSync('tmux', ['-L', sock, 'wait-for', 'bmx-existing-done'], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        const existingEnv = readFileSync(existingOut, 'utf-8').split('\n');
        expect(existingEnv).toContain('BOTMUX_SESSION_ID=stale-session');
        expect(existingEnv).toContain('CODEX_HOME=/stale/codex');
        expect(existingEnv).toContain('CLAUDE_CODE_CHILD_SESSION=1');

        // A raw pane created after the scrub no longer inherits any stale key.
        const fresh = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', 'fresh', '--',
          '/bin/sh', '-c',
          '/usr/bin/env > "$1"; tmux -L "$2" wait-for -S bmx-fresh-done; sleep 60',
          '_', freshOut, sock,
        ], { env: pollutedEnv, encoding: 'utf-8', timeout: 10_000 });
        expect(fresh.status, fresh.stderr).toBe(0);
        expect(spawnSync('tmux', ['-L', sock, 'wait-for', 'bmx-fresh-done'], {
          env: tmuxEnv(), timeout: 5000,
        }).status).toBe(0);
        const freshEnv = readFileSync(freshOut, 'utf-8').split('\n');
        for (const key of [
          'BOTMUX_SESSION_ID', 'BOTMUX_CHAT_ID', 'CODEX_HOME', 'HERMES_HOME', 'LARK_APP_ID',
          'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
        ]) {
          expect(freshEnv.some(line => line.startsWith(`${key}=`)), key).toBe(false);
        }
        expect(freshEnv).toContain('HOME=/safe/home');
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
  it.skipIf(!tmuxAvailable)(
    'startup scrub preserves complete user numbered slots when only GIT_CONFIG_PARAMETERS carries the Trae hook',
    () => {
      // The promotion block in scrubTmuxServerGlobalEnv has one job no other
      // branch covers: when the Trae entry arrives ONLY via GIT_CONFIG_PARAMETERS
      // while the numbered slots are the user's own complete config, COUNT's
      // value is unchanged and therefore absent from changedKeys — but COUNT
      // rides BOTMUX_INJECTED_ENV_KEYS into the generic unset list. Without the
      // promotion it is unset while KEY_0..n survive, orphaning the user's
      // config (git only reads slots below COUNT).
      const sock = `bmx-scrub-trae-params-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      try {
        const seededEnv = { ...process.env };
        delete seededEnv.TMUX;
        delete seededEnv.TMUX_PANE;
        Object.assign(seededEnv, {
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'user.name',
          GIT_CONFIG_VALUE_0: 'Example User',
          GIT_CONFIG_KEY_1: 'user.email',
          GIT_CONFIG_VALUE_1: 'dev@example.com',
          GIT_CONFIG_PARAMETERS: `'core.hooksPath=${traeHooks}'`,
          TRAE_GIT_ATTRIBUTION_HELPER: '/old/traex',
        });
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv, encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);

        const scrub = scrubTmuxServerGlobalEnv(sock);
        expect(scrub.failed).toEqual([]);
        expect(scrub.removed).toEqual(expect.arrayContaining([
          'GIT_CONFIG_PARAMETERS', 'TRAE_GIT_ATTRIBUTION_HELPER',
        ]));
        expect(scrub.removed.some(name => /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name))).toBe(false);
        expect(scrub.updated).toContain('GIT_CONFIG_COUNT');

        const globalEnv = spawnSync('tmux', ['-L', sock, 'show-environment', '-g'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        });
        expect(globalEnv.status, globalEnv.stderr).toBe(0);
        // The complete user-owned numbered contract survives intact.
        expect(globalEnv.stdout).toContain('GIT_CONFIG_COUNT=2');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_KEY_0=user.name');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_VALUE_0=Example User');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_KEY_1=user.email');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_VALUE_1=dev@example.com');
        // …while every trace of the Trae hook contract is repaired out.
        expect(globalEnv.stdout).not.toContain('commit-attribution');
        expect(globalEnv.stdout).not.toMatch(/(?:^|\n)-?TRAE_GIT_ATTRIBUTION_HELPER(?:=|\n|$)/);
        expect(globalEnv.stdout).not.toMatch(/(?:^|\n)-?GIT_CONFIG_PARAMETERS(?:=|\n|$)/);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
      }
    },
    30_000,
  );

  // 行为护栏：`tmux show-environment` 的渲染是有损的——值里的非 ASCII 字节按
  // CLIENT 的 locale 变成 `_`（本机 fleet 的 daemon 没有 LANG/LC_*，即 C 语义），
  // 多行值还会在第一条含 `=` 的续行处被截断。修复逻辑必须"读到什么写回什么"，
  // 所以它只能走一条不会拿有损渲染去重新落盘的路；下面两条都在真 socket 上把
  // 用户 git config 的**真实字节**（新 pane 里 printenv 的结果）作为判据。
  it.skipIf(!tmuxAvailable)(
    'startup scrub keeps a non-ASCII user token byte-exact when it has to rewrite GIT_CONFIG_PARAMETERS',
    () => {
      // Trae 与用户 token 同在 PARAMETERS 里：过滤会让 PARAMETERS 变化，于是
      // 该键必须被改写。若改写用的是 show-environment 读回的值，C locale 下
      // "张三" 会变成 "____"。
      const sock = `bmx-scrub-trae-unicode-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      const seededEnv: NodeJS.ProcessEnv = { ...process.env };
      delete seededEnv.TMUX;
      delete seededEnv.TMUX_PANE;
      // 本机 daemon 进程的真相：没有 LANG/LC_*（等价 C locale）。
      delete seededEnv.LANG;
      delete seededEnv.LANGUAGE;
      delete seededEnv.LC_ALL;
      delete seededEnv.LC_CTYPE;
      seededEnv.GIT_CONFIG_PARAMETERS = `'user.email=张三@example.com' 'core.hooksPath=${traeHooks}'`;
      const readParam = (tag: string): string => {
        const out = join(tmpdir(), `bmx-trae-unicode-${process.pid}-${tag}.txt`);
        const pane = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', tag, '--',
          '/bin/sh', '-c', `printenv GIT_CONFIG_PARAMETERS > ${out}; sleep 2`,
        ], { env: tmuxEnv(), encoding: 'utf-8', timeout: 10_000 });
        expect(pane.status, pane.stderr).toBe(0);
        spawnSync('sleep', ['0.6']);
        const value = readFileSync(out, 'utf-8').replace(/\n$/, '');
        rmSync(out, { force: true });
        return value;
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv, encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);
        expect(readParam('before')).toBe(seededEnv.GIT_CONFIG_PARAMETERS);

        const scrub = scrubTmuxServerGlobalEnv(sock);
        expect(scrub.failed).toEqual([]);

        const after = readParam('after');
        expect(after).not.toContain('commit-attribution');
        // 用户自己的那条必须逐字节保留。
        expect(after).toBe("'user.email=张三@example.com'");
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
      }
    },
    30_000,
  );

  it.skipIf(!tmuxAvailable)(
    'startup scrub keeps user slot values byte-exact through a reindex (multi-line value)',
    () => {
      // Trae 占 slot 0、用户 slot 1 是多行 credential.helper：重排必然改写
      // KEY_0/VALUE_0。show-environment 会把多行值截断成第一行，写回即毁掉
      // 用户的 credential helper（git 之后直接解析失败）。
      const sock = `bmx-scrub-trae-reindex-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      const helper = '!f() {\n  echo username=alice\n  echo password=s3cret\n  echo\n}; f';
      const seededEnv: NodeJS.ProcessEnv = { ...process.env };
      delete seededEnv.TMUX;
      delete seededEnv.TMUX_PANE;
      Object.assign(seededEnv, {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: traeHooks,
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: helper,
      });
      const readSlot = (tag: string, name: string): string => {
        const out = join(tmpdir(), `bmx-trae-reindex-${process.pid}-${tag}.txt`);
        const pane = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', tag, '--',
          '/bin/sh', '-c', `printenv ${name} > ${out}; sleep 2`,
        ], { env: tmuxEnv(), encoding: 'utf-8', timeout: 10_000 });
        expect(pane.status, pane.stderr).toBe(0);
        spawnSync('sleep', ['0.6']);
        const value = readFileSync(out, 'utf-8').replace(/\n$/, '');
        rmSync(out, { force: true });
        return value;
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv, encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);
        expect(readSlot('before', 'GIT_CONFIG_VALUE_1')).toBe(helper);

        const scrub = scrubTmuxServerGlobalEnv(sock);
        expect(scrub.failed).toEqual([]);
        expect(scrub.removed.some(name => /^GIT_CONFIG_(?:VALUE)_1$/.test(name))).toBe(true);

        // 重排后用户的值落在 slot 0，必须与原来逐字节相同。
        expect(readSlot('after', 'GIT_CONFIG_VALUE_0')).toBe(helper);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
      }
    },
    30_000,
  );

  it.skipIf(!tmuxAvailable)(
    'startup scrub fails closed (writes nothing) when a git value cannot be read byte-exact',
    () => {
      // The exact-value read runs `base64`/`tr` inside the server's own shell.
      // When that is unavailable the fix must NOT fall back to the rendered
      // value: doing so re-introduces the very corruption it prevents (a CJK
      // user.name would be written back as '____'). Leaving the group alone and
      // reporting it is the safe side — a stale Trae hook is loud and
      // recoverable, a silently rewritten git config is not.
      const sock = `bmx-scrub-trae-failclosed-${process.pid}-${Date.now()}`;
      const traeHooks = '/Users/test/.trae/cli/hooks/commit-attribution/v10/profile-a';
      const seededEnv: NodeJS.ProcessEnv = { ...process.env };
      delete seededEnv.TMUX;
      delete seededEnv.TMUX_PANE;
      delete seededEnv.LANG;
      delete seededEnv.LANGUAGE;
      delete seededEnv.LC_ALL;
      delete seededEnv.LC_CTYPE;
      Object.assign(seededEnv, {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: traeHooks,
        GIT_CONFIG_KEY_1: 'user.name',
        GIT_CONFIG_VALUE_1: '张三',
      });
      const readSlot = (tag: string, name: string): string => {
        const out = join(tmpdir(), `bmx-trae-failclosed-${process.pid}-${tag}.txt`);
        const pane = spawnSync('tmux', [
          '-L', sock, 'new-session', '-d', '-s', tag, '--',
          '/bin/sh', '-c', `printenv ${name} > ${out}; sleep 2`,
        ], { env: tmuxEnv(), encoding: 'utf-8', timeout: 10_000 });
        expect(pane.status, pane.stderr).toBe(0);
        spawnSync('sleep', ['0.6']);
        const value = readFileSync(out, 'utf-8').replace(/\n$/, '');
        rmSync(out, { force: true });
        return value;
      };
      try {
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv, encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);
        // Make `base64`/`tr` unresolvable INSIDE the server, without breaking
        // the tmux client the test itself spawns.
        const pathOverride = spawnSync('tmux', ['-L', sock, 'set-environment', '-g', 'PATH', '/nonexistent-only'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        });
        expect(pathOverride.status, pathOverride.stderr).toBe(0);

        const scrub = scrubTmuxServerGlobalEnv(sock);

        // Reported, not silently degraded...
        expect(scrub.failed).toEqual(expect.arrayContaining([
          'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1',
        ]));
        expect(scrub.updated).toEqual([]);
        // ...and the user's value is untouched rather than rewritten as '____'.
        expect(readSlot('after-1', 'GIT_CONFIG_VALUE_1')).toBe('张三');
        expect(readSlot('after-2', 'GIT_CONFIG_COUNT')).toBe('2');
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
      }
    },
    30_000,
  );

  // 源码结构护栏(K2)：这条守的是"daemon 启动修复不得改写用户自有共享 tmux
  // server 的通用 env 表"这一安全不变量。GIT_CONFIG_KEY_<n> 是用户可自有的
  // 变量名（与 GITHUB_TOKEN 同类），只能 pane 本地 unset，不能进 server-global
  // 修复谓词；没有行为 seam 能在不真起 tmux server 的情况下验证删/留差异，
  // 故这里起私有 -L server 做真进程断言。
  it.skipIf(!tmuxAvailable)(
    'startup scrub keeps a user-owned GIT_CONFIG_KEY_<n> on the shared server but removes COUNT',
    () => {
      const sock = `bmx-scrub-gitcfg-${process.pid}-${Date.now()}`;
      try {
        // Seed the server global env the way a user's own environment would:
        // a numbered pair plus COUNT are copied in at server boot.
        const seededEnv = { ...process.env };
        delete seededEnv.TMUX;
        delete seededEnv.TMUX_PANE;
        Object.assign(seededEnv, {
          GIT_CONFIG_COUNT: '3',
          GIT_CONFIG_KEY_7: 'user.section',
          GIT_CONFIG_VALUE_7: 'user-value',
        });
        const boot = spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', '--', '/bin/sh', '-c', 'sleep 30'], {
          env: seededEnv, encoding: 'utf-8', timeout: 10_000,
        });
        expect(boot.status, boot.stderr).toBe(0);

        const scrub = scrubTmuxServerGlobalEnv(sock);
        expect(scrub.failed).toEqual([]);
        // COUNT rides the botmux injected allowlist and is repaired; the
        // user-owned numbered pair must not appear in the removal list.
        expect(scrub.removed).toContain('GIT_CONFIG_COUNT');
        expect(scrub.removed).not.toContain('GIT_CONFIG_KEY_7');
        expect(scrub.removed).not.toContain('GIT_CONFIG_VALUE_7');

        const globalEnv = spawnSync('tmux', ['-L', sock, 'show-environment', '-g'], {
          env: tmuxEnv(), encoding: 'utf-8', timeout: 5000,
        });
        expect(globalEnv.status, globalEnv.stderr).toBe(0);
        expect(globalEnv.stdout).toContain('GIT_CONFIG_KEY_7=user.section');
        expect(globalEnv.stdout).toContain('GIT_CONFIG_VALUE_7=user-value');
        expect(globalEnv.stdout).not.toMatch(/(?:^|\n)-?GIT_CONFIG_COUNT(?:=|\n|$)/);
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server'], { env: tmuxEnv(), timeout: 5000 });
      }
    },
    30_000,
  );
});
