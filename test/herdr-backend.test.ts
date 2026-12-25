/**
 * Unit tests for HerdrBackend.
 *
 * Covers:
 *   - Backend "connection" surface: isAvailable / hasSession / ensureServer
 *     boot polling (no busy-spin; respects an already-running session).
 *   - spawn() in three flavours: fresh agent start, existing-agent reuse, and
 *     external-target adopt — verifies the right `herdr agent {start,get}` /
 *     pane-id wiring runs in each case.
 *   - Message writing: write / sendText / sendSpecialKeys hit `pane
 *     send-text` and `pane send-keys` with the resolved pane target.
 *   - Data + exit callbacks: poll() emits the prefix-delta on changed
 *     `pane read` output, and emits exit once the agent vanishes from
 *     `agent list`.
 *
 * Run:  bunx vitest run test/herdr-backend.test.ts
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';

// Command assertions use the bare name whether or not this host has herdr on PATH.
vi.mock('../src/utils/herdr-executable.js', () => ({ herdrExecutable: () => 'herdr' }));
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(),
}));

import { execFileSync, spawn } from 'node:child_process';
import * as pty from '../src/utils/pty.js';
import {
  HerdrBackend, PANE_AGENT_START_TIMEOUT_MS, PANE_AGENT_START_ATTEMPTS, __testOnly_resetHerdrAgentWaitProbe, chunkByUtf8Bytes, resolveHerdrResumeCliSessionId, herdrResumeLockTarget,
} from '../src/adapters/backend/herdr-backend.js';
import { withFileLockSync } from '../src/utils/file-lock.js';
import { logger } from '../src/utils/logger.js';
import { scheduleWrapperRealCliPid } from '../src/core/session-discovery.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createGeniusAdapter } from '../src/adapters/cli/genius.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createHermesAdapter } from '../src/adapters/cli/hermes.js';

const mockedExecFileSync = vi.mocked(execFileSync);
const mockedSpawn = vi.mocked(spawn);
const mockedPtySpawn = vi.mocked(pty.spawn);

// ─── Helpers ───────────────────────────────────────────────────────────────

class FakeChild extends EventEmitter {
  killed = false;
  unref = vi.fn();
  kill = vi.fn(() => { this.killed = true; return true; });
}

function makeFakeChild(): FakeChild { return new FakeChild(); }

class FakePty {
  readonly resize = vi.fn();
  readonly kill = vi.fn();
  private dataCb: ((data: string) => void) | null = null;
  private exitCb: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  readonly onData = vi.fn((cb: (data: string) => void) => {
    this.dataCb = cb;
    return { dispose: vi.fn() };
  });

  readonly onExit = vi.fn((cb: (event: { exitCode: number; signal?: number }) => void) => {
    this.exitCb = cb;
    return { dispose: vi.fn() };
  });

  emitData(data: string): void { this.dataCb?.(data); }
  emitExit(exitCode = 0, signal?: number): void { this.exitCb?.({ exitCode, signal }); }
}

function makeFakePty(): FakePty { return new FakePty(); }

/** Run `fn` with `process.platform` pinned, restoring the real descriptor. */
function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
  try {
    return fn();
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor);
  }
}

function findCall(predicate: (args: string[]) => boolean): string[] | undefined {
  for (const call of mockedExecFileSync.mock.calls) {
    const args = (call[1] as string[]) ?? [];
    if (predicate(args)) return args;
  }
  return undefined;
}

function findCallOpts(predicate: (args: string[]) => boolean): any | undefined {
  for (const call of mockedExecFileSync.mock.calls) {
    const args = (call[1] as string[]) ?? [];
    if (predicate(args)) return call[2];
  }
  return undefined;
}

function herdrCall(...needles: string[]): string[] | undefined {
  return findCall(args => needles.every(n => args.includes(n)));
}

/**
 * Route mocked herdr CLI invocations to canned payloads. Anything not matched
 * returns "" (sleep, version probes, fire-and-forget writes).
 */
type HerdrResponseHandler = { match: (args: string[]) => boolean; reply: (args: string[]) => string };

function setHerdrResponses(handlers: HerdrResponseHandler[]) {
  mockedExecFileSync.mockImplementation(((cmd: any, args: any) => {
    if (cmd !== 'herdr') return '' as any;
    const argv = args as string[];
    for (const h of handlers) {
      if (h.match(argv)) return h.reply(argv) as any;
    }
    return '' as any;
  }) as any);
}

const SESSION = 'bmx-deadbeef';
const EXISTING_SESSION_REPLY = JSON.stringify({ sessions: [{ name: SESSION, running: true }] });
const EMPTY_SESSIONS_REPLY = JSON.stringify({ sessions: [] });
const AGENT_GET_REPLY = (paneId: string) => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: paneId } } });
const AGENT_LIST_REPLY = (paneId: string) => JSON.stringify({ result: { agents: [{ name: 'botmux', pane_id: paneId }] } });
const PANE_READ_REPLY = (text: string) => JSON.stringify({ result: { read: { text } } });
const WORKSPACE_CREATED_REPLY = (workspaceId: string, paneId: string) => JSON.stringify({
  result: {
    workspace: { workspace_id: workspaceId },
    root_pane: { pane_id: paneId },
  },
});

const MANAGED_WORKSPACE = 'w_launch';
const MANAGED_PANE = 'w_launch-1';

/** Decode the one shell-quoted COMMAND argument so tests can inspect the file. */
function paneLauncherPath(): string {
  const call = herdrCall('pane', 'run');
  expect(call).toHaveLength(6);
  expect(call!.slice(0, 5)).toEqual(['--session', SESSION, 'pane', 'run', MANAGED_PANE]);
  const command = call![5]!;
  expect(command).toMatch(/^'\/.*'$/);
  return command.slice(1, -1).replaceAll("'\"'\"'", "'");
}

function setManagedLaunchResponses(kind: string, overrides: HerdrResponseHandler[] = []) {
  const captured = { pollCount: 0, launcherScript: '', launcherMode: 0 };
  const liveAgent = { name: null, pane_id: MANAGED_PANE, agent: kind, agent_status: 'working' };
  setHerdrResponses([
    ...overrides,
    { match: a => a.includes('--version'), reply: () => 'herdr 0.7.5\n' },
    { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
    { match: a => a.includes('workspace') && a.includes('create'), reply: () => WORKSPACE_CREATED_REPLY(MANAGED_WORKSPACE, MANAGED_PANE) },
    { match: a => a.includes('pane') && a.includes('run'), reply: () => '' },
    {
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => {
        captured.pollCount++;
        if (captured.pollCount === 1) {
          const path = paneLauncherPath();
          captured.launcherScript = readFileSync(path, 'utf8');
          captured.launcherMode = statSync(path).mode & 0o777;
          // Ignore a sibling's live agent and our pane's exited metadata while
          // the shell is still loading rc files / Herdr has not detected us.
          return JSON.stringify({ result: { agents: [
            { ...liveAgent, name: 'sibling', pane_id: 'other-pane', agent: 'codex' },
            { ...liveAgent, agent: 'codex', running: false },
          ] } });
        }
        return JSON.stringify({ result: { agents: [liveAgent] } });
      },
    },
    { match: a => a.includes('agent') && a.includes('rename'), reply: () => JSON.stringify({ result: {} }) },
    { match: a => a.includes('agent') && a.includes('get'), reply: () => JSON.stringify({ result: { agent: { ...liveAgent, name: 'botmux' } } }) },
    { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('hello') },
  ]);
  return captured;
}

beforeEach(() => {
  __testOnly_resetHerdrAgentWaitProbe();
  mockedExecFileSync.mockReset();
  mockedSpawn.mockReset();
  mockedPtySpawn.mockReset();
  // Default: every spawn (including the bg `wait agent-status` watcher) gets
  // a fake child whose lifecycle the test fully controls.
  mockedSpawn.mockImplementation((() => makeFakeChild()) as any);
  mockedPtySpawn.mockImplementation((() => makeFakePty()) as any);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ─── Backend connection surface ────────────────────────────────────────────

describe('HerdrBackend connection surface', () => {
  it('isAvailable() returns true when `herdr --version` succeeds', () => {
    mockedExecFileSync.mockImplementation((() => 'herdr 1.0\n') as any);
    expect(HerdrBackend.isAvailable()).toBe(true);
    const versionCall = mockedExecFileSync.mock.calls.find(c => (c[1] as string[]).includes('--version'));
    expect(versionCall).toBeDefined();
  });

  it('isAvailable() returns false when herdr binary is missing', () => {
    mockedExecFileSync.mockImplementation((() => { throw new Error('ENOENT'); }) as any);
    expect(HerdrBackend.isAvailable()).toBe(false);
  });

  it('uses one machine-wide Herdr host for Botmux-launched agents', () => {
    expect(HerdrBackend.managedSessionName()).toBe('botmux');
  });

  it('hasSession() parses `session list --json` and matches running sessions', () => {
    setHerdrResponses([{
      match: a => a[0] === 'session' && a[1] === 'list',
      reply: () => JSON.stringify({ sessions: [{ name: SESSION, running: true }, { name: 'other', running: false }] }),
    }]);
    expect(HerdrBackend.hasSession(SESSION)).toBe(true);
    expect(HerdrBackend.hasSession('other')).toBe(false);
    expect(HerdrBackend.hasSession('missing')).toBe(false);
  });

  // ── Tri-state probe (exists | missing | unknown) ────────────────────────────
  // The restore-time zombie-close decision MUST NOT collapse "list command
  // failed/timed out" into "session is gone" — a transient probe failure would
  // otherwise permanently close a still-alive session. probeSession() keeps the
  // two apart; hasSession() stays the conservative boolean wrapper.
  it('probeSession() reports "exists" for a running session and "missing" for an absent one', () => {
    setHerdrResponses([{
      match: a => a[0] === 'session' && a[1] === 'list',
      reply: () => JSON.stringify({ sessions: [{ name: SESSION, running: true }] }),
    }]);
    expect(HerdrBackend.probeSession(SESSION)).toBe('exists');
    expect(HerdrBackend.probeSession('bmx-absent')).toBe('missing');
  });

  it('probeSession() reports "missing" for a present-but-not-running row (a genuine zombie)', () => {
    setHerdrResponses([{
      match: a => a[0] === 'session' && a[1] === 'list',
      reply: () => JSON.stringify({ sessions: [{ name: SESSION, running: false }] }),
    }]);
    expect(HerdrBackend.probeSession(SESSION)).toBe('missing');
  });

  it('probeSession() reports "unknown" when `session list` fails/times out — NOT "missing"', () => {
    mockedExecFileSync.mockImplementation((() => { throw new Error('ETIMEDOUT'); }) as any);
    expect(HerdrBackend.probeSession(SESSION)).toBe('unknown');
    // hasSession() must stay conservative (false) on unknown so existing
    // boolean callers are unaffected by the new tri-state.
    expect(HerdrBackend.hasSession(SESSION)).toBe(false);
  });

  it('probeAgent() distinguishes a live managed agent, a missing agent, and a failed probe', () => {
    setHerdrResponses([{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => JSON.stringify({ result: { agents: [
        { name: 'botmux-live', pane_id: '1-1' },
        { name: 'botmux-exited', pane_id: '1-2', running: false },
      ] } }),
    }]);

    expect(HerdrBackend.probeAgent('work', 'botmux-live')).toBe('exists');
    expect(HerdrBackend.probeAgent('work', 'botmux-exited')).toBe('missing');
    expect(HerdrBackend.probeAgent('work', 'botmux-absent')).toBe('missing');

    mockedExecFileSync.mockImplementation((() => { throw new Error('ETIMEDOUT'); }) as any);
    expect(HerdrBackend.probeAgent('work', 'botmux-live')).toBe('unknown');
  });

  it('killAgent() closes only the managed pane in a shared session', () => {
    setHerdrResponses([{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => JSON.stringify({ result: { agents: [
        { name: 'botmux-deadbeef', pane_id: '4-2' },
      ] } }),
    }]);

    HerdrBackend.killAgent('work', 'botmux-deadbeef');

    expect(herdrCall('--session', 'work', 'pane', 'close', '4-2')).toBeDefined();
    expect(herdrCall('session', 'stop', 'work')).toBeUndefined();
    expect(herdrCall('session', 'delete', 'work')).toBeUndefined();
  });

  it('killAgents() lists a shared host once and closes only selected live panes', () => {
    setHerdrResponses([{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => JSON.stringify({ result: { agents: [
        { name: 'botmux-one', pane_id: '4-1' },
        { name: 'botmux-two', pane_id: '4-2' },
        { name: 'botmux-exited', pane_id: '4-4', running: false },
        { name: 'user-sibling', pane_id: '4-3' },
      ] } }),
    }]);

    HerdrBackend.killAgents(
      'work',
      new Set(['botmux-one', 'botmux-two', 'botmux-exited', 'already-gone']),
    );

    const listCalls = mockedExecFileSync.mock.calls.filter(call => {
      const args = (call[1] as string[]) ?? [];
      return args.includes('agent') && args.includes('list');
    });
    expect(listCalls).toHaveLength(1);
    expect(herdrCall('--session', 'work', 'pane', 'close', '4-1')).toBeDefined();
    expect(herdrCall('--session', 'work', 'pane', 'close', '4-2')).toBeDefined();
    expect(herdrCall('--session', 'work', 'pane', 'close', '4-3')).toBeUndefined();
    expect(herdrCall('--session', 'work', 'pane', 'close', '4-4')).toBeUndefined();
    expect(herdrCall('session', 'stop', 'work')).toBeUndefined();
    expect(herdrCall('session', 'delete', 'work')).toBeUndefined();
  });

  it('ensureServer skips boot poll when session already exists (no spawn, no sleep)', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    // Session already exists ⇒ this is the reattach path (resolves paneId via
    // `agent get`, no `agent start`).
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
    // Only the bg status watcher should be spawned. No `herdr ... server`, no
    // sleep child_process call.
    const headlessSpawns = mockedSpawn.mock.calls.filter(c => (c[1] as string[]).includes('server'));
    expect(headlessSpawns).toHaveLength(0);
    const sleepCalls = mockedExecFileSync.mock.calls.filter(c => c[0] === 'sleep');
    expect(sleepCalls).toHaveLength(0);
    be.kill();
  });

  it('ensureServer spawns `herdr server` then polls until hasSession returns true', () => {
    // First three session-list probes report empty, fourth reports running.
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => {
          listCount++;
          return listCount >= 4 ? EXISTING_SESSION_REPLY : EMPTY_SESSIONS_REPLY;
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => '' },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '1-1' } } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    // No pre-existing session ⇒ fresh start: boots `herdr server`, then
    // `agent start`s the CLI.
    const be = new HerdrBackend(SESSION, { createSession: true });
    be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn).toBeDefined();
    // At least one `sleep` invocation between session-list probes — proves we
    // are not busy-spinning.
    const sleepCalls = mockedExecFileSync.mock.calls.filter(c => c[0] === 'sleep');
    expect(sleepCalls.length).toBeGreaterThanOrEqual(1);
    be.kill();
  });
});

// ─── spawn(): fresh / existing / external ──────────────────────────────────

