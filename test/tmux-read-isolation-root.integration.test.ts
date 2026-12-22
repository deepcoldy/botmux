/**
 * Real-tmux regressions for the read-isolation probe when a recorded strict
 * socket root no longer resolves. Both cases must stay inconclusive while a
 * same-user tmux process is alive: a live pane on tmux's /tmp fallback, and a
 * server whose recorded socket was unlinked but is still bound in the kernel.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { selectSessionBackend } from '../src/adapters/backend/session-backend-selector.js';
import type { SessionProbe } from '../src/adapters/backend/types.js';
import {
  evaluatePersistentPaneMigration,
  executePersistentPaneMigration,
  resolveReadIsolationPaneProbe,
} from '../src/adapters/cli/read-isolation.js';
import { probePersistentBackendTarget } from '../src/core/persistent-backend.js';
import { realTmuxBinary } from './helpers/tmux-fence.js';

const TMPDIR = process.env.TMUX_TMPDIR;
const hasTmux = spawnSync('tmux', ['-V'], { timeout: 3000 }).status === 0;
const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
const NAME = 'bmx-deadbeef';
const ENV_KEYS = [
  'PATH',
  'TMUX_TMPDIR',
  'READ_ISOLATION_TEST_FALLBACK_SOCKET',
  'READ_ISOLATION_TEST_HOST_SOCKET',
  'READ_ISOLATION_TEST_RECORDED_SOCKET',
  'READ_ISOLATION_TEST_TRANSIENT_STATE',
  'READ_ISOLATION_TEST_LABEL',
] as const;
const originalEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
const workDirs = new Set<string>();
const serverPids = new Set<number>();

function workDir(prefix: string): string {
  const dir = mkdtempSync(join(TMPDIR!, prefix));
  workDirs.add(dir);
  return dir;
}

function tmux(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const clean = { ...env };
  delete clean.TMUX;
  delete clean.TMUX_PANE;
  return spawnSync('tmux', args, {
    encoding: 'utf8', env: clean, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function socketIdentity(socket: string): { serverPid: number; paneId: string; panePid: number } {
  const result = tmux(['-S', socket, 'display-message', '-p', '-t', NAME, '#{pid} #{pane_id} #{pane_pid}']);
  expect(result.status, result.stderr).toBe(0);
  const [serverPid, paneId, panePid] = result.stdout.trim().split(/\s+/);
  expect(Number(serverPid)).toBeGreaterThan(1);
  expect(paneId).toMatch(/^%\d+$/);
  expect(Number(panePid)).toBeGreaterThan(1);
  return { serverPid: Number(serverPid), paneId: paneId!, panePid: Number(panePid) };
}

function startServer(socket: string): { serverPid: number; paneId: string; panePid: number } {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const started = tmux(['-S', socket, 'new-session', '-d', '-s', NAME, 'sleep', '60']);
  expect(started.status, started.stderr).toBe(0);
  const identity = socketIdentity(socket);
  serverPids.add(identity.serverPid);
  return identity;
}

function expectRefusalWithoutCleanup(probe: SessionProbe, serverAbsent: () => boolean): void {
  const resolved = resolveReadIsolationPaneProbe(probe, 'tmux', serverAbsent);
  expect(resolved).toEqual({ probe: 'unknown', coldServerAbsent: false });
  const decision = evaluatePersistentPaneMigration({
    appliedIsolationCapabilities: ['read'],
    isolationCapableBackend: true,
    noTransport: false,
    isolationMarkerPresent: true,
    policyOffTombstonePresent: false,
    policyOffTombstoneValid: false,
    paneProbe: resolved.probe,
    pendingProvenancePresent: false,
    isolationMarkerReattachSafe: false,
  });
  expect(decision).toEqual({ action: 'refuse-inconclusive-probe' });
  const effects = { kill: 0, confirm: 0, clear: 0, reselect: 0, refuse: 0 };
  expect(() => executePersistentPaneMigration(decision, {
    killStalePane: () => { effects.kill++; },
    confirmPaneGone: () => { effects.confirm++; },
    clearProvenanceVerified: () => { effects.clear++; },
    reselectBackend: () => { effects.reselect++; },
    refuseInconclusiveProbe: (): never => {
      effects.refuse++;
      throw new Error('refused');
    },
  })).toThrow('refused');
  expect(effects).toEqual({ kill: 0, confirm: 0, clear: 0, reselect: 0, refuse: 1 });
}

function fallbackLiveTarget(suffix: string) {
  const work = workDir(`ri-${suffix}-`);
  const label = `ri${suffix}${process.pid}`;
  const recordedRoot = join(work, 'removed');
  const recordedSocket = join(recordedRoot, `tmux-${uid}`, label);
  const fallbackSocket = join(work, 'fallback', `tmux-${uid}`, label);
  const before = startServer(fallbackSocket);

  // Resolve only this unique label's /tmp fallback to the private live server.
  // The real binary is resolved before prepend; every possible socket target,
  // including the emulated host fallback, stays inside this private fixture.
  const wrapperBin = join(work, 'bin');
  mkdirSync(wrapperBin);
  const wrapper = join(wrapperBin, 'tmux');
  const realTmux = realTmuxBinary();
  if (!realTmux) throw new Error('real tmux is required for the read-isolation fallback');
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  writeFileSync(wrapper, `#!/bin/sh
if [ "\${BOTMUX_TEST_TMUX_WRAPPER_ACTIVE:-}" = ${quote(wrapper)} ]; then
  echo 'recursive read-isolation tmux wrapper refused' >&2
  exit 97
fi
BOTMUX_TEST_TMUX_WRAPPER_ACTIVE=${quote(wrapper)}
export BOTMUX_TEST_TMUX_WRAPPER_ACTIVE
if [ "$1" = "-L" ] && [ "$2" = "$READ_ISOLATION_TEST_LABEL" ] && [ ! -d "$TMUX_TMPDIR" ]; then
  shift 2
  exec ${quote(realTmux)} -S "$READ_ISOLATION_TEST_FALLBACK_SOCKET" "$@"
fi
if [ -n "$READ_ISOLATION_TEST_TRANSIENT_STATE" ] \\
  && [ "$1" = "-S" ] && [ "$2" = "$READ_ISOLATION_TEST_RECORDED_SOCKET" ] \\
  && [ "$3" = "has-session" ] && [ ! -e "$READ_ISOLATION_TEST_TRANSIENT_STATE" ]; then
  : > "$READ_ISOLATION_TEST_TRANSIENT_STATE"
  echo "server exited unexpectedly" >&2
  exit 1
fi
if [ "$1" = "-S" ] && [ "$2" = "$READ_ISOLATION_TEST_HOST_SOCKET" ]; then
  shift 2
  exec ${quote(realTmux)} -S "$READ_ISOLATION_TEST_FALLBACK_SOCKET" "$@"
fi
exec ${quote(realTmux)} "$@"
`);
  chmodSync(wrapper, 0o755);
  process.env.READ_ISOLATION_TEST_FALLBACK_SOCKET = fallbackSocket;
  process.env.READ_ISOLATION_TEST_HOST_SOCKET = join('/tmp', `tmux-${uid}`, label);
  process.env.READ_ISOLATION_TEST_RECORDED_SOCKET = recordedSocket;
  process.env.READ_ISOLATION_TEST_LABEL = label;
  process.env.PATH = `${wrapperBin}:${originalEnv.get('PATH') ?? ''}`;
  process.env.TMUX_TMPDIR = recordedRoot;

  const launchProbe = TmuxBackend.probeSessionWithRetry(NAME, { socketName: label });
  expect(launchProbe).toBe('exists');
  const selected = selectSessionBackend({
    sessionId: 'deadbeef-0000-4000-8000-000000000000',
    backendType: 'tmux',
    hasExistingSession: launchProbe === 'exists',
    tmuxSocketName: label,
    tmuxSocketRoot: recordedRoot,
  });
  expect(selected.isReattach).toBe(true);
  const target = selected.persistentBackendTarget;
  if (!target || target.backendType !== 'tmux') throw new Error('missing tmux target');
  // The established target probe still follows tmux's fallback and sees the
  // live pane. The strict read-isolation probe must not call that pane dead.
  expect(probePersistentBackendTarget(target)).toBe('exists');
  return { work, target, recordedRoot, fallbackSocket, before };
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // An unlinked socket cannot answer kill-server. Reap the exact private server
  // pids captured at startup, as the other real-tmux integration suites do.
  for (const pid of serverPids) {
    try { process.kill(pid, 'SIGCONT'); } catch { /* gone */ }
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  }
  if (serverPids.size) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  for (const pid of serverPids) {
    try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  serverPids.clear();
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
  workDirs.clear();
});

