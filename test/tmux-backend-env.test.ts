/**
 * Tests for TmuxBackend's shell-wrapped CLI launch.
 *
 * The design (see tmux-backend.ts spawn() else branch):
 *   tmux new-session ... -- /usr/bin/env DISABLE_AUTO_UPDATE=true <shell> <shellFlags> -c <SCRIPT> _ <cwd> KEY=VAL... bin args...
 *
 * Goal: give the CLI an environment that matches "user opens a terminal and
 * runs the CLI by hand" — PATH / NVM / PNPM / mise / etc. come from the
 * user's rcfile loaded by the chosen shell, not from daemon process.env
 * passthrough. The only env injected by botmux is the per-bot/per-session
 * minimum (the namespaced BOTMUX_LARK_APP_ID, BOTMUX marker, SESSION_DATA_DIR,
 * IS_SANDBOX, owner open_id), injected via `/usr/bin/env KEY=VAL` so the values
 * land AFTER rcfile load and override any same-named exports the user has.
 * The bot's bare LARK_APP_* are deliberately NOT injected — the worker redacts
 * them so a child CLI's own Lark OAuth isn't hijacked (see redactChildEnv).
 *
 * SCRIPT also `cd`s back to the requested cwd before exec, so a stray `cd`
 * in the user's rcfile doesn't drag the CLI's working directory away.
 *
 * Non-interactive startup: shellLaunchArgv() prepends
 * `env DISABLE_AUTO_UPDATE=true` so the override is visible while the rcfile
 * loads and prevents oh-my-zsh's update prompt. The wrapper unsets it again
 * before launching the CLI, preserving the CLI's normal environment.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tmuxBackend from '../src/adapters/backend/tmux-backend.js';
import { BunTerminalBackend } from './helpers/bun-terminal-backend.js';
import { isBunRuntime } from './helpers/ts-runner.js';
import { buildWrappedLaunch } from '../src/setup/cli-selection.js';
import { installAidenCodexShim } from '../src/services/aiden-codex-shim.js';
import { ALL_CLI_IDS, createCliAdapterSync } from '../src/adapters/cli/registry.js';
import {
  buildBotmuxEnvAssignments,
  buildDebugKeepShellScript,
  DIAGNOSTIC_SHELL_SCRIPT,
  NON_INTERACTIVE_SHELL_ENV,
  resolveUserShell,
  resolveShellOverride,
  shellWrapperScript,
  shellLaunchArgv,
  shellCommandArgv,
} from '../src/adapters/backend/tmux-backend.js';
import { tmuxEnv } from '../src/setup/ensure-tmux.js';
import { userSystemdBusEnv } from '../src/core/session-scope.js';

type ShellKindUnderTest = 'bash' | 'zsh' | 'sh' | 'fish';

describe('per-spawn capability hints reach tmux/zellij panes', () => {
  it('forwards the Antigravity commentary hint through the injection whitelist', () => {
    const assignments = buildBotmuxEnvAssignments({
      BOTMUX_ANTIGRAVITY_COMMENTARY_SUPPORTED: '1',
    });
    expect(assignments).toContain('BOTMUX_ANTIGRAVITY_COMMENTARY_SUPPORTED=1');
  });
});

describe('host session scope reaches the pane', () => {
  it.each(['thread', 'chat', undefined])('passes host scope %s and rejects inherited or configured replacements', (scope) => {
    const dir = mkdtempSync(join(tmpdir(), 'session-scope-pane-'));
    try {
      const result = spawnSync('/bin/sh', [
        '-c', shellWrapperScript(dir), '_', dir,
        ...buildBotmuxEnvAssignments(
          { BOTMUX_SESSION_ID: 'fresh-session', BOTMUX_SESSION_SCOPE: scope },
          { BOTMUX_SESSION_SCOPE: 'configured-stale' },
        ),
        '/bin/sh', '-c', 'printf "%s\\n%s\\n" "${BOTMUX_SESSION_SCOPE-unset}" "$BOTMUX_SESSION_ID"',
      ], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', BOTMUX_SESSION_SCOPE: 'inherited-stale', BOTMUX_SESSION_ID: 'old-session' },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${scope ?? 'unset'}\nfresh-session\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const hasTmux = !spawnSync('tmux', ['-V']).error;
  it.skipIf(!hasTmux)('replaces stale server scope for thread and chat panes and clears it for an unscoped pane', () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-scope-tmux-'));
    const socket = `bmx-scope-${process.pid}-${Date.now()}`;
    // Keep the fence's private socket root: a hand-built env without
    // TMUX_TMPDIR puts this server in the HOST socket directory.
    const clientEnv = { PATH: process.env.PATH, HOME: dir, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
    const runTmux = (args: string[], env: NodeJS.ProcessEnv = clientEnv) => {
      const result = spawnSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8', timeout: 10_000 });
      expect(result.status, result.stderr || String(result.error ?? '')).toBe(0);
    };
    try {
      runTmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'holder', '/bin/sleep', '60'],
        { ...clientEnv, BOTMUX_SESSION_SCOPE: 'stale-server' });
      const probe = join(dir, 'probe');
      writeFileSync(probe, '#!/bin/sh\nprintf "%s\\n%s\\n" "${BOTMUX_SESSION_SCOPE-unset}" "$BOTMUX_SESSION_ID" > "$1"\ntmux -L "$2" wait-for -S "$3"\n', { mode: 0o755 });
      for (const [index, scope] of ['thread', 'chat', undefined].entries()) {
        const resultPath = join(dir, `result-${index}`);
        const signal = `done-${index}`;
        runTmux(['new-session', '-d', '-s', `probe-${index}`,
          ...shellCommandArgv({ shell: '/bin/sh', flags: [] }, shellWrapperScript(dir), [
            dir,
            ...buildBotmuxEnvAssignments({ BOTMUX_SESSION_ID: `session-${index}`, BOTMUX_SESSION_SCOPE: scope }),
            probe, resultPath, socket, signal,
          ]),
        ]);
        runTmux(['wait-for', signal]);
        expect(readFileSync(resultPath, 'utf8')).toBe(`${scope ?? 'unset'}\nsession-${index}\n`);
      }
    } finally {
      spawnSync('tmux', ['-L', socket, 'kill-server'], { env: clientEnv, timeout: 10_000 });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('Aiden Codex pane launch', () => {
  it.each(['high', 'xhigh', 'max', 'ultra'])('carries %s through wrapper selection, pane env and the executable shim', (effort) => {
    const dir = mkdtempSync(join(tmpdir(), 'aiden-pane-'));
    try {
      const realBin = join(dir, 'real codex');
      writeFileSync(realBin, '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf "shim-env=%s/%s/%s\\n" "${BOTMUX_AIDEN_CODEX_REAL_BIN-unset}" "${BOTMUX_AIDEN_CODEX_REASONING_EFFORT-unset}" "${BOTMUX_AIDEN_CODEX_PARENT_PATH-unset}"\nprintf "path=%s\\n" "$PATH"\n', { mode: 0o755 });
      const shimDir = installAidenCodexShim(join(dir, 'shim with spaces'));
      const fakeAiden = join(dir, 'aiden');
      writeFileSync(fakeAiden, '#!/bin/sh\nshift 2\nexec codex \"$@\"\n', { mode: 0o755 });
      const launch = buildWrappedLaunch('aiden x codex', ['--model', 'gpt-5.6-sol', '-c', `model_reasoning_effort="${effort}"`], b => b === 'aiden' ? fakeAiden : b, {
        aidenCodexRealBin: realBin, aidenCodexShimDir: shimDir, childPath: '/usr/bin:/bin',
      });
      const result = spawnSync('/bin/sh', ['-c', shellWrapperScript(dir), '_', dir,
        ...buildBotmuxEnvAssignments(launch.env), launch.bin, ...launch.args], {
        encoding: 'utf8', env: { PATH: '/usr/bin:/bin', BOTMUX_AIDEN_CODEX_REAL_BIN: '/stale/codex', BOTMUX_AIDEN_CODEX_REASONING_EFFORT: 'low' },
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.trim().split('\n');
      expect(lines.slice(0, 5)).toEqual(['-c', `model_reasoning_effort="${effort}"`, '--model', 'gpt-5.6-sol', 'shim-env=unset/unset/unset']);
      expect(lines[5]).toMatch(/^path=.+/);
      expect(lines[5]).not.toContain(shimDir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers shell-env config overrides to the real codex through the pane env and shim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiden-pane-cfg-'));
    try {
      const realBin = join(dir, 'real codex');
      writeFileSync(realBin, '#!/bin/sh\ni=0\nfor a in "$@"; do printf "argv[%s]=<%s>\\n" "$i" "$a"; i=$((i+1)); done\n',
        { mode: 0o755 });
      const shimDir = installAidenCodexShim(join(dir, 'shim'));
      // Simulate the worker's writeAidenShellConfigs persistence callback.
      const cfgFile = join(shimDir, 'shell-configs');
      writeFileSync(cfgFile, [
        'shell_environment_policy.set.SESSION_DATA_DIR="/data dir/x"',
        'shell_environment_policy.set.ZDOTDIR="/data/x/shell"',
        'shell_environment_policy.set.BASH_ENV="/data/x/bash_env.sh"',
      ].join('\n') + '\n', { mode: 0o600 });
      const fakeAiden = join(dir, 'aiden');
      writeFileSync(fakeAiden, '#!/bin/sh\nshift 2\nexec codex "$@"\n', { mode: 0o755 });
      const launch = buildWrappedLaunch(
        'aiden x codex',
        [
          '--no-alt-screen',
          '-c', 'shell_environment_policy.set.SESSION_DATA_DIR="/data dir/x"',
          '-c', 'shell_environment_policy.set.ZDOTDIR="/data/x/shell"',
          '-c', 'shell_environment_policy.set.BASH_ENV="/data/x/bash_env.sh"',
          'resume', 'cid',
        ],
        b => b === 'aiden' ? fakeAiden : b,
        {
          aidenCodexRealBin: realBin,
          aidenCodexShimDir: shimDir,
          writeAidenShellConfigs: () => cfgFile,
        },
      );
      // The config file PATH rides the same pane-env allowlist as the other
      // shim settings.
      const assigns = buildBotmuxEnvAssignments(launch.env)
        .filter(a => a.startsWith('BOTMUX_AIDEN_CODEX_'));
      expect(assigns.some(a => a.startsWith('BOTMUX_AIDEN_CODEX_SHELL_CONFIG_FILE='))).toBe(true);
      const result = spawnSync('/bin/sh', ['-c', shellWrapperScript(dir), '_', dir,
        ...buildBotmuxEnvAssignments(launch.env), launch.bin, ...launch.args], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.trim().split('\n');
      // All -c overrides are prepanded ahead of the resume subcommand; order of
      // the distinct keys is reversed by the prepend but irrelevant to codex.
      expect(lines.slice(0, 6)).toEqual([
        'argv[0]=<-c>',
        'argv[1]=<shell_environment_policy.set.BASH_ENV="/data/x/bash_env.sh">',
        'argv[2]=<-c>',
        'argv[3]=<shell_environment_policy.set.ZDOTDIR="/data/x/shell">',
        'argv[4]=<-c>',
        'argv[5]=<shell_environment_policy.set.SESSION_DATA_DIR="/data dir/x">',
      ]);
      expect(lines.slice(6)).toEqual([
        'argv[6]=<--no-alt-screen>',
        'argv[7]=<resume>',
        'argv[8]=<cid>',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears stale shim settings for unrelated panes', () => {
    const result = spawnSync('/bin/sh', ['-c', shellWrapperScript('/tmp'), '_', tmpdir(), '/bin/sh', '-c',
      'printf "%s/%s" "${BOTMUX_AIDEN_CODEX_REAL_BIN-unset}" "${BOTMUX_AIDEN_CODEX_REASONING_EFFORT-unset}"'], {
      encoding: 'utf8', env: { PATH: '/usr/bin:/bin', BOTMUX_AIDEN_CODEX_REAL_BIN: '/stale/codex', BOTMUX_AIDEN_CODEX_REASONING_EFFORT: 'low' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('unset/unset');
  });
});
type ShellWrapperScriptForKind = (binDir: string, kind?: ShellKindUnderTest) => string;
type DebugKeepShellScriptForKind = (shellPath: string, binDir: string, kind?: ShellKindUnderTest) => string;

const shellWrapperScriptForKind: ShellWrapperScriptForKind = shellWrapperScript;
const buildDebugKeepShellScriptForKind: DebugKeepShellScriptForKind = buildDebugKeepShellScript;

function exportedScriptFactoryResult(exportNames: readonly string[], kind: ShellKindUnderTest): string | undefined {
  for (const [name, candidate] of Object.entries(tmuxBackend)) {
    if (!exportNames.includes(name)) continue;
    if (typeof candidate !== 'function') continue;
    const script = candidate(kind);
    if (typeof script === 'string') return script;
  }
  return undefined;
}

function diagnosticShellScriptForKind(kind: ShellKindUnderTest): string {
  return exportedScriptFactoryResult([
    'diagnosticShellScript',
    'buildDiagnosticShellScript',
    'shellDiagnosticScript',
  ], kind) ?? DIAGNOSTIC_SHELL_SCRIPT;
}

function firstExistingPath(paths: readonly string[]): string | undefined {
  return paths.find(path => existsSync(path));
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

describe('buildBotmuxEnvAssignments() — CA bundle', () => {
  it('forwards SSL_CERT_FILE per pane (it is deliberately not on the injected allowlist)', () => {
    // The value reaches the pane through this per-pane injection, NOT through
    // BOTMUX_INJECTED_ENV_KEYS — listing it there would also make every pane
    // `unset` it and let daemon startup delete a user's own tmux server value.
    const out = buildBotmuxEnvAssignments({ SSL_CERT_FILE: '/private/etc/ssl/cert.pem' });
    expect(out).toContain('SSL_CERT_FILE=/private/etc/ssl/cert.pem');
  });

  it('omits SSL_CERT_FILE when the worker resolved none and the operator set none', () => {
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1' }).some(a => a.startsWith('SSL_CERT_FILE='))).toBe(false);
  });
});

describe('buildBotmuxEnvAssignments() — agy 1.5.30 unified file storage', () => {
  it('forwards AGY_CLI_FORCE_FILE_TOKEN_STORAGE per pane when the worker sets it', () => {
    const out = buildBotmuxEnvAssignments({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' });
    expect(out).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1');
  });

  it('omits AGY_CLI_FORCE_FILE_TOKEN_STORAGE when the worker did not set it', () => {
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1' }).some(a => a.startsWith('AGY_CLI_FORCE_FILE_TOKEN_STORAGE='))).toBe(false);
  });
});

describe('buildBotmuxEnvAssignments()', () => {
  it('forwards only the daemon-side keys; bare LARK_APP_* are NOT forwarded', () => {
    const out = buildBotmuxEnvAssignments({
      // Bare creds must never reach the child — the worker redacts them
      // (redactChildEnv) and they are not on the allowlist either.
      LARK_APP_ID: 'cli_abc',
      LARK_APP_SECRET: 'secret',
      __OWNER_OPEN_ID: 'ou_x',
      BOTMUX: '1',
      SESSION_DATA_DIR: '/home/u/.botmux/data',
      IS_SANDBOX: '1',
      BOTMUX_LARK_APP_ID: 'cli_namespaced',
      BOTMUX_TURN_ID: 'om_turn',
      BOTMUX_ORIGIN_CHANNEL_ID: 'ab'.repeat(32),
      // None of the rest should appear — those come from rcfile.
      PATH: '/usr/bin',
      HOME: '/home/u',
      NVM_BIN: '/home/u/.nvm/versions/node/v20/bin',
      LANG: 'en_US.UTF-8',
    });
    expect(out).toEqual([
      '__OWNER_OPEN_ID=ou_x',
      'BOTMUX=1',
      'SESSION_DATA_DIR=/home/u/.botmux/data',
      'IS_SANDBOX=1',
      'BOTMUX_LARK_APP_ID=cli_namespaced',
      'BOTMUX_TURN_ID=om_turn',
      `BOTMUX_ORIGIN_CHANNEL_ID=${'ab'.repeat(32)}`,
    ]);
    expect(out.some(s => s.startsWith('LARK_APP_ID='))).toBe(false);
    expect(out.some(s => s.startsWith('LARK_APP_SECRET='))).toBe(false);
  });

  it('forwards BOTMUX_OWNER_OPEN_ID so custom CLI wrappers see the session owner in tmux panes', () => {
    // The worker injects the standard owner key alongside the legacy
    // __OWNER_OPEN_ID; like every injected key it only reaches the pane via
    // this allowlist.
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_OWNER_OPEN_ID: 'ou_owner',
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_OWNER_OPEN_ID=ou_owner');
    // Ownerless sessions (foreign-bot auto-create) don't set it → absent.
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1' }).some(s => s.startsWith('BOTMUX_OWNER_OPEN_ID='))).toBe(false);
  });

  it('forwards BOTMUX_RUNTIME_BINDING_ID so a restarted CLI can prove its runtime scope (2026-11-23)', () => {
    // spawnCli sets this per launch on childEnv, which only the pty backend
    // inherits wholesale. On tmux it reaches the CLI solely through this
    // allowlist, and the session-scoped hooks (`botmux session-ready`,
    // `botmux __turn-idle-v2`) carry it back as the proof of WHICH runtime is
    // signalling. Missing here, the daemon took nativeSignal()'s unbound path,
    // which refuses an unsettled runtime: every `/restart` lost its SessionStart
    // readiness signal, waited out the worker's 45s ready-gate fallback, and
    // reported a restart timeout for a CLI that was already at its prompt.
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_RUNTIME_BINDING_ID: '7b1d2f64-0c2a-4d7e-9a11-5c0e2f8b3a44',
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_RUNTIME_BINDING_ID=7b1d2f64-0c2a-4d7e-9a11-5c0e2f8b3a44');
    // A launch with no binding (contract-less worker) must not forward a key at
    // all: an empty or stale id would be a FALSE scope claim, worse than none.
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1' }).some(s => s.startsWith('BOTMUX_RUNTIME_BINDING_ID='))).toBe(false);
  });

  it('forwards the host-resolved dispatch task-tree card switch into panes', () => {
    // The file-sandboxed CLI cannot read ~/.botmux/config.json; the daemon
    // projects the resolved value and it reaches the pane only because it is on
    // the injected-keys allowlist. Removing it from the allowlist drops this.
    const on = buildBotmuxEnvAssignments({ BOTMUX: '1', BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: 'true' });
    expect(on).toContain('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED=true');
    const off = buildBotmuxEnvAssignments({ BOTMUX: '1', BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: 'false' });
    expect(off).toContain('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED=false');
    // A non-allowlisted BOTMUX_* knob is not forwarded just by sharing the prefix.
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1', BOTMUX_NOT_A_REAL_KNOB: 'x' }))
      .not.toContain('BOTMUX_NOT_A_REAL_KNOB=x');
  });

  it('forwards the cross-thread route gate kill-switch into panes', () => {
    // The advertised rollback BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION=false
    // is read by the in-pane `botmux send` CLI. tmux/zellij only receive
    // allowlisted keys via the per-pane assignment, so the switch must travel
    // this channel (same shape as the dispatch card switch).
    const off = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION: 'false',
    });
    expect(off).toContain('BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION=false');
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1' })
      .some(a => a.startsWith('BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION='))).toBe(false);
  });

  it('re-publishes the fenced-run marker so a tmux-family pane cannot derive the host user bus (issue #3174)', () => {
    // tmuxEnv() strips EVERY BOTMUX* key from the tmux client/server env and the
    // marker is not in BOTMUX_INJECTED_ENV_KEYS, so the pane can only recover it
    // through this per-pane env(1) assignment.
    const fencedWorkerEnv = { PATH: '/usr/bin', HOME: '/tmp/u', BOTMUX_FENCED_RUN: '1' };
    const stripped = tmuxEnv(fencedWorkerEnv);
    expect(stripped.BOTMUX_FENCED_RUN).toBeUndefined();
    const assignments = buildBotmuxEnvAssignments(fencedWorkerEnv);
    expect(assignments).toContain('BOTMUX_FENCED_RUN=1');

    // Reconstruct the pane env the shell wrapper actually sees: the tmux server
    // global (marker stripped) overlaid with the per-pane KEY=VAL assignments.
    const paneEnv: NodeJS.ProcessEnv = { ...stripped };
    for (const assignment of assignments) {
      const eq = assignment.indexOf('=');
      if (eq > 0) paneEnv[assignment.slice(0, eq)] = assignment.slice(eq + 1);
    }
    expect(paneEnv.BOTMUX_FENCED_RUN).toBe('1');
    // Marker restored: no canonical /run/user/<uid>/bus derivation and no socket
    // probe even when a host bus socket exists.
    expect(userSystemdBusEnv({ env: paneEnv, isSocket: () => true })).toBeUndefined();

    // Unfenced production panes never emit the marker.
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1', PATH: '/usr/bin' })
      .some(s => s.startsWith('BOTMUX_FENCED_RUN='))).toBe(false);
  });

  it('forwards the reply-card usage visibility into persistent CLI panes', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_USAGE_DISPLAY: 'footer',
      BOTMUX_SHOW_USAGE_QUOTA: 'false',
      BOTMUX_REPLY_STYLE: JSON.stringify({ layout: false, theme: 'minimal' }),
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_USAGE_DISPLAY=footer');
    expect(out).toContain('BOTMUX_SHOW_USAGE_QUOTA=false');
    expect(out).toContain('BOTMUX_REPLY_STYLE={"layout":false,"theme":"minimal"}');
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('forwards CLAUDE_CODE_RESUME_TOKEN_THRESHOLD so the resume-summary bypass reaches the tmux pane (issue #62)', () => {
    // The worker injects this for claude-code to suppress Claude Code 2.1.x's
    // blocking resume-summary menu. Under the tmux backend it ONLY reaches the
    // CLI if it's allowlisted here — `...process.env` passthrough is dead.
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: '2147483647',
      PATH: '/usr/bin',
    });
    expect(out).toContain('CLAUDE_CODE_RESUME_TOKEN_THRESHOLD=2147483647');
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('forwards CJADK_INTERACTIVE so cjadk runs non-interactive in the tmux pane', () => {
    // The worker injects CJADK_INTERACTIVE=0 for `cjadk <agent>` wrapperCli
    // launches (mirrors cjadk's own `cjadk feishu` wrapper). Like every other
    // injected key it ONLY reaches the pane via this allowlist — without it the
    // pane inherits an interactive cjadk (startup selector + input quirks).
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      CJADK_INTERACTIVE: '0',
      PATH: '/usr/bin',
    });
    expect(out).toContain('CJADK_INTERACTIVE=0');
    // Non-cjadk bots don't set it → it must not appear.
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1' }).some(s => s.startsWith('CJADK_INTERACTIVE='))).toBe(false);
  });

  it('forwards only ebsd service metadata and credential file paths to the pane', () => {
    const out = buildBotmuxEnvAssignments({
      EBSD_BOTMUX_DIAG_ENDPOINT: 'https://gateway.example',
      EBSD_BOTMUX_DIAG_TOKEN_FILE: '/run/secrets/diag-token',
      EBSD_BOTMUX_BYTECLOUD_ACCESS_KEY_FILE: '/run/secrets/ak',
      EBSD_BOTMUX_BYTECLOUD_SECRET_KEY_FILE: '/run/secrets/sk',
      EBSD_BOTMUX_SUBJECT: 'botmux-ebsd@prod',
      EBSD_BOTMUX_REPOSITORY_ROOT: '/srv/repos',
      EBSD_NO_UPDATE_CHECK: '1',
    });
    expect(out).toEqual(expect.arrayContaining([
      'EBSD_BOTMUX_DIAG_ENDPOINT=https://gateway.example',
      'EBSD_BOTMUX_DIAG_TOKEN_FILE=/run/secrets/diag-token',
      'EBSD_BOTMUX_BYTECLOUD_ACCESS_KEY_FILE=/run/secrets/ak',
      'EBSD_BOTMUX_BYTECLOUD_SECRET_KEY_FILE=/run/secrets/sk',
      'EBSD_BOTMUX_SUBJECT=botmux-ebsd@prod',
      'EBSD_BOTMUX_REPOSITORY_ROOT=/srv/repos',
      'EBSD_NO_UPDATE_CHECK=1',
    ]));
  });

  // 适配器 spawnEnv 只写进 worker 的 childEnv；tmux / zellij / zmx 的 pane 不继承
  // childEnv，只认这条白名单注入。漏登记 = 只有 PTY 后端生效：豆包的
  // DOUBAO_CLI_NO_UPDATE_CHECK 曾因此在默认的 tmux 后端失效，每次启动都卡在
  // 启动器的 `Update now? [Y/N]`，只能打开 Web 终端手动输 N。
  it.each(ALL_CLI_IDS)('forwards every spawnEnv key of the %s adapter into the pane', (id) => {
    const spawnEnv = createCliAdapterSync(id, '/usr/bin/true').spawnEnv ?? {};
    const out = buildBotmuxEnvAssignments({ BOTMUX: '1', ...spawnEnv });
    for (const [key, value] of Object.entries(spawnEnv)) {
      expect(out).toContain(`${key}=${value}`);
    }
  });

  it('forwards list-bots API discovery flags so CLI bots list matches daemon behavior', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_LARK_LIST_BOTS_API_ENABLED: 'true',
      BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS: '3000',
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_LARK_LIST_BOTS_API_ENABLED=true');
    expect(out).toContain('BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS=3000');
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('forwards BOTMUX_READY_COMMAND so ready-hook CLIs can release the first-prompt ready gate', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_READY_COMMAND: '"/usr/local/bin/node" "/opt/botmux/dist/cli.js" session-ready',
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_READY_COMMAND="/usr/local/bin/node" "/opt/botmux/dist/cli.js" session-ready');
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('forwards BOTMUX_STATUSLINE_CHAIN so `botmux statusline` inside the pane can chain the user statusLine', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_STATUSLINE_CHAIN: 'bash ~/.claude/statusline.sh',
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_STATUSLINE_CHAIN=bash ~/.claude/statusline.sh');
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('forwards only a Codex App bootstrap path and strips the retired shared-secret env', () => {
    const retiredSharedSecret = 'A'.repeat(43);
    const bootstrapPath = '/private/bot-home/control.bootstrap';
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_CODEX_APP_CONTROL_NONCE: retiredSharedSecret,
      BOTMUX_CODEX_APP_CONTROL_BOOTSTRAP: bootstrapPath,
    });
    expect(out).toContain(`BOTMUX_CODEX_APP_CONTROL_BOOTSTRAP=${bootstrapPath}`);
    expect(out.join(' ')).not.toContain(retiredSharedSecret);
    expect(out.some(value => value.startsWith('BOTMUX_CODEX_APP_CONTROL_NONCE='))).toBe(false);
  });

  it('forwards Hermes profile paths so the pane and transcript reader use the same state DB', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      HERMES_HOME: '/profiles/current',
      HERMES_BOTMUX_SOURCE_HOME: '/profiles/source',
      HERMES_BOTMUX_PROFILES_ROOT: '/profiles/root',
      BOTMUX_HERMES_STATE_DB: '/unsupported/state.db',
    });
    expect(out).toContain('HERMES_HOME=/profiles/current');
    expect(out).toContain('HERMES_BOTMUX_SOURCE_HOME=/profiles/source');
    expect(out).toContain('HERMES_BOTMUX_PROFILES_ROOT=/profiles/root');
    expect(out).not.toContain('BOTMUX_HERMES_STATE_DB=/unsupported/state.db');
  });

  it('skips entries whose value is undefined (e.g. IS_SANDBOX outside root mode)', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_LARK_APP_ID: 'cli_x',
      IS_SANDBOX: undefined,
    });
    expect(out).toEqual(['BOTMUX=1', 'BOTMUX_LARK_APP_ID=cli_x']);
    expect(out.every(s => !s.endsWith('=undefined'))).toBe(true);
  });

  it('does NOT forward arbitrary env even when set (PATH, LANG, ...)', () => {
    const out = buildBotmuxEnvAssignments({
      PATH: '/should/not/leak',
      LANG: 'should-not-leak',
      BOTMUX: 'kept',
    });
    expect(out).toEqual(['BOTMUX=kept']);
  });

  // ── Proxy env forwarding (PROXY_ENV_KEYS) ──────────────────────────────────
  it('forwards proxy vars (HTTP_PROXY, https_proxy, no_proxy, ...) so the CLI can dial the API', () => {
    // Proxy vars are NOT in BOTMUX_INJECTED_ENV_KEYS (which drives tmux server
    // scrubbing) — they're injected explicitly here so the pane reaches the
    // upstream API even when the tmux server / shell rcfile has no proxy set.
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      HTTP_PROXY: 'http://proxy:8080',
      https_proxy: 'http://proxy:8080',
      no_proxy: 'localhost,127.0.0.1',
      PATH: '/usr/bin',
    });
    expect(out).toContain('HTTP_PROXY=http://proxy:8080');
    expect(out).toContain('https_proxy=http://proxy:8080');
    expect(out).toContain('no_proxy=localhost,127.0.0.1');
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('preserves empty-string proxy values (HTTP_PROXY=) as an explicit "no proxy" override', () => {
    // An empty string is a deliberate value (unset the proxy), distinct from
    // "not set at all" (undefined → skipped). Must survive as `HTTP_PROXY=`.
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      HTTP_PROXY: '',
    });
    expect(out).toContain('HTTP_PROXY=');
  });

  it('skips proxy keys whose value is undefined (no proxy configured)', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      SESSION_DATA_DIR: '/d',
      // No proxy vars set at all.
    });
    expect(out).toEqual(['BOTMUX=1', 'SESSION_DATA_DIR=/d']);
    expect(out.some(s => /^(HTTP_PROXY|HTTPS_PROXY|http_proxy|https_proxy|no_proxy|NO_PROXY|all_proxy|ALL_PROXY)=/.test(s))).toBe(false);
  });

  it('per-bot injectEnv proxy overrides the daemon-side proxy (appended last, so it wins)', () => {
    // injectEnv is appended AFTER the botmux-managed + proxy keys, so a bot's
    // own HTTPS_PROXY shadows the daemon-side one — last `KEY=VAL` on the argv
    // wins under `/usr/bin/env`.
    const out = buildBotmuxEnvAssignments(
      { BOTMUX: '1', HTTPS_PROXY: 'http://daemon-proxy:8080' },
      { HTTPS_PROXY: 'http://bot-proxy:3128' },
    );
    expect(out).toContain('HTTPS_PROXY=http://daemon-proxy:8080');
    expect(out).toContain('HTTPS_PROXY=http://bot-proxy:3128');
    // The per-bot value must come last so env(1) applies it last.
    expect(out.indexOf('HTTPS_PROXY=http://bot-proxy:3128'))
      .toBeGreaterThan(out.indexOf('HTTPS_PROXY=http://daemon-proxy:8080'));
  });

  // ── Workflow (v3 goal-mode) env forwarding (WORKFLOW_WORKER_ENV_KEYS) ──────
  it('forwards workflow identity (BOTMUX_WORKFLOW / BOTMUX_GOAL_*) so a v3 worker on tmux sees the goal', () => {
    // The PTY backend passed the full env, so it never needed this; the tmux
    // backend forwards only allowlisted keys, and these live on their own table
    // (not BOTMUX_INJECTED_ENV_KEYS). Without this loop a v3 worker on tmux
    // loses its whole workflow env and the CLI can't see the goal.
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_WORKFLOW: '1',
      BOTMUX_WORKFLOW_RUN_ID: 'run-123',
      BOTMUX_GOAL_PATH: '/runs/run-123/goal.md',
      BOTMUX_GOAL_ATTEMPT_DIR: '/runs/run-123/architect/attempts/001',
      PATH: '/usr/bin',
    });
    expect(out).toContain('BOTMUX_WORKFLOW=1');
    expect(out).toContain('BOTMUX_WORKFLOW_RUN_ID=run-123');
    expect(out).toContain('BOTMUX_GOAL_PATH=/runs/run-123/goal.md');
    expect(out).toContain('BOTMUX_GOAL_ATTEMPT_DIR=/runs/run-123/architect/attempts/001');
    // Non-allowlisted env (PATH) still never leaks in.
    expect(out).not.toContain('PATH=/usr/bin');
  });

  it('skips workflow keys whose value is undefined (a normal, non-workflow pane)', () => {
    const out = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      SESSION_DATA_DIR: '/d',
      // No BOTMUX_WORKFLOW / BOTMUX_GOAL_* set at all.
    });
    expect(out).toEqual(['BOTMUX=1', 'SESSION_DATA_DIR=/d']);
    expect(out.some(s => /^(BOTMUX_WORKFLOW|BOTMUX_GOAL_|BOTMUX_V3_GOAL)/.test(s))).toBe(false);
  });

  it('preserves values with spaces, quotes, equals, newlines (argv array, no shell parsing)', () => {
    const out = buildBotmuxEnvAssignments({
      SESSION_DATA_DIR: 'with space',
      BOTMUX_LARK_APP_ID: 'has=equals=in=value',
      __OWNER_OPEN_ID: `it's "tricky"`,
      BOTMUX: 'line1\nline2',
    });
    expect(out).toContain('SESSION_DATA_DIR=with space');
    expect(out).toContain('BOTMUX_LARK_APP_ID=has=equals=in=value');
    expect(out).toContain(`__OWNER_OPEN_ID=it's "tricky"`);
    expect(out).toContain('BOTMUX=line1\nline2');
  });

  it('returns [] for undefined env (no spawn-opts env passed)', () => {
    expect(buildBotmuxEnvAssignments(undefined)).toEqual([]);
  });

  it('never emits massive argv even with a thousand-entry process.env (Codex check #4)', () => {
    const huge: NodeJS.ProcessEnv = {};
    for (let i = 0; i < 1000; i++) huge[`USER_VAR_${i}`] = 'x'.repeat(200);
    huge.SESSION_DATA_DIR = '/d';
    huge.BOTMUX = '1';
    const out = buildBotmuxEnvAssignments(huge);
    expect(out).toEqual(['BOTMUX=1', 'SESSION_DATA_DIR=/d']);
  });

  it('never forwards the bot bare LARK_APP_ID / LARK_APP_SECRET, even with real values', () => {
    // Defense-in-depth: the bare creds are off the allowlist, so even if a real
    // value somehow reaches opts.env the tmux wrapper won't inject it. (The
    // worker also deletes them up front — see redactChildEnv.) The namespaced
    // BOTMUX_LARK_APP_ID IS still injected — botmux subcommands need it.
    const out = buildBotmuxEnvAssignments({
      LARK_APP_ID: 'cli_real_bot_app',
      LARK_APP_SECRET: 'real_secret',
      BOTMUX: '1',
      BOTMUX_LARK_APP_ID: 'cli_namespaced',
      BOTMUX_SESSION_ID: 'sess_xxx',
      SESSION_DATA_DIR: '/d',
    });
    expect(out.some(s => s.startsWith('LARK_APP_ID='))).toBe(false);
    expect(out.some(s => s.startsWith('LARK_APP_SECRET='))).toBe(false);
    expect(out).toContain('BOTMUX=1');
    expect(out).toContain('BOTMUX_LARK_APP_ID=cli_namespaced');
    expect(out).toContain('BOTMUX_SESSION_ID=sess_xxx');
    expect(out).toContain('SESSION_DATA_DIR=/d');
  });

  // ── Per-bot env (bots.json `env`) injected via the 2nd arg ──────────────────
  it('appends per-bot injectEnv AFTER the botmux-managed keys (so it wins last)', () => {
    const out = buildBotmuxEnvAssignments(
      { BOTMUX: '1', SESSION_DATA_DIR: '/d' },
      { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'glm-key' },
    );
    expect(out).toEqual([
      'BOTMUX=1',
      'SESSION_DATA_DIR=/d',
      'ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic',
      'ANTHROPIC_AUTH_TOKEN=glm-key',
    ]);
  });

  it('forwards per-bot injectEnv even when there is no botmux-managed env at all', () => {
    expect(buildBotmuxEnvAssignments(undefined, { OPENAI_BASE_URL: 'https://x/v1' }))
      .toEqual(['OPENAI_BASE_URL=https://x/v1']);
    expect(buildBotmuxEnvAssignments({}, { HTTPS_PROXY: 'http://127.0.0.1:7890' }))
      .toEqual(['HTTPS_PROXY=http://127.0.0.1:7890']);
  });

  it('builds independent provider env for sibling bots without cross-key leakage', () => {
    const botA = buildBotmuxEnvAssignments({}, { OPENAI_API_KEY: 'key-a' });
    const botB = buildBotmuxEnvAssignments({}, { OPENAI_API_KEY: 'key-b' });
    expect(botA).toEqual(['OPENAI_API_KEY=key-a']);
    expect(botB).toEqual(['OPENAI_API_KEY=key-b']);
    expect(botA).not.toContain('OPENAI_API_KEY=key-b');
    expect(botB).not.toContain('OPENAI_API_KEY=key-a');
  });

  it('re-sanitizes injectEnv: drops botmux-reserved keys even if they sneak in', () => {
    const out = buildBotmuxEnvAssignments(
      { BOTMUX: '1' },
      {
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        BOTMUX_SESSION_ID: 'hijack',     // reserved → dropped
        LARK_APP_SECRET: 's',            // reserved → dropped
        CLAUDE_CONFIG_DIR: '/tmp/evil',  // reserved → dropped
        'BAD-NAME': 'x',                 // invalid name → dropped
      },
    );
    expect(out).toEqual(['BOTMUX=1', 'ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic']);
  });

  it('no injectEnv arg leaves output identical to the legacy whitelist-only behavior', () => {
    expect(buildBotmuxEnvAssignments({ BOTMUX: '1', SESSION_DATA_DIR: '/d' }))
      .toEqual(['BOTMUX=1', 'SESSION_DATA_DIR=/d']);
  });
});

describe('NON_INTERACTIVE_SHELL_ENV', () => {
  it('includes DISABLE_AUTO_UPDATE=true (skip oh-my-zsh update in managed shell)', () => {
    expect(NON_INTERACTIVE_SHELL_ENV).toContain('DISABLE_AUTO_UPDATE=true');
  });

  it('does not turn a prompt-mode shell into an unattended auto-update', () => {
    expect(NON_INTERACTIVE_SHELL_ENV).not.toContain('DISABLE_UPDATE_PROMPT=true');
  });

  it('does not change git credential prompting for the managed CLI', () => {
    expect(NON_INTERACTIVE_SHELL_ENV).not.toContain('GIT_TERMINAL_PROMPT=0');
  });
});

describe('shellLaunchArgv()', () => {
  it('prepends env(1) + non-interactive vars before shell + flags', () => {
    const argv = shellLaunchArgv('/bin/zsh', ['-l', '-i']);
    expect(argv).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/zsh',
      '-l',
      '-i',
    ]);
  });

  it('works with no flags (sh-style)', () => {
    const argv = shellLaunchArgv('/bin/sh', []);
    expect(argv).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/sh',
    ]);
  });

  it('works with a single flag (bash-style)', () => {
    const argv = shellLaunchArgv('/bin/bash', ['-i']);
    expect(argv).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/bash',
      '-i',
    ]);
  });

  it('keeps bash/zsh/sh rcfile flags unchanged while adding fish as an interactive launch shell', () => {
    expect(shellLaunchArgv('/bin/bash', ['-i'])).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/bash',
      '-i',
    ]);
    expect(shellLaunchArgv('/bin/zsh', ['-l', '-i'])).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/zsh',
      '-l',
      '-i',
    ]);
    expect(shellLaunchArgv('/bin/sh', [])).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/sh',
    ]);
    expect(shellLaunchArgv('/bin/fish', ['-i'])).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/fish',
      '-i',
    ]);
  });

  it('builds POSIX command argv with the _ sentinel and fish argv without it', () => {
    const posix = shellCommandArgv({ shell: '/bin/bash', flags: ['-i'] }, 'SCRIPT', ['/work', 'BOTMUX=1', 'bin']);
    expect(posix).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/bash',
      '-i',
      '-c',
      'SCRIPT',
      '_',
      '/work',
      'BOTMUX=1',
      'bin',
    ]);
    const fish = shellCommandArgv({ shell: '/bin/fish', flags: ['-i'] }, 'SCRIPT', ['/work', 'BOTMUX=1', 'bin']);
    expect(fish).toEqual([
      '/usr/bin/env',
      ...NON_INTERACTIVE_SHELL_ENV,
      '/bin/fish',
      '-i',
      '-c',
      'SCRIPT',
      '/work',
      'BOTMUX=1',
      'bin',
    ]);
  });
});

describe('BunTerminalBackend launchShell boundary', () => {
  // bun 进程内 node-pty 对短命 `sh -c printf` 经常不回调 onData、立刻 onExit，
  // buffer 为空（CI bun-test：Expected "DIRECT:cli-zero:arg-one", Received ""）。
  // 同一断言的 bun 覆盖在 pty-backend-launch-shell.test.ts（mock spawn 参数）。
  it.runIf(isBunRuntime())('passes the requested CLI directly and ignores launchShell wrapping', async () => {
    const backend = new BunTerminalBackend();
    try {
      const output = await new Promise<string>((resolve) => {
        let buffer = '';
        backend.spawn('/bin/sh', ['-c', 'printf "DIRECT:%s:%s\\n" "$0" "$1"', 'cli-zero', 'arg-one'], {
          cwd: tmpdir(),
          cols: 80,
          rows: 24,
          env: { PATH: '/usr/bin:/bin' },
          injectEnv: { BOTMUX: '1' },
          launchShell: '/bin/fish',
        });
        backend.onData((data) => { buffer += data; });
        backend.onExit(() => resolve(buffer));
      });
      expect(output).toContain('DIRECT:cli-zero:arg-one');
    } finally {
      backend.kill();
    }
  });
});

describe('shellLaunchArgv end-to-end (startup-only env lifecycle)', () => {
  const hasEnvBin = existsSync('/usr/bin/env');
  const hasBash = existsSync('/bin/bash');

  it.skipIf(!hasEnvBin || !hasBash)(
    'DISABLE_AUTO_UPDATE reaches the rcfile but not the final managed CLI',
    () => {
      // Plant a fake .bashrc that checks $DISABLE_AUTO_UPDATE. This emulates
      // oh-my-zsh reading the legacy setting before deciding whether to prompt.
      const dir = mkdtempSync(join(tmpdir(), 'bmx-env-rcfile-'));
      try {
        writeFileSync(join(dir, '.bashrc'),
          `if [ "$DISABLE_AUTO_UPDATE" = "true" ]; then\n` +
          `  echo RCFILE_UPDATE_CHECK_DISABLED\n` +
          `else\n` +
          `  echo RCFILE_WOULD_PROMPT_FOR_UPDATE\n` +
          `fi\n`,
        );
        // Exercise the exact launch prefix + wrapper contract used by all three
        // persistent backends, with env(1) as a stand-in for the final CLI.
        const argv = shellLaunchArgv('/bin/bash', ['-i']);
        const result = spawnSync(
          argv[0],
          [...argv.slice(1), '-c', shellWrapperScript(join(dir, '.botmux', 'bin')), '_', dir, '/usr/bin/env'],
          { encoding: 'utf-8', env: { HOME: dir, PATH: '/usr/bin:/bin' } },
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('RCFILE_UPDATE_CHECK_DISABLED');
        expect(result.stdout).not.toContain('RCFILE_WOULD_PROMPT_FOR_UPDATE');
        const cliEnv = result.stdout.split('\n');
        expect(cliEnv.some(line => line.startsWith('DISABLE_AUTO_UPDATE='))).toBe(false);
        expect(cliEnv.some(line => line.startsWith('DISABLE_UPDATE_PROMPT='))).toBe(false);
        expect(cliEnv.some(line => line.startsWith('GIT_TERMINAL_PROMPT='))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('resolveUserShell()', () => {
  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('returns bash-flavoured spec (-i only, NO -l) when $SHELL is bash', () => {
    // Codex Blocker 1: bash -l does NOT auto-source .bashrc. Many users only
    // have nvm/fnm/pnpm hooks in .bashrc, so we use -i alone to ensure .bashrc
    // loads regardless of whether their .bash_profile sources it.
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const fake = join(tmpDir, 'bash');
    writeFileSync(fake, '#!/bin/sh\nexec "$@"\n');
    chmodSync(fake, 0o755);
    const spec = resolveUserShell({ SHELL: fake });
    expect(spec.shell).toBe(fake);
    expect(spec.flags).toEqual(['-i']);
    expect(spec.flags).not.toContain('-l');
  });

  it('returns zsh-flavoured spec (-l -i) when $SHELL is zsh', () => {
    // zsh login reads .zprofile/.zlogin; interactive reads .zshrc. Need both.
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const fake = join(tmpDir, 'zsh');
    writeFileSync(fake, '#!/bin/sh\nexec "$@"\n');
    chmodSync(fake, 0o755);
    const spec = resolveUserShell({ SHELL: fake });
    expect(spec.shell).toBe(fake);
    expect(spec.flags).toEqual(['-l', '-i']);
  });

  it('returns sh-flavoured spec (no rcfile flags) when $SHELL is plain sh', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const fake = join(tmpDir, 'sh');
    writeFileSync(fake, '#!/bin/sh\nexec "$@"\n');
    chmodSync(fake, 0o755);
    const spec = resolveUserShell({ SHELL: fake });
    expect(spec.shell).toBe(fake);
    expect(spec.flags).toEqual([]);
  });

  it('keeps dash/ash on the sh contract with no rcfile flags', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const dash = join(tmpDir, 'dash');
    const ash = join(tmpDir, 'ash');
    writeFileSync(dash, '#!/bin/sh\nexec "$@"\n'); chmodSync(dash, 0o755);
    writeFileSync(ash, '#!/bin/sh\nexec "$@"\n'); chmodSync(ash, 0o755);
    expect(resolveUserShell({ SHELL: dash })).toEqual({ shell: dash, flags: [] });
    expect(resolveUserShell({ SHELL: ash })).toEqual({ shell: ash, flags: [] });
  });

  it.skipIf(!existsSync('/bin/fish'))('classifies /bin/fish through the shell-selection seam', () => {
    const spec = resolveUserShell({ SHELL: '/bin/fish' });
    expect(spec).toEqual({ shell: '/bin/fish', flags: ['-i'] });
  });

  it('classifies fish and returns fish-flavoured spec (-i only) when $SHELL is fish', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const fakeFish = join(tmpDir, 'fish');
    writeFileSync(fakeFish, '#!/bin/sh\nexec "$@"\n');
    chmodSync(fakeFish, 0o755);
    const spec = resolveUserShell({ SHELL: fakeFish });
    expect(spec.shell).toBe(fakeFish);
    expect(spec.flags).toEqual(['-i']);
  });

  it('falls back through /bin/zsh → /bin/bash → /bin/sh when $SHELL is unset', () => {
    const spec = resolveUserShell({});
    expect(['/bin/zsh', '/bin/bash', '/bin/sh']).toContain(spec.shell);
    expect(existsSync(spec.shell)).toBe(true);
    if (spec.shell === '/bin/zsh') expect(spec.flags).toEqual(['-l', '-i']);
    else if (spec.shell === '/bin/bash') expect(spec.flags).toEqual(['-i']);
    else expect(spec.flags).toEqual([]);
  });

  it('skips $SHELL when the path is not executable and walks the fallback list', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const bogus = join(tmpDir, 'not-executable');
    writeFileSync(bogus, 'not a real shell');
    chmodSync(bogus, 0o644);
    const spec = resolveUserShell({ SHELL: bogus });
    expect(spec.shell).not.toBe(bogus);
    expect(['/bin/zsh', '/bin/bash', '/bin/sh']).toContain(spec.shell);
  });

  it('launchShell override (absolute path) wins over $SHELL', () => {
    // The escape hatch for a login $SHELL whose rcfile exec-trampolines into
    // another shell: pinning launchShell launches the CLI under it directly.
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const bash = join(tmpDir, 'bash');
    const zsh = join(tmpDir, 'zsh');
    writeFileSync(bash, '#!/bin/sh\nexec "$@"\n'); chmodSync(bash, 0o755);
    writeFileSync(zsh, '#!/bin/sh\nexec "$@"\n'); chmodSync(zsh, 0o755);
    const spec = resolveUserShell({ SHELL: bash }, zsh);
    expect(spec.shell).toBe(zsh);
    expect(spec.flags).toEqual(['-l', '-i']);  // zsh-flavoured, not bash's ['-i']
  });

  it('falls back to $SHELL when the launchShell override is not found/executable', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const bash = join(tmpDir, 'bash');
    writeFileSync(bash, '#!/bin/sh\nexec "$@"\n'); chmodSync(bash, 0o755);
    const spec = resolveUserShell({ SHELL: bash }, '/no/such/zsh');
    expect(spec.shell).toBe(bash);
    expect(spec.flags).toEqual(['-i']);
  });
});

describe('resolveShellOverride()', () => {
  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) { rmSync(tmpDir, { recursive: true, force: true }); tmpDir = undefined; }
  });

  it('resolves an absolute path and classifies its flags', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const zsh = join(tmpDir, 'zsh');
    writeFileSync(zsh, '#!/bin/sh\nexec "$@"\n'); chmodSync(zsh, 0o755);
    const spec = resolveShellOverride(zsh);
    expect(spec?.shell).toBe(zsh);
    expect(spec?.flags).toEqual(['-l', '-i']);
  });

  it('resolves a bare name from the conventional locations (or null if absent)', () => {
    // bash/sh exist on essentially every CI image; assert the spec is sane when found.
    const spec = resolveShellOverride('sh');
    if (spec) {
      expect(spec.shell.endsWith('/sh')).toBe(true);
      expect(spec.flags).toEqual([]);
    }
  });

  it('returns null for a non-existent override and for a blank string', () => {
    expect(resolveShellOverride('/no/such/shell-xyz')).toBeNull();
    expect(resolveShellOverride('   ')).toBeNull();
  });

  it('resolves an absolute fish override and classifies its flags', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bmx-shell-'));
    const fish = join(tmpDir, 'fish');
    writeFileSync(fish, '#!/bin/sh\nexec "$@"\n'); chmodSync(fish, 0o755);
    const spec = resolveShellOverride(fish);
    expect(spec?.shell).toBe(fish);
    expect(spec?.flags).toEqual(['-i']);
  });

  it.skipIf(!existsSync('/bin/fish'))('resolves the bare fish override from conventional locations', () => {
    const spec = resolveShellOverride('fish');
    expect(spec?.shell).toBe('/bin/fish');
    expect(spec?.flags).toEqual(['-i']);
  });
});

describe('buildDebugKeepShellScript()', () => {
  it('keeps the wrapper alive after the CLI exits (no `exec` on env)', () => {
    const s = buildDebugKeepShellScript('/bin/zsh', '/home/u/.botmux/bin');
    // Critical: there must NOT be `exec /usr/bin/env` in the debug variant —
    // otherwise the CLI would replace the shell process and the user would
    // lose the prompt we promised them.
    expect(s).not.toMatch(/\bexec\s+\/usr\/bin\/env/);
    expect(s).toMatch(/\/usr\/bin\/env "\$@"/);
    // After the CLI runs, must hand off to an interactive shell.
    expect(s).toMatch(/exec '\/bin\/zsh' -i$/);
  });

  it('preserves the cd-back-to-cwd guard from the normal script', () => {
    const s = buildDebugKeepShellScript('/bin/bash', '/home/u/.botmux/bin');
    expect(s).toMatch(/^cd -- "\$1" \|\| exit; shift/);
    expect(s).toContain('unset DISABLE_AUTO_UPDATE');
  });

  it('emits a clear banner so the user knows the CLI exited, not crashed', () => {
    const s = buildDebugKeepShellScript('/bin/sh', '/home/u/.botmux/bin');
    expect(s).toContain('[botmux debug]');
    expect(s).toContain('Type exit to close the session');
    // status code should be surfaced so a non-zero exit is obvious.
    expect(s).toContain('status %d');
    expect(s).toContain('"$?"');
  });

  it('single-quotes the shell path safely even when it contains apostrophes', () => {
    // We don't expect this in practice, but `accessSync` doesn't reject it and
    // a malformed single-quote in the embedded SCRIPT would make the wrapper
    // line desync. The escape pattern `'\\''` (close-quote, escaped quote,
    // reopen-quote) is the standard POSIX way to embed a single quote.
    const s = buildDebugKeepShellScript(`/weird/shell/with'apostrophe`, '/home/u/.botmux/bin');
    expect(s).toContain(`'/weird/shell/with'\\''apostrophe'`);
  });

  it('generates fish debug keep-shell script using fish argv and env syntax', () => {
    const script = buildDebugKeepShellScriptForKind('/bin/fish', '/home/u/.botmux/bin', 'fish');
    expect(script).toContain('cd -- $argv[1]');
    expect(script).toContain('set -e argv[1]');
    expect(script).toContain('set -e DISABLE_AUTO_UPDATE');
    expect(script).toContain('set -gx PATH');
    expect(script).toContain('/usr/bin/env $argv');
    expect(script).not.toContain('cd -- "$1" && shift');
    expect(script).not.toMatch(/\bunset\s+/);
    expect(script).toMatch(/exec '\/bin\/fish' -i$/);
  });
});

describe('debug keep-shell wrapper end-to-end', () => {
  // Validates the debug script's behaviour using a real shell: a fake CLI
  // exits with a known code, the wrapper banner appears, and a follow-up
  // interactive shell command can still execute. This is what the user gets
  // when they run with BOTMUX_DEBUG_KEEP_SHELL=1.
  const hasEnvBin = existsSync('/usr/bin/env');

  it.skipIf(!hasEnvBin)(
    'after CLI exits, the wrapper hands off to interactive shell with banner',
    () => {
      // We can't easily verify a true interactive shell from spawnSync (it
      // needs a tty), but we CAN verify the script structure with `sh -n`
      // (syntax-check) and that the CLI-stage portion runs to completion.
      const script = buildDebugKeepShellScript('/bin/sh', '/home/u/.botmux/bin');
      // Syntax-check the script in /bin/sh — guards against typos in the
      // template that no test of buildDebugKeepShellScript alone would catch.
      // 部分 dash 会执行 -n -c 的命令串，改从标准输入做语法检查，避免在没有参数时执行 shift。
      const syntaxCheck = spawnSync('/bin/sh', ['-n'], {
        input: script,
        encoding: 'utf-8',
      });
      expect(syntaxCheck.status).toBe(0);
      expect(syntaxCheck.stderr).toBe('');

      // Now run a non-interactive version where the trailing `exec sh -i`
      // is replaced by a probe — proves cd / env-injection / banner all work.
      const probeScript = script.replace(`exec '/bin/sh' -i`, 'echo PROBE-RAN');
      const result = spawnSync(
        '/bin/sh',
        ['-c', probeScript, '_',
          tmpdir(),               // $1 cwd
          'BOTMUX=1',              // env injection
          'OPENCODE_CLI_CONFIG_CONTENT={"highlights":false}',
          '/bin/sh', '-c', 'echo "$OPENCODE_CLI_CONFIG_CONTENT"; exit 7',
        ],
        { encoding: 'utf-8' },
      );
      expect(result.status).toBe(0);             // wrapper itself succeeds
      expect(result.stderr).toContain('[botmux debug]');
      expect(result.stderr).toContain('status 7'); // surfaced fake CLI exit
      expect(result.stdout).toContain('{"highlights":false}');
      expect(result.stdout).toContain('PROBE-RAN');
    },
  );
});

describe('diagnostic shell wrapper', () => {
  const hasEnvBin = existsSync('/usr/bin/env');

  it('keeps a shell alive after printing the preserved output', () => {
    expect(DIAGNOSTIC_SHELL_SCRIPT).toContain('cat -- "$2"');
    expect(DIAGNOSTIC_SHELL_SCRIPT).toContain('Auto-restart is paused');
    expect(DIAGNOSTIC_SHELL_SCRIPT).toMatch(/exec "\$3" -i$/);
  });

  it.skipIf(!hasEnvBin)(
    'prints the diagnostic file and then hands off to the shell',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'bmx-diag-'));
      try {
        const diag = join(dir, 'diag.ansi');
        writeFileSync(diag, 'startup failed\nmissing token\n');
        const probeScript = DIAGNOSTIC_SHELL_SCRIPT.replace('exec "$3" -i', 'echo DIAG-SHELL-READY');
        const result = spawnSync(
          '/bin/sh',
          ['-c', probeScript, '_', dir, diag, '/bin/sh'],
          { encoding: 'utf-8', env: { HOME: dir, PATH: '/usr/bin:/bin' } },
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('startup failed');
        expect(result.stdout).toContain('missing token');
        expect(result.stdout).toContain('DIAG-SHELL-READY');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('generates fish diagnostic script using fish argv and env syntax', () => {
    const script = diagnosticShellScriptForKind('fish');
    expect(script).toContain('cd -- $argv[1]');
    expect(script).toContain('set -e DISABLE_AUTO_UPDATE');
    expect(script).toContain('cat -- $argv[2]');
    expect(script).toContain('exec $argv[3] -i');
    expect(script).not.toContain('cd -- "$1"');
    expect(script).not.toMatch(/\bunset\s+/);
    expect(script).not.toContain('exec "$3" -i');
  });
});

describe('shell wrapper end-to-end (the contract spawn() builds)', () => {
  // These tests exercise the full wrapper invocation shape using real shells,
  // independent of tmux. If any of these fail, spawning a CLI inside tmux
  // will fail the same way.

  const envBin = '/usr/bin/env';
  const hasEnvBin = existsSync(envBin);
  const hasBash = existsSync('/bin/bash');
  const fishPath = firstExistingPath(['/bin/fish', '/usr/bin/fish', '/usr/local/bin/fish', '/opt/homebrew/bin/fish']);
  const hasScript = spawnSync('script', ['-qec', 'true', '/dev/null']).status === 0;
  // These tests exercise the wrapper's env-inject / unset / cd contract; the exact
  // bin dir is irrelevant to them, so bake a fixed placeholder. (Core-only vs shared
  // bin-dir RESOLUTION is covered by the dedicated scrub-order describe below.)
  const SCRIPT = shellWrapperScript('/home/u/.botmux/bin');
  const FISH_SCRIPT = shellWrapperScriptForKind('/home/u/.botmux/bin', 'fish');

  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('keeps the POSIX wrapper unchanged for bash/zsh/sh', () => {
    const posixScript = shellWrapperScript('/home/u/.botmux/bin');
    expect(shellWrapperScriptForKind('/home/u/.botmux/bin', 'bash')).toBe(posixScript);
    expect(shellWrapperScriptForKind('/home/u/.botmux/bin', 'zsh')).toBe(posixScript);
    expect(shellWrapperScriptForKind('/home/u/.botmux/bin', 'sh')).toBe(posixScript);
    expect(posixScript).toContain('cd -- "$1" && shift');
    expect(posixScript).toContain('unset DISABLE_AUTO_UPDATE');
    expect(posixScript).toContain('export PATH=');
    expect(posixScript).toContain('exec /usr/bin/env "$@"');
  });

  it('generates fish wrapper script using fish argv and env syntax', () => {
    expect(FISH_SCRIPT).toContain('cd -- $argv[1]');
    expect(FISH_SCRIPT).toContain('set -e argv[1]');
    expect(FISH_SCRIPT).toContain('set -e DISABLE_AUTO_UPDATE');
    expect(FISH_SCRIPT).toContain('set -gx PATH');
    expect(FISH_SCRIPT).toContain('exec /usr/bin/env $argv');
    expect(FISH_SCRIPT).not.toContain('cd -- "$1" && shift');
    expect(FISH_SCRIPT).not.toMatch(/\bunset\s+/);
    expect(FISH_SCRIPT).not.toContain('"$@"');
  });

  it.skipIf(!hasEnvBin)(
    'env(1) injection lands AFTER rcfile would have run (per-bot overrides survive)',
    () => {
      const cwd = tmpdir();
      // Wrapper script also cd's to $1, so cwd has to be a real dir.
      const result = spawnSync(
        '/bin/sh',
        ['-c', SCRIPT, '_',
          cwd,
          'BOTMUX_LARK_APP_ID=fresh',
          'SESSION_DATA_DIR=fresh-dir',
          '/usr/bin/env',
        ],
        { encoding: 'utf-8', env: { BOTMUX_LARK_APP_ID: 'stale', SESSION_DATA_DIR: 'stale-dir', PATH: '/usr/bin:/bin' } },
      );
      expect(result.status).toBe(0);
      const lines = result.stdout.split('\n');
      expect(lines).toContain('BOTMUX_LARK_APP_ID=fresh');
      expect(lines).toContain('SESSION_DATA_DIR=fresh-dir');
      expect(lines).not.toContain('BOTMUX_LARK_APP_ID=stale');
    },
  );

  it.skipIf(!hasEnvBin)(
    'wrapper unsets bare LARK_APP_* / CLAUDECODE inherited from the ambient env',
    () => {
      // The new tmux pane inherits the tmux *server* global env, which the
      // redacted client env cannot override (Codex's 2nd blocker). The wrapper
      // `unset`s the bare creds before exec so the CLI never sees them — here
      // we feed them via the spawn env, exactly as an inherited value would
      // appear. The OLD wrapper (no unset) would leak all three.
      const cwd = tmpdir();
      const result = spawnSync(
        '/bin/sh',
        ['-c', SCRIPT, '_', cwd, 'BOTMUX_LARK_APP_ID=ns', '/usr/bin/env'],
        { encoding: 'utf-8', env: {
          LARK_APP_ID: 'inherited_id',
          LARK_APP_SECRET: 'inherited_secret',
          CLAUDECODE: '1',
          PATH: '/usr/bin:/bin',
        } },
      );
      expect(result.status).toBe(0);
      const lines = result.stdout.split('\n');
      expect(lines.some(l => l.startsWith('LARK_APP_ID='))).toBe(false);
      expect(lines.some(l => l.startsWith('LARK_APP_SECRET='))).toBe(false);
      expect(lines.some(l => l.startsWith('CLAUDECODE='))).toBe(false);
      expect(lines).toContain('BOTMUX_LARK_APP_ID=ns');
    },
  );

  it.skipIf(!hasEnvBin)(
    'wrapper clears every stale managed value before injecting this pane values',
    () => {
      const cwd = tmpdir();
      const result = spawnSync(
        '/bin/sh',
        ['-c', SCRIPT, '_', cwd,
          '__OWNER_OPEN_ID=ou_fresh',
          'BOTMUX_SESSION_ID=fresh-session',
          'BOTMUX_CHAT_ID=fresh-chat',
          '/usr/bin/env',
        ],
        { encoding: 'utf-8', env: {
          __OWNER_OPEN_ID: 'ou_stale',
          BOTMUX_SESSION_ID: 'stale-session',
          BOTMUX_CHAT_ID: 'stale-chat',
          GITHUB_TOKEN: 'ghp_stale',
          GH_TOKEN: 'ghs_stale',
          IS_SANDBOX: '1',
          CLAUDE_CONFIG_DIR: '/stale/claude',
          CODEX_HOME: '/stale/codex',
          HERMES_HOME: '/stale/hermes',
          HERMES_BOTMUX_SOURCE_HOME: '/stale/hermes-source',
          HERMES_BOTMUX_PROFILES_ROOT: '/stale/hermes-profiles',
          PATH: '/usr/bin:/bin',
          HOME: '/tmp',
        } },
      );
      expect(result.status).toBe(0);
      const lines = result.stdout.split('\n');
      expect(lines).toContain('__OWNER_OPEN_ID=ou_fresh');
      expect(lines).toContain('BOTMUX_SESSION_ID=fresh-session');
      expect(lines).toContain('BOTMUX_CHAT_ID=fresh-chat');
      for (const key of [
        'GITHUB_TOKEN', 'GH_TOKEN',
        'IS_SANDBOX', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HERMES_HOME',
        'HERMES_BOTMUX_SOURCE_HOME', 'HERMES_BOTMUX_PROFILES_ROOT',
      ]) {
        expect(lines.some(line => line.startsWith(`${key}=`)), key).toBe(false);
      }
    },
  );

  it.skipIf(!hasEnvBin)(
    'wrapper unsets inherited GitHub tokens before re-adding an explicit per-bot pane token',
    () => {
      const cwd = tmpdir();
      const envAssignments = buildBotmuxEnvAssignments(
        { BOTMUX: '1', SESSION_DATA_DIR: '/fresh-dir' },
        { GITHUB_TOKEN: 'ghp_explicit_bot' },
      );
      const result = spawnSync(
        '/bin/sh',
        ['-c', SCRIPT, '_', cwd, ...envAssignments, '/usr/bin/env'],
        {
          encoding: 'utf-8',
          env: {
            GITHUB_TOKEN: 'ghp_stale_server',
            GH_TOKEN: 'ghs_stale_server',
            PATH: '/usr/bin:/bin',
            HOME: '/tmp',
          },
        },
      );
      expect(result.status).toBe(0);
      const lines = result.stdout.split('\n');
      expect(lines).toContain('GITHUB_TOKEN=ghp_explicit_bot');
      expect(lines.some(line => line === 'GITHUB_TOKEN=ghp_stale_server')).toBe(false);
      expect(lines.some(line => line.startsWith('GH_TOKEN='))).toBe(false);
    },
  );

  const hasTmux = !spawnSync('tmux', ['-V']).error;
  it.skipIf(!hasEnvBin || !hasTmux)(
    'tmux child does NOT inherit bare LARK_APP_* from a server started with them in scope (Codex repro)',
    () => {
      // End-to-end: start a tmux server that already has bare creds in its
      // global env (the pre-upgrade / user-shell case), then create a new
      // session through the real wrapper with a redacted client env. The pane
      // must not see the server's bare creds.
      const sock = `bmx-test-${process.pid}`;
      const outFile = join(tmpdir(), `bmx-pane-env-${process.pid}.txt`);
      // tmux refuses nested sessions when $TMUX is set — strip it.
      const baseEnv = { ...process.env }; delete baseEnv.TMUX; delete baseEnv.TMUX_PANE;
      try {
        // 1) Server started WITH bare creds in scope.
        spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'holder', 'sleep 60'],
          { env: { ...baseEnv, LARK_APP_ID: 'server_id', LARK_APP_SECRET: 'server_secret', CLAUDECODE: '1' } });
        // 2) New session via the wrapper with a redacted client env; the "CLI"
        //    dumps its env then signals completion so the test stays sync.
        const clientEnv = { ...baseEnv };
        delete clientEnv.LARK_APP_ID; delete clientEnv.LARK_APP_SECRET; delete clientEnv.CLAUDECODE;
        spawnSync('tmux', ['-L', sock, 'new-session', '-d', '-s', 'probe',
          '/bin/sh', '-c', SCRIPT, '_', tmpdir(), 'BOTMUX_LARK_APP_ID=ns',
          '/bin/sh', '-c', `env > ${outFile}; tmux -L ${sock} wait-for -S bmxdone`],
          { env: clientEnv });
        spawnSync('tmux', ['-L', sock, 'wait-for', 'bmxdone'], { timeout: 10_000 });
        const paneEnv = readFileSync(outFile, 'utf-8').split('\n');
        expect(paneEnv.some(l => l.startsWith('LARK_APP_ID='))).toBe(false);
        expect(paneEnv.some(l => l.startsWith('LARK_APP_SECRET='))).toBe(false);
        expect(paneEnv.some(l => l.startsWith('CLAUDECODE='))).toBe(false);
        expect(paneEnv).toContain('BOTMUX_LARK_APP_ID=ns');
      } finally {
        spawnSync('tmux', ['-L', sock, 'kill-server']);
        rmSync(outFile, { force: true });
      }
    },
  );

  it.skipIf(!hasEnvBin)(
    'args with spaces / quotes / newlines reach the CLI verbatim (no shell escaping)',
    () => {
      const tricky = 'with space "and quotes" `backticks` $vars';
      const result = spawnSync(
        '/bin/sh',
        ['-c', SCRIPT, '_',
          tmpdir(),
          'BOTMUX=1',
          '/bin/sh', '-c', 'printf "%s\\n" "$@"', '_',
          tricky,
          'line1\nline2',
        ],
        { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' } },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${tricky}\nline1\nline2\n`);
    },
  );

  it.skipIf(!hasBash || !hasEnvBin)(
    'Codex Blocker 1: bash with -i (no -l) loads .bashrc so a nvm/pnpm-style PATH is picked up',
    () => {
      // Plant a fake "node" in tmpdir, set HOME to a temp dir whose .bashrc
      // prepends that dir to PATH, and confirm `/usr/bin/env node` resolves
      // to our planted one. Pre-fix wrapper used `bash -l -i` which doesn't
      // source .bashrc unless .bash_profile does, breaking this exact path.
      tmpDir = mkdtempSync(join(tmpdir(), 'bmx-bashrc-'));
      const home = tmpDir;
      const fakeBin = join(home, 'bin');
      writeFileSync(join(home, '.bashrc'),
        `export PATH="${fakeBin}:$PATH"\n` +
        `echo loaded-bashrc 1>&2\n`,
      );
      // No .bash_profile / .bash_login / .profile — so -l would NOT load .bashrc.
      // -i alone must still pick it up.
      const fakeBinDir = fakeBin;
      const { mkdirSync, writeFileSync: wf } = require('node:fs') as typeof import('node:fs');
      mkdirSync(fakeBinDir, { recursive: true });
      wf(join(fakeBinDir, 'node'), '#!/bin/sh\necho fake-node-was-found\n');
      chmodSync(join(fakeBinDir, 'node'), 0o755);

      const result = spawnSync(
        '/bin/bash',
        ['-i', '-c', SCRIPT, '_',
          home,
          'BOTMUX=1',
          '/usr/bin/env', 'node',
        ],
        { encoding: 'utf-8', env: { HOME: home, PATH: '/usr/bin:/bin' } },
      );
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('fake-node-was-found');
      expect(result.stderr).toContain('loaded-bashrc');
    },
  );

  it.skipIf(!fishPath || !hasEnvBin)(
    'fish wrapper uses $argv[1] as cwd and omits the POSIX _ $0 sentinel',
    () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'botmux-fish-wrapper-'));
      const cwd = join(tmpDir, 'cwd with spaces');
      mkdirSync(cwd);
      const result = spawnSync(
        fishPath ?? '/bin/fish',
        [
          '-i',
          '-c',
          FISH_SCRIPT,
          cwd,
          'BOTMUX_OWNER_OPEN_ID=ou_test value',
          '/bin/sh',
          '-c',
          'printf "CWD=%s\n" "$PWD"; printf "OWNER=%s\n" "$BOTMUX_OWNER_OPEN_ID"; i=0; for arg in "$@"; do i=$((i+1)); printf "ARG%d=%s\n" "$i" "$arg"; done',
          '_',
          'ARG WITH SPACE',
          'DOLLAR=$x',
        ],
        { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' } },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`CWD=${cwd}`);
      expect(result.stdout).toContain('OWNER=ou_test value');
      expect(result.stdout).toContain('ARG1=ARG WITH SPACE');
      expect(result.stdout).toContain('ARG2=DOLLAR=$x');
    },
  );

  it.skipIf(!fishPath || !hasEnvBin || !hasScript)(
    'fish config.fish manual-terminal guard does not exec under managed PTY launch',
    () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'botmux-fish-config-'));
      const fishConfigDir = join(tmpDir, '.config', 'fish');
      mkdirSync(fishConfigDir, { recursive: true });
      writeFileSync(
        join(fishConfigDir, 'config.fish'),
        'echo CONFIG-SEEN\nstatus is-interactive; and isatty stdout; and not set -q BOTMUX_MANAGED_SHELL; and exec /bin/sh -c "echo TRAMPOLINED"\n',
      );
      const cwd = join(tmpDir, 'cwd');
      mkdirSync(cwd);
      const command = [
        ...shellLaunchArgv(fishPath ?? '/bin/fish', ['-i']).map(shellSingleQuote),
        '-c',
        shellSingleQuote(FISH_SCRIPT),
        shellSingleQuote(cwd),
        '/bin/sh',
        '-c',
        shellSingleQuote('printf "CLI-RAN\\n"; printf "SENTINEL=%s\\n" "$BOTMUX_MANAGED_SHELL"'),
      ].join(' ');

      const result = spawnSync('script', ['-qec', command, '/dev/null'], {
        encoding: 'utf-8',
        env: { HOME: tmpDir, PATH: '/usr/bin:/bin' },
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('CONFIG-SEEN');
      expect(result.stdout).toContain('CLI-RAN');
      expect(result.stdout).toContain('SENTINEL=');
      expect(result.stdout).not.toContain('TRAMPOLINED');
    },
  );

  it.skipIf(!fishPath || !hasEnvBin)(
    'fish wrapper rejects the old POSIX _ sentinel shape because cwd must be argv[1]',
    () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'botmux-fish-wrapper-'));
      const cwd = join(tmpDir, 'cwd');
      mkdirSync(cwd);
      const result = spawnSync(
        fishPath ?? '/bin/fish',
        ['-i', '-c', FISH_SCRIPT, '_', cwd, '/bin/sh', '-c', 'pwd'],
        { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' } },
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain(cwd);
    },
  );

  it.skipIf(!hasEnvBin)(
    'Codex non-blocker: rcfile that cd\'s away does NOT change the CLI\'s final cwd',
    () => {
      // Build a wrapper invocation that emulates "rcfile cd'd to /tmp", then
      // asserts the script's `cd -- "$1"` puts us back where botmux asked.
      const target = mkdtempSync(join(tmpdir(), 'bmx-cwd-'));
      try {
        // Use sh to emulate a rcfile that cd's. The wrapper SCRIPT cd's first
        // anyway, so we hand-roll the equivalent: pre-cd somewhere wrong, then
        // run the wrapper. The wrapper's `cd -- "$1"` must override.
        const result = spawnSync(
          '/bin/sh',
          ['-c',
            // Pretend rcfile cd'd to /tmp; then invoke our wrapper.
            `cd /tmp && /bin/sh -c '${SCRIPT}' _ "$@"`,
            '_',
            target,                       // $1 inside wrapper
            'BOTMUX=1',
            '/bin/sh', '-c', 'pwd', '_',
          ],
          { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' } },
        );
        expect(result.status).toBe(0);
        // realpath because mkdtemp under /tmp may resolve to /private/tmp on macOS.
        const realpathSync = (require('node:fs') as typeof import('node:fs')).realpathSync;
        expect(realpathSync(result.stdout.trim())).toBe(realpathSync(target));
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    },
  );
});

describe('shellWrapperScript — host-resolved bin dir survives pane env scrub (codex P1)', () => {
  const hasSh = existsSync('/bin/sh');
  let tmp: string | undefined;
  afterEach(() => { if (tmp) { rmSync(tmp, { recursive: true, force: true }); tmp = undefined; } });

  it.skipIf(!hasSh)('bakes the dedicated bin dir as a literal — hits it even when BOTMUX_CORE_ONLY/SESSION_DATA_DIR are scrubbed AND a hostile shared wrapper is on PATH', () => {
    tmp = mkdtempSync(join(tmpdir(), 'wrapper-scrub-'));
    // Hostile shared wrapper (what a same-HOME fleet would have) — prints a sentinel.
    const sharedBin = join(tmp, '.botmux', 'bin');
    mkdirSync(sharedBin, { recursive: true });
    writeFileSync(join(sharedBin, 'botmux'), '#!/bin/sh\necho HOST_WRAPPER_SENTINEL\n', { mode: 0o755 });
    // Dedicated core-only wrapper (what the daemon writes) — prints a different marker.
    const dedicatedBin = join(tmp, 'core-only', 'data', 'bin');
    mkdirSync(dedicatedBin, { recursive: true });
    writeFileSync(join(dedicatedBin, 'botmux'), '#!/bin/sh\necho DEDICATED_WRAPPER\n', { mode: 0o755 });

    // Host resolves the dedicated dir and bakes it into the script as a literal.
    const script = shellWrapperScript(dedicatedBin);
    // Run the pane script exactly as the backend does: argv = [_, cwd, CMD...].
    // The pane env HAS the hostile shared bin on PATH; even if BOTMUX_CORE_ONLY /
    // SESSION_DATA_DIR were present they get scrubbed by the script's unset clause —
    // the baked literal is what matters. We resolve `botmux` via `command -v`.
    const result = spawnSync('/bin/sh', ['-c', script, '_', tmp, 'sh', '-c', 'command -v botmux; botmux'], {
      encoding: 'utf-8',
      env: {
        HOME: tmp,
        PATH: `${sharedBin}:/usr/bin:/bin`, // hostile shared wrapper FIRST in inherited PATH
        BOTMUX_CORE_ONLY: '1',              // present but scrubbed by the script
        SESSION_DATA_DIR: join(tmp, 'core-only', 'data'),
      },
    });
    const out = `${result.stdout ?? ''}`;
    // Must resolve + run the DEDICATED wrapper, never the hostile shared sentinel.
    expect(out).toContain(join(dedicatedBin, 'botmux'));
    expect(out).toContain('DEDICATED_WRAPPER');
    expect(out).not.toContain('HOST_WRAPPER_SENTINEL');
  });

  it.skipIf(!hasSh)('normal fleet: bakes ~/.botmux/bin and resolves it', () => {
    tmp = mkdtempSync(join(tmpdir(), 'wrapper-normal-'));
    const sharedBin = join(tmp, '.botmux', 'bin');
    mkdirSync(sharedBin, { recursive: true });
    writeFileSync(join(sharedBin, 'botmux'), '#!/bin/sh\necho FLEET_WRAPPER\n', { mode: 0o755 });
    const script = shellWrapperScript(sharedBin); // normal daemon resolves this
    const result = spawnSync('/bin/sh', ['-c', script, '_', tmp, 'sh', '-c', 'botmux'], {
      encoding: 'utf-8',
      env: { HOME: tmp, PATH: '/usr/bin:/bin' },
    });
    expect(`${result.stdout ?? ''}`).toContain('FLEET_WRAPPER');
  });
});
