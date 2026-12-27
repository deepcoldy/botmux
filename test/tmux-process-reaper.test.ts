import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { constants as osConstants } from 'node:os';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  absenceEligibleSockets,
  beginRegistryClosing,
  beginSocketClosing,
  classifyPresentInodes,
  drainRegistryWriters,
  drainSocketWriters,
  killPrivateTmuxServer,
  killPrivateTmuxServerSettled,
  parseLsofTmuxServers,
  parseUnixSocketTable,
  reapRegisteredTestProcesses,
  reconcileSocketInspection,
  registerSandboxScriptForCleanup,
  registerTmuxServer,
  resolveTmuxBinary,
  socketProbeState,
  testProcessIdentity,
  tmuxClosingStateDir,
  tmuxSocketClosingKey,
} from '../scripts/test-process-reaper.mjs';
import {
  applyTmuxFenceEnv,
  createTmuxFence,
  realTmuxBinary,
  teardownTmuxFence,
  tmuxFenceShimScript,
  TMUX_SERVER_LOG_BASENAME,
} from './helpers/tmux-fence.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const roots: string[] = [];
const children = new Set<ReturnType<typeof spawn>>();
const serverIdentities = new Map<number, string | null>();
const realTmux = realTmuxBinary();
const linux = process.platform === 'linux';

function root(prefix: string): string {
  const dir = mkdtempSync(prefix);
  roots.push(dir);
  return dir;
}

afterAll(async () => {
  const exits: Promise<unknown>[] = [];
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      exits.push(once(child, 'exit').catch(() => undefined));
      child.kill('SIGKILL');
    }
  }
  await Promise.all(exits);
  for (const [pid, identity] of serverIdentities) {
    if (identity && testProcessIdentity(pid) === identity) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function startServer(socket: string, tmux = realTmux!): number {
  mkdirSync(dirname(socket), { recursive: true });
  const started = spawnSync(tmux, ['-S', socket, 'new-session', '-d', '-s', 'reaper-probe', 'sleep 60'], {
    encoding: 'utf8', env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined },
  });
  expect(started.status, started.stderr).toBe(0);
  const query = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], { encoding: 'utf8' });
  const pid = Number(query.stdout.trim());
  expect(pid).toBeGreaterThan(1);
  serverIdentities.set(pid, testProcessIdentity(pid));
  return pid;
}

function alive(pid: number): boolean {
  const identity = testProcessIdentity(pid);
  return identity !== null && !identity.startsWith('zombie|');
}

/**
 * The process is gone (ENOENT) or an unreaped zombie (Z). A zombie has already
 * closed its fds and can no longer hold a socket, but kill(pid, 0) keeps
 * succeeding for it; the root-sweep cases also force `ps` to fail, so read the
 * kernel state directly. Other read errors are not proof of exit.
 */
function processExited(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  return state === 'Z';
}

/** Bounded wait for a kill-server target or test holder to actually exit. The
 *  client can return before the server closes its socket fd on a loaded host. */
function waitForProcessExit(pid: number, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processExited(pid)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  expect(processExited(pid), `process pid ${pid} did not exit within ${timeoutMs}ms`).toBe(true);
}

