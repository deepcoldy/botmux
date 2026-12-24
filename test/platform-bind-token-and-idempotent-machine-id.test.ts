import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BIND_CREDENTIAL_MAX_BYTES,
  cmdBind,
  cmdUnbind,
  type BindCommandDependencies,
} from '../src/platform/bind.js';
import {
  PLATFORM_BINDING_MAX_BYTES,
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_REVISION_PATH,
  PLATFORM_PENDING_MACHINE_ID_PATH,
  clearPendingPlatformMachineId,
  clearPlatformBinding,
  ensurePendingPlatformMachineId,
  readPendingPlatformRemovals,
  addPendingPlatformRemoval,
  removePendingPlatformRemoval,
  resolvePendingPlatformMachineId,
  unbindPlatformAtomic,
  removePlatformBinding,
  readPlatformBindingByUrl,
  readPlatformBindingRevision,
  readPlatformBindings,
  upsertPlatformBinding,
  type PlatformBinding,
} from '../src/platform/binding.js';
import { PlatformTunnelSupervisor } from '../src/platform/tunnel-supervisor.js';
import { readSecureHostFileSync, writeSecureHostFileSync } from '../src/platform/secure-host-file.js';
import { spawnTsScript } from './helpers/ts-runner.js';

// Read the persisted pending store through the same secure-file primitive the
// production code uses, instead of a test-only production export.
function pendingMachineId(platformUrl: string): string | null {
  const raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, PLATFORM_BINDING_MAX_BYTES);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { entries?: Record<string, string> };
    return parsed.entries?.[new URL(platformUrl).origin] ?? null;
  } catch {
    return null;
  }
}

interface RecordedRequest {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>,
) => void;

interface MockPlatformServer {
  url: string;
  requests: RecordedRequest[];
  setHandler(handler: RouteHandler): void;
  close(): Promise<void>;
}

async function startMockPlatformServer(): Promise<MockPlatformServer> {
  const requests: RecordedRequest[] = [];
  let handler: RouteHandler = (_req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      machineId: typeof body.machineId === 'string' ? body.machineId : 'fallback-id',
      machineToken: `tok-${String(body.machineId ?? 'x')}`,
    }));
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        body = {};
      }
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
      handler(req, res, body);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setHandler(next: RouteHandler) {
      handler = next;
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function makeBlob(platformUrl: string, token: string): string {
  return Buffer.from(JSON.stringify({ u: platformUrl, t: token }), 'utf8').toString('base64url');
}

function deps(overrides: BindCommandDependencies = {}): BindCommandDependencies {
  return {
    isAgentContext: () => false,
    env: {},
    platform: 'linux',
    hostname: () => 'e2e-bind-host',
    sleep: async () => {},
    callDashboard: async () => ({ ok: false, reason: 'not-running' }),
    readGlobalConfig: () => ({ remoteAccess: true }),
    mergeGlobalConfig: vi.fn(),
    repairOpenPlatformRedirects: async () => ({ ok: true as const, results: [], wanted: [] }),
    ...overrides,
  };
}

let serverA: MockPlatformServer;
let serverB: MockPlatformServer;
let scratchDir: string;

beforeAll(async () => {
  serverA = await startMockPlatformServer();
  serverB = await startMockPlatformServer();
});

afterAll(async () => {
  await Promise.all([serverA.close(), serverB.close()]);
});

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'botmux-bind-e2e-'));
  try { chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600); } catch { /* absent */ }
  try { rmSync(PLATFORM_PENDING_MACHINE_ID_PATH, { force: true }); } catch { /* absent */ }
  clearPlatformBinding();
  serverA.requests.length = 0;
  serverB.requests.length = 0;
  serverA.setHandler((_req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      machineId: String(body.machineId),
      machineToken: `token-a-${String(body.machineId)}`,
    }));
  });
  serverB.setHandler((_req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      machineId: String(body.machineId),
      machineToken: `token-b-${String(body.machineId)}`,
    }));
  });
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  try { chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600); } catch { /* absent */ }
  try { rmSync(PLATFORM_PENDING_MACHINE_ID_PATH, { force: true }); } catch { /* absent */ }
  clearPlatformBinding();
  rmSync(scratchDir, { recursive: true, force: true });
  process.exitCode = 0;
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.error).mockRestore();
});

