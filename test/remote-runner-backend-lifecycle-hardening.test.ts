import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteRunnerBackend } from '../src/adapters/backend/remote-runner-backend.js';
import type {
  BackendTurnFailure,
  RemoteRunnerTurnHostContext,
} from '../src/adapters/backend/types.js';
import type {
  RemoteRunnerBackendState,
  RemoteRunnerCapability,
  RemoteRunnerOutboundMessage,
  RemoteRunnerOutboundMessageResult,
  RemoteRunnerPendingFinal,
  RemoteRunnerRecoveredTurn,
  RemoteRunnerSessionToolOperation,
  RemoteRunnerSessionToolResult,
} from '../src/adapters/backend/remote-runner-protocol.js';

const children: RemoteRunnerBackend[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-hardening-'));
  tempDirs.push(dir);
  return dir;
}

function writeProviderScript(dir: string, name: string, body: string): { scriptPath: string; logPath: string } {
  const scriptPath = join(dir, name);
  const logPath = join(dir, `${name}.commands.jsonl`);
  writeFileSync(scriptPath, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const LOG_PATH = ${JSON.stringify(logPath)};
const PROTOCOL = 'botmux.remote-runner';
const emit = (event) => {
  process.stdout.write(JSON.stringify({ protocol: PROTOCOL, version: 1, ...event }) + '\\n');
};
const emitRaw = (raw) => {
  process.stdout.write(raw);
};
const record = (cmd) => {
  fs.appendFileSync(LOG_PATH, JSON.stringify(cmd) + '\\n');
};

const rl = readline.createInterface({ input: process.stdin });
${body}
`, 'utf8');
  return { scriptPath, logPath };
}

function readRecordedCommands(logPath: string): Array<Record<string, unknown>> {
  try {
    const raw = readFileSync(logPath, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function createBackend(
  options: {
    expectedProvider?: string;
    requiredCapabilities?: readonly RemoteRunnerCapability[];
    handshakeTimeoutMs?: number;
    operationTimeoutMs?: number;
    sessionId?: string;
    initialState?: RemoteRunnerBackendState;
  } = {},
): RemoteRunnerBackend {
  const backend = new RemoteRunnerBackend(
    {
      expectedProvider: options.expectedProvider ?? 'hardening-provider',
      ...(options.requiredCapabilities ? { requiredCapabilities: options.requiredCapabilities } : {}),
      ...(options.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: options.handshakeTimeoutMs } : {}),
      ...(options.operationTimeoutMs !== undefined ? { operationTimeoutMs: options.operationTimeoutMs } : {}),
    },
    options.sessionId ?? 'session-hardening',
    options.initialState,
  );
  children.push(backend);
  return backend;
}

function spawnScript(
  backend: RemoteRunnerBackend,
  scriptPath: string,
  extraEnv: Record<string, string> = {},
): void {
  backend.spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    cols: 120,
    rows: 40,
    env: { ...process.env, ...extraEnv } as Record<string, string>,
  });
}

function once<T>(subscribe: (cb: (value: T) => void) => void): Promise<T> {
  return new Promise(resolve => subscribe(resolve));
}

afterEach(() => {
  for (const backend of children.splice(0)) backend.kill();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('RemoteRunnerBackend lifecycle teardown and zombie event fencing', () => {
  it('prevents ready resurrection when kill() runs during handshake or inside state/recovered callbacks', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'delayed-ready.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'terminal_input', 'turn_steer', 'final_ack'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
      pendingFinals: [{ turnId: 'turn-pending', content: 'zombie pending final' }],
    });
  }
});
`);

    const backend = createBackend();
    const readySpy = vi.fn();
    const pendingFinalSpy = vi.fn();
    backend.onReady(readySpy);
    backend.onPendingFinal(pendingFinalSpy);
    backend.onBackendState(() => {
      // Kill synchronously during initialize()'s applyState before this.ready = true.
      backend.kill();
    });
    const exited = once<void>(cb => backend.onExit(() => cb()));
    spawnScript(backend, scriptPath);

    await expect(backend.waitUntilReady()).rejects.toThrow(/exited before startup completed/i);
    await exited;
    // Allow any queued microtasks to drain.
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(readySpy).not.toHaveBeenCalled();
    expect(pendingFinalSpy).not.toHaveBeenCalled();
    expect(backend.activeTurnControls()).toEqual({ steer: false, interrupt: false });
    expect(backend.write('should-be-blocked')).toBe(false);
    await expect(backend.acknowledgeFinal('turn-pending')).resolves.toBe(false);
    await expect(backend.submitTurn({ turnId: 'turn-after-kill', content: 'blocked' })).resolves.toMatchObject({
      submitted: false,
      submissionDisposition: 'untouched',
    });
  });

  it('drops trailing zombie events in the same stdout chunk after kill() or failProtocol()', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'same-chunk-zombie.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    if (cmd.content === 'kill-on-first') {
      const first = JSON.stringify({ protocol: PROTOCOL, version: 1, type: 'progress', turnId: cmd.turnId, content: 'trigger-kill' });
      const second = JSON.stringify({ protocol: PROTOCOL, version: 1, type: 'final', turnId: cmd.turnId, content: 'zombie-final' });
      const third = JSON.stringify({ protocol: PROTOCOL, version: 1, type: 'access_url', url: 'https://example.invalid/zombie' });
      emitRaw(first + '\\n' + second + '\\n' + third + '\\n');
    } else if (cmd.content === 'protocol-fail-first') {
      const bad = JSON.stringify({ protocol: PROTOCOL, version: 1, type: 'progress', turnId: 'wrong-turn', content: 'bad' });
      const trailing = JSON.stringify({ protocol: PROTOCOL, version: 1, type: 'access_url', url: 'https://example.invalid/after-fail' });
      emitRaw(bad + '\\n' + trailing + '\\n');
    }
  }
});
`);

    // Case A: kill() inside onData callback stops the trailing final & access_url in the same chunk.
    const backendA = createBackend({ sessionId: 'session-chunk-kill' });
    const readyA = once<void>(cb => backendA.onReady(cb));
    const finalsA: string[] = [];
    const urlsA: string[] = [];
    backendA.onTurnFinal(text => finalsA.push(text));
    backendA.onAccessUrl(url => urlsA.push(url));
    backendA.onData(chunk => {
      if (chunk.includes('trigger-kill')) backendA.kill();
    });
    const exitedA = once<void>(cb => backendA.onExit(() => cb()));
    spawnScript(backendA, scriptPath);
    await readyA;
    await backendA.submitTurn({ turnId: 'turn-kill-chunk', content: 'kill-on-first' });
    await exitedA;
    expect(finalsA).toEqual([]);
    expect(urlsA).toEqual([]);

    // Case B: failProtocol() on the first event stops trailing events in the same chunk.
    const backendB = createBackend({ sessionId: 'session-chunk-fail' });
    const readyB = once<void>(cb => backendB.onReady(cb));
    const failuresB: BackendTurnFailure[] = [];
    const urlsB: string[] = [];
    backendB.onTurnFailure(f => failuresB.push(f));
    backendB.onAccessUrl(url => urlsB.push(url));
    const exitedB = once<void>(cb => backendB.onExit(() => cb()));
    spawnScript(backendB, scriptPath);
    await readyB;
    await backendB.submitTurn({ turnId: 'turn-fail-chunk', content: 'protocol-fail-first' });
    await exitedB;
    expect(failuresB).toEqual([expect.objectContaining({ code: 'remote_runner_protocol_error' })]);
    expect(urlsB).toEqual([]);
  });

  it('stops recovered-turn deferred event replay immediately when kill() runs during replay', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'recovered-replay-kill.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'turn_recovery'],
    });
  } else if (cmd.type === 'resume') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 3, remoteSessionId: 'remote-3' },
      recoveredTurn: { turnId: 'turn-rec', generation: 3, dispatchAttempt: 2 },
    });
    emit({ type: 'progress', turnId: 'turn-rec', content: 'first-deferred' });
    emit({ type: 'final', turnId: 'turn-rec', content: 'must-not-replay' });
  }
});
`);

    const initialState: RemoteRunnerBackendState = {
      version: 1,
      provider: 'hardening-provider',
      generation: 3,
      remoteSessionId: 'remote-3',
    };
    const backend = createBackend({
      requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'turn_recovery'],
      initialState,
    });
    const ready = once<void>(cb => backend.onReady(cb));
    const finals: string[] = [];
    const progress: string[] = [];
    backend.onTurnFinal(text => finals.push(text));
    backend.onData(chunk => {
      progress.push(chunk);
      backend.kill();
    });
    const exited = once<void>(cb => backend.onExit(() => cb()));
    spawnScript(backend, scriptPath);
    await ready;
    // Wait briefly so both deferred events arrive before host context restoration.
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(backend.setRecoveredTurnHostContext('turn-rec', {})).toBe(true);
    await exited;
    expect(progress).toEqual(['first-deferred']);
    expect(finals).toEqual([]);
    expect(backend.setRecoveredTurnHostContext('turn-rec', {})).toBe(false);
  });

  it('wakes pending interruptActiveTurn waiters immediately on kill() instead of hanging until deadline', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'slow-turn-ack.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'terminal_input'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  }
  // Intentionally do not ACK turn so submitTurn and interruptActiveTurn wait on the busy edge.
});
`);

    const backend = createBackend({ operationTimeoutMs: 10_000 });
    const ready = once<void>(cb => backend.onReady(cb));
    spawnScript(backend, scriptPath);
    await ready;

    const submission = backend.submitTurn({ turnId: 'turn-pending-edge', content: 'hang' });
    // Let submitTurn cross startupPromise and set activeTurnId.
    await new Promise(resolve => setTimeout(resolve, 20));

    const startedAt = Date.now();
    const interrupted = backend.interruptActiveTurn(startedAt + 10_000, { expectedTurnId: 'turn-pending-edge' });
    await new Promise(resolve => setTimeout(resolve, 20));
    backend.kill();

    const interruptResult = await interrupted;
    const elapsedMs = Date.now() - startedAt;
    expect(interruptResult).toEqual({ outcome: 'no_active_turn', turnId: 'turn-pending-edge' });
    expect(elapsedMs).toBeLessThan(2_000);

    await expect(submission).resolves.toMatchObject({
      submitted: false,
      submissionDisposition: 'dirty_unknown',
    });
  });

  it('validates pendingFinals final_ack capability before adopting recoveredTurn on ready', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'illegal-ready-order.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      // Advertises turn_recovery, intentionally omits final_ack.
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'turn_recovery'],
    });
  } else if (cmd.type === 'resume') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 5, remoteSessionId: 'remote-5' },
      recoveredTurn: { turnId: 'turn-should-not-adopt', generation: 5, dispatchAttempt: 1 },
      pendingFinals: [{ turnId: 'turn-unadvertised', content: 'illegal' }],
    });
  }
});
`);

    const backend = createBackend({
      initialState: {
        version: 1,
        provider: 'hardening-provider',
        generation: 5,
        remoteSessionId: 'remote-5',
      },
    });
    const recoveredSpy = vi.fn<(turn: RemoteRunnerRecoveredTurn) => void>();
    const acceptedSpy = vi.fn();
    const pendingFinalSpy = vi.fn<(final: RemoteRunnerPendingFinal) => void>();
    const readySpy = vi.fn();
    backend.onTurnRecovered(recoveredSpy);
    backend.onActiveTurnAccepted(acceptedSpy);
    backend.onPendingFinal(pendingFinalSpy);
    backend.onReady(readySpy);

    const exited = once<void>(cb => backend.onExit(() => cb()));
    spawnScript(backend, scriptPath);
    await expect(backend.waitUntilReady()).rejects.toThrow(/final_ack/);
    await exited;
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(recoveredSpy).not.toHaveBeenCalled();
    expect(acceptedSpy).not.toHaveBeenCalled();
    expect(pendingFinalSpy).not.toHaveBeenCalled();
    expect(readySpy).not.toHaveBeenCalled();
    expect(backend.activeTurnSteerReadiness()).toBe('none');
  });
});

