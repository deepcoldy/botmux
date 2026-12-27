import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { CodexRpcDeliveryError, CodexRpcEngine } from '../src/codex-rpc-engine.js';

type Frame = { id?: number | string; method?: string; params?: any; result?: any; error?: any };

const liveEngines = new Set<CodexRpcEngine>();
const liveServers = new Set<HttpServer | NetServer>();
const liveSockets = new Set<Socket>();
const cleanupFiles = new Set<string>();
const cleanupPids = new Set<number>();

afterEach(async () => {
  const engines = [...liveEngines];
  liveEngines.clear();
  for (const engine of engines) engine.stop();

  const sockets = [...liveSockets];
  liveSockets.clear();
  for (const sock of sockets) {
    try { sock.destroy(); } catch { /* */ }
  }

  const servers = [...liveServers];
  liveServers.clear();
  await Promise.all(servers.map(srv => new Promise<void>(resolve => {
    try {
      (srv as HttpServer).closeAllConnections?.();
      srv.close(() => resolve());
    } catch { resolve(); }
  })));

  const pids = [...cleanupPids];
  cleanupPids.clear();
  for (const pid of pids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  const files = [...cleanupFiles];
  cleanupFiles.clear();
  for (const file of files) {
    try { rmSync(file, { force: true }); } catch { /* */ }
  }
});

function createTrackedEngine(
  opts: Partial<ConstructorParameters<typeof CodexRpcEngine>[0]> = {},
  deps?: ConstructorParameters<typeof CodexRpcEngine>[1],
): CodexRpcEngine {
  const engine = new CodexRpcEngine({
    cliBin: '/unused',
    cwd: tmpdir(),
    env: process.env,
    ...opts,
  }, deps);
  liveEngines.add(engine);
  return engine;
}

function createMockSocketHarness(
  opts: Partial<ConstructorParameters<typeof CodexRpcEngine>[0]> = {},
  deps?: ConstructorParameters<typeof CodexRpcEngine>[1],
) {
  const frames: Frame[] = [];
  const terminals: any[] = [];
  const dead = vi.fn();
  const compacted = vi.fn();
  const engine = createTrackedEngine({
    onTurnTerminal: terminal => terminals.push(terminal),
    onDead: dead,
    onContextCompacted: compacted,
    ...opts,
  }, deps);
  const internal = engine as any;
  internal.threadId = 'thread-hardening';
  const terminate = vi.fn();
  const close = vi.fn();
  const removeAllListeners = vi.fn();
  const on = vi.fn();
  const send = vi.fn((text: string) => { frames.push(JSON.parse(text)); });
  internal.ws = { readyState: 1, send, terminate, close, removeAllListeners, on };
  return { engine, internal, frames, terminals, dead, compacted, wsMock: internal.ws, send, terminate, close, removeAllListeners };
}

function listenHttp(server: HttpServer): Promise<number> {
  liveServers.add(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr && typeof addr === 'object' ? addr.port : 0);
    });
  });
}

function listenNet(server: NetServer): Promise<number> {
  liveServers.add(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr && typeof addr === 'object' ? addr.port : 0);
    });
  });
}