describe('HerdrBackend.spawn', () => {
  it.each([
    { label: 'prompt-file', prompt: '@/tmp/initial.prompt.md', explicitCliBin: true },
    { label: 'multiline', prompt: 'line one\nline two', explicitCliBin: false },
  ])('Herdr 0.7.5: accepts empty pane run output and preserves the Pi launch protocol with $label argv', ({ prompt, explicitCliBin }) => {
    const captured = setManagedLaunchResponses('pi');
    const cliBin = '/Users/test/.local/bin/node/bin/pi';
    const be = new HerdrBackend(SESSION);
    expect(() => be.spawn(cliBin, ['--session-id', 'sid-1', prompt], {
      cwd: '/work', cols: 120, rows: 30,
      env: { PATH: '/usr/bin:/bin', BOTMUX_SESSION_ID: 'sid-1' },
      cliBin: explicitCliBin ? cliBin : undefined,
    })).not.toThrow();

    expect(herdrCall('workspace', 'create')).toEqual([
      '--session', SESSION, 'workspace', 'create',
      '--cwd', '/work', '--label', 'botmux', '--no-focus',
      '--env', 'PATH=/Users/test/.local/bin/node/bin:/usr/bin:/bin',
      '--env', 'BOTMUX_SESSION_ID=sid-1',
    ]);
    const launcherPath = paneLauncherPath();
    expect(basename(launcherPath)).toBe('pi');
    expect(captured.launcherMode).toBe(0o700);
    expect(captured.launcherScript).toContain(
      "PATH='/Users/test/.local/bin/node/bin:/usr/bin:/bin'\nexport PATH\n"
      + "exec '" + cliBin + "' '--session-id' 'sid-1' '" + prompt + "'\n",
    );
    expect(captured.pollCount).toBe(2);
    expect(mockedExecFileSync.mock.calls.filter(call => call[0] === 'sleep')).toHaveLength(1);
    expect(herdrCall('agent', 'rename')).toEqual([
      '--session', SESSION, 'agent', 'rename', MANAGED_PANE, 'botmux',
    ]);
    expect(herdrCall('agent', 'get')).toEqual(['--session', SESSION, 'agent', 'get', 'botmux']);
    const operations = mockedExecFileSync.mock.calls
      .filter(call => call[0] === 'herdr' && (call[1] as string[])[0] === '--session')
      .map(call => (call[1] as string[]).slice(2, 4).join(' '));
    expect(operations).toEqual([
      'workspace create', 'pane run', 'agent list', 'agent list', 'agent rename', 'agent get',
    ]);
    expect(herdrCall('agent', 'start')).toBeUndefined();
    // A launched launcher removes itself (see the Gatekeeper fallback test).
    expect(existsSync(dirname(launcherPath))).toBe(true);
    rmSync(dirname(launcherPath), { recursive: true, force: true });
    be.kill();
  });

  it.skipIf(process.platform === 'win32')('Herdr 0.7.5: removes protected env after the interactive rcfile before exec', async () => {
    setManagedLaunchResponses('claude');
    const be = new HerdrBackend(SESSION);
    be.spawn('/usr/bin/env', [], {
      cwd: '/work',
      cols: 120,
      rows: 30,
      env: {
        PATH: '/usr/bin:/bin',
        FIXTURE_SECRET: 'base-secret',
        BOTMUX_PROTECTED_SECRET_FD: '3',
      },
      injectEnv: { FIXTURE_TOKEN: 'per-bot-token' },
      protectedUnsetEnv: ['FIXTURE_SECRET', 'FIXTURE_TOKEN', 'BOTMUX_PROTECTED_SECRET_FD'],
      cliBin: '/home/test/.local/bin/claude',
    });

    const workspaceCall = herdrCall('workspace', 'create')!;
    expect(workspaceCall).not.toContain('FIXTURE_SECRET=base-secret');
    expect(workspaceCall).not.toContain('FIXTURE_TOKEN=per-bot-token');
    expect(workspaceCall).not.toContain('BOTMUX_PROTECTED_SECRET_FD=3');

    const launcherPath = paneLauncherPath();
    const { execFileSync: realExecFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const output = realExecFileSync('/bin/sh', [launcherPath], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        KEEP_AFTER_RC: 'visible',
        FIXTURE_SECRET: 'restored-by-rcfile',
        FIXTURE_TOKEN: 'restored-by-rcfile',
        BOTMUX_PROTECTED_SECRET_FD: '9',
      },
    });
    expect(output).toContain('KEEP_AFTER_RC=visible');
    expect(output).not.toContain('FIXTURE_SECRET=');
    expect(output).not.toContain('FIXTURE_TOKEN=');
    expect(output).not.toContain('BOTMUX_PROTECTED_SECRET_FD=');
    be.kill();
  });

  it('Herdr 0.7.5: rejects unsupported launch wrappers before creating a workspace', () => {
    setManagedLaunchResponses('pi');
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('/usr/local/bin/custom-pi-wrapper', [], {
      cwd: '/work', cols: 120, rows: 30, env: {},
    })).toThrow(/cannot launch executable "custom-pi-wrapper".*tmux backend/);
    expect(herdrCall('workspace', 'create')).toBeUndefined();
    expect(herdrCall('pane', 'run')).toBeUndefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    be.kill();
  });

  it.each([
    { label: 'single-line', prompt: 'line one' },
    { label: 'multiline', prompt: 'line one\nline two' },
  ])('Herdr 0.7.5: explicitly runs the complete session-scope wrapper with a $label prompt', ({ prompt }) => {
    const captured = setManagedLaunchResponses('claude');
    const cliBin = '/home/test/.local/bin/claude';
    const scopedArgs = [
      'XDG_RUNTIME_DIR=/run/user/1000',
      'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus',
      'systemd-run', '--user', '--scope', '--quiet', '--collect',
      '--unit=botmux-session-sid-1.scope', '--property=KillMode=control-group',
      '--', cliBin, '--session-id', 'sid-1', '--append-system-prompt', prompt,
    ];
    const be = new HerdrBackend(SESSION);
    withPlatform('linux', () => be.spawn('/usr/bin/env', scopedArgs, {
      cwd: '/work', cols: 120, rows: 30,
      env: { PATH: '/usr/bin:/bin', BOTMUX_SESSION_ID: 'sid-1' },
      cliBin,
    }));

    const launcherPath = paneLauncherPath();
    expect(basename(launcherPath)).toBe('claude');
    expect(herdrCall('workspace', 'create')).toContain('PATH=/home/test/.local/bin:/usr/bin:/bin');
    // Read during the first detection poll, while the launcher still exists.
    expect(captured.launcherScript).toContain(
      "PATH='/home/test/.local/bin:/usr/bin:/bin'\nexport PATH\n"
      + "exec '/usr/bin/env' 'XDG_RUNTIME_DIR=/run/user/1000' 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus' "
      + "'systemd-run' '--user' '--scope' '--quiet' '--collect' "
      + "'--unit=botmux-session-sid-1.scope' '--property=KillMode=control-group' "
      + "'--' '" + cliBin + "' '--session-id' 'sid-1' '--append-system-prompt' '" + prompt + "'\n",
    );
    expect(captured.pollCount).toBe(2);
    expect(herdrCall('agent', 'rename', MANAGED_PANE, 'botmux')).toBeDefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(launcherPath))).toBe(true);
    rmSync(dirname(launcherPath), { recursive: true, force: true });
    be.kill();
  });

  it('Herdr 0.7.5: rejects a wrapped unsupported CLI by its original executable name', () => {
    setManagedLaunchResponses('claude');
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('/usr/bin/env', ['systemd-run', '--', '/opt/coco/bin/coco'], {
      cwd: '/work', cols: 120, rows: 30, env: {}, cliBin: '/opt/coco/bin/coco',
    })).toThrow(/cannot launch executable "coco".*tmux backend/);
    expect(herdrCall('workspace', 'create')).toBeUndefined();
    expect(herdrCall('pane', 'run')).toBeUndefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    be.kill();
  });

  it('Herdr 0.7.5: explicitly runs the wrapped launcher on macOS too', () => {
    const captured = setManagedLaunchResponses('claude');
    const be = new HerdrBackend(SESSION);

    withPlatform('darwin', () => be.spawn('/usr/local/bin/ttadk', ['claude', '--session-id', 'sid-1'], {
      cwd: '/work', cols: 120, rows: 30, env: {}, cliBin: '/usr/local/bin/claude',
    }));

    expect(basename(paneLauncherPath())).toBe('claude');
    expect(captured.launcherScript).toContain(
      "exec '/usr/local/bin/ttadk' 'claude' '--session-id' 'sid-1'\n",
    );
    expect(herdrCall('agent', 'rename', MANAGED_PANE, 'botmux')).toBeDefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(true);
    rmSync(dirname(paneLauncherPath()), { recursive: true, force: true });
    be.kill();
  });

  it('Herdr 0.7.5: leaves a detected launcher to remove itself and reaps it only as a fallback', () => {
    // Herdr can detect the launcher by its argv while macOS still holds the exec
    // for a Gatekeeper assessment. Deleting the file then fails the XProtect scan
    // and Gatekeeper SIGKILLs the CLI, so detection must not delete it.
    setManagedLaunchResponses('claude');
    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION);
    withPlatform('darwin', () => be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], {
      cwd: '/work', cols: 120, rows: 30, env: {},
    }));
    be.kill();

    const launcherDir = dirname(paneLauncherPath());
    expect(existsSync(launcherDir)).toBe(true);
    vi.advanceTimersByTime(59_000);
    expect(existsSync(launcherDir)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(existsSync(launcherDir)).toBe(false);
  });

  it('Herdr 0.7.5: rejects the wrong detected kind and closes only the new workspace', () => {
    setManagedLaunchResponses('pi', [{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => JSON.stringify({ result: { agents: [
        { name: null, pane_id: MANAGED_PANE, agent: 'codex', agent_status: 'idle' },
      ] } }),
    }]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/detected "codex" instead of "pi" in pane w_launch-1/);
    expect(herdrCall('workspace', 'close')).toEqual([
      '--session', SESSION, 'workspace', 'close', MANAGED_WORKSPACE,
    ]);
    expect(herdrCall('agent', 'rename')).toBeUndefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(false);
    be.kill();
  });

  it('Herdr 0.7.5: bounds detection polls by the remaining timeout and cleans up an unidentified pane', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let polls = 0;
    setManagedLaunchResponses('pi', [{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => {
        vi.setSystemTime(++polls === 1 ? PANE_AGENT_START_TIMEOUT_MS - 50 : PANE_AGENT_START_TIMEOUT_MS);
        return JSON.stringify({ result: { agents: [
          { name: null, pane_id: MANAGED_PANE, agent: null },
        ] } });
      },
    }]);
    const be = new HerdrBackend(SESSION);

    // No retryPaneAgentStart (an in-worker restart): one attempt only.
    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/did not detect "pi" in pane w_launch-1 within \d+ ms$/);
    const listCalls = mockedExecFileSync.mock.calls.filter(call => {
      const args = call[1] as string[];
      return args.includes('agent') && args.includes('list');
    });
    expect(listCalls).toHaveLength(2);
    expect(listCalls.map(call => (call[2] as any).timeout)).toEqual([5000, 50]);
    expect(herdrCall('workspace', 'close', MANAGED_WORKSPACE)).toBeDefined();
    expect(herdrCall('agent', 'rename')).toBeUndefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(false);
    be.kill();
  });

  /** Herdr replies for a fresh start whose first `n` launches are never
   *  recognised; later launches come up as claude. */
  function stallFirstLaunches(n: number, extra: HerdrResponseHandler[] = []): { workspaces: () => number } {
    let workspaces = 0;
    setManagedLaunchResponses('claude', [
      ...extra,
      {
        match: a => a.includes('workspace') && a.includes('create'),
        reply: () => { workspaces++; return WORKSPACE_CREATED_REPLY(`w_try${workspaces}`, `w_try${workspaces}-1`); },
      },
      {
        match: a => a.includes('pane') && a.includes('read'),
        reply: () => PANE_READ_REPLY('$ /tmp/botmux-launch/claude\nexport ANTHROPIC_AUTH_TOKEN=sk-abcdefghijklmnop\n'),
      },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (workspaces <= n) {
            vi.setSystemTime(Date.now() + PANE_AGENT_START_TIMEOUT_MS);
            return JSON.stringify({ result: { agents: [{ name: null, pane_id: `w_try${workspaces}-1`, agent: null }] } });
          }
          return JSON.stringify({ result: { agents: [
            { name: null, pane_id: `w_try${workspaces}-1`, agent: 'claude', agent_status: 'idle' },
          ] } });
        },
      },
      {
        match: a => a.includes('agent') && a.includes('get'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: `w_try${workspaces}-1`, agent: 'claude' } } }),
      },
    ]);
    return { workspaces: () => workspaces };
  }

  const FRESH_START = { cwd: '/work', cols: 80, rows: 24, env: {}, retryPaneAgentStart: true };

  it('Herdr 0.7.5: a fresh start Herdr never recognises is retried once in a fresh pane', () => {
    // 11/2026: on a loaded macOS host a fresh session's launch occasionally
    // stalled past the deadline while siblings started normally, and re-sending
    // the same message started it in ~3s. A turn-carrying startup failure gets
    // no daemon-side retry, so the worker retries once before reporting it.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined as any);
    onTestFinished(() => { warn.mockRestore(); info.mockRestore(); });
    const herdr = stallFirstLaunches(1);
    const be = new HerdrBackend(SESSION);

    be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START);

    expect(herdr.workspaces()).toBe(2);
    expect(herdrCall('workspace', 'close', 'w_try1')).toBeDefined();   // the stalled attempt is closed
    expect(herdrCall('workspace', 'close', 'w_try2')).toBeUndefined(); // the retry is kept
    expect(herdrCall('pane', 'read', 'w_try1-1')).toBeDefined();       // snapshot taken before closing
    expect(herdrCall('agent', 'rename')).toEqual(['--session', SESSION, 'agent', 'rename', 'w_try2-1', 'botmux']);
    const runs = mockedExecFileSync.mock.calls
      .map(call => call[1] as string[])
      .filter(args => args.includes('pane') && args.includes('run'));
    expect(runs.map(args => args[4])).toEqual(['w_try1-1', 'w_try2-1']);
    // stderr (warn) gets one summary line; the screen goes to the log only, masked.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/did not detect "claude" in pane w_try1-1.*retrying in a fresh pane \(attempt 2\/2\)$/);
    expect(warn.mock.calls[0]![0]).not.toContain('\n');
    const shot = info.mock.calls.map(c => String(c[0])).find(m => m.includes('last rows of stalled pane w_try1-1'));
    expect(shot).toContain('/tmp/botmux-launch/claude');
    expect(shot).not.toContain('sk-abcdefghijklmnop');
    be.kill();
  });

  it('Herdr 0.7.5: a fresh start failing twice reports the last attempt and logs both screens', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined as any);
    onTestFinished(() => { warn.mockRestore(); info.mockRestore(); });
    const herdr = stallFirstLaunches(2);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START))
      .toThrow(/did not detect "claude" in pane w_try2-1 within \d+ ms \(attempt 2\/2\)$/);
    expect(herdr.workspaces()).toBe(2);
    expect(herdrCall('workspace', 'close', 'w_try1')).toBeDefined();
    expect(herdrCall('workspace', 'close', 'w_try2')).toBeDefined();
    expect(herdrCall('agent', 'rename')).toBeUndefined();
    const shots = info.mock.calls.map(c => String(c[0])).filter(m => m.includes('last rows of stalled pane'));
    expect(shots).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    be.kill();
  });

  it('Herdr 0.7.5: a stalled pane that could not be closed is not retried beside it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const herdr = stallFirstLaunches(1, [{
      // Neither the workspace nor the pane itself could be closed.
      match: a => a.includes('close'),
      reply: () => { throw Object.assign(new Error('spawnSync herdr ETIMEDOUT'), { code: 'ETIMEDOUT' }); },
    }]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START))
      .toThrow(/did not detect "claude" in pane w_try1-1.*\(attempt 1\/2; the stalled pane could not be closed, so it was not retried\)$/);
    expect(herdr.workspaces()).toBe(1);
    be.kill();
  });

  it('Herdr 0.7.5: closing the stalled workspace counts as closed even though `pane close` then fails', () => {
    // Real Herdr: once the workspace is gone, closing its pane reports an error.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const herdr = stallFirstLaunches(1, [{
      match: a => a.includes('pane') && a.includes('close'),
      reply: () => { throw Object.assign(new Error('pane not found'), { status: 1 }); },
    }]);
    const be = new HerdrBackend(SESSION);

    be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START);

    expect(herdr.workspaces()).toBe(2);
    expect(herdrCall('workspace', 'close', 'w_try1')).toBeDefined();
    expect(herdrCall('agent', 'rename')).toEqual(['--session', SESSION, 'agent', 'rename', 'w_try2-1', 'botmux']);
    be.kill();
  });

  /** Split placement (the shape a shared host uses): the stalled split is
   *  closed and the retry splits from the same target pane again. */
  function stallFirstSplit(paneCloseFails: boolean): { splits: string[][] } {
    const splits: string[][] = [];
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => JSON.stringify({ result: { workspaces: [{ workspace_id: 'ws-main', focused: true }] } }) },
      { match: a => a.includes('tab') && a.includes('list'), reply: () => JSON.stringify({ result: { tabs: [{ tab_id: 't-bm', workspace_id: 'ws-main', label: '5 Botmux', focused: false }] } }) },
      { match: a => a.includes('pane') && a.includes('list'), reply: () => JSON.stringify({ result: { panes: [{ pane_id: 'p-host', tab_id: 't-bm', focused: true }] } }) },
      {
        match: a => a.includes('pane') && a.includes('split'),
        reply: a => { splits.push(a); return JSON.stringify({ result: { pane: { pane_id: `p-try${splits.length}`, tab_id: 't-bm' } } }); },
      },
      {
        match: a => a.includes('pane') && a.includes('close'),
        reply: () => { if (paneCloseFails) throw Object.assign(new Error('spawnSync herdr ETIMEDOUT'), { code: 'ETIMEDOUT' }); return ''; },
      },
      { match: a => a.includes('pane') && a.includes('read'), reply: () => PANE_READ_REPLY('$ /tmp/botmux-launch/claude\n') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (splits.length === 1) {
            vi.setSystemTime(Date.now() + PANE_AGENT_START_TIMEOUT_MS);
            return JSON.stringify({ result: { agents: [{ name: null, pane_id: 'p-try1', agent: null }] } });
          }
          return JSON.stringify({ result: { agents: [{ name: null, pane_id: `p-try${splits.length}`, agent: 'claude', agent_status: 'idle' }] } });
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(`p-try${splits.length}`) },
    ]);
    return { splits };
  }

  it('Herdr 0.7.5: split placement closes only the stalled split and retries from the same target pane', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const herdr = stallFirstSplit(false);
    const be = new HerdrBackend(SESSION, { herdrConfig: { placement: 'split', tab: '5 Botmux' } });

    be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START);

    expect(herdr.splits).toHaveLength(2);
    for (const split of herdr.splits) expect(split).toContain('p-host');
    const closes = mockedExecFileSync.mock.calls.map(c => c[1] as string[]).filter(a => a.includes('close'));
    expect(closes).toEqual([['--session', SESSION, 'pane', 'close', 'p-try1']]);
    expect(herdrCall('agent', 'rename')).toEqual(['--session', SESSION, 'agent', 'rename', 'p-try2', 'botmux']);
    be.kill();
  });

  it('Herdr 0.7.5: split placement does not split again beside a stalled pane it could not close', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const herdr = stallFirstSplit(true);
    const be = new HerdrBackend(SESSION, { herdrConfig: { placement: 'split', tab: '5 Botmux' } });

    expect(() => be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START))
      .toThrow(/in pane p-try1 .*could not be closed, so it was not retried\)$/);
    expect(herdr.splits).toHaveLength(1);
    be.kill();
  });

  it('Herdr 0.7.5: tab placement counts the closed tab as closed even though `pane close` then fails', () => {
    // Real Herdr: once the tab is gone, closing its root pane exits 1.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const tabs: string[] = [];
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => JSON.stringify({ result: { workspaces: [{ workspace_id: 'ws-main', focused: true }] } }) },
      {
        match: a => a.includes('tab') && a.includes('create'),
        reply: () => {
          const n = tabs.push(`t-try${tabs.length + 1}`);
          return JSON.stringify({ result: { tab: { tab_id: `t-try${n}` }, root_pane: { pane_id: `p-try${n}` } } });
        },
      },
      {
        match: a => a.includes('pane') && a.includes('close'),
        reply: () => { throw Object.assign(new Error('pane not found'), { status: 1 }); },
      },
      { match: a => a.includes('pane') && a.includes('read'), reply: () => PANE_READ_REPLY('$ /tmp/botmux-launch/claude\n') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (tabs.length === 1) {
            vi.setSystemTime(Date.now() + PANE_AGENT_START_TIMEOUT_MS);
            return JSON.stringify({ result: { agents: [{ name: null, pane_id: 'p-try1', agent: null }] } });
          }
          return JSON.stringify({ result: { agents: [{ name: null, pane_id: `p-try${tabs.length}`, agent: 'claude', agent_status: 'idle' }] } });
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(`p-try${tabs.length}`) },
    ]);
    const be = new HerdrBackend(SESSION, { herdrConfig: { placement: 'tab' } });

    be.spawn('/usr/local/bin/claude', ['--session-id', 'sid-1'], FRESH_START);

    expect(tabs).toEqual(['t-try1', 't-try2']);
    expect(herdrCall('tab', 'close', 't-try1')).toBeDefined();
    expect(herdrCall('tab', 'close', 't-try2')).toBeUndefined();
    expect(herdrCall('agent', 'rename')).toEqual(['--session', SESSION, 'agent', 'rename', 'p-try2', 'botmux']);
    be.kill();
  });

  it('Herdr 0.7.5: without retryPaneAgentStart (an in-worker restart) a stalled launch is not retried', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const herdr = stallFirstLaunches(1);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('/usr/local/bin/claude', ['--resume', 'sid-1'], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/did not detect "claude" in pane w_try1-1 within \d+ ms$/);
    expect(herdr.workspaces()).toBe(1);
    be.kill();
  });

  it('Herdr 0.7.5: only a not-detected launch is retried; a wrong detected kind fails at once', () => {
    let workspaces = 0;
    setManagedLaunchResponses('pi', [
      {
        match: a => a.includes('workspace') && a.includes('create'),
        reply: () => { workspaces++; return WORKSPACE_CREATED_REPLY(MANAGED_WORKSPACE, MANAGED_PANE); },
      },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => JSON.stringify({ result: { agents: [
          { name: null, pane_id: MANAGED_PANE, agent: 'codex', agent_status: 'idle' },
        ] } }),
      },
    ]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {}, retryPaneAgentStart: true }))
      .toThrow(/detected "codex" instead of "pi"/);
    expect(workspaces).toBe(1);
    be.kill();
  });

  // How execFileSync fails when herdr does not answer. The real timeout shape
  // carries an errno code (ret.error merged with the spawnSync result) and may
  // have partial output; a process killed from outside has neither.
  const unansweredAgentList = [
    {
      name: 'the exec timeout fired (ETIMEDOUT, partial stderr)',
      reply: () => {
        throw Object.assign(new Error('spawnSync herdr ETIMEDOUT'), {
          code: 'ETIMEDOUT', errno: -110, syscall: 'spawnSync herdr', status: null, signal: 'SIGTERM',
          stdout: '', stderr: 'some partial warning',
        });
      },
    },
    {
      name: 'the host could not fork (EAGAIN)',
      reply: () => {
        throw Object.assign(new Error('spawnSync herdr EAGAIN'), { code: 'EAGAIN', errno: -11, stdout: '', stderr: '' });
      },
    },
    {
      name: 'herdr was killed without output',
      reply: () => {
        throw Object.assign(new Error('Command failed: herdr agent list'), {
          status: null, signal: 'SIGTERM', stdout: '', stderr: '',
        });
      },
    },
    { name: 'an empty response', reply: () => '' },
    { name: 'a non-JSON response', reply: () => 'not json' },
  ];

  it.each(unansweredAgentList)('Herdr 0.7.5: an agent list poll where $name keeps polling instead of failing the launch', ({ reply }) => {
    // Loaded host (load ≈ 25): single `herdr agent list` calls hit their 5s
    // exec timeout while the CLI is still coming up. Each one used to fail the
    // whole launch as "herdr agent list … failed"; a message-started session
    // has no daemon-side retry, so the user saw 会话启动失败.
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let polls = 0;
    setManagedLaunchResponses('pi', [{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => {
        polls++;
        vi.setSystemTime(polls * 5_000);
        if (polls <= 2) return reply();
        return JSON.stringify({ result: { agents: [
          { name: null, pane_id: MANAGED_PANE, agent: 'pi', agent_status: 'idle' },
        ] } });
      },
    }]);
    const be = new HerdrBackend(SESSION);

    be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    // MUTATION CHECK: treating this answer as permanent fails here with
    // "herdr agent list … failed" on the first poll.
    expect(polls).toBe(3);
    expect(herdrCall('agent', 'rename')).toBeDefined();
    expect(herdrCall('workspace', 'close')).toBeUndefined();
    be.kill();
    rmSync(dirname(paneLauncherPath()), { recursive: true, force: true });
  });

  it('Herdr 0.7.5: agent list failing until the deadline reports the timeout with the last poll error', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let polls = 0;
    setManagedLaunchResponses('pi', [{
      match: a => a.includes('agent') && a.includes('list'),
      reply: () => {
        vi.setSystemTime(++polls * (PANE_AGENT_START_TIMEOUT_MS / 3));
        throw Object.assign(new Error('Command failed: herdr agent list'), {
          status: null, signal: 'SIGTERM', stdout: '', stderr: '',
        });
      },
    }]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/did not detect "pi" in pane w_launch-1.*last agent list error: herdr agent list in .* failed/);
    expect(polls).toBeGreaterThanOrEqual(2); // kept polling after the first failure
    expect(herdrCall('workspace', 'close', MANAGED_WORKSPACE)).toBeDefined();
    expect(herdrCall('agent', 'rename')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(false);
    be.kill();
  });

  it.each([
    {
      name: 'a JSON error on stderr with exit status 1',
      reply: () => {
        throw Object.assign(new Error('Command failed: herdr'), {
          status: 1, stdout: '', stderr: JSON.stringify({ error: { code: 'agent_list_failed', message: 'x' } }),
        });
      },
    },
    {
      name: 'a missing herdr binary (ENOENT)',
      reply: () => { throw Object.assign(new Error('spawnSync herdr ENOENT'), { code: 'ENOENT' }); },
    },
  ])('Herdr 0.7.5: an agent list answer of $name fails the launch on the first poll', ({ reply }) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    setManagedLaunchResponses('pi', [{
      match: a => a.includes('agent') && a.includes('list'),
      // Each poll costs time, so a mutated (always-retry) loop reaches the
      // deadline and ends in "did not detect" instead of spinning forever.
      reply: () => { vi.setSystemTime(Date.now() + 5_000); return reply(); },
    }]);
    const be = new HerdrBackend(SESSION);

    let error: unknown;
    try { be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} }); } catch (err) { error = err; }
    // MUTATION CHECK: retrying every poll failure keeps polling until the
    // deadline and ends in "did not detect".
    expect(String(error)).toMatch(/herdr agent list in .* failed/);
    expect(String(error)).not.toMatch(/did not detect/);
    const listCalls = mockedExecFileSync.mock.calls.filter(call => {
      const args = call[1] as string[];
      return args.includes('agent') && args.includes('list');
    });
    expect(listCalls).toHaveLength(1);
    expect(herdrCall('workspace', 'close', MANAGED_WORKSPACE)).toBeDefined();
    be.kill();
  });

  it.each([
    { operation: 'pane run', command: ['pane', 'run'], code: 'pane_write_failed' },
    { operation: 'agent list', command: ['agent', 'list'], code: 'agent_list_failed' },
    { operation: 'agent rename', command: ['agent', 'rename'], code: 'agent_name_taken' },
    { operation: 'agent get', command: ['agent', 'get'], code: 'agent_not_found' },
  ])('Herdr 0.7.5: surfaces $operation failures and removes the new workspace and launcher', ({ command, code }) => {
    setManagedLaunchResponses('pi', [{
      match: a => command.every(part => a.includes(part)),
      reply: () => JSON.stringify({ error: { code, message: 'managed launch failed' } }),
    }]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} })).toThrow(code);
    expect(herdrCall('workspace', 'close')).toEqual([
      '--session', SESSION, 'workspace', 'close', MANAGED_WORKSPACE,
    ]);
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(false);
    be.kill();
  });

  it.each([
    { operation: 'pane run', command: ['pane', 'run'], code: 'pane_not_found' },
    { operation: 'agent rename', command: ['agent', 'rename'], code: 'agent_name_taken' },
  ])('Herdr 0.7.5: preserves stderr JSON when $operation exits with status 1 and empty stdout', ({ command, code }) => {
    const stderr = JSON.stringify({ error: { code, message: 'managed launch failed' } });
    setManagedLaunchResponses('pi', [{
      match: a => command.every(part => a.includes(part)),
      reply: () => {
        throw Object.assign(new Error('Command failed: herdr'), { status: 1, stdout: '', stderr });
      },
    }]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(`failed: ${stderr}`);
    expect(herdrCall('workspace', 'close')).toEqual([
      '--session', SESSION, 'workspace', 'close', MANAGED_WORKSPACE,
    ]);
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(false);
    be.kill();
  });

  it.each([
    { label: 'missing agent', reply: JSON.stringify({ result: {} }) },
    { label: 'different pane', reply: AGENT_GET_REPLY('other-pane') },
  ])('Herdr 0.7.5: rejects a $label after rename and cleans up the new workspace', ({ reply }) => {
    setManagedLaunchResponses('pi', [{
      match: a => a.includes('agent') && a.includes('get'),
      reply: () => reply,
    }]);
    const be = new HerdrBackend(SESSION);

    expect(() => be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/did not resolve to pane w_launch-1 after rename/);
    expect(herdrCall('agent', 'rename', MANAGED_PANE, 'botmux')).toBeDefined();
    expect(herdrCall('workspace', 'close', MANAGED_WORKSPACE)).toBeDefined();
    expect(herdrCall('agent', 'start')).toBeUndefined();
    expect(existsSync(dirname(paneLauncherPath()))).toBe(false);
    be.kill();
  });

  it('Herdr 0.7.5: reports a detected working agent before a later authoritative idle transition', async () => {
    setManagedLaunchResponses('pi');
    const be = new HerdrBackend(SESSION);
    const statuses: string[] = [];
    be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    be.onAgentStatus(status => statuses.push(status));
    await Promise.resolve();
    expect(statuses).toEqual(['working']);

    const idleWaitIndex = mockedSpawn.mock.calls.findIndex(call => {
      const args = call[1] as string[];
      return args.includes('agent-status') && args.includes('idle');
    });
    expect(idleWaitIndex).toBeGreaterThanOrEqual(0);
    const idleWait = mockedSpawn.mock.results[idleWaitIndex]!.value as FakeChild;
    idleWait.emit('exit', 0);
    expect(statuses).toEqual(['working', 'idle']);
    be.kill();
  });

  it('fresh session: calls `agent start botmux --cwd <cwd> -- bin args...` and records pane_id', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => '' },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '2-3' } } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('hello') },
    ]);
    const be = new HerdrBackend(SESSION);
    be.spawn('claude', ['--resume', 'abc'], { cwd: '/work', cols: 120, rows: 30, env: {} });

    const startCall = herdrCall('agent', 'start', 'botmux', '--cwd', '/work', '--', 'claude', '--resume', 'abc');
    expect(startCall).toBeDefined();
    expect(startCall).toContain('--session');
    expect(startCall![startCall!.indexOf('--session') + 1]).toBe(SESSION);
    be.kill();
  });

  it('legacy Herdr prefixes trusted protected removals after shell startup', () => {
    setHerdrResponses([
      { match: a => a.includes('--version'), reply: () => 'herdr 0.6.6\n' },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '2-3' } } }),
      },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('hello') },
    ]);
    const be = new HerdrBackend(SESSION);
    be.spawn('claude', [], {
      cwd: '/work',
      cols: 120,
      rows: 30,
      env: { FIXTURE_SECRET: 'base-secret', BOTMUX_PROTECTED_SECRET_FD: '3' },
      injectEnv: { FIXTURE_TOKEN: 'per-bot-token' },
      protectedUnsetEnv: ['FIXTURE_SECRET', 'FIXTURE_TOKEN', 'BOTMUX_PROTECTED_SECRET_FD'],
    });

    const startCall = herdrCall('agent', 'start', 'botmux')!;
    expect(startCall.slice(startCall.indexOf('--') + 1)).toEqual([
      '/usr/bin/env',
      '-u', 'FIXTURE_SECRET',
      '-u', 'FIXTURE_TOKEN',
      '-u', 'BOTMUX_PROTECTED_SECRET_FD',
      'claude',
    ]);
    const startOpts = findCallOpts(a => a.includes('agent') && a.includes('start'));
    expect(startOpts?.env?.FIXTURE_SECRET).toBeUndefined();
    expect(startOpts?.env?.FIXTURE_TOKEN).toBeUndefined();
    expect(startOpts?.env?.BOTMUX_PROTECTED_SECRET_FD).toBeUndefined();
    be.kill();
  });

  it('per-bot injectEnv is threaded into the herdr server + agent-start env (so the forked CLI inherits it)', () => {
    // Fresh start so ensureServer actually boots a `herdr server`: first
    // session-list probe empty (→ boot), subsequent probes running (→ ready).
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => { listCount++; return listCount >= 2 ? EXISTING_SESSION_REPLY : EMPTY_SESSIONS_REPLY; },
      },
      { match: a => a.includes('agent') && a.includes('start'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { createSession: true });
    be.spawn('claude', [], {
      cwd: '/work', cols: 80, rows: 24,
      env: { BOTMUX_SESSION_ID: 'sess_x' },
      injectEnv: { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'glm-key' },
    });

    // The daemon forks the CLI, so the SERVER spawn env is what the CLI inherits.
    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn).toBeDefined();
    expect(serverSpawn![2].env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(serverSpawn![2].env.ANTHROPIC_AUTH_TOKEN).toBe('glm-key');
    expect(serverSpawn![2].env.BOTMUX_SESSION_ID).toBe('sess_x'); // base env preserved
    // agent-start call carries it too (defense in depth).
    const startOpts = findCallOpts(a => a.includes('agent') && a.includes('start'));
    expect(startOpts?.env?.ANTHROPIC_AUTH_TOKEN).toBe('glm-key');
    be.kill();
  });

  it('keeps the machine-wide shared server credential-neutral while passing env to its agent', () => {
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, '/session/scratch');
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => {
          listCount++;
          return listCount >= 2
            ? JSON.stringify({ sessions: [{ name: 'botmux', running: true }] })
            : EMPTY_SESSIONS_REPLY;
        },
      },
      { match: a => a.includes('agent') && a.includes('start'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend('botmux', {
      createSession: true,
      agentName: 'botmux-topic1',
      ownsSession: false,
      ownsAgent: true,
    });
    be.spawn('claude', [], {
      cwd: '/work', cols: 80, rows: 24,
      env: { BOTMUX_SESSION_ID: 'topic1', TMPDIR: '/session/scratch', TMP: '/session/scratch', TEMP: '/session/scratch' },
      injectEnv: { ANTHROPIC_AUTH_TOKEN: 'bot-secret' },
    });

    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn?.[2].env.BOTMUX_SESSION_ID).toBeUndefined();
    expect(serverSpawn?.[2].env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) expect(serverSpawn?.[2].env[key]).toBeUndefined();
    const startOpts = findCallOpts(a => a.includes('agent') && a.includes('start'));
    expect(startOpts?.env?.BOTMUX_SESSION_ID).toBe('topic1');
    expect(startOpts?.env?.ANTHROPIC_AUTH_TOKEN).toBe('bot-secret');
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) expect(startOpts?.env?.[key]).toBe('/session/scratch');
    be.kill();
  });

  it('per-bot GitHub tokens still flow through injectEnv to the CLI start env', () => {
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => { listCount++; return listCount >= 2 ? EXISTING_SESSION_REPLY : EMPTY_SESSIONS_REPLY; },
      },
      { match: a => a.includes('agent') && a.includes('start'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { createSession: true });
    be.spawn('claude', [], {
      cwd: '/work', cols: 80, rows: 24,
      env: { BOTMUX_SESSION_ID: 'sess_x' },
      injectEnv: { GITHUB_TOKEN: 'ghp_explicit_bot' },
    });

    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn?.[2].env.GITHUB_TOKEN).toBe('ghp_explicit_bot');
    const startOpts = findCallOpts(a => a.includes('agent') && a.includes('start'));
    expect(startOpts?.env?.GITHUB_TOKEN).toBe('ghp_explicit_bot');
    be.kill();
  });

  it('without injectEnv the server env carries only the base env (no provider keys)', () => {
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => { listCount++; return listCount >= 2 ? EXISTING_SESSION_REPLY : EMPTY_SESSIONS_REPLY; },
      },
      { match: a => a.includes('agent') && a.includes('start'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { createSession: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: { BOTMUX_SESSION_ID: 'sess_x' } });
    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn![2].env.BOTMUX_SESSION_ID).toBe('sess_x');
    expect(serverSpawn![2].env.ANTHROPIC_BASE_URL).toBeUndefined();
    be.kill();
  });

  it('reattach reuses an existing agent without re-running `agent start`', () => {
    // Reuse is gated on isReattach: only a genuine daemon-restart reattach to a
    // still-alive session adopts the existing `botmux` row. A fresh spawn (incl.
    // the /restart respawn) always `agent start`s — see the restart test below.
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('9-9') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(herdrCall('agent', 'start', 'botmux')).toBeUndefined();
    expect(be.isReattach).toBe(true);
    be.kill();
  });

  it('REFUSES to silently fresh-start when a predicted reattach has no reusable agent (freeze the decision)', () => {
    // Generational-race symmetric case: the worker predicted reattach and SKIPPED
    // the cold-path setup (PENDING proof + credential-only wrapper, both gated on
    // !willReattachPersistent). If the `botmux` agent vanished between that probe
    // and spawn, silently `agent start`ing would launch an UNWRAPPED (no credential
    // boundary) CLI on an enrolled host and inherit the stale committed marker. So
    // the backend must FREEZE the reattach decision and throw (mirrors ZmxBackend),
    // never internally turn it fresh — the worker's next launch re-plans cold.
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => JSON.stringify({ result: {} }) },
      { match: a => a.includes('agent') && a.includes('start'), reply: () => AGENT_GET_REPLY('fresh-2') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    expect(() => be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/disappeared before reattach|refusing to silently start/);
    // Must NOT have started a fresh agent — the throw precedes any `agent start`,
    // so no unwrapped generation was ever launched. (isReattach stays false because
    // we never completed a reattach; the point is that we ALSO never fresh-started,
    // which the missing `agent start` call proves.)
    expect(herdrCall('agent', 'start', 'botmux')).toBeUndefined();
    be.kill();
  });

  it('fresh spawn does NOT reuse a residual agent row — always `agent start`s (restart fix)', () => {
    // Regression for the /restart no-op: after destroySession, herdr can
    // resurrect a dead `botmux` row. A non-reattach spawn must ignore it and
    // start the new CLI, or the resume:true respawn silently runs nothing.
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('9-9') },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: 'fresh-1' } } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { createSession: true });
    be.spawn('claude', ['--resume', 'x'], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(herdrCall('agent', 'start', 'botmux')).toBeDefined();
    be.kill();
  });

  describe('cold resume with a pane already running the same CLI session', () => {
    const SID = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const pane = (id: string, value: string, status = 'idle') =>
      ({ pane_id: id, agent: 'claude', agent_status: status, agent_session: { kind: 'id', value } });

    function spawnResume(
      panes: unknown[],
      resume = true,
      overrides: HerdrResponseHandler[] = [],
      launch?: { args: string[]; resumeCliSessionId: string | undefined },
    ) {
      setHerdrResponses([
        ...overrides,
        { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
        { match: a => a.includes('pane') && a.includes('list'), reply: () => JSON.stringify({ result: { panes } }) },
        {
          match: a => a.includes('agent') && a.includes('start'),
          reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: 'fresh-1' } } }),
        },
        { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
      ]);
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any);
      const be = new HerdrBackend(SESSION);
      const args = launch?.args ?? ['--resume', SID];
      const resumeCliSessionId = launch ? launch.resumeCliSessionId : resume ? SID : undefined;
      be.spawn('claude', args, { cwd: '/work', cols: 80, rows: 24, env: {}, resumeCliSessionId });
      be.kill();
    }
    const callIndex = (...needles: string[]) =>
      mockedExecFileSync.mock.calls.findIndex(c => needles.every(n => (c[1] as string[]).includes(n)));

    it.each([
      ['Claude Code', createClaudeCodeAdapter],
      ['Genius', createGeniusAdapter],
      ['Grok', createGrokAdapter],
      ['Hermes', createHermesAdapter],
    ] as const)('guards %s cold resume when only the Botmux id exists', (_name, createAdapter) => {
      let resumeTarget: string | undefined;
      const args = createAdapter().buildArgs({
        sessionId: SID,
        resume: true,
        onResumeTarget: target => { resumeTarget = target; },
      });
      expect(args[args.indexOf('--resume') + 1]).toBe(SID);
      const resumeCliSessionId = resolveHerdrResumeCliSessionId(true, false, resumeTarget);
      spawnResume([pane('9-1', SID), pane('9-2', 'another-session-id')], true, [], { args, resumeCliSessionId });
      expect(herdrCall('pane', 'close', '9-1')).toBeDefined();
      expect(herdrCall('pane', 'close', '9-2')).toBeUndefined();
      expect(callIndex('pane', 'close', '9-1')).toBeLessThan(callIndex('agent', 'start'));
    });

    it('uses the native Codex id from history and skips the pane with the Botmux id', () => {
      const home = mkdtempSync(join(tmpdir(), 'herdr-codex-resume-'));
      const previousHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = home;
      onTestFinished(() => {
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
        rmSync(home, { recursive: true, force: true });
      });
      const nativeId = '92437ba0-4689-4a13-8910-dd17a033bbe5';
      writeFileSync(join(home, 'history.jsonl'), `${JSON.stringify({ session_id: nativeId, text: `<session_id>${SID}</session_id>` })}\n`);
      let resumeTarget: string | undefined;
      const adapter = createCodexAdapter();
      const args = adapter.buildArgs({
        sessionId: SID,
        resume: true,
        disableCliBypass: true,
        onResumeTarget: target => { resumeTarget = target; },
      });
      expect(args).toContain('resume');
      expect(args.at(-1)).toBe(nativeId);
      const resumeCliSessionId = resolveHerdrResumeCliSessionId(true, false, resumeTarget);
      spawnResume([
        { ...pane('9-1', SID), agent: 'codex' },
        { ...pane('9-2', nativeId), agent: 'codex' },
      ], true, [], { args, resumeCliSessionId });
      expect(herdrCall('pane', 'close', '9-1')).toBeUndefined();
      expect(herdrCall('pane', 'close', '9-2')).toBeDefined();
      expect(resolveHerdrResumeCliSessionId(true, true, resumeTarget)).toBeUndefined();

      const onResumeTarget = vi.fn();
      expect(adapter.buildArgs({ sessionId: 'unmapped', resume: true, disableCliBypass: true, onResumeTarget }))
        .not.toContain('resume');
      expect(onResumeTarget).not.toHaveBeenCalled();
    });

    it('closes every settled restored pane before starting the new CLI', () => {
      spawnResume([pane('9-1', SID), pane('9-1b', SID, 'done'), pane('9-2', 'another-session-id')]);
      const startIdx = callIndex('agent', 'start');
      for (const paneId of ['9-1', '9-1b']) {
        const closeIdx = callIndex('pane', 'close', paneId);
        expect(closeIdx).toBeGreaterThanOrEqual(0);
        expect(closeIdx).toBeLessThan(startIdx);
      }
      expect(herdrCall('pane', 'close', '9-2')).toBeUndefined();
    });

    it.each(['working', 'blocked', 'unknown'] as const)('refuses a second writer when the matching pane is %s', status => {
      expect(() => spawnResume([pane('9-1', SID, status), pane('9-1b', SID)])).toThrow();
      expect(herdrCall('pane', 'close')).toBeUndefined();
      expect(herdrCall('agent', 'start')).toBeUndefined();
    });

    it('rechecks a sibling pane before closing it during multi-pane cleanup', () => {
      const livePanes = [pane('9-1', SID), pane('9-2', SID)];
      const dynamicList: HerdrResponseHandler = {
        match: a => a.includes('pane') && a.includes('list'),
        reply: () => JSON.stringify({ result: { panes: livePanes } }),
      };
      const flipSibling: HerdrResponseHandler = {
        match: a => a.includes('pane') && a.includes('close') && a.includes('9-1'),
        reply: () => {
          livePanes[1] = pane('9-2', SID, 'working');
          return '';
        },
      };
      expect(() => spawnResume([], true, [dynamicList, flipSibling])).toThrow();
      expect(herdrCall('pane', 'close', '9-1')).toBeDefined();
      expect(herdrCall('pane', 'close', '9-2')).toBeUndefined();
      expect(herdrCall('agent', 'start')).toBeUndefined();
    });

    it('refuses to start when the pane list fails', () => {
      const failList: HerdrResponseHandler = {
        match: a => a.includes('pane') && a.includes('list'),
        reply: () => { throw new Error('socket timeout'); },
      };
      expect(() => spawnResume([], true, [failList])).toThrow(/pane list/);
      expect(herdrCall('agent', 'start')).toBeUndefined();
    });

    it('refuses to start when a matching pane cannot be closed', () => {
      const failClose: HerdrResponseHandler = {
        match: a => a.includes('pane') && a.includes('close'),
        reply: () => { throw new Error('socket busy'); },
      };
      expect(() => spawnResume([pane('9-1', SID)], true, [failClose])).toThrow();
      expect(herdrCall('pane', 'close', '9-1')).toBeDefined();
      expect(herdrCall('agent', 'start')).toBeUndefined();
    });

    it('accepts the top-level pane-list response supported by the shared parser', () => {
      const topLevelList: HerdrResponseHandler = {
        match: a => a.includes('pane') && a.includes('list'),
        reply: () => JSON.stringify({ panes: [pane('9-1', SID)] }),
      };
      spawnResume([], true, [topLevelList]);
      expect(herdrCall('pane', 'close', '9-1')).toBeDefined();
      expect(herdrCall('agent', 'start')).toBeDefined();
    });

    it('starts normally when no pane matches the resumed session', () => {
      spawnResume([pane('9-2', 'another-session-id')]);
      expect(herdrCall('pane', 'close')).toBeUndefined();
      expect(herdrCall('agent', 'start')).toBeDefined();
    });

    it('excludes an overlapping cold resume before it can start another writer', () => {
      let starts = 0;
      let nestedError: unknown;
      const nestedStart: HerdrResponseHandler = {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => {
          starts++;
          if (starts === 1) {
            const nested = new HerdrBackend(SESSION);
            try {
              nested.spawn('claude', ['--resume', SID], {
                cwd: '/work', cols: 80, rows: 24, env: {}, resumeCliSessionId: SID,
              });
              nested.kill();
            } catch (err) { nestedError = err; }
          }
          return JSON.stringify({ result: { agent: { name: 'botmux', pane_id: 'fresh-1' } } });
        },
      };
      spawnResume([], true, [nestedStart]);
      expect(nestedError).toBeDefined();
      expect(starts).toBe(1);
    });

    it('clears the cached stable-pane pid even when the resume lock is already held', () => {
      setHerdrResponses([
        { match: a => a.includes('process-info'), reply: () => { throw new Error('socket timeout'); } },
      ]);
      const be = new HerdrBackend(SESSION);
      // A previous generation left a frozen identity on this instance.
      Object.assign(be, { paneId: 'stale-pane', cliExecutable: 'claude' });
      (be as any).lastKnownStablePanePid = 12345;
      withFileLockSync(herdrResumeLockTarget(SESSION, SID), () => {
        // Same key held with maxWaitMs:0 → the lock error fires before any
        // launch step (and before the in-helper reset used to run).
        expect(() => be.spawn('claude', ['--resume', SID], {
          cwd: '/work', cols: 80, rows: 24, env: {}, resumeCliSessionId: SID,
        })).toThrow(/file-lock timeout/);
      }, { maxWaitMs: 0 });
      // A later failed probe must report "unknown", not the prior generation.
      expect(be.getStablePanePid()).toBeNull();
      be.kill();
    });

    it('closes a pane whose agent_session is a _<id>.jsonl path', () => {
      // herdr reports path-shaped bindings (kind "path", e.g. pi and other
      // CLIs that do not expose a bare id); a near-miss id must not match.
      const pathValue = `/home/u/.claude/projects/-work/2026-01-01_${SID}.jsonl`;
      spawnResume([
        pane('9-3', pathValue),
        pane('9-4', `/home/u/.claude/projects/-work/2026-01-01_${SID}x.jsonl`),
      ]);
      expect(herdrCall('pane', 'close', '9-3')).toBeDefined();
      expect(herdrCall('pane', 'close', '9-4')).toBeUndefined();
    });

    it('does not scan panes when the launch is not a resume', () => {
      spawnResume([pane('9-1', SID)], false);
      expect(herdrCall('pane', 'list')).toBeUndefined();
      expect(herdrCall('pane', 'close')).toBeUndefined();
    });
  });

  describe('resolveHerdrResumeCliSessionId', () => {
    const SID2 = '11111111-2222-3333-4444-555555555555';

    it('passes the id through on an ordinary resume', () => {
      expect(resolveHerdrResumeCliSessionId(true, undefined, SID2)).toBe(SID2);
      expect(resolveHerdrResumeCliSessionId(true, false, SID2)).toBe(SID2);
    });

    it('returns undefined on a non-resume launch', () => {
      expect(resolveHerdrResumeCliSessionId(false, undefined, SID2)).toBeUndefined();
      expect(resolveHerdrResumeCliSessionId(false, true, SID2)).toBeUndefined();
    });

    it('returns undefined for a --fork-session child so the source pane stays alive', () => {
      expect(resolveHerdrResumeCliSessionId(true, true, SID2)).toBeUndefined();
    });

    it('returns undefined when no resume id is known', () => {
      expect(resolveHerdrResumeCliSessionId(true, undefined, undefined)).toBeUndefined();
    });
  });

  it('launchedNewCli is true only when spawn() launched the CLI itself', () => {
    // The worker's startup guard keys on this: a freshly launched CLI may be
    // reported idle while still booting, but a re-attached or adopted CLI was
    // already running, so its first Herdr status stays authoritative.
    setManagedLaunchResponses('claude');
    const fresh = new HerdrBackend(SESSION);
    expect(fresh.launchedNewCli).toBe(false);
    fresh.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(fresh.launchedNewCli).toBe(true);
    fresh.kill();

    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const reattached = new HerdrBackend(SESSION, { isReattach: true });
    reattached.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(reattached.isReattach).toBe(true);
    expect(reattached.launchedNewCli).toBe(false);
    reattached.kill();

    const adopted = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: '1-1', paneId: '1-1' },
    });
    adopted.spawn('', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(adopted.launchedNewCli).toBe(false);
    adopted.kill();
  });

  it('external target adopt: uses externalTarget paneId, never spawns server or agent', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('adopted screen') },
    ]);
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: '1-1', paneId: '1-1' },
    });
    be.spawn('', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    expect(herdrCall('agent', 'start', 'botmux')).toBeUndefined();
    expect(be.captureCurrentScreen()).toBe('adopted screen');
    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn).toBeUndefined();
    be.kill();
  });

  it('external target adopt accepts Herdr 0.7.5 raw ANSI read output', () => {
    const rawScreen = '\u001b[1mPi output\u001b[0m\n> ';
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('read') && a.includes('agent'), reply: () => rawScreen },
    ]);
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: 'w3:p1', paneId: 'w3:p1' },
    });
    be.spawn('', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    expect(be.captureCurrentScreen()).toBe(rawScreen);
    be.kill();
  });

  it('external target adopt throws when the herdr session is not running', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EMPTY_SESSIONS_REPLY },
    ]);
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: '1-1', paneId: '1-1' },
    });
    expect(() => be.spawn('', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(/is not running/);
  });
});