describe('botmux bind --token-file & --token-stdin', () => {
  it('prints updated usage for --help and -h with exitCode 0 without touching network', async () => {
    for (const flag of ['--help', '-h']) {
      process.exitCode = 0;
      vi.mocked(console.log).mockClear();
      await cmdBind([flag], deps());
      expect(process.exitCode).toBe(0);
      const out = vi.mocked(console.log).mock.calls.map(c => String(c[0])).join('\n');
      expect(out).toContain('--token-file');
      expect(out).toContain('--token-stdin');
      expect(out).toContain('--fresh');
    }
    expect(serverA.requests).toHaveLength(0);
  });

  it('binds end-to-end with --token-file (blob + raw code with --platform) trimming whitespace', async () => {
    const blob = makeBlob(serverA.url, 'secret-one-time-code-1');
    const tokenFile = join(scratchDir, 'bind-blob.txt');
    writeFileSync(tokenFile, `  ${blob}\r\n\n`, { mode: 0o600 });
    const repair = vi.fn(async () => ({ ok: true as const, results: [], wanted: [] }));

    await cmdBind(['--token-file', tokenFile, '--name', 'from-file-host'], deps({ repairOpenPlatformRedirects: repair }));

    expect(repair).toHaveBeenCalledExactlyOnceWith();

    expect(process.exitCode).toBe(0);
    expect(serverA.requests).toHaveLength(1);
    expect(serverA.requests[0]!.url).toBe('/api/bind');
    expect(serverA.requests[0]!.body.code).toBe('secret-one-time-code-1');
    const savedA = readPlatformBindingByUrl(serverA.url);
    expect(savedA).toMatchObject({
      platformUrl: serverA.url,
      machineId: serverA.requests[0]!.body.machineId,
      machineToken: `token-a-${String(serverA.requests[0]!.body.machineId)}`,
      name: 'from-file-host',
    });
    expect(lstatSync(PLATFORM_BINDING_PATH).mode & 0o777).toBe(0o600);
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);

    // Also support --token-file=<path> with raw code + --platform
    const rawFile = join(scratchDir, 'raw-token.txt');
    writeFileSync(rawFile, '\t raw-code-b \n', { mode: 0o600 });
    await cmdBind([`--token-file=${rawFile}`, '--platform', serverB.url], deps());
    expect(process.exitCode).toBe(0);
    expect(serverB.requests).toHaveLength(1);
    expect(serverB.requests[0]!.body.code).toBe('raw-code-b');
    expect(readPlatformBindingByUrl(serverB.url)?.platformUrl).toBe(serverB.url);
  });

  it('rejects missing, empty, symlink, directory, FIFO, oversized, and missing-arg --token-file fail-closed', async () => {
    // 1. Missing --token-file value
    for (const badArgs of [['--token-file'], ['--token-file', ''], ['--token-file=']]) {
      process.exitCode = 0;
      await cmdBind(badArgs, deps());
      expect(process.exitCode).toBe(1);
    }

    // 2. Missing file
    process.exitCode = 0;
    await cmdBind(['--token-file', join(scratchDir, 'does-not-exist.txt')], deps());
    expect(process.exitCode).toBe(1);

    // 3. Empty & whitespace-only files
    const emptyFile = join(scratchDir, 'empty.txt');
    writeFileSync(emptyFile, '   \n\t\r\n');
    process.exitCode = 0;
    await cmdBind(['--token-file', emptyFile], deps());
    expect(process.exitCode).toBe(1);

    // 4. Symlink to a valid token file (must be rejected via O_NOFOLLOW)
    const realFile = join(scratchDir, 'real-token.txt');
    writeFileSync(realFile, makeBlob(serverA.url, 'should-never-be-sent'));
    const linkFile = join(scratchDir, 'symlink-token.txt');
    symlinkSync(realFile, linkFile);
    process.exitCode = 0;
    await cmdBind(['--token-file', linkFile], deps());
    expect(process.exitCode).toBe(1);

    // 5. Directory
    const dirPath = join(scratchDir, 'token-dir');
    mkdirSync(dirPath);
    process.exitCode = 0;
    await cmdBind(['--token-file', dirPath], deps());
    expect(process.exitCode).toBe(1);

    // 6. FIFO (named pipe) with NO writer — O_NONBLOCK must prevent hanging and fstat must reject
    const fifoPath = join(scratchDir, 'token.fifo');
    let fifoCreated = false;
    try {
      execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
      fifoCreated = true;
    } catch {
      fifoCreated = false;
    }
    if (process.platform === 'linux') {
      expect(fifoCreated).toBe(true);
    }
    if (fifoCreated) {
      process.exitCode = 0;
      await cmdBind(['--token-file', fifoPath], deps());
      expect(process.exitCode).toBe(1);
    }

    // 7. Unreadable file (non-root POSIX)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const unreadableFile = join(scratchDir, 'unreadable-token.txt');
      writeFileSync(unreadableFile, makeBlob(serverA.url, 'unreadable-secret'), { mode: 0o600 });
      chmodSync(unreadableFile, 0o000);
      try {
        process.exitCode = 0;
        await cmdBind(['--token-file', unreadableFile], deps());
        expect(process.exitCode).toBe(1);
      } finally {
        chmodSync(unreadableFile, 0o600);
      }
    }

    // 8. Oversized file (> BIND_CREDENTIAL_MAX_BYTES)
    const hugeFile = join(scratchDir, 'huge-token.txt');
    writeFileSync(hugeFile, 'a'.repeat(BIND_CREDENTIAL_MAX_BYTES + 1));
    process.exitCode = 0;
    await cmdBind(['--token-file', hugeFile], deps());
    expect(process.exitCode).toBe(1);

    expect(serverA.requests).toHaveLength(0);
    expect(readPlatformBindings()).toEqual([]);
  });

  it('binds end-to-end with --token-stdin (in-process stream) and rejects empty or oversized stdin', async () => {
    const blob = makeBlob(serverA.url, 'stdin-secret-code');
    await cmdBind(
      ['--token-stdin', '--name', 'stdin-host'],
      deps({ stdin: Readable.from([`  ${blob}\n`]) }),
    );
    expect(process.exitCode).toBe(0);
    expect(serverA.requests).toHaveLength(1);
    expect(serverA.requests[0]!.body.code).toBe('stdin-secret-code');
    expect(readPlatformBindingByUrl(serverA.url)?.name).toBe('stdin-host');

    // Empty / whitespace-only stdin fails closed
    process.exitCode = 0;
    await cmdBind(['--token-stdin'], deps({ stdin: Readable.from(['  \n\t ']) }));
    expect(process.exitCode).toBe(1);

    // Oversized stdin fails closed before network
    process.exitCode = 0;
    await cmdBind(
      ['--token-stdin'],
      deps({ stdin: Readable.from([Buffer.alloc(BIND_CREDENTIAL_MAX_BYTES + 16, 0x61)]) }),
    );
    expect(process.exitCode).toBe(1);
    expect(serverA.requests).toHaveLength(1);
  });

  it('returns on the first newline without waiting for stdin EOF (interactive PTY shape)', async () => {
    const blob = makeBlob(serverA.url, 'enter-only-token');
    // A TTY-like stream: delivers the credential line once but never ends until destroyed.
    let pushed = false;
    const lingering = new Readable({
      read() {
        if (!pushed) {
          pushed = true;
          this.push(`${blob}\n`);
        }
      },
    });
    try {
      const bindDone = cmdBind(['--token-stdin'], deps({ stdin: lingering }));
      const outcome = await Promise.race([
        bindDone.then(() => 'resolved' as const),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 3000)),
      ]);
      expect(outcome).toBe('resolved');
      expect(serverA.requests).toHaveLength(1);
      expect(serverA.requests[0]!.body.code).toBe('enter-only-token');
    } finally {
      lingering.destroy();
    }
  });

  it('binds end-to-end via real CLI subprocess with piped stdin and no credential in argv', async () => {
    const subHome = join(scratchDir, 'sub-home');
    mkdirSync(subHome, { mode: 0o700 });
    const blob = makeBlob(serverA.url, 'subprocess-piped-secret');

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: subHome, USERPROFILE: subHome };
    delete env.BOTMUX_SESSION_ID;
    delete env.BOTMUX_WORKFLOW;

    const argv = ['bind', '--token-stdin', '--name', 'piped-child'];
    expect(argv.join(' ')).not.toContain('subprocess-piped-secret');
    expect(argv.join(' ')).not.toContain(blob);

    const child = spawnTsScript('src/cli.ts', argv, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.stdin?.end(`${blob}\n`);

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code));
    });

    expect(exitCode, `stdout=${stdout}\nstderr=${stderr}`).toBe(0);
    // The IP-family fallback may repeat the POST under load; every bind attempt
    // must carry the same credential and the same resolved machineId. Filter to
    // the bind endpoint so unrelated late probes on the shared server cannot
    // perturb the assertion.
    const bindRequests = serverA.requests.filter(request => request.url === '/api/bind');
    expect(bindRequests.length).toBeGreaterThanOrEqual(1);
    for (const request of bindRequests) {
      expect(request.body.code).toBe('subprocess-piped-secret');
      expect(request.body.machineId).toBe(bindRequests[0]!.body.machineId);
    }

    const subPlatformPath = join(subHome, '.botmux', 'platform.json');
    const subPendingPath = join(subHome, '.botmux', 'platform-pending-machine-id.json');
    expect(existsSync(subPlatformPath)).toBe(true);
    expect(lstatSync(subPlatformPath).mode & 0o777).toBe(0o600);
    expect(existsSync(subPendingPath)).toBe(false);
    const persisted = JSON.parse(readFileSync(subPlatformPath, 'utf8')) as {
      platformUrl: string;
      machineId: string;
      machineToken: string;
      name: string;
    };
    expect(persisted.platformUrl).toBe(serverA.url);
    expect(persisted.machineId).toBe(bindRequests[0]!.body.machineId);
    expect(persisted.name).toBe('piped-child');
  });

  it('rejects mutually exclusive and duplicate credential flag combinations before any I/O or network', async () => {
    const validFile = join(scratchDir, 'valid-blob.txt');
    const blob = makeBlob(serverA.url, 'never-sent');
    writeFileSync(validFile, `${blob}\n`);

    const invalidCombos: string[][] = [
      [blob, '--token-file', validFile],
      ['--token-file', validFile, blob],
      [blob, '--token-stdin'],
      ['--token-stdin', blob],
      ['--token-file', validFile, '--token-stdin'],
      ['--token-stdin', '--token-file', validFile],
      ['--token-file', validFile, '--token-file', validFile],
      ['--token-file', validFile, `--token-file=${validFile}`],
      ['--token-stdin', '--token-stdin'],
    ];

    for (const combo of invalidCombos) {
      process.exitCode = 0;
      await cmdBind(combo, deps({ stdin: Readable.from([`${blob}\n`]) }));
      expect(process.exitCode, `expected failure for args: ${combo.join(' ')}`).toBe(1);
    }
    expect(serverA.requests).toHaveLength(0);
    expect(readPlatformBindings()).toEqual([]);
  });
});

