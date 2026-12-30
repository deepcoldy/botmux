import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  DISPATCH_LAUNCH_IPC_DOMAIN,
  DISPATCH_LAUNCH_IPC_BODY_LIMIT_BYTES,
  DISPATCH_LAUNCH_IPC_HEADERS,
  DISPATCH_LAUNCH_IPC_ROUTE_PREFIX,
  canonicalDispatchLaunchIpcMaterial,
  createDispatchLaunchIpcNonceStore,
  dispatchLaunchIpcHeaders,
  dispatchLaunchIpcSourceAccepted,
  signDispatchLaunchIpcRequest,
  signDispatchLaunchIpcSourceProof,
  signDispatchLaunchIpcResponse,
  verifyDispatchLaunchIpcRequestSignature,
  verifyDispatchLaunchIpcResponseSignature,
  verifyDispatchLaunchIpcRequest,
  verifyDispatchLaunchIpcSourceProof,
  type DispatchLaunchIpcClock,
} from '../src/core/dispatch-launch-ipc-auth.js';
import type { DispatchLaunchTargetCoordinator } from '../src/core/dispatch-launch-target.js';
import {
  createDaemonDispatchSourceCredentialResolver,
  dispatchLaunchSourceSecret,
  resolveCliDispatchSourceCredential,
} from '../src/core/dispatch-launch-source-secret.js';
import { readSigningKey } from '../src/services/signed-chat-key.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { __resetLoopbackPeersCacheForTest } from '../src/utils/loopback-peers.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const target = {
  larkAppId: 'cli_target',
  ipcPort: 4100,
  bootInstanceId: 'A'.repeat(43),
};
const request = {
  secret: 'secret',
  timestamp: '1788350400000',
  nonce: 'B'.repeat(43),
  method: 'POST',
  pathWithQuery: '/__dispatch-launch-ipc/v1/operations/dl_x/prepare',
  body: '{"dispatchId":"dl_x"}',
  target,
};
const NOW = Number(request.timestamp);
const clock: DispatchLaunchIpcClock = { now: () => NOW };

function makeRequest(input: {
  body?: string | Uint8Array; headers?: Record<string, string | string[] | undefined>;
  remoteAddress?: string; localPort?: number; signedBody?: string | Uint8Array;
  signedPath?: string; signedTarget?: typeof target; nonce?: string;
} = {}): IncomingMessage {
  const body = input.body ?? request.body;
  const bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
  const nonce = input.nonce ?? request.nonce;
  const signature = signDispatchLaunchIpcRequest({
    ...request, nonce, body: input.signedBody ?? bytes,
    pathWithQuery: input.signedPath ?? request.pathWithQuery,
    target: input.signedTarget ?? target,
  });
  return Object.assign(Readable.from([bytes]), {
    method: request.method, url: request.pathWithQuery,
    headers: {
      [DISPATCH_LAUNCH_IPC_HEADERS.timestamp]: request.timestamp,
      [DISPATCH_LAUNCH_IPC_HEADERS.nonce]: nonce,
      [DISPATCH_LAUNCH_IPC_HEADERS.signature]: signature,
      ...input.headers,
    },
    socket: { remoteAddress: input.remoteAddress ?? '127.0.0.1', localPort: input.localPort ?? target.ipcPort },
  }) as unknown as IncomingMessage;
}

function verify(
  req: IncomingMessage,
  store = createDispatchLaunchIpcNonceStore(clock),
  resolveSourceCredential?: (sourceLarkAppId: string) => string | undefined,
) {
  return verifyDispatchLaunchIpcRequest(req, {
    secret: request.secret,
    target: { larkAppId: target.larkAppId, bootInstanceId: target.bootInstanceId },
    nonceStore: store, clock,
    ...(resolveSourceCredential ? { resolveSourceCredential } : {}),
  });
}