// ─── Session ownership on destroySession ─────────────────────────────────────

describe('HerdrBackend.destroySession ownership', () => {
  it('managed session: stops the herdr session (botmux owns it)', () => {
    setHerdrResponses([]);
    const be = new HerdrBackend(SESSION);
    be.destroySession();
    expect(herdrCall('session', 'stop', SESSION)).toBeDefined();
  });

  it('adopted external target: detaches only, never stops the user\'s session', () => {
    setHerdrResponses([]);
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: '1-1', paneId: '1-1' },
    });
    be.destroySession();
    // The external herdr session belongs to the user — destroySession must not
    // issue `session stop` (mirrors TmuxPipeBackend's ownsSession guard).
    expect(herdrCall('session', 'stop')).toBeUndefined();
  });
});

// ─── Managed web-terminal direct attach ────────────────────────────────────

describe('HerdrBackend web terminal sizing', () => {
  function spawnManagedBackend(): HerdrBackend {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('pane-web') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: { PATH: '/usr/bin' } });
    return be;
  }

  it('uses the first resized viewer as owner and pins later viewers to its grid', () => {
    const attach = makeFakePty();
    mockedPtySpawn.mockReturnValue(attach as any);
    const be = spawnManagedBackend();
    const desktop = {};
    const mobile = {};
    const relayed: string[] = [];
    be.onData(data => relayed.push(data));

    expect(be.acquireWebTerminal(desktop)).toBeNull();
    expect(be.resizeWebTerminal(desktop, 150, 42)).toEqual({ cols: 150, rows: 42 });
    expect(mockedPtySpawn).toHaveBeenCalledTimes(1);
    expect(mockedPtySpawn).toHaveBeenCalledWith(
      'herdr',
      ['--session', SESSION, 'agent', 'attach', 'pane-web'],
      expect.objectContaining({ name: 'xterm-256color', cols: 150, rows: 42 }),
    );
    expect(mockedPtySpawn.mock.calls[0]![1]).not.toContain('--takeover');
    expect(attach.onData).toHaveBeenCalledOnce();
    attach.emitData('ignored attach frame');
    expect(relayed).toEqual([]);

    expect(be.acquireWebTerminal(mobile)).toEqual({ cols: 150, rows: 42 });
    expect(be.resizeWebTerminal(mobile, 48, 30)).toBeNull();
    expect(attach.resize).not.toHaveBeenCalled();
    expect(be.isWebTerminalOwner(desktop)).toBe(true);
    expect(be.isWebTerminalOwner(mobile)).toBe(false);

    expect(be.resizeWebTerminal(desktop, 160, 45)).toEqual({ cols: 160, rows: 45 });
    expect(attach.resize).toHaveBeenCalledWith(160, 45);
    be.kill();
  });

  it('promotes without applying a stale follower size and releases the last viewer', () => {
    const attach = makeFakePty();
    const reopenedAttach = makeFakePty();
    mockedPtySpawn.mockReturnValueOnce(attach as any).mockReturnValueOnce(reopenedAttach as any);
    const be = spawnManagedBackend();
    const desktop = {};
    const mobile = {};

    be.acquireWebTerminal(desktop);
    be.resizeWebTerminal(desktop, 150, 42);
    be.acquireWebTerminal(mobile);
    be.resizeWebTerminal(mobile, 48, 30);
    attach.resize.mockClear();

    expect(be.releaseWebTerminal(desktop)).toBe(mobile);
    expect(attach.resize).not.toHaveBeenCalled();
    expect(be.isWebTerminalOwner(mobile)).toBe(true);
    expect(be.resizeWebTerminal(mobile, 52, 32)).toEqual({ cols: 52, rows: 32 });
    expect(attach.resize).toHaveBeenCalledWith(52, 32);

    expect(be.releaseWebTerminal(mobile)).toBeNull();
    expect(attach.kill).toHaveBeenCalledOnce();

    const reopened = {};
    expect(be.acquireWebTerminal(reopened)).toBeNull();
    expect(be.resizeWebTerminal(reopened, 90, 28)).toEqual({ cols: 90, rows: 28 });
    expect(mockedPtySpawn).toHaveBeenCalledTimes(2);
    expect(mockedPtySpawn.mock.calls[1]![2]).toEqual(expect.objectContaining({ cols: 90, rows: 28 }));
    be.kill();
    expect(attach.kill).toHaveBeenCalledOnce();
    expect(reopenedAttach.kill).toHaveBeenCalledOnce();
  });

  it('tracks the real cursor from the managed web attach stream', async () => {
    const attach = makeFakePty();
    mockedPtySpawn.mockReturnValue(attach as any);
    const be = spawnManagedBackend();
    const viewer = {};
    const cursors: Array<{ col: number; row: number }> = [];
    be.onWebTerminalCursor(cursor => cursors.push(cursor));

    be.acquireWebTerminal(viewer);
    be.resizeWebTerminal(viewer, 80, 24);
    attach.emitData('\x1b[5;7H');
    attach.emitData('\x1b[8;9H');

    await vi.waitFor(() => expect(cursors).toEqual([{ col: 8, row: 7 }]));
    expect(be.getWebTerminalCursor()).toEqual({ col: 8, row: 7 });
    be.kill();
  });

  it('cleans an exited attach and retries on the owner next resize', () => {
    const first = makeFakePty();
    const second = makeFakePty();
    mockedPtySpawn.mockReturnValueOnce(first as any).mockReturnValueOnce(second as any);
    const be = spawnManagedBackend();
    const viewer = {};

    be.acquireWebTerminal(viewer);
    be.resizeWebTerminal(viewer, 120, 36);
    first.emitExit(1);
    expect(be.resizeWebTerminal(viewer, 130, 38)).toEqual({ cols: 130, rows: 38 });
    expect(mockedPtySpawn).toHaveBeenCalledTimes(2);
    expect(mockedPtySpawn.mock.calls[1]![2]).toEqual(expect.objectContaining({ cols: 130, rows: 38 }));

    be.kill();
    expect(second.kill).toHaveBeenCalledOnce();
  });

  it('never direct-attaches an external adopted target', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: 'external-pane', paneId: 'external-pane' },
    });
    be.spawn('', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    const viewer = {};

    expect(be.acquireWebTerminal(viewer)).toBeNull();
    expect(be.resizeWebTerminal(viewer, 150, 42)).toBeNull();
    expect(be.releaseWebTerminal(viewer)).toBeNull();
    expect(mockedPtySpawn).not.toHaveBeenCalled();
    be.kill();
  });
});

