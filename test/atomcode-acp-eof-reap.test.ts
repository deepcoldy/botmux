import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

type SpawnOwnedFn = (
  executable: string,
  args: readonly string[],
  runtime: { cwd: string; env: NodeJS.ProcessEnv; beforeStart?: (pid: number) => void },
) => ChildProcessByStdio<Writable, Readable, Readable>;

let spawnOverride: SpawnOwnedFn | undefined;

vi.mock('../src/services/constrained-invocation/native-process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/constrained-invocation/native-process.js')>();
  return {
    ...actual,
    spawnOwnedModelProcess: (
      executable: string,
      args: readonly string[],
      runtime: { cwd: string; env: NodeJS.ProcessEnv; beforeStart?: (pid: number) => void },
    ) => {
      if (spawnOverride) return spawnOverride(executable, args, runtime);
      return actual.spawnOwnedModelProcess(executable, args, runtime);
    },
  };
});

import { AtomcodeAcpSession } from '../src/services/atomcode-acp.js';

const tempDirs: string[] = [];
const extraPidsToClean = new Set<number>();
// Every detached fake ACP process group is registered synchronously at spawn so
// a failed or timed-out test still reaps the whole group (including helper
// children spawned in the same group) in afterEach, without relying on the
// success-path session.close()/PID registration.
const spawnedGroups: ChildProcessByStdio<Writable, Readable, Readable>[] = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for expected ACP state');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

/** Direct detached spawn without an extra shell holding fd 1 open, so when the
 *  fake ACP process closes stdout (fd 1) while staying alive in its own process
 *  group, the parent receives a real OS stdout EOF and must reap the group. */
function installDirectDetachedSpawn(
  onSpawn?: (child: ChildProcessByStdio<Writable, Readable, Readable>) => void,
) {
  const spawned: ChildProcessByStdio<Writable, Readable, Readable>[] = [];
  spawnOverride = (executable, args, runtime) => {
    const child = spawn(executable, [...args], {
      cwd: runtime.cwd,
      env: runtime.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    }) as ChildProcessByStdio<Writable, Readable, Readable>;
    spawned.push(child);
    spawnedGroups.push(child);
    onSpawn?.(child);
    return child;
  };
  return spawned;
}