describe('dispatch launch IPC signing contract', () => {
  it('uses a dedicated domain and binds exact request bytes plus target boot', () => {
    expect(canonicalDispatchLaunchIpcMaterial(request)).toContain(DISPATCH_LAUNCH_IPC_DOMAIN);
    const signature = signDispatchLaunchIpcRequest(request);
    expect(verifyDispatchLaunchIpcRequestSignature({ ...request, signature })).toBe(true);
    expect(verifyDispatchLaunchIpcRequestSignature({ ...request, body: '{}', signature })).toBe(false);
    expect(verifyDispatchLaunchIpcRequestSignature({
      ...request, target: { ...target, bootInstanceId: 'C'.repeat(43) }, signature,
    })).toBe(false);
  });

  it('signs responses in a separate domain and binds status and request nonce', () => {
    const response = {
      secret: request.secret,
      requestNonce: request.nonce,
      method: request.method,
      pathWithQuery: request.pathWithQuery,
      status: 200,
      body: '{"ok":true}',
      target,
    };
    const signature = signDispatchLaunchIpcResponse(response);
    expect(verifyDispatchLaunchIpcResponseSignature({ ...response, signature })).toBe(true);
    expect(verifyDispatchLaunchIpcResponseSignature({ ...response, status: 409, signature })).toBe(false);
    expect(verifyDispatchLaunchIpcResponseSignature({
      ...response, requestNonce: 'D'.repeat(43), signature,
    })).toBe(false);
  });

  it('rejects malformed target audiences and nonces', () => {
    expect(() => signDispatchLaunchIpcRequest({ ...request, nonce: 'short' })).toThrow('nonce');
    expect(() => signDispatchLaunchIpcRequest({
      ...request, target: { ...target, ipcPort: 0 },
    })).toThrow('target descriptor');
    expect(verifyDispatchLaunchIpcRequestSignature({
      ...request, nonce: 'short', signature: 'X'.repeat(43),
    })).toBe(false);
    expect(verifyDispatchLaunchIpcRequestSignature({
      ...request, target: { ...target, ipcPort: 0 }, signature: 'X'.repeat(43),
    })).toBe(false);
    expect(verifyDispatchLaunchIpcResponseSignature({
      secret: request.secret, requestNonce: 'short', method: 'POST',
      pathWithQuery: request.pathWithQuery, status: 99, body: '{}', target,
      signature: 'X'.repeat(43),
    })).toBe(false);
  });
});