describe('idempotent pending machineId persisted before network bind', () => {
  it('persists pending machineId (0o600) before POST /api/bind and reuses the exact same ID after socket drop or HTTP 500', async () => {
    let generatedCount = 0;
    const nextMachineId = () => `idempotent00000${++generatedCount}`;
    const blob = makeBlob(serverA.url, 'retry-code-1');

    // Phase 1: server abruptly destroys socket on first bind attempt.
    let sawPendingOnDiskDuringRequest = false;
    let pendingModeDuringRequest = 0;
    let recordedOnSocketDrop = '';
    serverA.setHandler((req, _res, body) => {
      recordedOnSocketDrop = String(body.machineId);
      if (existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)) {
        sawPendingOnDiskDuringRequest = true;
        pendingModeDuringRequest = lstatSync(PLATFORM_PENDING_MACHINE_ID_PATH).mode & 0o777;
      }
      req.socket.destroy();
    });

    await cmdBind([blob], deps({ newMachineId: nextMachineId }));
    expect(process.exitCode).toBe(1);
    expect(sawPendingOnDiskDuringRequest).toBe(true);
    expect(pendingModeDuringRequest).toBe(0o600);
    expect(recordedOnSocketDrop).toBe('idempotent000001');
    expect(existsSync(PLATFORM_BINDING_PATH)).toBe(false);
    expect(pendingMachineId(serverA.url)).toBe('idempotent000001');

    // Phase 2: server returns HTTP 500 on second attempt — must reuse the exact same ID.
    let recordedOn500 = '';
    serverA.setHandler((_req, res, body) => {
      recordedOn500 = String(body.machineId);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'transient_server_error' }));
    });

    process.exitCode = 0;
    await cmdBind([blob], deps({ newMachineId: nextMachineId }));
    expect(process.exitCode).toBe(1);
    expect(recordedOn500).toBe('idempotent000001');
    expect(generatedCount).toBe(1);
    expect(existsSync(PLATFORM_BINDING_PATH)).toBe(false);

    // Phase 3: server succeeds on third attempt — must STILL receive idempotent000001, write platform.json, and clean up pending file.
    let recordedOnSuccess = '';
    serverA.setHandler((_req, res, body) => {
      recordedOnSuccess = String(body.machineId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        machineId: String(body.machineId),
        machineToken: 'committed-token-1',
      }));
    });

    process.exitCode = 0;
    await cmdBind([blob], deps({ newMachineId: nextMachineId }));
    expect(process.exitCode).toBe(0);
    expect(recordedOnSuccess).toBe('idempotent000001');
    expect(generatedCount).toBe(1);
    expect(readPlatformBindingByUrl(serverA.url)).toMatchObject({
      platformUrl: serverA.url,
      machineId: 'idempotent000001',
      machineToken: 'committed-token-1',
    });
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);
    expect(pendingMachineId(serverA.url)).toBeNull();
  });

  it('persists and reuses pending machineId across interrupted Device-Auth (/api/bind-sessions) retries', async () => {
    let generatedCount = 0;
    const nextMachineId = () => `deviceauth00000${++generatedCount}`;

    // Attempt 1: /api/bind-sessions returns HTTP 500 after recording machineId #1.
    let firstMachineId = '';
    serverA.setHandler((req, res, body) => {
      if (req.url === '/api/bind-sessions') {
        firstMachineId = String(body.machineId);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'backend_restarting' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await cmdBind([serverA.url, '--no-open'], deps({ newMachineId: nextMachineId }));
    expect(process.exitCode).toBe(1);
    expect(firstMachineId).toBe('deviceauth000001');
    expect(pendingMachineId(serverA.url)).toBe('deviceauth000001');

    // Attempt 2: /api/bind-sessions + /poll succeed and must receive the EXACT same machineId.
    const seenIds: string[] = [];
    serverA.setHandler((req, res, body) => {
      seenIds.push(String(body.machineId));
      if (req.url === '/api/bind-sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          sessionId: 'sess-retry',
          pollToken: 'poll-tok-1',
          userCode: 'WXYZ-1234',
          verifyUrl: `${serverA.url}/verify?s=sess-retry`,
          expiresInSec: 60,
          intervalSec: 1,
        }));
        return;
      }
      if (req.url === '/api/bind-sessions/sess-retry/poll') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          status: 'approved',
          machineId: String(body.machineId),
          machineToken: 'device-auth-tok-1',
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    process.exitCode = 0;
    await cmdBind([`${serverA.url}/`, '--no-open'], deps({ newMachineId: nextMachineId }));
    expect(process.exitCode).toBe(0);
    expect(seenIds).toEqual(['deviceauth000001', 'deviceauth000001']);
    expect(generatedCount).toBe(1);
    expect(readPlatformBindingByUrl(serverA.url)).toMatchObject({
      platformUrl: serverA.url,
      machineId: 'deviceauth000001',
      machineToken: 'device-auth-tok-1',
    });
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);
  });

  it('assigns distinct pending machineIds per normalized platformUrl and deduplicates equivalent URL forms', () => {
    let seq = 0;
    const gen = () => `multi-id-${++seq}`;

    const idA1 = ensurePendingPlatformMachineId(`${serverA.url}/`, gen);
    const idA2 = ensurePendingPlatformMachineId(serverA.url.replace('http://', 'HTTP://'), gen);
    const idB = ensurePendingPlatformMachineId(serverB.url, gen);

    expect(idA1).toBe('multi-id-1');
    expect(idA2).toBe('multi-id-1');
    expect(idB).toBe('multi-id-2');
    expect(idA1).not.toBe(idB);
    expect(pendingMachineId(serverA.url)).toBe('multi-id-1');
    expect(pendingMachineId(serverB.url)).toBe('multi-id-2');
  });

  it('recovers cleanly from corrupt or truncated pending state files without crashing bind', async () => {
    const corruptPayloads = [
      '{truncated-json',
      '',
      'null',
      '[]',
      JSON.stringify({ version: 99, entries: {} }),
      JSON.stringify({ version: 1, entries: 'not-an-object' }),
    ];

    for (let i = 0; i < corruptPayloads.length; i++) {
      clearPlatformBinding();
      writeSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, corruptPayloads[i]!);
      expect(pendingMachineId(serverA.url)).toBeNull();

      process.exitCode = 0;
      const blob = makeBlob(serverA.url, `recover-code-${i}`);
      await cmdBind([blob], deps({ newMachineId: () => `recovered-${i}` }));
      expect(process.exitCode, `corrupt payload index ${i}`).toBe(0);
      expect(readPlatformBindingByUrl(serverA.url)?.machineId).toBe(`recovered-${i}`);
      expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);
    }
  });

  it('fails closed if pending state file is a symlink or has unsafe permissions', async () => {
    const target = join(scratchDir, 'evil-target.json');
    writeFileSync(target, '{}', { mode: 0o600 });
    mkdirSync(join(PLATFORM_PENDING_MACHINE_ID_PATH, '..'), { recursive: true, mode: 0o700 });
    symlinkSync(target, PLATFORM_PENDING_MACHINE_ID_PATH);

    const blob = makeBlob(serverA.url, 'must-not-proceed');
    await cmdBind([blob], deps());
    expect(process.exitCode).toBe(1);
    expect(serverA.requests).toHaveLength(0);

    rmSync(PLATFORM_PENDING_MACHINE_ID_PATH, { force: true });
    writeSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, JSON.stringify({ version: 1, entries: {} }));
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);

    process.exitCode = 0;
    await cmdBind([blob], deps());
    expect(process.exitCode).toBe(1);
    expect(serverA.requests).toHaveLength(0);
  });

  it('cleans up pending state on unbind (<url>, --all, and no-arg) so fresh rebinds allocate new machineIds', async () => {
    let seq = 0;
    const gen = () => `unbind-id-${++seq}`;

    // Pending entries for both A and B (neither bound yet)
    expect(ensurePendingPlatformMachineId(serverA.url, gen)).toBe('unbind-id-1');
    expect(ensurePendingPlatformMachineId(serverB.url, gen)).toBe('unbind-id-2');

    // Targeted unbind A clears only A's pending entry, preserving B's
    await cmdUnbind([serverA.url], deps());
    expect(process.exitCode).toBe(0);
    expect(pendingMachineId(serverA.url)).toBeNull();
    expect(pendingMachineId(serverB.url)).toBe('unbind-id-2');

    // Fresh bind for A allocates a brand-new ID (unbind-id-3), not unbind-id-1
    await cmdBind([makeBlob(serverA.url, 'after-unbind-a')], deps({ newMachineId: gen }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(serverA.url)?.machineId).toBe('unbind-id-3');
    // B's pending ID is still preserved
    expect(pendingMachineId(serverB.url)).toBe('unbind-id-2');

    // Unbind --all removes bound A and clears pending B
    await cmdUnbind(['--all'], deps());
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindings()).toEqual([]);
    expect(pendingMachineId(serverB.url)).toBeNull();
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);

    // No-arg unbind when store is empty also cleans orphaned pending state
    expect(ensurePendingPlatformMachineId(serverA.url, gen)).toBe('unbind-id-4');
    await cmdUnbind([], deps());
    expect(process.exitCode).toBe(0);
    expect(pendingMachineId(serverA.url)).toBeNull();
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);

    // Explicit clearPendingPlatformMachineId on absent file is a clean no-op
    expect(clearPendingPlatformMachineId(serverA.url)).toBe(false);
  });
});

