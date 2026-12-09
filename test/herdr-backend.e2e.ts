/**
 * E2E test: HerdrBackend spawn, output capture, detach, re-attach, destroy.
 *
 * Runs against a real `herdr` binary in a dedicated named session so it can't
 * step on the user's default session or any in-flight bmx-* work.
 *
 * Verifies:
 *   1. spawn() creates a herdr session + botmux agent, output reaches onData
 *   2. kill() detaches the backend; the herdr session keeps running
 *   3. A fresh HerdrBackend on the same name re-attaches (no fresh CLI,
 *      pane content recoverable via `pane read`)
 *   4. destroySession() actually stops the herdr session
 *   5. listBotmuxSessions() enumerates bmx-* sessions
 *
 * Requires: `herdr` on PATH. Skips otherwise.
 * Run: bunx vitest run --project e2e test/herdr-backend.e2e.ts
 */
import { describe, it, expect, afterAll, afterEach, beforeEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { HerdrBackend } from '../src/adapters/backend/herdr-backend.js';
import { OBSERVE_TAIL_MAX_LINES } from '../src/services/observe-terminal-tail.js';

// Unique enough to never collide with anything the user has running.
const TEST_SESSION = 'bmx-e2e7777';
const TEST_TIMEOUT = 30_000;
// Keep this root short: Unix-domain socket paths are capped at ~104 bytes on
// macOS, and named Herdr sessions append /xdg/herdr/sessions/<name>/herdr.sock.
const FIXTURE_ROOT = mkdtempSync('/tmp/botmux-herdr-e2e-');
const FAKE_MANAGED_AGENT = join(FIXTURE_ROOT, 'pi');
const FIXTURE_CONFIG = join(FIXTURE_ROOT, 'config.toml');
const FIXTURE_XDG_CONFIG_HOME = join(FIXTURE_ROOT, 'xdg');
const ORIGINAL_XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
const ORIGINAL_HERDR_CONFIG_PATH = process.env.HERDR_CONFIG_PATH;

// All Herdr sockets, session metadata, and config reads stay inside the
// fixture. Keep HOME untouched; XDG_CONFIG_HOME/HERDR_CONFIG_PATH are the
// tool-specific isolation controls supported by Herdr.
process.env.XDG_CONFIG_HOME = FIXTURE_XDG_CONFIG_HOME;
process.env.HERDR_CONFIG_PATH = FIXTURE_CONFIG;

// The managed launch verifies a known Herdr agent kind. Keep this E2E
// independent of any real coding-agent install by presenting a canonical
// `pi` executable whose process is still just /bin/bash. HERDR_AGENT is
// Herdr's cross-platform process identity hint, so detection can verify that
// the lightweight fixture is the requested managed agent.
writeFileSync(FAKE_MANAGED_AGENT, `#!/bin/bash
export HERDR_AGENT=pi
herdr pane report-agent "$HERDR_PANE_ID" \\
  --source custom:botmux-e2e --agent pi --state idle >/dev/null 2>&1
/bin/bash "$@"
`);
chmodSync(FAKE_MANAGED_AGENT, 0o700);
writeFileSync(FIXTURE_CONFIG, `[terminal]
default_shell = "/bin/sh"
shell_mode = "non_login"
`);

afterAll(() => {
  hardResetSession(TEST_SESSION);
  if (ORIGINAL_XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG_CONFIG_HOME;
  if (ORIGINAL_HERDR_CONFIG_PATH === undefined) delete process.env.HERDR_CONFIG_PATH;
  else process.env.HERDR_CONFIG_PATH = ORIGINAL_HERDR_CONFIG_PATH;
  rmSync(FIXTURE_ROOT, { recursive: true, force: true });
});

/**
 * Hard reset for a test session. `herdr session stop` is asynchronous and
 * leaves agent metadata behind in the session dir — subsequent agent naming
 * can fail with `agent_name_taken`. We follow `stop` with a forced
 * sessions-dir wipe so each test sees a truly clean slate.
 */
function hardResetSession(name: string) {
  HerdrBackend.killSession(name);
  rmSync(join(FIXTURE_XDG_CONFIG_HOME, 'herdr', 'sessions', name), { recursive: true, force: true });
}

function spawnOpts() {
  return {
    cwd: '/tmp',
    cols: 80,
    rows: 24,
    env: {
      ...process.env,
      HERDR_CONFIG_PATH: FIXTURE_CONFIG,
      PATH: [FIXTURE_ROOT, process.env.PATH].filter(Boolean).join(delimiter),
    } as Record<string, string>,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`waitFor timeout: ${label}`);
}

describe('HerdrBackend (e2e)', () => {
  beforeEach(() => {
    hardResetSession(TEST_SESSION);
  });

  afterEach(() => {
    hardResetSession(TEST_SESSION);
  });

  it.skipIf(!HerdrBackend.isAvailable())('spawn captures output from a live herdr agent', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    const output: string[] = [];
    backend.onData(d => output.push(d));

    backend.spawn(FAKE_MANAGED_AGENT, ['-lc',
      String.raw`printf 'OLD_HERDR_ROW\nHELLO_HERDR\n\033[32mAPI_TOKEN=synthetic-herdr-fixture-value\033[0m\n'; sleep 30`,
    ], spawnOpts());

    await waitFor(() => output.join('').includes('synthetic-herdr-fixture-value'), 10_000, 'fixture output');
    expect(output.join('')).toContain('HELLO_HERDR');
    const tail = await backend.captureRecentText(2);
    expect(tail).toHaveLength(2);
    expect(tail?.[0]).toBe('HELLO_HERDR');
    expect(tail?.[1]).toMatch(/^API_TOKEN=/);
    expect(tail?.join('\n')).not.toMatch(/synthetic-herdr-fixture-value|\x1b|OLD_HERDR_ROW/);
    const widestTail = await backend.captureRecentText(OBSERVE_TAIL_MAX_LINES);
    expect(widestTail).toContain('OLD_HERDR_ROW');
    expect(widestTail?.slice(-2)).toEqual(tail);
    expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(true);
    expect(backend.isReattach).toBe(false);

    backend.kill();
    // kill() only tears down the backend's observers; the herdr session and
    // its agent process must outlive a detach so daemon restarts can resume.
    expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(true);
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('a wrapped managed agent executes the wrapper and preserves CLI argv', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    try {
      // No systemd service is required: the env assignment proves the explicit
      // launcher ran the wrapper, and printf proves the CLI received its argv.
      backend.spawn('/usr/bin/env', [
        'BOTMUX_HERDR_E2E_MARKER=wrapper-ran',
        FAKE_MANAGED_AGENT,
        '-lc', 'printf "WRAPPED:%s\\n" "$BOTMUX_HERDR_E2E_MARKER"; sleep 30',
      ], { ...spawnOpts(), cliBin: FAKE_MANAGED_AGENT });

      await waitFor(
        () => backend.captureCurrentScreen().includes('WRAPPED:wrapper-ran'),
        10_000,
        'wrapper environment and CLI argv reached the managed agent',
      );
      expect(backend.isReattach).toBe(false);
      expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(true);
    } finally {
      backend.destroySession();
    }
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('runs the quoted launcher even when shell rc prepends a decoy CLI to PATH', async () => {
    const decoyDir = join(FIXTURE_ROOT, 'decoy bin');
    const decoyCli = join(decoyDir, 'pi');
    const shellRc = join(FIXTURE_ROOT, 'pane.bashrc');
    const shellLauncher = join(FIXTURE_ROOT, 'rc-shell');
    const launcherTmpdir = join(FIXTURE_ROOT, "launcher's tmp");
    mkdirSync(decoyDir, { recursive: true });
    mkdirSync(launcherTmpdir, { recursive: true });
    writeFileSync(decoyCli, '#!/bin/sh\necho DECOY\nexec /bin/sleep 30\n', { mode: 0o700 });
    writeFileSync(shellRc, [
      // Queue pane run while rc is still loading, then shadow the CLI by name.
      '/bin/sleep 0.2',
      `export PATH='${decoyDir}':"$PATH"`,
      'printf "RC_PI=%s\\n" "$(command -v pi)"',
      '',
    ].join('\n'));
    writeFileSync(shellLauncher, `#!/bin/sh\nexec /bin/bash --noprofile --rcfile '${shellRc}' -i\n`, { mode: 0o700 });
    const originalConfig = readFileSync(FIXTURE_CONFIG, 'utf8');
    const originalLauncherTmpdir = process.env.TMPDIR;
    const backend = new HerdrBackend(TEST_SESSION);
    try {
      writeFileSync(FIXTURE_CONFIG, `[terminal]\ndefault_shell = "${shellLauncher}"\nshell_mode = "non_login"\n`);
      // Exercise shell quoting as well as PATH shadowing. Herdr must preserve
      // the one COMMAND argument containing this absolute launcher path.
      process.env.TMPDIR = launcherTmpdir;
      backend.spawn('/usr/bin/env', [
        'BOTMUX_HERDR_E2E_MARKER=rc-wrapper-ran',
        FAKE_MANAGED_AGENT,
        '-lc', 'printf "EXPLICIT:%s\\n" "$BOTMUX_HERDR_E2E_MARKER"; sleep 30',
      ], { ...spawnOpts(), cliBin: FAKE_MANAGED_AGENT });

      await waitFor(
        () => backend.captureCurrentScreen().includes('EXPLICIT:rc-wrapper-ran'),
        10_000,
        'explicit launcher bypassed the rc PATH decoy',
      );
      const screen = backend.captureCurrentScreen();
      expect(screen).toContain(`RC_PI=${decoyCli}`);
      expect(screen).not.toContain('DECOY');
      expect(HerdrBackend.hasAgent(TEST_SESSION, 'botmux')).toBe(true);
    } finally {
      backend.destroySession();
      if (originalLauncherTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalLauncherTmpdir;
      writeFileSync(FIXTURE_CONFIG, originalConfig);
    }
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('re-attach observes the same agent without spawning a new one', async () => {
    // Phase 1: create the session and let it produce a marker line.
    const be1 = new HerdrBackend(TEST_SESSION);
    const out1: string[] = [];
    be1.onData(d => out1.push(d));
    be1.spawn(FAKE_MANAGED_AGENT, ['-lc', 'echo PHASE1_MARKER; sleep 30'], spawnOpts());
    await waitFor(() => out1.join('').includes('PHASE1_MARKER'), 10_000, 'PHASE1_MARKER');
    be1.kill();
    expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(true);

    // Phase 2: a second backend attaches to the same session. It must NOT
    // start a fresh `bash` (the bin/args are ignored on reuse), and it
    // should see PHASE1_MARKER on its first `pane read --source recent`.
    const be2 = new HerdrBackend(TEST_SESSION, { isReattach: true });
    const out2: string[] = [];
    be2.onData(d => out2.push(d));
    be2.spawn(FAKE_MANAGED_AGENT, ['-lc', 'echo SHOULD_NOT_RUN'], spawnOpts());
    expect(be2.isReattach).toBe(true);

    // Read recent pane content via the backend's capture API. Don't gate on
    // onData here — the second backend snapshots last-text at spawn time so
    // the marker shows up in captureCurrentScreen, not the delta stream.
    await waitFor(() => {
      const screen = be2.captureCurrentScreen();
      return screen.includes('PHASE1_MARKER') && !screen.includes('SHOULD_NOT_RUN');
    }, 10_000, 'pane recent contains PHASE1 but not SHOULD_NOT_RUN');

    be2.destroySession();
    await waitFor(() => !HerdrBackend.hasSession(TEST_SESSION), 10_000, 'session torn down');
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('restart: destroySession() then a fresh spawn on the same name runs the NEW CLI', async () => {
    // Regression for the /restart no-op: destroySession() does `session stop`,
    // but herdr persists the session dir and resurrects a dead `botmux` agent
    // row when the server reboots. The old code reused that zombie row and
    // skipped `agent start`, so the resume:true respawn never ran the new CLI
    // (the pane showed only a shell prompt). Fix: killSession() now deletes the
    // session, and a NON-reattach spawn always runs the new CLI.
    const be1 = new HerdrBackend(TEST_SESSION);
    be1.spawn(FAKE_MANAGED_AGENT, ['-lc', 'echo FIRST_CLI; sleep 30'], spawnOpts());
    await waitFor(() => be1.captureCurrentScreen().includes('FIRST_CLI'), 10_000, 'FIRST_CLI ran');

    // /restart: tear the session down, then a fresh (non-reattach) spawn.
    be1.destroySession();
    await waitFor(() => !HerdrBackend.hasSession(TEST_SESSION), 10_000, 'session destroyed');

    const be2 = new HerdrBackend(TEST_SESSION, { createSession: true });
    be2.spawn(FAKE_MANAGED_AGENT, ['-lc', 'echo SECOND_CLI; sleep 30'], spawnOpts());
    expect(be2.isReattach).toBe(false);

    // The new CLI must actually run: its marker appears, and the stale one is
    // gone (we started a brand-new pane, not the resurrected dead row).
    await waitFor(() => {
      const screen = be2.captureCurrentScreen();
      return screen.includes('SECOND_CLI') && !screen.includes('FIRST_CLI');
    }, 12_000, 'SECOND_CLI ran on a fresh pane (not the resurrected FIRST row)');

    be2.destroySession();
    await waitFor(() => !HerdrBackend.hasSession(TEST_SESSION), 10_000, 'session torn down');
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('write() routes input to the pane and the shell echoes it back', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    backend.spawn(FAKE_MANAGED_AGENT, ['-lc', 'cat'], spawnOpts());
    await waitFor(() => HerdrBackend.hasSession(TEST_SESSION), 10_000, 'session up');

    const seen: string[] = [];
    backend.onData(d => seen.push(d));

    // `cat` echoes stdin to stdout — verifies the full write→pane→read loop.
    // PTY line discipline submits on CR (Enter), not LF — use sendSpecialKeys
    // for the Enter so the line is actually delivered to cat's stdin.
    backend.write('PING_FROM_BOTMUX');
    backend.sendSpecialKeys('Enter');

    await waitFor(() => seen.join('').includes('PING_FROM_BOTMUX'), 10_000, 'cat echoed input');
    expect(seen.join('')).toContain('PING_FROM_BOTMUX');

    backend.destroySession();
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('web attach resizes the real agent terminal', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    backend.spawn(FAKE_MANAGED_AGENT, ['-lc', `trap 'printf "SIZE "; stty size' WINCH; echo READY; while :; do sleep 0.1; done`], spawnOpts());
    await waitFor(() => backend.captureCurrentScreen().includes('READY'), 10_000, 'resize fixture ready');

    const viewer = {};
    backend.acquireWebTerminal(viewer);
    backend.resizeWebTerminal(viewer, 80, 24);
    await waitFor(() => backend.captureCurrentScreen().includes('SIZE 24 80'), 10_000, 'initial 80x24 WINCH');

    backend.resizeWebTerminal(viewer, 150, 42);
    await waitFor(() => backend.captureCurrentScreen().includes('SIZE 42 150'), 10_000, 'resized 150x42 WINCH');

    backend.releaseWebTerminal(viewer);
    expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(true);
    backend.destroySession();
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('destroySession stops the herdr session', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    backend.spawn(FAKE_MANAGED_AGENT, ['-lc', 'sleep 30'], spawnOpts());
    await waitFor(() => HerdrBackend.hasSession(TEST_SESSION), 10_000, 'session up');

    backend.destroySession();
    await waitFor(() => !HerdrBackend.hasSession(TEST_SESSION), 10_000, 'session gone');
    expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(false);
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('listBotmuxSessions enumerates running bmx-* sessions', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    backend.spawn(FAKE_MANAGED_AGENT, ['-lc', 'sleep 30'], spawnOpts());
    await waitFor(() => HerdrBackend.listBotmuxSessions().includes(TEST_SESSION), 10_000, 'session listed');
    expect(HerdrBackend.listBotmuxSessions()).toContain(TEST_SESSION);
    backend.destroySession();
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('split placement lands in the configured tab of a running session and closes only its pane', async () => {
    // Stand-in for a user's own session: started outside Botmux, one workspace
    // with tabs whose labels share a prefix.
    spawn('herdr', ['--session', TEST_SESSION, 'server'], { stdio: 'ignore', detached: true, env: process.env }).unref();
    await waitFor(() => HerdrBackend.hasSession(TEST_SESSION), 10_000, 'host session up');
    const herdr = (...args: string[]) => JSON.parse(execFileSync('herdr', ['--session', TEST_SESSION, ...args], { encoding: 'utf-8' }));
    const workspaceId = herdr('workspace', 'create', '--label', 'main', '--cwd', '/tmp', '--no-focus').result.workspace.workspace_id;
    herdr('tab', 'create', '--workspace', workspaceId, '--label', '30 归档', '--cwd', '/tmp', '--no-focus');
    const targetTabId = herdr('tab', 'create', '--workspace', workspaceId, '--label', '3 其他', '--cwd', '/tmp', '--no-focus').result.tab.tab_id;
    const panesIn = (tabId: string) => herdr('pane', 'list').result.panes.filter((p: any) => p.tab_id === tabId);
    const tabCount = () => herdr('tab', 'list').result.tabs.length;
    expect(panesIn(targetTabId)).toHaveLength(1);

    const backend = new HerdrBackend(TEST_SESSION, {
      agentName: 'botmux-e2e-split',
      ownsSession: false,
      ownsAgent: true,
      isCustomHost: true,
      herdrConfig: { sessionName: TEST_SESSION, placement: 'split', tab: '3', splitDirection: 'right' },
    });
    try {
      backend.spawn(FAKE_MANAGED_AGENT, ['-lc', 'echo SPLIT_OK; sleep 30'], spawnOpts());
      await waitFor(() => backend.captureCurrentScreen().includes('SPLIT_OK'), 10_000, 'agent output in the split pane');

      expect(panesIn(targetTabId)).toHaveLength(2);
      expect(tabCount()).toBe(3);
      expect(herdr('workspace', 'list').result.workspaces).toHaveLength(1);
    } finally {
      backend.destroySession();
    }
    await waitFor(() => panesIn(targetTabId).length === 1, 10_000, 'split pane closed');
    expect(tabCount()).toBe(3);
    expect(HerdrBackend.hasSession(TEST_SESSION)).toBe(true);
  }, TEST_TIMEOUT);

  it.skipIf(!HerdrBackend.isAvailable())('onExit fires after the agent process exits', async () => {
    const backend = new HerdrBackend(TEST_SESSION);
    const exits: Array<[number | null, string | null]> = [];
    backend.onExit((code, signal) => exits.push([code, signal]));

    // Stay alive long enough for automatic detection and naming to complete,
    // then verify the bg wait agent-status / 500ms poll sees the disappearance.
    backend.spawn(FAKE_MANAGED_AGENT, ['-lc', 'echo BYE; sleep 4; exit 0'], spawnOpts());

    await waitFor(() => exits.length > 0, 15_000, 'onExit fired');
    expect(exits.length).toBeGreaterThan(0);

    backend.destroySession();
  }, TEST_TIMEOUT);
});

// Sanity preflight — fail loudly if `herdr` is wedged so the .skipIf above
// doesn't silently mask a broken environment.
describe('herdr binary smoke check', () => {
  it('reports a version via --version', () => {
    if (!HerdrBackend.isAvailable()) return;
    const out = execFileSync('herdr', ['--version'], { encoding: 'utf-8', timeout: 5000 });
    expect(out).toMatch(/herdr\s+\d+\.\d+/i);
  });
});
