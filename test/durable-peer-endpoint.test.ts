import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDurablePeerEndpointRegistry,
  DURABLE_PEER_ENDPOINT_VERSION,
  durablePeerEndpointKey,
  liveDurablePeerEndpoint,
  parseDurablePeerEndpoint,
  resolvePeerForwardEnvConfig,
  startDurablePeerEndpointHeartbeat,
} from '../src/services/durable-peer-endpoint.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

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
});