describe('dispatch launch IPC request verifier', () => {
  it('accepts exact bytes once and rejects a replay', async () => {
    const store = createDispatchLaunchIpcNonceStore(clock);
    await expect(verify(makeRequest(), store)).resolves.toEqual({
      ok: true, bodyRaw: request.body, nonce: request.nonce, target,
    });
    await expect(verify(makeRequest(), store)).resolves.toEqual({
      ok: false, reason: 'replay', httpStatus: 401,
    });
  });

  it('verifies hosted topic launch proofs with the persisted source key across prepare and start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-launch-key-'));
    const source = {
      larkAppId: 'cli_source', larkAppSecret: '',
      larkTransport: { mode: 'hosted' as const, platformUrl: 'https://example.test' },
    };
    try {
      const resolve = (id: string) => dispatchLaunchSourceSecret(dataDir, { ...source, larkAppId: id }, 'verify');
      expect(resolve(source.larkAppId)).toBeUndefined();
      const secret = dispatchLaunchSourceSecret(dataDir, source, 'sign')!;
      const nonceStore = createDispatchLaunchIpcNonceStore(clock);
      for (const action of ['prepare', 'start']) {
        const pathWithQuery = request.pathWithQuery.replace(/prepare$/, action);
        const nonce = (action === 'prepare' ? 'P' : 'S').repeat(43);
        const signature = signDispatchLaunchIpcSourceProof({
          ...request, pathWithQuery, nonce, secret, sourceLarkAppId: source.larkAppId,
        });
        const req = makeRequest({ signedPath: pathWithQuery, nonce, headers: {
          [DISPATCH_LAUNCH_IPC_HEADERS.sourceAppId]: source.larkAppId,
          [DISPATCH_LAUNCH_IPC_HEADERS.sourceSignature]: signature,
        } });
        req.url = pathWithQuery;
        expect(await verify(req, nonceStore, resolve)).toMatchObject({ ok: true, sourceLarkAppId: source.larkAppId });
      }
      expect(dispatchLaunchSourceSecret(dataDir, source, 'sign')).toBe(secret);
      expect(dispatchLaunchSourceSecret(dataDir, { ...source, larkAppId: 'cli_other' }, 'sign')).not.toBe(secret);
      expect(dispatchLaunchSourceSecret(dataDir, { ...source, larkTransport: { mode: 'direct' }, larkAppSecret: 'direct' }, 'verify')).toBe('direct');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('authenticates source app proof independently of the shared channel secret', async () => {
    const sourceLarkAppId = 'cli_sib';
    const sourceSecret = 'sib-app-secret';
    const sourceSignature = signDispatchLaunchIpcSourceProof({
      ...request, secret: sourceSecret, sourceLarkAppId,
    });
    const req = makeRequest({ headers: {
      [DISPATCH_LAUNCH_IPC_HEADERS.sourceAppId]: sourceLarkAppId,
      [DISPATCH_LAUNCH_IPC_HEADERS.sourceSignature]: sourceSignature,
    } });
    const resolveSourceCredential = (appId: string) => appId === sourceLarkAppId ? sourceSecret : 'other-app-secret';
    await expect(verify(req, createDispatchLaunchIpcNonceStore(clock), resolveSourceCredential)).resolves.toEqual({
      ok: true, bodyRaw: request.body, nonce: request.nonce, target, sourceLarkAppId,
    });

    const wrongProof = signDispatchLaunchIpcSourceProof({
      ...request, secret: 'attacker-owned-secret', sourceLarkAppId,
    });
    await expect(verify(makeRequest({ headers: {
      [DISPATCH_LAUNCH_IPC_HEADERS.sourceAppId]: sourceLarkAppId,
      [DISPATCH_LAUNCH_IPC_HEADERS.sourceSignature]: wrongProof,
    } }), createDispatchLaunchIpcNonceStore(clock), resolveSourceCredential)).resolves.toEqual({
      ok: false, reason: 'signature_mismatch', httpStatus: 401,
    });

    const otherProof = signDispatchLaunchIpcSourceProof({
      ...request, secret: 'other-app-secret', sourceLarkAppId: 'cli_other',
    });
    await expect(verify(makeRequest({ headers: {
      [DISPATCH_LAUNCH_IPC_HEADERS.sourceAppId]: 'cli_other',
      [DISPATCH_LAUNCH_IPC_HEADERS.sourceSignature]: otherProof,
    } }), createDispatchLaunchIpcNonceStore(clock), resolveSourceCredential)).resolves.toMatchObject({
      ok: true, sourceLarkAppId: 'cli_other',
    });
    expect(dispatchLaunchIpcSourceAccepted({
      authenticatedSourceLarkAppId: 'cli_other', claimedSourceLarkAppId: 'cli_sib', topicStart: true,
    })).toBe(false);
    expect(dispatchLaunchIpcSourceAccepted({
      authenticatedSourceLarkAppId: 'cli_sib', claimedSourceLarkAppId: 'cli_sib', topicStart: true,
    })).toBe(true);
    expect(dispatchLaunchIpcSourceAccepted({ claimedSourceLarkAppId: 'cli_sib', topicStart: true })).toBe(false);
    expect(dispatchLaunchIpcSourceAccepted({ claimedSourceLarkAppId: 'cli_sib', topicStart: false })).toBe(true);
  });

  it('rejects peer, path, target, and body tampering', async () => {
    await expect(verify(makeRequest({ remoteAddress: '192.0.2.1' }))).resolves
      .toEqual({ ok: false, reason: 'remote_not_loopback', httpStatus: 403 });
    await expect(verify(makeRequest({ signedPath: '/wrong' }))).resolves
      .toEqual({ ok: false, reason: 'signature_mismatch', httpStatus: 401 });
    await expect(verify(makeRequest({ signedTarget: { ...target, ipcPort: 4101 } }))).resolves
      .toEqual({ ok: false, reason: 'signature_mismatch', httpStatus: 401 });
    await expect(verify(makeRequest({ body: '{}', signedBody: '{"different":true}' }))).resolves
      .toEqual({ ok: false, reason: 'signature_mismatch', httpStatus: 401 });
  });

  it('honors BOTMUX_LOOPBACK_PEERS: a configured LAN peer passes the address ring and then fails on signature, not origin', async () => {
    const prev = process.env.BOTMUX_LOOPBACK_PEERS;
    process.env.BOTMUX_LOOPBACK_PEERS = '10.0.0.8';
    __resetLoopbackPeersCacheForTest();
    try {
      // Address ring relaxed → request reaches HMAC verification → bad path
      // yields signature_mismatch (401), never remote_not_loopback (403).
      await expect(verify(makeRequest({ remoteAddress: '10.0.0.8', signedPath: '/wrong' })))
        .resolves.toEqual({ ok: false, reason: 'signature_mismatch', httpStatus: 401 });
      // a still-unconfigured LAN address keeps failing at the address ring
      await expect(verify(makeRequest({ remoteAddress: '10.0.0.9', signedPath: '/wrong' })))
        .resolves.toEqual({ ok: false, reason: 'remote_not_loopback', httpStatus: 403 });
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_LOOPBACK_PEERS;
      else process.env.BOTMUX_LOOPBACK_PEERS = prev;
      __resetLoopbackPeersCacheForTest();
    }
  });

  it('bounds body bytes and rejects framing ambiguity or invalid UTF-8', async () => {
    await expect(verify(makeRequest({
      headers: { 'content-length': String(DISPATCH_LAUNCH_IPC_BODY_LIMIT_BYTES + 1) },
    }))).resolves.toEqual({ ok: false, reason: 'body_too_large', httpStatus: 413 });
    const streamedOversize = Buffer.alloc(DISPATCH_LAUNCH_IPC_BODY_LIMIT_BYTES + 1, 0x61);
    await expect(verify(makeRequest({ body: streamedOversize, signedBody: streamedOversize })))
      .resolves.toEqual({ ok: false, reason: 'body_too_large', httpStatus: 413 });
    await expect(verify(makeRequest({
      headers: { 'content-length': '2', 'transfer-encoding': 'chunked' },
    }))).resolves.toEqual({ ok: false, reason: 'body_length_mismatch', httpStatus: 400 });
    const invalid = Buffer.from([0xc3, 0x28]);
    await expect(verify(makeRequest({ body: invalid, signedBody: invalid }))).resolves
      .toEqual({ ok: false, reason: 'body_not_utf8', httpStatus: 400 });
  });

  it('rejects timestamps outside the accepted clock window', async () => {
    await expect(verify(makeRequest({
      headers: { [DISPATCH_LAUNCH_IPC_HEADERS.timestamp]: String(NOW - 60_001) },
    }))).resolves.toEqual({ ok: false, reason: 'timestamp_out_of_window', httpStatus: 401 });
  });
});

