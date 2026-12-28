import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest, Server as HttpServer } from 'node:http';
import { createConnection, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const fsMockHooks = vi.hoisted(() => ({
  onBeforeRename: undefined as ((oldPath: string, newPath: string) => void) | undefined,
  onBeforeRm: undefined as ((path: string) => void) | undefined,
}));

const httpsMockState = vi.hoisted(() => ({
  handler: undefined as ((
    options: {
      hostname?: string;
      port?: number;
      method?: string;
      path?: string;
      servername?: string;
      rejectUnauthorized?: boolean;
      signal?: AbortSignal;
      timeout?: number;
      lookup?: (
        hostname: string,
        options: { all?: boolean; family?: number; hints?: number } | number,
        callback: (error: Error | null, address?: unknown, family?: number) => void,
      ) => void;
    },
    onResponse: (response: Readable & { statusCode?: number; headers: Record<string, string | string[] | undefined> }) => void,
  ) => EventEmitter & { end: (body?: Buffer) => void; destroy: (error?: Error) => void }) | undefined,
}));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]) => {
      fsMockHooks.onBeforeRename?.(String(oldPath), String(newPath));
      return actual.renameSync(oldPath, newPath);
    },
    rmSync: (path: Parameters<typeof actual.rmSync>[0], options: Parameters<typeof actual.rmSync>[1]) => {
      fsMockHooks.onBeforeRm?.(String(path));
      return actual.rmSync(path, options);
    },
  };
});

vi.mock('node:https', () => ({
  request: (
    options: Parameters<NonNullable<typeof httpsMockState.handler>>[0],
    onResponse: Parameters<NonNullable<typeof httpsMockState.handler>>[1],
  ) => {
    if (!httpsMockState.handler) {
      throw new Error('unexpected_https_request_without_mock_handler');
    }
    return httpsMockState.handler(options, onResponse);
  },
}));

import {
  isForbiddenEgressAddress,
  MAX_PROTECTED_HTTP_BODY_BYTES,
  protectedHttpEgressAuthTokenPath,
  readCappedBody,
  startSessionProtectedHttpEgressHost,
  type ProtectedHttpEgressForwardRequest,
  type ProtectedHttpEgressLogEntry,
} from '../src/core/protected-http-egress-host.js';
import {
  normalizeProtectedHttpEgressPolicy,
  protectedHttpEgressPolicyDigest,
} from '../src/core/protected-http-egress.js';

const policy = normalizeProtectedHttpEgressPolicy({
  id: 'fixture.hardening.write.v1',
  targets: [{
    scheme: 'https',
    host: 'fixture.internal.example',
    port: 443,
    denyRoutes: [{ methods: ['POST'], path: '/v1/items/update' }],
  }],
})!;

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function unixHttpRequest(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method, path, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.once('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

function rawUnixHttpRequest(socketPath: string, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let response = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.end(raw));
    socket.on('data', chunk => { response += chunk; });
    socket.once('end', () => resolve(response));
    socket.once('error', reject);
  });
}

