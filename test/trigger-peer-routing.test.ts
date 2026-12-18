import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handleDashboardTriggerApi } from '../src/dashboard/trigger-api.js';
import { createTriggerPeerRouter, type TriggerPeerRouter } from '../src/dashboard/trigger-peer-routing.js';
import { createDurablePeerEndpointRegistry } from '../src/services/durable-peer-endpoint.js';
import {
  createPeerTriggerForwardHandler,
  PEER_FORWARD_EXECUTED_REPLICA_HEADER,
  PEER_FORWARD_FORWARDED_HEADER,
  PEER_FORWARD_HOP_HEADER,
} from '../src/services/durable-peer-forward.js';
import {
  createDurableReplicaPoolRegistry,
  type ReplicaClaimPausedReason,
  type ReplicaReportedStatus,
} from '../src/services/durable-replica-pool.js';
import { createDurableTerminalRouteRegistry } from '../src/services/durable-terminal-route.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

const SECRET = 'integration-test-peer-forward-secret-123456';

interface SimulatedReplica {
  replicaId: string;
  port: number;
  server: Server;
  router: TriggerPeerRouter;
  executed: TriggerRequest[];
  receivedWebhookWorkingDir: Array<boolean | undefined>;
  liveSessions: Set<string>;
  localBots: Set<string>;
  shuttingDown: boolean;
  hangDispatch: boolean;
  setBehavior(opts: { shuttingDown?: boolean; hangDispatch?: boolean }): void;
}

const tempDirs: string[] = [];
const activeStores: SqliteDurableCoordinationStore[] = [];
const activeServers: Server[] = [];

function createTestStore(): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-trigger-routing-'));
  tempDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'));
  activeStores.push(store);
  return store;
}