// ─── Adopted pane grid ─────────────────────────────────────────────────────

describe('HerdrBackend adopted pane grid', () => {
  const PANE = 'w9:p3W';

  /** Route herdr + the PTY probe (`ps -o tty=` / `stty size`). */
  function setAdoptResponses(state: { sttySize: string | null; psTty?: string }) {
    mockedExecFileSync.mockImplementation(((cmd: any, args: any) => {
      const argv = args as string[];
      if (cmd === 'ps') return `${state.psTty ?? 'pts/263'}\n` as any;
      if (cmd === 'stty') {
        if (state.sttySize === null) throw new Error('stty failed');
        return `${state.sttySize}\n` as any;
      }
      if (cmd !== 'herdr') return '' as any;
      if (argv[0] === 'session' && argv[1] === 'list') return EXISTING_SESSION_REPLY as any;
      if (argv.includes('agent') && argv.includes('list')) {
        return JSON.stringify({ result: { agents: [{ agent: 'claude', pane_id: PANE }] } }) as any;
      }
      if (argv.includes('process-info')) {
        return JSON.stringify({ result: { process_info: { pane_id: PANE, shell_pid: 4242 } } }) as any;
      }
      if (argv.includes('read')) return PANE_READ_REPLY('adopted screen') as any;
      return '' as any;
    }) as any);
  }

  function spawnAdopted(): HerdrBackend {
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: PANE, paneId: PANE },
    });
    // Discovery's guess; the user's pane is actually 213x58.
    be.spawn('', [], { cwd: '/work', cols: 200, rows: 50, env: {} });
    return be;
  }

  function execCount(cmd: string): number {
    return mockedExecFileSync.mock.calls.filter(call => call[0] === cmd).length;
  }

  it('reports the pane PTY grid and ignores browser resizes', () => {
    setAdoptResponses({ sttySize: '58 213' });
    const be = spawnAdopted();

    // The web terminal's resize handler forwards the browser grid here.
    be.resize(90, 30);
    expect(be.getPaneSize()).toEqual({ cols: 213, rows: 58 });
    expect(herdrCall('pane', 'process-info', '--pane', PANE)).toBeDefined();
    expect(findCall(args => args[0] === '-o' && args[1] === 'tty=' && args.at(-1) === '4242')).toBeDefined();

    // Screenshot capture reads exactly the pane's visible rows.
    be.captureViewport();
    const visibleRead = herdrCall('agent', 'read', '--source', 'visible');
    expect(visibleRead![visibleRead!.indexOf('--lines') + 1]).toBe('58');
    be.kill();
  });

  it('caches the grid briefly, then follows a resized pane without re-resolving the device', () => {
    const state = { sttySize: '58 213' };
    setAdoptResponses(state);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const be = spawnAdopted();
      expect(be.getPaneSize()).toEqual({ cols: 213, rows: 58 });
      const sttyCalls = execCount('stty');
      const psCalls = execCount('ps');

      state.sttySize = '40 150';
      nowSpy.mockReturnValue(1_001_000);
      expect(be.getPaneSize()).toEqual({ cols: 213, rows: 58 });
      expect(execCount('stty')).toBe(sttyCalls);

      nowSpy.mockReturnValue(1_002_500);
      expect(be.getPaneSize()).toEqual({ cols: 150, rows: 40 });
      expect(execCount('ps')).toBe(psCalls);
      be.kill();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the last known grid when a probe fails and re-resolves the device next time', () => {
    const state: { sttySize: string | null } = { sttySize: '58 213' };
    setAdoptResponses(state);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const be = spawnAdopted();
      expect(be.getPaneSize()).toEqual({ cols: 213, rows: 58 });
      const psCalls = execCount('ps');

      state.sttySize = null;
      nowSpy.mockReturnValue(1_003_000);
      expect(be.getPaneSize()).toEqual({ cols: 213, rows: 58 });
      expect(execCount('ps')).toBe(psCalls + 1);
      be.kill();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('re-emits the unchanged frame once a poll sees the pane grid change', () => {
    const state = { sttySize: '58 213' };
    setAdoptResponses(state);
    vi.useFakeTimers();
    const be = spawnAdopted();
    const snapshots: string[] = [];
    const deltas: string[] = [];
    const grids: Array<{ cols: number; rows: number }> = [];
    be.onSnapshot(frame => snapshots.push(frame));
    be.onData(delta => deltas.push(delta));
    be.onPaneGridChange(grid => grids.push(grid));

    vi.advanceTimersByTime(6_000);
    expect(snapshots).toEqual([]);
    expect(grids).toEqual([]);

    // The user resizes the pane; its text stays identical.
    state.sttySize = '40 150';
    vi.advanceTimersByTime(6_000);
    expect(grids).toEqual([{ cols: 150, rows: 40 }]);
    expect(snapshots).toEqual(['adopted screen']);
    expect(deltas).toEqual([]);
    expect(be.getPaneSize()).toEqual({ cols: 150, rows: 40 });

    vi.advanceTimersByTime(6_000);
    expect(snapshots).toHaveLength(1);
    expect(grids).toHaveLength(1);
    be.kill();
  });

  it('treats a first successful probe after a fallback as a grid change', () => {
    // Viewers connected while the probe failed were pinned to the spawn grid.
    const state: { sttySize: string | null } = { sttySize: null };
    setAdoptResponses(state);
    vi.useFakeTimers();
    const be = spawnAdopted();
    const snapshots: string[] = [];
    const grids: Array<{ cols: number; rows: number }> = [];
    be.onSnapshot(frame => snapshots.push(frame));
    be.onPaneGridChange(grid => grids.push(grid));
    expect(be.getPaneSize()).toEqual({ cols: 200, rows: 50 });

    state.sttySize = '58 213';
    vi.advanceTimersByTime(6_000);
    expect(grids).toEqual([{ cols: 213, rows: 58 }]);
    expect(snapshots).toEqual(['adopted screen']);
    be.kill();
  });

  it('falls back to the spawn grid when the pane PTY was never readable', () => {
    setAdoptResponses({ sttySize: null, psTty: '?' });
    const be = spawnAdopted();
    be.resize(90, 30);
    expect(be.getPaneSize()).toEqual({ cols: 200, rows: 50 });
    expect(execCount('stty')).toBe(0);
    be.kill();
  });

  it('leaves a managed pane sized by its web terminal grid', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('pane-managed') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    be.resize(120, 36);
    expect(be.getPaneSize()).toEqual({ cols: 120, rows: 36 });
    expect(herdrCall('process-info')).toBeUndefined();
    be.kill();
  });
});