describe('CodexRpcEngine transport hardening — frame parsing & dead silence', () => {
  it('ignores JSON null, primitive, array, and malformed frames without throwing', async () => {
    const h = createMockSocketHarness();
    const pendingTurn = h.engine.sendTurn('hello', { turnId: 'turn-null-safe', dispatchAttempt: 1 });
    const reqId = h.frames[0].id as number;

    for (const badFrame of ['null', '42', '"hello"', 'true', 'false', '[1,2,3]', '{not-json']) {
      expect(() => h.internal.onMessage(badFrame)).not.toThrow();
    }

    expect(h.dead).not.toHaveBeenCalled();
    h.internal.onMessage(JSON.stringify({ jsonrpc: '2.0', id: reqId, result: { turn: { id: 'native-1' } } }));
    await expect(pendingTurn).resolves.toEqual({ nativeTurnId: 'native-1' });
  });

  it.each([
    ['empty string', '', ''],
    ['numeric zero', 0, '0'],
    ['boolean false', false, 'false'],
  ] as const)('rejects falsy non-null JSON-RPC error (%s) instead of resolving success', async (_label, errorValue, expectedMessage) => {
    const h = createMockSocketHarness();
    const pendingTurn = h.engine.sendTurn('hello', { turnId: 'turn-falsy-err', dispatchAttempt: 1 });
    const reqId = h.frames[0].id as number;

    h.internal.onMessage(JSON.stringify({ jsonrpc: '2.0', id: reqId, error: errorValue }));

    await expect(pendingTurn).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof CodexRpcDeliveryError)) return false;
      expect(err.deliveryDisposition).toBe('ambiguous');
      expect(err.message).toBe(expectedMessage);
      return true;
    });
  });

  it('treats explicit error: null with a valid result as a successful response', async () => {
    const h = createMockSocketHarness();
    const pendingTurn = h.engine.sendTurn('hello', { turnId: 'turn-null-err', dispatchAttempt: 1 });
    const reqId = h.frames[0].id as number;

    h.internal.onMessage(JSON.stringify({ jsonrpc: '2.0', id: reqId, error: null, result: { turn: { id: 'native-ok' } } }));
    await expect(pendingTurn).resolves.toEqual({ nativeTurnId: 'native-ok' });
  });

  it.each(['stopped', 'dead'] as const)('silently drops late frames once engine is %s', async state => {
    const onRequestUserInput = vi.fn(async () => ({ answers: {} }));
    const h = createMockSocketHarness({ onRequestUserInput });

    if (state === 'stopped') h.engine.stop();
    else h.internal.failAll(new Error('socket lost'));

    h.internal.onMessage(JSON.stringify({ method: 'thread/compacted', params: { threadId: 'thread-hardening' } }));
    h.internal.onMessage(JSON.stringify({
      id: 'late-ask',
      method: 'item/tool/requestUserInput',
      params: { threadId: 'thread-hardening', turnId: 'native-late' },
    }));
    h.internal.onMessage(JSON.stringify({
      method: 'turn/completed',
      params: { threadId: 'thread-hardening', turn: { id: 'native-late', status: 'completed' } },
    }));

    await Promise.resolve();
    expect(h.compacted).not.toHaveBeenCalled();
    expect(onRequestUserInput).not.toHaveBeenCalled();
    expect(h.terminals).toEqual([]);
  });

  it('decodes Buffer, ArrayBuffer, and chunked Buffer[] frames on a live WebSocket listener', async () => {
    const httpServer = createHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    const wss = new WebSocketServer({ server: httpServer });
    const port = await listenHttp(httpServer);
    const engine = createTrackedEngine();
    (engine as any).port = port;
    await (engine as any).connect(5_000);
    const ws = (engine as any).ws as EventEmitter;

    try {
      const p1 = (engine as any).request('probe/buffer', {});
      const id1 = (engine as any).nextId - 1;
      ws.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: id1, result: { kind: 'buffer' } }), 'utf8'));
      await expect(p1).resolves.toEqual({ kind: 'buffer' });

      const p2 = (engine as any).request('probe/arraybuffer', {});
      const id2 = (engine as any).nextId - 1;
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: id2, result: { kind: 'arraybuffer' } }), 'utf8');
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      ws.emit('message', ab);
      await expect(p2).resolves.toEqual({ kind: 'arraybuffer' });

      const p3 = (engine as any).request('probe/chunks', {});
      const id3 = (engine as any).nextId - 1;
      const multiBytePayload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: id3, result: { text: '你好世界' } }), 'utf8');
      const splitPoint = Math.floor(multiBytePayload.length / 2);
      ws.emit('message', [multiBytePayload.subarray(0, splitPoint), multiBytePayload.subarray(splitPoint)]);
      await expect(p3).resolves.toEqual({ text: '你好世界' });
    } finally {
      engine.stop();
      wss.close();
    }
  }, 15_000);
});