async function createSimulatedReplica(input: {
  store: SqliteDurableCoordinationStore;
  replicaId: string;
  bots?: string[];
  liveSessions?: string[];
  forwardTimeoutMs?: number;
}): Promise<SimulatedReplica> {
  const replicaPool = createDurableReplicaPoolRegistry({
    store: input.store,
    ownerId: `pool-${input.replicaId}`,
  });
  const peerEndpoints = createDurablePeerEndpointRegistry({
    store: input.store,
    ownerId: `peer-${input.replicaId}`,
  });
  const terminalRoute = createDurableTerminalRouteRegistry({
    store: input.store,
    ownerId: `term-${input.replicaId}`,
  });

  const executed: TriggerRequest[] = [];
  const receivedWebhookWorkingDir: Array<boolean | undefined> = [];
  const liveSessions = new Set<string>(input.liveSessions ?? []);
  const localBots = new Set<string>(input.bots ?? ['cli_bot_a']);
  const asyncResults = new Map<string, { status: number; body: TriggerResponse }>();
  let shuttingDown = false;
  let hangDispatch = false;

  const dispatchLocal = async (
    request: TriggerRequest,
    _logContext?: unknown,
    _webhookUser?: unknown,
    _connectorAgent?: unknown,
    webhookWorkingDir?: boolean,
  ): Promise<{ status: number; body: TriggerResponse }> => {
    if (hangDispatch) {
      await new Promise<void>(() => {
        // Intentionally hang to verify ambiguous timeout safety.
      });
    }
    executed.push(request);
    receivedWebhookWorkingDir.push(webhookWorkingDir);
    const sid = request.target.sessionId ?? (request.options?.asyncReturnSessionId ? `sess_${input.replicaId}_${executed.length}` : undefined);
    const triggerId = `trg_${input.replicaId}_${executed.length}`;
    if (sid && request.options?.asyncReturnSessionId) {
      asyncResults.set(sid, {
        status: 200,
        body: {
          ok: true,
          triggerId,
          state: 'completed',
          output: { content: `result from ${input.replicaId}` },
        },
      });
    }
    return {
      status: 200,
      body: {
        ok: true,
        triggerId,
        action: 'delivered',
        target: { kind: request.target.kind, ...(sid ? { sessionId: sid } : {}) },
        ...(sid && request.options?.asyncReturnSessionId ? { async: { status: 'pending', sessionId: sid } } : {}),
      },
    };
  };

  const router = createTriggerPeerRouter({
    localReplicaId: input.replicaId,
    secret: SECRET,
    peerEndpoints,
    replicaPool,
    terminalRoute,
    isShuttingDown: () => shuttingDown,
    hasLocalBot: botId => localBots.has(botId),
    hasLocalLiveSession: sid => liveSessions.has(sid),
    dispatchLocal,
    snapshotCacheTtlMs: 0,
    ...(input.forwardTimeoutMs !== undefined ? { forwardTimeoutMs: input.forwardTimeoutMs } : {}),
  });

  const peerHandler = createPeerTriggerForwardHandler({
    enabled: true,
    secret: SECRET,
    localReplicaId: input.replicaId,
    isShuttingDown: () => shuttingDown,
    isDraining: () => router.isLocalDraining(),
    hasLocalLiveSession: sid => liveSessions.has(sid),
    dispatchLocal,
    queryLocalTriggerResult: async ({ sessionId }) => {
      const found = asyncResults.get(sessionId);
      if (!found) return { status: 404, bodyText: JSON.stringify({ ok: false, error: 'unknown_session' }) };
      return { status: found.status, bodyText: JSON.stringify(found.body) };
    },
  });

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await peerHandler.handle(req, res, url)) return;
      if (req.method === 'POST' && url.pathname === '/api/trigger') {
        await handleDashboardTriggerApi(req, res, {
          proxyToDaemon: async () => new Response(JSON.stringify({ ok: false, errorCode: 'daemon_offline' }), { status: 502 }),
          peerRouter: router,
        }, true);
        return;
      }
      const trMatch = req.method === 'GET' ? url.pathname.match(/^\/api\/sessions\/([^/]+)\/trigger-result$/) : null;
      if (trMatch) {
        const sid = decodeURIComponent(trMatch[1]!);
        const localRes = asyncResults.get(sid);
        if (localRes) {
          res.writeHead(localRes.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(localRes.body));
          return;
        }
        const remote = await router.queryTriggerResult({
          sessionId: sid,
          ...(url.searchParams.get('triggerId') ? { triggerId: url.searchParams.get('triggerId')! } : {}),
        });
        if (remote) {
          res.writeHead(remote.status, {
            'content-type': 'application/json',
            [PEER_FORWARD_FORWARDED_HEADER]: '1',
            ...(remote.executedReplicaId ? { [PEER_FORWARD_EXECUTED_REPLICA_HEADER]: remote.executedReplicaId } : {}),
          });
          res.end(remote.bodyText);
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unknown_session' }));
        return;
      }
      res.writeHead(404).end();
    })();
  });
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  await peerEndpoints.publish({
    replicaId: input.replicaId,
    host: '127.0.0.1',
    port,
  });

  return {
    replicaId: input.replicaId,
    port,
    server,
    router,
    executed,
    receivedWebhookWorkingDir,
    liveSessions,
    localBots,
    get shuttingDown() { return shuttingDown; },
    get hangDispatch() { return hangDispatch; },
    setBehavior(opts) {
      if (opts.shuttingDown !== undefined) shuttingDown = opts.shuttingDown;
      if (opts.hangDispatch !== undefined) hangDispatch = opts.hangDispatch;
    },
  };
}

async function publishReplicaBotState(input: {
  store: SqliteDurableCoordinationStore;
  replicaId: string;
  larkAppId: string;
  status?: ReplicaReportedStatus;
  claimPausedReason?: ReplicaClaimPausedReason;
  activeSessions?: number;
  maxSessions?: number;
}): Promise<void> {
  const pool = createDurableReplicaPoolRegistry({
    store: input.store,
    ownerId: `seed-${input.replicaId}`,
  });
  await pool.publishBotNode({
    replicaId: input.replicaId,
    larkAppId: input.larkAppId,
    status: input.status ?? 'serving',
    claimPausedReason: input.claimPausedReason ?? 'none',
    activeSessions: input.activeSessions ?? 0,
    activeTurns: 0,
    ...(input.maxSessions !== undefined ? { maxSessions: input.maxSessions } : {}),
    startedAt: Date.now() - 10_000,
    appliedControlGeneration: 0,
  });
}

