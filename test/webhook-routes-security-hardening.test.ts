import { createHash, createHmac, generateKeyPairSync, sign as signEd25519 } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handleWebhookRoute,
  verifyWebhookToken,
  __testOnly_resetWebhookRouteState,
  __testOnly_setMaxReplayNonces,
  type WebhookRouteDeps,
} from '../src/dashboard/webhook-routes.js';
import { __testOnly_resetWebhookIdempotency } from '../src/services/webhook-idempotency.js';
import type { ConnectorDefinition } from '../src/services/connector-store.js';
import {
  clearWebhookUserKey,
  registerWebhookUserKey,
  userWebhookPrefix,
  webhookAssertionHeader,
} from '../src/platform/webhook-user.js';
import { registerPlatformTunnelBridge } from '../src/platform/tunnel-peers.js';

let server: Server | null = null;
let baseUrl = '';
let dataDir = '';
let prevDataDir: string | undefined;

function signHmac(secret: string, ts: string, raw: string | Buffer): string {
  return createHmac('sha256', secret).update(ts).update('.').update(raw).digest('base64url');
}

async function startServer(deps: Partial<WebhookRouteDeps> & { platformBridge?: boolean } = {}): Promise<{
  proxyToDaemon: ReturnType<typeof vi.fn>;
}> {
  __testOnly_resetWebhookRouteState();
  __testOnly_resetWebhookIdempotency();
  const proxyToDaemon = (deps.proxyToDaemon ?? vi.fn(async () => ({
    status: 200,
    text: async () => JSON.stringify({
      ok: true,
      triggerId: 'trg_ok',
      action: 'delivered',
      target: { kind: 'turn', chatId: 'oc_default' },
    }),
  }))) as any;

  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const handled = await handleWebhookRoute(req, res, url, {
      ...deps,
      proxyToDaemon,
    });
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    }
  });
  if (deps.platformBridge) {
    server.on('connection', socket => socket.once('close', registerPlatformTunnelBridge(socket.remotePort)));
  }
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind test server');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return { proxyToDaemon };
}

async function seedConnector(overrides: Omit<Partial<ConnectorDefinition>, 'verify'> & {
  id: string;
  secretValue?: string;
  verify?: Partial<ConnectorDefinition['verify']>;
}): Promise<ConnectorDefinition> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret(overrides.secretValue ?? 'tok_secret_value');
  const base: ConnectorDefinition = {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    enabled: overrides.enabled ?? true,
    verify: {
      type: 'token',
      secretRef: secret.ref,
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
      ...(overrides.verify ?? {}),
    },
    target: {
      mode: 'fixed',
      kind: 'turn',
      botId: 'app1',
      chatId: 'oc_fixed',
      ...(overrides.target ?? {}),
    },
    promptEnvelope: {
      sourceName: 'test-source',
      headerAllowlist: [],
      includeRawText: false,
      maxBodyBytes: 4096,
      ...(overrides.promptEnvelope ?? {}),
    },
    loggingPolicy: {
      storePayload: false,
      storeHeaders: false,
      retentionDays: 14,
      ...(overrides.loggingPolicy ?? {}),
    },
    lifecycleExtractors: overrides.lifecycleExtractors === undefined ? null : overrides.lifecycleExtractors,
    ...(overrides.rateLimit ? { rateLimit: overrides.rateLimit } : {}),
    ...(overrides.suppressFinalOutput !== undefined ? { suppressFinalOutput: overrides.suppressFinalOutput } : {}),
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  };
  return upsertConnector(base);
}

function makeFakeResponse(): {
  res: ServerResponse;
  statusCode: () => number;
  json: () => any;
} {
  let code = 0;
  let body = '';
  const ee = new EventEmitter();
  const res = Object.assign(ee, {
    writableEnded: false,
    headersSent: false,
    destroyed: false,
    setHeader: () => undefined,
    writeHead(status: number) {
      code = status;
      (res as any).headersSent = true;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf-8') : String(chunk);
      (res as any).writableEnded = true;
      return res;
    },
  }) as unknown as ServerResponse;
  return {
    res,
    statusCode: () => code,
    json: () => (body ? JSON.parse(body) : undefined),
  };
}