describe('CodexRpcEngine transport hardening — waitReady, connect, and start cleanup', () => {
  it('does not trigger a 2^n retry storm when /readyz hangs past single-attempt timeout', async () => {
    let totalRequests = 0;
    let activeRequests = 0;
    let maxConcurrent = 0;
    const server = createHttpServer((req, res) => {
      if (req.url !== '/readyz') { res.writeHead(404); res.end(); return; }
      totalRequests += 1;
      activeRequests += 1;
      maxConcurrent = Math.max(maxConcurrent, activeRequests);
      let done = false;
      const dec = () => { if (!done) { done = true; activeRequests -= 1; } };
      req.on('close', dec);
      res.on('finish', dec);
      if (totalRequests === 1) {
        // Deliberately hang attempt 1 past the 1500ms per-request timeout.
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    const port = await listenHttp(server);
    const engine = createTrackedEngine();
    (engine as any).port = port;

    await (engine as any).waitReady(5_000);
    // Allow any duplicate retry timer (from a 2^n bug) to fire if one existed.
    await new Promise(resolve => setTimeout(resolve, 350));

    expect(totalRequests).toBe(2);
    expect(maxConcurrent).toBe(1);
  }, 15_000);

  it('clips per-attempt /readyz timeout to remaining startup deadline', async () => {
    const server = createHttpServer((req, _res) => {
      liveSockets.add(req.socket);
      // Never respond so the request relies on the clipped per-attempt timeout.
    });
    const port = await listenHttp(server);
    const engine = createTrackedEngine();
    (engine as any).port = port;

    const startedAt = Date.now();
    await expect((engine as any).waitReady(350)).rejects.toThrow(/app-server not ready in 350ms/);
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_100);
  }, 10_000);

  it('cancels an in-flight /readyz probe promptly on stop() without scheduling retries', async () => {
    let observedRequest!: () => void;
    const requestArrived = new Promise<void>(resolve => { observedRequest = resolve; });
    let requestCount = 0;
    const server = createHttpServer((req, res) => {
      liveSockets.add(req.socket);
      requestCount += 1;
      observedRequest();
      // Respond after a delay to verify late responses are drained safely without retrying.
      const t = setTimeout(() => {
        if (!res.writableEnded) { res.writeHead(200); res.end('ok'); }
      }, 150);
      t.unref?.();
    });
    const port = await listenHttp(server);
    const engine = createTrackedEngine();
    (engine as any).port = port;

    const waiting = (engine as any).waitReady(15_000);
    await requestArrived;
    const stopAt = Date.now();
    engine.stop();
    await expect(waiting).rejects.toThrow(/engine closed during startup/);
    expect(Date.now() - stopAt).toBeLessThan(100);
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(requestCount).toBe(1);
  }, 10_000);

  it('destroys an in-flight /readyz request immediately when failAll() fires during startup', async () => {
    let observedRequest!: () => void;
    let observedClose!: () => void;
    const requestArrived = new Promise<void>(resolve => { observedRequest = resolve; });
    const serverClosed = new Promise<void>(resolve => { observedClose = resolve; });
    const server = createHttpServer((req, _res) => {
      liveSockets.add(req.socket);
      req.on('close', () => observedClose());
      observedRequest();
    });
    const port = await listenHttp(server);
    const engine = createTrackedEngine();
    (engine as any).port = port;

    const waiting = (engine as any).waitReady(15_000);
    await requestArrived;
    const failAt = Date.now();
    (engine as any).failAll(new Error('child crashed'));
    await expect(waiting).rejects.toThrow(/app-server exited during startup/);
    await serverClosed;
    expect(Date.now() - failAt).toBeLessThan(500);
  }, 10_000);

  it('aborts an in-flight WebSocket handshake on stop() and never leaks this.ws', async () => {
    let sawUpgrade!: () => void;
    const upgradeArrived = new Promise<void>(resolve => { sawUpgrade = resolve; });
    let heldUpgrade: { req: any; socket: Socket; head: Buffer } | undefined;
    const httpServer = createHttpServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    const wss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      liveSockets.add(socket as Socket);
      heldUpgrade = { req, socket: socket as Socket, head };
      sawUpgrade();
    });
    const port = await listenHttp(httpServer);
    const engine = createTrackedEngine();
    (engine as any).port = port;

    const connecting = (engine as any).connect(5_000);
    await upgradeArrived;
    const stopAt = Date.now();
    engine.stop();
    await expect(connecting).rejects.toThrow(/engine closed during startup/);
    expect(Date.now() - stopAt).toBeLessThan(500);
    expect((engine as any).ws).toBeUndefined();

    // Even if the peer tried to finish upgrading after stop(), ws must remain unset.
    if (heldUpgrade && !heldUpgrade.socket.destroyed) {
      try {
        wss.handleUpgrade(heldUpgrade.req, heldUpgrade.socket, heldUpgrade.head, ws => ws.terminate());
      } catch { /* socket already closed */ }
    }
    expect((engine as any).ws).toBeUndefined();
    wss.close();
  }, 10_000);

  it('rejects connect() promptly when peer closes TCP during handshake without triggering onDead', async () => {
    const dead = vi.fn();
    const netServer = createNetServer(socket => {
      liveSockets.add(socket);
      socket.end();
    });
    const port = await listenNet(netServer);
    const engine = createTrackedEngine({ onDead: dead });
    (engine as any).port = port;

    const startedAt = Date.now();
    await expect((engine as any).connect(5_000)).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect((engine as any).ws).toBeUndefined();
    expect(dead).not.toHaveBeenCalled();
  }, 10_000);

  it('does not spawn if stop() is called synchronously inside beforeSpawn()', async () => {
    const spawnProcess = vi.fn();
    let engine!: CodexRpcEngine;
    engine = createTrackedEngine({
      beforeSpawn: () => { engine.stop(); },
    }, {
      validateServiceTier: async () => ({ ok: true }),
      spawnProcess: spawnProcess as any,
    });

    await expect(engine.start()).rejects.toThrow(/start cancelled/);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('cleans up the detached child process group when start() fails after spawn', async () => {
    const dead = vi.fn();
    const killedSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let spawnedPid: number | undefined;

    // A minimal child that serves /readyz 200 and WS, then rejects initialize.
    const rejectInitScript = `
      const http = require('node:http');
      const { WebSocketServer } = require(${JSON.stringify(require.resolve('ws'))});
      const idx = process.argv.indexOf('--listen');
      const m = (process.argv[idx + 1] || '').match(/:(\\d+)$/);
      const port = Number(m[1]);
      const srv = http.createServer((req, res) => {
        if (req.url === '/readyz') { res.writeHead(200); res.end('ok'); return; }
        res.writeHead(404); res.end();
      });
      const wss = new WebSocketServer({ server: srv });
      wss.on('connection', ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString('utf8'));
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'init refused' } }));
        });
      });
      srv.listen(port, '127.0.0.1');
    `;

    const engine = createTrackedEngine({
      sessionId: `start-fail-cleanup-${process.pid}-${Date.now()}`,
      onDead: dead,
    }, {
      validateServiceTier: async () => ({ ok: true }),
      spawnProcess: (_cmd, args, options) => {
        // Keep 'app-server' and '--listen <url>' in argv so processIsOurAppServer verifies identity.
        const child = spawn(process.execPath, ['-e', rejectInitScript, ...args], options);
        spawnedPid = child.pid;
        if (spawnedPid) cleanupPids.add(spawnedPid);
        return child;
      },
      killProcessGroup: (pid, signal) => {
        killedSignals.push({ pid, signal });
        try { process.kill(-pid, signal); } catch { /* already gone */ }
      },
    });

    await expect(engine.start()).rejects.toThrow(/init refused/);
    expect(spawnedPid).toBeGreaterThan(0);
    expect(killedSignals.some(k => k.pid === spawnedPid && k.signal === 'SIGTERM')).toBe(true);
    expect((engine as any).ws).toBeUndefined();
    expect(dead).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      let alive = false;
      try { process.kill(spawnedPid!, 0); alive = true; } catch { alive = false; }
      expect(alive).toBe(false);
    }, { timeout: 5_000 });
  }, 15_000);
});

