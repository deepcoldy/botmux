import { describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { DurableCoordinationStore } from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableReplicaPoolRegistry } from '../src/services/durable-replica-pool.js';
import { createDurableScheduleCoordinator } from '../src/services/durable-schedule-coordinator.js';
import { createReplicaReadinessProbe } from '../src/services/durable-cluster-observability.js';
import {
  handleClusterObservabilityApi,
  handleReplicaReadinessProbe,
} from '../src/dashboard/cluster-observability-api.js';
import { decideDashboardAuth, decideWorkbenchH5Auth } from '../src/dashboard/auth.js';
import type { ScheduledTask } from '../src/types.js';

function makeReq(method: string, path: string, headers: Record<string, string> = {}): {
  req: IncomingMessage;
  url: URL;
} {
  return {
    req: { method, url: path, headers } as unknown as IncomingMessage,
    url: new URL(path, 'http://127.0.0.1:3456'),
  };
}

function makeRes() {
  let status = 0;
  let body = '';
  const headers: Record<string, string> = {};
  const res = {
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v); },
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
      }
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
  } as unknown as ServerResponse;
  const jsonRes = (_r: ServerResponse, code: number, payload: unknown) => {
    status = code;
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(payload);
  };
  return {
    res,
    jsonRes,
    read: () => ({
      status,
      headers,
      body,
      json: body && headers['content-type']?.includes('application/json') ? JSON.parse(body) : undefined,
    }),
  };
}

function makeTask(id: string, larkAppId = 'cli_api_a'): ScheduledTask {
  return {
    id,
    name: `Task ${id}`,
    prompt: 'secret prompt',
    schedule: '5m',
    parsed: { kind: 'interval', minutes: 5 },
    chatId: 'oc_chat',
    chatType: 'group',
    larkAppId,
    enabled: true,
    createdAt: '2026-12-03T00:00:00.000Z',
    nextRunAt: '2026-12-03T00:05:00.000Z',
  };
}