describe('P2 regressions: unbind cancels in-flight Device-Auth and identity resolution is atomic', () => {
  /** Drive one Device-Auth login whose first poll is held until `releasePoll`. */
  async function startGatedDeviceAuth(machineId: string): Promise<{
    bindPromise: Promise<void>;
    pollArrived: Promise<void>;
    releasePoll: () => void;
  }> {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let markArrived: () => void = () => {};
    const pollArrived = new Promise<void>(resolve => { markArrived = resolve; });

    serverA.setHandler((req, res, body) => {
      if (req.url === '/api/bind-sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          sessionId: 'sess-gated', pollToken: 'poll-gated', userCode: 'GATE-1',
          verifyUrl: `${serverA.url}/verify`, expiresInSec: 60, intervalSec: 1,
        }));
        return;
      }
      if (req.url?.startsWith('/api/bind-sessions/sess-gated/poll')) {
        markArrived();
        void gate.then(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            status: 'approved',
            machineId: String(body.machineId ?? machineId),
            machineToken: 'late-approved-token',
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const bindPromise = cmdBind([serverA.url, '--no-open'], deps({ newMachineId: () => machineId }));
    return { bindPromise, pollArrived, releasePoll: release };
  }

  it('no-arg pending-only unbind advances revision so a late approval cannot resurrect the binding', async () => {
    const gate = await startGatedDeviceAuth('pending-machine-p2-1');
    await gate.pollArrived;
    expect(pendingMachineId(serverA.url)).toBe('pending-machine-p2-1');

    const revisionBefore = readPlatformBindingRevision();
    try {
      await cmdUnbind([], deps());
      const revisionAfter = readPlatformBindingRevision();
      expect(revisionAfter).toBeGreaterThan(revisionBefore);
      expect(readPlatformBindings()).toEqual([]);
      expect(pendingMachineId(serverA.url)).toBeNull();
    } finally {
      gate.releasePoll();
    }

    await gate.bindPromise;
    expect(process.exitCode).toBe(1);
    // The late approved commit must have been rejected by the revision guard.
    expect(readPlatformBindings()).toEqual([]);
  });

  it('targeted pending-only unbind likewise invalidates the in-flight approval for that URL', async () => {
    const gate = await startGatedDeviceAuth('pending-machine-p2-2');
    await gate.pollArrived;

    const revisionBefore = readPlatformBindingRevision();
    try {
      await cmdUnbind([serverA.url], deps());
      expect(readPlatformBindingRevision()).toBeGreaterThan(revisionBefore);
      expect(readPlatformBindings()).toEqual([]);
    } finally {
      gate.releasePoll();
    }

    await gate.bindPromise;
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindings()).toEqual([]);
  });

  it('atomic resolver reuses a concurrently committed id instead of minting a second one', () => {
    clearPlatformBinding();
    // B's stale early snapshot: read before A commits.
    expect(readPlatformBindingByUrl(serverA.url)).toBeNull();

    // A allocates, commits, and upsert clears the pending entry.
    const committedId = resolvePendingPlatformMachineId(serverA.url, () => 'machine-first-0001');
    upsertPlatformBinding(
      { platformUrl: serverA.url, machineId: committedId, machineToken: 'tok-a' },
      { makePrimary: true },
    );
    expect(pendingMachineId(serverA.url)).toBeNull();
    expect(readPlatformBindingByUrl(serverA.url)?.machineId).toBe('machine-first-0001');

    // B resumes with its stale null snapshot and resolves through the atomic path.
    const retryId = resolvePendingPlatformMachineId(serverA.url, () => 'machine-retry-0002');
    expect(retryId).toBe('machine-first-0001');
    expect(readPlatformBindings()).toHaveLength(1);
  });
});

