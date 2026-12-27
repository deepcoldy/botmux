import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { PluginMcpGateway } from '../src/core/plugins/mcp/gateway.js';
import { startSessionMcpGatewayHost } from '../src/core/plugins/mcp/host.js';
import { ProtectedSecretClientTransport } from '../src/core/plugins/mcp/protected-secret-transport.js';
import { refreshSessionMcpRuntimeManifest } from '../src/core/plugins/mcp/session-runtime.js';
import {
  acceptMcpGatewayHandshake,
  readMcpGatewayAuthToken,
  sendMcpGatewayHandshake,
} from '../src/core/plugins/mcp/socket-auth.js';
import { removeSessionMcpGatewayDir } from '../src/core/plugins/mcp/socket-dir.js';
import { MCP_GATEWAY_HANDSHAKE_PREFIX } from '../src/core/plugins/mcp/environment.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function readLoggedPids(filePath: string): number[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(line => Number(line.trim()))
    .filter(pid => Number.isInteger(pid) && pid > 0);
}

async function waitForAllPidsDead(filePath: string, timeoutMs = 6_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = readLoggedPids(filePath);
    if (pids.every(pid => !isPidAlive(pid))) return pids;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return readLoggedPids(filePath).filter(isPidAlive);
}

/** Minimal standalone MCP stdio server script that records every spawned PID. */
function writeDownstreamProbeScript(dir: string): string {
  const scriptPath = join(dir, 'downstream-probe.mjs');
  writeFileSync(scriptPath, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2] || 'normal';
const pidLog = process.env.PROBE_PID_LOG;
if (pidLog) appendFileSync(pidLog, String(process.pid) + '\\n');

// Keep the process alive until stdin closes or signal arrives.
const keepAlive = setInterval(() => {}, 60_000);
const rl = createInterface({ input: process.stdin });

const writeMsg = (msg) => {
  process.stdout.write(JSON.stringify(msg) + '\\n');
};

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  if (req.method === 'initialize') {
    if (mode === 'hang-init') return;
    const reply = () => writeMsg({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'probe-downstream', version: '1.0.0' },
      },
    });
    if (mode === 'delay-init') setTimeout(reply, 200);
    else reply();
    return;
  }
  if (req.method === 'tools/list') {
    writeMsg({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{ name: 'probe_ping', description: 'probe', inputSchema: { type: 'object', properties: {} } }],
      },
    });
  }
});