// ─── Env propagation ───────────────────────────────────────────────────────

describe('HerdrBackend env propagation', () => {
  // Regression: worker.ts hands us a redacted+injected env (BOTMUX_* added,
  // bare LARK_APP_SECRET deleted). If we don't thread that env through the
  // herdr daemon spawn AND the agent-start call, the CLI inside herdr sees
  // raw process.env: missing BOTMUX_* (botmux send/ask exits 2) AND leaks
  // LARK_APP_SECRET. Both are blocking bugs from PR #81 review.
  const cliEnv = {
    BOTMUX_SESSION_ID: 'sess-1',
    BOTMUX_CHAT_ID: 'chat-1',
    BOTMUX_LARK_APP_ID: 'app-1',
    BOTMUX_ROOT_MESSAGE_ID: 'msg-1',
    PATH: '/usr/bin',
    // Intentionally NOT including LARK_APP_SECRET — redactChildEnv would
    // have already dropped it before reaching the backend.
  };

  it('fresh server boot: spawns `herdr server` with the worker-supplied env', () => {
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => { listCount++; return listCount >= 2 ? EXISTING_SESSION_REPLY : EMPTY_SESSIONS_REPLY; },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => '' },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '2-3' } } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    const be = new HerdrBackend(SESSION);
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: cliEnv });

    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn).toBeDefined();
    const serverOpts = serverSpawn![2] as { env?: Record<string, string> };
    expect(serverOpts.env).toBeDefined();
    expect(serverOpts.env!.BOTMUX_SESSION_ID).toBe('sess-1');
    expect(serverOpts.env!.BOTMUX_LARK_APP_ID).toBe('app-1');
    // Ensure we didn't accidentally pass through the test runner's env
    // (which would re-introduce whatever the parent shell exported).
    expect('LARK_APP_SECRET' in serverOpts.env!).toBe(false);
    be.kill();
  });

  it('agent start: passes the worker-supplied env to execFileSync', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => '' },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '2-3' } } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    const be = new HerdrBackend(SESSION);
    be.spawn('claude', ['--resume', 'abc'], { cwd: '/work', cols: 80, rows: 24, env: cliEnv });

    const opts = findCallOpts(a => a.includes('agent') && a.includes('start'));
    expect(opts).toBeDefined();
    expect(opts!.env).toBeDefined();
    expect(opts!.env.BOTMUX_SESSION_ID).toBe('sess-1');
    expect(opts!.env.BOTMUX_CHAT_ID).toBe('chat-1');
    be.kill();
  });

  it('external target adopt: skips env injection (user owns the running CLI)', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, {
      externalTarget: { sessionName: SESSION, target: '1-1', paneId: '1-1' },
    });
    be.spawn('', [], { cwd: '/work', cols: 80, rows: 24, env: cliEnv });
    // Adopt path doesn't run `herdr server` or `agent start`, so there's
    // no env to assert — just verify no agent-start was issued.
    expect(herdrCall('agent', 'start', 'botmux')).toBeUndefined();
    be.kill();
  });
});

// ─── Message writing ───────────────────────────────────────────────────────

describe('HerdrBackend message writing', () => {
  function spawnBackend(paneId = '1-1'): HerdrBackend {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(paneId) },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);
    // isReattach so the mocked `agent get` row resolves paneId without needing
    // an `agent start` reply (reuse is now gated on the reattach path).
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    mockedExecFileSync.mockClear();
    // re-install the response handlers since mockClear wipes them
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY(paneId) },
    ]);
    return be;
  }

  it('write() / sendText() invoke `pane send-text` on the resolved pane id', () => {
    const be = spawnBackend('5-5');
    be.sendText('飞书消息');

    const call = herdrCall('pane', 'send-text', '5-5', '飞书消息');
    expect(call).toBeDefined();
    expect(call!.slice(0, 2)).toEqual(['--session', SESSION]);
    be.kill();
  });

  it('explicit bracketed paste uses one raw frame with literal newlines', () => {
    const be = spawnBackend('5-5');
    expect(be.sendBracketedPaste('first\n中文 second')).toBe(true);
    expect(herdrCall('pane', 'send-text', '5-5', '\x1b[200~first\n中文 second\x1b[201~')).toBeDefined();
    expect(herdrCall('pane', 'send-keys', '5-5', 'Enter')).toBeUndefined();
    be.kill();
  });

  it('sendSpecialKeys() invokes `pane send-keys` with each key', () => {
    const be = spawnBackend('5-5');
    be.sendSpecialKeys('Enter', 'C-c');

    const call = herdrCall('pane', 'send-keys', '5-5', 'Enter', 'C-c');
    expect(call).toBeDefined();
    be.kill();
  });

  it('reports a rejected pane command instead of claiming raw input acceptance', () => {
    const be = spawnBackend('5-5');
    mockedExecFileSync.mockImplementation(() => {
      throw new Error('pane disappeared');
    });
    expect(be.sendText('/goal x')).toBe(false);
    expect(be.sendSpecialKeys('Enter')).toBe(false);
    expect(be.pasteText('/goal x')).toBe(false);
    be.kill();
  });

  it('write() is a no-op after kill()', () => {
    const be = spawnBackend('5-5');
    be.kill();
    mockedExecFileSync.mockClear();
    expect(be.sendText('after-exit')).toBe(false);
    const call = herdrCall('pane', 'send-text');
    expect(call).toBeUndefined();
  });

  // Linux MAX_ARG_STRLEN caps one execve argv element at 131071 bytes; a longer
  // `pane send-text` dies with E2BIG and the whole message is lost. Oversized
  // frames must be split into argv-safe pieces, written in order, and aborted
  // as soon as one piece is rejected.
  it('splits an oversized send-text into argv-safe ordered pieces (E2BIG guard)', () => {
    const be = spawnBackend('5-5');
    const payload = 'A'.repeat(300_000);
    expect(be.write(payload)).toBe(true);

    const textCalls = mockedExecFileSync.mock.calls.filter(
      call => call[0] === 'herdr' && (call[1] as string[]).includes('send-text'),
    );
    expect(textCalls.length).toBeGreaterThan(1);
    // Every argv element stays under the 131071-byte single-argument cap.
    for (const call of textCalls) {
      for (const arg of call[1] as string[]) {
        expect(Buffer.byteLength(arg, 'utf8')).toBeLessThan(131071);
      }
    }
    // Pieces are ordered and concatenate back to the exact payload. The
    // payload is the trailing argv element of each `pane send-text` call.
    const sent = textCalls.map(call => (call[1] as string[]).at(-1) ?? '').join('');
    expect(sent).toBe(payload);
    be.kill();
  });

  it('stops and reports failure mid-split once a piece is rejected (no partial success claim)', () => {
    const be = spawnBackend('5-5');
    let seen = 0;
    mockedExecFileSync.mockImplementation(((cmd: any, args: any) => {
      if (cmd === 'herdr' && (args as string[]).includes('send-text')) {
        seen += 1;
        if (seen === 2) throw new Error('E2BIG');
      }
      return '' as any;
    }) as any);
    const payload = 'B'.repeat(300_000);
    expect(be.write(payload)).toBe(false);
    const textCalls = mockedExecFileSync.mock.calls.filter(
      call => call[0] === 'herdr' && (call[1] as string[]).includes('send-text'),
    );
    // Stopped on the second piece; later pieces were never attempted.
    expect(textCalls).toHaveLength(2);
    be.kill();
  });
});