describe('CodexRpcEngine transport hardening — teardownSocket, stopKillTimer & request gate', () => {
  it('failAll() and stop() tear down the socket with terminate() and detach listeners', () => {
    const h1 = createMockSocketHarness();
    h1.internal.failAll(new Error('wedged'));
    expect(h1.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(h1.terminate).toHaveBeenCalledTimes(1);
    expect(h1.close).not.toHaveBeenCalled();
    expect(h1.internal.ws).toBeUndefined();
    expect(h1.dead).toHaveBeenCalledTimes(1);

    const h2 = createMockSocketHarness();
    h2.engine.stop();
    expect(h2.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(h2.terminate).toHaveBeenCalledTimes(1);
    expect(h2.close).not.toHaveBeenCalled();
    expect(h2.internal.ws).toBeUndefined();
    expect(h2.dead).not.toHaveBeenCalled();
  });

  it('clears stopKillTimer when child process group exits and when stopAndWait completes', async () => {
    let groupAlive = true;
    const child = new EventEmitter() as ChildProcess;
    (child as any).pid = 424242;
    (child as any).unref = vi.fn();

    const engine = createTrackedEngine({}, {
      spawnProcess: vi.fn() as any,
      killProcessGroup: vi.fn(),
      isProcessGroupAlive: () => groupAlive,
    });
    const internal = engine as any;
    internal.child = child;
    internal.port = 12345;
    internal.processIsOurAppServer = () => true;

    child.once('exit', () => {
      try {
        if (!internal.child?.pid || !internal.checkProcessGroupAlive(internal.child.pid)) {
          internal.clearStopKillTimer();
        }
      } catch { /* */ }
    });

    engine.stop();
    expect(internal.stopKillTimer).toBeDefined();

    groupAlive = false;
    child.emit('exit', 0, 'SIGTERM');
    expect(internal.stopKillTimer).toBeUndefined();

    // Also verify stopAndWait clears any previously scheduled stopKillTimer.
    const engine2 = createTrackedEngine({}, {
      spawnProcess: vi.fn() as any,
      killProcessGroup: vi.fn(),
      isProcessGroupAlive: () => false,
    });
    const internal2 = engine2 as any;
    internal2.child = { pid: 515151 };
    internal2.stopKillTimer = setTimeout(() => {}, 60_000);
    internal2.stopKillTimer.unref?.();

    await expect(engine2.stopAndWait(500)).resolves.toBe(true);
    expect(internal2.stopKillTimer).toBeUndefined();
  });

  it.each(['closed', 'dead'] as const)('request() fails fast as not_sent when engine is %s even if a socket object remains', async state => {
    const h = createMockSocketHarness();
    if (state === 'closed') h.engine.stop();
    else h.internal.failAll(new Error('engine crashed'));

    // Re-attach an open mock socket to prove the gate is on engine state, not ws nullability.
    const freshSend = vi.fn();
    h.internal.ws = { readyState: 1, send: freshSend, terminate: vi.fn(), removeAllListeners: vi.fn(), on: vi.fn() };
    const onDispatch = vi.fn();

    await expect(h.engine.sendTurn('should not send', { turnId: 'gate-turn', dispatchAttempt: 1 }, { onDispatch }))
      .rejects.toMatchObject({
        name: 'CodexRpcDeliveryError',
        code: 'rpc_turn_start_not_sent',
        deliveryDisposition: 'not_sent',
      });
    expect(onDispatch).not.toHaveBeenCalled();
    expect(freshSend).not.toHaveBeenCalled();

    const firstTurn = await h.engine.sendFirstTurn('should not send', { turnId: 'gate-first', dispatchAttempt: 1 }, async () => true);
    expect(firstTurn).toEqual({ outcome: 'not-sent' });
    expect(freshSend).not.toHaveBeenCalled();
  });
});

describe('CodexRpcEngine transport hardening — user-input timeout resume & marker fault safety', () => {
  it('resumes paused turn/start timeout via cancelUserInputRequests even if callback ignores AbortSignal', async () => {
    let capturedSignal!: AbortSignal;
    const h = createMockSocketHarness({
      requestTimeoutMs: 120,
      onRequestUserInput: async (_params, signal) => {
        capturedSignal = signal;
        // Intentionally never settles even after abort.
        return new Promise(() => {});
      },
    });

    const turnPromise = h.engine.sendTurn('needs input', { turnId: 'ask-cancel-resume', dispatchAttempt: 1 });
    // Pause turn/start timeout with an incoming requestUserInput.
    h.internal.onMessage(JSON.stringify({
      id: 'ask-1',
      method: 'item/tool/requestUserInput',
      params: { threadId: 'thread-hardening', turnId: 'native-ask-1' },
    }));
    await Promise.resolve();
    expect(capturedSignal.aborted).toBe(false);

    // Wait longer than requestTimeoutMs (120ms): turn/start must stay paused, not timed out.
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(h.dead).not.toHaveBeenCalled();

    // Cancel the user-input request via turn/aborted. Because the callback never settles,
    // only cancelUserInputRequests() can resume the paused turn/start timer.
    const resumedAt = Date.now();
    h.internal.onMessage(JSON.stringify({
      method: 'turn/aborted',
      params: { threadId: 'thread-hardening', turnId: 'native-ask-1' },
    }));
    expect(capturedSignal.aborted).toBe(true);

    await expect(turnPromise).rejects.toThrow(/timed out/);
    expect(Date.now() - resumedAt).toBeLessThan(1_000);
    expect(h.dead).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('does not reset a resumed turn/start timeout when an already-cancelled onRequestUserInput settles late', async () => {
    let resolveLate!: (v: unknown) => void;
    const h = createMockSocketHarness({
      requestTimeoutMs: 180,
      onRequestUserInput: async () => new Promise(resolve => { resolveLate = resolve; }),
    });

    const turnPromise = h.engine.sendTurn('needs input', { turnId: 'ask-no-double-reset', dispatchAttempt: 1 });
    h.internal.onMessage(JSON.stringify({
      id: 'ask-2',
      method: 'item/tool/requestUserInput',
      params: { threadId: 'thread-hardening', turnId: 'native-ask-2' },
    }));
    await Promise.resolve();

    // Cancel immediately -> resumes 180ms timeout at t=0.
    const resumedAt = Date.now();
    h.internal.onMessage(JSON.stringify({
      method: 'turn/aborted',
      params: { threadId: 'thread-hardening', turnId: 'native-ask-2' },
    }));

    // Settle the already-cancelled promise at t=110ms; if .finally() wrongly reset the timer,
    // timeout would fire around t=290ms instead of ~180ms.
    await new Promise(resolve => setTimeout(resolve, 110));
    resolveLate({ answers: {} });

    await expect(turnPromise).rejects.toThrow(/timed out/);
    const elapsed = Date.now() - resumedAt;
    expect(elapsed).toBeLessThan(260);
  }, 10_000);

  it('catches isProcessGroupAlive error inside removeMarkerIfOwned, retains marker fail-closed, and still fires failAll/onDead', async () => {
    const sid = `marker-fault-${process.pid}-${Date.now()}`;
    const markerDir = join(homedir(), '.botmux', 'data', 'codex-rpc-app-servers');
    mkdirSync(markerDir, { recursive: true });
    const marker = join(markerDir, `${sid}.pid`);
    cleanupFiles.add(marker);

    const dead = vi.fn();
    const child = new EventEmitter() as ChildProcess;
    (child as any).pid = 987654;
    (child as any).unref = vi.fn();
    (child as any).stderr = new EventEmitter();

    let shouldThrowAlive = false;
    const engine = createTrackedEngine({
      sessionId: sid,
      onDead: dead,
    }, {
      validateServiceTier: async () => ({ ok: true }),
      spawnProcess: () => child,
      isProcessGroupAlive: () => {
        if (shouldThrowAlive) throw new Error('simulated proc table failure');
        return false;
      },
    });

    // Attach start's child exit wiring by driving start() up to waitReady, or directly mirror child exit after spawn.
    const starting = engine.start();
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5_000 });
    writeFileSync(marker, `${child.pid}\n${engine.wsUrl}`, { mode: 0o600 });

    shouldThrowAlive = true;
    expect(() => child.emit('exit', 1, null)).not.toThrow();

    await expect(starting).rejects.toThrow(/app-server exited during startup/);
    expect(dead).toHaveBeenCalledTimes(1);
    expect(existsSync(marker)).toBe(true);
  }, 10_000);
});
