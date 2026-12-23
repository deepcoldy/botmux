import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableReplicaPoolRegistry } from '../src/services/durable-replica-pool.js';
import { handleReplicaPoolApi, type ReplicaPoolApiDeps } from '../src/dashboard/replica-pool-api.js';

class TestJsonBodyTooLargeError extends Error {}

function makeReq(method: string): IncomingMessage {
  return { method } as IncomingMessage;
}

function captureResponse() {
  let status = 0;
  let body: unknown;
  const jsonRes = (_res: ServerResponse, code: number, payload: unknown) => {
    status = code;
    body = payload;
  };
  return {
    res: {} as ServerResponse,
    jsonRes,
    get status() { return status; },
    get body() { return body; },
  };
}

describe('dashboard replica pool API', () => {
  it('returns local single-node snapshot in disabled mode and rejects drain with 409', async () => {
    const out = captureResponse();
    const deps: ReplicaPoolApiDeps = {
      coordinationMode: 'disabled',
      localReplicaId: 'local-host',
      localFallback: {
        localReplicaId: 'local-host',
        versionTag: '3.60.0',
        startedAt: 1_000,
        now: () => 5_000,
        listLocalBots: () => [{ larkAppId: 'cli_local', activeSessions: 2, activeTurns: 1 }],
        sampleHostMetrics: () => ({ cpuPercent: 12 }),
      },
      isAdminAuthorized: () => true,
      enforceControlCsrf: () => true,
      readJsonBody: async () => ({}),
      isBodyTooLarge: error => error instanceof TestJsonBodyTooLargeError,
      jsonRes: out.jsonRes,
    };

    const handled = await handleReplicaPoolApi(
      makeReq('GET'),
      out.res,
      new URL('http://127.0.0.1/api/replicas'),
      deps,
    );
    expect(handled).toBe(true);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({
      ok: true,
      coordinationMode: 'disabled',
      localReplicaId: 'local-host',
      recommendedTarget: 'local-host',
      summary: { total: 1, online: 1, totalActiveSessions: 2, totalActiveTurns: 1 },
    });

    const drainOut = captureResponse();
    await handleReplicaPoolApi(
      makeReq('POST'),
      drainOut.res,
      new URL('http://127.0.0.1/api/replicas/local-host/drain'),
      { ...deps, jsonRes: drainOut.jsonRes },
    );
    expect(drainOut.status).toBe(409);
    expect(drainOut.body).toEqual({ ok: false, error: 'coordination_not_primary' });
  });

  it('enforces admin auth and CSRF on drain/resume and mutates shared primary control state', async () => {
    const now = 10_000;
    const store = new SqliteDurableCoordinationStore(':memory:', { now: () => now });
    const registry = createDurableReplicaPoolRegistry({ store, ownerId: 'dash', now: () => now });

    await registry.publishBotNode({
      replicaId: 'pod-1',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 4,
      activeTurns: 1,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });
    await registry.publishBotNode({
      replicaId: 'pod-2',
      larkAppId: 'cli_a',
      status: 'serving',
      claimPausedReason: 'none',
      activeSessions: 1,
      activeTurns: 0,
      maxSessions: 10,
      startedAt: 1_000,
      appliedControlGeneration: 0,
    });

    const baseDeps = (overrides: Partial<ReplicaPoolApiDeps> = {}): {
      deps: ReplicaPoolApiDeps;
      out: ReturnType<typeof captureResponse>;
    } => {
      const out = captureResponse();
      return {
        out,
        deps: {
          coordinationMode: 'primary',
          localReplicaId: 'pod-1',
          registry,
          localFallback: {
            localReplicaId: 'pod-1',
            startedAt: 1_000,
            listLocalBots: () => [],
          },
          isAdminAuthorized: () => true,
          enforceControlCsrf: () => true,
          resolveActor: () => 'ou_admin_1',
          readJsonBody: async () => ({ reason: 'release 1.2.3' }),
          isBodyTooLarge: error => error instanceof TestJsonBodyTooLargeError,
          jsonRes: out.jsonRes,
          ...overrides,
        },
      };
    };

    // Non-admin rejected with 403.
    {
      const { deps, out } = baseDeps({ isAdminAuthorized: () => false });
      await handleReplicaPoolApi(makeReq('POST'), out.res, new URL('http://127.0.0.1/api/replicas/pod-1/drain'), deps);
      expect(out.status).toBe(403);
    }

    // Invalid replicaId rejected with 400.
    {
      const { deps, out } = baseDeps();
      await handleReplicaPoolApi(makeReq('POST'), out.res, new URL('http://127.0.0.1/api/replicas/bad::id/drain'), deps);
      expect(out.status).toBe(400);
      expect(out.body).toEqual({ ok: false, error: 'invalid_replica_id' });
    }

    // CSRF rejection writes no control state.
    {
      const { deps, out } = baseDeps();
      deps.enforceControlCsrf = (_req, res) => {
        deps.jsonRes(res, 403, { ok: false, error: 'csrf_forbidden' });
        return false;
      };
      await handleReplicaPoolApi(makeReq('POST'), out.res, new URL('http://127.0.0.1/api/replicas/pod-2/drain'), deps);
      expect(out.status).toBe(403);
      expect(await registry.readControl('pod-2')).toBeUndefined();
    }

    // The production body reader supplies an instanceof predicate, not a
    // subclass name that Error does not set automatically.
    {
      const { deps, out } = baseDeps({
        readJsonBody: async () => { throw new TestJsonBodyTooLargeError('too large'); },
      });
      await handleReplicaPoolApi(makeReq('POST'), out.res, new URL('http://127.0.0.1/api/replicas/pod-2/drain'), deps);
      expect(out.status).toBe(413);
      expect(out.body).toEqual({ ok: false, error: 'body_too_large' });
      expect(await registry.readControl('pod-2')).toBeUndefined();
    }

    // Admin drains pod-2 cleanly.
    {
      const { deps, out } = baseDeps();
      await handleReplicaPoolApi(makeReq('POST'), out.res, new URL('http://127.0.0.1/api/replicas/pod-2/drain'), deps);
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({
        ok: true,
        replicaId: 'pod-2',
        control: {
          replicaId: 'pod-2',
          mode: 'draining',
          generation: 1,
          reason: 'release 1.2.3',
          requestedBy: 'ou_admin_1',
        },
      });
    }

    // GET /api/replicas reflects draining pod-2 and recommends pod-1.
    {
      const { deps, out } = baseDeps();
      await handleReplicaPoolApi(makeReq('GET'), out.res, new URL('http://127.0.0.1/api/replicas'), deps);
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({
        ok: true,
        recommendedTarget: 'pod-1',
        summary: { total: 2, online: 2, serving: 1, draining: 1 },
      });
    }

    // Admin resumes pod-2 -> pod-2 becomes least-loaded recommendedTarget again.
    {
      const { deps, out } = baseDeps({ readJsonBody: async () => ({}) });
      await handleReplicaPoolApi(makeReq('POST'), out.res, new URL('http://127.0.0.1/api/replicas/pod-2/resume'), deps);
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ ok: true, control: { mode: 'serving', generation: 2 } });
    }
    {
      const { deps, out } = baseDeps();
      await handleReplicaPoolApi(makeReq('GET'), out.res, new URL('http://127.0.0.1/api/replicas'), deps);
      expect(out.body).toMatchObject({ ok: true, recommendedTarget: 'pod-2' });
    }

    await store.close();
  });

  it('never resolves the lazy versionTag thunk for routes the handler declines', async () => {
    const versionTag = vi.fn(() => '3.60.0');
    const deps: ReplicaPoolApiDeps = {
      coordinationMode: 'disabled',
      localReplicaId: 'local-host',
      localFallback: {
        localReplicaId: 'local-host',
        versionTag,
        startedAt: 1_000,
        now: () => 5_000,
        listLocalBots: () => [{ larkAppId: 'cli_local', activeSessions: 1, activeTurns: 0 }],
      },
      isAdminAuthorized: () => true,
      enforceControlCsrf: () => true,
      readJsonBody: async () => ({}),
      isBodyTooLarge: error => error instanceof TestJsonBodyTooLargeError,
      jsonRes: () => {},
    };

    // Ordinary request to an unrelated path: the handler declines without
    // touching the thunk (this is the P0 shape — deps are built per request).
    const handled = await handleReplicaPoolApi(
      makeReq('GET'),
      {} as ServerResponse,
      new URL('http://127.0.0.1/api/schedules'),
      deps,
    );
    expect(handled).toBe(false);
    expect(versionTag).not.toHaveBeenCalled();

    // A path under /api/replicas that matches neither the collection nor the
    // action regex is also a miss and must not resolve the thunk.
    const actionMiss = await handleReplicaPoolApi(
      makeReq('GET'),
      {} as ServerResponse,
      new URL('http://127.0.0.1/api/replicas/pod-1/unknown'),
      deps,
    );
    expect(actionMiss).toBe(false);
    expect(versionTag).not.toHaveBeenCalled();

    // Positive control: the matched local-fallback GET resolves the thunk
    // exactly once and embeds the tag in the snapshot.
    const out = captureResponse();
    await handleReplicaPoolApi(
      makeReq('GET'),
      out.res,
      new URL('http://127.0.0.1/api/replicas'),
      { ...deps, jsonRes: out.jsonRes },
    );
    expect(out.status).toBe(200);
    expect(versionTag).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out.body)).toContain('"versionTag":"3.60.0"');
  });
});