describe('chunkByUtf8Bytes', () => {
  it('returns one piece for short/empty input', () => {
    expect(chunkByUtf8Bytes('abc', 10)).toEqual(['abc']);
    expect(chunkByUtf8Bytes('', 10)).toEqual(['']);
  });

  it('never splits a multibyte character and honours the UTF-8 byte cap', () => {
    // 中 is 3 bytes in UTF-8; cap of 4 bytes yields at most one 中 per piece.
    const pieces = chunkByUtf8Bytes('中中中', 4);
    expect(pieces).toEqual(['中', '中', '中']);
    for (const p of pieces) expect(Buffer.byteLength(p, 'utf8')).toBeLessThanOrEqual(4);
    expect(pieces.join('')).toBe('中中中');
  });

  it('cuts an ASCII string at the exact byte boundary', () => {
    const pieces = chunkByUtf8Bytes('abcdef', 4);
    expect(pieces).toEqual(['abcd', 'ef']);
  });

  it('rejects an unusable cap', () => {
    expect(() => chunkByUtf8Bytes('a', 3)).toThrow(RangeError);
  });
});

// ─── Callbacks: onData delta + onExit ──────────────────────────────────────

describe('HerdrBackend callbacks', () => {
  it('onAgentStatus reports an already-settled agent registered after spawn', async () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      {
        match: a => a.includes('agent') && a.includes('get'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '1-1', agent_status: 'idle' } } }),
      },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('pi', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    const statuses: string[] = [];
    be.onAgentStatus(status => statuses.push(status));
    await Promise.resolve();

    expect(statuses).toEqual(['idle']);
    be.kill();
  });

  it('onData fires with the prefix-delta when pane recent output grows', () => {
    let paneText = 'hello';
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(paneText) },
    ]);

    vi.useFakeTimers();
    // Use an isReattach backend so the baseline is captured at spawn
    // (lastText = current pane content) — that mirrors the worker.ts
    // reattach contract, where the initial screen is seeded separately and
    // the data stream emits only deltas.
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const seen: string[] = [];
    const snapshots: string[] = [];
    be.onData(d => seen.push(d));
    be.onSnapshot(frame => snapshots.push(frame));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    // Reattach captures the current screen as baseline → no immediate emit.
    expect(seen).toEqual([]);

    paneText = 'hello world';
    vi.advanceTimersByTime(600); // > POLL_INTERVAL_MS (500ms)
    expect(seen).toEqual([' world']);
    expect(snapshots).toEqual(['hello world']);

    paneText = 'hello world!';
    vi.advanceTimersByTime(600);
    expect(seen).toEqual([' world', '!']);
    expect(snapshots).toEqual(['hello world', 'hello world!']);

    be.kill();
  });

  it('backs an unchanged pane off to 5 s and returns to 500 ms on new output or input', () => {
    let paneText = 'idle';
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(paneText) },
    ]);
    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const seen: string[] = [];
    be.onData(d => seen.push(d));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    const reads = () => mockedExecFileSync.mock.calls.filter(call => (call[1] as string[]).includes('read')).length;

    // Six unchanged polls at 500 ms, then 1 s, 2 s, 4 s and a 5 s cap.
    const start = reads();
    vi.advanceTimersByTime(3_000);
    expect(reads() - start).toBe(6);
    vi.advanceTimersByTime(1_000 + 2_000 + 4_000 + 5_000);
    expect(reads() - start).toBe(10);
    vi.advanceTimersByTime(10_000);
    expect(reads() - start).toBe(12);

    // Output that appears while backed off arrives within one capped interval,
    // and the cadence is fast again right after it.
    paneText = 'idle!';
    vi.advanceTimersByTime(5_000);
    expect(seen).toEqual(['!']);
    const afterOutput = reads();
    vi.advanceTimersByTime(1_000);
    expect(reads() - afterOutput).toBe(2);

    // Input pulls a backed-off poll in to 500 ms.
    vi.advanceTimersByTime(30_000);
    const beforeInput = reads();
    be.write('hi');
    vi.advanceTimersByTime(500);
    expect(reads() - beforeInput).toBe(1);

    be.kill();
  });

  describe('configurable idle poll cap', () => {
    function idleBackend(opts: { idlePollMaxMs?: number } = {}) {
      let paneText = 'idle';
      setHerdrResponses([
        { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
        { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
        { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
        { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(paneText) },
      ]);
      vi.useFakeTimers();
      const be = new HerdrBackend(SESSION, { isReattach: true, ...opts });
      const seen: string[] = [];
      be.onData(d => seen.push(d));
      be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
      const reads = () => mockedExecFileSync.mock.calls.filter(call => (call[1] as string[]).includes('read')).length;
      return { be, seen, reads, setText: (t: string) => { paneText = t; } };
    }

    it('backs off up to the configured cap and still wakes to 500 ms on output and input', () => {
      const { be, seen, reads, setText } = idleBackend({ idlePollMaxMs: 30_000 });
      const start = reads();
      // Six unchanged polls at 500 ms, then 1, 2, 4, 8, 16 s and the 30 s cap.
      vi.advanceTimersByTime(3_000);
      expect(reads() - start).toBe(6);
      vi.advanceTimersByTime(1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 30_000);
      expect(reads() - start).toBe(12);
      vi.advanceTimersByTime(29_999);
      expect(reads() - start).toBe(12);
      vi.advanceTimersByTime(1);
      expect(reads() - start).toBe(13);

      // Output that appears while backed off arrives within one capped
      // interval, and the cadence is fast again right after it.
      setText('idle!');
      vi.advanceTimersByTime(30_000);
      expect(seen).toEqual(['!']);
      const afterOutput = reads();
      vi.advanceTimersByTime(1_000);
      expect(reads() - afterOutput).toBe(2);

      // Back at the cap, input pulls the pending poll in to 500 ms.
      vi.advanceTimersByTime(180_000);
      const beforeInput = reads();
      be.write('hi');
      vi.advanceTimersByTime(500);
      expect(reads() - beforeInput).toBe(1);
      be.kill();
    });

    it.each([
      ['unset', undefined],
      ['below the 500 ms floor', 499],
      ['above the 120 s ceiling', 120_001],
      ['fractional', 1_500.5],
    ])('keeps the 5 s default cap when the configured cap is %s', (_label, idlePollMaxMs) => {
      const { be, reads } = idleBackend(idlePollMaxMs === undefined ? {} : { idlePollMaxMs });
      const start = reads();
      vi.advanceTimersByTime(3_000 + 1_000 + 2_000 + 4_000 + 5_000);
      expect(reads() - start).toBe(10);
      vi.advanceTimersByTime(10_000);
      expect(reads() - start).toBe(12);
      be.kill();
    });

    it('a 500 ms cap disables the backoff', () => {
      const { be, reads } = idleBackend({ idlePollMaxMs: 500 });
      const start = reads();
      vi.advanceTimersByTime(10_000);
      expect(reads() - start).toBe(20);
      be.kill();
    });
  });

  it('onData fresh-spawn baseline: lastText starts empty so listeners see initial output', () => {
    // Counterpart to the reattach test: a fresh spawn keeps lastText='' so
    // listeners attached *before* spawn don't miss output the agent emitted
    // between agent-start and the first poll tick (the herdr-backend's
    // missing-initial-output bug we hit in the e2e run).
    let paneText = '';
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => '' },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => JSON.stringify({ result: { agent: { name: 'botmux', pane_id: '1-1' } } }),
      },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(paneText) },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION);
    const seen: string[] = [];
    be.onData(d => seen.push(d));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    paneText = 'HELLO_HERDR\n';
    vi.advanceTimersByTime(600);
    expect(seen.join('')).toBe('HELLO_HERDR\n');

    be.kill();
  });

  it('onExit fires when the agent disappears from `agent list`', () => {
    let agentAlive = true;
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => agentAlive
          ? AGENT_LIST_REPLY('1-1')
          : JSON.stringify({ result: { agents: [] } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    agentAlive = false;
    vi.advanceTimersByTime(600);
    expect(exits).toEqual([[0, null]]);
    // Not a managed agent this backend owns: its pane is left alone.
    expect(herdrCall('pane', 'close')).toBeUndefined();
  });

  it('closes the pane of an owned managed agent once its CLI exits', () => {
    // The worker drops an exited backend before restarting, so without this
    // every crashed attempt left an empty shell pane behind in the host.
    let agentAlive = true;
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => agentAlive
          ? AGENT_LIST_REPLY('1-1')
          : JSON.stringify({ result: { agents: [] } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, {
      isReattach: true, agentName: 'botmux', ownsSession: false, ownsAgent: true,
    });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(herdrCall('pane', 'close')).toBeUndefined();

    agentAlive = false;
    vi.advanceTimersByTime(600);
    expect(exits).toEqual([[0, null]]);
    expect(herdrCall('pane', 'close')).toEqual(['--session', SESSION, 'pane', 'close', '1-1']);
    expect(herdrCall('session', 'stop')).toBeUndefined();
  });

  it('agent list probe failures do NOT report an exit while the herdr session still exists', () => {
    // A busy shared herdr server (several daemons polling in bursts) can fail
    // `agent list` a few polls in a row; that says nothing about the CLI
    // process. Reporting an exit on probe failures alone killed healthy
    // first-turn launches right after spawn (the spawn's own detection/rename
    // `agent list` calls contend with the very first polls).
    let listBroken = false;
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (listBroken) throw new Error('agent_list_failed');
          return AGENT_LIST_REPLY('1-1');
        },
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    listBroken = true;
    vi.advanceTimersByTime(20_000);
    expect(exits).toEqual([]);
    be.kill();
  });

  it('agent list probe failures DO report an exit once the herdr session itself is gone', () => {
    let listBroken = false;
    let sessionGone = false;
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => (sessionGone ? EMPTY_SESSIONS_REPLY : EXISTING_SESSION_REPLY) },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (listBroken) throw new Error('agent_list_failed');
          return AGENT_LIST_REPLY('1-1');
        },
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    listBroken = true;
    // First threshold (t≈1.5s) probes immediately → session still exists →
    // keep-alive, and arms the SESSION_PROBE_CONFIRM_MIN_INTERVAL_MS backoff.
    vi.advanceTimersByTime(3_000);
    expect(exits).toEqual([]);
    sessionGone = true;
    // Next confirmation is only due at t≈6.5s; the threshold crossing at
    // t≈7.5s is the first one allowed through after that — the bounded
    // exit-detection delay the keep-alive trade-off accepts.
    vi.advanceTimersByTime(8_000);
    expect(exits).toEqual([[0, null]]);
  });

  it('agent list AND session list both failing (probe unknown) never reports an exit; recovery reports it via row absence', () => {
    // Total outage: `agent list` fails AND the `session list` confirmation
    // fails, so probeSession() yields 'unknown' — which must NOT be collapsed
    // into 'missing'. The CLI stays alive; once herdr recovers and the agent
    // row is genuinely gone, the ordinary row-absence path reports the exit.
    let listBroken = false;
    let sessionListBroken = false;
    let agentAlive = true;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => {
          if (sessionListBroken) throw new Error('session_list_failed');
          return EXISTING_SESSION_REPLY;
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (listBroken) throw new Error('agent_list_failed');
          return agentAlive ? AGENT_LIST_REPLY('1-1') : JSON.stringify({ result: { agents: [] } });
        },
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    // Both commands down for a long stretch — every confirmation probe comes
    // back unknown, so the keep-alive branch must hold, not exit.
    listBroken = true;
    sessionListBroken = true;
    vi.advanceTimersByTime(20_000);
    expect(exits).toEqual([]);

    // herdr fully recovers AND the agent row really vanished → the first
    // successful `agent list` reports the exit through row absence.
    listBroken = false;
    sessionListBroken = false;
    agentAlive = false;
    vi.advanceTimersByTime(600);
    expect(exits).toEqual([[0, null]]);
    be.kill();
  });

  it('throttles the keep-alive session-list confirmation during sustained agent-list failures', () => {
    // 60 failed polls over 30s → 20 threshold crossings. Without the backoff
    // every crossing fires a `session list` (20 calls) — extra load on the
    // already-struggling shared herdr host. With the 5s confirmation window
    // only the crossings at t≈1.5s/7.5s/13.5s/19.5s/25.5s probe → 5 calls.
    let listBroken = false;
    let sessionListCalls = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => {
          sessionListCalls++;
          return EXISTING_SESSION_REPLY;
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (listBroken) throw new Error('agent_list_failed');
          return AGENT_LIST_REPLY('1-1');
        },
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    const spawnPhaseSessionLists = sessionListCalls;

    listBroken = true;
    vi.advanceTimersByTime(30_000);
    const confirmations = sessionListCalls - spawnPhaseSessionLists;
    expect(confirmations).toBe(5);
    expect(exits).toEqual([]);
    be.kill();
  });

  it('onExit fires when the agent stays in list with running:false (v0.6.6 tombstone)', () => {
    // herdr v0.6.6+ does NOT drop exited agents from `agent list` — they
    // stick around with running:false / status:"exited". Without this
    // detection the worker never sees the CLI exit → claude_exit never
    // fires → session hangs (the bug deepcoldy reported in PR #81).
    let agentRunning = true;
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => agentRunning
          ? AGENT_LIST_REPLY('1-1')
          : JSON.stringify({ result: { agents: [{ name: 'botmux', pane_id: '1-1', running: false, status: 'exited', exit_code: 7 }] } }),
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('') },
    ]);

    vi.useFakeTimers();
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    agentRunning = false;
    vi.advanceTimersByTime(600);
    // exit_code surfaces from the tombstone row so callers can distinguish
    // clean exits from crashes (mirrors the PTY backend's exit code path).
    expect(exits).toEqual([[7, null]]);
  });

  it('status watcher: excludes the current status when re-arming, preventing level-triggered success storms', () => {
    // Capture every fake `wait agent-status` child + its --status arg so the
    // test can drive a specific watcher's exit and verify the cohort
    // behaviour (first-to-fire reads, the rest get SIGTERM'd).
    const waitChildren: Array<{ status: string; child: FakeChild }> = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = makeFakeChild();
      const argv = args as string[];
      if (argv.includes('wait') && argv.includes('agent-status')) {
        const statusIdx = argv.indexOf('--status');
        waitChildren.push({ status: argv[statusIdx + 1]!, child });
      }
      return child;
    }) as any);

    let paneText = 'baseline';
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(paneText) },
    ]);

    // Reattach so the baseline is captured at spawn — keeps the assertion
    // focused on "watcher exit triggers delta", not on the initial screen.
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const seen: string[] = [];
    be.onData(d => seen.push(d));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    // The initial cohort also watches `working`: after a settled state fires,
    // observing the next working transition is what makes that settled state
    // eligible again for the following turn.
    const cohort = waitChildren.slice();
    expect(cohort.map(w => w.status).sort()).toEqual(['blocked', 'done', 'idle', 'working']);

    // Simulate the agent transitioning to `done` mid-turn — that watcher wins.
    paneText = 'baseline result';
    const doneWatcher = cohort.find(w => w.status === 'done')!;
    doneWatcher.child.emit('exit', 0, null);

    // The win triggered a read+emit.
    expect(seen).toEqual([' result']);

    // The losing siblings got killed and a fresh cohort got armed. Crucially,
    // `done` is excluded while it remains the current status: Herdr's wait is
    // level-triggered, so immediately watching `done` again would return code
    // 0 in ~20ms forever and saturate the API socket.
    for (const w of cohort) {
      if (w !== doneWatcher) expect(w.child.killed).toBe(true);
    }
    const nextCohort = waitChildren.slice(cohort.length);
    expect(nextCohort.map(w => w.status).sort()).toEqual(['blocked', 'idle', 'working']);

    // Once the agent starts the next turn, `working` becomes current and
    // `done` is armed again for that turn's completion.
    nextCohort.find(w => w.status === 'working')!.child.emit('exit', 0, null);
    const thirdCohort = waitChildren.slice(cohort.length + nextCohort.length);
    expect(thirdCohort.map(w => w.status).sort()).toEqual(['blocked', 'done', 'idle']);

    be.kill();
    // kill() tears down the live cohort.
    for (const w of thirdCohort) expect(w.child.killed).toBe(true);
  });

  // Herdr 0.9 dropped `wait agent-status`; `agent wait --until …` replaces it.
  const AGENT_WAIT_HELP = 'Usage: herdr agent wait <TARGET> [OPTIONS]\n      --until <STATUS>\n      --timeout <MS>\n';
  class FakeAgentWait extends FakeChild {
    readonly stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    finish(code: number, status?: string): void {
      if (status) this.stdout.emit('data', JSON.stringify({ result: { agent: { agent_status: status } } }));
      this.emit('close', code, null);
    }
  }
  function captureAgentWaits(): Array<{ until: string[]; child: FakeAgentWait }> {
    const waits: Array<{ until: string[]; child: FakeAgentWait }> = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const argv = args as string[];
      if (argv.includes('agent') && argv.includes('wait')) {
        const child = new FakeAgentWait();
        waits.push({ until: argv.flatMap((arg, i) => argv[i - 1] === '--until' ? [arg] : []).sort(), child });
        return child;
      }
      if (argv.includes('agent-status')) throw new Error('legacy `wait agent-status` must not be used when `agent wait` exists');
      return makeFakeChild();
    }) as any);
    return waits;
  }

  it('status watcher (agent wait): one child watches every other status and re-arms without the matched one', () => {
    const waits = captureAgentWaits();
    let paneText = 'baseline';
    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(paneText) },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const seen: string[] = [];
    const statuses: string[] = [];
    be.onData(d => seen.push(d));
    be.onAgentStatus(status => statuses.push(status));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    expect(waits.map(w => w.until)).toEqual([['blocked', 'done', 'idle', 'working']]);

    paneText = 'baseline result';
    waits[0]!.child.finish(0, 'done');
    expect(seen).toEqual([' result']);
    expect(statuses).toEqual(['done']);
    expect(waits.map(w => w.until)).toEqual([
      ['blocked', 'done', 'idle', 'working'],
      ['blocked', 'idle', 'working'],
    ]);

    waits[1]!.child.finish(0, 'working');
    expect(statuses).toEqual(['done', 'working']);
    expect(waits[2]!.until).toEqual(['blocked', 'done', 'idle']);

    be.kill();
    expect(waits[2]!.child.killed).toBe(true);
  });

  it('status watcher (agent wait): a wait that resolves because the CLI died reports the exit, not idle', () => {
    // Herdr resolves the wait with the dead CLI's last idle/done state before
    // dropping its row. Announcing idle would release queued Lark input into
    // the bare shell left in the pane.
    const waits = captureAgentWaits();
    let agentGone = false;
    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => agentGone ? JSON.stringify({ result: { agents: [] } }) : AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('x') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const statuses: string[] = [];
    const exits: Array<[number | null, string | null]> = [];
    be.onAgentStatus(status => statuses.push(status));
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    agentGone = true;
    waits[0]!.child.finish(0, 'idle');
    expect(statuses).toEqual([]);
    expect(exits).toEqual([[0, null]]);
    expect(waits).toHaveLength(1);
    be.kill();
  });

  describe('idle agent-list skip while an agent wait watcher is live', () => {
    function idleWatchedBackend(extraOpts: Record<string, unknown> = {}) {
      vi.useFakeTimers();
      const waits = captureAgentWaits();
      const state = { paneText: 'idle', agentGone: false, failListOnce: false };
      setHerdrResponses([
        { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
        { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
        { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
        {
          match: a => a.includes('agent') && a.includes('list'),
          reply: () => {
            if (state.failListOnce) {
              state.failListOnce = false;
              throw new Error('injected agent list failure');
            }
            return state.agentGone ? JSON.stringify({ result: { agents: [] } }) : AGENT_LIST_REPLY('1-1');
          },
        },
        { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY(state.paneText) },
      ]);
      const be = new HerdrBackend(SESSION, { isReattach: true, ...extraOpts });
      const seen: string[] = [];
      const exits: Array<[number | null, string | null]> = [];
      be.onData(d => seen.push(d));
      be.onExit((code, signal) => exits.push([code, signal]));
      be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
      const count = (pred: (args: string[]) => boolean) =>
        mockedExecFileSync.mock.calls.filter(call => pred(call[1] as string[])).length;
      const lists = () => count(a => a.includes('agent') && a.includes('list'));
      const reads = () => count(a => a.includes('agent') && a.includes('read'));
      /** Advance like a real Herdr: the live wait times out every 30 s and re-arms. */
      const advanceWithRearm = (ms: number) => {
        for (let left = ms; left > 0; left -= 30_000) {
          vi.advanceTimersByTime(Math.min(30_000, left));
          if (left >= 30_000) waits[waits.length - 1]!.child.finish(1);
        }
      };
      return { be, waits, state, seen, exits, lists, reads, advanceWithRearm };
    }

    it('lists at most about once a minute once fully backed off at the default cap', () => {
      const { be, lists, reads, advanceWithRearm } = idleWatchedBackend();
      advanceWithRearm(60_000); // well past the 15 s it takes to reach the 5 s cap
      const lists0 = lists();
      const reads0 = reads();
      advanceWithRearm(120_000);
      // 24 polls at the 5 s cap (plus the read each 30 s watcher re-arm does),
      // but only the bounded once-a-minute re-confirmations list.
      expect(reads() - reads0).toBe(24 + 4);
      expect(lists() - lists0).toBe(2);
      be.kill();
    });

    it('lists every poll while not backed off, and again after new output', () => {
      const { be, state, seen, lists, advanceWithRearm } = idleWatchedBackend();
      const start = lists();
      vi.advanceTimersByTime(3_000); // six fast polls, none skipped
      expect(lists() - start).toBe(6);
      advanceWithRearm(60_000);
      state.paneText = 'idle!';
      for (let i = 0; i < 50 && seen.length === 0; i++) vi.advanceTimersByTime(100);
      expect(seen).toEqual(['!']);
      const afterOutput = lists();
      vi.advanceTimersByTime(1_000);
      expect(lists() - afterOutput).toBe(2);
      be.kill();
    });

    it('does not skip the list before the configured cap is reached', () => {
      // Merge adaptation: the skip gate must compare against the bot's
      // idlePollMaxMs, not the old hard-coded 5 s constant. With a 30 s cap the
      // delay is 8 s at the t=18 s poll, so the gate is still false there; a
      // hard-coded 5 s comparison would already skip that poll.
      const { be, lists } = idleWatchedBackend({ idlePollMaxMs: 30_000 });
      const start = lists();
      vi.advanceTimersByTime(20_000);
      // Six polls at 500 ms, then the 1/2/4/8 s backoff steps (t=4/6/10/18 s).
      expect(lists() - start).toBe(10);
      be.kill();
    });

    it('a CLI that dies while lists are skipped is still reported through the watcher at once', () => {
      const { be, waits, state, exits, advanceWithRearm } = idleWatchedBackend();
      advanceWithRearm(120_000);
      state.agentGone = true;
      waits[waits.length - 1]!.child.finish(0, 'idle');
      expect(exits).toEqual([[0, null]]);
      be.kill();
    });

    it('a skipped poll that sees a changed screen runs agent list before emitting it', () => {
      const { be, state, seen, exits, advanceWithRearm } = idleWatchedBackend();
      advanceWithRearm(60_000);
      state.agentGone = true;
      state.paneText = 'idle\n$ ';
      vi.advanceTimersByTime(5_000);
      expect(exits).toEqual([[0, null]]);
      expect(seen).toEqual([]);
      be.kill();
    });

    it('stops skipping when the watcher has not re-armed within a wait timeout, so the poll catches the exit', () => {
      const { be, state, exits, lists } = idleWatchedBackend();
      // No re-arm: the single wait child looks alive but is stuck.
      vi.advanceTimersByTime(50_000);
      const before = lists();
      vi.advanceTimersByTime(10_000);
      expect(lists() - before).toBe(2);
      state.agentGone = true;
      vi.advanceTimersByTime(5_000);
      expect(exits).toEqual([[0, null]]);
      be.kill();
    });

    it('never skips without agent wait support', () => {
      vi.useFakeTimers();
      setHerdrResponses([
        { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
        { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
        { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
        { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('idle') },
      ]);
      const be = new HerdrBackend(SESSION, { isReattach: true });
      be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
      vi.advanceTimersByTime(60_000);
      const lists = () => mockedExecFileSync.mock.calls.filter(call => {
        const a = call[1] as string[];
        return a.includes('agent') && a.includes('list');
      }).length;
      const before = lists();
      vi.advanceTimersByTime(60_000);
      expect(lists() - before).toBe(12);
      be.kill();
    });

    it('still lists every poll during the doubling ramp before the 5s cap', () => {
      const { be, lists } = idleWatchedBackend();
      const start = lists();
      // Six 500 ms polls, then the 7th runs at a 1 s delay (cap not reached).
      vi.advanceTimersByTime(4_500);
      expect(lists() - start).toBe(7);
      be.kill();
    });

    it('retries agent list after a failure even when the skip window would apply', () => {
      const { be, state, lists } = idleWatchedBackend();
      // Reach the fully backed-off skip state (~15 s; no watcher re-arm needed).
      vi.advanceTimersByTime(15_000);
      // A changed screen forces a list; make that list fail once.
      state.paneText = 'idle-changed';
      state.failListOnce = true;
      vi.advanceTimersByTime(5_000);
      // The failed probe leaves lastText unchanged; the screen is idle again.
      state.paneText = 'idle';
      const retryBefore = lists();
      vi.advanceTimersByTime(5_000);
      // The uncleared failure count forbids skipping: the next poll re-probes.
      expect(lists() - retryBefore).toBe(1);
      be.kill();
    });

    it('never skips for an adopted external pane even at full backoff', () => {
      const { be, lists, advanceWithRearm } = idleWatchedBackend({
        externalTarget: { sessionName: SESSION, target: '1-1', paneId: '1-1' },
      });
      advanceWithRearm(60_000);
      const before = lists();
      advanceWithRearm(60_000);
      expect(lists() - before).toBe(12);
      be.kill();
    });
  });

  it('status watcher (agent wait): an unconfirmed status is re-checked instead of announced', () => {
    vi.useFakeTimers();
    const waits = captureAgentWaits();
    let listFails = true;
    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => { if (listFails) throw new Error('busy'); return AGENT_LIST_REPLY('1-1'); },
      },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('x') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const statuses: string[] = [];
    be.onAgentStatus(status => statuses.push(status));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    waits[0]!.child.finish(0, 'idle');
    expect(statuses).toEqual([]);
    expect(waits).toHaveLength(1);

    // The previous status is re-armed, so Herdr returns idle again for a second check.
    listFails = false;
    vi.advanceTimersByTime(500);
    expect(waits.map(w => w.until)).toEqual([
      ['blocked', 'done', 'idle', 'working'],
      ['blocked', 'done', 'idle', 'working'],
    ]);
    waits[1]!.child.finish(0, 'idle');
    expect(statuses).toEqual(['idle']);
    expect(waits[2]!.until).toEqual(['blocked', 'done', 'working']);
    be.kill();
  });

  it('status watcher (agent wait): a timed-out or failed wait reports no status; a vanished agent emits onExit', () => {
    const waits = captureAgentWaits();
    let agentGone = false;
    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => agentGone ? JSON.stringify({ result: { agents: [] } }) : AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('x') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    const statuses: string[] = [];
    const exits: Array<[number | null, string | null]> = [];
    be.onAgentStatus(status => statuses.push(status));
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    agentGone = true;
    waits[0]!.child.finish(1);
    expect(statuses).toEqual([]);
    expect(exits).toEqual([[0, null]]);
    expect(waits).toHaveLength(1);
    be.kill();
  });

  it('status watcher: instant non-zero exit on a vanished agent emits onExit and does NOT re-arm (storm guard)', () => {
    // Regression for the re-arm storm: on herdr v0.6.6 a `herdr wait
    // agent-status` against a dead pane returns code 1 IMMEDIATELY. The old
    // code re-armed synchronously on any non-0 code → a tight spawn loop that
    // starved the poll timer and the session hung. The fix: an instant
    // non-zero return triggers a liveness check; a vanished agent (empty
    // `agent list`) emits onExit instead of re-arming.
    const waitChildren: Array<{ status: string; child: FakeChild }> = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = makeFakeChild();
      const argv = args as string[];
      if (argv.includes('wait') && argv.includes('agent-status')) {
        const statusIdx = argv.indexOf('--status');
        waitChildren.push({ status: argv[statusIdx + 1]!, child });
      }
      return child;
    }) as any);

    // Agent present at spawn, then GONE (empty list) once it has exited.
    let agentGone = false;
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => agentGone ? JSON.stringify({ result: { agents: [] } }) : AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read') && (a.includes('agent') || a.includes('pane')), reply: () => PANE_READ_REPLY('x') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    const exits: Array<[number | null, string | null]> = [];
    be.onExit((code, signal) => exits.push([code, signal]));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    const cohort = waitChildren.slice();
    expect(cohort.length).toBe(4);

    // The agent has now exited; the next `wait` returns code 1 instantly.
    agentGone = true;
    cohort.find(w => w.status === 'done')!.child.emit('exit', 1, null);

    // onExit fired (storm guard saw the empty agent list)...
    expect(exits.length).toBe(1);
    // ...and NO fresh cohort was armed synchronously (the bug spun new ones).
    const nextCohort = waitChildren.slice(cohort.length);
    expect(nextCohort.length).toBe(0);

    be.kill();
  });
});


