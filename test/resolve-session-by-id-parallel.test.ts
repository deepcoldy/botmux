import { describe, expect, it } from 'vitest';
import { createServer, type Socket } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DAEMON_IPC_TIMEOUT_MS,
  resolveSessionById,
} from '../src/cli/resolve-session-by-id.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

function makeTempDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'resolve-session-parallel-'));
}

describe('resolveSessionById parallel IPC probe & bounded timeout', () => {
  it('loads the daemon IPC secret at most once across multiple daemon candidates', async () => {
    const dataDir = makeTempDataDir();
    try {
      const live = {
        sessionId: 's_once',
        larkAppId: 'cli_d',
        chatId: 'oc_d',
        rootMessageId: 'om_d',
        status: 'active',
      };
      let loadSecretCalls = 0;
      const result = await resolveSessionById('s_once', {
        dataDir,
        env: {},
        listDaemons: () => [
          { larkAppId: 'cli_a', ipcPort: 1001 },
          { larkAppId: 'cli_b', ipcPort: 1002 },
          { larkAppId: 'cli_c', ipcPort: 1003 },
          { larkAppId: 'cli_d', ipcPort: 1004 },
        ],
        loadSecret: () => {
          loadSecretCalls += 1;
          return 'shared-secret';
        },
        fetchIpc: async (port, _path, _init, secret) => {
          expect(secret).toBe('shared-secret');
          if (port === 1004) {
            return new Response(JSON.stringify({ session: live }), { status: 200 });
          }
          return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
        },
      });
      expect(result).toEqual({ ok: true, source: 'daemon', session: live });
      expect(loadSecretCalls).toBe(1);

      // When loadSecret throws, skip every fetchIpc and still only read secret once.
      let throwingCalls = 0;
      let fetchCalls = 0;
      const missed = await resolveSessionById('s_missing', {
        dataDir,
        env: {},
        knownAppIds: new Set(['cli_a', 'cli_b']),
        listDaemons: () => [
          { larkAppId: 'cli_a', ipcPort: 1001, botmuxVersion: '3.50.0' },
          { larkAppId: 'cli_b', ipcPort: 1002, botmuxVersion: '3.56.0' },
        ],
        loadSecret: () => {
          throwingCalls += 1;
          throw new Error('sandboxed');
        },
        fetchIpc: async () => {
          fetchCalls += 1;
          return new Response(null, { status: 500 });
        },
        cliVersion: '3.56.0',
      });
      expect(throwingCalls).toBe(1);
      expect(fetchCalls).toBe(0);
      expect(missed).toMatchObject({
        ok: false,
        reason: 'not_found',
        diagnostics: {
          askedDaemons: [
            { appId: 'cli_a', version: '3.50.0' },
            { appId: 'cli_b', version: '3.56.0' },
          ],
        },
      });
      expect(!missed.ok && missed.message).toContain('botmux restart');

      // Zero candidates must not read the secret at all.
      let zeroCandidateSecretCalls = 0;
      const none = await resolveSessionById('s_none', {
        dataDir,
        env: {},
        listDaemons: () => [],
        loadSecret: () => {
          zeroCandidateSecretCalls += 1;
          return 'secret';
        },
      });
      expect(none).toMatchObject({ ok: false, reason: 'not_found' });
      expect(zeroCandidateSecretCalls).toBe(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('probes multiple daemons concurrently and aborts all remaining in-flight probes on first hit', async () => {
    const dataDir = makeTempDataDir();
    try {
      const hitRow = {
        sessionId: 's_fast',
        larkAppId: 'cli_fast',
        chatId: 'oc_fast',
        rootMessageId: 'om_fast',
        status: 'active',
      };
      const startedPorts: number[] = [];
      const signalsByPort = new Map<number, AbortSignal>();
      let releaseFast!: () => void;
      const fastGate = new Promise<void>(resolve => {
        releaseFast = resolve;
      });
      let allThreeStarted!: () => void;
      const allStartedPromise = new Promise<void>(resolve => {
        allThreeStarted = resolve;
      });

      const pending = resolveSessionById('s_fast', {
        dataDir,
        env: {},
        ipcTimeoutMs: 5_000,
        listDaemons: () => [
          { larkAppId: 'cli_hang_1', ipcPort: 2001 },
          { larkAppId: 'cli_hang_2', ipcPort: 2002 },
          { larkAppId: 'cli_fast', ipcPort: 2003 },
        ],
        loadSecret: () => 'secret',
        fetchIpc: async (port, _path, init) => {
          startedPorts.push(port);
          if (init?.signal) signalsByPort.set(port, init.signal);
          if (startedPorts.length === 3) allThreeStarted();

          if (port === 2003) {
            await fastGate;
            return new Response(JSON.stringify({ session: hitRow }), { status: 200 });
          }
          // Hang until aborted.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        },
      });

      // All 3 probes must be launched concurrently before the fast daemon answers.
      await allStartedPromise;
      expect(startedPorts.sort((a, b) => a - b)).toEqual([2001, 2002, 2003]);

      const t0 = Date.now();
      releaseFast();
      const result = await pending;
      const elapsedMs = Date.now() - t0;

      expect(result).toEqual({ ok: true, source: 'daemon', session: hitRow });
      expect(elapsedMs).toBeLessThan(1_000);
      expect(signalsByPort.get(2001)?.aborted).toBe(true);
      expect(signalsByPort.get(2002)?.aborted).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('respects maxConcurrency and never dispatches queued candidates after an early hit', async () => {
    const dataDir = makeTempDataDir();
    try {
      const hitRow = {
        sessionId: 's_bounded',
        larkAppId: 'cli_2',
        chatId: 'oc_2',
        rootMessageId: 'om_2',
        status: 'active',
      };
      let inFlight = 0;
      let maxObservedInFlight = 0;
      const startedPorts: number[] = [];
      const signalsByPort = new Map<number, AbortSignal>();

      const result = await resolveSessionById('s_bounded', {
        dataDir,
        env: {},
        ipcTimeoutMs: 5_000,
        maxConcurrency: 2,
        listDaemons: () => [
          { larkAppId: 'cli_1', ipcPort: 3001 },
          { larkAppId: 'cli_2', ipcPort: 3002 },
          { larkAppId: 'cli_3', ipcPort: 3003 },
          { larkAppId: 'cli_4', ipcPort: 3004 },
          { larkAppId: 'cli_5', ipcPort: 3005 },
        ],
        loadSecret: () => 'secret',
        fetchIpc: async (port, _path, init) => {
          startedPorts.push(port);
          if (init?.signal) signalsByPort.set(port, init.signal);
          inFlight += 1;
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
          try {
            if (port === 3002) {
              await new Promise(r => setTimeout(r, 15));
              return new Response(JSON.stringify({ session: hitRow }), { status: 200 });
            }
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(init.signal?.reason ?? new Error('aborted'));
              }, { once: true });
            });
          } finally {
            inFlight -= 1;
          }
        },
      });

      expect(result).toEqual({ ok: true, source: 'daemon', session: hitRow });
      expect(maxObservedInFlight).toBeLessThanOrEqual(2);
      expect(startedPorts).toEqual([3001, 3002]);
      expect(signalsByPort.get(3001)?.aborted).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns immediately on deterministic rejected response and aborts remaining probes', async () => {
    const dataDir = makeTempDataDir();
    try {
      const signalsByPort = new Map<number, AbortSignal>();
      const wrongRow = {
        sessionId: 's_other',
        larkAppId: 'cli_b',
        chatId: 'oc_b',
        rootMessageId: 'om_b',
        status: 'active',
      };

      const t0 = Date.now();
      const result = await resolveSessionById('s_expected', {
        dataDir,
        env: {},
        ipcTimeoutMs: 5_000,
        listDaemons: () => [
          { larkAppId: 'cli_hang', ipcPort: 4001 },
          { larkAppId: 'cli_bad', ipcPort: 4002 },
          { larkAppId: 'cli_slow', ipcPort: 4003 },
        ],
        loadSecret: () => 'secret',
        fetchIpc: async (port, _path, init) => {
          if (init?.signal) signalsByPort.set(port, init.signal);
          if (port === 4002) {
            return new Response(JSON.stringify({ session: wrongRow }), { status: 200 });
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        },
      });
      const elapsedMs = Date.now() - t0;

      expect(result).toMatchObject({ ok: false, reason: 'session_id_mismatch' });
      expect(elapsedMs).toBeLessThan(1_000);
      expect(signalsByPort.get(4001)?.aborted).toBe(true);
      expect(signalsByPort.get(4003)?.aborted).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('bounds hung daemon probes with ipcTimeoutMs (even if fetchIpc ignores signal) and falls back to store', async () => {
    const dataDir = makeTempDataDir();
    try {
      const storeRow = {
        sessionId: 's_disk',
        larkAppId: 'cli_self',
        chatId: 'oc_disk',
        rootMessageId: 'om_disk',
        status: 'active',
      };
      seedPersistedSessionRows(dataDir, 'cli_self', { s_disk: storeRow });

      // Single owning daemon hangs forever and ignores AbortSignal → timed out as unreachable → falls back to store.
      let receivedSignal: AbortSignal | undefined;
      const t0 = Date.now();
      const singleResult = await resolveSessionById('s_disk', {
        dataDir,
        env: { BOTMUX_LARK_APP_ID: 'cli_self' },
        ipcTimeoutMs: 40,
        findDaemon: () => ({ larkAppId: 'cli_self', ipcPort: 5001 }),
        loadSecret: () => 'secret',
        fetchIpc: async (_port, _path, init) => {
          receivedSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        },
      });
      const singleElapsedMs = Date.now() - t0;

      expect(DEFAULT_DAEMON_IPC_TIMEOUT_MS).toBe(1500);
      expect(singleResult).toMatchObject({ ok: true, source: 'store', session: { sessionId: 's_disk', chatId: 'oc_disk' } });
      expect(receivedSignal?.aborted).toBe(true);
      expect(singleElapsedMs).toBeLessThan(1_000);

      // Response headers arrive 200 but body stream hangs forever → also bounded by ipcTimeoutMs.
      const t1 = Date.now();
      const hungBodyResult = await resolveSessionById('s_disk', {
        dataDir,
        env: { BOTMUX_LARK_APP_ID: 'cli_self' },
        ipcTimeoutMs: 40,
        findDaemon: () => ({ larkAppId: 'cli_self', ipcPort: 5002 }),
        loadSecret: () => 'secret',
        fetchIpc: async () => ({
          status: 200,
          ok: true,
          json: () => new Promise(() => {}),
        } as unknown as Response),
      });
      expect(hungBodyResult).toMatchObject({ ok: true, source: 'store', session: { sessionId: 's_disk' } });
      expect(Date.now() - t1).toBeLessThan(1_000);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('preserves full miss semantics, askedDaemons order, and stale daemon diagnostics across mixed timeout/404/500', async () => {
    const dataDir = makeTempDataDir();
    try {
      const t0 = Date.now();
      const missed = await resolveSessionById('s_nowhere', {
        dataDir,
        env: {},
        knownAppIds: new Set(['cli_a', 'cli_b', 'cli_c']),
        ipcTimeoutMs: 50,
        listDaemons: () => [
          { larkAppId: 'cli_a', ipcPort: 6001, botmuxVersion: '3.50.0' },
          { larkAppId: 'cli_b', ipcPort: 6002, botmuxVersion: '3.56.0' },
          { larkAppId: 'cli_c', ipcPort: 6003 },
        ],
        loadSecret: () => 'secret',
        fetchIpc: async (port, _path, init) => {
          if (port === 6001) {
            // Timeout candidate
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            });
          }
          if (port === 6002) {
            return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
          }
          return new Response('boom', { status: 500 });
        },
        cliVersion: '3.56.0',
      });
      const elapsedMs = Date.now() - t0;

      expect(elapsedMs).toBeLessThan(1_000);
      expect(missed).toMatchObject({
        ok: false,
        reason: 'not_found',
        diagnostics: {
          askedDaemons: [
            { appId: 'cli_a', version: '3.50.0' },
            { appId: 'cli_b', version: '3.56.0' },
            { appId: 'cli_c' },
          ],
        },
      });
      expect(!missed.ok && missed.message).toContain('未找到 session s_nowhere');
      expect(!missed.ok && missed.message).toContain('v3.50.0');
      expect(!missed.ok && missed.message).toContain('botmux restart');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('cancels a genuinely hung loopback HTTP daemon over real fetchDaemonIpc when a sibling answers 200', async () => {
    const dataDir = makeTempDataDir();
    const hungSockets = new Set<Socket>();
    const hungServer = createServer((_req, _res) => {
      // Intentionally never respond.
    });
    hungServer.on('connection', socket => {
      hungSockets.add(socket);
      socket.on('close', () => hungSockets.delete(socket));
    });

    const hitRow = {
      sessionId: 's_real_http',
      larkAppId: 'cli_live',
      chatId: 'oc_live',
      rootMessageId: 'om_live',
      status: 'active',
    };
    const liveServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ session: hitRow }));
    });

    const listen = (server: ReturnType<typeof createServer>) =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (!addr || typeof addr === 'string') reject(new Error('no port'));
          else resolve(addr.port);
        });
      });

    try {
      const [hungPort, livePort] = await Promise.all([listen(hungServer), listen(liveServer)]);
      const t0 = Date.now();
      const result = await resolveSessionById('s_real_http', {
        dataDir,
        env: {},
        ipcTimeoutMs: 3_000,
        listDaemons: () => [
          { larkAppId: 'cli_hung', ipcPort: hungPort },
          { larkAppId: 'cli_live', ipcPort: livePort },
        ],
        loadSecret: () => 'test-secret',
      });
      const elapsedMs = Date.now() - t0;

      expect(result).toEqual({ ok: true, source: 'daemon', session: hitRow });
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      for (const s of hungSockets) s.destroy();
      await Promise.all([
        new Promise<void>(resolve => hungServer.close(() => resolve())),
        new Promise<void>(resolve => liveServer.close(() => resolve())),
      ]);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