function completedIntent(socket: string, clientPid: number): string {
  const token = `intent-${clientPid}`;
  return `pending\t${socket}\t${clientPid}\t${token}\ndone\t${socket}\t${clientPid}\t${token}\n`;
}
describe.skipIf(!linux || !realTmux)('private test process reaping', () => {
  it('reaps the original server pid when kill-server fails', () => {
    const dir = root('/tmp/bmx-reaper-kill-failure-');
    const socket = join(dir, 'socket');
    const pid = startServer(socket);
    const wrapper = join(dir, 'tmux-fails-kill');
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "-S" ] && [ "$3" = "kill-server" ]; then exit 42; fi\nexec ${JSON.stringify(realTmux!)} "$@"\n`);
    chmodSync(wrapper, 0o755);

    const result = killPrivateTmuxServer(wrapper, socket, {
      serverLog: join(dir, TMUX_SERVER_LOG_BASENAME),
    });

    expect(result.ok).toBe(true);
    expect(result.killServerStatus).toBe(42);
    expect(alive(pid)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.getuid?.() !== 0)('ignores other-uid tmux servers instead of turning their inaccessible fds into private inspection_unknown', () => {
    const dir = root('/tmp/bmx-reaper-cross-uid-');
    chmodSync(dir, 0o755);
    const foreignSocket = join(dir, 'foreign-root-server');
    const foreignPid = startServer(foreignSocket);
    const registry = join(dir, 'registry');
    mkdirSync(registry, { mode: 0o755 });
    const missingSocket = join(registry, 'missing-private-socket');
    writeFileSync(join(registry, TMUX_SERVER_LOG_BASENAME), completedIntent(missingSocket, 99999999));
    try {
      const probe = spawnSyncTsEvalWithRepoImports(`
        import { reapRegisteredTestProcesses } from ${JSON.stringify(join(process.cwd(), 'scripts/test-process-reaper.mjs'))};
        console.log(JSON.stringify(reapRegisteredTestProcesses(${JSON.stringify(registry)})));
      `, {
        uid: 65534,
        gid: 65534,
        encoding: 'utf8',
        env: { ...process.env, HOME: '/tmp', TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' },
      });
      expect(probe.status, probe.stderr).toBe(0);
      expect(JSON.parse(probe.stdout).tmuxFailed, probe.stdout).toEqual([]);
      expect(alive(foreignPid), 'the unrelated root-owned server must remain untouched').toBe(true);
    } finally {
      killPrivateTmuxServer(realTmux!, foreignSocket);
    }
  }, 30_000);

  it('does not settle one client while another same-socket client is outstanding', () => {
    // Reaping a server proves only the current server is gone. Other pending
    // clients may still exec and start a replacement, so the socket must retain
    // startup_unsettled until every intent is done or the cap expires.
    const dir = root('/tmp/bmx-reaper-settled-clients-');
    const socket = join(dir, 'tmux-0', 'default');
    const serverPid = startServer(socket);
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    const client1 = spawn('sleep', ['30'], { stdio: 'ignore' });
    const client2 = spawn('sleep', ['30'], { stdio: 'ignore' });
    children.add(client1);
    children.add(client2);
    writeFileSync(serverLog,
      `pending\t${socket}\t${client1.pid}\n`
      + `pending\t${socket}\t${client2.pid}\n`);
    const env = {
      ...process.env,
      BOTMUX_TMUX_SERVER_LOG: serverLog,
      TMUX: undefined,
      TMUX_PANE: undefined,
    };

    const result = killPrivateTmuxServerSettled(realTmux!, socket, { env, startupCapMs: 100 });

    expect(result.tmuxFailed).toContainEqual({ pid: 0, identity: 'startup_unsettled', socket });
    expect(alive(serverPid)).toBe(false);
    expect(alive(client1.pid!)).toBe(true);
    expect(alive(client2.pid!)).toBe(true);
    for (const client of [client1, client2]) {
      if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
    }
  }, 30_000);

  it('root sweep retains outstanding clients after reaping a discovered server', () => {
    const dir = root('/tmp/bmx-reaper-root-outstanding-');
    const socket = join(dir, 'tmux-0', 'default');
    const serverPid = startServer(socket);
    const client = spawn('sleep', ['30'], { stdio: 'ignore' });
    children.add(client);
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME),
      `${completedIntent(socket, 999999)}pending\t${socket}\t${client.pid}\tnew-intent\n`);

    try {
      const result = reapRegisteredTestProcesses(dir, {
        startupCapMs: 100,
        reconcileDeadlineMs: 100,
      });
      expect(result.tmuxFailed).toContainEqual({ pid: 0, identity: 'startup_unsettled', socket });
      expect(alive(serverPid)).toBe(false);
      expect(alive(client.pid!)).toBe(true);
    } finally {
      if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
    }
  });

  it("does not let a stale done close a reused pid's new intent", () => {
    const dir = root('/tmp/bmx-reaper-stale-done-');
    const socket = join(dir, 'tmux-0', 'default');
    const client = spawn('sleep', ['30'], { stdio: 'ignore' });
    children.add(client);
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME),
      `pending\t${socket}\t${client.pid}\told-intent\n`
      + `pending\t${socket}\t${client.pid}\tnew-intent\n`
      + `done\t${socket}\t${client.pid}\told-intent\n`);

    try {
      const result = reapRegisteredTestProcesses(dir, {
        startupCapMs: 100,
        reconcileDeadlineMs: 100,
      });
      expect(result.tmuxFailed).toContainEqual({ pid: 0, identity: 'startup_unsettled', socket });
      expect(alive(client.pid!)).toBe(true);
    } finally {
      if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
    }
  });

  it('does not settle on a stale registry history ref while a new live pending client awaits a late server', async () => {
    // Kimi R5 P2: candidates.refs merges append-only registeredServers()
    // history. A dead old server's row must NOT count as this pass's handled
    // server; otherwise settled=true early, the loop ignores a fresh live
    // pending intent, and cleanup deletes the root while the late new server
    // comes up alive (the R3 deleted-root window reopens).
    const dir = root('/tmp/bmx-reaper-stale-ref-');
    const socket = join(dir, 'tmux-0', 'default');
    mkdirSync(dirname(socket), { recursive: true });
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);

    // A provably dead stale history row for this socket (old server gone).
    const stale = spawn('sleep', ['0.2'], { stdio: 'ignore' });
    children.add(stale);
    await once(stale, 'exit');

    // Use a real shim client whose real tmux exec is delayed. Its pending/done
    // records and PID all come from the production fence path; no impossible
    // permanently-live synthetic client is needed to keep the startup window open.
    const delayedReal = join(dir, 'delayed-real-tmux');
    writeFileSync(delayedReal, `#!/bin/sh\nsleep 0.4\nexec ${JSON.stringify(realTmux!)} "$@"\n`, { mode: 0o755 });
    const shim = join(dir, 'tmux');
    writeFileSync(shim, tmuxFenceShimScript(delayedReal, [], join(dir, 'denied.log'), serverLog), { mode: 0o755 });
    writeFileSync(serverLog, `${stale.pid}\tstale-start-identity|tmux: server\t${socket}\n`);
    const liveClient = spawn(shim, ['-S', socket, 'new-session', '-d', '-s', 'stale-late', 'sleep 60'], {
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined },
    });
    children.add(liveClient);

    // Barrier: the closing protocol rejects a writer that reaches the shim
    // after cleanup creates the marker. Wait until this client's pending intent
    // is recorded (before its 0.4s delayed start) so the test exercises the
    // outstanding-client wait rather than post-closing rejection.
    const pendingDeadline = Date.now() + 5_000;
    let pendingReady = false;
    while (Date.now() < pendingDeadline) {
      try {
        if (readFileSync(serverLog, 'utf8').includes(`pending\t${socket}\t${liveClient.pid}\t`)) {
          pendingReady = true;
          break;
        }
      } catch { /* log not written yet */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    expect(pendingReady).toBe(true);

    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog, TMUX: undefined, TMUX_PANE: undefined };
    const startedAt = Date.now();
    let result: ReturnType<typeof killPrivateTmuxServerSettled>;
    let sutElapsed = 0;
    try {
      // CI Bun shard under 4-file load stretched the real late binder past the
      // default 15s cap (run 46817824763, 16.8s -> startup_unsettled). Give
      // this timing-sensitive regression a 45s cap; the correct path still
      // settles as soon as the ~0.4s late server is observed (local ~1s).
      result = killPrivateTmuxServerSettled(realTmux!, socket, { env, startupCapMs: 45_000 });
      sutElapsed = Date.now() - startedAt;
    } finally {
      // Let the detached late binder finish its start sequence before probing.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    }

    const query = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], {
      encoding: 'utf8', env, timeout: 3_000,
    });
    const lateServerAlive = query.status === 0 && Number(String(query.stdout).trim()) > 1;

    expect(result.tmuxFailed).toEqual([]);
    // The correct path waits for the real late server (started ~0.4s in) and
    // reaps it; the stale-ref bug returns in ~tens of ms and leaves it alive.
    expect(sutElapsed).toBeGreaterThan(300);
    expect(lateServerAlive).toBe(false);

    // Best-effort survivor cleanup for the red (buggy-code) run.
    try { killPrivateTmuxServer(realTmux!, socket, { env }); } catch { /* already gone */ }
    if (liveClient.exitCode === null && liveClient.signalCode === null) liveClient.kill('SIGKILL');
  }, 60_000);

  it('reconciles transient inspection_unknown after kill-server via the socket probe', () => {
    // 申晗 12-01 CI 红：5 个分片的 PR 集成用例 afterEach 同报
    // inspection_unknown（kill-server status=0、test body 全过），根因是高负载
    // 下 post-kill /proc+ps 扫描瞬时不可信。这里用 PATH shim 让 ps 恒失败，
    // 确定性制造 discovery ok=false；settled 路径应改用 tmux socket 协议直探
    // 证明目标 server 已死，从而消除假 inspection_unknown（旧代码会原样返回
    // 失败导致 afterEach 抛错）。
    const dir = root('/tmp/bmx-reaper-reconcile-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const pid = startServer(socket);
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const fakeBin = join(dir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

    const previousPath = process.env.PATH;
    const env = {
      ...process.env,
      PATH: `${fakeBin}:${previousPath ?? ''}`,
      BOTMUX_TMUX_SERVER_LOG: serverLog,
      TMUX: undefined,
      TMUX_PANE: undefined,
    };
    let result: ReturnType<typeof killPrivateTmuxServerSettled>;
    try {
      process.env.PATH = env.PATH;
      result = killPrivateTmuxServerSettled(realTmux!, socket, { env });
    } finally {
      process.env.PATH = previousPath;
    }

    expect(result.tmuxFailed).toEqual([]);
    expect(result.ok).toBe(true);
    expect(alive(pid)).toBe(false);
  });

  it('rescans after kill when the first post-kill discovery stays unknown', () => {
    // CI under pool load: kill-server returns before teardown/ps settles, so
    // the first discovery leaves inspection_unknown even though the server is
    // dying. The settled wrapper must keep rescanning instead of failing the
    // afterEach immediately (the root sweep already did).
    const dir = root('/tmp/bmx-reaper-rescan-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), '');
    let calls = 0;
    const discovery = (sockets: ReadonlySet<string>) => {
      calls += 1;
      const unknown = calls < 3;
      return {
        ok: !unknown,
        refs: [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: unknown ? new Set(sockets) : new Set<string>(),
        scanErrors: [],
        uninspectableHolderPids: [],
        listenerSockets: [],
        presentSockets: [],
      };
    };

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 10_000,
      discoverTmuxServers: discovery,
    });

    expect(result.tmuxFailed).toEqual([]);
    expect(result.ok).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('keeps inspection_unknown when the listener uncertainty outlasts the budget', () => {
    const dir = root('/tmp/bmx-reaper-rescan-cap-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), '');
    const discovery = (sockets: ReadonlySet<string>) => ({
      ok: false,
      refs: [],
      scanComplete: true,
      holderSockets: new Set<string>(),
      unknownHolderSockets: new Set(sockets),
      scanErrors: [],
      uninspectableHolderPids: [],
      listenerSockets: [],
      presentSockets: [],
    });

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 120,
      discoverTmuxServers: discovery,
    });

    expect(result.ok).toBe(false);
    expect(result.tmuxFailed.map(row => row.identity)).toContain('inspection_unknown');
  });

  it('honors a pending intent that arrives during the settle rescan', () => {
    // Kimi review 6510791523 P2: the settle loop must re-read the registry;
    // a delayed client can publish pending after the earlier snapshot.
    const dir = root('/tmp/bmx-reaper-late-intent-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const logPath = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(logPath, '');
    const clientPid = 999998;
    const token = 'late-token';
    let calls = 0;
    let pendingWritten = false;
    let doneWritten = false;
    const discovery = () => {
      calls += 1;
      if (calls === 2 && !pendingWritten) {
        pendingWritten = true;
        appendFileSync(logPath, `pending\t${socket}\t${clientPid}\t${token}\n`);
      }
      if (calls >= 4 && !doneWritten) {
        doneWritten = true;
        appendFileSync(logPath, `done\t${socket}\t${clientPid}\t${token}\n`);
      }
      const unknown = calls < 3;
      return {
        ok: !unknown,
        refs: [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: unknown ? new Set([socket]) : new Set<string>(),
        scanErrors: [],
        uninspectableHolderPids: [],
        listenerSockets: [],
        presentSockets: [],
      };
    };

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 10_000,
      discoverTmuxServers: discovery,
    });

    expect(result.tmuxFailed).toEqual([]);
    expect(result.ok).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  it('honors a pending intent written after the result is already clean', () => {
    // Mirrors the real-shim repro: the call was about to return ok:true when a
    // delayed client announced its start; the post-settle registry re-read must
    // send the wrapper back to the outstanding-intent wait instead of deleting
    // the root while a late server can bind.
    const dir = root('/tmp/bmx-reaper-clean-late-intent-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const logPath = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(logPath, '');
    const clientPid = 999997;
    const token = 'clean-late-token';
    let calls = 0;
    const discovery = () => {
      calls += 1;
      if (calls === 2) appendFileSync(logPath, `pending\t${socket}\t${clientPid}\t${token}\n`);
      if (calls === 3) appendFileSync(logPath, `done\t${socket}\t${clientPid}\t${token}\n`);
      return {
        ok: true,
        refs: [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
        scanErrors: [],
        uninspectableHolderPids: [],
        listenerSockets: [],
        presentSockets: [],
      };
    };

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 10_000,
      discoverTmuxServers: discovery,
    });

    expect(result.tmuxFailed).toEqual([]);
    expect(result.ok).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  it('runs another kill pass when pending+done complete inside the final window', () => {
    // Kimi review 6510862121 P2-1: the parsed intent map erases the consumed
    // pair, but the raw log generation changed; a late client may have started
    // a replacement server, so the wrapper must not return on the clean snapshot.
    const dir = root('/tmp/bmx-reaper-gen-done-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const logPath = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(logPath, '');
    const clientPid = 999996;
    const token = 'gen-done-token';
    let calls = 0;
    const discovery = () => {
      calls += 1;
      if (calls === 2) {
        appendFileSync(logPath, `pending\t${socket}\t${clientPid}\t${token}\n`);
        appendFileSync(logPath, `done\t${socket}\t${clientPid}\t${token}\n`);
      }
      return {
        ok: true,
        refs: [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
        scanErrors: [],
        uninspectableHolderPids: [],
        listenerSockets: [],
        presentSockets: [],
      };
    };

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 10_000,
      discoverTmuxServers: discovery,
    });

    expect(result.tmuxFailed).toEqual([]);
    expect(result.ok).toBe(true);
    // One extra final pass after the generation change (initial + gen pass).
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('always runs a final kill pass after the intent phase even when already settled', () => {
    // Kimi review 6510923820: a replacement pending+done can complete between
    // the intent snapshot and the generation baseline while settled is true.
    // The final kill/discovery must run unconditionally after the baseline.
    const dir = root('/tmp/bmx-reaper-final-pass-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), '');
    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    children.add(sleeper);
    const pid = sleeper.pid!;
    const identity = testProcessIdentity(pid)!;
    let calls = 0;
    const discovery = () => {
      calls += 1;
      return {
        ok: true,
        refs: calls === 1 ? [{ pid, identity, socket }] : [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
        scanErrors: [],
        uninspectableHolderPids: [],
        listenerSockets: [],
        presentSockets: [],
      };
    };

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 10_000,
      discoverTmuxServers: discovery,
    });

    expect(result.tmuxFailed).toEqual([]);
    expect(result.ok).toBe(true);
    // Initial pass plus the mandatory phase-close final pass.
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(processExited(pid)).toBe(true);
  });

  it('keeps a late legacy intent written after the grace window as startup_unsettled', () => {
    // Kimi review 6510862121 P2-2: a pid-less pending record arriving after
    // the 2s grace must re-enter terminal handling instead of being silently
    // ignored because the stale outer snapshot had no legacy intent.
    const dir = root('/tmp/bmx-reaper-late-legacy-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const logPath = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(logPath, '');
    let calls = 0;
    const discovery = () => {
      calls += 1;
      if (calls === 2) {
        // Wait past the global legacy grace before publishing the new record.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
        appendFileSync(logPath, `pending\t${socket}\t\tlate-legacy-token\n`);
      }
      return {
        ok: true,
        refs: [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
        scanErrors: [],
        uninspectableHolderPids: [],
        listenerSockets: [],
        presentSockets: [],
      };
    };

    const result = killPrivateTmuxServerSettled('/bin/true', socket, {
      env: process.env,
      registryRoot: dir,
      reconcileDeadlineMs: 10_000,
      discoverTmuxServers: discovery,
    });

    expect(result.ok).toBe(false);
    expect(result.tmuxFailed.map(row => row.identity)).toContain('startup_unsettled');
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('registry closing marker rejects later shim writers and root sweep records evidence', () => {
    // Kimi review 6510986202: the outer root sweep must close the shared
    // registry so a client completing after the final holder snapshot cannot
    // start a replacement server. The next sweep surfaces closing_rejected.
    const dir = root('/tmp/bmx-reaper-registry-closing-');
    const socket = join(dir, 'tmux-0', 'default');
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const shim = join(dir, 'tmux-shim');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(dir, 'denied.log'), serverLog),
      { mode: 0o755 },
    );
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog, TMUX: undefined, TMUX_PANE: undefined };

    const first = reapRegisteredTestProcesses(dir, { tmux: realTmux! });
    expect(first.tmuxFailed).toEqual([]);

    const run = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'late', 'sleep 30'], {
      encoding: 'utf8',
      env,
      timeout: 15_000,
    });
    expect(run.status, run.stderr).not.toBe(0);
    expect(String(run.stderr)).toContain('refusing a late tmux start');
    const query = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], {
      encoding: 'utf8', env, timeout: 3_000,
    });
    expect(query.status).not.toBe(0);

    const second = reapRegisteredTestProcesses(dir, { tmux: realTmux! });
    // Rejection is successful enforcement (no server remains): evidence is a
    // separate informational channel, not an unresolved tmuxFailed row that
    // would fail an otherwise-passing file's teardown.
    expect(second.tmuxFailed).toEqual([]);
    expect(second.rejectedWriters?.length).toBeGreaterThan(0);
    const drained = drainRegistryWriters(dir);
    expect(drained.rejections.length).toBeGreaterThan(0);
  });

  it('durable per-socket closing marker survives socket-root deletion and rejects writers', () => {
    // Targeted cleanup stores the marker in the registry root, so deleting the
    // per-test socket root (the caller's rm) cannot reopen the writer race.
    const registry = root('/tmp/bmx-reaper-socket-closing-reg-');
    const socketRoot = root('/tmp/bmx-reaper-socket-closing-root-');
    const socket = join(socketRoot, 'tmux-0', 'default');
    const serverLog = join(registry, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const shim = join(registry, 'tmux-shim');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(registry, 'denied.log'), serverLog),
      { mode: 0o755 },
    );
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog, TMUX: undefined, TMUX_PANE: undefined };

    const begun = beginSocketClosing(registry, socket);
    expect(begun.ok).toBe(true);
    rmSync(socketRoot, { recursive: true, force: true });

    const run = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'late', 'sleep 30'], {
      encoding: 'utf8',
      env,
      timeout: 15_000,
    });
    expect(run.status, run.stderr).not.toBe(0);
    const drained = drainSocketWriters(registry, socket);
    expect(drained.ok).toBe(true);
    expect(drained.rejections.length).toBeGreaterThan(0);

    // The registry-wide marker primitive is independently usable by the sweep.
    const registryClosing = beginRegistryClosing(registry);
    expect(registryClosing.ok).toBe(true);
  });

  it('stop/reap leaves the socket reusable, while explicit close blocks later starts', () => {
    // Kimi review 6511082301: cold-resume generations restart on the same
    // socket. A stop/reap must not leave a closing marker; only close:true
    // (final root deletion) rejects the next writer.
    const dir = root('/tmp/bmx-reaper-reuse-');
    const socket = join(dir, 'tmux-0', 'default');
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const shim = join(dir, 'tmux-shim');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(dir, 'denied.log'), serverLog),
      { mode: 0o755 },
    );
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog, TMUX: undefined, TMUX_PANE: undefined };
    const startServerViaShim = () => spawnSync(
      shim, ['-S', socket, 'new-session', '-d', '-s', 'gen', 'sleep 30'],
      { encoding: 'utf8', env, timeout: 15_000 },
    );

    const pid = startServer(socket);
    const stopped = killPrivateTmuxServerSettled(realTmux!, socket, { env, registryRoot: dir });
    expect(stopped.tmuxFailed).toEqual([]);
    expect(processExited(pid)).toBe(true);

    const reused = startServerViaShim();
    expect(reused.status, reused.stderr).toBe(0);
    const alive = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], { encoding: 'utf8', env });
    expect(alive.status).toBe(0);

    const closed = killPrivateTmuxServerSettled(realTmux!, socket, { env, registryRoot: dir, close: true });
    expect(closed.tmuxFailed).toEqual([]);
    const blocked = startServerViaShim();
    expect(blocked.status, blocked.stderr).not.toBe(0);
    expect(String(blocked.stderr)).toContain('refusing a late tmux start');
    killPrivateTmuxServer(realTmux!, socket, { env });
  });

  it('external socket tombstone works when registry lives inside the deleted tmux root', () => {
    // Kimi review 6511222888: test-timing keeps tmux-servers.tsv inside the
    // tmuxRoot that cleanup deletes. The external socket marker must survive
    // that deletion and reject a writer whose lock parent is gone.
    const rootDir = root('/tmp/bmx-reaper-same-root-close-');
    const socket = join(rootDir, 'tmux-0', 'default');
    const serverLog = join(rootDir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const binDir = root('/tmp/bmx-reaper-same-root-bin-');
    const shim = join(binDir, 'tmux');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(binDir, 'denied.log'), serverLog),
      { mode: 0o755 },
    );
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog, TMUX: undefined, TMUX_PANE: undefined };

    expect(beginSocketClosing(rootDir, socket).ok).toBe(true);
    rmSync(rootDir, { recursive: true, force: true });

    const run = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'late', 'sleep 30'], {
      encoding: 'utf8', env, timeout: 15_000,
    });
    expect(run.status, run.stderr).not.toBe(0);
    expect(String(run.stderr)).toContain('refusing a late tmux start');
    const drained = drainSocketWriters(rootDir, socket);
    expect(drained.rejections.length).toBeGreaterThan(0);
  });

  it('gate covers abbreviated starts, unicode keys, and dash/underscore distinctions', () => {
    // Kimi review 6511290608: `new-s` abbreviation must be gated; hex keys must
    // agree for non-ASCII paths and a-b / a_b must not collide.
    const dir = root('/tmp/bmx-reaper-gate-encoding-');
    const log = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(log, '');
    const shim = join(dir, 'tmux');
    writeFileSync(shim, tmuxFenceShimScript(realTmux!, [], join(dir, 'denied.log'), log), { mode: 0o755 });
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: log, TMUX: undefined, TMUX_PANE: undefined };
    const runStart = (socket: string, command: string) => spawnSync(
      shim, ['-S', socket, command, '-d', '-s', 'gen', 'sleep 30'],
      { encoding: 'utf8', env, timeout: 15_000 },
    );

    const abbrevSocket = join(dir, 'tmux-0', 'abbrev');
    expect(beginSocketClosing(dir, abbrevSocket).ok).toBe(true);
    const abbrevRun = runStart(abbrevSocket, 'new-s');
    expect(abbrevRun.status, abbrevRun.stderr).not.toBe(0);
    expect(String(abbrevRun.stderr)).toContain('refusing a late tmux start');

    const unicodeSocket = join(dir, 'tmux-0', 'café-☃');
    expect(beginSocketClosing(dir, unicodeSocket).ok).toBe(true);
    const unicodeRun = runStart(unicodeSocket, 'new-session');
    expect(unicodeRun.status, unicodeRun.stderr).not.toBe(0);

    const dashSocket = join(dir, 'tmux-0', 'a-b');
    const underscoreSocket = join(dir, 'tmux-0', 'a_b');
    expect(beginSocketClosing(dir, dashSocket).ok).toBe(true);
    const underscoreRun = runStart(underscoreSocket, 'new-session');
    expect(underscoreRun.status, underscoreRun.stderr).toBe(0);
    killPrivateTmuxServer(realTmux!, underscoreSocket, { env });
    const dashRun = runStart(dashSocket, 'new-session');
    expect(dashRun.status, dashRun.stderr).not.toBe(0);
    killPrivateTmuxServer(realTmux!, dashSocket, { env });
  });

  it('closing identity converges across a symlinked registry path', () => {
    // Kimi review 6511415906: reaper keyed the link path while the shim used
    // realpath; both must resolve to the same canonical registry identity.
    const real = root('/tmp/bmx-reaper-symlink-real-');
    const link = `/tmp/bmx-reaper-symlink-link-${process.pid}-${Date.now()}`;
    try { symlinkSync(real, link, 'dir'); } catch { return; }
    const sockRoot = root('/tmp/bmx-reaper-symlink-root-');
    const socket = join(sockRoot, 'tmux-0', 'default');
    const log = join(link, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(log, '');
    const shim = join(real, 'tmux');
    writeFileSync(shim, tmuxFenceShimScript(realTmux!, [], join(real, 'd.log'), log), { mode: 0o755 });
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: log, TMUX: undefined, TMUX_PANE: undefined };

    expect(beginSocketClosing(link, socket).ok).toBe(true);
    const run = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'g', 'sleep 30'], {
      encoding: 'utf8', env, timeout: 15_000,
    });
    expect(run.status, run.stderr).not.toBe(0);
    expect(String(run.stderr)).toContain('refusing a late tmux start');
    rmSync(link, { force: true });
  });

  it('reclaims a dangling closing marker so the shim still sees a real directory', () => {
    // Kimi review 6511510795: a dangling symlink makes mkdir EEXIST while the
    // shim's -d check treats it as absent. Recovery must replace it.
    const dir = root('/tmp/bmx-reaper-dangling-marker-');
    const socket = join(dir, 'tmux-0', 'default');
    const marker = join(
      tmuxClosingStateDir(),
      `s-${tmuxSocketClosingKey(dir, socket)}.closing`,
    );
    symlinkSync('/nonexistent-botmux-target', marker);
    expect(beginSocketClosing(dir, socket).ok).toBe(true);
    expect(statSync(marker).isDirectory()).toBe(true);

    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const shim = join(dir, 'tmux');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(dir, 'd.log'), serverLog),
      { mode: 0o755 },
    );
    const run = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'g', 'sleep 30'], {
      encoding: 'utf8',
      env: { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog },
      timeout: 15_000,
    });
    expect(run.status, run.stderr).not.toBe(0);
    rmSync(marker, { recursive: true, force: true });
  });

  it('preserves the caller SIGCHLD mask through start and kill-server exec paths', () => {
    // dash/bash can clear a shell's blocked SIGCHLD while waiting for a
    // foreground external utility. The generated shim must not leak that
    // process-wide side effect into the real executable it finally execs.
    const dir = root('/tmp/bmx-reaper-sigmask-');
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const real = join(dir, 'real-executable');
    writeFileSync(real, `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    SigBlk:*) printf '%s\\nPid:%s\\n' "$line" "$$" > "$SIGMASK_MARKER"; break ;;
  esac
done < /proc/self/status
exit "\${REAL_EXIT_CODE:-0}"
`, { mode: 0o755 });
    const blocker = join(dir, 'blocked-caller.py');
    writeFileSync(blocker, `import os
import signal
import subprocess
import sys

blocked = {signal.SIGCHLD}
if os.environ.get('SIGMASK_EXTRA') == '1':
    blocked.add(signal.SIGUSR1)
if os.environ.get('SIGMASK_PARENT_DIVERGE') == '1':
    signal.pthread_sigmask(signal.SIG_SETMASK, {signal.SIGUSR1})
    child = os.fork()
    if child == 0:
        signal.pthread_sigmask(signal.SIG_SETMASK, {signal.SIGCHLD})
        os.execv(sys.argv[1], sys.argv[1:])
    _, child_status = os.waitpid(child, 0)
    sys.exit(os.waitstatus_to_exitcode(child_status))
signal.pthread_sigmask(signal.SIG_BLOCK, blocked)
if os.environ.get('SIGMASK_CALL_MODE') == 'execv':
    os.execv(sys.argv[1], sys.argv[1:])
completed = subprocess.run(sys.argv[1:], env=os.environ)
sys.exit(completed.returncode)
`);
    const pythonReady = spawnSync('python3', ['-c', 'import signal; signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGCHLD})']);
    expect(pythonReady.status, pythonReady.stderr).toBe(0);

    const runCase = (
      shell: string,
      command: 'new-session' | 'kill-server',
      callMode: 'spawn' | 'execv',
      options: { label?: string; extraSignal?: boolean; divergentParent?: boolean; exitCode?: number } = {},
    ) => {
      const shellName = shell === '/bin/bash' ? 'bash' : 'sh';
      const label = options.label ?? 'plain';
      const shim = join(dir, `tmux-${shellName}-${command}-${callMode}-${label}`);
      writeFileSync(shim, tmuxFenceShimScript(real, [], join(dir, 'denied.log'), serverLog)
        .replace('#!/bin/sh', `#!${shell}`), { mode: 0o755 });
      const marker = join(dir, `sigblk-${shellName}-${command}-${callMode}-${label}`);
      const socket = join(dir, 'socket');
      const exitCode = options.exitCode ?? 0;
      const run = spawnSync('python3', [blocker, shim, '-S', socket, command], {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          SIGMASK_MARKER: marker,
          SIGMASK_CALL_MODE: callMode,
          REAL_EXIT_CODE: String(exitCode),
          ...(options.extraSignal ? { SIGMASK_EXTRA: '1' } : {}),
          ...(options.divergentParent ? { SIGMASK_PARENT_DIVERGE: '1', BASH_VERSION: '5.2-inherited' } : {}),
          TMUX: undefined,
          TMUX_PANE: undefined,
        },
      });
      expect(run.status, `${shell} ${command} ${callMode} ${label}: ${run.stderr}`).toBe(exitCode);
      const observed = readFileSync(marker, 'utf8').trim();
      const match = /^SigBlk:\s*([0-9a-f]+)\nPid:(\d+)$/.exec(observed);
      expect(match, `${shell} ${command} ${callMode} ${label}: ${observed}`).not.toBeNull();
      let expectedMask = 1n << BigInt(osConstants.signals.SIGCHLD - 1);
      if (options.extraSignal) expectedMask |= 1n << BigInt(osConstants.signals.SIGUSR1 - 1);
      expect(BigInt(`0x${match![1]}`), `${shell} ${callMode} ${label} mask`).toBe(expectedMask);
      const realPid = Number(match![2]);

      if (command === 'new-session') {
        const pending = readFileSync(serverLog, 'utf8').split('\n')
          .filter(line => line.startsWith(`pending\t${socket}\t`)).at(-1);
        expect(pending, `${shell} ${callMode} ${label} pending record`).toBeDefined();
        const fields = pending!.split('\t');
        const rawPid = fields[2]!;
        const token = fields[3]!;
        expect(rawPid, `${shell} ${callMode} ${label} must exec REAL in the monitored PID`).toBe(String(realPid));
        const done = `done\t${socket}\t${rawPid}\t${token}`;
        const deadline = Date.now() + 5_000;
        while (!readFileSync(serverLog, 'utf8').includes(done) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
        expect(readFileSync(serverLog, 'utf8')).toContain(done);
      }
    };

    for (const shell of ['/bin/sh', '/bin/bash']) {
      expect(existsSync(shell), `${shell} is required for this signal-mask regression`).toBe(true);
      for (const command of ['new-session', 'kill-server'] as const) {
        for (const callMode of shell === '/bin/sh' ? ['spawn', 'execv'] as const : ['spawn'] as const) {
          runCase(shell, command, callMode);
        }
      }
    }
    runCase('/bin/bash', 'new-session', 'spawn', { label: 'mixed-mask', extraSignal: true });
    runCase('/bin/sh', 'new-session', 'execv', { label: 'divergent-parent', divergentParent: true });
    runCase('/bin/bash', 'kill-server', 'spawn', { label: 'exit-42', exitCode: 42 });
  });

  it('releases the writer lock when hash fails while held, allowing an immediate retry', () => {
    // Kimi review 6511624010: the held-lock error exit must run the EXIT
    // trap (ownership-gated rmdir); otherwise every later start/reap times out.
    const dir = root('/tmp/bmx-reaper-lock-cleanup-');
    const log = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(log, '');
    const shim = join(dir, 'tmux');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(dir, 'denied.log'), log),
      { mode: 0o755 },
    );
    const realSha = spawnSync('sh', ['-c', 'command -v sha256sum'], { encoding: 'utf8' }).stdout.trim();
    if (!realSha) return;
    const fakeBin = join(dir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    const countFile = join(dir, 'hash-count');
    writeFileSync(countFile, '0');
    writeFileSync(join(fakeBin, 'sha256sum'), `#!/bin/sh
f=${JSON.stringify(countFile)}
n=0; [ -f "$f" ] && n=$(cat "$f")
n=$((n+1)); echo "$n" > "$f"
if [ "$n" -ge 3 ]; then echo "injected hash failure" >&2; exit 1; fi
exec ${JSON.stringify(realSha)}
`, { mode: 0o755 });
    const socket = join(dir, 'tmux-0', 'default');
    mkdirSync(dirname(socket), { recursive: true });
    const brokenEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      BOTMUX_TMUX_SERVER_LOG: log,
      TMUX: undefined, TMUX_PANE: undefined,
    };
    const failed = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'g', 'sleep 30'], {
      encoding: 'utf8', env: brokenEnv, timeout: 15_000,
    });
    expect(failed.status, failed.stderr).not.toBe(0);
    expect(existsSync(join(dir, `${TMUX_SERVER_LOG_BASENAME}.writer-lock`))).toBe(false);

    // Immediate second start with the real hash tool must acquire the lock.
    const healthyEnv = {
      ...process.env,
      BOTMUX_TMUX_SERVER_LOG: log,
      TMUX: undefined, TMUX_PANE: undefined,
    };
    const retried = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'g2', 'sleep 30'], {
      encoding: 'utf8', env: healthyEnv, timeout: 15_000,
    });
    expect(retried.status, retried.stderr).toBe(0);
    const query = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], {
      encoding: 'utf8', env: healthyEnv, timeout: 3_000,
    });
    expect(query.status).toBe(0);
    killPrivateTmuxServer(realTmux!, socket, { env: healthyEnv });
  });

  it('registry closing covers nested bmxt-* registries and survives root deletion', () => {
    // Kimi review 6511091440: nested writers use their own SERVER_LOG; the
    // tombstone must be written for every nested registry and stay outside the
    // deleted root so a writer after rm -rf is still rejected.
    const rootDir = root('/tmp/bmx-reaper-nested-closing-');
    const nestedDir = join(rootDir, 'bmxt-child');
    mkdirSync(nestedDir, { recursive: true });
    const topLog = join(rootDir, TMUX_SERVER_LOG_BASENAME);
    const nestedLog = join(nestedDir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(topLog, '');
    writeFileSync(nestedLog, '');
    // Shim lives outside rootDir so deleting the root does not remove the
    // executable under test (mirrors the production delayed-binder fixture).
    const binDir = root('/tmp/bmx-reaper-nested-bin-');
    const shim = join(binDir, 'tmux');
    const socket = join(nestedDir, 'tmux-0', 'nested');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(binDir, 'denied.log'), nestedLog),
      { mode: 0o755 },
    );
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: nestedLog, TMUX: undefined, TMUX_PANE: undefined };

    const begun = beginRegistryClosing(rootDir);
    expect(begun.ok).toBe(true);

    const rejectedRun = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'late', 'sleep 30'], {
      encoding: 'utf8', env, timeout: 15_000,
    });
    expect(rejectedRun.status, rejectedRun.stderr).not.toBe(0);
    expect(String(rejectedRun.stderr)).toContain('refusing a late tmux start');

    // While the root still exists, the sweep enumerates the nested registry and
    // reads its external rejection evidence.
    const drained = drainRegistryWriters(rootDir);
    expect(drained.rejections.length).toBeGreaterThan(0);

    // The external tombstone survives deletion of the whole root (including the
    // nested registry); a writer after rm is still rejected.
    rmSync(rootDir, { recursive: true, force: true });
    expect(existsSync(rootDir)).toBe(false);
    const afterDelete = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'late2', 'sleep 30'], {
      encoding: 'utf8', env, timeout: 15_000,
    });
    expect(afterDelete.status, afterDelete.stderr).not.toBe(0);
  });

  it('nested registry created after parent close inherits the ancestor tombstone', () => {
    // Kimi review 6511170872: the sweep's empty snapshot can finish before a
    // new bmxt-* child registry is created. Its shim must still see the
    // parent root's external tombstone via an ancestor walk.
    const rootDir = root('/tmp/bmx-reaper-late-nested-root-');
    const topLog = join(rootDir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(topLog, '');
    expect(beginRegistryClosing(rootDir).ok).toBe(true);

    const nestedDir = join(rootDir, 'bmxt-late-child');
    mkdirSync(nestedDir, { recursive: true });
    const nestedLog = join(nestedDir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(nestedLog, '');
    const binDir = root('/tmp/bmx-reaper-late-nested-bin-');
    const shim = join(binDir, 'tmux');
    const socket = join(nestedDir, 'tmux-0', 'late');
    writeFileSync(
      shim,
      tmuxFenceShimScript(realTmux!, [], join(binDir, 'denied.log'), nestedLog),
      { mode: 0o755 },
    );
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: nestedLog, TMUX: undefined, TMUX_PANE: undefined };

    const run = spawnSync(shim, ['-S', socket, 'new-session', '-d', '-s', 'late', 'sleep 30'], {
      encoding: 'utf8', env, timeout: 15_000,
    });
    expect(run.status, run.stderr).not.toBe(0);
    expect(String(run.stderr)).toContain('refusing a late tmux start');

    // Evidence is attributed to the matched ancestor (root) key and drained.
    const drained = drainRegistryWriters(rootDir);
    expect(drained.rejections.length).toBeGreaterThan(0);
  });

  it('corroborates inspection_unknown in the root sweep before keeping the fence', () => {
    // The in-child tmux fence teardown and the Bun runner call
    // reapRegisteredTestProcesses(root), which previously returned the
    // inspection_unknown record without the socket-probe reconciliation used
    // by killPrivateTmuxServerSettled. Under load that pid-0 record failed
    // fully-passing integration files (#6134 worker-pi-sandbox/atomcode).
    const dir = root('/tmp/bmx-reaper-root-sweep-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const pid = startServer(socket);
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    // A pending intent with a dead announcing client so the startup wait loop
    // exits immediately; only the unknown discovery is under test.
    writeFileSync(serverLog, completedIntent(socket, 999999));
    const fakeBin = join(dir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
    try {
      // Server still alive: a responding probe must keep the failure (no
      // false green, no signalling an unproven pid). The short budget keeps
      // the fail-closed holder wait bounded for this unit test.
      const live = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 1_500 });
      expect(live.tmuxFailed.map(ref => ref.identity)).toContain('inspection_unknown');

      // Kill the real server outside the reaper. kill-server's client can
      // return before the server process exits and closes the socket fd under
      // load; wait for the actual exit (ps is faked, so use /proc) before the
      // second sweep, then allow the two explicit not-running probes enough
      // room for slow CI spawns (the adjacent dead-socket tests use 5s; the
      // production default budget is 30s).
      spawnSync(realTmux!, ['-S', socket, 'kill-server'], { stdio: 'ignore' });
      waitForProcessExit(pid, 10_000);
      const dead = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 10_000 });
      expect(dead.tmuxFailed).toEqual([]);
    } finally {
      process.env.PATH = previousPath;
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }, 45_000);

  it('waits for an unidentified holder to release the socket during a root sweep', () => {
    // The root sweep used to fail closed on the first scan whenever ps
    // inspection failed and the kill-server'd server still held its socket fd
    // (CI run 51683366393 bun-test 11/12, job 159770277138; PR #6166 run
    // 51717472546 job 159875865037). A holder that exits shortly after must be
    // waited out within the shared budget and then corroborated by the socket
    // probes; a holder that stays is still retained by the next test.
    const dir = root('/tmp/bmx-reaper-holder-settle-');
    const socket = join(dir, 'tmux-0', 'botmux');
    mkdirSync(dirname(socket), { recursive: true });
    const holder = spawn(process.execPath, ['-e', `
      const net = require('node:net');
      require('node:fs').writeFileSync('/proc/self/comm', 'tmux: server');
      const server = net.createServer(() => {});
      server.listen(${JSON.stringify(socket)}, () => {
        setTimeout(() => server.close(() => process.exit(0)), 1_500);
      });
    `], { stdio: 'ignore' });
    children.add(holder);
    try {
      const tableDeadline = Date.now() + 5_000;
      while (Date.now() < tableDeadline) {
        try {
          if (readFileSync('/proc/net/unix', 'utf8').includes(socket)) break;
        } catch { /* /proc is always present on Linux */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(readFileSync('/proc/net/unix', 'utf8')).toContain(socket);
      const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
      writeFileSync(serverLog, completedIntent(socket, 999999));
      const fakeBin = join(dir, 'fakebin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

      const previousPath = process.env.PATH;
      process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
      let result: ReturnType<typeof reapRegisteredTestProcesses>;
      try {
        result = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 8_000 });
      } finally {
        process.env.PATH = previousPath;
      }
      expect(result.tmuxFailed).toEqual([]);
      waitForProcessExit(holder.pid!, 5_000);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL');
      }
    }
  }, 30_000);

  it('retries a structurally incomplete scan even without a known holder', () => {
    // CI run 51750625211: an incomplete /proc pass creates inspection_unknown
    // for every intent, but no known holder means the old settle loop never runs.
    // Two initial scans fail, then the first settle retry gets a complete scan.
    const dir = root('/tmp/bmx-reaper-scan-retry-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), completedIntent(socket, 999999));
    let scanCount = 0;
    const discoverTmuxServers = () => {
      scanCount += 1;
      const scanComplete = scanCount > 2;
      return {
        ok: scanComplete,
        refs: [],
        scanComplete,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
      };
    };

    const result = reapRegisteredTestProcesses(dir, {
      tmux: realTmux!,
      reconcileDeadlineMs: 1_000,
      discoverTmuxServers,
    });

    expect(result.tmuxFailed).toEqual([]);
    expect(scanCount).toBeGreaterThan(2);
  });

  it('keeps inspection_unknown when structural scans stay incomplete through the budget', () => {
    const dir = root('/tmp/bmx-reaper-scan-incomplete-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), completedIntent(socket, 999999));
    let scanCount = 0;
    const discoverTmuxServers = () => {
      scanCount += 1;
      return {
        ok: false,
        refs: [],
        scanComplete: false,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
      };
    };

    const result = reapRegisteredTestProcesses(dir, {
      tmux: realTmux!,
      reconcileDeadlineMs: 100,
      discoverTmuxServers,
    });

    expect(result.tmuxFailed).toEqual([{ pid: 0, identity: 'inspection_unknown', socket }]);
    expect(scanCount).toBeGreaterThan(2);
  });

  it('surfaces structured scan errors once in the result and stderr', () => {
    const dir = root('/tmp/bmx-reaper-scan-errors-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), completedIntent(socket, 999999));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = reapRegisteredTestProcesses(dir, {
        tmux: realTmux!,
        reconcileDeadlineMs: 50,
        discoverTmuxServers: () => ({
          ok: false,
          refs: [],
          scanComplete: false,
          holderSockets: new Set<string>(),
          unknownHolderSockets: new Set<string>(),
          scanErrors: [{
            op: 'readProcFd', code: 'EACCES', message: 'permission denied', pid: 12345,
          }],
        }),
      });
      expect(result.scanErrors).toEqual([
        expect.objectContaining({ op: 'readProcFd', code: 'EACCES', pid: 12345 }),
      ]);
      const writes = stderr.mock.calls.map(call => String(call[0])).join('\n');
      expect(writes).toContain('readProcFd');
      expect(writes).toContain('EACCES');
      // Deduplicated across the repeated settle sweeps.
      expect(stderr.mock.calls.filter(call => String(call[0]).includes('readProcFd'))).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it('does not globally veto when an unrelated same-uid tmux holder denies fd access', () => {
    // Shared self-hosted hosts run other jobs' tmux servers as the same uid.
    // A non-dumpable one makes /proc/<pid>/fd EACCES; it holds a FOREIGN socket
    // outside this root's intent set, so it must not mark this root unknown.
    const dir = root('/tmp/bmx-reaper-foreign-holder-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), completedIntent(socket, 999999));
    const foreignDir = mkdtempSync('/tmp/bmx-foreign-holder-');
    const foreignSocket = join(foreignDir, 'f');
    const holder = spawn('python3', ['-c', [
      'import ctypes, os, socket, time',
      'ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)',
      "os.write(os.open('/proc/self/comm', os.O_WRONLY), b'tmux: server')",
      `s = socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(foreignSocket)}); s.listen(1)`,
      'time.sleep(20)',
    ].join('\n')], { stdio: 'ignore' });
    try {
      const tableDeadline = Date.now() + 5_000;
      while (Date.now() < tableDeadline) {
        try { if (readFileSync('/proc/net/unix', 'utf8').includes(foreignSocket)) break; } catch { /* retry */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      const result = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 500 });
      expect(result.tmuxFailed).toEqual([]);
      // On hosts where ptrace still permits fd read (e.g. root with cap), the
      // foreign holder is simply unrelated; when EACCES is observed it must be
      // recorded but stay scoped to that pid.
      const denied = (result.scanErrors ?? []).some(e => e.op === 'readProcFd' && e.code === 'EACCES' && e.pid === holder.pid);
      if (denied) {
        expect(result.scanErrors?.some(e => e.pid === holder.pid)).toBe(true);
      }
    } finally {
      try { holder.kill('SIGKILL'); } catch { /* gone */ }
      rmSync(foreignDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps a failure when a late server follows an unterminated intent's snapshot", () => {
    // The third scan is complete with no holder, then a real tmux starts before
    // reapingCandidates consumes that snapshot. Without a done record the client
    // lifecycle is still unproven: return startup_unsettled and retain the root,
    // never report clean while that late server is alive.
    const dir = root('/tmp/bmx-reaper-final-snapshot-race-');
    const socket = join(dir, 'tmux-0', 'botmux');
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), `pending\t${socket}\t999999\n`);
    let scanCount = 0;
    let latePid: number | undefined;
    const discoverTmuxServers = () => {
      scanCount += 1;
      if (scanCount <= 2) {
        return {
          ok: false,
          refs: [],
          scanComplete: false,
          holderSockets: new Set<string>(),
          unknownHolderSockets: new Set<string>(),
        };
      }
      const complete = {
        ok: true,
        refs: [],
        scanComplete: true,
        holderSockets: new Set<string>(),
        unknownHolderSockets: new Set<string>(),
      };
      if (latePid === undefined) latePid = startServer(socket);
      return complete;
    };

    try {
      const result = reapRegisteredTestProcesses(dir, {
        tmux: realTmux!,
        startupCapMs: 100,
        reconcileDeadlineMs: 1_000,
        discoverTmuxServers,
      });
      expect(result.tmuxFailed).toEqual([{ pid: 0, identity: 'startup_unsettled', socket }]);
      expect(latePid).toBeDefined();
      expect(alive(latePid!)).toBe(true);
    } finally {
      if (latePid && alive(latePid)) killPrivateTmuxServer(realTmux!, socket);
    }
  });

  it('keeps a socket that acquires a new holder after an earlier proof in the same sweep', () => {
    // Review P1: one socket's ps identity failure must not create unresolved
    // rows for an unrelated holder-less socket, and a socket proven clean early
    // in a long settle loop must not stay cleared after a late holder binds it.
    const dir = root('/tmp/bmx-reaper-late-holder-');
    const socketT = join(dir, 'tmux-0', 't');
    const socketS = join(dir, 'tmux-0', 's');
    mkdirSync(dirname(socketT), { recursive: true });
    const holderScript = (socket: string, delayMs: number) => `
      const net = require('node:net');
      require('node:fs').writeFileSync('/proc/self/comm', 'tmux: server');
      const server = net.createServer(() => {});
      setTimeout(() => server.listen(${JSON.stringify(socket)}), ${delayMs});
    `;
    const holderT = spawn(process.execPath, ['-e', holderScript(socketT, 0)], { stdio: 'ignore' });
    const holderS = spawn(process.execPath, ['-e', holderScript(socketS, 500)], { stdio: 'ignore' });
    children.add(holderT);
    children.add(holderS);
    try {
      const waitForSocket = (socket: string) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            if (readFileSync('/proc/net/unix', 'utf8').includes(socket)) return true;
          } catch { /* /proc is always present on Linux */ }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
        return false;
      };
      expect(waitForSocket(socketT)).toBe(true);
      const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
      writeFileSync(serverLog, completedIntent(socketT, 999999) + completedIntent(socketS, 999998));
      const fakeBin = join(dir, 'fakebin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

      const previousPath = process.env.PATH;
      process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
      let result: ReturnType<typeof reapRegisteredTestProcesses>;
      try {
        result = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 5_000 });
      } finally {
        process.env.PATH = previousPath;
      }

      const failedSockets = result.tmuxFailed
        .filter(ref => ref.identity === 'inspection_unknown')
        .map(ref => ref.socket)
        .sort();
      // T held throughout; S had no holder on the first scan but binds mid-wait.
      expect(failedSockets).toEqual([socketS, socketT].sort());
      expect(processExited(holderT.pid!)).toBe(false);
      expect(processExited(holderS.pid!)).toBe(false);
    } finally {
      for (const holder of [holderT, holderS]) {
        if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      }
    }
  }, 20_000);

  it("keeps the late client's root when another unknown holder keeps re-sweeping after the cap", () => {
    // Review P1: the startup-cap verdict is terminal. The holder-settle loop
    // rebuilds tmuxFailed from discovery, so an unrelated temporary holder T
    // keeps the loop sweeping after the cap and would erase the verdict for a
    // live pending client S that binds only later. The root must still be
    // retained while S's client is alive.
    const dir = root('/tmp/bmx-reaper-startup-overlap-');
    const socketT = join(dir, 'tmux-0', 't');
    const socketS = join(dir, 'tmux-0', 's');
    mkdirSync(dirname(socketT), { recursive: true });
    const holderScript = (socket: string, bindDelayMs: number, exitAfterMs: number) => `
      const net = require('node:net');
      require('node:fs').writeFileSync('/proc/self/comm', 'tmux: server');
      const server = net.createServer(() => {});
      setTimeout(() => server.listen(${JSON.stringify(socket)}, () => {
        if (${exitAfterMs} > 0) {
          setTimeout(() => server.close(() => process.exit(0)), ${exitAfterMs});
        }
      }), ${bindDelayMs});
    `;
    // T is an unidentified holder that releases after the startup cap; S's
    // announcing client stays alive and binds only after the sweep loop ends.
    const holderT = spawn(process.execPath, ['-e', holderScript(socketT, 0, 1500)], { stdio: 'ignore' });
    const lateS = spawn(process.execPath, ['-e', holderScript(socketS, 3000, 0)], { stdio: 'ignore' });
    children.add(holderT);
    children.add(lateS);
    try {
      const tableDeadline = Date.now() + 5_000;
      while (Date.now() < tableDeadline) {
        try {
          if (readFileSync('/proc/net/unix', 'utf8').includes(socketT)) break;
        } catch { /* /proc is always present on Linux */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(readFileSync('/proc/net/unix', 'utf8')).toContain(socketT);
      const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
      writeFileSync(serverLog,
        `pending\t${socketT}\t${holderT.pid}\npending\t${socketS}\t${lateS.pid}\n`);
      const fakeBin = join(dir, 'fakebin');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

      const previousPath = process.env.PATH;
      let result: ReturnType<typeof reapRegisteredTestProcesses>;
      try {
        process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
        result = reapRegisteredTestProcesses(dir, {
          tmux: realTmux!,
          startupCapMs: 1_000,
          reconcileDeadlineMs: 8_000,
        });
      } finally {
        process.env.PATH = previousPath;
      }

      // A final structural inspection failure also keeps the root and already
      // covers S, so the final merge intentionally does not add a duplicate
      // startup_unsettled row. Under a complete scan S retains the startup row;
      // under persistent host inspection failure either identity is fail-closed.
      const socketFailures = result.tmuxFailed.filter(ref => ref.socket === socketS);
      expect(socketFailures).toHaveLength(1);
      expect(processExited(lateS.pid!)).toBe(false);

      // The late bind really happens after the sweep returned: the alive
      // client was not settled, so reporting success would leak its server.
      const bindDeadline = Date.now() + 6_000;
      let bound = false;
      while (Date.now() < bindDeadline) {
        try {
          if (readFileSync('/proc/net/unix', 'utf8').includes(socketS)) {
            bound = true;
            break;
          }
        } catch { /* /proc is always present on Linux */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(bound).toBe(true);
    } finally {
      for (const holder of [holderT, lateS]) {
        if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      }
    }
  }, 20_000);

  it('root sweep clears a dead socket but retains an unlinked live holder when identity inspection fails', () => {
    // A missing socket pathname is not proof of process death: Linux can keep
    // the original /proc/net/unix path and the server fd after unlink. Force ps
    // to fail so discovery sees the live holder but cannot establish its start
    // identity. The dead target has no holder and two real absence answers, so
    // only that target may be reconciled; the unlinked live target must retain
    // inspection_unknown and its cleanup evidence.
    const dir = root('/tmp/bmx-reaper-root-sweep-prove-');
    const deadSocket = join(dir, 'tmux-0', 'dead');
    const liveSocket = join(dir, 'tmux-0', 'live-unlinked');
    const deadPid = startServer(deadSocket);
    const livePid = startServer(liveSocket);
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME),
      completedIntent(deadSocket, 999999) + completedIntent(liveSocket, 999999));
    const fakeBin = join(dir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

    const killed = spawnSync(realTmux!, ['-S', deadSocket, 'kill-server'], { stdio: 'ignore' });
    expect(killed.status).toBe(0);
    // The client can return before the server process exits; sweeping in that
    // window would still see the dead socket's holder.
    waitForProcessExit(deadPid, 10_000);
    rmSync(liveSocket, { force: true });

    const previousPath = process.env.PATH;
    let result: ReturnType<typeof reapRegisteredTestProcesses>;
    try {
      process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
      result = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 5_000 });
    } finally {
      process.env.PATH = previousPath;
    }
    const liveAliveAfterSweep = alive(livePid);
    const liveIdentity = serverIdentities.get(livePid);
    if (liveIdentity && testProcessIdentity(livePid) === liveIdentity) {
      try { process.kill(livePid, 'SIGKILL'); } catch { /* already gone */ }
    }

    expect(result.tmuxFailed).toEqual([{ pid: 0, identity: 'inspection_unknown', socket: liveSocket }]);
    expect(liveAliveAfterSweep).toBe(true);
    expect(alive(deadPid)).toBe(false);
  }, 20_000);

  it('treats an unreaped zombie as exited in the kill-server wait', () => {
    // A daemonized tmux server can be reparented to a subreaper that never
    // reaps adopted orphans. kill(pid, 0) still succeeds for a Z process even
    // though its fds are closed, so the exit wait must read /proc/<pid>/stat.
    // Python deliberately does not waitpid(): the JS child watcher reaps a
    // zombie spawned through shell->exec before the test can observe Z.
    const dir = root('/tmp/bmx-reaper-zombie-exit-');
    const receipt = join(dir, 'zombie.pid');
    const parent = spawn('python3', ['-u', '-c', `import os, time
pid = os.fork()
if pid == 0:
    os._exit(0)
with open(${JSON.stringify(receipt)}, 'w') as f:
    f.write(str(pid))
time.sleep(60)
`], { detached: true, stdio: 'ignore' });
    children.add(parent);
    let zombiePid = 0;
    let state = '';
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          zombiePid = Number(readFileSync(receipt, 'utf8').trim());
        } catch { /* pid file not written yet */ }
        if (zombiePid > 0) {
          try {
            const stat = readFileSync(`/proc/${zombiePid}/stat`, 'utf8');
            state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          if (state === 'Z') break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(zombiePid).toBeGreaterThan(1);
      // Positive control: the fixture really is an unreaped zombie, not a
      // process that was reaped before the assertion.
      expect(state).toBe('Z');
      // Returns immediately for a zombie; a kill(pid, 0)-based wait would
      // instead burn the full timeout and fail inside the helper.
      waitForProcessExit(zombiePid, 2_000);
    } finally {
      try { process.kill(-parent.pid!, 'SIGKILL'); } catch { /* group already gone */ }
    }
  }, 15_000);

  it('root sweep retains an unidentified old holder beside a recognized replacement on the same socket', () => {
    // Unlink does not kill the old server, so a replacement can bind the same
    // pathname with a second inode. The recognized replacement must not hide
    // the old holder's identity failure: both are discovered under one socket,
    // but only the replacement has a reapable ref.
    const dir = root('/tmp/bmx-reaper-replacement-holder-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const oldPid = startServer(socket);
    rmSync(socket, { force: true });
    const replacementPid = startServer(socket);
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), completedIntent(socket, 999999));

    const previousPath = process.env.PATH;
    const fakeBin = join(dir, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'ps'), `#!/bin/sh
if [ "\$2" = "${oldPid}" ]; then
  exit 2
fi
PATH=${JSON.stringify(previousPath ?? '')}
export PATH
exec ps "\$@"
`, { mode: 0o755 });

    let result: ReturnType<typeof reapRegisteredTestProcesses>;
    try {
      process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
      result = reapRegisteredTestProcesses(dir, { tmux: realTmux!, reconcileDeadlineMs: 5_000 });
    } finally {
      process.env.PATH = previousPath;
    }
    const oldAliveAfterSweep = alive(oldPid);
    const replacementAliveAfterSweep = alive(replacementPid);
    const oldIdentity = serverIdentities.get(oldPid);
    if (oldIdentity && testProcessIdentity(oldPid) === oldIdentity) {
      try { process.kill(oldPid, 'SIGKILL'); } catch { /* already gone */ }
    }

    expect(result.tmuxFailed).toEqual([{ pid: 0, identity: 'inspection_unknown', socket }]);
    expect(oldAliveAfterSweep).toBe(true);
    expect(replacementAliveAfterSweep).toBe(false);
  }, 20_000);

  it('resolveTmuxBinary skips the fence shim and finds the real binary', () => {
    const dir = root('/tmp/bmx-resolve-tmux-');
    const shimDir = join(dir, 'shim');
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(shimDir, 'tmux'), '#!/bin/sh\necho refusing host tmux socket\n', { mode: 0o755 });
    // Only the refusing shim is reachable: the runner must fail closed (null)
    // rather than probe through a binary that cannot answer private sockets.
    expect(resolveTmuxBinary({ PATH: `${shimDir}:${dir}/does-not-exist` })).toBeNull();
    // The real binary later on PATH is selected once the marker shim is skipped.
    expect(resolveTmuxBinary({ PATH: `${shimDir}:${dirname(realTmux!)}` })).toBe(realTmux);
  });

  it('waits out slow loaded probes when corroborating death (wide reconcile window)', () => {
    // CI run 46784109087 bun-test (1/2): the Bun shard runs one process per
    // file, four at a time on a 4-core runner; tmux probe spawns were slow
    // enough that the old 3s deadline / 2s probe timeout could not fit two
    // consecutive explicit not-running answers, so a kill-server status=0
    // left a transient inspection_unknown and failed afterEach in
    // worker-traex-startup-readiness. Drive reconcile directly with a wrapper
    // whose absence probe sleeps 3s (beyond the old 2s probe timeout, inside
    // the new 4s timeout / 12s deadline): two consecutive proofs clear it.
    const dir = root('/tmp/bmx-reconcile-window-');
    const socket = join(dir, 'tmux-0', 'botmux');
    const slowAbsence = join(dir, 'tmux-slow-absence');
    writeFileSync(slowAbsence, `#!/bin/sh
if [ "$3" = "display-message" ]; then
  sleep 3
  echo "no server running on ${socket}" >&2
  exit 1
fi
exit 0
`, { mode: 0o755 });
    const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
    const result = {
      ok: false,
      killServerStatus: 0,
      killServerError: undefined,
      tmuxFailed: [{ pid: 0, identity: 'inspection_unknown', socket }],
    };
    const t0 = Date.now();
    const reconciled = reconcileSocketInspection(result, slowAbsence, socket, env);
    expect(Date.now() - t0).toBeGreaterThan(5_000); // two slow probes really ran
    expect(reconciled.tmuxFailed).toEqual([]);
    expect(reconciled.ok).toBe(true);
  }, 30_000);

  it('classifies socket probe responses into responding / not-running / unknown', () => {
    const dir = root('/tmp/bmx-probe-state-');
    const socket = join(dir, 'sock');
    const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };

    // Explicit missing-socket diagnostic from the real tmux binary -> not-running.
    expect(socketProbeState('tmux', socket, env)).toBe('not-running');

    // Wrapper: exit 0 with a positive pid -> responding; garbage pid -> unknown.
    const responding = join(dir, 'tmux-responding');
    writeFileSync(responding, `#!/bin/sh\nif [ "$3" = "display-message" ]; then echo 12345; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    expect(socketProbeState(responding, socket, env)).toBe('responding');

    const garbage = join(dir, 'tmux-garbage');
    writeFileSync(garbage, `#!/bin/sh\nif [ "$3" = "display-message" ]; then echo not-a-pid; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    expect(socketProbeState(garbage, socket, env)).toBe('unknown');

    // Wrapper: non-zero with an unrecognized error -> unknown (not death proof).
    const weird = join(dir, 'tmux-weird');
    writeFileSync(weird, `#!/bin/sh\nif [ "$3" = "display-message" ]; then echo "weird load error" >&2; exit 2; fi\nexit 0\n`, { mode: 0o755 });
    expect(socketProbeState(weird, socket, env)).toBe('unknown');

    // Wrapper: explicit no-server diagnostic -> not-running.
    const noserver = join(dir, 'tmux-noserver');
    writeFileSync(noserver, `#!/bin/sh\nif [ "$3" = "display-message" ]; then echo "no server running on ${socket}" >&2; exit 1; fi\nexit 0\n`, { mode: 0o755 });
    expect(socketProbeState(noserver, socket, env)).toBe('not-running');

    // Wrapper: permission-denied diagnostic must NOT be classified as absent
    // (Kimi R8 P2-2): access denied says nothing about server existence.
    const denied = join(dir, 'tmux-denied');
    writeFileSync(denied, `#!/bin/sh\nif [ "$3" = "display-message" ]; then echo "error connecting to ${socket} (Permission denied)" >&2; exit 1; fi\nexit 0\n`, { mode: 0o755 });
    expect(socketProbeState(denied, socket, env)).toBe('unknown');
  }, 30_000);

  it('treats a probe timeout as unknown rather than death (Kimi R7 P2)', () => {
    const dir = root('/tmp/bmx-probe-timeout-');
    const socket = join(dir, 'sock');
    const slow = join(dir, 'tmux-slow');
    // exec so spawnSync's timeout kills the sleep directly; exceeds the 2s probe timeout.
    writeFileSync(slow, `#!/bin/sh\nif [ "$3" = "display-message" ]; then exec sleep 5; fi\nexit 0\n`, { mode: 0o755 });
    const t0 = Date.now();
    expect(socketProbeState(slow, socket, { ...process.env })).toBe('unknown');
    expect(Date.now() - t0).toBeLessThan(4_000); // timed out at ~2s, did not wait 5s
  }, 30_000);

  it('fails closed when the tmux executable cannot be spawned (ENOENT)', () => {
    // Kimi R9 P2: a spawn error (missing tmux binary) is recorded in
    // killServerError but not tmuxFailed; the settled wrapper must promote it
    // to an explicit failure so callers retain the root instead of reporting
    // success with an empty failure list.
    const dir = root('/tmp/bmx-reaper-enoent-');
    const socket = join(dir, 'tmux-0', 'botmux');
    mkdirSync(dirname(socket), { recursive: true });
    writeFileSync(socket, ''); // pre-existing socket path, mirroring the cleanup scenario
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    writeFileSync(serverLog, '');
    const missingTmux = join(dir, 'no-such-tmux-bin');
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog, TMUX: undefined, TMUX_PANE: undefined };

    const result = killPrivateTmuxServerSettled(missingTmux, socket, { env });

    expect(result.ok).toBe(false);
    expect(result.tmuxFailed.length).toBeGreaterThan(0);
    expect(result.tmuxFailed.some(f => f.identity.startsWith('spawn_error:'))).toBe(true);
    expect(result.killServerError).toBeTruthy();
  });

  it('reaps through the fence registry after the custom socket directory is deleted', () => {
    const scratch = root('/tmp/bmx-reaper-scratch-');
    const fence = createTmuxFence({ ...process.env, BOTMUX_TMUX_FENCE_PARENT: scratch });
    const env = { ...process.env };
    applyTmuxFenceEnv(fence, env);
    expect(fence.binDir).not.toBeNull();
    const custom = root('/tmp/bmx-reaper-custom-socket-');
    const socket = join(custom, 'socket');
    const shim = join(fence.binDir!, 'tmux');
    const pid = startServer(socket, shim);
    expect(readFileSync(join(fence.root, TMUX_SERVER_LOG_BASENAME), 'utf8')).toContain(`pending\t${socket}`);

    rmSync(custom, { recursive: true, force: true });
    expect(existsSync(socket)).toBe(false);
    teardownTmuxFence(fence);

    expect(alive(pid)).toBe(false);
    expect(existsSync(fence.root)).toBe(false);
    expect(env.BOTMUX_TMUX_SERVER_LOG).toContain(fence.root);
  });

  it('rechecks a pending socket after its announcing client exits in a single sweep', async () => {
    for (let round = 0; round < 8; round++) {
      const dir = root('/tmp/bmx-reaper-client-exit-');
      const socket = join(dir, 'socket');
      const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
      writeFileSync(serverLog, '');
      const delayedReal = join(dir, 'delayed-real-tmux');
      writeFileSync(delayedReal, `#!/bin/sh\nsleep 1\nexec ${JSON.stringify(realTmux!)} "$@"\n`, { mode: 0o755 });
      const shim = join(dir, 'tmux');
      writeFileSync(shim, tmuxFenceShimScript(delayedReal, [], join(dir, 'denied.log'), serverLog), { mode: 0o755 });
      chmodSync(shim, 0o755);
      const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
      const client = spawn(shim, ['-S', socket, 'new-session', '-d', '-s', 'late', 'sleep 60'], {
        stdio: 'ignore', detached: true, env,
      });
      children.add(client);
      const exited = once(client, 'exit');
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (readFileSync(serverLog, 'utf8').includes(`pending\t${socket}\t${client.pid}\t`)) break;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        expect(readFileSync(serverLog, 'utf8')).toContain(`pending\t${socket}\t${client.pid}\t`);
        const result = reapRegisteredTestProcesses(dir);
        await exited;
        expect(result.tmuxFailed).toEqual([]);
        const query = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], {
          encoding: 'utf8', env, timeout: 3_000,
        });
        expect(query.status, `round ${round}: ${query.stdout}\n${query.stderr}`).not.toBe(0);
      } finally {
        if (client.exitCode === null && client.signalCode === null) {
          client.kill('SIGKILL');
          await exited;
        }
        const query = spawnSync(realTmux!, ['-S', socket, 'display-message', '-p', '#{pid}'], {
          encoding: 'utf8', env, timeout: 3_000,
        });
        if (query.status === 0) {
          const pid = Number(query.stdout.trim());
          serverIdentities.set(pid, testProcessIdentity(pid));
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 120_000);

  it('refuses to signal a pid whose recorded start identity does not match', () => {
    const dir = root('/tmp/bmx-reaper-identity-');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.add(child);
    expect(child.pid).toBeGreaterThan(1);
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), `${child.pid}\tnot-the-live-start-identity\t/tmp/private-socket\n`);

    const result = reapRegisteredTestProcesses(dir);

    expect(result.tmuxFailed).toEqual([]);
    expect(alive(child.pid!)).toBe(true);
    child.kill('SIGKILL');
  });

  it('reaps sandbox processes by their unique script path after the directory is gone', async () => {
    const registry = root('/tmp/bmx-reaper-sandbox-registry-');
    const lab = root('/tmp/sbx-life-reaper-');
    const script = join(lab, 'fake-cli');
    const ready = join(registry, 'fake-cli-ready');
    writeFileSync(script, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(ready)}, '1');\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const env = { ...process.env, BOTMUX_TEST_SANDBOX_SCRIPT_LOG: join(registry, 'sandbox-scripts.log') };
    registerSandboxScriptForCleanup(script, env);
    const child = spawn(process.execPath, [script], { stdio: 'ignore' });
    children.add(child);
    expect(child.pid).toBeGreaterThan(1);
    for (let attempt = 0; attempt < 100 && !existsSync(ready); attempt++) {
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    expect(existsSync(ready)).toBe(true);
    rmSync(lab, { recursive: true, force: true });

    const result = reapRegisteredTestProcesses(registry);

    expect(result.sandboxFailed).toEqual([]);
    expect(result.sandboxPids).toContain(child.pid);
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    expect(child.signalCode).toBe('SIGKILL');
  });

  it('uses the fenced env registry when the socket vanished before direct cleanup', () => {
    const registry = root('/tmp/bmx-reaper-env-registry-');
    const custom = root('/tmp/bmx-reaper-env-socket-');
    const socket = join(custom, 'socket');
    const pid = startServer(socket);
    const env = { ...process.env, BOTMUX_TMUX_SERVER_LOG: join(registry, TMUX_SERVER_LOG_BASENAME) };
    registerTmuxServer(realTmux!, socket, { env });
    rmSync(custom, { recursive: true, force: true });
    const wrapper = join(registry, 'tmux-fails-kill');
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "-S" ] && [ "$3" = "kill-server" ]; then exit 42; fi\nexec ${JSON.stringify(realTmux!)} "$@"\n`);
    chmodSync(wrapper, 0o755);

    const result = killPrivateTmuxServer(wrapper, socket, { env });

    expect(result.ok).toBe(true);
    expect(alive(pid)).toBe(false);
  });

  it('keeps cleanup failed when ps inspection fails instead of proving death', () => {
    const dir = root('/tmp/bmx-reaper-ps-failure-');
    const fakeBin = join(dir, 'bin');
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.add(child);
    const identity = testProcessIdentity(child.pid!);
    expect(identity).not.toBeNull();
    writeFileSync(join(dir, TMUX_SERVER_LOG_BASENAME), `${child.pid}\t${identity}\t/tmp/private-socket\n`);
    const previousPath = process.env.PATH;
    let result: ReturnType<typeof reapRegisteredTestProcesses>;
    try {
      process.env.PATH = fakeBin;
      result = reapRegisteredTestProcesses(dir);
    } finally {
      process.env.PATH = previousPath;
    }

    expect(result!.tmuxFailed.map(ref => ref.pid)).toContain(child.pid);
    expect(alive(child.pid!)).toBe(true);
    child.kill('SIGKILL');
  });

  it('records a terminal intent only after the exec client exits', async () => {
    const dir = root('/tmp/bmx-reaper-intent-done-');
    const fakeReal = join(dir, 'real-tmux');
    const clientPidFile = join(dir, 'client.pid');
    const clientArgsFile = join(dir, 'client.args');
    const allowExit = join(dir, 'allow-exit');
    const clientFinished = join(dir, 'client-finished');
    writeFileSync(fakeReal, `#!/bin/sh
printf '%s\\n' "$$" > ${JSON.stringify(clientPidFile)}
printf '%s\\n' "$@" > ${JSON.stringify(clientArgsFile)}
while [ ! -f ${JSON.stringify(allowExit)} ]; do sleep 0.02; done
printf 'done\\n' > ${JSON.stringify(clientFinished)}
`, { mode: 0o755 });
    const socket = join(dir, 'socket');
    const serverLog = join(dir, TMUX_SERVER_LOG_BASENAME);
    const shim = join(dir, 'tmux');
    writeFileSync(shim, tmuxFenceShimScript(fakeReal, [], join(dir, 'denied.log'), serverLog), { mode: 0o755 });
    const client = spawn(shim, ['-S', socket, 'new-session', '-d'], { stdio: 'ignore' });
    children.add(client);
    const exited = once(client, 'exit');
    try {
      const startDeadline = Date.now() + 5_000;
      while (!existsSync(clientPidFile) && Date.now() < startDeadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(existsSync(clientPidFile)).toBe(true);
      expect(Number(readFileSync(clientPidFile, 'utf8'))).toBe(client.pid);
      expect(readFileSync(clientArgsFile, 'utf8').split('\n').filter(Boolean))
        .toEqual(['-S', socket, 'new-session', '-d']);
      expect(readFileSync(serverLog, 'utf8')).toContain(`pending\t${socket}\t${client.pid}\t`);
      expect(readFileSync(serverLog, 'utf8')).not.toContain(`done\t${socket}\t${client.pid}\t`);

      writeFileSync(allowExit, '');
      await exited;
      const doneDeadline = Date.now() + 5_000;
      let terminal = false;
      while (Date.now() < doneDeadline) {
        if (readFileSync(serverLog, 'utf8').includes(`done\t${socket}\t${client.pid}\t`)) {
          terminal = true;
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(terminal).toBe(true);
      const records = readFileSync(serverLog, 'utf8').split('\n');
      const pendingToken = records.find(line => line.startsWith(`pending\t${socket}\t${client.pid}\t`))?.split('\t')[3];
      const doneToken = records.find(line => line.startsWith(`done\t${socket}\t${client.pid}\t`))?.split('\t')[3];
      expect(doneToken).toBe(pendingToken);
      expect(existsSync(clientFinished)).toBe(true);
    } finally {
      if (client.exitCode === null && client.signalCode === null) client.kill('SIGKILL');
    }
  });

  it('execs the real client so a caller timeout cannot leave it running behind the shim', () => {
    const dir = root('/tmp/bmx-reaper-exec-timeout-');
    const fakeReal = join(dir, 'real-tmux');
    const marker = join(dir, 'client-finished');
    const clientPidFile = join(dir, 'client.pid');
    writeFileSync(fakeReal, `#!/bin/sh
if [ "$3" = "display-message" ]; then echo 1; exit 0; fi
echo $$ > ${JSON.stringify(clientPidFile)}
sleep 1
echo done > ${JSON.stringify(marker)}
`);
    chmodSync(fakeReal, 0o755);
    const shim = join(dir, 'tmux');
    writeFileSync(shim, tmuxFenceShimScript(fakeReal, [], join(dir, 'denied.log'), join(dir, TMUX_SERVER_LOG_BASENAME)));
    chmodSync(shim, 0o755);

    const result = spawnSync(shim, ['-S', join(dir, 'socket'), 'new-session', '-d'], {
      encoding: 'utf8', timeout: 100, killSignal: 'SIGKILL',
    });
    if (existsSync(clientPidFile)) {
      const pid = Number(readFileSync(clientPidFile, 'utf8'));
      serverIdentities.set(pid, testProcessIdentity(pid));
    }
    expect(result.signal).toBe('SIGKILL');
    for (let attempt = 0; attempt < 20; attempt++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75);
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe('non-Linux lsof discovery', () => {
  it('matches only requested private sockets and refuses unknown identities', () => {
    const output = [
      'p42', 'ctmux: server', 'n/tmp/private-socket (deleted)',
      'p43', 'ctmux: server', 'n/tmp/unrelated-socket',
      'p44', 'ctmux: server', 'n/tmp/unknown-identity',
    ].join('\n');
    const identity = (pid: number) => pid === 44 ? null : `start-${pid}|tmux: server`;

    const found = parseLsofTmuxServers(output, new Set(['/tmp/private-socket']), identity);
    expect(found).toEqual({ ok: true, refs: [{ pid: 42, identity: 'start-42|tmux: server', socket: '/tmp/private-socket' }] });

    const unknown = parseLsofTmuxServers(output, new Set(['/tmp/private-socket', '/tmp/unknown-identity']), identity);
    expect(unknown.ok).toBe(false);
    expect(unknown.refs.map(ref => ref.pid)).toEqual([42]);
  });
});

// 源码结构护栏(K4)：scripts/test-process-reaper.mjs 是手写 .d.mts 声明面，
// TS 测试/helper 经该声明导入；新增导出若漏声明，tsconfig.typecheck 又不覆盖
// 全部测试 helper 时，bun run build 会绿但真实 tsc 报 TS2724（Kimi R4 P2-2）。
// 这里机器校验运行时导出与声明面一致。
describe('test-process-reaper declaration drift', () => {
  it('declares every runtime export in the hand-written .d.mts', async () => {
    const runtime = await import('../scripts/test-process-reaper.mjs');
    const declarations = readFileSync(new URL('../scripts/test-process-reaper.d.mts', import.meta.url), 'utf8');
    for (const name of Object.keys(runtime)) {
      expect(declarations).toMatch(new RegExp(`export declare (?:function|const) ${name}\\b`));
    }
    expect(typeof runtime.killPrivateTmuxServerSettled).toBe('function');
  });
});

describe('unix table socket classification', () => {
  it('parses listener state separately from connected rows and strips deleted suffix', () => {
    // AF_UNIX listeners stay in SS_UNCONNECTED (St=01); accepted/client
    // connected sockets are St=03 but carry the same pathname in /proc/net/unix.
    const socket = '/tmp/bmx-sock';
    const table = [
      'Num RefCount Protocol Flags Type St Inode Path',
      `ffff: 00000002 00000000 00010000 0001 01 111 ${socket}`,
      `ffff: 00000003 00000000 00000000 0001 03 222 ${socket}`,
      `ffff: 00000002 00000000 00010000 0001 01 333 ${socket} (deleted)`,
    ].join('\n');
    const parsed = parseUnixSocketTable(table, new Set([socket]));
    expect(parsed.inodeToSocket.get('111')).toBe(socket);
    expect(parsed.inodeToSocket.get('222')).toBe(socket);
    expect(parsed.inodeToSocket.get('333')).toBe(socket);
    expect([...parsed.listenerInodes].sort()).toEqual(['111', '333']);
  });

  it('flags an unmapped listener inode even when a replacement inode is mapped', () => {
    // Old unlinked EACCES holder (inode 100) + readable replacement (inode 101)
    // on the same path: per-inode mapping keeps the old listener uncertainty.
    const socket = '/tmp/bmx-sock';
    const inodeToSocket = new Map([['100', socket], ['101', socket]]);
    const unknown = new Set<string>();
    classifyPresentInodes(
      inodeToSocket,
      new Set(['101']),
      unknown,
    );
    expect([...unknown]).toEqual([socket]);
  });

  it('flags an unmapped connected (accepted) inode held by an uninspectable process', () => {
    // Kimi review 6510791523 P2: an accepted St=03 row can belong to a live
    // server whose fd scan is EACCES (the listener row may already be gone).
    // "No listener row" is not proof of death, so the unmapped inode blocks.
    const socket = '/tmp/bmx-accepted';
    const inodeToSocket = new Map([['222', socket]]);
    const unknown = new Set<string>();
    classifyPresentInodes(inodeToSocket, new Set(), unknown);
    expect([...unknown]).toEqual([socket]);
  });

  it('does not flag present inodes mapped to a readable tmux server fd', () => {
    const socket = '/tmp/bmx-sock';
    const inodeToSocket = new Map([['100', socket], ['222', socket]]);
    const unknown = new Set<string>();
    classifyPresentInodes(
      inodeToSocket,
      new Set(['100', '222']),
      unknown,
    );
    expect(unknown.size).toBe(0);
  });

  it('does not veto a path with no table rows despite an unrelated uninspectable pid', () => {
    const socket = '/tmp/bmx-absent';
    const inodeToSocket = new Map<string, string>();
    const unknown = new Set<string>();
    classifyPresentInodes(inodeToSocket, new Set(), unknown);
    expect(unknown.size).toBe(0);
    expect(absenceEligibleSockets([socket], true, unknown).has(socket)).toBe(true);
  });
});

describe.skipIf(!linux || !realTmux)('reconcile holder-evidence gating', () => {
  it('keeps holder-backed unknown when the socket is not absence-eligible', () => {
    // A pathname probe can say not-running while an unlinked old holder still
    // keeps the socket inode alive; eligibility (complete scan, no holder
    // evidence) must gate clearing.
    const socket = join(mkdtempSync('/tmp/bmx-eligibility-'), 'sock');
    const result = {
      ok: false,
      killServerStatus: 0,
      tmuxFailed: [{ pid: 0, identity: 'inspection_unknown' as const, socket }],
    };
    const gated = reconcileSocketInspection(result, realTmux!, socket, process.env, 2_000, new Set());
    expect(gated.tmuxFailed).toHaveLength(1);

    const eligible = reconcileSocketInspection(result, realTmux!, socket, process.env, 5_000, new Set([socket]));
    expect(eligible.tmuxFailed).toEqual([]);
  });
});

describe('absence probe eligibility', () => {
  it('blocks any holder-backed unknown socket without explicit reap proof', () => {
    // Covers ps-unknown live/unlinked holders and EACCES holders alike:
    // pathname not-running cannot prove their inode is gone.
    const socket = '/tmp/bmx-live-holder';
    const eligible = absenceEligibleSockets([socket], true, new Set([socket]));
    expect(eligible.has(socket)).toBe(false);
  });

  it('blocks a path whose present inode has no readable holder', () => {
    const socket = '/tmp/bmx-replacement';
    const inodeToSocket = new Map([['7', socket]]);
    const unknown = new Set<string>();
    classifyPresentInodes(inodeToSocket, new Set(), unknown);
    const eligible = absenceEligibleSockets([socket], true, unknown);
    expect(eligible.has(socket)).toBe(false);
  });

  it('allows a socket with no holder uncertainty even if its table entry lingers', () => {
    // A known identified holder was reaped; the pathname probe may corroborate.
    const socket = '/tmp/bmx-reaped';
    const eligible = absenceEligibleSockets([socket], true, new Set());
    expect(eligible.has(socket)).toBe(true);
  });

  it('allows an absent socket when no holder uncertainty exists', () => {
    const socket = '/tmp/bmx-dead';
    const eligible = absenceEligibleSockets([socket], true, new Set());
    expect(eligible.has(socket)).toBe(true);
  });

  it('returns empty for an incomplete scan', () => {
    const eligible = absenceEligibleSockets(['/x'], false, new Set());
    expect(eligible.size).toBe(0);
  });
});