rl.on('close', () => {
  clearInterval(keepAlive);
  process.exit(0);
});
process.on('SIGTERM', () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`);
  return scriptPath;
}

describe('MCP Gateway host socket safety, shutdown races, and downstream cleanup', () => {
  let home: string;
  let dataDir: string;
  let probeScript: string;
  let pidLogPath: string;
  const sessionIds: string[] = [];
  const servers: Server[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mcp-host-lifecycle-'));
    dataDir = join(home, '.botmux', 'data');
    mkdirSync(dataDir, { recursive: true });
    probeScript = writeDownstreamProbeScript(home);
    pidLogPath = join(home, 'spawned-pids.log');
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
  });

  afterEach(async () => {
    for (const pid of readLoggedPids(pidLogPath)) {
      if (isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))));
    for (const sessionId of sessionIds.splice(0)) {
      removeSessionMcpGatewayDir(sessionId, dataDir);
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function installProbePlugin(pluginId: string, mode: 'normal' | 'hang-init' | 'delay-init') {
    const source = join(home, `${pluginId}-src`);
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: `@botmux-ai/plugin-${pluginId}`,
      version: '0.1.0',
      type: 'module',
      keywords: ['botmux-plugin'],
      botmux: { schemaVersion: 1, id: pluginId },
    }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio',
      command: [process.execPath, probeScript, mode],
      env: { PROBE_PID_LOG: pidLogPath },
    }));
    installLocalPlugin(source);
  }

  it('survives abrupt client RST/disconnect right after handshake without uncaught socket errors', async () => {
    const sessionId = `rst-guard-${Date.now()}`;
    sessionIds.push(sessionId);
    installProbePlugin('probe-normal', 'normal');
    refreshSessionMcpRuntimeManifest({
      sessionId,
      pluginIds: ['probe-normal'],
      dataDir,
    });

    const hostErrors: Error[] = [];
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    const host = await startSessionMcpGatewayHost({
      sessionId,
      dataDir,
      onError: error => hostErrors.push(error),
    });
    const token = readMcpGatewayAuthToken(host.socketPath);

    try {
      // Burst of abusive/abrupt clients: valid token + immediate destroy/RST,
      // invalid token + immediate destroy/RST, and valid token + inline MCP
      // initialize + immediate abort.
      const initPayload = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'rst', version: '1' } },
      });
      await Promise.all(Array.from({ length: 12 }, async (_, idx) => {
        const client = createConnection({ path: host.socketPath });
        client.on('error', () => undefined);
        await once(client, 'connect');
        if (idx % 3 === 0) {
          client.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}${token}\n`);
        } else if (idx % 3 === 1) {
          client.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}bad-token\n`);
        } else {
          client.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}${token}\n${initPayload}\n`);
        }
        client.destroy();
      }));

      await new Promise(resolve => setTimeout(resolve, 150));
      expect(uncaught).toEqual([]);

      // The host must remain healthy and serve a clean subsequent client.
      const healthy = createConnection({ path: host.socketPath });
      healthy.on('error', () => undefined);
      try {
        await once(healthy, 'connect');
        await sendMcpGatewayHandshake(healthy, token);
        healthy.write(`${initPayload}\n`);
        const responseLine = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for initialize response')), 5_000);
          let buf = '';
          healthy.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              clearTimeout(timer);
              resolve(buf.slice(0, nl));
            }
          });
        });
        const parsed = JSON.parse(responseLine) as { id?: number; result?: { serverInfo?: { name?: string } } };
        expect(parsed.id).toBe(1);
        expect(parsed.result?.serverInfo?.name).toBe('botmux');
      } finally {
        healthy.destroy();
      }
    } finally {
      await host.close();
      process.off('uncaughtException', onUncaught);
    }

    // Any downstream spawned during the session must have exited cleanly.
    await vi.waitFor(() => {
      const alive = readLoggedPids(pidLogPath).filter(isPidAlive);
      expect(alive).toEqual([]);
    }, { timeout: 6_000 });
    expect(uncaught).toEqual([]);
    expect(hostErrors).toEqual([]);
  });

  it('keeps an error guard on accepted sockets after acceptMcpGatewayHandshake finishes reading', async () => {
    const sockPath = join(home, 'auth-guard.sock');
    const server = createServer();
    servers.push(server);
    server.listen(sockPath);
    await once(server, 'listening');

    const acceptedSockets: Socket[] = [];
    const results: boolean[] = [];
    server.on('connection', (socket) => {
      acceptedSockets.push(socket);
      void acceptMcpGatewayHandshake(socket, 'expected-secret').then(ok => {
        results.push(ok);
      });
    });

    // Case 1: invalid token -> handshake returns false and still guards EPIPE/ECONNRESET.
    const badClient = createConnection({ path: sockPath });
    badClient.on('error', () => undefined);
    await once(badClient, 'connect');
    badClient.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}wrong\n`);
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toBe(false);
    expect(acceptedSockets[0]!.listenerCount('error')).toBeGreaterThan(0);
    // Emitting EPIPE after readSocketLine cleaned up must NOT throw uncaught.
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => acceptedSockets[0]!.emit('error', epipe)).not.toThrow();
    badClient.destroy();

    // Case 2: valid token -> handshake returns true and still guards ECONNRESET
    // before StdioServerTransport.start() attaches its own listener.
    const goodClient = createConnection({ path: sockPath });
    goodClient.on('error', () => undefined);
    await once(goodClient, 'connect');
    goodClient.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}expected-secret\n`);
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results[1]).toBe(true);
    expect(acceptedSockets[1]!.listenerCount('error')).toBeGreaterThan(0);
    const econnreset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(() => acceptedSockets[1]!.emit('error', econnreset)).not.toThrow();
    goodClient.destroy();

    // Case 3: already-destroyed socket rejects fast instead of waiting 2s timeout.
    const destroyedSocket = acceptedSockets[1]!;
    destroyedSocket.destroy();
    const startedAt = Date.now();
    expect(await acceptMcpGatewayHandshake(destroyedSocket, 'expected-secret')).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it('closes cleanly without leaking downstream processes when host.close() races handshakes', async () => {
    const sessionId = `close-race-${Date.now()}`;
    sessionIds.push(sessionId);
    installProbePlugin('probe-delay', 'delay-init');
    refreshSessionMcpRuntimeManifest({
      sessionId,
      pluginIds: ['probe-delay'],
      dataDir,
    });

    const host = await startSessionMcpGatewayHost({ sessionId, dataDir });
    const token = readMcpGatewayAuthToken(host.socketPath);

    const initAndReady = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'race', version: '1' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ].join('\n');

    const clients: Socket[] = [];
    try {
      // Open multiple concurrent connections at different stages:
      // half-open (stalled mid-handshake) and pipelined auth+initialize.
      for (let i = 0; i < 6; i++) {
        const client = createConnection({ path: host.socketPath });
        client.on('error', () => undefined);
        clients.push(client);
      }
      await Promise.all(clients.map(c => once(c, 'connect')));
      // Even-indexed clients send pipelined auth + initialize immediately;
      // odd-indexed clients stall mid-handshake without a newline.
      clients.forEach((client, i) => {
        if (i % 2 === 0) {
          client.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}${token}\n${initAndReady}\n`);
        } else {
          client.write(`${MCP_GATEWAY_HANDSHAKE_PREFIX}partial`);
        }
      });

      // Immediately close the host while handshakes and gateway startups overlap.
      const closeStartedAt = Date.now();
      await host.close();
      expect(Date.now() - closeStartedAt).toBeLessThan(5_000);

      // Wait briefly to confirm no late downstream spawns occur after host.close().
      const pidsRightAfterClose = readLoggedPids(pidLogPath);
      await new Promise(resolve => setTimeout(resolve, 350));
      const pidsLater = readLoggedPids(pidLogPath);
      expect(pidsLater).toEqual(pidsRightAfterClose);

      // Every downstream process that did spawn before close must already be dead.
      const remaining = await waitForAllPidsDead(pidLogPath, 4_000);
      expect(remaining.filter(isPidAlive)).toEqual([]);
    } finally {
      for (const client of clients) client.destroy();
    }
  });

  it('aborts an in-flight hanging downstream initialize on gateway.close() and leaves no child alive', async () => {
    installProbePlugin('probe-hang', 'hang-init');
    const gateway = new PluginMcpGateway(['probe-hang'], { ...process.env, SESSION_DATA_DIR: dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'hang-init-client', version: '1.0.0' });

    await gateway.connect(serverTransport);
    await client.connect(clientTransport);

    // Wait until the hanging downstream process has actually spawned.
    await vi.waitFor(() => {
      expect(readLoggedPids(pidLogPath).length).toBeGreaterThanOrEqual(1);
    }, { timeout: 5_000 });
    const spawnedPids = readLoggedPids(pidLogPath);
    expect(spawnedPids.some(isPidAlive)).toBe(true);

    // Closing the gateway must interrupt the 10s initialize wait and kill the child.
    const startedAt = Date.now();
    await gateway.close();
    const elapsedMs = Date.now() - startedAt;
    await client.close().catch(() => undefined);

    expect(elapsedMs).toBeLessThan(4_500);
    await vi.waitFor(() => {
      expect(spawnedPids.filter(isPidAlive)).toEqual([]);
    }, { timeout: 4_000 });
  }, 15_000);

  it('prevents spawning downstream processes after gateway.close() has been called', async () => {
    installProbePlugin('probe-after-close', 'normal');
    const gateway = new PluginMcpGateway(['probe-after-close'], { ...process.env, SESSION_DATA_DIR: dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await gateway.connect(serverTransport);
    // Close before any initialize notification arrives.
    await gateway.close();
    // Repeated close is idempotent.
    await gateway.close();

    // Simulate a late queued oninitialized callback firing after close.
    gateway.server.oninitialized?.();
    await new Promise(resolve => setTimeout(resolve, 250));

    expect(readLoggedPids(pidLogPath)).toEqual([]);
    await clientTransport.close().catch(() => undefined);
  });

  it('does not spawn a child or leak the secret channel when ProtectedSecretClientTransport closes before or during start()', async () => {
    const markerFile = join(home, 'protected-child-spawned.txt');
    const spawnRecorder = join(home, 'record-spawn.mjs');
    writeFileSync(spawnRecorder, `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(markerFile)}, String(process.pid) + '\\n');
setInterval(() => {}, 60_000);
`);

    // Case 1: close() called while awaiting requestSecretChannel().
    let resolveChannel!: (channel: PassThrough) => void;
    const channelPromise = new Promise<PassThrough>(resolve => { resolveChannel = resolve; });
    const transport1 = new ProtectedSecretClientTransport({
      command: process.execPath,
      args: [spawnRecorder],
      env: { ...process.env as Record<string, string> },
      stderr: 'ignore',
      requestSecretChannel: () => channelPromise,
    });

    const startPromise = transport1.start();
    // Attach rejection handler immediately so Bun/Node never sees an unhandled rejection.
    const startOutcome = startPromise.then(() => 'resolved', (err: Error) => err.message);
    await transport1.close();

    const secretChannel = new PassThrough();
    resolveChannel(secretChannel);

    expect(await startOutcome).toMatch(/closed/i);
    expect(secretChannel.destroyed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(existsSync(markerFile)).toBe(false);

    // Case 2: close() called before start() never requests a secret channel or spawns.
    const requestSpy = vi.fn(async () => new PassThrough());
    const transport2 = new ProtectedSecretClientTransport({
      command: process.execPath,
      args: [spawnRecorder],
      env: { ...process.env as Record<string, string> },
      stderr: 'ignore',
      requestSecretChannel: requestSpy,
    });
    await transport2.close();
    await expect(transport2.start()).rejects.toThrow(/closed/i);
    expect(requestSpy).not.toHaveBeenCalled();
    expect(existsSync(markerFile)).toBe(false);
  });
});