const FAKE_ACP_SCRIPT = `
import { appendFileSync, closeSync, openSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { devNull } from 'node:os';

const logFile = process.env.FAKE_ACP_LOG;
const leaseFile = process.env.FAKE_ACP_LEASE;
const log = entry => {
  if (logFile) appendFileSync(logFile, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + '\\n');
};
log({ event: 'spawn', args: process.argv.slice(2) });

let holdsLease = false;
const acquireLease = () => {
  if (!leaseFile || holdsLease) return true;
  try {
    const fd = openSync(leaseFile, 'wx');
    closeSync(fd);
    holdsLease = true;
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw err;
  }
};
const releaseLease = () => {
  if (!leaseFile || !holdsLease) return;
  holdsLease = false;
  try { unlinkSync(leaseFile); } catch {}
};

const ignoreTerm = process.env.FAKE_ACP_IGNORE_TERM === '1';
if (ignoreTerm) {
  process.on('SIGTERM', () => { log({ event: 'sigterm_ignored' }); });
} else {
  process.on('SIGTERM', () => { releaseLease(); process.exit(143); });
}
process.on('SIGINT', () => { releaseLease(); process.exit(130); });
process.on('exit', releaseLease);

const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const writeErr = text => process.stderr.write(text);

const configOptions = [
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: process.argv.includes('--dangerously-skip-permissions') ? 'bypass' : 'build',
    options: [
      { value: 'build', name: 'Build' },
      { value: 'bypass', name: 'Auto' },
    ],
  },
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'model-a',
    options: [
      { value: 'model-a', name: 'model-a' },
      { value: 'model-b', name: 'model-b' },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'off',
    options: [
      { value: 'off', name: 'Off' },
      { value: 'high', name: 'High' },
    ],
  },
];

let sessionId = 'acp-eof-session-1';
let keepAliveTimer;
const keepAlive = () => {
  if (!keepAliveTimer) keepAliveTimer = setInterval(() => {}, 10_000);
};
const closeStdoutFd = () => {
  try {
    closeSync(1);
    // Keep fd 1 occupied after closing the pipe. Otherwise libuv can reuse it
    // for an internal handle and abort before the fake child writes stderr.
    openSync(devNull, 'w');
    log({ event: 'stdout_closed' });
  } catch (err) {
    log({ event: 'stdout_close_error', error: String(err) });
  }
};

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const msg = JSON.parse(line);
  log({ method: msg.method, id: msg.id });
  const { method, id, params } = msg;

  if (method === 'test/stdout-observed') {
    process.stderr.write('crash after stdout eof\\n', () => process.exit(1));
    continue;
  }

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
      },
    });
    continue;
  }

  if (method === 'session/new') {
    if (!acquireLease()) {
      send({ id, error: { code: -32602, message: 'Invalid params', data: 'session is active in another atomcode process; close it before resuming' } });
      continue;
    }
    send({ id, result: { sessionId, configOptions } });
    continue;
  }

  if (method === 'session/resume' || method === 'session/load') {
    if (!acquireLease()) {
      send({ id, error: { code: -32602, message: 'Invalid params', data: 'session is active in another atomcode process; close it before resuming' } });
      continue;
    }
    sessionId = params.sessionId;
    send({ id, result: { sessionId, configOptions } });
    continue;
  }

  if (method === 'session/set_config_option') {
    const opt = configOptions.find(o => o.id === params.configId);
    if (!opt || !opt.options.some(o => o.value === params.value)) {
      send({ id, error: { code: -32602, message: 'Invalid config value' } });
      continue;
    }
    opt.currentValue = params.value;
    send({ id, result: { configOptions } });
    continue;
  }

  if (method === 'session/close') {
    log({ event: 'session_close_received' });
    releaseLease();
    send({ id, result: {} });
    continue;
  }

  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? '';

    if (text === 'eof-and-hang-with-child') {
      // Spawn a same-process-group helper that holds no stdout/stderr so it
      // tests process-group reaping + .lease release on premature stdout EOF.
      const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
        stdio: 'ignore',
      });
      log({ event: 'group_child_spawned', childPid: helper.pid });
      writeErr('stderr-before-eof\\n');
      keepAlive();
      closeStdoutFd();
      // Delayed stderr tail arrives during the bounded drain window after stdout EOF.
      setTimeout(() => {
        writeErr('stderr-after-eof-tail\\n');
        log({ event: 'delayed_stderr_written' });
      }, 25);
      continue;
    }

    if (text === 'eof-with-flooding-stderr') {
      keepAlive();
      closeStdoutFd();
      let n = 0;
      const flood = setInterval(() => {
        n += 1;
        writeErr('flood-line-' + n + '\\n');
      }, 15);
      flood.unref?.();
      continue;
    }

    if (text === 'eof-then-fast-exit') {
      closeStdoutFd();
      continue;
    }

    if (text === 'hang-for-stdout-error') {
      keepAlive();
      writeErr('transport-stderr-context\\n');
      log({ event: 'prompt_hanging' });
      continue;
    }

    if (text === 'reply-then-idle-eof-hang') {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'm1',
            content: { type: 'text', text: 'turn1-ok' },
          },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      keepAlive();
      const delayMs = Number(process.env.FAKE_ACP_IDLE_EOF_DELAY_MS ?? '40');
      setTimeout(() => {
        writeErr('idle-stdout-eof-diag\\n');
        closeStdoutFd();
      }, delayMs);
      continue;
    }

    // Normal echo response
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-echo',
          content: { type: 'text', text: 'echo:' + text },
        },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
  }
}
`;