describe('R3 atomic unbind: write-ahead revision, corrupt pending, committed binding收口', () => {
  async function startGatedDeviceAuth(machineId: string) {
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let markArrived: () => void = () => {};
    const pollArrived = new Promise<void>(resolve => { markArrived = resolve; });
    serverA.setHandler((req, res, body) => {
      if (req.url === '/api/bind-sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          sessionId: 'sess-r3', pollToken: 'poll-r3', userCode: 'R3-1',
          verifyUrl: `${serverA.url}/verify`, expiresInSec: 60, intervalSec: 1,
        }));
        return;
      }
      if (req.url?.startsWith('/api/bind-sessions/sess-r3/poll')) {
        markArrived();
        void gate.then(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'approved', machineId: String(body.machineId ?? machineId), machineToken: 'late-r3' }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    const bindPromise = cmdBind([serverA.url, '--no-open'], deps({ newMachineId: () => machineId }));
    return { bindPromise, pollArrived, releasePoll: release };
  }

  it('corrupt pending + targeted unbind still advances revision and rejects late approval', async () => {
    const gate = await startGatedDeviceAuth('pending-corrupt-r3');
    await gate.pollArrived;
    // Simulate a truncated/corrupt pending file left by a crashed write.
    writeSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, '{truncated-json');

    const revisionBefore = readPlatformBindingRevision();
    try {
      await cmdUnbind([serverA.url], deps());
      expect(readPlatformBindingRevision()).toBeGreaterThan(revisionBefore);
    } finally {
      gate.releasePoll();
    }
    await gate.bindPromise;
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindings()).toEqual([]);
  });

  it('atomic url unbind removes a committed binding AND a residual pending record and bumps revision', () => {
    clearPlatformBinding();
    const id = ensurePendingPlatformMachineId(serverA.url, () => 'residual-id');
    upsertPlatformBinding({ platformUrl: serverA.url, machineId: id, machineToken: 'tok' }, { makePrimary: true });
    // Recreate pending after commit to model "binding committed, pending cleanup pending".
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [serverA.url]: 'residual-id' } }),
    );
    const revBefore = readPlatformBindingRevision();
    const outcome = unbindPlatformAtomic({ mode: 'url', url: serverA.url });
    expect(outcome.kind).toBe('removed');
    expect(readPlatformBindings()).toEqual([]);
    expect(pendingMachineId(serverA.url)).toBeNull();
    expect(readPlatformBindingRevision()).toBeGreaterThan(revBefore);
  });

  it('sole scope reports multiple without mutating when more than one binding exists', () => {
    clearPlatformBinding();
    upsertPlatformBinding({ platformUrl: serverA.url, machineId: 'a', machineToken: 'ta' }, { makePrimary: true });
    upsertPlatformBinding({ platformUrl: serverB.url, machineId: 'b', machineToken: 'tb' });
    const revBefore = readPlatformBindingRevision();
    const outcome = unbindPlatformAtomic({ mode: 'sole' });
    expect(outcome.kind).toBe('multiple');
    expect(readPlatformBindings()).toHaveLength(2);
    expect(readPlatformBindingRevision()).toBe(revBefore);
  });

  it('a revision-store fault fails the unbind without deleting pending and a retry recovers', async () => {
    const gate = await startGatedDeviceAuth('fault-recovery-r3');
    await gate.pollArrived;
    const revisionAtStart = readPlatformBindingRevision();
    // A symlink at the revision path makes the generation write fail closed.
    const revisionPath = PLATFORM_BINDING_REVISION_PATH;
    rmSync(revisionPath, { force: true });
    symlinkSync(join(scratchDir, 'rev-target'), revisionPath);
    try {
      await cmdUnbind([serverA.url], deps());
      expect(process.exitCode).toBe(1);
      // Write-ahead order: the pending record must survive the failed revision write.
      expect(pendingMachineId(serverA.url)).toBe('fault-recovery-r3');
    } finally {
      rmSync(revisionPath, { force: true });
    }
    // Restore the durable generation baseline; the retry must advance past it so
    // the in-flight approval holding revisionAtStart is rejected.
    writeSecureHostFileSync(revisionPath, `${revisionAtStart}\n`);

    process.exitCode = 0;
    try {
      await cmdUnbind([serverA.url], deps());
      expect(process.exitCode).toBe(0);
      expect(pendingMachineId(serverA.url)).toBeNull();
    } finally {
      gate.releasePoll();
    }
    await gate.bindPromise;
    expect(readPlatformBindings()).toEqual([]);
  });
});

