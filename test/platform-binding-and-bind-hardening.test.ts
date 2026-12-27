import './helpers/require-fenced-data-dir.js';
import { getEventListeners } from 'node:events';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer, globalAgent, type Server } from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdBind, cmdUnbind, type BindCommandDependencies } from '../src/platform/bind.js';
import {
  clearPlatformBinding,
  PLATFORM_BINDING_GENERATION_PATH,
  PLATFORM_BINDING_MAX_BYTES,
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_REVISION_PATH,
  PLATFORM_PENDING_MACHINE_ID_PATH,
  readPlatformBinding,
  readPlatformBindingByUrl,
  readPlatformBindingRevision,
  readPlatformBindingSnapshot,
  readPlatformBindings,
  removePlatformBinding,
  rotatePendingPlatformMachineId,
  setPlatformCompanionOrigins,
  setPlatformTeams,
  setPrimaryPlatformBinding,
  unbindPlatformAtomic,
  upsertPlatformBinding,
  writePlatformBinding,
  type PlatformBinding,
} from '../src/platform/binding.js';
import {
  applyPlatformClientDefaults,
  invalidatePlatformClientDefaultsCache,
  platformClientDefaultsPath,
  readPlatformClientDefaults,
} from '../src/platform/client-defaults.js';
import { deleteJson, getJson, postJson } from '../src/platform/platform-http.js';
import {
  readSecureHostFileSync,
  unlinkSecureHostFileSync,
  UnsafeHostAuthorityFileError,
  writeSecureHostFileSync,
} from '../src/platform/secure-host-file.js';

const A = 'https://platform-a.example.test';
const B = 'https://platform-b.example.test';
const WEB = 'https://web.example.test';
const TUNNEL = 'https://tunnel.example.test';
const THIRD = 'https://third.example.test';
const MACHINE_A = '1111222233334444';
const MACHINE_B = '5555666677778888';
const MACHINE_NEW = '9999aaaabbbbcccc';

function makeBinding(
  platformUrl: string,
  machineId: string,
  extra: Partial<PlatformBinding> = {},
): PlatformBinding {
  return {
    platformUrl,
    machineId,
    machineToken: `token-${machineId}`,
    name: `host-${machineId}`,
    teams: [],
    ...extra,
  };
}

function seedDefaultsFor(binding: PlatformBinding): void {
  applyPlatformClientDefaults(
    { larkOpenApiBaseUrls: { feishu: 'https://open.feishu.example.test' } },
    { platformUrl: binding.platformUrl, machineId: binding.machineId },
  );
  expect(readPlatformClientDefaults().larkOpenApiBaseUrls?.feishu).toBe('https://open.feishu.example.test');
}

function readGenerationFile(): string | null {
  return readSecureHostFileSync(PLATFORM_BINDING_GENERATION_PATH);
}

function baseBindDeps(overrides: BindCommandDependencies = {}): BindCommandDependencies {
  return {
    isAgentContext: () => false,
    openBrowser: vi.fn(),
    env: { DISPLAY: ':0' },
    platform: 'linux',
    hostname: () => 'hardening-host',
    newMachineId: () => MACHINE_A,
    sleep: async () => {},
    callDashboard: vi.fn(async () => ({ ok: false, reason: 'not-running' as const })),
    readGlobalConfig: () => ({ remoteAccess: true }),
    mergeGlobalConfig: vi.fn(),
    repairOpenPlatformRedirects: vi.fn(async () => ({ ok: true as const, results: [], wanted: [] })),
    ...overrides,
  };
}

function createdSessionResponse(verifyUrl: string, overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    json: {
      sessionId: 'sess-hardening',
      pollToken: 'poll-secret',
      userCode: 'HARD-1234',
      verifyUrl,
      expiresInSec: 60,
      intervalSec: 1,
      ...overrides,
    },
  };
}

function startHttpServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ server: Server; origin: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        reject(new Error('failed to bind local server'));
        return;
      }
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

const activeServers: Server[] = [];