describe('HERDR CLI process identity', () => {
  function startWrapperRetry(be: HerdrBackend, deps: {
    findRealPid: (launcherPid: number) => number | null;
    applyRealPid: (realPid: number) => unknown;
    baseline?: { launcherPid: number; stablePanePid: number | null };
    intervalMs?: number;
    maxAttempts?: number;
    maxElapsedMs?: number;
  }) {
    const baseline = deps.baseline ?? { launcherPid: 100, stablePanePid: be.getStablePanePid() };
    expect(baseline.stablePanePid).toBe(100);
    let now = 0;
    const queue: Array<{ fn: () => void; at: number }> = [];
    scheduleWrapperRealCliPid(baseline.launcherPid, {
      findRealPid: deps.findRealPid,
      getBackend: () => be,
      getChildPid: () => be.getStablePanePid() === baseline.stablePanePid ? baseline.launcherPid : null,
      applyRealPid: deps.applyRealPid,
      schedule: (fn, ms) => { queue.push({ fn, at: now + ms }); },
      intervalMs: deps.intervalMs,
      maxAttempts: deps.maxAttempts,
      maxElapsedMs: deps.maxElapsedMs,
      now: () => now,
    });
    return {
      runAll(maxTicks = 100) {
        let ticks = 0;
        while (queue.length > 0) {
          if (++ticks > maxTicks) throw new Error('wrapper retry did not become quiescent');
          queue.sort((a, b) => a.at - b.at);
          const next = queue.shift()!;
          now = next.at;
          next.fn();
        }
      },
      advance(ms: number) { now += ms; },
      elapsed: () => now,
      pending: () => queue.length,
    };
  }

  it.each(['claude', 'codex'])('resolves %s in an existing pane and retries missing/ambiguous results', cli => {
    let processes: any[] = [];
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => JSON.stringify({
      result: { process_info: { shell_pid: 10, foreground_processes: processes } },
    }) }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: cli });
    expect(be.getChildPid()).toBeNull();
    processes = [{ pid: 20, argv: ['/bin/helper', cli] }, { pid: 21, argv: ['/bin/' + cli] }, { pid: 22, argv0: cli }];
    expect(be.getChildPid()).toBeNull();
    processes = [{ pid: 10, argv0: cli }, { pid: 21, argv: ['/bin/' + cli] }, { pid: 20, argv: ['/bin/helper', cli] }];
    expect(be.getChildPid()).toBe(21);
    expect(herdrCall('process-info')).toEqual(['--session', SESSION, 'pane', 'process-info', '--pane', 'exact-pane']);
    be.kill();
  });
  it('re-reads foreground launch identity independently of cliPid rewrites', () => {
    let processes: any[] = [];
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => JSON.stringify({
      result: { process_info: { shell_pid: 10, foreground_processes: processes } },
    }) }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    expect(be.getChildPid()).toBeNull();
    processes = [{ pid: 21, argv: ['/bin/claude'] }];
    expect(be.getChildPid()).toBe(21);
    expect(be.getStablePanePid()).toBe(21);
    be.cliPid = 22;
    processes = [{ pid: 30, argv: ['/bin/claude'] }];
    expect(be.getChildPid()).toBe(22);
    expect(be.getStablePanePid()).toBe(30);
    processes = [];
    expect(be.getStablePanePid()).toBeNull();
    processes = [{ pid: 30, argv: ['/bin/claude'] }];
    expect(be.getStablePanePid()).toBe(30);
    be.kill();
  });

  it('keeps wrapper retries alive through one post-baseline process-info failure and resumes after recovery', () => {
    let failNextProbe = false;
    let probeDown = false;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => {
      if (failNextProbe) {
        failNextProbe = false;
        probeDown = true;
        throw new Error('temporary process-info failure');
      }
      probeDown = false;
      return JSON.stringify({
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 100, argv0: 'claude' }] } },
      });
    } }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    const publications: number[] = [];
    const discoveriesWhileProbeUp: boolean[] = [];
    let firstPublication = true;
    const retry = startWrapperRetry(be, {
      findRealPid: () => {
        discoveriesWhileProbeUp.push(!probeDown);
        return probeDown ? null : 200;
      },
      applyRealPid: (pid) => {
        publications.push(pid);
        if (firstPublication) {
          firstPublication = false;
          failNextProbe = true;
          return false;
        }
        return true;
      },
    });

    retry.runAll();

    expect(discoveriesWhileProbeUp).toEqual([true, false, true]);
    expect(publications).toEqual([200, 200]);
    expect(retry.pending()).toBe(0);
    expect(be.getStablePanePid()).toBe(100);
    be.kill();
  });

  it('seeds the frozen identity from getChildPid before baseline capture and three down ticks', () => {
    let probes = 0;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => {
      probes++;
      // Probe 1 is the production getChildPid() success. Probe 2 is the stable
      // baseline capture; probes 3-5 are three consecutive down retry ticks.
      if (probes >= 2 && probes <= 5) throw new Error('temporary process-info outage');
      return JSON.stringify({
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 100, argv0: 'claude' }] } },
      });
    } }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    const launcherPid = be.getChildPid();
    expect(launcherPid).toBe(100);
    const stablePanePid = be.getStablePanePid() ?? launcherPid;
    expect(stablePanePid).toBe(100);
    let discoveries = 0;
    const publications: number[] = [];
    const retry = startWrapperRetry(be, {
      baseline: { launcherPid: launcherPid!, stablePanePid },
      maxElapsedMs: 6_000,
      findRealPid: () => { discoveries++; return probes >= 6 ? 200 : null; },
      applyRealPid: (pid) => { publications.push(pid); return true; },
    });

    retry.runAll();

    expect(probes).toBe(6);
    expect(discoveries).toBe(4);
    expect(publications).toEqual([200]);
    expect(retry.pending()).toBe(0);
    be.kill();
  });

  it('keeps sustained process-info failures inside the scheduler budget without leaving a retry behind', () => {
    let probeDown = false;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => {
      if (probeDown) throw new Error('process-info unavailable');
      return JSON.stringify({
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 100, argv0: 'claude' }] } },
      });
    } }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    let discoveries = 0;
    const publications: number[] = [];
    const maxAttempts = 3;
    const retry = startWrapperRetry(be, {
      findRealPid: () => { discoveries++; return null; },
      applyRealPid: (pid) => { publications.push(pid); },
      maxAttempts,
    });
    probeDown = true;

    retry.runAll();

    expect(discoveries).toBe(maxAttempts);
    expect(publications).toEqual([]);
    expect(retry.pending()).toBe(0);
    be.kill();
  });

  it('counts synchronous process-info timeouts toward the opt-in wall-clock budget', () => {
    const intervalMs = 200;
    const probeTimeoutMs = 5_000;
    const maxElapsedMs = 6_000;
    const maxAttempts = 30;
    let probeDown = false;
    let downProbes = 0;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => {
      if (probeDown) {
        downProbes++;
        retry.advance(probeTimeoutMs);
        throw new Error('simulated process-info timeout');
      }
      return JSON.stringify({
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 100, argv0: 'claude' }] } },
      });
    } }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    let discoveries = 0;
    const publications: number[] = [];
    const retry = startWrapperRetry(be, {
      findRealPid: () => { discoveries++; return null; },
      applyRealPid: (pid) => { publications.push(pid); },
      intervalMs,
      maxAttempts,
      maxElapsedMs,
    });
    probeDown = true;

    retry.runAll();

    // The first down tick finishes inside the budget; the second starts inside
    // it but returns past the deadline, so no discovery or third tick follows.
    expect(downProbes).toBe(2);
    expect(discoveries).toBe(1);
    expect(retry.elapsed()).toBe(2 * intervalMs + 2 * probeTimeoutMs);
    expect(publications).toEqual([]);
    expect(retry.pending()).toBe(0);
    be.kill();
  });

  it('stops wrapper retries when an answered probe reports a replacement foreground CLI', () => {
    let foregroundPid = 100;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => JSON.stringify({
      result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: foregroundPid, argv0: 'claude' }] } },
    }) }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    const publications: number[] = [];
    const retry = startWrapperRetry(be, {
      findRealPid: () => 200,
      applyRealPid: (pid) => {
        publications.push(pid);
        foregroundPid = 300;
        return false;
      },
    });

    retry.runAll();

    expect(publications).toEqual([200]);
    expect(retry.pending()).toBe(0);
    expect(be.getStablePanePid()).toBe(300);
    be.kill();
  });

  it('clears the frozen identity when an answered probe has no unique foreground CLI', () => {
    let processes: any[] = [{ pid: 100, argv0: 'claude' }];
    let probeDown = false;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => {
      if (probeDown) throw new Error('process-info unavailable');
      return JSON.stringify({ result: { process_info: { shell_pid: 10, foreground_processes: processes } } });
    } }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    expect(be.getStablePanePid()).toBe(100);

    processes = [];
    expect(be.getStablePanePid()).toBeNull();
    probeDown = true;
    expect(be.getStablePanePid()).toBeNull();
    be.kill();
  });

  it('returns null for the authoritative exited state even while process-info is unavailable', () => {
    let probeDown = false;
    setHerdrResponses([{ match: a => a.includes('process-info'), reply: () => {
      if (probeDown) throw new Error('process-info unavailable');
      return JSON.stringify({
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 100, argv0: 'claude' }] } },
      });
    } }]);
    const be = new HerdrBackend(SESSION);
    Object.assign(be, { paneId: 'exact-pane', cliExecutable: 'claude' });
    expect(be.getStablePanePid()).toBe(100);
    probeDown = true;
    expect(be.getStablePanePid()).toBe(100);

    be.kill();
    expect(be.getStablePanePid()).toBeNull();
  });
});


