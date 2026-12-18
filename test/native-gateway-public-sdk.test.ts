import { afterEach, describe, expect, it } from 'vitest';
import { Agent, createServer, type Server } from 'node:http';
import { Socket } from 'node:net';
import { inspect } from 'node:util';
import {
  EXPECTED_CORE_BOOT_HEADER,
  NATIVE_GATEWAY_CORE_PROOF_HEADER,
  signNativeGatewayCoreProof,
  NATIVE_GATEWAY_CAPABILITIES,
  NATIVE_GATEWAY_PROTOCOL_VERSION,
  type NativeGatewaySourceIdentity,
} from '../src/core/native-gateway-contract.js';
import { cliAuthBind, verifyHmac } from '../src/dashboard/auth.js';
import type { TriggerRequest } from '../src/services/trigger-types.js';
import {
  NativeGatewayCoreClient,
  NativeGatewayCoreIdentityError,
  NativeGatewayCoreRejectedError,
  NativeGatewayCoreUnavailableError,
  parseNativeGatewaySourceIdentity,
} from '../packages/native-gateway-sdk/src/client.js';
import { directLoopbackRequest } from '../packages/native-gateway-sdk/src/internal/loopback.js';

const CREDENTIAL = 'sdk-test_credential-' + 'x'.repeat(32);
const BOOT = 'core-boot-a';
const PID = 4321;
const BOT = 'local_sdk_fixture';

function identity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    coreOnly: true,
    coreBotId: BOT,
    bootInstanceId: BOOT,
    pid: PID,
    processStart: 'linux-boot:birth-a',
    protocolVersion: NATIVE_GATEWAY_PROTOCOL_VERSION,
    capabilities: [...NATIVE_GATEWAY_CAPABILITIES],
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  verified: boolean;
  body: string;
  remotePort: number | undefined;
}
interface Reply { status?: number; body?: unknown; raw?: string; unsigned?: boolean }
type Handler = (call: Call) => Reply | Promise<Reply>;

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function serve(
  handler: Handler,
  options: { signResponses?: boolean; port?: number } = {},
): Promise<{ url: string; port: number; calls: Call[] }> {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const port = (server.address() as { port: number }).port;
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    const ts = req.headers['x-botmux-cli-ts'];
    const nonce = req.headers['x-botmux-cli-nonce'];
    const sig = req.headers['x-botmux-cli-auth'];
    const verified = typeof ts === 'string' && typeof nonce === 'string' && typeof sig === 'string'
      && verifyHmac(CREDENTIAL, { ts, nonce, sig }, req.socket.remoteAddress ?? '',
        cliAuthBind(method, new URL(path, 'http://127.0.0.1').pathname, port)).ok;
    const call: Call = { method, path, headers: req.headers, verified, body: Buffer.concat(chunks).toString('utf8'), remotePort: req.socket.remotePort };
    calls.push(call);
    const reply = await handler(call);
    const status = reply.status ?? 200;
    const raw = reply.raw ?? JSON.stringify(reply.body ?? { ok: true });
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    if (options.signResponses !== false && !reply.unsigned && typeof ts === 'string' && typeof nonce === 'string') {
      res.setHeader(NATIVE_GATEWAY_CORE_PROOF_HEADER, signNativeGatewayCoreProof(CREDENTIAL, {
        ts, nonce, method, path: new URL(path, 'http://127.0.0.1').pathname, port, body: Buffer.from(raw),
      }));
    }
    res.end(raw);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, port, calls };
}

