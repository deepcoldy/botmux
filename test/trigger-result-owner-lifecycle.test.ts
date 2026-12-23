import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTriggerPeerRouter } from '../src/dashboard/trigger-peer-routing.js';
import { createPeerTriggerForwardHandler } from '../src/services/durable-peer-forward.js';
import {
  createDurablePeerEndpointRegistry,
  durableTriggerSessionOwnerKey,
  parseDurableTriggerSessionOwner,
} from '../src/services/durable-peer-endpoint.js';
import { createDurableReplicaPoolRegistry } from '../src/services/durable-replica-pool.js';
import { createDurableTerminalRouteRegistry } from '../src/services/durable-terminal-route.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const SECRET = 'probe-result-owner-lifecycle-0123456789';
const dirs: string[] = [];
const servers: Server[] = [];
const stores: SqliteDurableCoordinationStore[] = [];

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  while (stores.length) stores.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('durable trigger-result owner lifecycle', () => {
  it('keeps completed results queryable and renews ownership after terminal and owner leases expire', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-result-owner-lifecycle-'));
    dirs.push(dir);
    let nowMs = Date.now();
    const clock = { now: () => nowMs };
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: clock.now });
    stores.push(store);
    const peerEndpoints = createDurablePeerEndpointRegistry({
      store,
      ownerId: 'result-owner-lifecycle',
      now: clock.now,
      ttlMs: 300_000,
    });
    const terminalRoute = createDurableTerminalRouteRegistry({
      store,
      ownerId: 'terminal-result-lifecycle',
      now: clock.now,
      ttlMs: 5_000,
    });
    let ownerQueries = 0;
    const handler = createPeerTriggerForwardHandler({
      enabled: true,
      secret: SECRET,
      localReplicaId: 'replica-b',
      clock,
      isShuttingDown: () => false,
      isDraining: () => false,
      hasLocalLiveSession: () => false,
      dispatchLocal: async () => { throw new Error('not a trigger dispatch'); },
      queryLocalTriggerResult: async ({ sessionId, triggerId }) => {
        ownerQueries += 1;
        return {
          status: 200,
          bodyText: JSON.stringify({
            ok: true,
            state: 'completed',
            triggerId,
            target: { kind: 'turn', sessionId },
            output: { content: 'persisted completed output' },
          }),
        };
      },
    });
    const server = createServer((req, res) => {
      void handler.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).catch(error => {
        res.writeHead(500).end(String(error));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const publishPeer = () => peerEndpoints.publish({ replicaId: 'replica-b', host: '127.0.0.1', port });
    await publishPeer();
    await terminalRoute.publish({
      larkAppId: 'cli_bot_a',
      sessionId: 'sess-completed',
      ownerInstanceId: 'replica-b',
      host: '127.0.0.1',
      port,
    });
    const router = createTriggerPeerRouter({
      localReplicaId: 'replica-a',
      secret: SECRET,
      peerEndpoints,
      replicaPool: createDurableReplicaPoolRegistry({ store, ownerId: 'pool-lifecycle', now: clock.now }),
      terminalRoute,
      clock,
      isShuttingDown: () => false,
      hasLocalBot: () => true,
      hasLocalLiveSession: () => false,
      dispatchLocal: async () => { throw new Error('unexpected local dispatch'); },
      snapshotCacheTtlMs: 0,
    });
    const input = { sessionId: 'sess-completed', triggerId: 'trg-completed' };

    const whileLive = await router.queryTriggerResult(input);
    expect(whileLive?.status).toBe(200);
    // Start the short test lease only AFTER the live-route query, so its renewal
    // cannot accidentally hide the expiry scenario under test.
    expect(await peerEndpoints.publishTriggerSessionOwner({
      sessionId: 'sess-completed',
      ownerReplicaId: 'replica-b',
      larkAppId: 'cli_bot_a',
      ttlMs: 10_000,
    })).toBe(true);

    // Both original leases are now expired. Expiry must not erase ownership:
    // the owner is revalidated, the completed result returned, and the lease renewed.
    nowMs += 11_000;
    await publishPeer();
    const afterBothExpired = await router.queryTriggerResult(input);
    expect(afterBothExpired?.status).toBe(200);
    let ownerRecord = await store.readAuxiliaryState(durableTriggerSessionOwnerKey('sess-completed'));
    expect(parseDurableTriggerSessionOwner(ownerRecord!.value).expiresAt).toBeGreaterThan(nowMs);

    // Advancing beyond the renewed lease still is not authoritative absence.
    nowMs += 31 * 24 * 60 * 60_000;
    await publishPeer();
    const afterRenewedLeaseExpired = await router.queryTriggerResult(input);
    expect(afterRenewedLeaseExpired?.status).toBe(200);
    expect(afterRenewedLeaseExpired?.bodyText).toContain('persisted completed output');
    ownerRecord = await store.readAuxiliaryState(durableTriggerSessionOwnerKey('sess-completed'));
    expect(parseDurableTriggerSessionOwner(ownerRecord!.value).expiresAt).toBeGreaterThan(nowMs);
    expect(ownerQueries).toBe(3);

    await peerEndpoints.retire({ replicaId: 'replica-b', host: '127.0.0.1', port });
    const ownerOffline = await router.queryTriggerResult(input);
    expect(ownerOffline?.status).toBe(503);
    expect(ownerOffline?.bodyText).toContain('peer_forward_failed');
    expect(ownerQueries).toBe(3);
  });

  it('does not let a late response renew an expired owner over a newer committed owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-result-owner-fence-'));
    dirs.push(dir);
    let nowMs = Date.now();
    const clock = { now: () => nowMs };
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: clock.now });
    stores.push(store);
    const peerEndpoints = createDurablePeerEndpointRegistry({
      store,
      ownerId: 'result-owner-fence',
      now: clock.now,
      ttlMs: 300_000,
    });
    let releaseOldResponse!: () => void;
    let markOldQueryStarted!: () => void;
    const oldQueryStarted = new Promise<void>(resolve => { markOldQueryStarted = resolve; });
    const oldResponseGate = new Promise<void>(resolve => { releaseOldResponse = resolve; });
    let oldQueries = 0;
    let newQueries = 0;

    const startPeer = async (replicaId: 'replica-old' | 'replica-new') => {
      const handler = createPeerTriggerForwardHandler({
        enabled: true,
        secret: SECRET,
        localReplicaId: replicaId,
        clock,
        isShuttingDown: () => false,
        isDraining: () => false,
        hasLocalLiveSession: () => false,
        dispatchLocal: async () => { throw new Error('not a trigger dispatch'); },
        queryLocalTriggerResult: async ({ sessionId, triggerId }) => {
          if (replicaId === 'replica-old') {
            oldQueries += 1;
            markOldQueryStarted();
            await oldResponseGate;
          } else {
            newQueries += 1;
          }
          return {
            status: 200,
            bodyText: JSON.stringify({
              ok: true,
              state: 'completed',
              triggerId,
              target: { kind: 'turn', sessionId },
              output: { content: `result from ${replicaId}` },
            }),
          };
        },
      });
      const server = createServer((req, res) => {
        void handler.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).catch(error => {
          res.writeHead(500).end(String(error));
        });
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return { port: (server.address() as AddressInfo).port };
    };
    const oldPeer = await startPeer('replica-old');
    const newPeer = await startPeer('replica-new');
    await peerEndpoints.publish({ replicaId: 'replica-old', host: '127.0.0.1', port: oldPeer.port });
    await peerEndpoints.publish({ replicaId: 'replica-new', host: '127.0.0.1', port: newPeer.port });
    expect(await peerEndpoints.publishTriggerSessionOwner({
      sessionId: 'sess-completed',
      ownerReplicaId: 'replica-old',
      larkAppId: 'cli_bot_a',
      ttlMs: 10_000,
    })).toBe(true);
    const router = createTriggerPeerRouter({
      localReplicaId: 'replica-a',
      secret: SECRET,
      peerEndpoints,
      replicaPool: createDurableReplicaPoolRegistry({ store, ownerId: 'pool-fence', now: clock.now }),
      clock,
      isShuttingDown: () => false,
      hasLocalBot: () => true,
      hasLocalLiveSession: () => false,
      dispatchLocal: async () => { throw new Error('unexpected local dispatch'); },
      snapshotCacheTtlMs: 0,
    });
    const input = { sessionId: 'sess-completed', triggerId: 'trg-completed' };

    const oldPollPromise = router.queryTriggerResult(input);
    await oldQueryStarted;
    // A newer dispatch commits its owner replacement while the old response is
    // still in flight. The old 200 may return, but must not overwrite revision 2.
    expect(await peerEndpoints.publishTriggerSessionOwner({
      sessionId: 'sess-completed',
      ownerReplicaId: 'replica-new',
      larkAppId: 'cli_bot_a',
    })).toBe(true);
    releaseOldResponse();
    const oldPoll = await oldPollPromise;
    expect(oldPoll?.status).toBe(200);

    const record = await store.readAuxiliaryState(durableTriggerSessionOwnerKey('sess-completed'));
    expect(parseDurableTriggerSessionOwner(record!.value).ownerReplicaId).toBe('replica-new');
    const newPoll = await router.queryTriggerResult(input);
    expect(newPoll?.status).toBe(200);
    expect(newPoll?.bodyText).toContain('result from replica-new');
    expect(oldQueries).toBe(1);
    expect(newQueries).toBe(1);
  });
});