describe('HERDR spawn publishes a usable CLI PID', () => {
  it.each(['claude', 'codex'])('resolves freshly launched %s', cli => {
    setManagedLaunchResponses(cli, [{ match: a => a.includes('process-info'), reply: () => JSON.stringify({
      result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 21, argv: ['/native/' + cli] }] } },
    }) }]);
    const be = new HerdrBackend(SESSION);
    try {
      be.spawn('/native/' + cli, [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(be.getChildPid()).toBe(21);
    } finally { be.kill(); }
  });
  it('resolves the real CLI launched through a wrapper cliBin (claude-botmux execs claude)', () => {
    setManagedLaunchResponses('claude', [{ match: a => a.includes('process-info'), reply: () => JSON.stringify({
      result: { process_info: { shell_pid: 10, foreground_processes: [
        { pid: 20, argv: ['/bin/helper', 'claude'] },
        { pid: 21, argv: ['/usr/local/bin/claude', '--session-id', 'sid-1'] },
      ] } },
    }) }]);
    const be = new HerdrBackend(SESSION);
    try {
      const wrapper = '/home/test/.claude/bin/claude-botmux';
      be.spawn(wrapper, ['--session-id', 'sid-1'], { cwd: '/tmp', cols: 80, rows: 24, env: {}, cliBin: wrapper });
      expect(be.getChildPid()).toBe(21);
    } finally { be.kill(); }
  });
  it('prefers a foreground process named after the wrapper, as before', () => {
    setManagedLaunchResponses('claude', [{ match: a => a.includes('process-info'), reply: () => JSON.stringify({
      result: { process_info: { shell_pid: 10, foreground_processes: [
        { pid: 20, argv: ['/home/test/.claude/bin/claude-botmux'] },
        { pid: 21, argv: ['/usr/local/bin/claude'] },
      ] } },
    }) }]);
    const be = new HerdrBackend(SESSION);
    try {
      const wrapper = '/home/test/.claude/bin/claude-botmux';
      be.spawn(wrapper, [], { cwd: '/tmp', cols: 80, rows: 24, env: {}, cliBin: wrapper });
      expect(be.getChildPid()).toBe(20);
    } finally { be.kill(); }
  });
  it.each(['claude', 'codex'])('resolves reattached %s', cli => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('existing-pane') },
      { match: a => a.includes('process-info'), reply: () => JSON.stringify({
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 21, argv0: cli }] } },
      }) },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    try {
      be.spawn(cli, [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(be.getChildPid()).toBe(21);
    } finally { be.kill(); }
  });
});

describe('Herdr placement and wrapper resolution', () => {
  const WORKSPACE_LIST_REPLY = JSON.stringify({
    result: {
      workspaces: [
        { workspace_id: 'ws-main', label: '~', focused: true },
      ],
    },
  });

  const TAB_LIST_REPLY = JSON.stringify({
    result: {
      tabs: [
        { tab_id: 't-sec', workspace_id: 'ws-main', label: '1 秘书', focused: false },
        { tab_id: 't-urg', workspace_id: 'ws-main', label: '2 紧急重要', focused: false },
        { tab_id: 't-oth', workspace_id: 'ws-main', label: '3 其他', focused: true },
      ],
    },
  });

  const PANE_LIST_REPLY = JSON.stringify({
    result: {
      panes: [
        { pane_id: 'p-1', tab_id: 't-oth', focused: true },
      ],
    },
  });

  it('recognizes wrapper script filenames like claude-botmux as claude', () => {
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(MANAGED_PANE) },
    ]);
    const be = new HerdrBackend(SESSION);
    try {
      expect(() => {
        be.spawn('/usr/local/bin/claude-botmux', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      }).not.toThrow();
    } finally {
      be.kill();
    }
  });

  it('recognizes unknown wrapper when cliId is provided in spawn options', () => {
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(MANAGED_PANE) },
    ]);
    const be = new HerdrBackend(SESSION);
    try {
      expect(() => {
        be.spawn('/opt/custom/my-launcher.sh', [], { cwd: '/tmp', cols: 80, rows: 24, env: {}, cliId: 'claude' });
      }).not.toThrow();
    } finally {
      be.kill();
    }
  });

  it('places pane in dedicated tab when placement is tab', () => {
    let tabCreated = false;
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => WORKSPACE_LIST_REPLY },
      {
        match: a => a.includes('tab') && a.includes('create'),
        reply: () => {
          tabCreated = true;
          return JSON.stringify({ result: { tab: { tab_id: 't-new' }, root_pane: { pane_id: MANAGED_PANE } } });
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(MANAGED_PANE) },
    ]);

    const be = new HerdrBackend(SESSION, {
      herdrConfig: { placement: 'tab' },
    });
    try {
      be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(tabCreated).toBe(true);
      expect(herdrCall('tab', 'create')).toBeDefined();
    } finally {
      be.kill();
    }
  });

  it('splits pane inside matching tab when placement is split', () => {
    let paneSplit = false;
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => WORKSPACE_LIST_REPLY },
      { match: a => a.includes('tab') && a.includes('list'), reply: () => TAB_LIST_REPLY },
      { match: a => a.includes('pane') && a.includes('list'), reply: () => PANE_LIST_REPLY },
      {
        match: a => a.includes('pane') && a.includes('split'),
        reply: () => {
          paneSplit = true;
          return JSON.stringify({ result: { pane: { pane_id: MANAGED_PANE, tab_id: 't-oth' } } });
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(MANAGED_PANE) },
    ]);

    const be = new HerdrBackend(SESSION, {
      herdrConfig: { placement: 'split', tab: '3 其他', splitDirection: 'right' },
    });
    try {
      be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(paneSplit).toBe(true);
      const splitCall = herdrCall('pane', 'split');
      expect(splitCall).toBeDefined();
      expect(splitCall).toContain('p-1');
      expect(splitCall).toContain('right');
    } finally {
      be.kill();
    }
  });

  it('auto-creates tab when matching tab does not exist in split mode', () => {
    let tabCreated = false;
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => WORKSPACE_LIST_REPLY },
      { match: a => a.includes('tab') && a.includes('list'), reply: () => TAB_LIST_REPLY },
      {
        match: a => a.includes('tab') && a.includes('create'),
        reply: () => {
          tabCreated = true;
          return JSON.stringify({ result: { tab: { tab_id: 't-auto' }, root_pane: { pane_id: MANAGED_PANE } } });
        },
      },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY(MANAGED_PANE) },
    ]);

    const be = new HerdrBackend(SESSION, {
      herdrConfig: { placement: 'split', tab: '9 暂无', splitDirection: 'right' },
    });
    try {
      be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(tabCreated).toBe(true);
      const call = herdrCall('tab', 'create');
      expect(call).toBeDefined();
      expect(call).toContain('9 暂无');
    } finally {
      be.kill();
    }
  });

  it.each([
    { list: 'workspace', failure: 'command' },
    { list: 'tab', failure: 'command' },
    { list: 'pane', failure: 'command' },
    { list: 'workspace', failure: 'shape' },
    { list: 'tab', failure: 'shape' },
    { list: 'pane', failure: 'shape' },
  ])('fails closed when the $list list fails ($failure), creating nothing in the session', ({ list, failure }) => {
    const replies: Record<string, string> = {
      workspace: WORKSPACE_LIST_REPLY,
      tab: TAB_LIST_REPLY,
      pane: PANE_LIST_REPLY,
    };
    setManagedLaunchResponses('claude', ['workspace', 'tab', 'pane'].map(kind => ({
      match: (a: string[]) => a.includes(kind) && a.includes('list'),
      reply: () => {
        if (kind !== list) return replies[kind];
        if (failure === 'shape') return JSON.stringify({ result: {} });
        throw Object.assign(new Error('Command failed: herdr'), { status: 1, stdout: '', stderr: 'socket busy' });
      },
    })));
    const be = new HerdrBackend(SESSION, {
      herdrConfig: { placement: 'split', tab: '3 其他' },
    });
    try {
      expect(() => be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} }))
        .toThrow(`herdr ${list} list in ${SESSION} failed`);
      expect(herdrCall('workspace', 'create')).toBeUndefined();
      expect(herdrCall('tab', 'create')).toBeUndefined();
      expect(herdrCall('pane', 'split')).toBeUndefined();
      expect(herdrCall('pane', 'run')).toBeUndefined();
    } finally {
      be.kill();
    }
  });

  it('creates a workspace only when the session has none, named after the target', () => {
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => JSON.stringify({ result: { workspaces: [] } }) },
      {
        match: a => a.includes('tab') && a.includes('create'),
        reply: () => JSON.stringify({ result: { tab: { tab_id: 't-new' }, root_pane: { pane_id: MANAGED_PANE } } }),
      },
    ]);
    const be = new HerdrBackend(SESSION, {
      herdrConfig: { placement: 'tab', workspace: 'dev' },
    });
    try {
      be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(herdrCall('workspace', 'create')).toEqual([
        '--session', SESSION, 'workspace', 'create', '--label', 'dev', '--no-focus',
      ]);
      expect(herdrCall('tab', 'create')).toContain(MANAGED_WORKSPACE);
    } finally {
      be.kill();
    }
  });

  it.each([
    { target: '3', expected: 't-oth' },
    { target: 't-oth', expected: 't-oth' },
    { target: '30 归档', expected: 't-arc' },
    { target: '归档', expected: 't-arc' },
  ])('matches tab target "$target" to $expected, preferring the label\'s first word over a longer prefix', ({ target, expected }) => {
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => WORKSPACE_LIST_REPLY },
      {
        match: a => a.includes('tab') && a.includes('list'),
        reply: () => JSON.stringify({ result: { tabs: [
          // Listed first on purpose: a plain prefix match would pick it for "3".
          { tab_id: 't-arc', workspace_id: 'ws-main', label: '30 归档' },
          { tab_id: 't-oth', workspace_id: 'ws-main', label: '3 其他' },
        ] } }),
      },
      {
        match: a => a.includes('pane') && a.includes('list'),
        reply: () => JSON.stringify({ result: { panes: [
          { pane_id: 'p-arc', tab_id: 't-arc' },
          { pane_id: 'p-oth', tab_id: 't-oth' },
        ] } }),
      },
      {
        match: a => a.includes('pane') && a.includes('split'),
        reply: () => JSON.stringify({ result: { pane: { pane_id: MANAGED_PANE } } }),
      },
    ]);
    const be = new HerdrBackend(SESSION, { herdrConfig: { placement: 'split', tab: target } });
    try {
      be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
      expect(herdrCall('pane', 'split')).toContain(expected === 't-oth' ? 'p-oth' : 'p-arc');
    } finally {
      be.kill();
    }
  });

  it('closes the tab it created and its pane when the launch fails, leaving the workspace alone', () => {
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => WORKSPACE_LIST_REPLY },
      { match: a => a.includes('tab') && a.includes('list'), reply: () => TAB_LIST_REPLY },
      {
        match: a => a.includes('tab') && a.includes('create'),
        reply: () => JSON.stringify({ result: { tab: { tab_id: 't-auto' }, root_pane: { pane_id: MANAGED_PANE } } }),
      },
      {
        match: a => a.includes('pane') && a.includes('run'),
        reply: () => { throw Object.assign(new Error('Command failed: herdr'), { status: 1, stdout: '', stderr: 'pane gone' }); },
      },
    ]);
    const be = new HerdrBackend(SESSION, { herdrConfig: { placement: 'split', tab: '9 暂无' } });
    try {
      expect(() => be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} })).toThrow('pane gone');
      expect(herdrCall('tab', 'close')).toEqual(['--session', SESSION, 'tab', 'close', 't-auto']);
      expect(herdrCall('pane', 'close')).toEqual(['--session', SESSION, 'pane', 'close', MANAGED_PANE]);
      expect(herdrCall('workspace', 'close')).toBeUndefined();
    } finally {
      be.kill();
    }
  });

  it('closes only its split pane when the launch fails inside an existing tab', () => {
    setManagedLaunchResponses('claude', [
      { match: a => a.includes('workspace') && a.includes('list'), reply: () => WORKSPACE_LIST_REPLY },
      { match: a => a.includes('tab') && a.includes('list'), reply: () => TAB_LIST_REPLY },
      { match: a => a.includes('pane') && a.includes('list'), reply: () => PANE_LIST_REPLY },
      {
        match: a => a.includes('pane') && a.includes('split'),
        reply: () => JSON.stringify({ result: { pane: { pane_id: MANAGED_PANE, tab_id: 't-oth' } } }),
      },
      {
        match: a => a.includes('pane') && a.includes('run'),
        reply: () => { throw Object.assign(new Error('Command failed: herdr'), { status: 1, stdout: '', stderr: 'pane gone' }); },
      },
    ]);
    const be = new HerdrBackend(SESSION, { herdrConfig: { placement: 'split', tab: '3 其他' } });
    try {
      expect(() => be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} })).toThrow('pane gone');
      expect(herdrCall('pane', 'close')).toEqual(['--session', SESSION, 'pane', 'close', MANAGED_PANE]);
      expect(herdrCall('tab', 'close')).toBeUndefined();
      expect(herdrCall('workspace', 'close')).toBeUndefined();
    } finally {
      be.kill();
    }
  });

  it('never kills custom user session on destroySession even if ownsSession is true', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => JSON.stringify({ sessions: [{ name: 'default', running: true }] }) },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('p-my') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
      { match: a => a.includes('pane') && a.includes('close'), reply: () => JSON.stringify({ result: { type: 'ok' } }) },
    ]);

    const be = new HerdrBackend('default', {
      isReattach: true,
      ownsSession: true,
      herdrConfig: { sessionName: 'default' },
    });
    be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
    be.destroySession();

    expect(herdrCall('session', 'stop')).toBeUndefined();
    expect(herdrCall('session', 'delete')).toBeUndefined();
    expect(herdrCall('pane', 'close', 'p-my')).toBeDefined();
  });

  it('refuses to start when custom user session is not running', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EMPTY_SESSIONS_REPLY },
    ]);

    const be = new HerdrBackend('default', {
      herdrConfig: { sessionName: 'default' },
    });
    expect(() => {
      be.spawn('claude', [], { cwd: '/tmp', cols: 80, rows: 24, env: {} });
    }).toThrow('herdr session "default" is not running');
    expect(mockedSpawn).not.toHaveBeenCalled();
  });
});
