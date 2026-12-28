import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computePeerForwardTimeoutMs,
  parsePeerTriggerForwardPayload,
  createPeerNonceCache,
  createPeerTriggerForwardHandler,
  forwardTriggerToPeer,
  PEER_FORWARD_DEFAULT_SYNC_WAIT_TIMEOUT_MS,
  PEER_FORWARD_DEFAULT_TIMEOUT_MS,
  PEER_FORWARD_EXECUTED_REPLICA_HEADER,
  PEER_FORWARD_FORWARDED_HEADER,
  PEER_FORWARD_HOP_HEADER,
  PEER_FORWARD_PROTOCOL_VERSION,
  PEER_FORWARD_RESPONSE_SIG_HEADER,
  PEER_TRIGGER_PATH,
  signPeerForwardRequest,
  signPeerForwardResponse,
  type PeerTriggerForwardPayload,
} from '../src/services/durable-peer-forward.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

const SECRET = 'unit-test-peer-forward-secret-9876543210';

const servers: Server[] = [];

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errorCode: 'trigger_failed', error: 'internal error' }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, port: addr.port };
}

async function closeAllServers(): Promise<void> {
  while (servers.length > 0) {
    const s = servers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
}

afterEach(async () => {
  await closeAllServers();
});

function sampleTriggerRequest(overrides?: Partial<TriggerRequest>): TriggerRequest {
  return {
    source: { type: 'webhook', connectorId: 'conn-1', requestId: 'req-1' },
    target: { kind: 'turn', botId: 'cli_bot_a', chatId: 'oc_chat_1' },
    envelope: { format: 'json', sourceName: 'test-src', trusted: false, payload: { hello: 'world' } },
    ...overrides,
  };
}

function samplePayload(overrides?: Partial<PeerTriggerForwardPayload>): PeerTriggerForwardPayload {
  return {
    version: 1,
    type: 'botmux.peer.trigger',
    request: sampleTriggerRequest(),
    allowOwnerActor: false,
    ...overrides,
  };
}

describe('verified webhook connector scope over peer forwarding', () => {
  it('preserves the signed webhook working-directory authority marker', () => {
    expect(parsePeerTriggerForwardPayload(samplePayload({ webhookWorkingDir: true }))?.webhookWorkingDir).toBe(true);
    expect(parsePeerTriggerForwardPayload(samplePayload({ webhookWorkingDir: false }))?.webhookWorkingDir).toBe(false);
  });

  it.each([null, '1', 1, 0, {}])('rejects a malformed webhook working-directory authority marker: %s', value => {
    expect(parsePeerTriggerForwardPayload({ ...samplePayload(), webhookWorkingDir: value })).toBeUndefined();
  });

  it.each([{ chatScope: [] }, { chatScope: ['oc_one'] }, { chatScope: ['oc_two', 'oc_one'] }])('preserves the complete scope $chatScope', ({ chatScope }) => {
    const webhookUser = { email: 'person@example.com', credentialProof: 'bound-proof', chatScope };
    expect(parsePeerTriggerForwardPayload(samplePayload({ webhookUser }))?.webhookUser).toEqual(webhookUser);
  });

  it.each([null, 'oc_one', [1], [''], ['oc_one', false]].map(scope => ({ scope })))('rejects malformed scope $scope', ({ scope }) => {
    expect(parsePeerTriggerForwardPayload(samplePayload({ webhookUser: { email: 'person@example.com', chatScope: scope as any } }))).toBeUndefined();
  });

  it('leaves an old peer without scope on legacy admission', () => {
    const webhookUser = { email: 'person@example.com' };
    expect(parsePeerTriggerForwardPayload(samplePayload({ webhookUser }))?.webhookUser).toEqual(webhookUser);
  });
});

describe('signed single-hop peer trigger forwarding transport', () => {
  it('forwards and verifies a signed trigger request end-to-end', async () => {
    const dispatched: TriggerRequest[] = [];
    const peerHandler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async (request): Promise<{ status: number; body: TriggerResponse }> => {
        dispatched.push(request);
        return {
          status: 200,
          body: { ok: true, triggerId: 'trg_ok_1', action: 'delivered', target: { kind: 'turn', sessionId: 'sess-1' } },
        };
      },
    });

    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await peerHandler.handle(req, res, url)) return;
      res.writeHead(404).end();
    });

    const result = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload(),
    });

    expect(result.kind).toBe('responded');
    if (result.kind === 'responded') {
      expect(result.status).toBe(200);
      expect(result.body.ok).toBe(true);
      expect(result.body.triggerId).toBe('trg_ok_1');
      expect(result.executedReplicaId).toBe('replica-b');
    }
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.target.botId).toBe('cli_bot_a');
  });

  it('accepts signed legacy trailing-colon source and target IDs end-to-end', async () => {
    let dispatched = 0;
    const peerHandler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b:',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async (): Promise<{ status: number; body: TriggerResponse }> => {
        dispatched += 1;
        return {
          status: 200,
          body: { ok: true, triggerId: 'trg_legacy_ok', action: 'delivered', target: { kind: 'turn', sessionId: 'sess-legacy' } },
        };
      },
    });
    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await peerHandler.handle(req, res, url)) return;
      res.writeHead(404).end();
    });

    const result = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a:',
      target: { replicaId: 'replica-b:', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload(),
    });
    expect(result.kind).toBe('responded');
    if (result.kind === 'responded') {
      expect(result.status).toBe(200);
      expect(result.body.ok).toBe(true);
      expect(result.executedReplicaId).toBe('replica-b:');
    }
    expect(dispatched).toBe(1);
  });

  it('rejects signed response headers whose body, status, or request nonce does not match', async () => {
    let mode: 'body' | 'status' | 'nonce' = 'body';
    const { port } = await startServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const sourceReplicaId = String(req.headers['x-botmux-peer-source']);
      const targetReplicaId = String(req.headers['x-botmux-peer-target']);
      const requestNonce = String(req.headers['x-botmux-peer-nonce']);
      const signedStatus = 503;
      const signedBody = JSON.stringify({ ok: false, errorCode: 'replica_draining' });
      const signature = signPeerForwardResponse({
        secret: SECRET,
        method: 'POST',
        path: PEER_TRIGGER_PATH,
        sourceReplicaId,
        targetReplicaId,
        requestNonce: mode === 'nonce' ? 'different_nonce_123456' : requestNonce,
        status: signedStatus,
        bodyRaw: signedBody,
      }).wire;
      res.writeHead(mode === 'status' ? 500 : signedStatus, {
        'content-type': 'application/json',
        [PEER_FORWARD_RESPONSE_SIG_HEADER]: signature,
      });
      res.end(mode === 'body'
        ? JSON.stringify({ ok: false, errorCode: 'replica_draining', error: 'tampered after signing' })
        : signedBody);
    });
    const call = () => forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload(),
    });

    // A signature header is present in every case, so these assertions exercise
    // byte comparison and the body/status/nonce bindings rather than !resSig.
    expect((await call()).kind).toBe('ambiguous');
    mode = 'status';
    expect((await call()).kind).toBe('ambiguous');
    mode = 'nonce';
    expect((await call()).kind).toBe('ambiguous');
  });

  it('rejects disabled receiver, wrong method, tampered body, target mismatch, replay, expired ts, and bad hop', async () => {
    let nowMs = 1_700_000_000_000;
    const clock = { now: () => nowMs };
    const nonceCache = createPeerNonceCache({ clock });
    let dispatchedCount = 0;

    const disabledHandler = createPeerTriggerForwardHandler({
      enabled: false,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async () => ({ status: 200, body: { ok: true } }),
    });
    const disabledServer = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await disabledHandler.handle(req, res, url);
    });
    const disabledRes = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: disabledServer.port },
      secret: SECRET,
      payload: samplePayload(),
    });
    // Disabled receiver cannot sign responses, so client rejects unsigned response as ambiguous;
    // direct HTTP probe confirms the disabled endpoint answers 404.
    expect(disabledRes.kind).toBe('ambiguous');
    const directDisabled = await fetch(`http://127.0.0.1:${disabledServer.port}${PEER_TRIGGER_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(directDisabled.status).toBe(404);

    const activeHandler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      nonceCache,
      clock,
      dispatchLocal: async () => {
        dispatchedCount += 1;
        return { status: 200, body: { ok: true, triggerId: 'trg_active' } };
      },
    });
    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await activeHandler.handle(req, res, url);
    });

    // Non-POST rejected with 405.
    const getResp = await fetch(`http://127.0.0.1:${port}${PEER_TRIGGER_PATH}`, { method: 'GET' });
    expect(getResp.status).toBe(405);

    const bodyRaw = JSON.stringify(samplePayload());
    const sendSigned = async (opts: {
      source?: string;
      target?: string;
      ts?: string;
      nonce?: string;
      hop?: string;
      bodyToSend?: string;
      secret?: string;
    }) => {
      const source = opts.source ?? 'replica-a';
      const target = opts.target ?? 'replica-b';
      const ts = opts.ts ?? String(nowMs);
      const nonce = opts.nonce ?? 'nonce_12345678';
      const hop = opts.hop ?? '1';
      const sig = signPeerForwardRequest({
        secret: opts.secret ?? SECRET,
        method: 'POST',
        path: PEER_TRIGGER_PATH,
        sourceReplicaId: source,
        targetReplicaId: target,
        ts,
        nonce,
        hop,
        bodyRaw,
      }).wire;
      return fetch(`http://127.0.0.1:${port}${PEER_TRIGGER_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-botmux-peer-version': PEER_FORWARD_PROTOCOL_VERSION,
          'x-botmux-peer-source': source,
          'x-botmux-peer-target': target,
          'x-botmux-peer-ts': ts,
          'x-botmux-peer-nonce': nonce,
          'x-botmux-peer-sig': sig,
          [PEER_FORWARD_HOP_HEADER]: hop,
        },
        body: opts.bodyToSend ?? bodyRaw,
      });
    };

    // Tampered body -> 401.
    const tamperedBody = await sendSigned({ bodyToSend: JSON.stringify(samplePayload({ allowOwnerActor: true })) });
    expect(tamperedBody.status).toBe(401);

    // Wrong secret -> 401.
    const wrongSecret = await sendSigned({ secret: 'different-secret-0123456789' });
    expect(wrongSecret.status).toBe(401);

    // Target mismatch -> 403 (cross-replica replay blocked).
    const wrongTarget = await sendSigned({ target: 'replica-c' });
    expect(wrongTarget.status).toBe(403);

    // Expired timestamp -> 401.
    const expiredTs = await sendSigned({ ts: String(nowMs - 45_000) });
    expect(expiredTs.status).toBe(401);

    // Invalid hop -> 400.
    const badHop = await sendSigned({ hop: '2' });
    expect(badHop.status).toBe(400);

    // Self-forward -> 400.
    const selfForward = await sendSigned({ source: 'replica-b', target: 'replica-b' });
    expect(selfForward.status).toBe(400);

    // Valid call succeeds once (with signed response header), then exact replay is blocked with 401.
    const first = await sendSigned({ nonce: 'nonce_once_12345' });
    expect(first.status).toBe(200);
    expect(first.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(first.headers.get(PEER_FORWARD_FORWARDED_HEADER)).toBe('1');
    expect(first.headers.get(PEER_FORWARD_RESPONSE_SIG_HEADER)).toBeTruthy();
    const replay = await sendSigned({ nonce: 'nonce_once_12345' });
    expect(replay.status).toBe(401);

    expect(dispatchedCount).toBe(1);
  });

  it('preserves 120s daemon waitForFinalOutput default with headroom and rejects unsigned forged 503 responses', async () => {
    expect(computePeerForwardTimeoutMs(sampleTriggerRequest())).toBe(PEER_FORWARD_DEFAULT_TIMEOUT_MS);
    expect(computePeerForwardTimeoutMs(sampleTriggerRequest({ options: { waitForFinalOutput: true } })))
      .toBe(PEER_FORWARD_DEFAULT_SYNC_WAIT_TIMEOUT_MS);
    expect(computePeerForwardTimeoutMs(sampleTriggerRequest({ options: { waitForFinalOutput: true, timeoutMs: 120_000 } })))
      .toBe(135_000);

    // Rogue server returning an unsigned 503 replica_draining MUST be classified as ambiguous (never failover).
    const rogue = await startServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, errorCode: 'replica_draining', error: 'forged' }));
    });
    const forgedRes = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: rogue.port },
      secret: SECRET,
      payload: samplePayload(),
    });
    expect(forgedRes.kind).toBe('ambiguous');
  });

  it('enforces drain policy: rejects new triggers while draining, allows existing live local sessions, rejects all on shutdown', async () => {
    let draining = true;
    let shuttingDown = false;
    const liveSessions = new Set<string>(['sess-live-on-b']);
    let dispatchCount = 0;

    const handler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => shuttingDown,
      isDraining: () => draining,
      hasLocalLiveSession: sid => liveSessions.has(sid),
      dispatchLocal: async () => {
        dispatchCount += 1;
        return { status: 200, body: { ok: true, triggerId: `trg_${dispatchCount}` } };
      },
    });
    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handler.handle(req, res, url);
    });

    // New trigger rejected while draining.
    const newWhileDraining = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload(),
    });
    expect(newWhileDraining.kind).toBe('responded');
    if (newWhileDraining.kind === 'responded') {
      expect(newWhileDraining.status).toBe(503);
      expect(newWhileDraining.body.errorCode).toBe('replica_draining');
    }

    // Existing live session follow-up accepted while draining.
    const existingWhileDraining = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload({
        request: sampleTriggerRequest({
          target: { kind: 'turn', botId: 'cli_bot_a', sessionId: 'sess-live-on-b' },
        }),
      }),
    });
    expect(existingWhileDraining.kind).toBe('responded');
    if (existingWhileDraining.kind === 'responded') {
      expect(existingWhileDraining.status).toBe(200);
      expect(existingWhileDraining.body.ok).toBe(true);
    }
    expect(dispatchCount).toBe(1);

    // Shutdown rejects even existing sessions.
    shuttingDown = true;
    const existingWhileShuttingDown = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload({
        request: sampleTriggerRequest({
          target: { kind: 'turn', botId: 'cli_bot_a', sessionId: 'sess-live-on-b' },
        }),
      }),
    });
    expect(existingWhileShuttingDown.kind).toBe('responded');
    if (existingWhileShuttingDown.kind === 'responded') {
      expect(existingWhileShuttingDown.status).toBe(503);
      expect(existingWhileShuttingDown.body.errorCode).toBe('replica_draining');
    }
    expect(dispatchCount).toBe(1);
    draining = false;
  });

  it('enforces defense-in-depth privilege check when allowOwnerActor is false', async () => {
    let dispatchCount = 0;
    const handler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async () => {
        dispatchCount += 1;
        return { status: 200, body: { ok: true } };
      },
    });
    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handler.handle(req, res, url);
    });

    const denied = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload({
        allowOwnerActor: false,
        request: sampleTriggerRequest({
          options: { workingDir: '/tmp/workspace' },
        }),
      }),
    });
    expect(denied.kind).toBe('responded');
    if (denied.kind === 'responded') {
      expect(denied.status).toBe(403);
      expect(denied.body.errorCode).toBe('actor_not_allowed');
    }
    expect(dispatchCount).toBe(0);
  });

  it('admits the genuine verified-webhook payload over the signed peer hop and preserves its scope', async () => {
    const dispatched: Array<{ request: TriggerRequest; webhookUser?: PeerTriggerForwardPayload['webhookUser'] }> = [];
    const webhookUser = {
      email: 'person@example.com',
      credentialProof: 'bound-proof',
      chatScope: ['oc_fixed'] as string[],
    };
    const handler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async (request, _logContext, receivedWebhookUser) => {
        dispatched.push({ request, webhookUser: receivedWebhookUser });
        return {
          status: 200,
          body: { ok: true, triggerId: 'trg_peer_webhook', action: 'delivered' },
        };
      },
    });
    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await handler.handle(req, res, url)) return;
      res.writeHead(404).end();
    });

    // The real webhook edge sends a runAs-less trigger; the verified caller
    // identity travels in the signed webhookUser envelope and dispatchLocal
    // (dispatchTriggerRequest) injects runAs from webhookUser.email.
    const request: TriggerRequest = {
      source: { type: 'webhook', connectorId: 'conn-1', requestId: 'req-wh' },
      target: { kind: 'turn', botId: 'cli_bot_a', chatId: 'oc_fixed' },
      envelope: { format: 'botmux.webhook.v1', sourceName: 'fixture', trusted: false, payload: { alert: 'ci-red' } },
    };
    const result = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload({ request, webhookUser }),
    });

    expect(result.kind).toBe('responded');
    if (result.kind === 'responded') {
      expect(result.status).toBe(200);
      expect(result.body.ok).toBe(true);
      expect(result.body.triggerId).toBe('trg_peer_webhook');
    }
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.webhookUser).toEqual(webhookUser);
    // The handler validates the normalized shape; the validated request carries
    // the verified email as runAs before dispatchLocal re-applies the same value.
    expect(dispatched[0]?.request.runAs).toBe('person@example.com');
  });

  it('still refuses a peer webhook payload whose raw request claims runAs', async () => {
    let dispatchCount = 0;
    const handler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async () => {
        dispatchCount += 1;
        return { status: 200, body: { ok: true } };
      },
    });
    const { port } = await startServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handler.handle(req, res, url);
    });

    const denied = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload({
        request: sampleTriggerRequest({
          runAs: 'ou_attacker',
          options: { workingDir: '/tmp/workspace' },
        }),
        webhookUser: { email: 'person@example.com', chatScope: ['oc_fixed'] },
        webhookWorkingDir: true,
      }),
    });
    expect(denied.kind).toBe('responded');
    if (denied.kind === 'responded') {
      expect(denied.status).toBe(403);
      expect(denied.body.errorCode).toBe('actor_not_allowed');
    }
    expect(dispatchCount).toBe(0);
  });

  it.each([true, false])('forwards request env only with signed host authority (%s)', async allowOwnerActor => {
    const dispatched: TriggerRequest[] = [];
    const handler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async request => {
        dispatched.push(request);
        return { status: 200, body: { ok: true } };
      },
    });
    const { port } = await startServer(async (req, res) => {
      await handler.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
    });
    const env = { PROVIDER_API_KEY: 'request-key' };
    const result = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port },
      secret: SECRET,
      payload: samplePayload({
        allowOwnerActor,
        request: sampleTriggerRequest({
          target: { kind: 'turn', botId: 'cli_bot_a' },
          options: { asyncReturnSessionId: true, env },
        }),
      }),
    });
    expect(result.kind).toBe('responded');
    if (result.kind !== 'responded') throw new Error('peer did not return a signed response');
    if (allowOwnerActor) {
      expect(result.status).toBe(200);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.options?.env).toEqual(env);
    } else {
      expect(result.status).toBe(403);
      expect(result.body.errorCode).toBe('trigger_env_not_allowed');
      expect(dispatched).toHaveLength(0);
    }
  });

  it('classifies pre-connect ECONNREFUSED as unreachable, and timeout/reset/oversize as ambiguous', async () => {
    // Reject non-literal IP hostnames before dialing.
    const ssrfBlocked = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: 'evil.example.com', port: 80 },
      secret: SECRET,
      payload: samplePayload(),
    });
    expect(ssrfBlocked.kind).toBe('unreachable');

    // Closed port -> pre-dispatch unreachable.
    const temp = await startServer((_req, res) => res.end());
    const closedPort = temp.port;
    await closeAllServers();
    const refused = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: closedPort },
      secret: SECRET,
      payload: samplePayload(),
    });
    expect(refused.kind).toBe('unreachable');

    // Hanging peer -> ambiguous timeout (must never retry!).
    const hanging = await startServer(() => {
      // Intentionally never respond.
    });
    const timedOut = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: hanging.port },
      secret: SECRET,
      payload: samplePayload(),
      timeoutMs: 1_000,
    });
    expect(timedOut.kind).toBe('ambiguous');
    if (timedOut.kind === 'ambiguous') expect(timedOut.timedOut).toBe(true);

    // Mid-flight socket reset after accepting request -> ambiguous (not unreachable!).
    const resetting = await startServer(req => {
      req.resume();
      req.on('end', () => {
        req.socket.destroy();
      });
    });
    const resetRes = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: resetting.port },
      secret: SECRET,
      payload: samplePayload(),
    });
    expect(resetRes.kind).toBe('ambiguous');
    if (resetRes.kind === 'ambiguous') expect(resetRes.timedOut).toBe(false);

    // Oversized peer response -> ambiguous without OOM.
    const oversized = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'x'.repeat(8192) }));
    });
    const capped = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: oversized.port },
      secret: SECRET,
      payload: samplePayload(),
      maxResponseBytes: 1024,
    });
    expect(capped.kind).toBe('ambiguous');

    // Caller AbortSignal cancels promptly.
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 80);
    const aborted = await forwardTriggerToPeer({
      sourceReplicaId: 'replica-a',
      target: { replicaId: 'replica-b', host: '127.0.0.1', port: hanging.port },
      secret: SECRET,
      payload: samplePayload(),
      timeoutMs: 10_000,
      signal: abortController.signal,
    });
    expect(aborted.kind).toBe('aborted');
  });
});