describe('R4 generation-safe pending cleanup', () => {
  it('a stale upsert completion does not delete a newer generation pending', () => {
    clearPlatformBinding();
    // New generation already allocated after an unbind + re-resolve.
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [serverA.url]: 'new-id' } }),
    );
    // A delayed old-generation bind completion commits its old identity and
    // runs its post-commit pending cleanup.
    upsertPlatformBinding(
      { platformUrl: serverA.url, machineId: 'old-id', machineToken: 'old-tok' },
      { makePrimary: true },
    );
    expect(pendingMachineId(serverA.url)).toBe('new-id');
  });

  it('removePlatformBinding surfaces pending cleanup failure and retries on the next call', () => {
    clearPlatformBinding();
    upsertPlatformBinding(
      { platformUrl: serverA.url, machineId: 'old-id', machineToken: 'tok' },
      { makePrimary: true },
    );
    // Model a stranded residual pending left by an earlier cleanup failure.
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [serverA.url]: 'old-id' } }),
    );
    // Make the pending leaf fail the strict 0600 check (fail-closed). The binding
    // removal is durable, but the cleanup error must be visible so a durable
    // removal ledger can retry instead of being cleared.
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);
    expect(() => removePlatformBinding(serverA.url)).toThrow(/machineId 状态清理失败/);

    // Restore permissions and retry the same unbind: binding is already gone,
    // but the leftover pending must still be reconciled.
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600);
    const second = removePlatformBinding(serverA.url);
    expect(second.removed).toHaveLength(0);
    expect(pendingMachineId(serverA.url)).toBeNull();

    // A fresh bind must allocate a brand-new id, not reuse the stranded one.
    const rebound = resolvePendingPlatformMachineId(serverA.url, () => 'new-id');
    expect(rebound).toBe('new-id');
  });

  it('targeted unbind of a platform that has nothing fails non-zero while other bindings remain', async () => {
    clearPlatformBinding();
    upsertPlatformBinding(
      { platformUrl: serverA.url, machineId: 'keep-a', machineToken: 'tok-a' },
      { makePrimary: true },
    );
    process.exitCode = 0;
    await cmdUnbind([serverB.url], deps());
    expect(process.exitCode).toBe(1);
    const errCalls = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
    expect(errCalls).toContain('平台尚未绑定');
    // The unrelated existing binding is untouched.
    expect(readPlatformBindingByUrl(serverA.url)?.machineId).toBe('keep-a');
    expect(readPlatformBindings()).toHaveLength(1);
  });
});