describe('CLI and daemon dispatch source credential wiring (#5272)', () => {
  it('verifies hosted topic-start with a generated per-app key, omits proof on ordinary hosted dispatch, and uses AppSecret for direct', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-dispatch-wiring-'));
    const hostedSource = {
      larkAppId: 'cli_hostedsource1',
      larkAppSecret: 'hosted-app-secret-should-not-be-used',
      larkTransport: { mode: 'hosted' as const },
    };
    const directSource = {
      larkAppId: 'cli_directsource1',
      larkAppSecret: 'direct-app-secret',
      larkTransport: { mode: 'direct' as const },
    };
    const nonceStore = createDispatchLaunchIpcNonceStore(clock);
    const resolveSourceCredential = createDaemonDispatchSourceCredentialResolver(
      dataDir,
      () => [hostedSource, directSource],
    );

    const makeSignedReq = (nonce: string, body: string, sourceAppId: string, sourceSecret?: string) => {
      const bytes = Buffer.from(body);
      const sig = signDispatchLaunchIpcRequest({ ...request, nonce, body: bytes, target });
      const headers: Record<string, string> = {
        [DISPATCH_LAUNCH_IPC_HEADERS.timestamp]: request.timestamp,
        [DISPATCH_LAUNCH_IPC_HEADERS.nonce]: nonce,
        [DISPATCH_LAUNCH_IPC_HEADERS.signature]: sig,
      };
      if (sourceSecret) {
        headers[DISPATCH_LAUNCH_IPC_HEADERS.sourceAppId] = sourceAppId;
        headers[DISPATCH_LAUNCH_IPC_HEADERS.sourceSignature] = signDispatchLaunchIpcSourceProof({
          secret: sourceSecret,
          sourceLarkAppId: sourceAppId,
          timestamp: request.timestamp,
          nonce,
          method: request.method,
          pathWithQuery: request.pathWithQuery,
          body: bytes,
          target,
        });
      }
      return Object.assign(Readable.from([bytes]), {
        method: request.method,
        url: request.pathWithQuery,
        headers,
        socket: { remoteAddress: '127.0.0.1', localPort: target.ipcPort },
      }) as unknown as IncomingMessage;
    };

    try {
      // 1. Ordinary hosted dispatch omits source proof and verify-mode resolver stays read-only
      expect(resolveCliDispatchSourceCredential(dataDir, hostedSource, false)).toBeUndefined();
      expect(resolveSourceCredential(hostedSource.larkAppId)).toBeUndefined();
      expect(existsSync(join(dataDir, '.dashboard-secret.dispatch-launch-keys', `${hostedSource.larkAppId}.json`))).toBe(false);

      // 2. Hosted topic-start generates a per-app key (not AppSecret) and verifies via daemon resolver
      const hostedSecret = resolveCliDispatchSourceCredential(dataDir, hostedSource, true);
      expect(hostedSecret).toBeTruthy();
      expect(hostedSecret).not.toBe(hostedSource.larkAppSecret);
      expect(existsSync(join(dataDir, '.dashboard-secret.dispatch-launch-keys', `${hostedSource.larkAppId}.json`))).toBe(true);

      const hostedReq = makeSignedReq(
        'D'.repeat(43),
        JSON.stringify({ dispatchId: 'dl_hosted', source: { larkAppId: hostedSource.larkAppId } }),
        hostedSource.larkAppId,
        hostedSecret,
      );
      await expect(verifyDispatchLaunchIpcRequest(hostedReq, {
        secret: request.secret,
        target: { larkAppId: target.larkAppId, bootInstanceId: target.bootInstanceId },
        nonceStore,
        clock,
        resolveSourceCredential,
      })).resolves.toMatchObject({ ok: true, sourceLarkAppId: hostedSource.larkAppId });

      // 3. Direct mode still uses AppSecret
      const directSecret = resolveCliDispatchSourceCredential(dataDir, directSource, false);
      expect(directSecret).toBe(directSource.larkAppSecret);
      const directReq = makeSignedReq(
        'E'.repeat(43),
        JSON.stringify({ dispatchId: 'dl_direct', source: { larkAppId: directSource.larkAppId } }),
        directSource.larkAppId,
        directSecret,
      );
      await expect(verifyDispatchLaunchIpcRequest(directReq, {
        secret: request.secret,
        target: { larkAppId: target.larkAppId, bootInstanceId: target.bootInstanceId },
        nonceStore,
        clock,
        resolveSourceCredential,
      })).resolves.toMatchObject({ ok: true, sourceLarkAppId: directSource.larkAppId });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('production CLI → loopback → daemon credential wiring (#5272)', () => {
  it('uses the per-app hosted key at both production call sites and rejects AppSecret proof', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-dispatch-production-wiring-'));
    const home = join(root, 'home');
    const dataDir = join(root, 'data');
    const repo = join(root, 'repo');
    const botmuxHome = join(home, '.botmux');
    for (const dir of [home, dataDir, repo, botmuxHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });

    const sourceAppId = 'cli_hostedwiring';
    const missingSourceAppId = 'cli_hostedmissing';
    const targetAppId = 'cli_targetwiring';
    const sessionId = 'sess_hosted_wiring';
    const turnId = 'om_current_turn';
    const bootInstanceId = 'W'.repeat(43);
    const dashboardSecret = 'S'.repeat(43);
    const residualAppSecret = 'hosted-residual-app-secret';
    const credentialRef = join(root, 'hosted-credential.json');
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hbt-wiring-test', hostedBotId: 'hb_wiring', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    writeFileSync(join(botmuxHome, '.dashboard-secret'), dashboardSecret, { mode: 0o600 });

    const hostedTransport = {
      mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef, hostedBotId: 'hb_wiring',
    };
    const botsPath = join(root, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([
      { larkAppId: sourceAppId, larkAppSecret: residualAppSecret, cliId: 'claude-code', larkTransport: hostedTransport },
      { larkAppId: missingSourceAppId, larkAppSecret: residualAppSecret, cliId: 'claude-code', larkTransport: hostedTransport },
      { larkAppId: targetAppId, larkAppSecret: 'target-app-secret', cliId: 'claude-code' },
    ]), { mode: 0o600 });
    const sourceSession = {
      sessionId, larkAppId: sourceAppId, chatId: 'oc_source', rootMessageId: 'om_source_root',
      scope: 'thread', status: 'active', createdAt: new Date(0).toISOString(), workingDir: repo,
    };
    seedPersistedSessionRows(dataDir, sourceAppId, { [sessionId]: sourceSession });

    const envKeys = ['HOME', 'USERPROFILE', 'SESSION_DATA_DIR', 'BOTS_CONFIG', 'NODE_ENV'] as const;
    const previousEnv = new Map<string, string | undefined>(envKeys.map(key => [key, process.env[key]]));
    let daemon: typeof import('../src/daemon.js') | undefined;
    let registry: typeof import('../src/bot-registry.js') | undefined;
    let server: ReturnType<typeof createServer> | undefined;
    try {
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.SESSION_DATA_DIR = dataDir;
      process.env.BOTS_CONFIG = botsPath;
      process.env.NODE_ENV = 'test';

      // Import only after pinning the fenced fixture environment. The route below
      // is the production function; no verifier/resolver is copied into the test.
      daemon = await import('../src/daemon.js');
      registry = await import('../src/bot-registry.js');
      registry.registerBot({
        larkAppId: targetAppId, larkAppSecret: 'target-app-secret', cliId: 'claude-code', allowedUsers: [],
      });
      const coordinator: DispatchLaunchTargetCoordinator = {
        query: () => undefined,
        prepare: async () => ({ ok: false, errorCode: 'BAD_REQUEST', message: 'authenticated wiring probe' }),
        reserveRoot: async () => { throw new Error('unexpected root reservation beyond the auth probe'); },
        start: async () => { throw new Error('unexpected start beyond the auth probe'); },
        cancel: async () => { throw new Error('unexpected cancel beyond the auth probe'); },
        recover: async () => { throw new Error('unexpected recovery beyond the auth probe'); },
      };
      daemon.__testOnly_setDispatchLaunchIpcTarget({
        larkAppId: targetAppId, bootInstanceId, coordinator,
      });

      const requests: Array<{
        method: string;
        url: string;
        headers: IncomingMessage['headers'];
        chunks: Buffer[];
        bodyRaw?: string;
      }> = [];
      const serverErrors: unknown[] = [];
      server = createServer(async (req, res) => {
        try {
          const url = req.url ?? '';
          const match = new RegExp(`^${DISPATCH_LAUNCH_IPC_ROUTE_PREFIX}/([^/]+)/(prepare|start|cancel)$`).exec(url);
          if (req.method === 'POST' && match) {
            const captured: (typeof requests)[number] = {
              method: req.method, url, headers: req.headers, chunks: [],
            };
            requests.push(captured);
            req.on('data', chunk => captured.chunks.push(Buffer.from(chunk)));
            await daemon!.__testOnly_dispatchLaunchIpcRoute(req, res, {
              dispatchId: decodeURIComponent(match[1]!),
            }, match[2] as 'prepare' | 'start' | 'cancel');
            captured.bodyRaw = Buffer.concat(captured.chunks).toString('utf8');
            return;
          }

          // These are already-covered admission fixtures, not substitutes for the
          // dispatch route. Consume every body so the real CLI can reuse its socket.
          for await (const _chunk of req) { /* discard policy/grant fixture body */ }
          if (req.method === 'GET' && url === `/api/sessions/${sessionId}`) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ session: sourceSession }));
            return;
          }
          if (req.method === 'POST' && (url.endsWith('/project-dispatch-policy') || url === '/api/grants/chat')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'unexpected_fixture_route', url }));
        } catch (error) {
          serverErrors.push(error);
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
          if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'fixture_error' }));
        }
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', resolve);
      });
      const port = (server.address() as AddressInfo).port;
      const descriptors = join(dataDir, 'dashboard-daemons');
      mkdirSync(descriptors, { recursive: true });
      for (const larkAppId of [sourceAppId, targetAppId]) {
        writeFileSync(join(descriptors, `${larkAppId}.json`), JSON.stringify({
          larkAppId, ipcPort: port, lastHeartbeat: Date.now(), bootInstanceId,
          dispatchLaunchIpcProtocol: 'v1', dispatchLaunchTopicStartProtocol: 'v1', dispatchTopicDefaultsProtocol: 'v1',
        }));
      }

      const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !key.startsWith('BOTMUX_') && !['BOTS_CONFIG', 'SESSION_DATA_DIR'].includes(key)));
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawnTsScript(join(__dirname, '..', 'src', 'cli.ts'), [
          'dispatch', '--into', 'om_existing_topic', '--bot-app', targetAppId,
          '--repo', repo, '--brief', 'exercise production credential wiring', '--session-id', sessionId,
        ], {
          env: {
            ...childEnv, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
            BOTMUX_SESSION_ID: sessionId, BOTMUX_TURN_ID: turnId, BOTMUX_LARK_APP_ID: sourceAppId,
            BOTMUX_CHAT_ID: 'oc_source', BOTMUX_ROOT_MESSAGE_ID: 'om_source_root',
            BOTMUX_DAEMON_IPC_PORT: String(port),
          },
          stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000,
        });
        let stdout = '';
        let stderr = '';
        child.stdout!.setEncoding('utf8');
        child.stderr!.setEncoding('utf8');
        child.stdout!.on('data', chunk => { stdout += chunk; });
        child.stderr!.on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', status => resolve({ status, stdout, stderr }));
      });

      // The controlled target refusal proves authentication reached the real
      // coordinator without creating a topic, session or worker.
      expect(result.status, JSON.stringify(result)).toBe(1);
      expect(result.stdout, result.stderr).not.toBe('');
      const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
      expect(receipt, JSON.stringify({ result, serverErrors })).toMatchObject({
        success: false, targetAppIds: [targetAppId], stage: 'prepare', errorCode: 'BAD_REQUEST',
      });
      expect(serverErrors).toEqual([]);
      expect(requests).toHaveLength(1);
      const captured = requests[0]!;
      expect(captured.url).toMatch(/^\/__dispatch-launch-ipc\/v1\/operations\/dl_[0-9a-f]{32}\/prepare$/);
      expect(captured.bodyRaw).toContain('"topicStart"');

      const header = (name: string): string | undefined => {
        const value = captured.headers[name];
        return typeof value === 'string' ? value : undefined;
      };
      const keyPath = join(dataDir, '.dashboard-secret.dispatch-launch-keys', `${sourceAppId}.json`);
      expect(existsSync(keyPath)).toBe(true);
      const hostedKey = readSigningKey(keyPath)?.toString('base64url');
      expect(hostedKey).toBeTruthy();
      expect(hostedKey).not.toBe(residualAppSecret);
      const proof = {
        timestamp: header(DISPATCH_LAUNCH_IPC_HEADERS.timestamp),
        nonce: header(DISPATCH_LAUNCH_IPC_HEADERS.nonce),
        method: captured.method,
        pathWithQuery: captured.url,
        body: captured.bodyRaw!,
        target: { larkAppId: targetAppId, ipcPort: port, bootInstanceId },
        sourceLarkAppId: header(DISPATCH_LAUNCH_IPC_HEADERS.sourceAppId),
        signature: header(DISPATCH_LAUNCH_IPC_HEADERS.sourceSignature),
      };
      expect(proof.sourceLarkAppId).toBe(sourceAppId);
      expect(verifyDispatchLaunchIpcSourceProof({ ...proof, secret: hostedKey! } as Parameters<typeof verifyDispatchLaunchIpcSourceProof>[0])).toBe(true);
      expect(verifyDispatchLaunchIpcSourceProof({ ...proof, secret: residualAppSecret } as Parameters<typeof verifyDispatchLaunchIpcSourceProof>[0])).toBe(false);

      const postInvalidWithSourceSecret = async (appId: string, secret: string) => {
        const pathWithQuery = `${DISPATCH_LAUNCH_IPC_ROUTE_PREFIX}/invalid/prepare`;
        const bodyRaw = '{}';
        const headers = dispatchLaunchIpcHeaders({
          secret: dashboardSecret, method: 'POST', pathWithQuery, bodyRaw,
          target: { larkAppId: targetAppId, ipcPort: port, bootInstanceId },
          sourceCredential: { larkAppId: appId, secret },
        });
        const response = await loopbackFetch(`http://127.0.0.1:${port}${pathWithQuery}`, {
          method: 'POST', headers, body: bodyRaw,
        });
        return { status: response.status, body: await response.json() as unknown };
      };

      // A residual AppSecret cannot impersonate the hosted source at the new
      // daemon call site. An unknown hosted key remains absent after verification.
      await expect(postInvalidWithSourceSecret(sourceAppId, residualAppSecret)).resolves.toEqual({
        status: 401, body: { ok: false, error: 'dispatch_launch_ipc_unauthorized' },
      });
      const missingKeyPath = join(dataDir, '.dashboard-secret.dispatch-launch-keys', `${missingSourceAppId}.json`);
      expect(existsSync(missingKeyPath)).toBe(false);
      await expect(postInvalidWithSourceSecret(missingSourceAppId, 'not-the-generated-key')).resolves.toEqual({
        status: 401, body: { ok: false, error: 'dispatch_launch_ipc_unauthorized' },
      });
      expect(existsSync(missingKeyPath)).toBe(false);
    } finally {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server!.close(() => resolve()));
      }
      daemon?.__testOnly_setDispatchLaunchIpcTarget(undefined);
      registry?.__testOnly_resetBotRegistry();
      for (const key of envKeys) {
        const value = previousEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