beforeEach(() => {
  try { chmodSync(PLATFORM_BINDING_PATH, 0o600); } catch { /* absent */ }
  try { chmodSync(PLATFORM_BINDING_REVISION_PATH, 0o600); } catch { /* absent */ }
  rmSync(PLATFORM_BINDING_REVISION_PATH, { force: true });
  rmSync(PLATFORM_BINDING_GENERATION_PATH, { force: true });
  clearPlatformBinding();
  invalidatePlatformClientDefaultsCache();
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await closeHttpServer(srv);
  }
  try { chmodSync(PLATFORM_BINDING_PATH, 0o600); } catch { /* absent */ }
  try { chmodSync(PLATFORM_BINDING_REVISION_PATH, 0o600); } catch { /* absent */ }
  rmSync(PLATFORM_BINDING_REVISION_PATH, { force: true });
  rmSync(PLATFORM_BINDING_GENERATION_PATH, { force: true });
  clearPlatformBinding();
  invalidatePlatformClientDefaultsCache();
  process.exitCode = 0;
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.error).mockRestore();
});

describe('binding serialization, oversize atomicity, tombstone preservation, and large unlink', () => {
  it('writePlatformBinding fails closed with UnsafeHostAuthorityFileError on unsafe leaf permissions', () => {
    const first = makeBinding(A, MACHINE_A);
    writePlatformBinding(first);
    chmodSync(PLATFORM_BINDING_PATH, 0o644);

    expect(() => writePlatformBinding(makeBinding(B, MACHINE_B))).toThrow(UnsafeHostAuthorityFileError);
    chmodSync(PLATFORM_BINDING_PATH, 0o600);
    expect(readPlatformBinding()?.platformUrl).toBe(A);
  });

  it('writePlatformBinding rejects oversized payload before clearing client defaults or advancing tombstones', () => {
    const first = makeBinding(A, MACHINE_A);
    writePlatformBinding(first);
    seedDefaultsFor(first);
    const revBefore = readPlatformBindingRevision();
    const genBefore = readGenerationFile();

    const oversized = makeBinding(B, MACHINE_B, { name: 'x'.repeat(PLATFORM_BINDING_MAX_BYTES) });
    expect(() => writePlatformBinding(oversized)).toThrow(/字节上限/);

    expect(readPlatformBindingRevision()).toBe(revBefore);
    expect(readGenerationFile()).toBe(genBefore);
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(readPlatformClientDefaults().larkOpenApiBaseUrls?.feishu).toBe('https://open.feishu.example.test');
    expect(readPlatformBinding()?.platformUrl).toBe(A);
  });

  it('upsertPlatformBinding rejects oversized primary-switch payload with zero side effects', () => {
    const first = makeBinding(A, MACHINE_A);
    upsertPlatformBinding(first);
    seedDefaultsFor(first);
    const revBefore = readPlatformBindingRevision();
    const genBefore = readGenerationFile();

    const oversizedB = makeBinding(B, MACHINE_B, { name: 'y'.repeat(PLATFORM_BINDING_MAX_BYTES) });
    expect(() => upsertPlatformBinding(oversizedB, { makePrimary: true })).toThrow(/字节上限/);

    expect(readPlatformBindingRevision()).toBe(revBefore);
    expect(readGenerationFile()).toBe(genBefore);
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(readPlatformBindings().map(b => b.platformUrl)).toEqual([A]);
  });

  it('setPrimaryPlatformBinding, removePlatformBinding, and unbindPlatformAtomic reject oversize mirror promotion with zero side effects', () => {
    // Primary A is tiny; secondary B has a 150 KiB name. Storing [A, B] with A
    // mirrored is ~150 KiB (< 256 KiB), whereas promoting B into the v1 mirror
    // duplicates its 150 KiB name (> 300 KiB > 256 KiB).
    const first = makeBinding(A, MACHINE_A);
    const hugeB = makeBinding(B, MACHINE_B, { name: 'z'.repeat(150_000) });
    upsertPlatformBinding(first);
    upsertPlatformBinding(hugeB);
    seedDefaultsFor(first);
    const revBefore = readPlatformBindingRevision();

    expect(() => setPrimaryPlatformBinding(B)).toThrow(/字节上限/);
    expect(readPlatformBindingRevision()).toBe(revBefore);
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(readPlatformBinding()?.platformUrl).toBe(A);

    expect(() => removePlatformBinding(A)).toThrow(/字节上限/);
    expect(readPlatformBindingRevision()).toBe(revBefore);
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(readPlatformBindings().map(b => b.platformUrl)).toEqual([A, B]);

    expect(() => unbindPlatformAtomic({ mode: 'url', url: A })).toThrow(/字节上限/);
    expect(readPlatformBindingRevision()).toBe(revBefore);
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(readPlatformBindings().map(b => b.platformUrl)).toEqual([A, B]);
  });

  it('preserves durable revision tombstone in readPlatformBindingRevision when platform.json is malformed JSON', () => {
    upsertPlatformBinding(makeBinding(A, MACHINE_A));
    writeSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH, '17\n');
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, '{broken-json', PLATFORM_BINDING_MAX_BYTES);

    expect(readPlatformBinding()).toBeNull();
    expect(readPlatformBindings()).toEqual([]);
    expect(readPlatformBindingRevision()).toBe(17);
  });

  it('unlinkSecureHostFileSync respects custom maxBytes and clearPlatformBinding fallback unlinks 64-256 KiB binding files', () => {
    const largeFile = join(PLATFORM_BINDING_PATH, '..', 'test-large-host-leaf.json');
    try {
      const payload = 'a'.repeat(100_000);
      writeSecureHostFileSync(largeFile, payload, PLATFORM_BINDING_MAX_BYTES);
      expect(() => unlinkSecureHostFileSync(largeFile)).toThrow(UnsafeHostAuthorityFileError);
      expect(existsSync(largeFile)).toBe(true);
      expect(unlinkSecureHostFileSync(largeFile, PLATFORM_BINDING_MAX_BYTES)).toBe(true);
      expect(existsSync(largeFile)).toBe(false);
    } finally {
      rmSync(largeFile, { force: true });
    }

    // Seed a 100 KiB platform.json and corrupt the revision tombstone so
    // removePlatformBinding() throws and clearPlatformBinding() uses fallback unlink.
    upsertPlatformBinding(makeBinding(A, MACHINE_A, { name: 'b'.repeat(100_000) }));
    expect(readFileSync(PLATFORM_BINDING_PATH).byteLength).toBeGreaterThan(64 * 1024);
    writeSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH, 'not-a-number\n');

    clearPlatformBinding();
    expect(existsSync(PLATFORM_BINDING_PATH)).toBe(false);
  });
});