describe('RemoteRunnerBackend transactional shutdown detach and explicit close fencing', () => {
  it('treats unexpected provider exit during prepareShutdownDetach drain as ambiguous turn failure and unblocks drain', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'crash-during-drain.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    setTimeout(() => process.exit(17), 120);
  }
});
`);

    const backend = createBackend({ operationTimeoutMs: 10_000 });
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: BackendTurnFailure[] = [];
    backend.onTurnFailure(f => failures.push(f));
    spawnScript(backend, scriptPath);
    await ready;

    await expect(backend.submitTurn({ turnId: 'turn-crash-drain', content: 'work' }))
      .resolves.toEqual({ submitted: true });

    const startedAt = Date.now();
    const detachResult = await backend.prepareShutdownDetach(10_000);
    const elapsedMs = Date.now() - startedAt;

    expect(detachResult.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(2_500);
    expect(failures).toEqual([expect.objectContaining({
      turnId: 'turn-crash-drain',
      code: 'provider_exited',
      status: 'ambiguous',
      retryable: false,
    })]);
    expect(readRecordedCommands(logPath).some(cmd => cmd.type === 'detach')).toBe(false);
  });

  it('aborts prepareShutdownDetach during drain immediately without sending detach and restores turn admission', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'slow-turn-for-abort.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    const delay = cmd.content === 'slow' ? 220 : 10;
    setTimeout(() => {
      emit({ type: 'final', turnId: cmd.turnId, content: 'done:' + cmd.content });
    }, delay);
  } else if (cmd.type === 'detach') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'detached' });
  } else if (cmd.type === 'reattach') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'ready' });
  }
});
`);

    const backend = createBackend({ operationTimeoutMs: 5_000 });
    const ready = once<void>(cb => backend.onReady(cb));
    const finals: string[] = [];
    backend.onTurnFinal(text => finals.push(text));
    spawnScript(backend, scriptPath);
    await ready;

    await expect(backend.submitTurn({ turnId: 'turn-slow', content: 'slow' }))
      .resolves.toEqual({ submitted: true });

    const startedAt = Date.now();
    const preparing = backend.prepareShutdownDetach(10_000);
    await new Promise(resolve => setTimeout(resolve, 30));

    // Abort while drain is still waiting for turn-slow.
    await expect(backend.abortShutdownDetach()).resolves.toEqual({ ok: true, taskId: null });
    await expect(preparing).resolves.toEqual({
      ok: false,
      taskId: null,
      error: 'shutdown_detach_aborted',
    });
    expect(Date.now() - startedAt).toBeLessThan(200);

    // Wait for turn-slow to settle; ensure no late detach was ever sent.
    await vi.waitFor(() => expect(finals).toContain('done:slow'));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(readRecordedCommands(logPath).some(cmd => cmd.type === 'detach')).toBe(false);

    // Admission must be restored for subsequent turns.
    await expect(backend.submitTurn({ turnId: 'turn-after-abort', content: 'fast' }))
      .resolves.toEqual({ submitted: true });
    await vi.waitFor(() => expect(finals).toContain('done:fast'));
  });

  it('recovers shutdownDetaching after invalid timeout or drain timeout without permanently locking admission', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'drain-timeout-recovery.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    const delay = cmd.content === 'slow-drain' ? 250 : 10;
    setTimeout(() => {
      emit({ type: 'final', turnId: cmd.turnId, content: 'ok:' + cmd.content });
    }, delay);
  }
});
`);

    const backend = createBackend({ operationTimeoutMs: 5_000 });
    const ready = once<void>(cb => backend.onReady(cb));
    const finals: string[] = [];
    backend.onTurnFinal(text => finals.push(text));
    spawnScript(backend, scriptPath);
    await ready;

    // 1. Invalid operationTimeoutMs fails before setting shutdownDetaching.
    await expect(backend.prepareShutdownDetach(1_000, 10)).resolves.toMatchObject({
      ok: false,
      taskId: null,
      error: expect.stringContaining('timeout is invalid'),
    });

    // 2. Drain timeout resets shutdownDetaching because detach was never sent.
    await expect(backend.submitTurn({ turnId: 'turn-slow-drain', content: 'slow-drain' }))
      .resolves.toEqual({ submitted: true });
    await expect(backend.prepareShutdownDetach(60)).resolves.toEqual({
      ok: false,
      taskId: null,
      error: 'active turn did not settle before detach',
    });
    expect(readRecordedCommands(logPath).some(cmd => cmd.type === 'detach')).toBe(false);

    // Wait for slow-drain to finish, then confirm admission is not deadlocked.
    await vi.waitFor(() => expect(finals).toContain('ok:slow-drain'));
    await expect(backend.submitTurn({ turnId: 'turn-next', content: 'next' }))
      .resolves.toEqual({ submitted: true });
    await vi.waitFor(() => expect(finals).toContain('ok:next'));
  });

  it('rejects invalid state returned on detached and closed acknowledgements without marking prepared', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'invalid-state-ack.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 5, remoteSessionId: 'remote-5' },
    });
  } else if (cmd.type === 'detach') {
    emit({
      type: 'status',
      requestId: cmd.requestId,
      status: 'detached',
      state: { version: 1, provider: 'hardening-provider', generation: 2, remoteSessionId: 'remote-5' },
    });
  } else if (cmd.type === 'cancel') {
    emit({
      type: 'status',
      requestId: cmd.requestId,
      status: 'closed',
      state: { version: 1, provider: 'hardening-provider', generation: 2, remoteSessionId: 'remote-5' },
    });
  }
});
`);

    // Case A: invalid state on detached.
    const backendDetach = createBackend({ sessionId: 'session-bad-detach-state' });
    const readyDetach = once<void>(cb => backendDetach.onReady(cb));
    spawnScript(backendDetach, scriptPath);
    await readyDetach;

    await expect(backendDetach.prepareShutdownDetach()).resolves.toMatchObject({
      ok: false,
      taskId: null,
      error: expect.stringContaining('invalid state while detaching'),
    });
    // Must not have latched shutdownDetachPrepared = true.
    await expect(backendDetach.prepareShutdownDetach()).resolves.toMatchObject({
      ok: false,
      taskId: null,
    });

    // Case B: invalid state on closed.
    const backendClose = createBackend({ sessionId: 'session-bad-close-state' });
    const readyClose = once<void>(cb => backendClose.onReady(cb));
    spawnScript(backendClose, scriptPath);
    await readyClose;

    await expect(backendClose.destroySession()).resolves.toMatchObject({
      ok: false,
      recovery: 'uncertain',
      admission: 'fenced',
      error: expect.stringContaining('invalid state while closing'),
    });
    // Must not have latched closePrepared = true.
    await expect(backendClose.destroySession()).resolves.toMatchObject({
      ok: false,
      recovery: 'uncertain',
      admission: 'fenced',
    });
  });

  it('enforces mutual exclusion between shutdown detach and explicit close, closeInFlight abort guard, and sticky closeOutcomeUncertain', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'close-detach-fences.mjs', `
let cancelCount = 0;
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'detach') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'detached' });
  } else if (cmd.type === 'reattach') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'ready' });
  } else if (cmd.type === 'cancel') {
    cancelCount++;
    const mode = process.env.CANCEL_MODE;
    if (mode === 'delayed-retryable') {
      setTimeout(() => {
        emit({
          type: 'failure',
          requestId: cmd.requestId,
          code: 'remote_close_not_applied',
          message: 'try later',
          status: 'failed',
          retryable: true,
        });
      }, 160);
    } else if (mode === 'timeout-then-retryable') {
      if (cancelCount === 1) {
        // Stall first cancel so destroySession times out and latches closeOutcomeUncertain.
        return;
      }
      emit({
        type: 'failure',
        requestId: cmd.requestId,
        code: 'remote_close_not_applied',
        message: 'retryable after uncertain',
        status: 'failed',
        retryable: true,
      });
    }
  }
});
`);

    // Case A: destroySession() is rejected while shutdown detach is prepared; abortShutdownDetach resets all flags.
    const backendA = createBackend({ sessionId: 'session-mutex-a' });
    const readyA = once<void>(cb => backendA.onReady(cb));
    spawnScript(backendA, scriptPath);
    await readyA;

    await expect(backendA.prepareShutdownDetach()).resolves.toEqual({ ok: true, taskId: null });
    await expect(backendA.destroySession()).resolves.toMatchObject({
      ok: false,
      error: 'shutdown_detach_in_progress',
      admission: 'fenced',
    });
    expect(readRecordedCommands(logPath).some(cmd => cmd.type === 'cancel')).toBe(false);
    await expect(backendA.abortShutdownDetach()).resolves.toEqual({ ok: true, taskId: null });

    // Case B: abortDestroySession() refuses while cancel is in-flight (closeInFlight === true).
    const backendB = createBackend({ sessionId: 'session-inflight-b', operationTimeoutMs: 2_000 });
    const readyB = once<void>(cb => backendB.onReady(cb));
    spawnScript(backendB, scriptPath, { CANCEL_MODE: 'delayed-retryable' });
    await readyB;

    const destroying = backendB.destroySession();
    await new Promise(resolve => setTimeout(resolve, 30));
    await expect(backendB.abortDestroySession()).resolves.toEqual({
      admissionRestored: false,
      reason: 'remote runner close outcome is not reversible',
    });
    await expect(backendB.abortShutdownDetach()).resolves.toEqual({
      ok: false,
      taskId: null,
      error: 'provider process is unavailable',
    });
    await expect(destroying).resolves.toMatchObject({
      ok: false,
      recovery: 'retryable',
      admission: 'restorable',
    });
    // Once settled as retryable, abortDestroySession succeeds.
    await expect(backendB.abortDestroySession()).resolves.toEqual({ admissionRestored: true });

    // Case C: once closeOutcomeUncertain is latched, a later retryable failure must NOT clear closing or restore admission.
    const backendC = createBackend({ sessionId: 'session-sticky-uncertain', operationTimeoutMs: 120 });
    const readyC = once<void>(cb => backendC.onReady(cb));
    spawnScript(backendC, scriptPath, { CANCEL_MODE: 'timeout-then-retryable' });
    await readyC;

    await expect(backendC.destroySession()).resolves.toMatchObject({
      ok: false,
      recovery: 'uncertain',
      admission: 'fenced',
    });
    // Retry receives a retryable failure from provider, but prior uncertain fence must remain sticky.
    await expect(backendC.destroySession()).resolves.toMatchObject({
      ok: false,
      recovery: 'uncertain',
      admission: 'fenced',
    });
    await expect(backendC.abortDestroySession()).resolves.toEqual({
      admissionRestored: false,
      reason: 'remote runner close outcome is not reversible',
    });
    await expect(backendC.submitTurn({ turnId: 'turn-blocked-uncertain', content: 'blocked' })).resolves.toMatchObject({
      submitted: false,
      submissionDisposition: 'untouched',
    });
  });

  it('coalesces concurrent destroySession calls and keeps abort fenced until cancel settles', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'concurrent-close.mjs', `
let cancelCount = 0;
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'cancel') {
    cancelCount++;
    if (cancelCount === 1) {
      setTimeout(() => emit({ type: 'status', requestId: cmd.requestId, status: 'closed' }), 180);
    } else {
      emit({
        type: 'failure',
        requestId: cmd.requestId,
        code: 'remote_close_not_applied',
        message: 'try later',
        status: 'failed',
        retryable: true,
      });
    }
  }
});
`);

    const backend = createBackend({ sessionId: 'session-concurrent-close' });
    const ready = once<void>(cb => backend.onReady(cb));
    spawnScript(backend, scriptPath);
    await ready;

    const firstClose = backend.destroySession();
    await vi.waitFor(() => expect(
      readRecordedCommands(logPath).some(cmd => cmd.type === 'cancel'),
    ).toBe(true));

    const secondClose = backend.destroySession();
    await expect(backend.abortDestroySession()).resolves.toEqual({
      admissionRestored: false,
      reason: 'remote runner close outcome is not reversible',
    });

    await expect(Promise.all([firstClose, secondClose])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(readRecordedCommands(logPath).filter(cmd => cmd.type === 'cancel')).toHaveLength(1);
  });

  it('refuses abortDestroySession while shutdown detach is draining', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'abort-detach-drain.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    setTimeout(() => emit({ type: 'final', turnId: cmd.turnId, content: 'done' }), 220);
  }
});
`);

    const backend = createBackend({ sessionId: 'session-abort-detach', operationTimeoutMs: 5_000 });
    const ready = once<void>(cb => backend.onReady(cb));
    spawnScript(backend, scriptPath);
    await ready;
    await backend.submitTurn({ turnId: 'turn-draining', content: 'slow' });

    const preparing = backend.prepareShutdownDetach(10_000);
    await new Promise(resolve => setTimeout(resolve, 30));
    await expect(backend.abortDestroySession()).resolves.toEqual({
      admissionRestored: false,
      reason: 'remote runner close outcome is not reversible',
    });

    await expect(backend.abortShutdownDetach()).resolves.toEqual({ ok: true, taskId: null });
    await expect(preparing).resolves.toMatchObject({
      ok: false,
      taskId: null,
      error: 'shutdown_detach_aborted',
    });
  });
});

describe('RemoteRunnerBackend outbound underflow and cross-dispatchAttempt isolation', () => {
  it('does not double-decrement pending outbound counter when returning an outbound result fails', async () => {
    const dir = createTempDir();
    const { scriptPath } = writeProviderScript(dir, 'outbound-double-decrement.mjs', `
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_final',
      ],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    // Emit two concurrent outbound messages: op-final and a sibling op-progress that stays in-flight.
    emit({
      type: 'outbound_message',
      operationId: 'op-final',
      turnId: cmd.turnId,
      generation: 1,
      content: 'final payload',
      responseKind: 'final',
      mention: 'none',
    });
    emit({
      type: 'outbound_message',
      operationId: 'op-progress',
      turnId: cmd.turnId,
      generation: 1,
      content: 'sibling progress',
      responseKind: 'progress',
      mention: 'none',
    });
  }
});
`);

    const backend = createBackend({
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_final',
      ],
    });
    const ready = once<void>(cb => backend.onReady(cb));
    const failures: BackendTurnFailure[] = [];
    backend.onTurnFailure(f => failures.push(f));

    let resolveFinalOp!: (res: RemoteRunnerOutboundMessageResult) => void;
    let progressOpStarted = false;
    backend.onOutboundMessage((message: RemoteRunnerOutboundMessage, _ctx: RemoteRunnerTurnHostContext) => {
      if (message.operationId === 'op-final') {
        return new Promise<RemoteRunnerOutboundMessageResult>(resolve => {
          resolveFinalOp = resolve;
        });
      }
      progressOpStarted = true;
      // Keep op-progress pending so outboundResultWrites must stay >= 1.
      return new Promise<RemoteRunnerOutboundMessageResult>(() => {});
    });

    spawnScript(backend, scriptPath);
    await ready;

    await expect(backend.submitTurn({ turnId: 'turn-underflow', content: 'go', dispatchAttempt: 1 }))
      .resolves.toEqual({ submitted: true });
    await vi.waitFor(() => expect(progressOpStarted && !!resolveFinalOp).toBe(true));

    // Resolve op-final as delivered, but make encoding outbound_message_result throw during this.send(),
    // exercising the .then -> .catch path. Without the single-settlement guard on settlePendingOutbound(),
    // the second decrement would underflow op-progress's pending count to 0 and cause failProtocol ->
    // emitTurnFailure to falsely claim finalOutboundDelivered: true while op-progress is still in-flight!
    const failingWireResult = {
      outcome: 'delivered' as const,
      messageId: 'om_final_delivered_1',
      toJSON() {
        throw new Error('simulated wire encode failure');
      },
    };
    resolveFinalOp(failingWireResult as unknown as RemoteRunnerOutboundMessageResult);

    await vi.waitFor(() => expect(failures).toHaveLength(1));
    expect(failures[0]).toMatchObject({
      turnId: 'turn-underflow',
      code: 'remote_runner_protocol_error',
      status: 'ambiguous',
    });
    expect(failures[0]?.finalOutboundDelivered).toBeUndefined();
    expect(failures[0]?.finalOutboundMessageId).toBeUndefined();
  });

  it('isolates stale session_tool callbacks across retried dispatchAttempts of the same turnId', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'session-tool-cross-attempt.mjs', `