describe('protected HTTP egress host security hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    fsMockHooks.onBeforeRename = undefined;
    fsMockHooks.onBeforeRm = undefined;
    httpsMockState.handler = undefined;
    vi.restoreAllMocks();
    await Promise.allSettled(cleanups.splice(0).reverse().map(cleanup => cleanup()));
  });

  function makeSocketDir(prefix = 'botmux-egress-hardening-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    chmodSync(dir, 0o700);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startHost(overrides: Partial<Parameters<typeof startSessionProtectedHttpEgressHost>[0]> = {}) {
    const socketDir = overrides.socketDir ?? makeSocketDir();
    const forwarded: ProtectedHttpEgressForwardRequest[] = [];
    const logs: ProtectedHttpEgressLogEntry[] = [];
    const errors: Error[] = [];
    const host = await startSessionProtectedHttpEgressHost({
      socketDir,
      policy,
      policyDigest: protectedHttpEgressPolicyDigest(policy),
      forward: async incoming => {
        forwarded.push({ ...incoming, body: Buffer.from(incoming.body) });
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"ok":true}'),
        };
      },
      log: entry => logs.push(entry),
      onError: error => errors.push(error),
      ...overrides,
    });
    cleanups.push(() => host.close());
    const auth = readFileSync(protectedHttpEgressAuthTokenPath(host.socketPath), 'utf8').trim();
    return { host, socketDir, auth, forwarded, logs, errors };
  }

  function routingHeaders(auth: string): Record<string, string> {
    return {
      'x-botmux-egress-auth': auth,
      'x-botmux-egress-policy': policy.id,
      'x-botmux-egress-target': '0',
    };
  }

  function waitForPathSync(path: string, timeoutMs: number): boolean {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(path) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    return existsSync(path);
  }

  /** A real second process contends for the production auth lock. On an
   * unlocked implementation it publishes before the parent's destructive
   * syscall; with the fix it can publish only after the parent releases. */
  function startSuccessorPublisher(authPath: string, label: string) {
    const readyPath = `${authPath}.${label}.ready`;
    const donePath = `${authPath}.${label}.done`;
    const successor = `${label}-successor-token\n`;
    const child = spawnTsEvalWithRepoImports(`
      import { writeFileSync } from 'node:fs';
      import { withFileLockSync } from './src/utils/file-lock.js';
      writeFileSync(process.env.READY_PATH, 'ready');
      withFileLockSync(process.env.AUTH_PATH, () => {
        writeFileSync(process.env.AUTH_PATH, process.env.SUCCESSOR_TOKEN);
        writeFileSync(process.env.DONE_PATH, 'done');
      });
    `, {
      env: { ...process.env, READY_PATH: readyPath, DONE_PATH: donePath,
        AUTH_PATH: authPath, SUCCESSOR_TOKEN: successor },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    cleanups.push(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    });
    if (!waitForPathSync(readyPath, 5_000)) {
      child.kill('SIGTERM');
      throw new Error(`successor publisher did not become ready: ${stderr}`);
    }
    const publishedBeforeBoundary = waitForPathSync(donePath, 300);
    return {
      async finish() {
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>(resolve => child.once('exit', () => resolve()));
        }
        expect({ code: child.exitCode, signal: child.signalCode }, stderr)
          .toEqual({ code: 0, signal: null });
        expect(readFileSync(authPath, 'utf8')).toBe(successor);
        expect(publishedBeforeBoundary).toBe(false);
      },
    };
  }

  describe('frozen address SSRF filtering, DNS lookup pinning, and TLS enforcement', () => {
    it.each([
      '127.0.0.1',
      '127.255.255.254',
      '0.0.0.0',
      '0.1.2.3',
      '169.254.169.254',
      '169.254.0.1',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:7f00:0001',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:0.0.0.0',
      '::ffff:0:0',
      '::ffff:224.0.0.1',
      '::127.0.0.1',
      '::7f00:1',
      '64:ff9b::169.254.169.254',
      'fe80::1',
      'febf::1',
      'ff02::1',
      'ff0e::1',
      'not-an-ip',
    ])('rejects forbidden egress address %s at startup and in classifier', async address => {
      expect(isForbiddenEgressAddress(address)).toBe(true);
      const socketDir = makeSocketDir();
      await expect(startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        frozenAddresses: [[address]],
      })).rejects.toThrow('protected_http_egress_target_not_frozen');
    });

    it.each([
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.10',
      '192.0.2.10',
      '203.0.113.10',
      '2001:db8::1',
      '2606:4700::1',
      'fc00::1',
      '::ffff:10.0.0.1',
      '::ffff:203.0.113.10',
    ])('permits enterprise RFC1918 and routable/documentation address %s', address => {
      expect(isForbiddenEgressAddress(address)).toBe(false);
    });

    it('enforces rejectUnauthorized: true, pins lookup hostname, and filters by address family', async () => {
      const previousTlsEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      cleanups.push(() => {
        if (previousTlsEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTlsEnv;
      });

      const observed: {
        rejectUnauthorized?: boolean;
        mismatchError?: string;
        allResults?: unknown;
        v4Results?: unknown;
        v6Results?: unknown;
        singleV6?: { address: unknown; family: number | undefined };
      } = {};

      httpsMockState.handler = (options, onResponse) => {
        observed.rejectUnauthorized = options.rejectUnauthorized;
        const req = new EventEmitter() as EventEmitter & {
          end: (body?: Buffer) => void;
          destroy: (error?: Error) => void;
        };
        req.destroy = error => {
          if (error) req.emit('error', error);
        };
        req.end = () => {
          options.lookup?.('evil.internal.example', { all: true }, error => {
            observed.mismatchError = error?.message;
          });
          options.lookup?.('fixture.internal.example', { all: true }, (_err, addrs) => {
            observed.allResults = addrs;
          });
          options.lookup?.('fixture.internal.example', { all: true, family: 4 }, (_err, addrs) => {
            observed.v4Results = addrs;
          });
          options.lookup?.('fixture.internal.example', { all: true, family: 6 }, (_err, addrs) => {
            observed.v6Results = addrs;
          });
          options.lookup?.('fixture.internal.example', { family: 6 }, (_err, addr, family) => {
            observed.singleV6 = { address: addr, family };
          });
          const res = Readable.from(['{"ok":true}']) as Readable & {
            statusCode?: number;
            headers: Record<string, string>;
          };
          res.statusCode = 200;
          res.headers = { 'content-type': 'application/json' };
          onResponse(res);
        };
        return req;
      };

      const socketDir = makeSocketDir();
      const host = await startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        frozenAddresses: [['203.0.113.10', '2001:db8::10']],
      });
      cleanups.push(() => host.close());
      const auth = readFileSync(protectedHttpEgressAuthTokenPath(host.socketPath), 'utf8').trim();

      const result = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(result.status).toBe(200);
      expect(observed.rejectUnauthorized).toBe(true);
      expect(observed.mismatchError).toBe('protected_http_egress_host_mismatch');
      expect(observed.allResults).toEqual([
        { address: '203.0.113.10', family: 4 },
        { address: '2001:db8::10', family: 6 },
      ]);
      expect(observed.v4Results).toEqual([{ address: '203.0.113.10', family: 4 }]);
      expect(observed.v6Results).toEqual([{ address: '2001:db8::10', family: 6 }]);
      expect(observed.singleV6).toEqual({ address: '2001:db8::10', family: 6 });
    });

    it('fails lookup closed when requested family has no frozen address', async () => {
      let lookupError: string | undefined;
      httpsMockState.handler = (options, _onResponse) => {
        const req = new EventEmitter() as EventEmitter & {
          end: (body?: Buffer) => void;
          destroy: (error?: Error) => void;
        };
        req.destroy = () => {};
        req.end = () => {
          options.lookup?.('fixture.internal.example', { family: 6 }, error => {
            lookupError = error?.message;
            req.emit('error', error ?? new Error('expected_lookup_error'));
          });
        };
        return req;
      };

      const socketDir = makeSocketDir();
      const host = await startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        frozenAddresses: [['203.0.113.10']],
      });
      cleanups.push(() => host.close());
      const auth = readFileSync(protectedHttpEgressAuthTokenPath(host.socketPath), 'utf8').trim();

      const result = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(result.status).toBe(502);
      expect(lookupError).toBe('protected_http_egress_target_not_frozen');
    });
  });

  describe('HTTP method override headers, Expect 100-continue boundary, and 1xx upstream rejection', () => {
    it.each([
      ['x-http-method', 'POST'],
      ['x-original-method', 'POST'],
    ])('rejects method override header %s before forwarding even on GET', async (name, value) => {
      const { host, auth, forwarded } = await startHost();
      const response = await unixHttpRequest(
        host.socketPath,
        'GET',
        '/v1/items/update',
        { ...routingHeaders(auth), [name]: value },
      );
      expect(response.status).toBe(400);
      expect(forwarded).toHaveLength(0);
    });

    it('never emits 100 Continue for unauthenticated or authenticated Expect: 100-continue requests', async () => {
      const { host, auth, forwarded } = await startHost();

      const unauthRaw = await rawUnixHttpRequest(host.socketPath, [
        'POST /v1/items/search HTTP/1.1',
        'Host: localhost',
        'Expect: 100-continue',
        'Content-Length: 4',
        'Connection: close',
        '',
        '',
      ].join('\r\n'));
      expect(unauthRaw).not.toContain('100 Continue');
      expect(unauthRaw).toMatch(/^HTTP\/1\.1 403 /);

      const authRaw = await rawUnixHttpRequest(host.socketPath, [
        'POST /v1/items/search HTTP/1.1',
        'Host: localhost',
        `x-botmux-egress-auth: ${auth}`,
        `x-botmux-egress-policy: ${policy.id}`,
        'x-botmux-egress-target: 0',
        'Expect: 100-continue',
        'Content-Length: 4',
        'Connection: close',
        '',
        '',
      ].join('\r\n'));
      expect(authRaw).not.toContain('100 Continue');
      expect(authRaw).toMatch(/^HTTP\/1\.1 400 /);
      expect(forwarded).toHaveLength(0);
    });

    it.each([100, 101, 103])('rejects 1xx (%i) upstream status on egress and destroys upstream stream', async status => {
      let upstreamStream!: Readable;
      const { host, auth } = await startHost({
        forward: async () => {
          upstreamStream = new Readable({ read() {} });
          return { status, headers: {}, body: upstreamStream };
        },
      });

      const response = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(response.status).toBe(502);
      expect(upstreamStream.destroyed).toBe(true);
    });

    it.each([100, 101, 103])('rejects 1xx (%i) upstream status on loopback service and destroys upstream stream', async status => {
      let upstreamStream!: Readable;
      const { host, auth } = await startHost({
        loopbackServices: [{
          id: 'local-api',
          listenPort: 17951,
          upstreamPort: 17951,
          method: 'POST',
          path: '/api/local',
          forwardHeaders: [],
        }],
        forwardLoopbackService: async () => {
          upstreamStream = new Readable({ read() {} });
          return { status, headers: {}, body: upstreamStream };
        },
      });

      const response = await unixHttpRequest(host.socketPath, 'POST', '/api/local', {
        'x-botmux-egress-auth': auth,
        'x-botmux-loopback-service': 'local-api',
      });
      expect(response.status).toBe(502);
      expect(upstreamStream.destroyed).toBe(true);
    });

    it('rejects a real 101 Switching Protocols upgrade from a loopback upstream', async () => {
      const upstream = createNetServer(socket => {
        socket.once('data', () => {
          socket.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            '',
            '',
          ].join('\r\n'));
        });
      });
      await new Promise<void>((resolve, reject) => {
        upstream.once('error', reject);
        upstream.listen(0, '127.0.0.1', resolve);
      });
      const upstreamPort = (upstream.address() as { port: number }).port;
      cleanups.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));

      const { host, auth } = await startHost({
        loopbackServices: [{
          id: 'upgrade-api',
          listenPort: upstreamPort,
          upstreamPort,
          method: 'GET',
          path: '/up',
          forwardHeaders: [],
        }],
      });

      const response = await unixHttpRequest(host.socketPath, 'GET', '/up', {
        'x-botmux-egress-auth': auth,
        'x-botmux-loopback-service': 'upgrade-api',
      });
      expect(response.status).toBe(502);
    });

    it('rejects an HTTPS client upgrade event without waiting for a response callback', async () => {
      let upgradeSocket: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
      httpsMockState.handler = () => {
        const req = new EventEmitter() as EventEmitter & {
          end: (body?: Buffer) => void;
          destroy: (error?: Error) => void;
        };
        req.destroy = error => {
          if (error) req.emit('error', error);
        };
        req.end = () => {
          const response = new Readable({ read() {} }) as Readable & {
            statusCode?: number;
            headers: Record<string, string>;
          };
          response.statusCode = 101;
          response.headers = {};
          upgradeSocket = new EventEmitter() as EventEmitter & { destroy: ReturnType<typeof vi.fn> };
          upgradeSocket.destroy = vi.fn();
          req.emit('upgrade', response, upgradeSocket, Buffer.alloc(0));
        };
        return req;
      };

      const { host, auth } = await startHost({
        forward: undefined,
        frozenAddresses: [['203.0.113.10']],
      });
      const response = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(response.status).toBe(502);
      expect(upgradeSocket!.destroy).toHaveBeenCalled();
    });

    it.each(['x-http-method', 'x-original-method'])(
      'rejects %s when explicitly declared as a loopback forward header',
      async headerName => {
        await expect(startSessionProtectedHttpEgressHost({
          socketDir: makeSocketDir(),
          policy,
          policyDigest: protectedHttpEgressPolicyDigest(policy),
          frozenAddresses: [['203.0.113.10']],
          forwardLoopbackService: async () => ({
            status: 200,
            headers: {},
            body: Buffer.from('ok'),
          }),
          loopbackServices: [{
            id: 'override-api',
            listenPort: 17954,
            upstreamPort: 17954,
            method: 'POST',
            path: '/api/override',
            forwardHeaders: [headerName],
          }],
        })).rejects.toThrow('invalid_protected_loopback_service');
      },
    );
  });

  describe('streaming response Content-Length pre-check, writeHead error cleanup, and client disconnect', () => {
    it('rejects streaming egress response with oversized declared Content-Length before writeHead and destroys stream', async () => {
      let upstreamStream!: Readable;
      const { host, auth, logs } = await startHost({
        forward: async () => {
          upstreamStream = new Readable({ read() {} });
          return {
            status: 200,
            headers: { 'content-length': String(MAX_PROTECTED_HTTP_BODY_BYTES + 1) },
            body: upstreamStream,
          };
        },
      });

      const response = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(response.status).toBe(502);
      expect(JSON.parse(response.body.toString('utf8'))).toEqual({
        code: 'botmux_protected_egress_response_too_large',
      });
      expect(upstreamStream.destroyed).toBe(true);
      expect(logs.at(-1)?.status).toBe(502);
    });

    it('rejects streaming loopback response with oversized declared Content-Length before writeHead and destroys stream', async () => {
      let upstreamStream!: Readable;
      const { host, auth } = await startHost({
        loopbackServices: [{
          id: 'capped-api',
          listenPort: 17952,
          upstreamPort: 17952,
          method: 'POST',
          path: '/api/capped',
          forwardHeaders: [],
          responseLimitBytes: 1024,
        }],
        forwardLoopbackService: async () => {
          upstreamStream = new Readable({ read() {} });
          return {
            status: 200,
            headers: { 'Content-Length': '2048' },
            body: upstreamStream,
          };
        },
      });

      const response = await unixHttpRequest(host.socketPath, 'POST', '/api/capped', {
        'x-botmux-egress-auth': auth,
        'x-botmux-loopback-service': 'capped-api',
      });
      expect(response.status).toBe(502);
      expect(JSON.parse(response.body.toString('utf8'))).toEqual({
        code: 'botmux_protected_loopback_response_too_large',
      });
      expect(upstreamStream.destroyed).toBe(true);
    });

    it('rejects conflicting declared Content-Length headers on streaming responses and destroys stream', async () => {
      let upstreamStream!: Readable;
      const { host, auth } = await startHost({
        forward: async () => {
          upstreamStream = new Readable({ read() {} });
          return {
            status: 200,
            headers: { 'content-length': ['10', '20'] },
            body: upstreamStream,
          };
        },
      });

      const response = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(response.status).toBe(502);
      expect(upstreamStream.destroyed).toBe(true);
    });

    it('destroys upstream Readable when response.writeHead fails on invalid header value', async () => {
      let egressStream!: Readable;
      let loopbackStream!: Readable;
      const { host, auth } = await startHost({
        forward: async () => {
          egressStream = new Readable({ read() {} });
          return {
            status: 200,
            headers: { 'x-invalid': 'bad\r\nheader' },
            body: egressStream,
          };
        },
        loopbackServices: [{
          id: 'bad-header-api',
          listenPort: 17953,
          upstreamPort: 17953,
          method: 'POST',
          path: '/api/bad-header',
          forwardHeaders: [],
        }],
        forwardLoopbackService: async () => {
          loopbackStream = new Readable({ read() {} });
          return {
            status: 200,
            headers: { 'x-invalid': 'bad\r\nheader' },
            body: loopbackStream,
          };
        },
      });

      const egressRes = await unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth));
      expect(egressRes.status).toBe(502);
      expect(egressStream.destroyed).toBe(true);

      const loopbackRes = await unixHttpRequest(host.socketPath, 'POST', '/api/bad-header', {
        'x-botmux-egress-auth': auth,
        'x-botmux-loopback-service': 'bad-header-api',
      });
      expect(loopbackRes.status).toBe(502);
      expect(loopbackStream.destroyed).toBe(true);
    });

    it('destroys stalled upstream stream, zeros request body, and finishes log when client disconnects mid-stream', async () => {
      let upstreamStream!: Readable;
      let capturedRequestBody!: Buffer;
      const { host, auth, logs } = await startHost({
        forward: async incoming => {
          capturedRequestBody = incoming.body;
          upstreamStream = new Readable({ read() {} });
          upstreamStream.push(Buffer.from('data: first\n\n'));
          return {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            body: upstreamStream,
          };
        },
      });

      await new Promise<void>((resolve, reject) => {
        const req = httpRequest({
          socketPath: host.socketPath,
          method: 'POST',
          path: '/v1/items/stream',
          headers: routingHeaders(auth),
          agent: false,
        }, res => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => { /* expected after destroy */ });
        req.once('close', () => {});
        req.end(Buffer.from('sensitive-request-payload'));
        setTimeout(() => reject(new Error('timed out waiting for first streamed chunk')), 2_000);
      });

      const deadline = Date.now() + 2_000;
      while ((!upstreamStream.destroyed || logs.length === 0) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(upstreamStream.destroyed).toBe(true);
      expect(capturedRequestBody.every(byte => byte === 0)).toBe(true);
      expect(logs).toHaveLength(1);
    });
  });

  describe('egress AbortSignal lifecycle, host close fail-closed, and persistent upstream error handling', () => {
    it('aborts in-flight egress forward signal on host.close() and destroys late upstream responses', async () => {
      let releaseForward!: () => void;
      const forwardEntered = new Promise<void>(resolve => { releaseForward = resolve; });
      let resolveForward!: (value: { status: number; headers: Record<string, string>; body: Readable }) => void;
      const forwardGate = new Promise<{ status: number; headers: Record<string, string>; body: Readable }>(resolve => {
        resolveForward = resolve;
      });
      let capturedSignal: AbortSignal | undefined;

      const { host, auth } = await startHost({
        forward: async incoming => {
          capturedSignal = incoming.signal;
          releaseForward();
          return forwardGate;
        },
      });

      const pendingClient = unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth))
        .catch(() => undefined);
      await forwardEntered;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      const closePromise = host.close();
      expect(capturedSignal!.aborted).toBe(true);

      const lateStream = new Readable({ read() {} });
      resolveForward({ status: 200, headers: {}, body: lateStream });
      await closePromise;
      await pendingClient;

      const deadline = Date.now() + 1_000;
      while (!lateStream.destroyed && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(lateStream.destroyed).toBe(true);
    });

    it('zeros late Buffer response when host closes while forward is in flight', async () => {
      let entered!: () => void;
      const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
      let release!: (buf: Buffer) => void;
      const bodyGate = new Promise<Buffer>(resolve => { release = resolve; });

      const { host, auth } = await startHost({
        forward: async () => {
          entered();
          const body = await bodyGate;
          return { status: 200, headers: {}, body };
        },
      });

      const pendingClient = unixHttpRequest(host.socketPath, 'GET', '/v1/items/list', routingHeaders(auth))
        .catch(() => undefined);
      await enteredPromise;
      const closing = host.close();
      const lateSecret = Buffer.from('late-secret-response');
      release(lateSecret);
      await closing;
      await pendingClient;

      const deadline = Date.now() + 1_000;
      while (!lateSecret.every(byte => byte === 0) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(lateSecret.every(byte => byte === 0)).toBe(true);
    });

    it('handles post-header upstream error and timeout without unhandled errors and destroys response stream', async () => {
      let mockUpstreamReq!: EventEmitter & { end: (body?: Buffer) => void; destroy: (error?: Error) => void };
      let mockUpstreamRes!: Readable & { statusCode?: number; headers: Record<string, string> };
      let firstChunkSent!: () => void;
      const firstChunkPromise = new Promise<void>(resolve => { firstChunkSent = resolve; });

      httpsMockState.handler = (_options, onResponse) => {
        mockUpstreamReq = new EventEmitter() as EventEmitter & {
          end: (body?: Buffer) => void;
          destroy: (error?: Error) => void;
        };
        mockUpstreamReq.destroy = error => {
          if (error) mockUpstreamReq.emit('error', error);
        };
        mockUpstreamReq.end = () => {
          mockUpstreamRes = new Readable({ read() {} }) as Readable & {
            statusCode?: number;
            headers: Record<string, string>;
          };
          mockUpstreamRes.statusCode = 200;
          mockUpstreamRes.headers = { 'content-type': 'text/event-stream' };
          onResponse(mockUpstreamRes);
          mockUpstreamRes.push(Buffer.from('data: hello\n\n'));
        };
        return mockUpstreamReq;
      };

      const socketDir = makeSocketDir();
      const host = await startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        frozenAddresses: [['203.0.113.10']],
      });
      cleanups.push(() => host.close());
      const auth = readFileSync(protectedHttpEgressAuthTokenPath(host.socketPath), 'utf8').trim();

      const clientDone = new Promise<void>(resolve => {
        const req = httpRequest({
          socketPath: host.socketPath,
          method: 'GET',
          path: '/v1/items/stream',
          headers: routingHeaders(auth),
          agent: false,
        }, res => {
          res.once('data', () => firstChunkSent());
          res.once('close', () => resolve());
          res.once('end', () => resolve());
          res.on('error', () => resolve());
        });
        req.on('error', () => resolve());
        req.end();
      });

      await firstChunkPromise;
      // Trigger secondary post-header errors and timeout; must NOT throw unhandled error.
      expect(() => {
        mockUpstreamReq.emit('error', new Error('post_header_reset_1'));
        mockUpstreamReq.emit('timeout');
        mockUpstreamReq.emit('error', new Error('post_header_reset_2'));
      }).not.toThrow();
      await clientDone;
      expect(mockUpstreamRes.destroyed).toBe(true);
    });
  });

  describe('atomic startup ordering and pre-publish 0600 permissions', () => {
    it.skipIf(process.platform === 'win32')('preserves an active predecessor socket and auth token when a replacement listen fails', async () => {
      const { host: activeHost, socketDir, auth: activeAuth } = await startHost({
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-active') }),
      });
      const authPath = protectedHttpEgressAuthTokenPath(activeHost.socketPath);

      const occupiedRoot = makeSocketDir('egress-occupied-');
      const occupiedPath = join(occupiedRoot, 'occupied.sock');
      const occupied = createNetServer();
      await new Promise<void>((resolve, reject) => {
        occupied.once('error', reject);
        occupied.listen(occupiedPath, resolve);
      });
      cleanups.push(() => new Promise<void>(resolve => occupied.close(() => resolve())));

      const originalListen = HttpServer.prototype.listen;
      const listenSpy = vi.spyOn(HttpServer.prototype, 'listen').mockImplementation(function (...args) {
        return Reflect.apply(originalListen, this, [occupiedPath, ...args.slice(1)]);
      });
      try {
        await expect(startSessionProtectedHttpEgressHost({
          socketDir,
          policy,
          policyDigest: protectedHttpEgressPolicyDigest(policy),
          forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-failed') }),
        })).rejects.toThrow();
      } finally {
        listenSpy.mockRestore();
      }

      expect(activeHost.isLive()).toBe(true);
      expect(readFileSync(authPath, 'utf8').trim()).toBe(activeAuth);
      const result = await unixHttpRequest(activeHost.socketPath, 'GET', '/v1/items/list', routingHeaders(activeAuth));
      expect(result.status).toBe(200);
      expect(result.body.toString('utf8')).toBe('from-active');
    });

    it.skipIf(process.platform === 'win32')('restores predecessor auth when socket publish rename fails', async () => {
      const { host: activeHost, socketDir, auth: activeAuth } = await startHost({
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-active') }),
      });
      const authPath = protectedHttpEgressAuthTokenPath(activeHost.socketPath);
      fsMockHooks.onBeforeRename = (_oldPath, newPath) => {
        if (newPath === activeHost.socketPath) throw new Error('EIO socket rename');
      };

      await expect(startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-failed') }),
      })).rejects.toThrow('EIO socket rename');

      expect(activeHost.isLive()).toBe(true);
      expect(readFileSync(authPath, 'utf8').trim()).toBe(activeAuth);
      const result = await unixHttpRequest(activeHost.socketPath, 'GET', '/v1/items/list', routingHeaders(activeAuth));
      expect(result.status).toBe(200);
      expect(result.body.toString('utf8')).toBe('from-active');
    });

    it.skipIf(process.platform === 'win32')('does not roll back auth when a concurrent successor published it', async () => {
      const { host: activeHost, socketDir } = await startHost({
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-active') }),
      });
      const authPath = protectedHttpEgressAuthTokenPath(activeHost.socketPath);
      fsMockHooks.onBeforeRename = (_oldPath, newPath) => {
        if (newPath === activeHost.socketPath) {
          writeFileSync(authPath, 'concurrent-successor-token\n', { mode: 0o600 });
          throw new Error('EIO socket rename');
        }
      };

      await expect(startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-failed') }),
      })).rejects.toThrow('EIO socket rename');

      expect(activeHost.isLive()).toBe(true);
      expect(readFileSync(authPath, 'utf8')).toBe('concurrent-successor-token\n');
    });

    it.skipIf(process.platform === 'win32')('serializes successor publication at the initial token rotation boundary', async () => {
      const { host: activeHost, socketDir } = await startHost({
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-active') }),
      });
      const authPath = protectedHttpEgressAuthTokenPath(activeHost.socketPath);
      let successor: ReturnType<typeof startSuccessorPublisher> | undefined;
      fsMockHooks.onBeforeRename = (_oldPath, newPath) => {
        if (newPath === authPath && !successor) successor = startSuccessorPublisher(authPath, 'initial-rotation');
      };

      const replacement = await startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-replacement') }),
      });
      cleanups.push(() => replacement.close());
      expect(successor).toBeDefined();
      await successor!.finish();
    });

    it.skipIf(process.platform === 'win32')('serializes successor publication at the rollback rename boundary', async () => {
      const { host: activeHost, socketDir } = await startHost({
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-active') }),
      });
      const authPath = protectedHttpEgressAuthTokenPath(activeHost.socketPath);
      let authPublishCount = 0;
      let successor: ReturnType<typeof startSuccessorPublisher> | undefined;
      fsMockHooks.onBeforeRename = (_oldPath, newPath) => {
        if (newPath === activeHost.socketPath) throw new Error('EIO socket rename');
        if (newPath === authPath) {
          authPublishCount += 1;
          if (authPublishCount === 2) successor = startSuccessorPublisher(authPath, 'rollback-rename');
        }
      };

      await expect(startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-failed') }),
      })).rejects.toThrow('EIO socket rename');
      expect(successor).toBeDefined();
      await successor!.finish();
    });

    it.skipIf(process.platform === 'win32')('removes the new auth file when first-generation socket publish fails', async () => {
      const socketDir = makeSocketDir('egress-first-rename-');
      const socketPath = join(socketDir, 'e.sock');
      const authPath = protectedHttpEgressAuthTokenPath(socketPath);
      fsMockHooks.onBeforeRename = (_oldPath, newPath) => {
        if (newPath === socketPath) throw new Error('EIO socket rename');
      };

      await expect(startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-failed') }),
      })).rejects.toThrow('EIO socket rename');

      expect(existsSync(authPath)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('serializes successor publication at the first-generation rollback rm boundary', async () => {
      const socketDir = makeSocketDir('egress-first-rename-race-');
      const socketPath = join(socketDir, 'e.sock');
      const authPath = protectedHttpEgressAuthTokenPath(socketPath);
      let successor: ReturnType<typeof startSuccessorPublisher> | undefined;
      fsMockHooks.onBeforeRename = (_oldPath, newPath) => {
        if (newPath === socketPath) throw new Error('EIO socket rename');
      };
      fsMockHooks.onBeforeRm = path => {
        if (path === authPath && !successor) successor = startSuccessorPublisher(authPath, 'first-rollback-rm');
      };

      await expect(startSessionProtectedHttpEgressHost({
        socketDir,
        policy,
        policyDigest: protectedHttpEgressPolicyDigest(policy),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from('from-failed') }),
      })).rejects.toThrow('EIO socket rename');
      expect(successor).toBeDefined();
      await successor!.finish();
    });

    it.skipIf(process.platform === 'win32')('serializes successor publication at the late-close rm boundary', async () => {
      const { host } = await startHost();
      const authPath = protectedHttpEgressAuthTokenPath(host.socketPath);
      let successor: ReturnType<typeof startSuccessorPublisher> | undefined;
      fsMockHooks.onBeforeRm = path => {
        if (path === authPath && !successor) successor = startSuccessorPublisher(authPath, 'late-close-rm');
      };

      await host.close();
      expect(successor).toBeDefined();
      await successor!.finish();
    });

    it.skipIf(process.platform === 'win32')('enforces 0600 permissions on both auth temp file and listen socket before renameSync publishes them', async () => {
      const prevUmask = process.umask(0o000);
      cleanups.push(() => { process.umask(prevUmask); });

      const preRenameModes = new Map<string, number>();
      fsMockHooks.onBeforeRename = (oldPath, newPath) => {
        preRenameModes.set(newPath, lstatSync(oldPath).mode & 0o777);
      };

      const { host } = await startHost();
      const authPath = protectedHttpEgressAuthTokenPath(host.socketPath);

      expect(preRenameModes.get(authPath)).toBe(0o600);
      expect(preRenameModes.get(host.socketPath)).toBe(0o600);
      expect(statSync(authPath).mode & 0o777).toBe(0o600);
      expect(statSync(host.socketPath).mode & 0o777).toBe(0o600);
    });
  });

  describe('readCappedBody premature close, destroyed entry, and declared Content-Length fast-fail', () => {
    it('immediately rejects a pre-destroyed stream with request_aborted', async () => {
      const stream = new Readable({ read() {} });
      stream.destroy();
      await expect(readCappedBody(stream)).rejects.toThrow('request_aborted');
    });

    it('rejects and zeros buffered chunks when a truncated stream emits close without aborted or end', async () => {
      const stream = new Readable({ read() {} });
      const tracked = new Set<Buffer>();
      const observedBuffers: Buffer[] = [];
      const originalAdd = tracked.add.bind(tracked);
      tracked.add = (buf: Buffer) => {
        observedBuffers.push(buf);
        return originalAdd(buf);
      };

      const reading = readCappedBody(stream, 100, tracked);
      stream.push(Buffer.from('secret-prefix'));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(observedBuffers.length).toBeGreaterThan(0);

      // Emit bare close without end or aborted (modern Node IncomingMessage behavior on reset).
      stream.emit('close');
      await expect(reading).rejects.toThrow('request_aborted');
      expect(tracked.size).toBe(0);
      expect(observedBuffers.every(buf => buf.every(byte => byte === 0))).toBe(true);
    });

    it('fast-fails on the first chunk exceeding declared Content-Length without waiting for end or 16 MiB cap', async () => {
      const stream = new Readable({ read() {} });
      const tracked = new Set<Buffer>();
      const observedBuffers: Buffer[] = [];
      const originalAdd = tracked.add.bind(tracked);
      tracked.add = (buf: Buffer) => {
        observedBuffers.push(buf);
        return originalAdd(buf);
      };

      const reading = readCappedBody(stream, 8, tracked);
      // Stream never ends, yet total exceeds declaredLength=8 on the very first chunk.
      stream.push(Buffer.from('123456789012'));
      await expect(reading).rejects.toThrow('content_length_mismatch');
      expect(tracked.size).toBe(0);
      expect(observedBuffers.every(buf => buf.every(byte => byte === 0))).toBe(true);
    });

    it('does not hang host shutdown when a client resets a truncated request body', async () => {
      const { host, auth, forwarded } = await startHost();
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(host.socketPath);
        socket.once('connect', () => {
          socket.write([
            'POST /v1/items/search HTTP/1.1',
            'Host: localhost',
            `x-botmux-egress-auth: ${auth}`,
            `x-botmux-egress-policy: ${policy.id}`,
            'x-botmux-egress-target: 0',
            'Content-Length: 100',
            'Connection: close',
            '',
            'short',
          ].join('\r\n'));
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 20);
        });
        socket.once('error', reject);
      });

      await new Promise(resolve => setTimeout(resolve, 30));
      expect(forwarded).toHaveLength(0);
      await expect(host.close()).resolves.toBeUndefined();
    });
  });
});