async function closeServed(core: { port: number }): Promise<void> {
  const index = servers.findIndex(server => (server.address() as { port: number } | null)?.port === core.port);
  const server = servers[index];
  expect(server).toBeDefined();
  servers.splice(index, 1);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function client(url: string): NativeGatewayCoreClient {
  return new NativeGatewayCoreClient({ url, credential: CREDENTIAL, expectedPid: PID, expectedBotId: BOT, timeoutMs: 2_000 });
}

const trigger: TriggerRequest = {
  source: { type: 'webhook', connectorId: 'sdk-test' },
  target: { kind: 'turn', sessionId: 'session' },
  envelope: { format: 'json', sourceName: 'sdk-test', trusted: false },
};

describe('NativeGatewayCoreClient', () => {
  it('interoperates with the Core HMAC verifier and pins every post-proof request to its boot', async () => {
    const core = await serve(call => {
      if (call.path === '/api/core/source-identity') return { body: identity() };
      if (call.path === '/api/trigger') return { body: { ok: true, triggerId: 'turn' } };
      if (call.path.includes('/trigger-result')) return { body: { ok: true, state: 'completed' } };
      return { body: { ok: true } };
    });
    const sdk = client(core.url);
    await expect(sdk.prove()).resolves.toMatchObject({ bootInstanceId: BOOT, pid: PID });
    await sdk.sourceIdentity();
    await sdk.trigger(trigger);
    await sdk.result('session with spaces', 'turn/one');
    await sdk.interrupt('session with spaces', 'turn/one');

    expect(core.calls).toHaveLength(5);
    expect(core.calls.every(call => call.verified)).toBe(true);
    expect(core.calls.every(call => typeof call.remotePort === 'number' && call.remotePort > 0)).toBe(true);
    expect(new Set(core.calls.map(call => call.remotePort)).size).toBe(1);
    expect(core.calls[0].headers[EXPECTED_CORE_BOOT_HEADER]).toBeUndefined();
    for (const call of core.calls.slice(1)) {
      expect(call.headers[EXPECTED_CORE_BOOT_HEADER]).toBe(BOOT);
    }
    expect(core.calls[3].path).toBe('/api/sessions/session%20with%20spaces/trigger-result?triggerId=turn%2Fone');
    expect(core.calls[4].path).toBe('/api/sessions/session%20with%20spaces/turns/turn%2Fone/interrupt');
    expect(JSON.parse(core.calls[2].body)).toEqual(trigger);
  });

  it('rejects an unsigned rogue core proof and never sends the trigger', async () => {
    const rogue = await serve(() => ({ body: identity() }), { signResponses: false });
    const sdk = client(rogue.url);
    await expect(sdk.prove()).rejects.toThrow('native_gateway_core_proof_invalid');
    await expect(sdk.trigger(trigger)).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    expect(rogue.calls).toHaveLength(1);
    expect(rogue.calls[0].body).not.toContain('CONFIDENTIAL');
  });

  it('rejects unsigned business responses and clears the authenticated boot', async () => {
    const core = await serve(call => call.path === '/api/core/source-identity'
      ? { body: identity() }
      : { body: { ok: true, state: 'completed' }, unsigned: true });
    const sdk = client(core.url);
    await sdk.prove();
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ code: 'native_gateway_core_proof_invalid' });
    await expect(sdk.trigger(trigger)).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    expect(core.calls).toHaveLength(2);
  });

  it('withholds the body when the transport assigns a different socket', async () => {
    const core = await serve(() => ({ body: { ok: true } }));
    const agent = new Agent({ keepAlive: true });
    const expectedSocket = new Socket();
    await expect(fetch(`${core.url}/listener-check`)).resolves.toMatchObject({ status: 200 });
    try {
      await expect(directLoopbackRequest({
        port: core.port, path: '/transport-gate', method: 'POST', headers: {},
        body: 'CONFIDENTIAL-TRANSPORT-MARKER', timeoutMs: 2_000, maxResponseBytes: 1024,
        agent, expectedSocket,
      })).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
      expect(core.calls.length).toBeGreaterThan(0);
      expect(core.calls.every(call => !call.body.includes('CONFIDENTIAL-TRANSPORT-MARKER'))).toBe(true);
    } finally {
      agent.destroy();
      expectedSocket.destroy();
    }
  });

  it('does not disclose a trigger body after close/rebind and requires explicit re-proof', async () => {
    const original = await serve(call => call.path === '/api/core/source-identity'
      ? { body: identity() }
      : { body: { ok: true, triggerId: 'turn' } });
    const sdk = client(original.url);
    await sdk.prove();
    await closeServed(original);

    const rogue = await serve(() => ({ body: { ok: true, state: 'completed' } }), {
      port: original.port, signResponses: false,
    });
    // Prove the replacement is actually listening before exercising the client.
    await expect(fetch(`${rogue.url}/listener-check`)).resolves.toMatchObject({ status: 200 });
    const confidential = { ...trigger, instruction: 'CONFIDENTIAL-REBIND-MARKER' };
    await expect(sdk.trigger(confidential)).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    expect(rogue.calls.length).toBeGreaterThan(0);
    expect(rogue.calls.every(call => !call.body.includes('CONFIDENTIAL-REBIND-MARKER'))).toBe(true);
    await closeServed(rogue);

    const replacement = await serve(call => call.path === '/api/core/source-identity'
      ? { body: identity() }
      : { body: { ok: true, triggerId: 'turn' } }, { port: original.port });
    await expect(sdk.prove()).resolves.toMatchObject({ bootInstanceId: BOOT });
    await expect(sdk.trigger(confidential)).resolves.toMatchObject({ ok: true, triggerId: 'turn' });
    expect(replacement.calls.at(-1)?.body).toContain('CONFIDENTIAL-REBIND-MARKER');
    expect(new Set(replacement.calls.map(call => call.remotePort)).size).toBe(1);
  });

  it('requires proof before sourceIdentity or turn operations without emitting a request', async () => {
    const core = await serve(() => ({ body: identity() }));
    const sdk = client(core.url);
    for (const operation of [
      () => sdk.sourceIdentity(),
      () => sdk.trigger(trigger),
      () => sdk.result('session', 'turn'),
      () => sdk.interrupt('session', 'turn'),
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    }
    expect(core.calls).toHaveLength(0);
  });

  it('rejects a changed boot when re-reading identity after proof', async () => {
    let boot = BOOT;
    const core = await serve(() => ({ body: identity({ bootInstanceId: boot }) }));
    const sdk = client(core.url);
    await sdk.prove();
    boot = 'another-core-boot';
    await expect(sdk.sourceIdentity()).rejects.toBeInstanceOf(NativeGatewayCoreIdentityError);
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    expect(core.calls).toHaveLength(2);
  });

  it('clears a previous boot when re-proof fails', async () => {
    let proofCount = 0;
    const core = await serve(() => {
      proofCount += 1;
      return proofCount === 1 ? { body: identity() } : { status: 503, body: { ok: false } };
    });
    const sdk = client(core.url);
    await sdk.prove();
    await expect(sdk.prove()).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    expect(core.calls).toHaveLength(2);
  });

  it('bounds response size, total request time and caller-controlled abort', async () => {
    const oversized = await serve(() => ({ raw: 'x'.repeat(1024 * 1024 + 1) }));
    await expect(client(oversized.url).prove()).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);

    const hanging = await serve(() => new Promise<Reply>(() => {}));
    const timed = new NativeGatewayCoreClient({
      url: hanging.url, credential: CREDENTIAL, expectedPid: PID, expectedBotId: BOT, timeoutMs: 5,
    });
    await expect(timed.prove()).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
    const controller = new AbortController();
    const aborted = new NativeGatewayCoreClient({
      url: hanging.url, credential: CREDENTIAL, expectedPid: PID, expectedBotId: BOT,
      timeoutMs: 10_000, signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);
    await expect(aborted.prove()).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
  });

  it('rejects non-loopback, non-root, unauthenticated or incorrectly bound endpoints', () => {
    const invalidUrls = [
      'http://localhost:19222', 'http://[::1]:19222', 'http://192.0.2.1:19222',
      'https://127.0.0.1:19222', 'http://127.0.0.1:19222/path',
      'http://127.0.0.1:19222/?x=1', 'http://user@127.0.0.1:19222',
      'http://127.0.0.1', 'not-a-url',
    ];
    for (const url of invalidUrls) expect(() => client(url)).toThrow('invalid_native_gateway_core_binding');
    for (const credential of ['', 'x'.repeat(42), 'x'.repeat(257), 'x'.repeat(43) + '=', 'x'.repeat(42) + '+']) {
      expect(() => new NativeGatewayCoreClient({
        url: 'http://127.0.0.1:19222', credential, expectedPid: PID, expectedBotId: BOT,
      })).toThrow('invalid_native_gateway_core_binding');
    }
    expect(() => new NativeGatewayCoreClient({
      url: 'http://127.0.0.1:19222', credential: CREDENTIAL, expectedPid: PID + 1.5, expectedBotId: BOT,
    })).toThrow('invalid_native_gateway_core_binding');
  });

  it('rejects structurally invalid business JSON and invalidates the boot', async () => {
    for (const reply of [{}, { ok: 'yes' }, { ok: true }, { ok: true, state: 'unknown' }]) {
      const core = await serve(call => call.path === '/api/core/source-identity' ? { body: identity() } : { body: reply });
      const sdk = client(core.url);
      await sdk.prove();
      await expect(sdk.result('session', 'turn')).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
      await expect(sdk.trigger(trigger)).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    }
    const core = await serve(call => call.path === '/api/core/source-identity' ? { body: identity() } : { body: {} });
    const sdk = client(core.url);
    await sdk.prove();
    await expect(sdk.trigger(trigger)).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
  });

  it('queues concurrent business operations on the one authenticated socket', async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const core = await serve(async call => {
      if (call.path === '/api/core/source-identity') return { body: identity() };
      if (call.path === '/api/trigger') await gate;
      if (call.path.includes('/trigger-result')) return { body: { ok: true, state: 'running' } };
      return { body: { ok: true, triggerId: 'turn' } };
    });
    const sdk = client(core.url);
    await sdk.prove();
    const operations = Promise.all([
      sdk.trigger(trigger),
      sdk.result('session', 'turn'),
      sdk.interrupt('session', 'turn'),
    ]);
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await operations;
    expect(core.calls).toHaveLength(4);
    expect(new Set(core.calls.map(call => call.remotePort)).size).toBe(1);
  });

  it('maps definitive 4xx separately from retryable/network/unconfirmed failures without exposing the credential', async () => {
    let reply: Reply = { body: identity() };
    const core = await serve(() => reply);
    const sdk = client(core.url);
    await sdk.prove();
    for (const status of [400, 401, 404]) {
      reply = { status, body: { ok: false } };
      const error = await sdk.result('session', 'turn').catch(error => error);
      expect(error).toBeInstanceOf(NativeGatewayCoreRejectedError);
      expect(error).toMatchObject({ status, code: 'native_gateway_core_request_rejected' });
      expect(inspect(error)).not.toContain(CREDENTIAL);
    }
    reply = { status: 409, body: { ok: false, error: 'core_boot_changed' } };
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ status: 409 });
    await expect(sdk.result('session', 'turn')).rejects.toMatchObject({ code: 'native_gateway_core_proof_required' });
    reply = { body: identity() };
    await sdk.prove();
    for (const status of [408, 429, 500, 502, 503]) {
      reply = { status, body: { ok: false } };
      await expect(sdk.result('session', 'turn')).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
    }
    reply = { raw: 'not-json' };
    await expect(sdk.result('session', 'turn')).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
    expect(inspect(sdk)).not.toContain(CREDENTIAL);

    const network = client(core.url);
    const index = servers.findIndex(server => (server.address() as { port: number } | null)?.port === core.port);
    const server = servers[index];
    expect(server).toBeDefined();
    servers.splice(index, 1);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await expect(network.prove()).rejects.toBeInstanceOf(NativeGatewayCoreUnavailableError);
  });
});