describe('verifyUrl anti-phishing, HTTP header safety, AbortSignal lifecycle, and CLI sanitization', () => {
  it.each([
    ['cross-origin phishing URL', 'https://evil.example.test/verify?session=sess-hardening'],
    ['HTTPS-to-HTTP downgrade URL', 'http://platform-a.example.test/verify?session=sess-hardening'],
    ['credentialed URL with user:pass', 'https://user:pass@platform-a.example.test/verify?session=sess-hardening'],
    ['credentialed URL with username only', 'https://user@platform-a.example.test/verify?session=sess-hardening'],
  ])('rejects %s before opening browser or persisting binding', async (_label, verifyUrl) => {
    const openBrowser = vi.fn();
    const post = vi.fn(async () => createdSessionResponse(verifyUrl));

    await cmdBind([A], baseBindDeps({ postJson: post, openBrowser }));

    expect(process.exitCode).toBe(1);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(readPlatformBindings()).toEqual([]);
  });

  it('allows verified companion verifyUrl in dual-origin mode and rejects unverified third-party origin', async () => {
    const openBrowser = vi.fn();
    const getConfig = vi.fn(async () => ({
      status: 200,
      json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL },
    }));
    const postCompanion = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) return createdSessionResponse(`${WEB}/verify?s=ok`);
      return {
        status: 200,
        json: {
          status: 'approved',
          machineId: MACHINE_A,
          machineToken: 'dual-token',
          viewerBaseUrl: WEB,
          tunnelBaseUrl: TUNNEL,
        },
      };
    });

    await cmdBind([TUNNEL], baseBindDeps({ postJson: postCompanion, getJson: getConfig, openBrowser }));
    expect(process.exitCode).toBe(0);
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith(`${WEB}/verify?s=ok`);
    expect(readPlatformBindingByUrl(TUNNEL)?.companionOrigins).toEqual([WEB]);

    // Third-party origin is still rejected even when dual-origin pair is active.
    openBrowser.mockReset();
    process.exitCode = 0;
    const postThird = vi.fn(async () => createdSessionResponse(`${THIRD}/verify?s=phish`));
    await cmdBind([TUNNEL], baseBindDeps({ postJson: postThird, getJson: getConfig, openBrowser }));
    expect(process.exitCode).toBe(1);
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it('keeps Authorization header out of connection diagnostics on getJson and deleteJson', async () => {
    const received: Array<{ method?: string; auth?: string }> = [];
    const { server, origin } = await startHttpServer((req, res) => {
      received.push({ method: req.method, auth: req.headers.authorization });
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    activeServers.push(server);

    const dial = vi.spyOn(globalAgent, 'createConnection');
    try {
      const getRes = await getJson(`${origin}/ping`, { headers: { authorization: 'Bearer secret-get' } });
      const delRes = await deleteJson(`${origin}/ping`, { headers: { authorization: 'Bearer secret-del' } });
      expect(getRes.status).toBe(200);
      expect(delRes.status).toBe(200);
      expect(received).toEqual([
        { method: 'GET', auth: 'Bearer secret-get' },
        { method: 'DELETE', auth: 'Bearer secret-del' },
      ]);
      for (const [options] of dial.mock.calls) {
        expect(options).not.toHaveProperty('headers.authorization');
      }
    } finally {
      dial.mockRestore();
    }
  });

  it('rejects pre-aborted signal immediately without hitting server, removes listeners on completion, and aborts streaming responses', async () => {
    let requestCount = 0;
    let holdStreamResolve: (() => void) | undefined;
    let streamStartedResolve: (() => void) | undefined;
    const streamStarted = new Promise<void>(resolve => { streamStartedResolve = resolve; });
    const { server, origin } = await startHttpServer((req, res) => {
      requestCount += 1;
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"partial":');
        streamStartedResolve?.();
        new Promise<void>(resolve => { holdStreamResolve = resolve; }).then(() => {
          if (!res.destroyed) res.end('true}');
        });
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    activeServers.push(server);

    // 1. Pre-aborted signal must not create any connection or request.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(postJson(`${origin}/fast`, { a: 1 }, { signal: preAborted.signal })).rejects.toThrow('请求已中止');
    await expect(getJson(`${origin}/fast`, { signal: preAborted.signal })).rejects.toThrow('请求已中止');
    await expect(deleteJson(`${origin}/fast`, { signal: preAborted.signal })).rejects.toThrow('请求已中止');
    expect(requestCount).toBe(0);

    // 2. Reusing a single AbortSignal across many requests must not leak listeners or warn.
    const shared = new AbortController();
    const warnings: Error[] = [];
    const onWarning = (w: Error): void => { warnings.push(w); };
    process.on('warning', onWarning);
    try {
      for (let i = 0; i < 15; i++) {
        const res = await getJson(`${origin}/fast`, { signal: shared.signal });
        expect(res.status).toBe(200);
      }
      expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);
      expect(warnings.filter(w => w.name === 'MaxListenersExceededWarning')).toHaveLength(0);
    } finally {
      process.removeListener('warning', onWarning);
    }

    // 3. Aborting mid-response-stream immediately rejects without waiting for res.end().
    const streamAbort = new AbortController();
    const pendingStream = getJson(`${origin}/stream`, { signal: streamAbort.signal });
    await streamStarted;
    streamAbort.abort();
    await expect(pendingStream).rejects.toThrow('请求已中止');
    expect(getEventListeners(streamAbort.signal, 'abort')).toHaveLength(0);
    holdStreamResolve?.();
  });

  it('supports POSIX -- for dash-prefixed credentials, redacts suspected credential flags, and sanitizes remote body.error', async () => {
    const post = vi.fn(async () => ({
      status: 200,
      json: { machineId: MACHINE_A, machineToken: 'dash-cred-token' },
    }));
    await cmdBind(['--platform', A, '--', '-dash-starting-token'], baseBindDeps({ postJson: post }));
    expect(process.exitCode).toBe(0);
    expect(post).toHaveBeenCalledWith(
      `${A}/api/bind`,
      { code: '-dash-starting-token', machineId: MACHINE_A },
      expect.anything(),
    );

    // `-- --help` after POSIX `--` is treated as credential, not help flag.
    post.mockClear();
    clearPlatformBinding();
    await cmdBind(['--platform', A, '--', '--help'], baseBindDeps({ postJson: post }));
    expect(process.exitCode).toBe(0);
    expect(post).toHaveBeenCalledWith(`${A}/api/bind`, { code: '--help', machineId: MACHINE_A }, expect.anything());

    // Unknown long dash-prefixed credential is redacted in stderr; short typo stays readable.
    const secretLikeFlag = '-eyJ1IjoiaHR0cHM6Ly9leGFtcGxlLmNvbSIsInQiOiJzdXBlci1zZWNyZXQtdG9rZW4ifQ';
    process.exitCode = 0;
    vi.mocked(console.error).mockClear();
    await cmdBind([secretLikeFlag], baseBindDeps());
    expect(process.exitCode).toBe(1);
    const redactedErr = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
    expect(redactedErr).toContain('未知参数');
    expect(redactedErr).toContain('已脱敏');
    expect(redactedErr).not.toContain('c3VwZXItc2VjcmV0');
    expect(redactedErr).not.toContain(secretLikeFlag);

    process.exitCode = 0;
    vi.mocked(console.error).mockClear();
    await cmdBind(['--unknown-flag'], baseBindDeps());
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n')).toContain('未知参数: --unknown-flag');

    // Remote HTML / ANSI / oversized body.error values are sanitized cleanly.
    const htmlPost = vi.fn(async () => ({
      status: 502,
      json: { error: '<html><body><script>alert(1)</script>Bad Gateway</body></html>' },
    }));
    process.exitCode = 0;
    vi.mocked(console.error).mockClear();
    await cmdBind(['some-code', '--platform', A], baseBindDeps({ postJson: htmlPost }));
    expect(process.exitCode).toBe(1);
    const htmlErr = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
    expect(htmlErr).toContain('HTTP 502');
    expect(htmlErr).not.toContain('<script>');
    expect(htmlErr).not.toContain('<html>');

    const noisyPost = vi.fn(async () => ({
      status: 400,
      json: { error: `invalid_token\x1b[31m\r\n${'X'.repeat(300)}` },
    }));
    process.exitCode = 0;
    vi.mocked(console.error).mockClear();
    await cmdBind(['some-code', '--platform', A], baseBindDeps({ postJson: noisyPost }));
    expect(process.exitCode).toBe(1);
    const noisyErr = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
    expect(noisyErr).toContain('invalid_token');
    expect(noisyErr).not.toContain('\x1b');
    expect(noisyErr).not.toContain('X'.repeat(250));
  });

  it('propagates SIGTERM/AbortSignal into stdin, resolveBindOriginPlan, credential bind, and bounds URL poll by deadline', async () => {
    // 1. Stdin stream closing without 'end' settles cleanly instead of hanging.
    const destroyedStdin = new PassThrough();
    const closePromise = cmdBind(['--token-stdin', '--platform', A], baseBindDeps({ stdin: destroyedStdin }));
    destroyedStdin.destroy();
    await closePromise;
    expect(process.exitCode).toBe(1);

    // 2. Stdin waiting aborts promptly on SIGTERM and cleans up listeners.
    const sigtermBefore = process.listenerCount('SIGTERM');
    const sigintBefore = process.listenerCount('SIGINT');
    const lingeringStdin = new PassThrough();
    process.exitCode = 0;
    const stdinAbortPromise = cmdBind(['--token-stdin', '--platform', A], baseBindDeps({ stdin: lingeringStdin }));
    await Promise.resolve();
    process.emit('SIGTERM');
    await stdinAbortPromise;
    expect(process.exitCode).toBe(143);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);

    // 3. Credential bind propagates AbortSignal into resolveBindOriginPlan and aborts cleanly on SIGTERM.
    let capturedGetSignal: AbortSignal | undefined;
    const hangingGet = vi.fn((_url: string, opts?: { signal?: AbortSignal }) => {
      capturedGetSignal = opts?.signal;
      return new Promise<never>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const postNever = vi.fn();
    process.exitCode = 0;
    const credAbortPromise = cmdBind(
      ['cred-token', '--platform', A],
      baseBindDeps({ getJson: hangingGet as BindCommandDependencies['getJson'], postJson: postNever }),
    );
    for (let i = 0; i < 10 && !capturedGetSignal; i++) await Promise.resolve();
    expect(capturedGetSignal?.aborted).toBe(false);
    process.emit('SIGTERM');
    await credAbortPromise;
    expect(capturedGetSignal?.aborted).toBe(true);
    expect(postNever).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(143);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);

    // 4. URL login sleep and poll request are bounded by deadline - now().
    let nowMs = 1_000;
    const sleepCalls: number[] = [];
    const pollTimeouts: Array<number | undefined> = [];
    const postDeadline = vi.fn(async (url: string, _body: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }) => {
      if (url.endsWith('/api/bind-sessions')) {
        return createdSessionResponse(`${A}/verify?s=dl`, { expiresInSec: 1, intervalSec: 10 });
      }
      pollTimeouts.push(opts?.timeoutMs);
      nowMs += 600;
      return { status: 200, json: { status: 'pending' } };
    });
    process.exitCode = 0;
    await cmdBind([A, '--no-open'], baseBindDeps({
      postJson: postDeadline,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    }));
    expect(process.exitCode).toBe(1);
    // expiresInSec=1 => remaining=1000ms even though intervalSec=10 (10_000ms).
    expect(sleepCalls[0]).toBeLessThanOrEqual(1_000);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  });
});