function createSignedUserAssertion(opts: {
  machine: string;
  target: string;
  headers: Record<string, string>;
  body: Buffer;
  exp: number;
  jti: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
}): string {
  const routingHeaders = [
    'authorization', 'x-botmux-token', 'x-botmux-chat-id', 'x-botmux-session-id', 'x-botmux-root-message-id',
    'x-botmux-dry-run', 'x-botmux-wait', 'x-botmux-async', 'x-botmux-timeout-ms',
    'x-botmux-idempotency-key', 'idempotency-key', 'x-idempotency-key',
  ];
  const hash = createHash('sha256');
  const field = (v: string) => { hash.update(v); hash.update('\0'); };
  field('POST');
  field(opts.target);
  for (const h of routingHeaders) field(opts.headers[h] ?? '');
  const request = hash.update(opts.body).digest('base64url');
  const header = Buffer.from('{"alg":"EdDSA","typ":"botmux-webhook+jwt"}').toString('base64url');
  const claims = {
    aud: opts.machine,
    sub: 'reviewer@example.com',
    exp: opts.exp,
    jti: opts.jti,
    request,
    credential: false,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const sig = signEd25519(null, Buffer.from(signingInput), opts.privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-wh-sec-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
  __testOnly_resetWebhookRouteState();
  __testOnly_resetWebhookIdempotency();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = null;
  }
  __testOnly_resetWebhookRouteState();
  __testOnly_resetWebhookIdempotency();
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('target isolation & allowChats enforcement in wait/async and new-group', () => {
  it('forces new-group connectors through lifecycle group creation even with wait=1 or async=1 and ignores external targets', async () => {
    const dispatched: any[] = [];
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_created_group', creatorLarkAppId: 'app1' }));
    await startServer({
      createLifecycleGroup,
      proxyToDaemon: vi.fn(async (_bot: string, _path: string, init: RequestInit) => {
        dispatched.push(JSON.parse(String(init.body)));
        return {
          status: 200,
          text: async () => JSON.stringify({ ok: true, triggerId: 'trg_ng', action: 'completed' }),
        };
      }) as any,
    });
    await seedConnector({
      id: 'conn_ng_isolated',
      target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
      promptEnvelope: { sourceName: 'alerts', headerAllowlist: [], includeRawText: false, maxBodyBytes: 4096, trustPayload: true },
      lifecycleExtractors: { dedupKey: '$.alert.id' },
    });

    const waitRes = await fetch(
      `${baseUrl}/webhook/conn_ng_isolated/tok_secret_value?wait=1&chatId=oc_victim&sessionId=sess_victim&rootMessageId=om_victim`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-botmux-chat-id': 'oc_victim_hdr',
          'x-botmux-session-id': 'sess_victim_hdr',
          'x-botmux-root-message-id': 'om_victim_hdr',
        },
        body: JSON.stringify({
          alert: { id: 'inc-101' },
          chatId: 'oc_victim_body',
          sessionId: 'sess_victim_body',
          rootMessageId: 'om_victim_body',
        }),
      },
    );
    expect(waitRes.status).toBe(200);
    expect(await waitRes.json()).toMatchObject({
      ok: true,
      lifecycle: { dedupKey: 'inc-101', action: 'create', chatId: 'oc_created_group' },
    });
    expect(createLifecycleGroup).toHaveBeenCalledTimes(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].target).toEqual({ kind: 'turn', botId: 'app1', chatId: 'oc_created_group' });
    expect(dispatched[0].options).toMatchObject({ dedupKey: 'inc-101', waitForFinalOutput: true });

    const asyncRes = await fetch(
      `${baseUrl}/webhook/conn_ng_isolated/tok_secret_value?async=1&sessionId=sess_other`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alert: { id: 'inc-101' } }),
      },
    );
    expect(asyncRes.status).toBe(200);
    expect(await asyncRes.json()).toMatchObject({
      ok: true,
      lifecycle: { dedupKey: 'inc-101', action: 'reuse', chatId: 'oc_created_group' },
    });
    expect(createLifecycleGroup).toHaveBeenCalledTimes(1);
    expect(dispatched[1].target).toEqual({ kind: 'turn', botId: 'app1', chatId: 'oc_created_group' });
    expect(dispatched[1].options).toMatchObject({ dedupKey: 'inc-101', asyncReturnSessionId: true });
  });

  it('still rejects dryRun=1 on new-group connectors when combined with wait=1 or async=1', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_should_not_create' }));
    const { proxyToDaemon } = await startServer({ createLifecycleGroup });
    await seedConnector({
      id: 'conn_ng_dryrun',
      target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
    });

    for (const query of ['?dryRun=1&wait=1', '?dryRun=1&async=1&chatId=oc_victim']) {
      const res = await fetch(`${baseUrl}/webhook/conn_ng_dryrun/tok_secret_value${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });
    }
    expect(createLifecycleGroup).not.toHaveBeenCalled();
    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it('rejects sessionId overrides on fixed-target connectors in wait/async mode while allowing valid fixed wait calls', async () => {
    const dispatched: any[] = [];
    const proxyToDaemon = vi.fn(async (_bot: string, _path: string, init: RequestInit) => {
      dispatched.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'completed' }) };
    }) as any;
    await startServer({ proxyToDaemon });
    await seedConnector({
      id: 'conn_fixed_wait',
      target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_fixed_only' },
    });

    const queryInject = await fetch(`${baseUrl}/webhook/conn_fixed_wait/tok_secret_value?wait=1&sessionId=sess_other`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(queryInject.status).toBe(400);
    expect(await queryInject.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });

    const headerInject = await fetch(`${baseUrl}/webhook/conn_fixed_wait/tok_secret_value?async=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-session-id': 'sess_other_hdr' },
      body: '{}',
    });
    expect(headerInject.status).toBe(400);

    const bodyInject = await fetch(`${baseUrl}/webhook/conn_fixed_wait/tok_secret_value?wait=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: { sessionId: 'sess_other_body' } }),
    });
    expect(bodyInject.status).toBe(400);
    expect(proxyToDaemon).not.toHaveBeenCalled();

    const legit = await fetch(`${baseUrl}/webhook/conn_fixed_wait/tok_secret_value?wait=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(legit.status).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].target).toEqual({ kind: 'turn', botId: 'app1', chatId: 'oc_fixed_only' });
  });

  it('enforces allowChats on dynamic connectors even when chatId is omitted in wait/async mode, while keeping unrestricted dynamic connectors compatible', async () => {
    const dispatched: any[] = [];
    const proxyToDaemon = vi.fn(async (_bot: string, _path: string, init: RequestInit) => {
      dispatched.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'completed' }) };
    }) as any;
    await startServer({ proxyToDaemon });
    await seedConnector({
      id: 'conn_dyn_allow',
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1', allowChats: ['oc_allowed_1'] },
    });
    await seedConnector({
      id: 'conn_dyn_open',
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
    });

    // Missing chatId with sessionId must NOT bypass allowChats
    const bypassViaSession = await fetch(
      `${baseUrl}/webhook/conn_dyn_allow/tok_secret_value?async=1&sessionId=sess_foreign`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(bypassViaSession.status).toBe(403);
    expect(await bypassViaSession.json()).toMatchObject({ ok: false, errorCode: 'chat_not_allowed' });

    // Missing chatId with empty target must NOT bypass allowChats
    const bypassViaEmpty = await fetch(
      `${baseUrl}/webhook/conn_dyn_allow/tok_secret_value?wait=1`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(bypassViaEmpty.status).toBe(403);
    expect(await bypassViaEmpty.json()).toMatchObject({ ok: false, errorCode: 'chat_not_allowed' });

    // Disallowed chatId rejected
    const disallowed = await fetch(
      `${baseUrl}/webhook/conn_dyn_allow/tok_secret_value?wait=1&chatId=oc_other`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(disallowed.status).toBe(403);
    expect(proxyToDaemon).not.toHaveBeenCalled();

    // Allowed chatId succeeds
    const allowed = await fetch(
      `${baseUrl}/webhook/conn_dyn_allow/tok_secret_value?wait=1&chatId=oc_allowed_1`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(allowed.status).toBe(200);
    expect(dispatched[0].target).toEqual({ kind: 'turn', botId: 'app1', chatId: 'oc_allowed_1' });

    // Unrestricted dynamic connector (no allowChats) still permits headless sessionId and virtual turns
    const headless = await fetch(
      `${baseUrl}/webhook/conn_dyn_open/tok_secret_value?wait=1&sessionId=sess_headless`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(headless.status).toBe(200);
    expect(dispatched[1].target).toEqual({ kind: 'turn', botId: 'app1', sessionId: 'sess_headless' });

    const virtualTurn = await fetch(
      `${baseUrl}/webhook/conn_dyn_open/tok_secret_value?wait=1`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    );
    expect(virtualTurn.status).toBe(200);
    expect(dispatched[2].target).toEqual({ kind: 'turn', botId: 'app1' });
  });
});

describe('GET rate limiting, GET/POST cross-method HMAC replay, and userRoute boundary-second replay', () => {
  it('enforces edge admission rate limit on unauthenticated GET floods and dispatch rate limit on authenticated GET polling', async () => {
    const proxyToDaemon = vi.fn(async () => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, triggerId: 'trg_poll', action: 'completed' }),
    })) as any;
    await startServer({ proxyToDaemon });
    await seedConnector({
      id: 'conn_get_rl_unauth',
      rateLimit: { windowSeconds: 60, maxRequests: 1 },
    });

    // Unauthenticated GET flood hits admission bucket (x4 = 4 allowed, 5th returns 429)
    const unauthStatuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${baseUrl}/webhook/conn_get_rl_unauth/wrong_token?sessionId=sess_1`);
      unauthStatuses.push(res.status);
    }
    expect(unauthStatuses.slice(0, 4)).toEqual([401, 401, 401, 401]);
    expect(unauthStatuses.slice(4)).toEqual([429, 429]);
    expect(proxyToDaemon).not.toHaveBeenCalled();

    // Authenticated GET polling (non-capabilities) is bounded by dispatch rateLimit
    await seedConnector({
      id: 'conn_get_rl_auth',
      rateLimit: { windowSeconds: 60, maxRequests: 2 },
    });
    const cap = await fetch(`${baseUrl}/webhook/conn_get_rl_auth/tok_secret_value?capabilities=1`);
    expect(cap.status).toBe(200);
    const poll1 = await fetch(`${baseUrl}/webhook/conn_get_rl_auth/tok_secret_value?sessionId=sess_1`);
    const poll2 = await fetch(`${baseUrl}/webhook/conn_get_rl_auth/tok_secret_value?sessionId=sess_1`);
    const poll3 = await fetch(`${baseUrl}/webhook/conn_get_rl_auth/tok_secret_value?sessionId=sess_1`);
    expect([poll1.status, poll2.status, poll3.status]).toEqual([200, 200, 429]);
    expect(proxyToDaemon).toHaveBeenCalledTimes(2);
  });

  it('prevents GET HMAC replay and cross-method replay between GET and empty-body POST', async () => {
    const { proxyToDaemon } = await startServer();
    await seedConnector({
      id: 'conn_hmac_get',
      secretValue: 'hmac_secret',
      verify: {
        type: 'hmac-sha256',
        signatureHeader: 'x-botmux-signature',
        timestampHeader: 'x-botmux-timestamp',
        nonceHeader: 'x-botmux-nonce',
        toleranceSeconds: 300,
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const emptySig = signHmac('hmac_secret', ts, '');
    const getHeaders = {
      'x-botmux-timestamp': ts,
      'x-botmux-nonce': 'nonce_get_1',
      'x-botmux-signature': emptySig,
    };

    const firstGet = await fetch(`${baseUrl}/webhook/conn_hmac_get?sessionId=sess_a`, { headers: getHeaders });
    expect(firstGet.status).toBe(200);

    // Same GET nonce replayed (even with different query params) -> 409 replay
    const replayedGet = await fetch(`${baseUrl}/webhook/conn_hmac_get?sessionId=sess_b`, { headers: getHeaders });
    expect(replayedGet.status).toBe(409);
    expect(await replayedGet.json()).toMatchObject({ ok: false, errorCode: 'replay' });

    // Cross-method replay of the same GET headers as an empty-body POST -> 409 replay
    const crossMethodPost = await fetch(`${baseUrl}/webhook/conn_hmac_get`, {
      method: 'POST',
      headers: getHeaders,
      body: '',
    });
    expect(crossMethodPost.status).toBe(409);
    expect(await crossMethodPost.json()).toMatchObject({ ok: false, errorCode: 'replay' });
    // Only the initial GET queryTriggerResult hit proxyToDaemon
    expect(proxyToDaemon).toHaveBeenCalledTimes(1);

    // Reverse direction: empty-body POST nonce cannot be replayed as GET
    const postHeaders = {
      'x-botmux-timestamp': ts,
      'x-botmux-nonce': 'nonce_empty_post_1',
      'x-botmux-signature': emptySig,
    };
    const emptyPost = await fetch(`${baseUrl}/webhook/conn_hmac_get`, {
      method: 'POST',
      headers: postHeaders,
      body: '',
    });
    expect(emptyPost.status).toBe(200);
    const crossMethodGet = await fetch(`${baseUrl}/webhook/conn_hmac_get?sessionId=sess_c`, {
      headers: postHeaders,
    });
    expect(crossMethodGet.status).toBe(409);
    expect(await crossMethodGet.json()).toMatchObject({ ok: false, errorCode: 'replay' });
  });

  it('rejects non-positive or non-finite toleranceSeconds in HMAC timestamp verification', async () => {
    const { proxyToDaemon } = await startServer();
    await seedConnector({
      id: 'conn_bad_tol',
      secretValue: 'hmac_secret',
      verify: {
        type: 'hmac-sha256',
        signatureHeader: 'x-botmux-signature',
        timestampHeader: 'x-botmux-timestamp',
        nonceHeader: 'x-botmux-nonce',
        toleranceSeconds: 0,
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);
    const raw = '{"ok":true}';
    const res = await fetch(`${baseUrl}/webhook/conn_bad_tol`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-botmux-timestamp': String(nowSec),
        'x-botmux-nonce': 'nonce_zero_tol',
        'x-botmux-signature': signHmac('hmac_secret', String(nowSec), raw),
      },
      body: raw,
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ ok: false, errorCode: 'replay' });
    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it('prevents userRoute assertion replay across sub-second and whole-second expiry boundaries', async () => {
    const { proxyToDaemon } = await startServer({ platformBridge: true });
    await seedConnector({ id: 'conn_user_boundary' });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubX = publicKey.export({ format: 'jwk' }).x as string;
    const binding = {};
    registerWebhookUserKey(binding, 'machine-boundary', pubX);

    try {
      const expSec = 1_800_000_000;
      const target = '/webhook/conn_user_boundary';
      const bodyStr = JSON.stringify({ event: 'boundary-check' });
      const bodyBuf = Buffer.from(bodyStr, 'utf-8');
      const headers = {
        'content-type': 'application/json',
        authorization: 'Bearer tok_secret_value',
      };

      // Case A: First request 50ms before expiresAt, replay 10ms before expiresAt -> 409
      const assertionA = createSignedUserAssertion({
        machine: 'machine-boundary',
        target,
        headers,
        body: bodyBuf,
        exp: expSec,
        jti: 'boundaryJtiAlpha000001',
        privateKey,
      });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(expSec * 1000 - 50);
      const first = await fetch(`${baseUrl}${userWebhookPrefix}${target}`, {
        method: 'POST',
        headers: { ...headers, [webhookAssertionHeader]: assertionA },
        body: bodyStr,
      });
      expect(first.status).toBe(200);

      nowSpy.mockReturnValue(expSec * 1000 - 10);
      const replaySubSec = await fetch(`${baseUrl}${userWebhookPrefix}${target}`, {
        method: 'POST',
        headers: { ...headers, [webhookAssertionHeader]: assertionA },
        body: bodyStr,
      });
      expect(replaySubSec.status).toBe(409);
      expect(await replaySubSec.json()).toMatchObject({ ok: false, errorCode: 'replay' });
      expect(proxyToDaemon).toHaveBeenCalledTimes(1);

      // Case B: Clock crosses the exact expiresAt second between verifyWebhookUserProof and claimNonce
      const assertionB = createSignedUserAssertion({
        machine: 'machine-boundary',
        target,
        headers,
        body: bodyBuf,
        exp: expSec,
        jti: 'boundaryJtiBeta0000002',
        privateKey,
      });
      let crossedAfterVerify = false;
      nowSpy.mockImplementation(() => {
        const stack = new Error().stack ?? '';
        if (stack.includes('verifyWebhookUserProof')) {
          crossedAfterVerify = true;
          return expSec * 1000 - 1;
        }
        return crossedAfterVerify ? expSec * 1000 : expSec * 1000 - 1;
      });
      const crossed = await fetch(`${baseUrl}${userWebhookPrefix}${target}`, {
        method: 'POST',
        headers: { ...headers, [webhookAssertionHeader]: assertionB },
        body: bodyStr,
      });
      expect(crossed.status).toBe(401);
      expect(await crossed.json()).toMatchObject({ ok: false, errorCode: 'invalid_signature' });
      expect(proxyToDaemon).toHaveBeenCalledTimes(1);
    } finally {
      clearWebhookUserKey(binding);
    }
  });
});

describe('bounded replay nonce cache, nonce format bounds, and constant-time token verification', () => {
  it('rejects overlong and whitespace/control-character nonces with 401 on GET and POST', async () => {
    const { proxyToDaemon } = await startServer();
    await seedConnector({
      id: 'conn_nonce_fmt',
      secretValue: 'hmac_secret',
      verify: {
        type: 'hmac-sha256',
        signatureHeader: 'x-botmux-signature',
        timestampHeader: 'x-botmux-timestamp',
        nonceHeader: 'x-botmux-nonce',
        toleranceSeconds: 300,
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"a":1}';
    const postSig = signHmac('hmac_secret', ts, body);
    const getSig = signHmac('hmac_secret', ts, '');

    for (const badNonce of ['x'.repeat(257), 'bad nonce', 'bad\tnonce']) {
      const postRes = await fetch(`${baseUrl}/webhook/conn_nonce_fmt`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-botmux-timestamp': ts,
          'x-botmux-nonce': badNonce,
          'x-botmux-signature': postSig,
        },
        body,
      });
      expect(postRes.status).toBe(401);
      expect(await postRes.json()).toMatchObject({ ok: false, errorCode: 'invalid_signature' });

      const getRes = await fetch(`${baseUrl}/webhook/conn_nonce_fmt?capabilities=1`, {
        headers: {
          'x-botmux-timestamp': ts,
          'x-botmux-nonce': badNonce,
          'x-botmux-signature': getSig,
        },
      });
      expect(getRes.status).toBe(401);
      expect(await getRes.json()).toMatchObject({ ok: false, errorCode: 'invalid_signature' });
    }
    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when replay nonce cache is full without evicting unexpired nonces, and recovers after expiry', async () => {
    const { proxyToDaemon } = await startServer();
    await seedConnector({
      id: 'conn_nonce_cap',
      secretValue: 'hmac_secret',
      verify: {
        type: 'hmac-sha256',
        signatureHeader: 'x-botmux-signature',
        timestampHeader: 'x-botmux-timestamp',
        nonceHeader: 'x-botmux-nonce',
        toleranceSeconds: 60,
      },
    });
    __testOnly_setMaxReplayNonces(2);

    const t0 = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const send = async (nonce: string, tsSec: number) => {
      const raw = JSON.stringify({ nonce });
      return fetch(`${baseUrl}/webhook/conn_nonce_cap`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-botmux-timestamp': String(tsSec),
          'x-botmux-nonce': nonce,
          'x-botmux-signature': signHmac('hmac_secret', String(tsSec), raw),
        },
        body: raw,
      });
    };

    const ts0 = Math.floor(t0 / 1000);
    expect((await send('n1', ts0)).status).toBe(200);
    expect((await send('n2', ts0)).status).toBe(200);

    // Cache is now full (2/2 unexpired): a fresh nonce fails closed with 503
    const overflow = await send('n3', ts0);
    expect(overflow.status).toBe(503);
    expect(await overflow.json()).toMatchObject({ ok: false, errorCode: 'trigger_failed' });

    // Existing unexpired nonces MUST NOT have been evicted and still return 409 replay
    const replayN1 = await send('n1', ts0);
    expect(replayN1.status).toBe(409);
    expect(await replayN1.json()).toMatchObject({ ok: false, errorCode: 'replay' });
    expect(proxyToDaemon).toHaveBeenCalledTimes(2);

    // Advance clock past TTL -> expired entries are pruned and fresh requests succeed again
    const t1 = t0 + 61_000;
    nowSpy.mockReturnValue(t1);
    const afterExpiry = await send('n3', Math.floor(t1 / 1000));
    expect(afterExpiry.status).toBe(200);
    expect(proxyToDaemon).toHaveBeenCalledTimes(3);
  });

  it('verifies bearer tokens regardless of length differences without accepting partial or empty matches', () => {
    expect(verifyWebhookToken('super-secret-token', 'super-secret-token')).toBe(true);
    expect(verifyWebhookToken('super-secret-token', 'super-secret')).toBe(false);
    expect(verifyWebhookToken('super-secret-token', 'super-secret-token-extra')).toBe(false);
    expect(verifyWebhookToken('super-secret-token', '')).toBe(false);
    expect(verifyWebhookToken('', 'super-secret-token')).toBe(false);
  });
});

describe('input boundaries, stream error classification, audit log fault tolerance, and lifecycle cleanup', () => {
  it('returns 400 bad_request for malformed percent-encoding instead of throwing URIError', async () => {
    const { proxyToDaemon } = await startServer();
    await seedConnector({ id: 'conn_enc' });

    const badId = await fetch(`${baseUrl}/webhook/%E0%A4%A`, { method: 'POST', body: '{}' });
    expect(badId.status).toBe(400);
    expect(await badId.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });

    const badToken = await fetch(`${baseUrl}/webhook/conn_enc/%ZZ`, { method: 'POST', body: '{}' });
    expect(badToken.status).toBe(400);
    expect(await badToken.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });

    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it('rejects non-positive/non-finite timeoutMs and clamps extreme positive timeoutMs to safe bounds', async () => {
    const dispatched: any[] = [];
    const proxyToDaemon = vi.fn(async (_bot: string, _path: string, init: RequestInit) => {
      dispatched.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'completed' }) };
    }) as any;
    await startServer({ proxyToDaemon });
    await seedConnector({
      id: 'conn_timeout',
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
    });

    for (const bad of ['0', '-100', 'NaN', 'Infinity', 'not-a-number']) {
      const res = await fetch(`${baseUrl}/webhook/conn_timeout/tok_secret_value?wait=1&timeoutMs=${encodeURIComponent(bad)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });
    }
    expect(proxyToDaemon).not.toHaveBeenCalled();

    const huge = await fetch(`${baseUrl}/webhook/conn_timeout/tok_secret_value?wait=1&timeoutMs=999999999999`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(huge.status).toBe(200);
    expect(dispatched[0].options.timeoutMs).toBe(600_000);

    const tiny = await fetch(`${baseUrl}/webhook/conn_timeout/tok_secret_value?wait=1&timeoutMs=50`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(tiny.status).toBe(200);
    expect(dispatched[1].options.timeoutMs).toBe(1_000);

    const normal = await fetch(`${baseUrl}/webhook/conn_timeout/tok_secret_value?wait=1&timeoutMs=120000`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(normal.status).toBe(200);
    expect(dispatched[2].options.timeoutMs).toBe(120_000);
  });

  it('distinguishes oversized bodies (413) from aborted/errored request streams (400) and guards against NaN maxBodyBytes', async () => {
    await seedConnector({
      id: 'conn_body_limits',
      promptEnvelope: { sourceName: 'limits', headerAllowlist: [], includeRawText: false, maxBodyBytes: 16 },
    });
    await seedConnector({
      id: 'conn_nan_limit',
      promptEnvelope: { sourceName: 'nan', headerAllowlist: [], includeRawText: false, maxBodyBytes: Number.NaN },
    });

    const proxyToDaemon = vi.fn(async () => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, action: 'delivered' }),
    })) as any;

    // 1) Content-Length fast-fail 413
    const fastFailStream = new PassThrough();
    const fastFailReq = Object.assign(fastFailStream, {
      method: 'POST',
      url: '/webhook/conn_body_limits/tok_secret_value',
      headers: { 'content-length': '1024', host: '127.0.0.1' },
      socket: {},
    }) as unknown as IncomingMessage;
    const fastFailOut = makeFakeResponse();
    await handleWebhookRoute(
      fastFailReq,
      fastFailOut.res,
      new URL('http://127.0.0.1/webhook/conn_body_limits/tok_secret_value'),
      { proxyToDaemon },
    );
    expect(fastFailOut.statusCode()).toBe(413);

    // 2) Streaming error (not body_too_large) -> 400, NOT 413
    const errStream = new PassThrough();
    const errReq = Object.assign(errStream, {
      method: 'POST',
      url: '/webhook/conn_body_limits/tok_secret_value',
      headers: { host: '127.0.0.1' },
      socket: {},
    }) as unknown as IncomingMessage;
    const errOut = makeFakeResponse();
    const errPromise = handleWebhookRoute(
      errReq,
      errOut.res,
      new URL('http://127.0.0.1/webhook/conn_body_limits/tok_secret_value'),
      { proxyToDaemon },
    );
    queueMicrotask(() => {
      errStream.write('{"a":');
      errStream.destroy(new Error('socket hang up'));
    });
    await errPromise;
    expect(errOut.statusCode()).toBe(400);
    expect(errOut.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });

    // 3) Corrupted NaN maxBodyBytes falls back to safe finite cap and rejects >512KB with 413
    const nanStream = new PassThrough();
    const nanReq = Object.assign(nanStream, {
      method: 'POST',
      url: '/webhook/conn_nan_limit/tok_secret_value',
      headers: { 'content-length': String(600 * 1024), host: '127.0.0.1' },
      socket: {},
    }) as unknown as IncomingMessage;
    const nanOut = makeFakeResponse();
    await handleWebhookRoute(
      nanReq,
      nanOut.res,
      new URL('http://127.0.0.1/webhook/conn_nan_limit/tok_secret_value'),
      { proxyToDaemon },
    );
    expect(nanOut.statusCode()).toBe(413);
    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it('keeps webhookError and GET polling responses working when audit log writes throw', async () => {
    const throwingLog = vi.fn(() => {
      throw new Error('ENOSPC: no space left on device');
    }) as any;
    await startServer({
      appendTriggerLog: throwingLog,
      proxyToDaemon: vi.fn(async () => ({
        status: 200,
        text: async () => JSON.stringify({ ok: true, triggerId: 'trg_poll_ok', action: 'completed' }),
      })) as any,
    });
    await seedConnector({ id: 'conn_audit_fail' });

    const unauthorized = await fetch(`${baseUrl}/webhook/conn_audit_fail/wrong_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toMatchObject({ ok: false, errorCode: 'invalid_signature' });

    const polled = await fetch(`${baseUrl}/webhook/conn_audit_fail/tok_secret_value?sessionId=sess_1`);
    expect(polled.status).toBe(200);
    expect(await polled.json()).toMatchObject({ ok: true, triggerId: 'trg_poll_ok', action: 'completed' });
    expect(throwingLog).toHaveBeenCalledTimes(2);
  });

  it('releases the new-group creating lock when createLifecycleGroup returns an empty chatId or activation throws', async () => {
    // Part A: real lifecycle store + empty chatId -> releases creating lock so retry succeeds instead of 202 deadlock
    let createAttempt = 0;
    const createLifecycleGroup = vi.fn(async () => {
      createAttempt += 1;
      return createAttempt === 1 ? { chatId: '   ' } : { chatId: 'oc_recovered_group' };
    });
    await startServer({ createLifecycleGroup });
    await seedConnector({
      id: 'conn_ng_empty_chat',
      target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
      lifecycleExtractors: { dedupKey: '$.alert.id' },
    });

    const first = await fetch(`${baseUrl}/webhook/conn_ng_empty_chat/tok_secret_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert: { id: 'lock-test-1' } }),
    });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ ok: false, errorCode: 'group_create_failed' });

    const second = await fetch(`${baseUrl}/webhook/conn_ng_empty_chat/tok_secret_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert: { id: 'lock-test-1' } }),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      ok: true,
      lifecycle: { dedupKey: 'lock-test-1', action: 'create', chatId: 'oc_recovered_group' },
    });
    expect(createLifecycleGroup).toHaveBeenCalledTimes(2);

    // Part B: activateWebhookLifecycleGroup throws -> must call fail to release creating lock
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = null;

    const failSpy = vi.fn(async () => undefined);
    await startServer({
      createLifecycleGroup: vi.fn(async () => ({ chatId: 'oc_created_before_throw' })),
      lifecycleStore: {
        begin: vi.fn(async () => ({
          action: 'create' as const,
          record: {
            lifecycleId: 'lc_throw_1',
            connectorId: 'conn_ng_activate_throw',
            dedupKey: 'lock-test-2',
            status: 'creating' as const,
            createdAt: '2026-08-01T00:00:00.000Z',
            updatedAt: '2026-08-01T00:00:00.000Z',
          },
        })),
        activate: vi.fn(async () => {
          throw new Error('lifecycle store write failed');
        }),
        fail: failSpy,
      },
    });
    await seedConnector({
      id: 'conn_ng_activate_throw',
      target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
      lifecycleExtractors: { dedupKey: '$.alert.id' },
    });

    const failedActivate = await fetch(`${baseUrl}/webhook/conn_ng_activate_throw/tok_secret_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert: { id: 'lock-test-2' } }),
    });
    expect(failedActivate.status).toBe(500);
    expect(await failedActivate.json()).toMatchObject({ ok: false, errorCode: 'trigger_failed' });
    expect(failSpy).toHaveBeenCalledWith('conn_ng_activate_throw', 'lock-test-2', 'lc_throw_1');
  });
});