let attempt = 0;
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'session_tool'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    attempt++;
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    if (attempt === 1) {
      emit({
        type: 'session_tool',
        operationId: 'tool-op-attempt-1',
        turnId: cmd.turnId,
        generation: 1,
        request: { tool: 'history', limit: 5, scope: 'thread' },
      });
      setTimeout(() => {
        emit({
          type: 'failure',
          turnId: cmd.turnId,
          code: 'attempt_one_failed',
          message: 'attempt 1 failed before tool returned',
          status: 'failed',
          retryable: true,
        });
      }, 40);
    } else if (attempt === 2) {
      emit({
        type: 'session_tool',
        operationId: 'tool-op-attempt-2',
        turnId: cmd.turnId,
        generation: 1,
        request: { tool: 'history', limit: 5, scope: 'thread' },
      });
      if (cmd.content === 'premature-final') {
        // Emit final while tool-op-attempt-2 is still pending; after stale attempt 1 settles,
        // hostResultWrites must still be 1 so this premature final MUST trigger protocol error.
        setTimeout(() => {
          emit({ type: 'final', turnId: cmd.turnId, content: 'premature-must-fail' });
        }, 120);
      }
    }
  } else if (cmd.type === 'session_tool_result' && cmd.operationId === 'tool-op-attempt-2') {
    emit({ type: 'final', turnId: cmd.turnId, content: 'attempt-2-clean-final' });
  }
});
`);

    // Scenario A: stale attempt-1 tool callback completes during attempt-2 -> must not leak result or unblock premature final.
    const backendA = createBackend({ sessionId: 'session-tool-attempt-a' });
    const readyA = once<void>(cb => backendA.onReady(cb));
    const resolversA = new Map<string, (res: RemoteRunnerSessionToolResult) => void>();
    const failuresA: BackendTurnFailure[] = [];
    const finalsA: string[] = [];
    backendA.onSessionTool((op: RemoteRunnerSessionToolOperation) => new Promise(resolve => {
      resolversA.set(op.operationId, resolve);
    }));
    backendA.onTurnFailure(f => failuresA.push(f));
    backendA.onTurnFinal(text => finalsA.push(text));
    spawnScript(backendA, scriptPath);
    await readyA;

    await backendA.submitTurn({ turnId: 'turn-same-id', content: 'attempt-1', dispatchAttempt: 1 });
    await vi.waitFor(() => expect(failuresA).toContainEqual(expect.objectContaining({ code: 'attempt_one_failed' })));
    expect(resolversA.has('tool-op-attempt-1')).toBe(true);

    await backendA.submitTurn({ turnId: 'turn-same-id', content: 'premature-final', dispatchAttempt: 2 });
    await vi.waitFor(() => expect(resolversA.has('tool-op-attempt-2')).toBe(true));

    // Resolve stale attempt 1 while attempt 2's tool is still pending.
    resolversA.get('tool-op-attempt-1')!({ outcome: 'completed', exitCode: 0, stdout: 'stale', stderr: '' });

    await vi.waitFor(() => expect(failuresA).toContainEqual(expect.objectContaining({
      turnId: 'turn-same-id',
      code: 'remote_runner_protocol_error',
    })));
    expect(finalsA).toEqual([]);
    const sentResultsA = readRecordedCommands(logPath).filter(cmd => cmd.type === 'session_tool_result');
    expect(sentResultsA.some(cmd => cmd.operationId === 'tool-op-attempt-1')).toBe(false);

    // Scenario B: stale attempt-1 tool callback settles cleanly without polluting attempt-2's normal completion.
    const dirB = createTempDir();
    const { scriptPath: scriptPathB, logPath: logPathB } = writeProviderScript(dirB, 'session-tool-cross-attempt-b.mjs', `