describe('sourceIdentity parsing', () => {
  it.each([
    ['ok', { ok: false }],
    ['coreOnly', { coreOnly: false }],
    ['pid', { pid: PID + 1 }],
    ['botId', { coreBotId: 'another-bot' }],
    ['boot', { bootInstanceId: '' }],
    ['processStart', { processStart: undefined }],
    ['protocolVersion', { protocolVersion: 2 }],
    ['unknown capability', { capabilities: [...NATIVE_GATEWAY_CAPABILITIES, 'future-admin'] }],
    ['missing client capability', { capabilities: ['source-identity'] }],
    ['duplicate capability', { capabilities: [...NATIVE_GATEWAY_CAPABILITIES, 'trigger'] }],
    ['malformed terminal', { terminal: { sessionId: 's', workerPid: 0, proxyPort: 1 } }],
  ])('rejects a malformed or mismatched %s', (_name, override) => {
    expect(() => parseNativeGatewaySourceIdentity(identity(override), { expectedPid: PID, expectedBotId: BOT }))
      .toThrow('native_gateway_core_identity_mismatch');
  });

  it('returns the existing source identity shape, including an optional live terminal', () => {
    const terminal = { sessionId: 's', workerPid: 555, workerProcessStart: undefined, proxyPort: 8080 };
    const parsed: NativeGatewaySourceIdentity = parseNativeGatewaySourceIdentity(identity({ terminal }), {
      expectedPid: PID, expectedBotId: BOT,
    });
    expect(parsed.terminal).toEqual(terminal);
    expect(parsed.capabilities).toEqual(NATIVE_GATEWAY_CAPABILITIES);
  });
});