function createFakeAcp(extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-eof-'));
  tempDirs.push(root);
  const scriptPath = join(root, 'fake-acp.mjs');
  const logFile = join(root, 'acp.log');
  const leaseFile = join(root, 'session.lease');
  const bin = join(root, 'atomcode');
  writeFileSync(scriptPath, FAKE_ACP_SCRIPT, 'utf8');
  // Use `node` (not process.execPath) to run the fake ACP script: under `bun test`,
  // Bun's own process.stdout duplicates fd 1 internally on first write so closeSync(1)
  // would not deliver an OS-level pipe EOF while the child stays alive.
  writeFileSync(bin, `#!/bin/sh\nexec node ${JSON.stringify(scriptPath)} "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    root,
    bin,
    logFile,
    leaseFile,
    env: {
      ...process.env,
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_LEASE: leaseFile,
      ...extraEnv,
    },
    readLog: (): Array<Record<string, any>> => {
      try {
        return readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

afterEach(() => {
  spawnOverride = undefined;
  // Reap every detached fake ACP group (leader plus same-group helpers) even
  // when the test failed or timed out before its success-path PID registration.
  for (const child of spawnedGroups.splice(0)) {
    if (!child.pid) continue;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch { /* group already gone */ }
  }
  for (const pid of extraPidsToClean) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  extraPidsToClean.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('AtomcodeAcpConnection premature stdout EOF, reaping, and wireClosed request safety', () => {
  it('fails closed on premature stdout EOF during a timeout-less prompt, retains delayed stderr, reaps the process group + lease, and resumes cleanly', async () => {
    installDirectDetachedSpawn();
    const f = createFakeAcp();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const startedAt = Date.now();
      await expect(session.runTurn({
        content: 'eof-and-hang-with-child',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(
        /atomcode_acp_stdout_eof:[\s\S]*stderr-before-eof[\s\S]*stderr-after-eof-tail/,
      );
      expect(Date.now() - startedAt).toBeLessThan(3_000);

      const entries = f.readLog();
      const firstSpawn = entries.find(e => e.event === 'spawn');
      const groupChild = entries.find(e => e.event === 'group_child_spawned');
      expect(typeof firstSpawn?.pid).toBe('number');
      expect(typeof groupChild?.childPid).toBe('number');
      extraPidsToClean.add(firstSpawn!.pid);
      extraPidsToClean.add(groupChild!.childPid);

      // Entire process group must be reaped and the exclusive .lease released before runTurn settles.
      expect(isPidAlive(firstSpawn!.pid)).toBe(false);
      expect(isPidAlive(groupChild!.childPid)).toBe(false);
      expect(existsSync(f.leaseFile)).toBe(false);

      // Subsequent turn must resume cleanly on a fresh process without lease contention.
      const recovered = await session.runTurn({
        content: 'after-eof-reap',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(recovered.content).toBe('echo:after-eof-reap');
      const spawns = f.readLog().filter(e => e.event === 'spawn');
      expect(spawns).toHaveLength(2);
      expect(spawns[1]!.pid).not.toBe(firstSpawn!.pid);
    } finally {
      await session.close(false);
    }
  });

  it('escalates to SIGKILL and reaps the process group when a child ignores SIGTERM after premature stdout EOF', async () => {
    installDirectDetachedSpawn();
    const f = createFakeAcp({ FAKE_ACP_IGNORE_TERM: '1' });
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const startedAt = Date.now();
      await expect(session.runTurn({
        content: 'eof-and-hang-with-child',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_stdout_eof/);
      expect(Date.now() - startedAt).toBeLessThan(4_000);

      const entries = f.readLog();
      const firstSpawn = entries.find(e => e.event === 'spawn');
      const groupChild = entries.find(e => e.event === 'group_child_spawned');
      expect(entries.some(e => e.event === 'sigterm_ignored')).toBe(true);
      expect(typeof firstSpawn?.pid).toBe('number');
      expect(typeof groupChild?.childPid).toBe('number');
      extraPidsToClean.add(firstSpawn!.pid);
      extraPidsToClean.add(groupChild!.childPid);
      expect(isPidAlive(firstSpawn!.pid)).toBe(false);
      expect(isPidAlive(groupChild!.childPid)).toBe(false);
    } finally {
      await session.close(false);
    }
  });

  it('bounds stderr drain renewal to EXIT_STDIO_DRAIN_MAX_MS when stdout hits EOF and stderr keeps streaming', async () => {
    installDirectDetachedSpawn();
    const f = createFakeAcp();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const startedAt = Date.now();
      await expect(session.runTurn({
        content: 'eof-with-flooding-stderr',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_stdout_eof:.*flood-line-/);
      const elapsed = Date.now() - startedAt;
      // Drain hard cap is 500ms; teardown must settle well before any multi-second stall.
      expect(elapsed).toBeGreaterThanOrEqual(400);
      expect(elapsed).toBeLessThan(3_000);

      const spawnEntry = f.readLog().find(e => e.event === 'spawn');
      expect(typeof spawnEntry?.pid).toBe('number');
      expect(isPidAlive(spawnEntry!.pid)).toBe(false);
    } finally {
      await session.close(false);
    }
  });

  it('preserves atomcode_acp_process_exited and stderr diagnostics when stdout closes right before a normal crash exit', async () => {
    // Only let the real child exit once the parent has observed EOF. Keep the
    // parent's drain clock still while the OS delivers stderr and exit events.
    installDirectDetachedSpawn(child => {
      child.stdout.once('end', () => child.stdin.write('{"method":"test/stdout-observed"}\n'));
    });
    const f = createFakeAcp();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    vi.useFakeTimers();
    try {
      await expect(session.runTurn({
        content: 'eof-then-fast-exit',
        onUserInput: async () => ({}),
      }, new AbortController().signal)).rejects.toThrow(
        /atomcode_acp_process_exited:.*crash after stdout eof/,
      );
    } finally {
      vi.useRealTimers();
      await session.close(false);
    }
  });

  it('fails closed with atomcode_acp_transport_closed on stdout stream error before wireClosed and ignores post-close stdout errors', async () => {
    const spawned = installDirectDetachedSpawn();
    const f = createFakeAcp();
    const session = new AtomcodeAcpSession({
      executable: f.bin,
      cwd: f.root,
      env: f.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const turnPromise = session.runTurn({
        content: 'hang-for-stdout-error',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      await waitFor(() => f.readLog().some(e => e.event === 'prompt_hanging'));
      const child = spawned[0]!;
      expect(child).toBeDefined();
      child.stdout.emit('error', new Error('EIO_STDOUT_READ'));

      await expect(turnPromise).rejects.toThrow(/atomcode_acp_transport_closed/);
      expect(isPidAlive(child.pid!)).toBe(false);

      // Emitting another stdout error after wireClosed must be ignored without throwing.
      expect(() => child.stdout.emit('error', new Error('LATE_POST_CLOSE_ERR'))).not.toThrow();
    } finally {
      await session.close(false);
    }
  });

  it('rejects reusing an idle warm connection whose stdout just hit EOF (even inside the drain window) and skips session/close on graceful close', async () => {
    // Sub-case A: inside the 50ms drain window, runTurn() must not reuse the half-dead connection.
    const spawnedA = installDirectDetachedSpawn();
    const fA = createFakeAcp({ FAKE_ACP_IDLE_EOF_DELAY_MS: '40' });
    const sessionA = new AtomcodeAcpSession({
      executable: fA.bin,
      cwd: fA.root,
      env: fA.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const t1 = await sessionA.runTurn({
        content: 'reply-then-idle-eof-hang',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(t1.content).toBe('turn1-ok');
      const child1 = spawnedA[0]!;
      const pid1 = child1.pid!;

      // Wait until stdout reaches EOF, then immediately verify updateRuntimeConfig()
      // does NOT treat the half-dead connection as warm-reusable and issue Turn 2
      // synchronously (still inside the 50ms drain window before failure is finalized).
      const turn2AndConfig = await new Promise<{
        cfgRes: Awaited<ReturnType<AtomcodeAcpSession['updateRuntimeConfig']>>;
        turn2: Awaited<ReturnType<AtomcodeAcpSession['runTurn']>>;
      }>((resolve, reject) => {
        child1.stdout.once('end', () => {
          const cfgPromise = sessionA.updateRuntimeConfig({ effort: 'high' });
          const turn2Promise = sessionA.runTurn({
            content: 'turn2-must-respawn',
            onUserInput: async () => ({}),
          }, new AbortController().signal);
          Promise.all([cfgPromise, turn2Promise]).then(
            ([cfgRes, turn2]) => resolve({ cfgRes, turn2 }),
            reject,
          );
        });
      });

      expect(turn2AndConfig.cfgRes).toEqual({ status: 'future_only', reason: 'cli_next_turn' });
      expect(turn2AndConfig.turn2.content).toBe('echo:turn2-must-respawn');
      expect(isPidAlive(pid1)).toBe(false);

      const entriesA = fA.readLog();
      const spawnsA = entriesA.filter(e => e.event === 'spawn');
      expect(spawnsA).toHaveLength(2);
      expect(spawnsA[1]!.pid).not.toBe(pid1);
      // Old half-dead process must NOT receive a live set_config_option or the second session/prompt.
      const promptsToOldPid = entriesA.filter(e => e.pid === pid1 && e.method === 'session/prompt');
      expect(promptsToOldPid).toHaveLength(1);
      const setConfigsToOldPid = entriesA.filter(e => e.pid === pid1 && e.method === 'session/set_config_option');
      expect(setConfigsToOldPid).toHaveLength(0);
    } finally {
      await sessionA.close(false);
    }

    // Sub-case B: inside the 50ms drain window, graceful close(true) must skip
    // session/close instead of waiting 6s for CLOSE_REQUEST_TIMEOUT_MS.
    const spawnedB = installDirectDetachedSpawn();
    const fB = createFakeAcp({ FAKE_ACP_IDLE_EOF_DELAY_MS: '40' });
    const sessionB = new AtomcodeAcpSession({
      executable: fB.bin,
      cwd: fB.root,
      env: fB.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const t1 = await sessionB.runTurn({
        content: 'reply-then-idle-eof-hang',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(t1.content).toBe('turn1-ok');
      const childB = spawnedB[0]!;
      const pidB = childB.pid!;

      const closeDurationMs = await new Promise<number>((resolve, reject) => {
        childB.stdout.once('end', () => {
          const tClose = Date.now();
          sessionB.close(true).then(() => resolve(Date.now() - tClose), reject);
        });
      });

      // Must finish promptly without waiting 6000ms for a doomed session/close RPC.
      expect(closeDurationMs).toBeLessThan(3_000);
      expect(isPidAlive(pidB)).toBe(false);
      expect(fB.readLog().some(e => e.method === 'session/close')).toBe(false);
    } finally {
      await sessionB.close(false);
    }

    // Sub-case C: after the drain window expires while idle, the dead-stdout child
    // is reaped in the background automatically without any new turn.
    const spawnedC = installDirectDetachedSpawn();
    const fC = createFakeAcp({ FAKE_ACP_IDLE_EOF_DELAY_MS: '30' });
    const sessionC = new AtomcodeAcpSession({
      executable: fC.bin,
      cwd: fC.root,
      env: fC.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      await sessionC.runTurn({
        content: 'reply-then-idle-eof-hang',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      const pidC = spawnedC[0]!.pid!;
      await waitFor(() => !isPidAlive(pidC), 3_000);
      expect(existsSync(fC.leaseFile)).toBe(false);
    } finally {
      await sessionC.close(false);
    }
  });

  it('rejects request() immediately and clears its timeout when write fails after wireClosed becomes true or on sync stdin.write throw', async () => {
    const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: any, ...args: any[]) => {
      const handle = realSetTimeout(fn, ms, ...args);
      if (ms === 6_000) trackedTimers.add(handle);
      return handle;
    }) as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: any) => {
      if (handle !== undefined) trackedTimers.delete(handle);
      return realClearTimeout(handle);
    }) as typeof clearTimeout);

    // Sub-case A: invoke request() on a real connection after graceful close() has
    // transitioned it to wireClosed=true. Without pending.delete + clearTimeout + reject
    // in catch, fail() returns early on wireClosed and leaks both the Promise and timer.
    installDirectDetachedSpawn();
    const fA = createFakeAcp();
    const sessionA = new AtomcodeAcpSession({
      executable: fA.bin,
      cwd: fA.root,
      env: fA.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const t1 = await sessionA.runTurn({
        content: 'warm-up-for-wire-closed',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(t1.content).toBe('echo:warm-up-for-wire-closed');

      const conn = (sessionA as unknown as {
        connection?: {
          request: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
          pending: Map<number, unknown>;
        };
      }).connection;
      expect(conn).toBeDefined();

      await sessionA.close(true);
      trackedTimers.clear();

      const outcome = await Promise.race([
        conn!.request('session/set_config_option', { sessionId: 'acp-eof-session-1', configId: 'model', value: 'model-b' }, 6_000)
          .then(() => ({ kind: 'resolved' as const }))
          .catch((err: unknown) => ({ kind: 'rejected' as const, message: err instanceof Error ? err.message : String(err) })),
        new Promise<{ kind: 'hung' }>(resolve => realSetTimeout(() => resolve({ kind: 'hung' }), 500)),
      ]);
      expect(outcome).toEqual({ kind: 'rejected', message: 'atomcode_acp_closed' });
      expect(conn!.pending.size).toBe(0);
      expect(trackedTimers.size).toBe(0);
    } finally {
      await sessionA.close(false);
    }

    // Sub-case B: synchronous stdin.write() throw during a live warm RPC rejects cleanly,
    // clears its 6000ms timer, and tears down the child process.
    let injectedWriteFailure = false;
    const spawnedB = installDirectDetachedSpawn(child => {
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: any, ...rest: any[]) => {
        if (!injectedWriteFailure && typeof chunk === 'string' && chunk.includes('"session/set_config_option"')) {
          injectedWriteFailure = true;
          throw new Error('EPIPE_SYNC_WRITE');
        }
        return origWrite(chunk, ...rest);
      }) as typeof child.stdin.write;
    });
    const fB = createFakeAcp();
    const sessionB = new AtomcodeAcpSession({
      executable: fB.bin,
      cwd: fB.root,
      env: fB.env,
      permission: 'full',
      idleTimeoutMs: 30_000,
    });
    try {
      const t1 = await sessionB.runTurn({
        content: 'warm-up-sync-write',
        onUserInput: async () => ({}),
      }, new AbortController().signal);
      expect(t1.content).toBe('echo:warm-up-sync-write');
      const pidB = spawnedB[0]!.pid!;
      trackedTimers.clear();

      const res = await sessionB.updateRuntimeConfig({ model: 'model-b' });
      expect(injectedWriteFailure).toBe(true);
      expect(res).toEqual({ status: 'unavailable' });
      expect(trackedTimers.size).toBe(0);
      await waitFor(() => !isPidAlive(pidB), 3_000);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      await sessionB.close(false);
    }
  });
});
