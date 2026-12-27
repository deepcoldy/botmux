import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RiffHostTools,
  RIFF_HOST_TOOLS_ROUTE,
  executeRiffHostTool,
  type RiffHostBinding,
  type RiffHostContext,
} from '../src/services/riff-host-tools.js';

const roots: string[] = [];
const servers: Server[] = [];
const strayPids: number[] = [];

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'riff-host-lifecycle-'));
  roots.push(dir);
  return dir;
}

function makeRequest(argv = ['project', 'status'], operationId = 'operation-0001') {
  return { argv, operationId };
}

function makeContext(dataDir = root(), overrides: Partial<RiffHostContext> = {}): RiffHostContext {
  const env = { ...process.env };
  delete env.BOTMUX_LARK_HOSTED;
  delete env.BOTMUX_LARK_APP_SECRET;
  return {
    sessionId: 'session-lifecycle',
    turnId: 'turn-1',
    dataDir,
    workingDir: dataDir,
    env,
    isCurrent: () => true,
    ...overrides,
  };
}

async function listen(gateway: RiffHostTools): Promise<{ url: string; port: number }> {
  const server = createServer((req, res) => { void gateway.handle(req, res); });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}${RIFF_HOST_TOOLS_ROUTE}`, port };
}

function createFakeChild(pid = 424242) {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn(() => true);
  Object.assign(child, { pid, stdin, stdout, stderr, kill });
  return { child, stdin, stdout, stderr, kill };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content.length > 0) return content;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitForPidExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

afterEach(async () => {
  for (const pid of strayPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Riff host tools lifecycle and resource safety', () => {
  it('settles immediately and idempotently on spawn error without leaking fence timer or temp dir', async () => {
    let isCurrentCalls = 0;
    let spawnedCwd = '';
    const { child, stdout, stderr } = createFakeChild();
    const ctx = makeContext(root(), {
      isCurrent: () => {
        isCurrentCalls++;
        return true;
      },
    });

    const result = await executeRiffHostTool(makeRequest(), ctx, {
      spawnImpl: ((_cmd, _args, opts) => {
        spawnedCwd = String(opts?.cwd ?? '');
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        });
        return child;
      }) as typeof spawn,
    });

    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'riff_host_execution_unknown; do not repeat this operation automatically',
    });
    expect(stdout.destroyed).toBe(true);
    expect(stderr.destroyed).toBe(true);
    expect(spawnedCwd).not.toBe('');
    expect(existsSync(spawnedCwd)).toBe(false);

    // Late duplicate close/error events must remain harmless no-ops.
    child.emit('close', 0);
    child.emit('error', new Error('late error'));

    // Fence interval (100ms) must have been cleared on settlement.
    const callsAfterSettle = isCurrentCalls;
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(isCurrentCalls).toBe(callsAfterSettle);
  });

  it('releases concurrency slots after repeated spawn errors instead of exhausting the 16-slot cap', async () => {
    const gateway = new RiffHostTools((request, ctx) => executeRiffHostTool(request, ctx, {
      spawnImpl: ((_cmd, _args, opts) => {
        const { child } = createFakeChild();
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }));
        });
        expect(typeof opts?.cwd).toBe('string');
        return child;
      }) as typeof spawn,
    }));
    const { url } = await listen(gateway);
    const binding: RiffHostBinding = gateway.bind(url, makeContext());

    for (let i = 0; i < 20; i++) {
      const opId = `spawn-err-${String(i).padStart(4, '0')}`;
      const postRes = await fetch(binding.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${binding.token}` },
        body: JSON.stringify(makeRequest(['project', 'status'], opId)),
      });
      expect(postRes.status, `operation ${opId} must not hit 429 riff_host_busy`).not.toBe(429);
      expect([200, 202]).toContain(postRes.status);

      let completed = false;
      const deadline = Date.now() + 3_000;
      while (!completed && Date.now() < deadline) {
        const pollRes = await fetch(`${binding.url}?operationId=${opId}`, {
          headers: { authorization: `Bearer ${binding.token}` },
        });
        expect([200, 202]).toContain(pollRes.status);
        const body = await pollRes.json() as { state: string; result?: { exitCode: number; stderr: string } };
        if (pollRes.status === 200 && body.state === 'completed') {
          expect(body.result?.exitCode).toBe(1);
          expect(body.result?.stderr).toContain('riff_host_execution_unknown');
          completed = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(completed).toBe(true);
    }
  });

  it('unrefs deadline, fence, and exit drain timers so they cannot pin the event loop', async () => {
    const unrefedTimeouts: number[] = [];
    let unrefedIntervals = 0;
    const origSetTimeout = globalThis.setTimeout;
    const origSetInterval = globalThis.setInterval;

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const handle = origSetTimeout(fn, delay, ...args);
      const origUnref = handle.unref?.bind(handle);
      if (origUnref) {
        handle.unref = () => {
          unrefedTimeouts.push(Number(delay ?? 0));
          return origUnref();
        };
      }
      return handle;
    }) as typeof setTimeout;

    globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const handle = origSetInterval(fn, delay, ...args);
      const origUnref = handle.unref?.bind(handle);
      if (origUnref) {
        handle.unref = () => {
          unrefedIntervals++;
          return origUnref();
        };
      }
      return handle;
    }) as typeof setInterval;

    try {
      const { child } = createFakeChild();
      const result = await executeRiffHostTool(makeRequest(), makeContext(), {
        exitDrainMs: 40,
        spawnImpl: (() => {
          queueMicrotask(() => { child.emit('exit', 0); });
          return child;
        }) as typeof spawn,
      });
      expect(result.exitCode).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.setInterval = origSetInterval;
    }

    expect(unrefedIntervals).toBeGreaterThanOrEqual(1);
    expect(unrefedTimeouts).toContain(6 * 60_000);
    expect(unrefedTimeouts).toContain(40);
  });

  it.skipIf(process.platform === 'win32')('kills the spawned tool process group on cancellation instead of leaving grandchildren alive', async () => {
    const dir = root();
    const pidFile = join(dir, 'grandchild.pid');
    const fixture = join(dir, 'spawn-grandchild.mjs');
    writeFileSync(fixture, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));

    let current = true;
    const ctx = makeContext(dir, {
      cliPath: fixture,
      isCurrent: () => current,
    });

    const execution = executeRiffHostTool(makeRequest(), ctx, { exitDrainMs: 250 });
    const grandchildPid = Number(await waitForFile(pidFile));
    strayPids.push(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Trigger fence cancellation -> fail() must kill the whole process group.
    current = false;
    const result = await execution;
    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'riff_host_execution_unknown; do not repeat this operation automatically',
    });
    expect(await waitForPidExit(grandchildPid)).toBe(true);
  });

  it('falls back to child.kill(SIGKILL) when process-group kill fails', async () => {
    const { child, kill } = createFakeChild(515151);
    let current = true;
    const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    const execution = executeRiffHostTool(makeRequest(), makeContext(root(), {
      isCurrent: () => current,
    }), {
      spawnImpl: (() => child) as typeof spawn,
      killProcessGroup: (pid, signal) => {
        groupKills.push({ pid, signal });
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      },
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    current = false;
    await new Promise(resolve => setTimeout(resolve, 160));
    child.emit('close', null);
    const result = await execution;

    expect(result.exitCode).toBe(1);
    if (process.platform !== 'win32') {
      expect(groupKills.length).toBeGreaterThanOrEqual(1);
      expect(groupKills[0]).toEqual({ pid: 515151, signal: 'SIGKILL' });
    }
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.skipIf(process.platform === 'win32')('settles after the finite exit drain window when a grandchild keeps inherited stdio pipes open', async () => {
    const dir = root();
    const pidFile = join(dir, 'holder.pid');
    const fixture = join(dir, 'exit-with-pipe-holder.mjs');
    writeFileSync(fixture, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "process.stdout.write('parent-done\\n');",
      "const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', process.stdout, process.stderr] });",
      `writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));`,
      'holder.unref();',
      'process.exit(0);',
    ].join('\n'));

    let isCurrentCalls = 0;
    const ctx = makeContext(dir, {
      cliPath: fixture,
      isCurrent: () => {
        isCurrentCalls++;
        return true;
      },
    });

    const startedAt = Date.now();
    const execution = executeRiffHostTool(makeRequest(), ctx, { exitDrainMs: 120 });
    const holderPid = Number(await waitForFile(pidFile));
    strayPids.push(holderPid);
    const result = await execution;
    const elapsedMs = Date.now() - startedAt;

    expect(result).toEqual({
      exitCode: 0,
      stdout: 'parent-done\n',
      stderr: '',
    });
    expect(elapsedMs).toBeLessThan(3_000);

    // Fence timer must stop firing once exit drain settles the operation.
    const callsAfterSettle = isCurrentCalls;
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(isCurrentCalls).toBe(callsAfterSettle);
  });

  it('destroys the CLI download read stream when the client disconnects mid-transfer', async () => {
    const dir = root();
    const artifactPath = join(dir, 'botmux-cli-bin');
    const payload = Buffer.alloc(64 * 1024, 0x61);
    writeFileSync(artifactPath, payload);

    let activeStream: Readable | undefined;
    let firstChunkPushed = false;
    const gateway = new RiffHostTools(executeRiffHostTool, {
      cliArtifact: {
        available: () => true,
        path: artifactPath,
        createStream: () => {
          const stream = new Readable({
            read() {
              if (!firstChunkPushed) {
                firstChunkPushed = true;
                this.push(Buffer.alloc(16 * 1024, 0x61));
              }
              // Intentionally pause without EOF to simulate an in-flight large binary transfer.
            },
          });
          activeStream = stream;
          return stream;
        },
      },
    });

    const { url, port } = await listen(gateway);
    const binding = gateway.bind(url, makeContext(dir));
    expect(binding.cliSha256).toMatch(/^[a-f0-9]{64}$/);

    const streamClosed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000);
      const check = () => {
        if (!activeStream) {
          setTimeout(check, 10);
          return;
        }
        if (activeStream.destroyed) {
          clearTimeout(timer);
          resolve(true);
          return;
        }
        activeStream.once('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      };
      check();
    });

    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(
          `GET ${RIFF_HOST_TOOLS_ROUTE}?artifact=cli HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${port}\r\n`
          + `Authorization: Bearer ${binding.token}\r\n\r\n`,
        );
      });
      socket.once('data', (chunk) => {
        expect(chunk.toString('utf8')).toContain('200 OK');
        socket.destroy();
        resolve();
      });
    });

    expect(await streamClosed).toBe(true);
    expect(activeStream?.destroyed).toBe(true);
  });

  it('serves the full CLI binary artifact cleanly and handles stream read errors safely', async () => {
    const dir = root();
    const artifactPath = join(dir, 'botmux-cli-bin');
    const payload = Buffer.from('ELF-mock-cli-binary-payload-'.repeat(2048), 'utf8');
    writeFileSync(artifactPath, payload);

    // 1) Normal full download using the default fs.createReadStream path.
    const okGateway = new RiffHostTools(executeRiffHostTool, {
      cliArtifact: { available: () => true, path: artifactPath },
    });
    const okServer = await listen(okGateway);
    const okBinding = okGateway.bind(okServer.url, makeContext(dir));
    const res = await fetch(`${okBinding.url}?artifact=cli`, {
      headers: { authorization: `Bearer ${okBinding.token}` },
    });
    expect(res.status).toBe(200);
    expect(Number(res.headers.get('content-length'))).toBe(payload.length);
    const downloaded = Buffer.from(await res.arrayBuffer());
    expect(downloaded.equals(payload)).toBe(true);

    // 2) Stream error destroys the HTTP response without crashing the server.
    const errGateway = new RiffHostTools(executeRiffHostTool, {
      cliArtifact: {
        available: () => true,
        path: artifactPath,
        createStream: () => {
          let emitted = false;
          return new Readable({
            read() {
              if (!emitted) {
                emitted = true;
                this.push(Buffer.from('partial'));
                queueMicrotask(() => this.destroy(Object.assign(new Error('EIO'), { code: 'EIO' })));
              }
            },
          });
        },
      },
    });
    const errServer = await listen(errGateway);
    const errBinding = errGateway.bind(errServer.url, makeContext(dir));

    const clientClosed = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port: errServer.port });
      const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 2_000);
      socket.resume();
      socket.on('error', () => { clearTimeout(timer); resolve(true); });
      socket.on('close', () => { clearTimeout(timer); resolve(true); });
      socket.once('connect', () => {
        socket.write(
          `GET ${RIFF_HOST_TOOLS_ROUTE}?artifact=cli HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${errServer.port}\r\n`
          + `Authorization: Bearer ${errBinding.token}\r\n\r\n`,
        );
      });
    });
    expect(clientClosed).toBe(true);
  });
});
