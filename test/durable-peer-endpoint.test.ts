import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDurablePeerEndpointRegistry,
  DURABLE_PEER_ENDPOINT_VERSION,
  durablePeerEndpointKey,
  durableTriggerSessionOwnerKey,
  liveDurablePeerEndpoint,
  parseDurablePeerEndpoint,
  resolvePeerForwardEnvConfig,
  startDurablePeerEndpointHeartbeat,
} from '../src/services/durable-peer-endpoint.js';
import type { DurableCoordinationStore } from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  REDACTED_CHILD_ENV_KEYS,
  redactChildEnv,
  scrubExternalMemberEnv,
  stripPeerForwardEnv,
} from '../src/utils/child-env.js';
import { loadDashboardEnvFile } from '../src/utils/dashboard-env.js';

const tempDirs: string[] = [];

function createTestStore(): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-peer-endpoint-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('durable peer endpoint config and validation', () => {
  it('fails closed when BOTMUX_PEER_FORWARD_SECRET is absent or invalid', () => {
    const disabled = resolvePeerForwardEnvConfig({});
    expect(disabled.enabled).toBe(false);
    expect(disabled.secret).toBeUndefined();
    expect(disabled.warnings).toEqual([]);

    const shortSecret = resolvePeerForwardEnvConfig({
      BOTMUX_PEER_FORWARD_SECRET: 'too-short',
      BOTMUX_TERMINAL_ROUTE_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: '18080',
    });
    expect(shortSecret.enabled).toBe(false);
    expect(shortSecret.warnings.some(w => w.includes('16-512'))).toBe(true);

    const spaceSecret = resolvePeerForwardEnvConfig({
      BOTMUX_PEER_FORWARD_SECRET: 'secret with spaces inside 12345',
    });
    expect(spaceSecret.enabled).toBe(false);
    expect(spaceSecret.warnings.some(w => w.includes('whitespace'))).toBe(true);
  });

  it('resolves literal IP host/port with peer overrides and rejects DNS hostnames', () => {
    const fallback = resolvePeerForwardEnvConfig({
      BOTMUX_PEER_FORWARD_SECRET: 'shared-peer-secret-0123456789',
      BOTMUX_TERMINAL_ROUTE_HOST: '10.0.0.12',
      BOTMUX_DASHBOARD_PORT: '8080',
    });
    expect(fallback.enabled).toBe(true);
    expect(fallback.host).toBe('10.0.0.12');
    expect(fallback.port).toBe(8080);
    expect(fallback.warnings).toEqual([]);

    const override = resolvePeerForwardEnvConfig({
      BOTMUX_PEER_FORWARD_SECRET: 'shared-peer-secret-0123456789',
      BOTMUX_TERMINAL_ROUTE_HOST: '10.0.0.12',
      BOTMUX_DASHBOARD_PORT: '8080',
      BOTMUX_PEER_FORWARD_HOST: '::1',
      BOTMUX_PEER_FORWARD_PORT: '19090',
    });
    expect(override.enabled).toBe(true);
    expect(override.host).toBe('::1');
    expect(override.port).toBe(19090);

    const hostnameRejected = resolvePeerForwardEnvConfig({
      BOTMUX_PEER_FORWARD_SECRET: 'shared-peer-secret-0123456789',
      BOTMUX_PEER_FORWARD_HOST: 'peer.internal.example',
      BOTMUX_PEER_FORWARD_PORT: '8080',
    });
    expect(hostnameRejected.enabled).toBe(true);
    expect(hostnameRejected.host).toBeUndefined();
    expect(hostnameRejected.warnings.some(w => w.includes('literal IP'))).toBe(true);
  });

  it('rejects non-literal hosts, bad ports, mismatched identity, and expired or offline records', () => {
    const base = {
      version: DURABLE_PEER_ENDPOINT_VERSION,
      type: 'botmux.replica-pool.peer' as const,
      replicaId: 'replica-a',
      host: '127.0.0.1',
      port: 18081,
      status: 'online' as const,
      heartbeatAt: 1000,
      expiresAt: 20_000,
    };
    expect(parseDurablePeerEndpoint(base).replicaId).toBe('replica-a');
    expect(() => parseDurablePeerEndpoint({ ...base, host: 'localhost' })).toThrow(/literal IP/);
    expect(() => parseDurablePeerEndpoint({ ...base, port: 0 })).toThrow(/TCP port/);
    expect(() => parseDurablePeerEndpoint({ ...base, port: 70_000 })).toThrow(/TCP port/);
    expect(() => parseDurablePeerEndpoint({ ...base, expiresAt: 500 })).toThrow(/expiresAt/);
    expect(() => parseDurablePeerEndpoint(base, { replicaId: 'replica-b' })).toThrow(/mismatch/);

    const key = durablePeerEndpointKey('replica-a');
    expect(liveDurablePeerEndpoint({ stateKey: key, revision: 1, updatedAt: 1000, value: base }, {
      replicaId: 'replica-a',
      now: 5_000,
    })?.port).toBe(18081);

    // Key mismatch must fail closed.
    expect(liveDurablePeerEndpoint({
      stateKey: durablePeerEndpointKey('replica-b'),
      revision: 1,
      updatedAt: 1000,
      value: base,
    }, { now: 5_000 })).toBeUndefined();

    // Self, expired, and offline tombstones are ignored.
    expect(liveDurablePeerEndpoint({ stateKey: key, revision: 1, updatedAt: 1000, value: base }, {
      now: 5_000,
      localReplicaId: 'replica-a',
    })).toBeUndefined();
    expect(liveDurablePeerEndpoint({ stateKey: key, revision: 1, updatedAt: 1000, value: base }, {
      now: 20_000,
    })).toBeUndefined();
    expect(liveDurablePeerEndpoint({
      stateKey: key,
      revision: 1,
      updatedAt: 1000,
      value: { ...base, status: 'offline' },
    }, { now: 5_000 })).toBeUndefined();
  });
});