let attempt = 0;
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'session_tool'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    attempt++;
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    if (attempt === 1) {
      emit({
        type: 'session_tool',
        operationId: 'tool-op-attempt-1',
        turnId: cmd.turnId,
        generation: 1,
        request: { tool: 'history', limit: 5, scope: 'thread' },
      });
      setTimeout(() => {
        emit({
          type: 'failure',
          turnId: cmd.turnId,
          code: 'attempt_one_failed',
          message: 'attempt 1 failed',
          status: 'failed',
          retryable: true,
        });
      }, 40);
    } else if (attempt === 2) {
      emit({
        type: 'session_tool',
        operationId: 'tool-op-attempt-2',
        turnId: cmd.turnId,
        generation: 1,
        request: { tool: 'history', limit: 5, scope: 'thread' },
      });
    }
  } else if (cmd.type === 'session_tool_result' && cmd.operationId === 'tool-op-attempt-2') {
    emit({ type: 'final', turnId: cmd.turnId, content: 'attempt-2-clean-final' });
  }
});
`);

    const backendB = createBackend({ sessionId: 'session-tool-attempt-b' });
    const readyB = once<void>(cb => backendB.onReady(cb));
    const resolversB = new Map<string, (res: RemoteRunnerSessionToolResult) => void>();
    const failuresB: BackendTurnFailure[] = [];
    const finalsB: string[] = [];
    backendB.onSessionTool((op: RemoteRunnerSessionToolOperation) => new Promise(resolve => {
      resolversB.set(op.operationId, resolve);
    }));
    backendB.onTurnFailure(f => failuresB.push(f));
    backendB.onTurnFinal(text => finalsB.push(text));
    spawnScript(backendB, scriptPathB);
    await readyB;

    await backendB.submitTurn({ turnId: 'turn-same-id', content: 'attempt-1', dispatchAttempt: 1 });
    await vi.waitFor(() => expect(failuresB).toContainEqual(expect.objectContaining({ code: 'attempt_one_failed' })));
    await backendB.submitTurn({ turnId: 'turn-same-id', content: 'attempt-2', dispatchAttempt: 2 });
    await vi.waitFor(() => expect(resolversB.has('tool-op-attempt-2')).toBe(true));

    // Resolve stale attempt 1 first, then attempt 2.
    resolversB.get('tool-op-attempt-1')!({ outcome: 'completed', exitCode: 0, stdout: 'stale', stderr: '' });
    await new Promise(resolve => setTimeout(resolve, 30));
    resolversB.get('tool-op-attempt-2')!({ outcome: 'completed', exitCode: 0, stdout: 'fresh', stderr: '' });

    await vi.waitFor(() => expect(finalsB).toEqual(['attempt-2-clean-final']));
    const sentResultsB = readRecordedCommands(logPathB).filter(cmd => cmd.type === 'session_tool_result');
    expect(sentResultsB.map(cmd => cmd.operationId)).toEqual(['tool-op-attempt-2']);
  });

  it('isolates stale outbound_message callbacks across retried dispatchAttempts of the same turnId', async () => {
    const dir = createTempDir();
    const { scriptPath, logPath } = writeProviderScript(dir, 'outbound-cross-attempt.mjs', `