describe('R5 identity variants and production retry', () => {
  it('conditional cleanup removes an exact-match target despite a corrupt sibling entry', () => {
    clearPlatformBinding();
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [serverA.url]: 'old-id', [serverB.url]: 42 } }),
    );
    const removed = clearPendingPlatformMachineId(serverA.url, 'old-id');
    expect(removed).toBe(true);
    // The matching target is gone and the corrupt sibling is purified.
    expect(pendingMachineId(serverA.url)).toBeNull();
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);
  });

  it('clears the REQUEST pending id when the platform returns a different server-assigned id', async () => {
    const blob = makeBlob(serverA.url, 'server-id-code');
    serverA.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ machineId: 'server-assigned-id', machineToken: 'tok-server' }));
    });
    process.exitCode = 0;
    await cmdBind([blob], deps({ newMachineId: () => 'requested-id' }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(serverA.url)?.machineId).toBe('server-assigned-id');
    expect(readPlatformBindingByUrl(serverA.url)?.requestMachineId).toBe('requested-id');
    // Pending stores the request id; the commit cleanup must target that id.
    expect(pendingMachineId(serverA.url)).toBeNull();
    expect(existsSync(PLATFORM_PENDING_MACHINE_ID_PATH)).toBe(false);
  });

  it('supervisor keeps the durable removal until pending cleanup succeeds, then reconciles to a new id', () => {
    clearPlatformBinding();
    // Committed binding with the persisted/server id and a residual request-id pending.
    upsertPlatformBinding(
      { platformUrl: serverA.url, machineId: 'old-id', machineToken: 'tok-old' },
      { makePrimary: true },
    );
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [serverA.url]: 'old-id' } }),
    );
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o644);

    const hooks: Array<{ onUnbound: (b: PlatformBinding) => void }> = [];
    const supervisor = new PlatformTunnelSupervisor({
      readBindings: readPlatformBindings,
      removeBinding: removePlatformBinding,
      startTunnel: (_binding, h) => {
        hooks.push(h);
        return { stop: vi.fn() };
      },
      pendingStore: {
        load: readPendingPlatformRemovals,
        add: addPendingPlatformRemoval,
        remove: removePendingPlatformRemoval,
      },
    });
    supervisor.reconcile();
    expect(hooks).toHaveLength(1);

    // Remote unbound while pending cleanup is blocked by the 0644 mode.
    hooks[0]!.onUnbound({ platformUrl: serverA.url, machineId: 'old-id', machineToken: 'tok-old' });
    expect(readPlatformBindings()).toEqual([]);
    // The durable removal intent must survive the failed pending cleanup.
    expect(readPendingPlatformRemovals()).toHaveLength(1);

    // Restore permissions and reconcile: the durable intent retries and cleans up.
    chmodSync(PLATFORM_PENDING_MACHINE_ID_PATH, 0o600);
    supervisor.reconcile();
    expect(readPendingPlatformRemovals()).toEqual([]);
    expect(pendingMachineId(serverA.url)).toBeNull();

    // A fresh bind allocates a new id rather than reusing the stranded old one.
    expect(resolvePendingPlatformMachineId(serverA.url, () => 'new-id')).toBe('new-id');
  });
});