describe('cluster observability and readiness HTTP API', () => {
  it('serves minimal drain-aware readiness responses on GET/HEAD /__ready without leaking topology', async () => {
    let now = 10_000;
    let shuttingDown = false;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'op', now: () => now });
    const probe = createReplicaReadinessProbe({
      coordinationMode: 'primary',
      replicaId: 'pod-secret-id-42',
      store,
      isShuttingDown: () => shuttingDown,
      cacheTtlMs: 0,
      now: () => now,
    });

    // Serving -> 200 with minimal body (no replicaId).
    const r1 = makeRes();
    const { req: req1, url: url1 } = makeReq('GET', '/__ready');
    expect(await handleReplicaReadinessProbe(req1, r1.res, url1, { probe, jsonRes: r1.jsonRes })).toBe(true);
    expect(r1.read().status).toBe(200);
    expect(r1.read().json).toEqual({ ok: true, ready: true, mode: 'primary', status: 'serving' });
    expect(r1.read().body).not.toContain('pod-secret-id-42');
    expect(r1.read().headers['cache-control']).toBe('no-store');

    // HEAD -> 200 with empty body.
    const rHead = makeRes();
    const { req: reqH, url: urlH } = makeReq('HEAD', '/__ready');
    expect(await handleReplicaReadinessProbe(reqH, rHead.res, urlH, { probe, jsonRes: rHead.jsonRes })).toBe(true);
    expect(rHead.read().status).toBe(200);
    expect(rHead.read().body).toBe('');

    // Draining -> 503.
    await reg.setControlMode({ replicaId: 'pod-secret-id-42', mode: 'draining', reason: 'rolling' });
    const r2 = makeRes();
    const { req: req2, url: url2 } = makeReq('GET', '/__ready');
    await handleReplicaReadinessProbe(req2, r2.res, url2, { probe, jsonRes: r2.jsonRes });
    expect(r2.read().status).toBe(503);
    expect(r2.read().json).toEqual({ ok: false, ready: false, mode: 'primary', status: 'draining' });

    // Shutting down -> 503 shutting_down.
    shuttingDown = true;
    const r3 = makeRes();
    const { req: req3, url: url3 } = makeReq('GET', '/__ready');
    await handleReplicaReadinessProbe(req3, r3.res, url3, { probe, jsonRes: r3.jsonRes });
    expect(r3.read().status).toBe(503);
    expect(r3.read().json).toEqual({ ok: false, ready: false, mode: 'primary', status: 'shutting_down' });

    // POST -> 405.
    const rPost = makeRes();
    const { req: reqP, url: urlP } = makeReq('POST', '/__ready');
    await handleReplicaReadinessProbe(reqP, rPost.res, urlP, { probe, jsonRes: rPost.jsonRes });
    expect(rPost.read().status).toBe(405);

    await store.close();
  });

  it('keeps /api/cluster/* private under publicReadOnly and enforces auth, method, and query validation', async () => {
    for (const path of ['/api/cluster/overview', '/api/cluster/metrics', '/api/cluster/schedule-claims']) {
      const decision = decideDashboardAuth({
        method: 'GET',
        pathname: path,
        hasTokenParam: false,
        presentedToken: undefined,
        activeToken: 'secret-token',
        publicReadOnly: true,
      });
      expect(decision.kind).toBe('deny401');
      expect(decideWorkbenchH5Auth({ method: 'GET', pathname: path }).kind).toBe('deny401');
    }

    const baseDeps = {
      coordinationMode: 'disabled' as const,
      localReplicaId: 'local-1',
      localFallback: {
        localReplicaId: 'local-1',
        startedAt: 1_000,
        listLocalBots: () => [{ larkAppId: 'cli_local', activeSessions: 2, activeTurns: 1 }],
        listLocalSessions: () => [
          { larkAppId: 'cli_local', status: 'working' },
          { larkAppId: 'cli_local', status: 'closed' },
        ],
        sampleHostMetrics: () => ({ cpuPercent: 12.5, memoryUsedBytes: 100, memoryLimitBytes: 1_000 }),
      },
      isAuthorized: () => false,
    };

    // Unauthenticated rejected with 403.
    const rUnauth = makeRes();
    const u1 = makeReq('GET', '/api/cluster/overview');
    expect(await handleClusterObservabilityApi(u1.req, rUnauth.res, u1.url, { ...baseDeps, jsonRes: rUnauth.jsonRes })).toBe(true);
    expect(rUnauth.read().status).toBe(403);

    // POST rejected with 405.
    const rMethod = makeRes();
    const m1 = makeReq('POST', '/api/cluster/metrics');
    await handleClusterObservabilityApi(m1.req, rMethod.res, m1.url, { ...baseDeps, isAuthorized: () => true, jsonRes: rMethod.jsonRes });
    expect(rMethod.read().status).toBe(405);

    // Disabled-mode local fallback works for overview, metrics (JSON + Prometheus), and schedule-claims.
    const authDeps = { ...baseDeps, isAuthorized: () => true };
    const rOv = makeRes();
    const o1 = makeReq('GET', '/api/cluster/overview');
    await handleClusterObservabilityApi(o1.req, rOv.res, o1.url, { ...authDeps, jsonRes: rOv.jsonRes });
    expect(rOv.read().status).toBe(200);
    expect(rOv.read().json).toMatchObject({
      ok: true,
      coordinationMode: 'disabled',
      sessions: { supported: true, total: 2, active: 1, closed: 1 },
      schedules: { supported: false },
    });

    const rProm = makeRes();
    const p1 = makeReq('GET', '/api/cluster/metrics?format=prometheus');
    await handleClusterObservabilityApi(p1.req, rProm.res, p1.url, { ...authDeps, jsonRes: rProm.jsonRes });
    expect(rProm.read().status).toBe(200);
    expect(rProm.read().headers['content-type']).toContain('text/plain');
    expect(rProm.read().body).toContain('botmux_cluster_info{coordination_mode="disabled",local_replica_id="local-1",scope="cluster"} 1');

    // Query validation errors return 400.
    for (const badPath of [
      '/api/cluster/metrics?format=xml',
      '/api/cluster/overview?larkAppId=bad::seg',
      '/api/cluster/schedule-claims?taskId=task-1',
      '/api/cluster/schedule-claims?limit=999',
      '/api/cluster/schedule-claims?includeExpired=maybe',
      '/api/cluster/schedule-claims?includeSettled=maybe',
      '/api/cluster/schedule-claims?state=bogus',
    ]) {
      const rBad = makeRes();
      const b = makeReq('GET', badPath);
      await handleClusterObservabilityApi(b.req, rBad.res, b.url, { ...authDeps, jsonRes: rBad.jsonRes });
      expect(rBad.read().status).toBe(400);
    }
  });

  it('redacts schedule-claims store errors before warning logs and returns a generic error', async () => {
    const warnings: string[] = [];
    const skLive = 'sk_live_51ABCDEFGHIJKLMN0123456789';
    const jsonSecret = 'api_json_secret_123456';
    const digestResponse = 'api_digest_response_123456';
    const digestNonce = 'api_digest_nonce_123456';
    const digestCnonce = 'api_digest_cnonce_123456';
    const store = {
      listAuxiliaryStates: async () => {
        throw new Error(
          'dial postgres://admin:secretpw@db.internal:5432/db\r\n'
          + `Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456 ${skLive} `
          + `{"token":"a\\"${jsonSecret}"} `
          + `Authorization: Digest username="u", response="${digestResponse}", `
          + `nonce="${digestNonce}", cnonce="${digestCnonce}"`,
        );
      },
    } as unknown as DurableCoordinationStore;
    const r = makeRes();
    const req = makeReq('GET', '/api/cluster/schedule-claims');

    const handled = await handleClusterObservabilityApi(req.req, r.res, req.url, {
      coordinationMode: 'primary',
      localReplicaId: 'pod-1',
      store,
      localFallback: {
        localReplicaId: 'pod-1',
        startedAt: 1_000,
        listLocalBots: () => [],
      },
      isAuthorized: () => true,
      jsonRes: r.jsonRes,
      onWarn: message => warnings.push(message),
    });

    expect(handled).toBe(true);
    expect(r.read().status).toBe(503);
    expect(r.read().json).toEqual({
      ok: false,
      error: 'cluster_schedule_claims_unavailable',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('secretpw');
    expect(warnings[0]).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(warnings[0]).not.toContain(skLive);
    expect(warnings[0]).not.toContain(jsonSecret);
    expect(warnings[0]).not.toContain(digestResponse);
    expect(warnings[0]).not.toContain(digestNonce);
    expect(warnings[0]).not.toContain(digestCnonce);
    expect(warnings[0]).not.toMatch(/[\r\n]/);
    expect(warnings[0]).toContain('[REDACTED]');
    expect(warnings[0].length).toBeLessThanOrEqual(280);
  });

  it('does not return token-shaped session errors in overview JSON', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => 50_000 });
    const token = 'rk_live_abcdefghijkl';
    const brokenStore = Object.assign(
      Object.create(Object.getPrototypeOf(store)),
      store,
      {
        listSessions: async () => {
          throw new Error(token);
        },
      },
    ) as unknown as DurableCoordinationStore;
    const r = makeRes();
    const req = makeReq('GET', '/api/cluster/overview');

    await handleClusterObservabilityApi(req.req, r.res, req.url, {
      coordinationMode: 'primary',
      localReplicaId: 'pod-1',
      store: brokenStore,
      localFallback: {
        localReplicaId: 'pod-1',
        startedAt: 1_000,
        listLocalBots: () => [],
      },
      isAuthorized: () => true,
      jsonRes: r.jsonRes,
    });

    expect(r.read().status).toBe(200);
    expect(r.read().body).not.toContain(token);
    expect(r.read().json?.degradedSections).toContainEqual({
      section: 'sessions',
      error: 'durable_sessions_unavailable',
      reason: 'failed',
    });
    await store.close();
  });

  it('never resolves the lazy versionTag thunk for paths outside /api/cluster/*', async () => {
    const versionTag = vi.fn(() => '3.60.0');
    const deps = {
      coordinationMode: 'disabled' as const,
      localReplicaId: 'local-1',
      localFallback: {
        localReplicaId: 'local-1',
        versionTag,
        startedAt: 1_000,
        listLocalBots: () => [{ larkAppId: 'cli_local', activeSessions: 1, activeTurns: 0 }],
      },
      isAuthorized: () => true,
      jsonRes: () => {},
    };

    // Ordinary request to an unrelated path: the handler declines before any
    // fallback snapshot (and therefore the version derivation) is touched.
    const miss = makeReq('GET', '/api/schedules');
    expect(await handleClusterObservabilityApi(miss.req, {} as ServerResponse, miss.url, deps)).toBe(false);
    expect(versionTag).not.toHaveBeenCalled();

    // A cluster path with a different prefix segment is likewise a miss.
    const clusterMiss = makeReq('GET', '/api/cluster/nope');
    expect(await handleClusterObservabilityApi(clusterMiss.req, {} as ServerResponse, clusterMiss.url, deps)).toBe(false);
    expect(versionTag).not.toHaveBeenCalled();

    // Positive control: the authorized local-fallback overview resolves the
    // thunk exactly once and embeds the tag.
    const rOk = makeRes();
    const ok = makeReq('GET', '/api/cluster/overview');
    await handleClusterObservabilityApi(ok.req, rOk.res, ok.url, { ...deps, jsonRes: rOk.jsonRes });
    expect(rOk.read().status).toBe(200);
    expect(versionTag).toHaveBeenCalledTimes(1);
    expect(rOk.read().body).toContain('"versionTag":"3.60.0"');
  });

  it('serves primary cluster overview, Prometheus/JSON metrics, schedule claims, and 503 on total store outage', async () => {
    const now = 100_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const reg = createDurableReplicaPoolRegistry({ store, ownerId: 'pod-1', now: () => now });
    await reg.publishBotNode({
      replicaId: 'pod-1',
      larkAppId: 'cli_api_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 4,
      activeTurns: 2,
      maxSessions: 20,
      startedAt: 10_000,
      appliedControlGeneration: 0,
    });
    const sched = createDurableScheduleCoordinator({
      store,
      replicaId: 'pod-1',
      ownerId: 'sched-1',
      now: () => now,
    });
    await sched.claimOccurrence({
      task: makeTask('task-a', 'cli_api_a'),
      larkAppId: 'cli_api_a',
      deadlineDue: false,
      runId: 'run-a1',
    });

    const deps = {
      coordinationMode: 'primary' as const,
      localReplicaId: 'pod-1',
      store,
      localFallback: { localReplicaId: 'pod-1', startedAt: 10_000, listLocalBots: () => [] },
      isAuthorized: () => true,
      now: () => now,
    };

    // Accept: text/plain triggers Prometheus format without explicit ?format=prometheus.
    const rAcceptProm = makeRes();
    const ap = makeReq('GET', '/api/cluster/metrics', { accept: 'text/plain; version=0.0.4' });
    await handleClusterObservabilityApi(ap.req, rAcceptProm.res, ap.url, { ...deps, jsonRes: rAcceptProm.jsonRes });
    expect(rAcceptProm.read().status).toBe(200);
    expect(rAcceptProm.read().body).toContain('botmux_cluster_active_sessions 4');
    expect(rAcceptProm.read().body).toContain('botmux_cluster_schedule_claims{state="live_fence"} 1');

    // JSON metrics response.
    const rJsonMetrics = makeRes();
    const jm = makeReq('GET', '/api/cluster/metrics?format=json');
    await handleClusterObservabilityApi(jm.req, rJsonMetrics.res, jm.url, { ...deps, jsonRes: rJsonMetrics.jsonRes });
    expect(rJsonMetrics.read().status).toBe(200);
    expect(rJsonMetrics.read().json).toMatchObject({
      ok: true,
      scope: { kind: 'cluster' },
      summary: { online: 1, totalActiveSessions: 4 },
      schedules: { supported: true, liveFenceClaims: 1 },
    });

    // Schedule claims filtered by larkAppId + taskId.
    const rClaims = makeRes();
    const cl = makeReq('GET', '/api/cluster/schedule-claims?larkAppId=cli_api_a&taskId=task-a&limit=10');
    await handleClusterObservabilityApi(cl.req, rClaims.res, cl.url, { ...deps, jsonRes: rClaims.jsonRes });
    expect(rClaims.read().status).toBe(200);
    expect(rClaims.read().json).toMatchObject({
      ok: true,
      supported: true,
      totalMatched: 1,
      claims: [{ larkAppId: 'cli_api_a', taskId: 'task-a', ownerReplicaId: 'pod-1', state: 'live_fence' }],
    });

    // Total primary store outage -> 503 on both JSON overview and Prometheus scrape.
    const brokenStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async () => { throw new Error('db_unreachable'); },
      listSessions: async () => { throw new Error('db_unreachable'); },
    });
    const rDownJson = makeRes();
    const dj = makeReq('GET', '/api/cluster/overview');
    await handleClusterObservabilityApi(dj.req, rDownJson.res, dj.url, {
      ...deps,
      store: brokenStore,
      jsonRes: rDownJson.jsonRes,
    });
    expect(rDownJson.read().status).toBe(503);
    expect(rDownJson.read().json).toMatchObject({ ok: false, error: 'cluster_observability_unavailable' });

    const rDownProm = makeRes();
    const dp = makeReq('GET', '/api/cluster/metrics?format=prometheus');
    await handleClusterObservabilityApi(dp.req, rDownProm.res, dp.url, {
      ...deps,
      store: brokenStore,
      jsonRes: rDownProm.jsonRes,
    });
    expect(rDownProm.read().status).toBe(503);

    await store.close();
  });

  it('does not 503 when the non-core queues section fails together with two core sections', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:');
    // listAuxiliaryStates failure degrades both replicas and schedules (two core sections);
    // the queues section failing on top must not push the core-failure count to the 503 threshold.
    const brokenStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async () => { throw new Error('aux_down'); },
      readCoordinationQueueStats: async () => { throw new Error('queue_stats_down'); },
    });
    const deps = {
      coordinationMode: 'primary' as const,
      localReplicaId: 'pod-queues',
      store: brokenStore,
      localFallback: { localReplicaId: 'pod-queues', startedAt: 1_000, listLocalBots: () => [] },
      isAuthorized: () => true,
      now: () => 100_000,
    };

    const rOverview = makeRes();
    const overviewReq = makeReq('GET', '/api/cluster/overview');
    await handleClusterObservabilityApi(overviewReq.req, rOverview.res, overviewReq.url, {
      ...deps,
      jsonRes: rOverview.jsonRes,
    });
    expect(rOverview.read().status).toBe(200);
    expect(rOverview.read().json.degradedSections.map((d: { section: string }) => d.section).sort())
      .toEqual(['queues', 'replicas', 'schedules']);
    expect(rOverview.read().json.queues).toMatchObject({ supported: false, alertLevel: 'ok' });

    const rMetrics = makeRes();
    const metricsReq = makeReq('GET', '/api/cluster/metrics?format=prometheus');
    await handleClusterObservabilityApi(metricsReq.req, rMetrics.res, metricsReq.url, {
      ...deps,
      jsonRes: rMetrics.jsonRes,
    });
    expect(rMetrics.read().status).toBe(200);
    expect(rMetrics.read().body).toContain('botmux_cluster_section_degraded{section="queues"} 1');
    expect(rMetrics.read().body).not.toContain('botmux_cluster_durable_inbox_rows');

    await store.close();
  });

  it('stops multi-page scanning on client disconnect and enforces end-to-end request deadline', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:');
    let sessionListCalls = 0;
    let markFirstPageEntered!: () => void;
    let releaseFirstPage!: () => void;
    const firstPageEntered = new Promise<void>(r => { markFirstPageEntered = r; });
    const firstPageGate = new Promise<void>(r => { releaseFirstPage = r; });
    let markHandlerDone!: () => void;
    const handlerDone = new Promise<void>(r => { markHandlerDone = r; });

    const slowPagedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listSessions: async (arg: { afterSessionKey?: string; limit: number }) => {
        sessionListCalls += 1;
        const pageNo = sessionListCalls;
        if (pageNo === 1) {
          markFirstPageEntered();
          await firstPageGate;
        }
        return {
          records: [],
          ...(pageNo < 5 ? { nextSessionKey: `cursor-${pageNo}` } : {}),
        };
      },
    });

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handleClusterObservabilityApi(req, res, url, {
        coordinationMode: 'primary',
        localReplicaId: 'pod-abort',
        store: slowPagedStore,
        localFallback: { localReplicaId: 'pod-abort', startedAt: 1_000, listLocalBots: () => [] },
        isAuthorized: () => true,
        timeoutMs: 5_000,
        jsonRes: (r, status, body) => {
          r.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
          r.end(JSON.stringify(body));
        },
      });
      markHandlerDone();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');

    try {
      // 1. Client aborts during page 1 -> handler stops immediately and never scans pages 2..5!
      const ac = new AbortController();
      const fetchPromise = fetch(`http://127.0.0.1:${addr.port}/api/cluster/overview`, {
        signal: ac.signal,
      }).catch(() => undefined);
      await firstPageEntered;
      expect(sessionListCalls).toBe(1);
      ac.abort();
      await fetchPromise;
      // The disconnect wiring must cancel the scan promptly while page 1's gate is still held;
      // with the wiring removed the 5s deadline would only unblock this near the test timeout.
      const handlerPrompt = await Promise.race([
        handlerDone.then(() => 'done' as const),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 2_000)),
      ]);
      expect(handlerPrompt).toBe('done');
      await handlerDone;
      releaseFirstPage();
      await new Promise(r => setTimeout(r, 20));
      expect(sessionListCalls).toBe(1);

      // 2. End-to-end deadline bounds a hung store and returns 503 promptly.
      let hungTimer: ReturnType<typeof setTimeout> | undefined;
      const hungStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
        listAuxiliaryStates: async () => new Promise<{ records: never[] }>(resolve => {
          hungTimer = setTimeout(() => resolve({ records: [] }), 2_000);
          hungTimer.unref?.();
        }),
        listSessions: async () => new Promise<{ records: never[] }>(resolve => {
          const t = setTimeout(() => resolve({ records: [] }), 2_000);
          t.unref?.();
        }),
      });
      const rTimeout = makeRes();
      const tReq = makeReq('GET', '/api/cluster/overview');
      const started = Date.now();
      await handleClusterObservabilityApi(tReq.req, rTimeout.res, tReq.url, {
        coordinationMode: 'primary',
        localReplicaId: 'pod-timeout',
        store: hungStore,
        localFallback: { localReplicaId: 'pod-timeout', startedAt: 1_000, listLocalBots: () => [] },
        isAuthorized: () => true,
        timeoutMs: 50,
        jsonRes: rTimeout.jsonRes,
      });
      const elapsed = Date.now() - started;
      if (hungTimer) clearTimeout(hungTimer);
      expect(rTimeout.read().status).toBe(503);
      expect(rTimeout.read().json).toMatchObject({ ok: false, error: 'cluster_observability_unavailable' });
      expect(elapsed).toBeLessThan(800);
    } finally {
      // Always release the page-1 gate so a failed timing assertion cannot leave the gated scan hanging.
      releaseFirstPage();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await store.close();
    }
  });

  it('projects failed replicas as null in both JSON exits and skips scans for already-closed requests', async () => {
    const store = new SqliteDurableCoordinationStore(':memory:');
    // Auxiliary listing fails (replicas + schedules sections degrade); canonical sessions still read.
    const auxBroken = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listAuxiliaryStates: async () => { throw new Error('aux_down'); },
    });
    const deps = {
      coordinationMode: 'primary' as const,
      localReplicaId: 'pod-json',
      store: auxBroken,
      localFallback: { localReplicaId: 'pod-json', startedAt: 1_000, listLocalBots: () => [] },
      isAuthorized: () => true,
      now: () => 100_000,
    };

    // JSON metrics exit: failed replicas summary/resources are null, never zero objects.
    const rMetrics = makeRes();
    const metricsReq = makeReq('GET', '/api/cluster/metrics?format=json');
    await handleClusterObservabilityApi(metricsReq.req, rMetrics.res, metricsReq.url, { ...deps, jsonRes: rMetrics.jsonRes });
    expect(rMetrics.read().status).toBe(200);
    expect(rMetrics.read().json).toMatchObject({ ok: true, scope: { kind: 'cluster' } });
    expect(rMetrics.read().json.summary).toBeNull();
    expect(rMetrics.read().json.resources).toBeNull();
    expect(rMetrics.read().json.degradedSections.map((d: { section: string }) => d.section).sort())
      .toEqual(['replicas', 'schedules']);

    // Overview exit spreads the same null projection.
    const rOverview = makeRes();
    const overviewReq = makeReq('GET', '/api/cluster/overview');
    await handleClusterObservabilityApi(overviewReq.req, rOverview.res, overviewReq.url, { ...deps, jsonRes: rOverview.jsonRes });
    expect(rOverview.read().status).toBe(200);
    expect(rOverview.read().json.replicas).toBeNull();
    expect(rOverview.read().json.resources).toBeNull();

    // Request already disconnected before the handler attaches: no store scan and no response.
    let sessionCalls = 0;
    let auxCalls = 0;
    const countingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      listSessions: async () => { sessionCalls += 1; return { records: [] }; },
      listAuxiliaryStates: async () => { auxCalls += 1; return { records: [] }; },
    });
    const closedReq = {
      method: 'GET',
      url: '/api/cluster/overview',
      headers: {},
      aborted: true,
      on() { return closedReq; },
      off() { return closedReq; },
      removeListener() { return closedReq; },
    } as unknown as IncomingMessage;
    const closedRes = {
      setHeader() {},
      on() { return closedRes; },
      off() { return closedRes; },
      removeListener() { return closedRes; },
      destroyed: true,
      writableEnded: false,
      writeHead() { return closedRes; },
      end() { return closedRes; },
    } as unknown as ServerResponse;
    let jsonCalls = 0;
    const handled = await handleClusterObservabilityApi(
      closedReq,
      closedRes,
      new URL('/api/cluster/overview', 'http://127.0.0.1'),
      { ...deps, store: countingStore, jsonRes: () => { jsonCalls += 1; } },
    );
    expect(handled).toBe(true);
    expect(jsonCalls).toBe(0);
    expect(sessionCalls).toBe(0);
    expect(auxCalls).toBe(0);

    await store.close();
  });
});