let attempt = 0;
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  record(cmd);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello',
      requestId: cmd.requestId,
      provider: 'hardening-provider',
      capabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_final',
      ],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: { version: 1, provider: 'hardening-provider', generation: 1, remoteSessionId: 'remote-1' },
    });
  } else if (cmd.type === 'turn') {
    attempt++;
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    if (attempt === 1) {
      emit({
        type: 'outbound_message',
        operationId: 'out-op-attempt-1',
        turnId: cmd.turnId,
        generation: 1,
        content: 'stale outbound',
        responseKind: 'progress',
        mention: 'none',
      });
      setTimeout(() => {
        emit({
          type: 'failure',
          turnId: cmd.turnId,
          code: 'attempt_one_failed',
          message: 'attempt 1 failed',
          status: 'failed',
          retryable: true,
        });
      }, 40);
    } else if (attempt === 2) {
      emit({
        type: 'outbound_message',
        operationId: 'out-op-attempt-2',
        turnId: cmd.turnId,
        generation: 1,
        content: 'fresh final outbound',
        responseKind: 'final',
        mention: 'none',
      });
    }
  } else if (cmd.type === 'outbound_message_result' && cmd.operationId === 'out-op-attempt-2') {
    // Wait briefly so stale attempt 1 settles before final arrives.
    setTimeout(() => {
      emit({ type: 'final', turnId: cmd.turnId, content: 'should-be-suppressed' });
    }, 60);
  }
});
`);

    const backend = createBackend({
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_final',
      ],
    });
    const ready = once<void>(cb => backend.onReady(cb));
    const resolvers = new Map<string, (res: RemoteRunnerOutboundMessageResult) => void>();
    const failures: BackendTurnFailure[] = [];
    const finals: string[] = [];
    backend.onOutboundMessage(message => new Promise(resolve => {
      resolvers.set(message.operationId, resolve);
    }));
    backend.onTurnFailure(f => failures.push(f));
    backend.onTurnFinal(text => finals.push(text));
    spawnScript(backend, scriptPath);
    await ready;

    await backend.submitTurn({ turnId: 'turn-same-out', content: 'attempt-1', dispatchAttempt: 1 });
    await vi.waitFor(() => expect(failures).toContainEqual(expect.objectContaining({ code: 'attempt_one_failed' })));
    await backend.submitTurn({ turnId: 'turn-same-out', content: 'attempt-2', dispatchAttempt: 2 });
    await vi.waitFor(() => expect(resolvers.has('out-op-attempt-2')).toBe(true));

    // Attempt 2's final outbound succeeds first, then stale attempt 1 resolves with rejected.
    // Stale attempt 1 must neither clear attempt 2's finalOutboundDelivered nor write a stale result.
    resolvers.get('out-op-attempt-2')!({ outcome: 'delivered', messageId: 'om_fresh_final' });
    await new Promise(resolve => setTimeout(resolve, 15));
    resolvers.get('out-op-attempt-1')!({
      outcome: 'rejected',
      code: 'stale_rejected',
      message: 'late failure from attempt 1',
    });

    await vi.waitFor(() => expect(finals).toEqual(['']));
    const sentResults = readRecordedCommands(logPath).filter(cmd => cmd.type === 'outbound_message_result');
    expect(sentResults.map(cmd => cmd.operationId)).toEqual(['out-op-attempt-2']);
  });
});