describe('durable peer endpoint registry and heartbeat', () => {
  it('publishes, resolves, lists live peers, quarantines corrupt records, and retires cleanly', async () => {
    const store = createTestStore();
    try {
      let nowMs = 10_000;
      const registry = createDurablePeerEndpointRegistry({
        store,
        ownerId: 'test-owner',
        now: () => nowMs,
        ttlMs: 30_000,
      });

      const pubA = await registry.publish({ replicaId: 'replica-a', host: '127.0.0.1', port: 18001 });
      const pubB = await registry.publish({ replicaId: 'replica-b', host: '127.0.0.1', port: 18002 });
      expect(pubA.kind).toBe('published');
      expect(pubB.kind).toBe('published');

      // Inject a corrupt record directly under the peer prefix.
      const lease = await store.acquireSessionLease({
        sessionKey: durablePeerEndpointKey('corrupt-replica'),
        ownerId: 'corrupt-writer',
        leaseDurationMs: 10_000,
      });
      expect(lease.kind).toBe('acquired');
      if (lease.kind === 'acquired') {
        await store.writeAuxiliaryState({
          lease: lease.lease,
          expectedRevision: null,
          value: { version: 1, type: 'botmux.replica-pool.peer', replicaId: 'corrupt-replica', host: 'evil.example', port: 80 },
        });
        await store.releaseSessionLease(lease.lease);
      }

      const resolvedB = await registry.resolve('replica-b', 'replica-a');
      expect(resolvedB?.host).toBe('127.0.0.1');
      expect(resolvedB?.port).toBe(18002);
      expect(await registry.resolve('replica-a', 'replica-a')).toBeUndefined();

      const quarantined: string[] = [];
      const liveForA = await registry.listLive({
        localReplicaId: 'replica-a',
        onQuarantine: key => quarantined.push(key),
      });
      expect(liveForA.map(p => p.replicaId)).toEqual(['replica-b']);
      expect(quarantined).toEqual([durablePeerEndpointKey('corrupt-replica')]);

      // Retire writes an offline tombstone so peers stop routing immediately.
      const retired = await registry.retire({ replicaId: 'replica-b', host: '127.0.0.1', port: 18002 });
      expect(retired.kind).toBe('published');
      expect(await registry.resolve('replica-b', 'replica-a')).toBeUndefined();

      // TTL expiry also hides stale records.
      nowMs += 31_000;
      expect(await registry.resolve('replica-a')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('reads legacy trailing-colon peer endpoints and trigger-session owners during rolling upgrades', async () => {
    const store = createTestStore();
    try {
      const now = 100_000;
      const registry = createDurablePeerEndpointRegistry({ store, ownerId: 'legacy-reader', now: () => now, ttlMs: 30_000 });
      const seed = async (stateKey: string, value: Record<string, unknown>) => {
        const lease = await store.acquireSessionLease({ sessionKey: stateKey, ownerId: 'legacy-writer', leaseDurationMs: 10_000 });
        if (lease.kind !== 'acquired') throw new Error('expected legacy write lease');
        await store.writeAuxiliaryState({ lease: lease.lease, expectedRevision: null, value });
        await store.releaseSessionLease(lease.lease);
      };
      await seed(durablePeerEndpointKey('pod-legacy:'), {
        version: DURABLE_PEER_ENDPOINT_VERSION,
        type: 'botmux.replica-pool.peer',
        replicaId: 'pod-legacy:',
        host: '127.0.0.1',
        port: 18091,
        status: 'online',
        heartbeatAt: 90_000,
        expiresAt: 200_000,
      });
      await seed(durableTriggerSessionOwnerKey('sess-legacy'), {
        version: DURABLE_PEER_ENDPOINT_VERSION,
        type: 'botmux.replica-pool.trigger-session',
        sessionId: 'sess-legacy',
        ownerReplicaId: 'pod-legacy:',
        larkAppId: 'cli_a',
        updatedAt: 90_000,
        expiresAt: 200_000,
      });

      expect(await registry.resolve('pod-legacy:')).toMatchObject({ replicaId: 'pod-legacy:', port: 18091 });
      const quarantined: string[] = [];
      const live = await registry.listLive({ onQuarantine: key => quarantined.push(key) });
      expect(live.map(peer => peer.replicaId)).toEqual(['pod-legacy:']);
      expect(quarantined).toEqual([]);
      expect(await registry.resolveTriggerSessionOwner('sess-legacy')).toMatchObject({
        sessionId: 'sess-legacy',
        ownerReplicaId: 'pod-legacy:',
      });
    } finally {
      await store.close();
    }
  });

  it('publishes immediately on heartbeat start and retires on stop()', async () => {
    const store = createTestStore();
    try {
      const registry = createDurablePeerEndpointRegistry({
        store,
        ownerId: 'observer',
      });
      const heartbeat = startDurablePeerEndpointHeartbeat({
        store,
        ownerId: 'hb-replica-a',
        replicaId: 'replica-a',
        host: '127.0.0.1',
        port: 18111,
        heartbeatMs: 5_000,
        ttlMs: 20_000,
      });
      await heartbeat.refreshNow();

      const live = await registry.resolve('replica-a');
      expect(live?.status).toBe('online');
      expect(live?.port).toBe(18111);

      await heartbeat.stop(1_000);
      const afterStop = await registry.resolve('replica-a');
      expect(afterStop).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('prevents a delayed in-flight heartbeat publish from clobbering the graceful-shutdown offline tombstone', async () => {
    const baseStore = createTestStore();
    try {
      let acquireCalls = 0;
      let releaseCalls = 0;
      let releaseFirstAcquire: (() => void) | undefined;
      let notifyRetireReleased: (() => void) | undefined;
      const retireReleased = new Promise<void>(resolve => { notifyRetireReleased = resolve; });
      const delayedStore: DurableCoordinationStore = {
        ...baseStore,
        acquireSessionLease: async input => {
          acquireCalls += 1;
          if (acquireCalls === 1) {
            await new Promise<void>(resolve => { releaseFirstAcquire = resolve; });
          }
          return baseStore.acquireSessionLease(input);
        },
        renewSessionLease: input => baseStore.renewSessionLease(input),
        releaseSessionLease: async lease => {
          const result = await baseStore.releaseSessionLease(lease);
          releaseCalls += 1;
          if (releaseCalls === 1) notifyRetireReleased?.();
          return result;
        },
        readSession: key => baseStore.readSession(key),
        listSessions: input => baseStore.listSessions(input),
        writeSession: input => baseStore.writeSession(input),
        readAuxiliaryState: key => baseStore.readAuxiliaryState(key),
        listAuxiliaryStates: input => baseStore.listAuxiliaryStates(input),
        writeAuxiliaryState: input => baseStore.writeAuxiliaryState(input),
        enqueueInbox: ev => baseStore.enqueueInbox(ev),
        claimNextInbox: input => baseStore.claimNextInbox(input),
        renewInboxClaim: input => baseStore.renewInboxClaim(input),
        completeInboxClaim: claim => baseStore.completeInboxClaim(claim),
        retryInboxClaim: input => baseStore.retryInboxClaim(input),
        enqueueOutbox: input => baseStore.enqueueOutbox(input),
        reserveOutbox: input => baseStore.reserveOutbox(input),
        beginOutboxAttempt: input => baseStore.beginOutboxAttempt(input),
        completeOutboxAttempt: input => baseStore.completeOutboxAttempt(input),
        retryOutboxAttempt: input => baseStore.retryOutboxAttempt(input),
        markOutboxAmbiguous: input => baseStore.markOutboxAmbiguous(input),
        reserveAmbiguousOutbox: input => baseStore.reserveAmbiguousOutbox(input),
        requeueAmbiguousOutbox: input => baseStore.requeueAmbiguousOutbox(input),
        abandonAmbiguousOutbox: input => baseStore.abandonAmbiguousOutbox(input),
        enqueueControlOperation: input => baseStore.enqueueControlOperation(input),
        beginControlOperationAttempt: input => baseStore.beginControlOperationAttempt(input),
        completeControlOperationAttempt: input => baseStore.completeControlOperationAttempt(input),
        retryControlOperationAttempt: input => baseStore.retryControlOperationAttempt(input),
        markControlOperationAmbiguous: input => baseStore.markControlOperationAmbiguous(input),
        reconcileControlOperation: input => baseStore.reconcileControlOperation(input),
        close: () => baseStore.close(),
      };

      const heartbeat = startDurablePeerEndpointHeartbeat({
        store: delayedStore,
        ownerId: 'hb-race',
        replicaId: 'replica-race',
        host: '127.0.0.1',
        port: 18112,
        heartbeatMs: 5_000,
        ttlMs: 20_000,
      });

      const initialPublish = heartbeat.refreshNow();
      const stopped = heartbeat.stop(100);
      // Deterministically let retire finish BOTH its offline write and lease
      // release before the delayed first acquire can proceed. This bypasses the
      // SQLite stale-lease backstop and exercises the generation guard itself.
      await retireReleased;
      releaseFirstAcquire?.();
      await initialPublish;
      await stopped;

      const raw = await baseStore.readAuxiliaryState(durablePeerEndpointKey('replica-race'));
      expect(raw).toBeDefined();
      const parsed = parseDurablePeerEndpoint(raw!.value, { replicaId: 'replica-race' });
      expect(parsed.status).toBe('offline');
    } finally {
      baseStore.close();
    }
  });

  it('loads BOTMUX_PEER_FORWARD_* in Dashboard .env loader while redacting it from every child-process boundary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-peer-env-'));
    tempDirs.push(dir);
    const envPath = join(dir, '.env');
    writeFileSync(envPath, [
      'BOTMUX_PEER_FORWARD_SECRET=super-secret-cluster-key-12345678',
      'BOTMUX_PEER_FORWARD_HOST=127.0.0.1',
      'BOTMUX_PEER_FORWARD_PORT=18999',
      'UNRELATED_THIRD_PARTY_SECRET=should-not-load',
    ].join('\n'));

    const dashboardEnv: NodeJS.ProcessEnv = {};
    loadDashboardEnvFile(envPath, dashboardEnv);
    expect(dashboardEnv.BOTMUX_PEER_FORWARD_SECRET).toBe('super-secret-cluster-key-12345678');
    expect(dashboardEnv.BOTMUX_PEER_FORWARD_HOST).toBe('127.0.0.1');
    expect(dashboardEnv.BOTMUX_PEER_FORWARD_PORT).toBe('18999');
    expect(dashboardEnv.UNRELATED_THIRD_PARTY_SECRET).toBeUndefined();

    // Child processes, tmux wrappers, and external members MUST never see BOTMUX_PEER_FORWARD_*.
    expect(REDACTED_CHILD_ENV_KEYS).toContain('BOTMUX_PEER_FORWARD_SECRET');

    const childEnv = redactChildEnv({
      ...dashboardEnv,
      BOTMUX_PEER_FORWARD_FUTURE_KNOB: 'future-secret',
      PATH: '/usr/bin',
    });
    expect(childEnv.BOTMUX_PEER_FORWARD_SECRET).toBeUndefined();
    expect(childEnv.BOTMUX_PEER_FORWARD_HOST).toBeUndefined();
    expect(childEnv.BOTMUX_PEER_FORWARD_PORT).toBeUndefined();
    expect(childEnv.BOTMUX_PEER_FORWARD_FUTURE_KNOB).toBeUndefined();

    const extEnv: NodeJS.ProcessEnv = { ...dashboardEnv, BOTMUX_PEER_FORWARD_EXTRA: 'x' };
    scrubExternalMemberEnv(extEnv);
    expect(extEnv.BOTMUX_PEER_FORWARD_SECRET).toBeUndefined();
    expect(extEnv.BOTMUX_PEER_FORWARD_EXTRA).toBeUndefined();

    const stripped: NodeJS.ProcessEnv = { ...dashboardEnv };
    stripPeerForwardEnv(stripped);
    expect(stripped.BOTMUX_PEER_FORWARD_SECRET).toBeUndefined();
  });
});