describe.skipIf(process.platform !== 'linux' || !TMPDIR || !hasTmux)('read-isolation probe with a recorded root and tmux fallback (real tmux)', () => {
  it('refuses cleanup and reattach when launch selection found a live pane on the fallback socket', () => {
    const { target, fallbackSocket, before } = fallbackLiveTarget('fb');

    const diagnostics: Array<{ attempt: number; reason: string }> = [];
    const result = TmuxBackend.probeSessionForReadIsolation(target.sessionName, {
      socketName: target.socketName,
      socketRoot: target.socketRoot,
      reattachSelected: true,
      onUnknown: diagnostic => diagnostics.push(diagnostic),
    });
    expect(result.probe).toBe('unknown');
    expect(diagnostics.map(({ attempt, reason }) => ({ attempt, reason }))).toEqual([
      { attempt: 1, reason: 'socket-root-unresolved' },
    ]);
    expectRefusalWithoutCleanup(result.probe, result.serverAbsentOnColdMachine);
    expect(socketIdentity(fallbackSocket)).toEqual(before);
  });

  it('stays unknown when the root is removed during retry after resolving at entry', () => {
    const { work, target, recordedRoot, fallbackSocket, before } = fallbackLiveTarget('retry');
    // The launch above used the fallback while the root was absent. Recreate the
    // root before the strict probe so an entry-only realpath check would clear.
    mkdirSync(recordedRoot);
    process.env.READ_ISOLATION_TEST_TRANSIENT_STATE = join(work, 'first-unknown');

    const diagnostics: Array<{ attempt: number; reason: string }> = [];
    const result = TmuxBackend.probeSessionForReadIsolation(target.sessionName, {
      socketName: target.socketName,
      socketRoot: target.socketRoot,
      reattachSelected: true,
      onUnknown: diagnostic => {
        diagnostics.push(diagnostic);
        if (diagnostic.attempt === 1) rmSync(recordedRoot, { recursive: true, force: true });
      },
    });
    expect(result.probe).toBe('unknown');
    expect(existsSync(recordedRoot)).toBe(false);
    expect(diagnostics.map(({ attempt, reason }) => ({ attempt, reason }))).toEqual([
      { attempt: 1, reason: 'server-exited' },
      { attempt: 2, reason: 'socket-missing' },
    ]);
    expectRefusalWithoutCleanup(result.probe, result.serverAbsentOnColdMachine);
    expect(socketIdentity(fallbackSocket)).toEqual(before);
  });

  it('keeps an unlinked but still-bound live server unknown instead of probing the fallback', () => {
    const work = workDir('ri-unlinked-');
    const label = `riul${process.pid}`;
    const recordedRoot = join(work, 'recorded');
    const socket = join(recordedRoot, `tmux-${uid}`, label);
    const before = startServer(socket);

    rmSync(recordedRoot, { recursive: true, force: true });
    expect(existsSync(socket)).toBe(false);
    // Deleting the directory does not retract the bound Unix socket. A naive
    // /tmp fallback would instead census a different path and could say missing.
    expect(readFileSync('/proc/net/unix', 'utf8')).toContain(socket);
    process.env.TMUX_TMPDIR = recordedRoot;

    const diagnostics: Array<{ attempt: number; reason: string }> = [];
    const result = TmuxBackend.probeSessionForReadIsolation(NAME, {
      socketName: label,
      socketRoot: recordedRoot,
      reattachSelected: true,
      onUnknown: diagnostic => diagnostics.push(diagnostic),
    });
    expect(result.probe).toBe('unknown');
    expect(diagnostics.map(({ attempt, reason }) => ({ attempt, reason }))).toEqual([
      { attempt: 1, reason: 'socket-root-unresolved' },
    ]);
    expectRefusalWithoutCleanup(result.probe, result.serverAbsentOnColdMachine);
    expect(() => process.kill(before.serverPid, 0)).not.toThrow();
    expect(() => process.kill(before.panePid, 0)).not.toThrow();
  });
});