function makeTriggerBody(overrides?: Partial<TriggerRequest>): TriggerRequest {
  return {
    source: { type: 'webhook', connectorId: 'conn-1', requestId: 'req-1' },
    target: { kind: 'turn', botId: 'cli_bot_a', chatId: 'oc_chat_1' },
    envelope: { format: 'json', sourceName: 'ci', trusted: false, payload: { k: 'v' } },
    ...overrides,
  };
}

async function postTrigger(
  port: number,
  body: TriggerRequest,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: TriggerResponse; headers: Headers }> {
  const resp = await fetch(`http://127.0.0.1:${port}/api/trigger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  return {
    status: resp.status,
    json: await resp.json() as TriggerResponse,
    headers: resp.headers,
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (activeStores.length > 0) {
    activeStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('multi-replica trigger peer routing', () => {
  it('executes locally on healthy replica and forwards transparently when draining', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a' });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b' });
    await publishReplicaBotState({ store, replicaId: 'replica-a', larkAppId: 'cli_bot_a', activeSessions: 1 });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 1 });

    // 1. Healthy Replica A -> local fast path (0 peer hops).
    const localRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(localRes.status).toBe(200);
    expect(localRes.json.ok).toBe(true);
    expect(localRes.headers.get(PEER_FORWARD_FORWARDED_HEADER)).toBeNull();
    expect(replicaA.executed).toHaveLength(1);
    expect(replicaB.executed).toHaveLength(0);

    // 2. Drain Replica A -> transparently forwards to healthy Replica B.
    const pool = createDurableReplicaPoolRegistry({ store, ownerId: 'operator' });
    await pool.setControlMode({ replicaId: 'replica-a', mode: 'draining', reason: 'rolling deploy' });

    const forwardedRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(forwardedRes.status).toBe(200);
    expect(forwardedRes.json.ok).toBe(true);
    expect(forwardedRes.headers.get(PEER_FORWARD_FORWARDED_HEADER)).toBe('1');
    expect(forwardedRes.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(replicaA.executed).toHaveLength(1);
    expect(replicaB.executed).toHaveLength(1);

    // 3. Drain Replica B as well -> fail closed with 503 replica_draining_no_peer.
    await pool.setControlMode({ replicaId: 'replica-b', mode: 'draining', reason: 'both draining' });
    const noPeerRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(noPeerRes.status).toBe(503);
    expect(noPeerRes.json.ok).toBe(false);
    expect(noPeerRes.json.errorCode).toBe('replica_draining_no_peer');
    expect(replicaA.executed).toHaveLength(1);
    expect(replicaB.executed).toHaveLength(1);
  });

  it('forwards when local replica is capacity_full, load_skew, or missing the target bot', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a', bots: ['cli_bot_a'] });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b', bots: ['cli_bot_a', 'cli_bot_b'] });

    // Capacity full on A -> forward to B.
    await publishReplicaBotState({
      store,
      replicaId: 'replica-a',
      larkAppId: 'cli_bot_a',
      claimPausedReason: 'capacity_full',
      activeSessions: 10,
      maxSessions: 10,
    });
    await publishReplicaBotState({
      store,
      replicaId: 'replica-b',
      larkAppId: 'cli_bot_a',
      activeSessions: 2,
      maxSessions: 10,
    });

    const capRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(capRes.status).toBe(200);
    expect(capRes.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(replicaA.executed).toHaveLength(0);
    expect(replicaB.executed).toHaveLength(1);

    // Load skew on A -> forward to lighter B.
    await publishReplicaBotState({
      store,
      replicaId: 'replica-a',
      larkAppId: 'cli_bot_a',
      claimPausedReason: 'load_skew',
      activeSessions: 6,
      maxSessions: 10,
    });
    const skewRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(skewRes.status).toBe(200);
    expect(skewRes.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(replicaB.executed).toHaveLength(2);

    // Target bot only runs on B -> forward from A to B.
    await publishReplicaBotState({
      store,
      replicaId: 'replica-b',
      larkAppId: 'cli_bot_b',
      activeSessions: 0,
    });
    const missingBotRes = await postTrigger(replicaA.port, makeTriggerBody({
      target: { kind: 'turn', botId: 'cli_bot_b', chatId: 'oc_chat_2' },
    }));
    expect(missingBotRes.status).toBe(200);
    expect(missingBotRes.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(replicaB.executed).toHaveLength(3);
  });

  it('forwards a root-confined webhook working directory with its signed authority', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a', bots: [] });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b' });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 0 });

    const result = await replicaA.router.dispatch({
      request: makeTriggerBody({ options: { workingDir: '/srv/connector/wt-patrol-1' } }),
      allowOwnerActor: false,
      webhookWorkingDir: true,
    });

    expect(result).toMatchObject({ status: 200, forwarded: true, executedReplicaId: 'replica-b' });
    expect(replicaA.executed).toHaveLength(0);
    expect(replicaB.executed).toHaveLength(1);
    expect(replicaB.executed[0]?.options?.workingDir).toBe('/srv/connector/wt-patrol-1');
    expect(replicaB.receivedWebhookWorkingDir).toEqual([true]);
  });

  it('routes existing-session follow-ups to the live owner replica even during drain', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a', liveSessions: ['sess-local-a'] });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b', liveSessions: ['sess-live-b'] });
    await publishReplicaBotState({ store, replicaId: 'replica-a', larkAppId: 'cli_bot_a', activeSessions: 1 });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 1 });

    // Advertise Replica B's ownership of sess-live-b in durable-terminal-route.
    const termRegistry = createDurableTerminalRouteRegistry({ store, ownerId: 'term-seed' });
    await termRegistry.publish({
      larkAppId: 'cli_bot_a',
      sessionId: 'sess-live-b',
      ownerInstanceId: 'replica-b',
      host: '127.0.0.1',
      port: replicaB.port,
    });

    // Put BOTH replicas into draining mode: active sessions must still finish cleanly!
    const pool = createDurableReplicaPoolRegistry({ store, ownerId: 'operator' });
    await pool.setControlMode({ replicaId: 'replica-a', mode: 'draining' });
    await pool.setControlMode({ replicaId: 'replica-b', mode: 'draining' });

    // Follow-up for sess-live-b landing on Replica A forwards to draining Replica B and succeeds.
    const remoteFollowUp = await postTrigger(replicaA.port, makeTriggerBody({
      target: { kind: 'turn', botId: 'cli_bot_a', sessionId: 'sess-live-b' },
    }));
    expect(remoteFollowUp.status).toBe(200);
    expect(remoteFollowUp.headers.get(PEER_FORWARD_FORWARDED_HEADER)).toBe('1');
    expect(remoteFollowUp.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(replicaB.executed).toHaveLength(1);

    // Follow-up for sess-local-a landing on draining Replica A stays local and succeeds.
    const localFollowUp = await postTrigger(replicaA.port, makeTriggerBody({
      target: { kind: 'turn', botId: 'cli_bot_a', sessionId: 'sess-local-a' },
    }));
    expect(localFollowUp.status).toBe(200);
    expect(localFollowUp.headers.get(PEER_FORWARD_FORWARDED_HEADER)).toBeNull();
    expect(replicaA.executed).toHaveLength(1);
  });

  it('fails over pre-dispatch when first peer starts draining, but never retries after ambiguous timeout', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a', forwardTimeoutMs: 1_000 });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b' });
    const replicaC = await createSimulatedReplica({ store, replicaId: 'replica-c' });

    await publishReplicaBotState({ store, replicaId: 'replica-a', larkAppId: 'cli_bot_a', activeSessions: 5 });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 0 });
    await publishReplicaBotState({ store, replicaId: 'replica-c', larkAppId: 'cli_bot_a', activeSessions: 2 });

    const pool = createDurableReplicaPoolRegistry({ store, ownerId: 'operator' });
    await pool.setControlMode({ replicaId: 'replica-a', mode: 'draining' });

    // Replica B is shutting down locally even though its pool heartbeat hasn't expired yet ->
    // returns 503 replica_draining (pre-dispatch refusal) -> Replica A fails over to Replica C.
    replicaB.setBehavior({ shuttingDown: true });
    const failoverRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(failoverRes.status).toBe(200);
    expect(failoverRes.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-c');
    expect(replicaB.executed).toHaveLength(0);
    expect(replicaC.executed).toHaveLength(1);

    // Now Replica B is back up and hangs AFTER receiving the request -> ambiguous timeout!
    // Replica A MUST return 504 peer_forward_timeout and MUST NOT retry on Replica C or locally!
    replicaB.setBehavior({ shuttingDown: false, hangDispatch: true });
    const timeoutRes = await postTrigger(replicaA.port, makeTriggerBody());
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.json.ok).toBe(false);
    expect(timeoutRes.json.errorCode).toBe('peer_forward_timeout');
    expect(replicaA.executed).toHaveLength(0);
    expect(replicaC.executed).toHaveLength(1);
  });

  it('ignores unsigned client-supplied hop headers on public /api/trigger and fails closed when a live session owner is unreachable', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a' });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b', liveSessions: ['sess-live-b'] });
    await publishReplicaBotState({ store, replicaId: 'replica-a', larkAppId: 'cli_bot_a', activeSessions: 1 });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 1 });

    const termRegistry = createDurableTerminalRouteRegistry({ store, ownerId: 'term-seed' });
    await termRegistry.publish({
      larkAppId: 'cli_bot_a',
      sessionId: 'sess-live-b',
      ownerInstanceId: 'replica-b',
      host: '127.0.0.1',
      port: replicaB.port,
    });

    // 1. Public /api/trigger MUST ignore client-supplied x-botmux-peer-forward-hop: 1
    //    and still honor live-owner affinity (no local bypass!).
    const hopBypassAttempt = await postTrigger(
      replicaA.port,
      makeTriggerBody({ target: { kind: 'turn', botId: 'cli_bot_a', sessionId: 'sess-live-b' } }),
      { [PEER_FORWARD_HOP_HEADER]: '1' },
    );
    expect(hopBypassAttempt.status).toBe(200);
    expect(hopBypassAttempt.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    expect(replicaA.executed).toHaveLength(0);
    expect(replicaB.executed).toHaveLength(1);

    // 2. If live owner B's peer port becomes unreachable (ECONNREFUSED) while its
    //    terminalRoute is still unexpired, Replica A MUST fail closed (503) and NEVER
    //    fall back to local dormant resume!
    replicaB.server.closeAllConnections?.();
    await new Promise<void>(resolve => replicaB.server.close(() => resolve()));

    const ownerDownRes = await postTrigger(
      replicaA.port,
      makeTriggerBody({ target: { kind: 'turn', botId: 'cli_bot_a', sessionId: 'sess-live-b' } }),
    );
    expect(ownerDownRes.status).toBe(503);
    expect(ownerDownRes.json.ok).toBe(false);
    expect(ownerDownRes.json.errorCode).toBe('peer_forward_failed');
    expect(replicaA.executed).toHaveLength(0);
  });

  it('rejects a MitM-forged unsigned 503 replica_draining response without failing over to replica C', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a' });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b' });
    const replicaC = await createSimulatedReplica({ store, replicaId: 'replica-c' });

    await publishReplicaBotState({ store, replicaId: 'replica-a', larkAppId: 'cli_bot_a', activeSessions: 5 });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 0 });
    await publishReplicaBotState({ store, replicaId: 'replica-c', larkAppId: 'cli_bot_a', activeSessions: 2 });

    // MitM proxy sits at replica-b's advertised endpoint WITHOUT knowing the secret:
    // forwards A's real signed request to B, waits for B to execute, then forges 503 replica_draining.
    const mitmProxy = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string' && k !== 'host') headers[k] = v;
        }
        const realB = await fetch(`http://127.0.0.1:${replicaB.port}${req.url ?? '/'}`, {
          method: req.method ?? 'POST',
          headers,
          body,
        });
        expect(realB.status).toBe(200);
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errorCode: 'replica_draining', error: 'forged by mitm' }));
      })();
    });
    activeServers.push(mitmProxy);
    await new Promise<void>(resolve => mitmProxy.listen(0, '127.0.0.1', () => resolve()));
    const mitmPort = (mitmProxy.address() as AddressInfo).port;

    const peerReg = createDurablePeerEndpointRegistry({ store, ownerId: 'mitm-rebind' });
    await peerReg.publish({ replicaId: 'replica-b', host: '127.0.0.1', port: mitmPort });

    const pool = createDurableReplicaPoolRegistry({ store, ownerId: 'operator' });
    await pool.setControlMode({ replicaId: 'replica-a', mode: 'draining' });

    const res = await postTrigger(replicaA.port, makeTriggerBody());
    // Unsigned forged 503 MUST be treated as ambiguous (502 peer_forward_failed), NEVER failover to C!
    expect(res.status).toBe(502);
    expect(res.json.ok).toBe(false);
    expect(res.json.errorCode).toBe('peer_forward_failed');
    expect(replicaB.executed).toHaveLength(1);
    expect(replicaC.executed).toHaveLength(0);
    expect(replicaA.executed).toHaveLength(0);
  });

  it('polls async trigger results from the owning peer replica when GET /api/sessions/:sid/trigger-result lands on replica A', async () => {
    const store = createTestStore();
    const replicaA = await createSimulatedReplica({ store, replicaId: 'replica-a' });
    const replicaB = await createSimulatedReplica({ store, replicaId: 'replica-b' });
    await publishReplicaBotState({ store, replicaId: 'replica-a', larkAppId: 'cli_bot_a', activeSessions: 2 });
    await publishReplicaBotState({ store, replicaId: 'replica-b', larkAppId: 'cli_bot_a', activeSessions: 0 });

    const pool = createDurableReplicaPoolRegistry({ store, ownerId: 'operator' });
    await pool.setControlMode({ replicaId: 'replica-a', mode: 'draining' });

    // 1. Async trigger lands on draining Replica A -> forwarded to Replica B.
    const triggered = await postTrigger(replicaA.port, makeTriggerBody({
      target: { kind: 'turn', botId: 'cli_bot_a' },
      options: { asyncReturnSessionId: true },
    }));
    expect(triggered.status).toBe(200);
    expect(triggered.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    const sessionId = triggered.json.target?.sessionId;
    expect(sessionId).toBeTruthy();

    // 2. Caller polls GET /api/sessions/:sid/trigger-result against Replica A ->
    //    Replica A queries Replica B over mutually signed /__peer/trigger-result!
    const poll = await fetch(`http://127.0.0.1:${replicaA.port}/api/sessions/${encodeURIComponent(sessionId!)}/trigger-result`);
    expect(poll.status).toBe(200);
    expect(poll.headers.get(PEER_FORWARD_FORWARDED_HEADER)).toBe('1');
    expect(poll.headers.get(PEER_FORWARD_EXECUTED_REPLICA_HEADER)).toBe('replica-b');
    const pollBody = await poll.json() as TriggerResponse;
    expect(pollBody.ok).toBe(true);
    expect(pollBody.state).toBe('completed');
    expect(pollBody.output?.content).toBe('result from replica-b');
  });
});