describe('default/unbind lock-ordered config sync and dual-origin rotation recovery', () => {
  it('cmdBind default uses updateGlobalConfig under binding lock and follows the latest winning primary', async () => {
    upsertPlatformBinding(makeBinding(A, MACHINE_A));
    upsertPlatformBinding(makeBinding(B, MACHINE_B));
    let config = {
      remoteAccess: true,
      oauthRedirectBase: `https://m-${MACHINE_A}.platform-a.example.test`,
      oauthRedirectBaseSource: 'platform_auto' as const,
    };
    const updateGlobalConfig = vi.fn((updater: (cur: typeof config) => Record<string, unknown>) => {
      const patch = updater(config);
      config = { ...config, ...patch };
    });

    await cmdBind(['default', B], baseBindDeps({
      readGlobalConfig: undefined,
      mergeGlobalConfig: undefined,
      updateGlobalConfig: updateGlobalConfig as unknown as BindCommandDependencies['updateGlobalConfig'],
    }));

    expect(process.exitCode).toBe(0);
    expect(updateGlobalConfig).toHaveBeenCalledTimes(1);
    expect(config.oauthRedirectBase).toBe(`https://m-${MACHINE_B}.platform-b.example.test`);
  });

  it('cmdUnbind protects concurrently rebound callbacks, syncs platform_auto to remaining primary, and notifies daemon even if config write fails', async () => {
    // 1. Unbinding primary A while B remains syncs platform_auto to promoted primary B.
    upsertPlatformBinding(makeBinding(A, MACHINE_A));
    upsertPlatformBinding(makeBinding(B, MACHINE_B));
    let configA = {
      remoteAccess: true,
      oauthRedirectBase: `https://m-${MACHINE_A}.platform-a.example.test` as string | null | undefined,
      oauthRedirectBaseSource: 'platform_auto' as const as 'platform_auto' | null | undefined,
    };
    const updateA = vi.fn((updater: (cur: typeof configA) => Record<string, unknown>) => {
      const patch = updater(configA);
      configA = { ...configA, ...patch };
    });
    const poke = vi.fn(async () => ({ ok: true as const }));

    await cmdUnbind([A], baseBindDeps({
      readGlobalConfig: undefined,
      mergeGlobalConfig: undefined,
      updateGlobalConfig: updateA as unknown as BindCommandDependencies['updateGlobalConfig'],
      callDashboard: poke,
    }));
    expect(process.exitCode).toBe(0);
    expect(configA.oauthRedirectBase).toBe(`https://m-${MACHINE_B}.platform-b.example.test`);
    expect(poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));

    // 2. Concurrent rebind between unbind and config sync must not have its callback wiped.
    clearPlatformBinding();
    upsertPlatformBinding(makeBinding(A, MACHINE_A));
    let interleaved = false;
    let rebindConfig = {
      remoteAccess: true,
      oauthRedirectBase: `https://m-${MACHINE_NEW}.platform-a.example.test`,
      oauthRedirectBaseSource: 'platform_auto' as const,
    };
    const mergeRebind = vi.fn((patch: Record<string, unknown>) => {
      rebindConfig = { ...rebindConfig, ...patch };
    });
    await cmdUnbind([A], baseBindDeps({
      readGlobalConfig: () => {
        if (!interleaved) {
          interleaved = true;
          upsertPlatformBinding(makeBinding(A, MACHINE_NEW));
        }
        return rebindConfig;
      },
      mergeGlobalConfig: mergeRebind,
    }));
    expect(process.exitCode).toBe(0);
    expect(mergeRebind).not.toHaveBeenCalled();
    expect(rebindConfig.oauthRedirectBase).toBe(`https://m-${MACHINE_NEW}.platform-a.example.test`);

    // 3. Config write failure during unbind warns, sets exitCode=1, and STILL notifies daemon.
    clearPlatformBinding();
    upsertPlatformBinding(makeBinding(A, MACHINE_A));
    poke.mockClear();
    process.exitCode = 0;
    await cmdUnbind([A], baseBindDeps({
      readGlobalConfig: undefined,
      mergeGlobalConfig: undefined,
      updateGlobalConfig: (() => {
        throw new Error('disk full on config.json');
      }) as unknown as BindCommandDependencies['updateGlobalConfig'],
      callDashboard: poke,
    }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindings()).toEqual([]);
    expect(poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
    expect(vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n')).toContain('本地绑定已解除');
  });

  it('unblocks dual-origin --fresh and machine_retired recovery while preserving anti-rollback and mergeable metadata drift', async () => {
    // Seed TUNNEL bound with MACHINE_A and verified companion WEB; TUNNEL is unreachable so
    // resolveBindOriginPlan falls back to WEB with plan.aliasBinding = TUNNEL(MACHINE_A).
    const fallbackGet = vi.fn(async (url: string) => {
      if (url.startsWith(TUNNEL)) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      if (url === `${WEB}/healthz`) return { status: 200, json: { ok: true } };
      return { status: 200, json: { publicBaseUrl: WEB, tunnelBaseUrl: TUNNEL } };
    });

    // 1. --fresh on dual-origin fallback succeeds with MACHINE_NEW (no alias equality deadlock).
    upsertPlatformBinding(makeBinding(TUNNEL, MACHINE_A, { companionOrigins: [WEB] }));
    const postFresh = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) return createdSessionResponse(`${WEB}/verify?s=fresh`);
      return {
        status: 200,
        json: {
          status: 'approved',
          machineId: MACHINE_NEW,
          machineToken: 'fresh-dual-token',
          viewerBaseUrl: WEB,
          tunnelBaseUrl: TUNNEL,
        },
      };
    });
    await cmdBind([TUNNEL, '--fresh', '--no-open'], baseBindDeps({
      getJson: fallbackGet,
      postJson: postFresh,
      newMachineId: () => MACHINE_NEW,
    }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(WEB)).toMatchObject({
      machineId: MACHINE_NEW,
      machineToken: 'fresh-dual-token',
      companionOrigins: [TUNNEL],
    });

    // 2. --fresh still rejects if server erroneously echoes old plan.aliasBinding.machineId.
    clearPlatformBinding();
    upsertPlatformBinding(makeBinding(TUNNEL, MACHINE_A, { companionOrigins: [WEB] }));
    process.exitCode = 0;
    const postEchoOld = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) return createdSessionResponse(`${WEB}/verify?s=echo`);
      return {
        status: 200,
        json: {
          status: 'approved',
          machineId: MACHINE_A,
          machineToken: 'stale-echo-token',
          viewerBaseUrl: WEB,
          tunnelBaseUrl: TUNNEL,
        },
      };
    });
    await cmdBind([TUNNEL, '--fresh', '--no-open'], baseBindDeps({
      getJson: fallbackGet,
      postJson: postEchoOld,
      newMachineId: () => MACHINE_NEW,
    }));
    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingByUrl(WEB)).toBeNull();

    // 3. machine_retired on dual-origin fallback + unrelated team metadata drift rotates and succeeds.
    clearPlatformBinding();
    upsertPlatformBinding(makeBinding(TUNNEL, MACHINE_A, { companionOrigins: [WEB] }));
    process.exitCode = 0;
    let createCalls = 0;
    const postRetired = vi.fn(async (url: string) => {
      if (url.endsWith('/api/bind-sessions')) {
        createCalls += 1;
        if (createCalls === 1) {
          // Concurrent team metadata sync lands before machine_retired rotation!
          setPlatformTeams([{ teamId: 't-1', teamName: 'Team One' }], TUNNEL, {
            machineId: MACHINE_A,
            machineToken: `token-${MACHINE_A}`,
          });
          return { status: 409, json: { error: 'machine_retired' } };
        }
        return createdSessionResponse(`${WEB}/verify?s=rotated`);
      }
      return {
        status: 200,
        json: {
          status: 'approved',
          machineId: MACHINE_NEW,
          machineToken: 'retired-dual-token',
          viewerBaseUrl: WEB,
          tunnelBaseUrl: TUNNEL,
        },
      };
    });
    await cmdBind([TUNNEL, '--no-open'], baseBindDeps({
      getJson: fallbackGet,
      postJson: postRetired,
      newMachineId: () => MACHINE_NEW,
    }));
    expect(process.exitCode).toBe(0);
    expect(readPlatformBindingByUrl(WEB)).toMatchObject({
      machineId: MACHINE_NEW,
      machineToken: 'retired-dual-token',
      companionOrigins: [TUNNEL],
    });
    expect(readPlatformBindingByUrl(TUNNEL)?.teams).toEqual([{ teamId: 't-1', teamName: 'Team One' }]);

    // 4. rotatePendingPlatformMachineId still rejects authority companion drift even with expectedSnapshot.
    clearPlatformBinding();
    upsertPlatformBinding(makeBinding(TUNNEL, MACHINE_A, { companionOrigins: [WEB] }));
    const snap = readPlatformBindingSnapshot();
    setPlatformCompanionOrigins([THIRD], TUNNEL, {
      machineId: MACHINE_A,
      machineToken: `token-${MACHINE_A}`,
    });
    expect(() => rotatePendingPlatformMachineId(WEB, () => MACHINE_NEW, {
      expectedSnapshot: snap,
      companionAuthorityUrls: [TUNNEL, WEB],
    })).toThrow(/URL 登录期间变化/);
    expect(readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, PLATFORM_BINDING_MAX_BYTES)).toBeNull();
  });
});
