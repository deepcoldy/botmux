/**
 * Route-level wiring for the optional durable webhook idempotency coordinator.
 *
 * The coordinator's own contract is covered in `durable-webhook-idempotency.test.ts`
 * against a real SQLite store. These tests pin the glue in `webhook-routes.ts`:
 * the route actually injects the durable verdict/settle path (not the local map),
 * falls back to the process-local window when the durable inspect throws, and maps
 * the durable `overloaded` verdict to a retryable 503 without dispatching.
 *
 * Plain hand-rolled fakes only (no `vi`), so this file runs on both the Vitest and
 * Bun legs like the coordinator test.
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, afterAll, describe, expect, it } from 'vitest';
import { createDurableWebhookIdempotency } from '../src/services/durable-webhook-idempotency.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

// The route/connector modules resolve their data dir from this env at call time;
// one private dir for the whole file keeps connector state isolated from the host.
const dataDir = mkdtempSync(join(tmpdir(), 'botmux-wh-durable-route-data-'));
process.env.SESSION_DATA_DIR = dataDir;

const servers: Server[] = [];
const stores: SqliteDurableCoordinationStore[] = [];
const coordDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  while (stores.length > 0) stores.pop()!.close();
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  for (const dir of coordDirs) rmSync(dir, { recursive: true, force: true });
});

async function seedTokenConnector(id: string): Promise<void> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret('tok_secret_value');
  upsertConnector({
    id,
    name: 'Durable idempotency route probe',
    enabled: true,
    verify: {
      type: 'token',
      secretRef: secret.ref,
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
    },
    target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_fixed' },
    promptEnvelope: { sourceName: 'probe', headerAllowlist: [], includeRawText: false, maxBodyBytes: 4096 },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  } as never);
}

async function startRouteServer(
  durableIdempotency: unknown,
  proxyToDaemon: (...args: unknown[]) => Promise<{ status: number; text: () => Promise<string> }>,
): Promise<string> {
  const { handleWebhookRoute } = await import('../src/dashboard/webhook-routes.js');
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handleWebhookRoute(req, res, url, {
      proxyToDaemon,
      ...(durableIdempotency ? { durableIdempotency } : {}),
    } as never);
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad test server address');
  return `http://127.0.0.1:${addr.port}`;
}

async function postWithKey(base: string, connectorId: string, key: string, body: unknown) {
  const raw = JSON.stringify(body);
  const res = await fetch(
    `${base}/webhook/${encodeURIComponent(connectorId)}/tok_secret_value?idempotencyKey=${encodeURIComponent(key)}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw },
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function makeProxy(triggerId: string, calls: { count: number }) {
  return async () => {
    calls.count += 1;
    return {
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        triggerId,
        action: 'queued',
        target: { kind: 'turn', chatId: 'oc_fixed' },
      }),
    };
  };
}

function createRealCoordinator() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-wh-durable-route-coord-'));
  coordDirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'));
  stores.push(store);
  return createDurableWebhookIdempotency({ store, ownerId: 'route-dashboard-probe' });
}

describe('webhook route durable idempotency wiring', () => {
  it('uses the durable coordinator for inspect and token-gated settle, collapsing the retry', async () => {
    const coordinator = createRealCoordinator();
    const inspectArgs: unknown[][] = [];
    const settleArgs: unknown[][] = [];
    const realInspect = coordinator.inspect.bind(coordinator);
    const realSettle = coordinator.settle.bind(coordinator);
    // Recording wrapper: proves the route calls the INJECTED durable coordinator,
    // and captures the reservation token handed to settle.
    const wired = {
      inspect: async (...args: unknown[]) => {
        inspectArgs.push(args);
        return realInspect(...(args as Parameters<typeof coordinator.inspect>));
      },
      settle: async (...args: unknown[]) => {
        settleArgs.push(args);
        return realSettle(...(args as Parameters<typeof coordinator.settle>));
      },
    };

    const proxyCalls = { count: 0 };
    await seedTokenConnector('conn_durable_route_wired');
    const base = await startRouteServer(wired, makeProxy('trg_route_durable_1', proxyCalls));

    const body = { alert: 'cpu-high', n: 1 };
    const first = await postWithKey(base, 'conn_durable_route_wired', 'route-key-wired', body);
    expect(first.status).toBe(200);
    expect(first.body.idempotency?.action).toBe('accepted');

    const second = await postWithKey(base, 'conn_durable_route_wired', 'route-key-wired', body);
    expect(second.status).toBe(200);
    expect(second.body.idempotency?.action).toBe('duplicate');
    expect(second.body.idempotency?.firstTriggerId).toBe('trg_route_durable_1');
    expect(proxyCalls.count).toBe(1);

    expect(inspectArgs).toHaveLength(2);
    const successSettle = settleArgs.find(args => args[3] === 'trg_route_durable_1');
    expect(successSettle).toBeDefined();
    // Durable reservations use a random string token; the local path uses a numeric token.
    expect(typeof successSettle![2]).toBe('string');
    expect(successSettle![0]).toBe('conn_durable_route_wired');
    expect(successSettle![1]).toBe('route-key-wired');
  });

  it('falls back to process-local idempotency when durable inspect fails', async () => {
    const throwingCoordinator = {
      inspect: async () => {
        throw new Error('coordination store unavailable');
      },
      settle: async () => undefined,
    };
    const proxyCalls = { count: 0 };
    await seedTokenConnector('conn_durable_route_fallback');
    const base = await startRouteServer(throwingCoordinator, makeProxy('trg_route_fallback_1', proxyCalls));

    const body = { alert: 'disk-full', n: 2 };
    const first = await postWithKey(base, 'conn_durable_route_fallback', 'route-key-fallback', body);
    expect(first.status).toBe(200);
    expect(first.body.idempotency?.action).toBe('accepted');

    const second = await postWithKey(base, 'conn_durable_route_fallback', 'route-key-fallback', body);
    expect(second.status).toBe(200);
    expect(second.body.idempotency?.action).toBe('duplicate');
    expect(second.body.idempotency?.firstTriggerId).toBe('trg_route_fallback_1');
    expect(proxyCalls.count).toBe(1);
  });

  it('returns retryable 503 and dispatches nothing on durable overloaded', async () => {
    const overloadedCoordinator = {
      inspect: async () => ({ kind: 'overloaded', key: 'route-key-overload' }),
      settle: async () => undefined,
    };
    const proxyCalls = { count: 0 };
    await seedTokenConnector('conn_durable_route_overload');
    const base = await startRouteServer(overloadedCoordinator, makeProxy('trg_should_not_run', proxyCalls));

    const response = await postWithKey(base, 'conn_durable_route_overload', 'route-key-overload', { n: 3 });
    expect(response.status).toBe(503);
    expect(proxyCalls.count).toBe(0);
  });

  it('returns retryable 503 and dispatches nothing when join reports overloaded', async () => {
    const joinOverloadedCoordinator = {
      inspect: async () => ({
        kind: 'in_flight',
        key: 'route-key-join-overloaded',
        join: async () => ({ kind: 'overloaded' }),
      }),
      settle: async () => undefined,
    };
    const proxyCalls = { count: 0 };
    await seedTokenConnector('conn_durable_route_join_overloaded');
    const base = await startRouteServer(joinOverloadedCoordinator, makeProxy('trg_should_not_run_join', proxyCalls));

    const response = await postWithKey(base, 'conn_durable_route_join_overloaded', 'route-key-join-overloaded', { n: 4 });
    expect(response.status).toBe(503);
    expect(proxyCalls.count).toBe(0);
  });

  it('does not dispatch when the client disconnects during re-inspection', async () => {
    const key = 'route-key-disconnected';
    let inspections = 0;
    let notifySecondInspect!: () => void;
    const secondInspect = new Promise<void>(resolve => { notifySecondInspect = resolve; });
    let finishSecondInspect!: () => void;
    const secondInspectGate = new Promise<void>(resolve => { finishSecondInspect = resolve; });
    const settleCalls = { count: 0 };
    const coordinator = {
      inspect: async () => {
        inspections += 1;
        if (inspections === 1) {
          return { kind: 'in_flight', key, join: async () => ({ kind: 'released' }) };
        }
        notifySecondInspect();
        await secondInspectGate;
        return { kind: 'first', key, reservationToken: 'token-disconnected' };
      },
      settle: async () => { settleCalls.count += 1; },
    };
    const proxyCalls = { count: 0 };
    await seedTokenConnector('conn_durable_route_disconnected');
    const base = await startRouteServer(coordinator, makeProxy('trg_disconnected_must_not_run', proxyCalls));

    const ac = new AbortController();
    const outcome = fetch(
      `${base}/webhook/conn_durable_route_disconnected/tok_secret_value?idempotencyKey=${key}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ n: 5 }),
        signal: ac.signal,
      },
    ).then(() => ({ completed: true }), () => ({ completed: false }));
    await secondInspect;
    ac.abort();
    expect((await outcome).completed).toBe(false);
    // Let the server receive the socket close before releasing the paused inspect.
    await new Promise(resolve => setTimeout(resolve, 30));
    finishSecondInspect();
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(inspections).toBe(2);
    expect(proxyCalls.count).toBe(0);
    expect(settleCalls.count).toBe(0);
  });
});
