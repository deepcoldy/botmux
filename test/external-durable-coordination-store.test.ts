import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  type DurableCoordinationProviderMethod,
  validateDurableCoordinationProviderResult,
} from '../src/services/durable-coordination-provider-protocol.js';
import type {
  DurableJson,
  SessionLease,
} from '../src/services/durable-coordination.js';
import {
  ExternalDurableCoordinationProviderError,
  ExternalDurableCoordinationStore,
} from '../src/services/external-durable-coordination-store.js';
import { initializeDurableCoordinationRuntime } from '../src/services/durable-coordination-runtime.js';
import { resolveDaemonEnv } from '../src/cli/daemon-lifecycle-env.js';
import { killFixturePid, waitForPidFile } from './helpers/pid-file.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const fixture = resolve('test/fixtures/durable-coordination-provider.ts');
const validAttemptingControlRecord = {
  operationId: 'fixture-control',
  sessionKey: 'session-a',
  payload: { action: 'close' },
  createdAt: 1,
  state: 'attempting',
  originEpoch: 1,
  attempts: 1,
  updatedAt: 2,
} as const;

function providerCommand(extraArgs: string[] = []) {
  const { command, prefixArgs } = tsRunnerPrefix();
  return { command, args: [...prefixArgs, fixture, ...extraArgs] };
}

describe('external durable coordination provider', () => {
  it('handshakes and forwards coordination calls without a shell', async () => {
    const store = await ExternalDurableCoordinationStore.connect(providerCommand());
    expect(store.provider).toBe('fixture');
    // Old providers do not advertise readStoreTime. Durable consumers must treat
    // that as unsupported rather than inferring time from lease arithmetic.
    expect(store.readStoreTime).toBeUndefined();
    expect(store.commitControlOperationCanonical).toBeUndefined();
    const acquisition = await store.acquireSessionLease({
      sessionKey: 'session-a',
      ownerId: 'worker-a',
      leaseDurationMs: 1000,
    });
    expect(acquisition).toEqual({
      kind: 'acquired',
      lease: {
        sessionKey: 'session-a',
        ownerId: 'worker-a',
        epoch: 1,
        leaseUntil: 1234,
      },
    });
    if (acquisition.kind !== 'acquired') throw new Error('expected fixture lease');
    const lease: SessionLease = acquisition.lease;
    await expect(store.enqueueInboxWithLease({
      lease,
      event: {
        eventId: 'event-a',
        partitionKey: 'partition-a',
        payload: { value: 1 },
        visibleAt: 1,
        createdAt: 1,
      },
    })).resolves.toEqual({ kind: 'inserted' });
    const operation = {
      operationId: 'fixture-control',
      sessionKey: 'session-a',
      payload: { action: 'close' },
      createdAt: 1,
    } as const;
    await expect(store.enqueueControlOperation({ lease, operation }))
      .resolves.toEqual({ kind: 'inserted' });
    const begun = await store.beginControlOperationAttempt({
      lease,
      operationId: operation.operationId,
    });
    expect(begun).toMatchObject({
      kind: 'applied',
      record: { operationId: 'fixture-control', state: 'attempting' },
      attempt: { operationId: 'fixture-control', attempt: 1 },
    });
    if (begun.kind !== 'applied') throw new Error('expected fixture control attempt');
    await expect(store.completeControlOperationAttempt({
      attempt: begun.attempt,
      result: { status: 'closed' },
    })).resolves.toMatchObject({ kind: 'applied', record: { state: 'completed' } });
    await expect(store.retryControlOperationAttempt({
      attempt: begun.attempt,
      error: 'not dispatched',
    })).resolves.toMatchObject({ kind: 'applied', record: { state: 'pending' } });
    await expect(store.markControlOperationAmbiguous({
      attempt: begun.attempt,
      error: 'outcome unknown',
    })).resolves.toMatchObject({ kind: 'applied', record: { state: 'ambiguous' } });
    await expect(store.reconcileControlOperation({
      lease,
      operationId: operation.operationId,
      expectedAttempt: 1,
      outcome: {
        kind: 'completed',
        result: { status: 'closed' },
        evidence: { source: 'fixture' },
      },
    })).resolves.toMatchObject({ kind: 'applied', record: { state: 'completed' } });
    await expect(store.readControlOperation('fixture-control'))
      .resolves.toMatchObject({ operationId: 'fixture-control', state: 'completed' });
    await expect(store.readSession('missing')).resolves.toBeUndefined();
    await expect(store.listSessions({ limit: 100 })).resolves.toEqual({
      records: [{
        sessionKey: 'session-a',
        revision: 1,
        value: { status: 'active' },
        updatedAt: 2,
      }],
    });
    await expect(store.readAuxiliaryState('missing')).resolves.toBeUndefined();
    await expect(store.writeAuxiliaryState({
      lease,
      expectedRevision: null,
      value: { type: 'recalls' },
    })).resolves.toMatchObject({
      kind: 'written',
      record: { stateKey: 'session-a', revision: 1, value: { type: 'recalls' } },
    });
    await expect(store.readControlOperation('missing-control')).resolves.toBeUndefined();
    await store.close();
  });

  it('forwards an atomic canonical control commit when the provider advertises it', async () => {
    const store = await ExternalDurableCoordinationStore.connect(providerCommand(['--atomic-control-capability']));
    const commit = store.commitControlOperationCanonical;
    expect(commit).toBeDefined();
    if (!commit) throw new Error('expected atomic control capability');
    await expect(commit({
      lease: { sessionKey: 'session-a', ownerId: 'worker-a', epoch: 1, leaseUntil: 1234 },
      operationId: 'fixture-control',
      expectedRevision: 4,
      value: { type: 'botmux.session.primary' },
      outbox: [],
    })).resolves.toEqual({
      kind: 'written',
      record: {
        sessionKey: 'session-a', revision: 5, value: { type: 'botmux.session.primary' }, updatedAt: 2,
      },
    });
    await store.close();
  });

  it('accepts optional inbox partition metadata while remaining legacy-compatible', () => {
    expect(() => validateDurableCoordinationProviderResult('readInboxOrderingKey', {
      orderingKey: null,
    })).not.toThrow();
    expect(() => validateDurableCoordinationProviderResult('readInboxOrderingKey', {
      orderingKey: null,
      partitionKey: 'lark-message-routing:cli_app:oc_chat',
    })).not.toThrow();
    expect(() => validateDurableCoordinationProviderResult('readInboxOrderingKey', {
      orderingKey: null,
      partitionKey: 7,
    })).toThrow(/invalid readInboxOrderingKey result/);
  });

  it.each([
    ['readStoreTime', -1],
    ['enqueueControlOperation', { kind: 'applied' }],
    ['beginControlOperationAttempt', {
      kind: 'applied',
      record: validAttemptingControlRecord,
      attempt: { operationId: 'fixture-control' },
    }],
    ['completeControlOperationAttempt', { kind: 'applied', record: {} }],
    ['retryControlOperationAttempt', { kind: 'applied', record: {} }],
    ['markControlOperationAmbiguous', { kind: 'applied', record: {} }],
    ['reconcileControlOperation', { kind: 'applied', record: {} }],
    ['commitControlOperationCanonical', { kind: 'written', record: { revision: 'wrong' } }],
    ['readControlOperation', { operationId: '', state: 'completed' }],
    ['listSessions', { records: [{ revision: 'wrong' }] }],
    ['readAuxiliaryState', { revision: 'wrong' }],
    ['writeAuxiliaryState', { kind: 'written', record: { revision: 'wrong' } }],
    ['readInboxStatus', { eventId: '', state: 'completed', updatedAt: 100, completedAt: 100 }],
    ['readInboxStatus', { eventId: 'evt', state: 'unknown', updatedAt: 100 }],
    ['readInboxStatus', { eventId: 'evt', state: 'completed', updatedAt: 1.5, completedAt: 100 }],
    ['readInboxStatus', { eventId: 'evt', state: 'queued', updatedAt: 100, completedAt: 100 }],
    ['readInboxStatus', { eventId: 'evt', state: 'completed', updatedAt: 100, completedAt: -1 }],
  ] satisfies Array<[DurableCoordinationProviderMethod, DurableJson]>)(
    'fails closed on a malformed %s result',
    (method, result) => {
      expect(() => validateDurableCoordinationProviderResult(method, result))
        .toThrow(new RegExp(`invalid ${method} result`));
    },
  );

  it('preserves provider error code and retryability', async () => {
    const store = await ExternalDurableCoordinationStore.connect(providerCommand());
    await expect(store.readSession('provider-error')).rejects.toMatchObject({
      name: 'ExternalDurableCoordinationProviderError',
      code: 'fixture_failure',
      retryable: true,
    } satisfies Partial<ExternalDurableCoordinationProviderError>);
    await store.close();
  });

  it('redacts provider protocol errors before exposing them to daemon callers', async () => {
    const store = await ExternalDurableCoordinationStore.connect(providerCommand());
    const error = await store.readSession('provider-error-secret').catch(value => value);
    expect(error).toBeInstanceOf(ExternalDurableCoordinationProviderError);
    expect(error).toMatchObject({ code: 'fixture_failure', retryable: true });
    expect(error.message).not.toContain('provider-fixture-secret');
    expect(error.message).toBe('tenant_access_token=[redacted]');
    await store.close();
  });

  it('fails closed on a malformed method result', async () => {
    const store = await ExternalDurableCoordinationStore.connect(providerCommand());
    await expect(store.readSession('invalid-result'))
      .rejects.toThrow(/invalid readSession result/);
    await expect(store.listSessions({ limit: 999 }))
      .rejects.toThrow(/invalid listSessions result/);
    await expect(store.readAuxiliaryState('invalid-result'))
      .rejects.toThrow(/invalid readAuxiliaryState result/);
    await store.close();
  });

  it('rejects an incompatible contract version', async () => {
    await expect(ExternalDurableCoordinationStore.connect(providerCommand(['--bad-contract'])))
      .rejects.toThrow(/hello is incompatible/);
  });

  it('fails the store instead of crashing when the provider stops reading its stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-coordination-stdin-closed-'));
    const pidPath = join(dir, 'pid');
    const escaped: unknown[] = [];
    const onUncaught = (error: unknown) => escaped.push(error);
    process.on('uncaughtException', onUncaught);
    let pid: number | undefined;
    try {
      const store = await ExternalDurableCoordinationStore.connect({
        ...providerCommand(['--close-stdin-after-hello']),
        env: { ...process.env, DURABLE_FIXTURE_PID_PATH: pidPath },
        reconnectBaseDelayMs: 0,
      });
      pid = await waitForPidFile(pidPath);

      // The provider closed its stdin before answering hello, so this request
      // hits a pipe nobody reads: EPIPE. The write callback fails the request,
      // and the stream also emits 'error'; without a listener that is thrown at
      // process level, and the daemon has no uncaughtException trap. Bun only
      // reports EPIPE for writes the pipe buffer cannot absorb, so the request
      // is made larger than that.
      await expect(store.readSession('x'.repeat(256 * 1024))).rejects.toThrow();
      // The broken provider process is reaped without crashing the host; a
      // later call attempts reconnection against a fresh child and still never
      // leaks an uncaught exception.
      const alivePid = pid;
      await vi.waitFor(() => {
        expect(() => process.kill(alivePid, 0)).toThrow();
      }, { timeout: 5_000 });
      await expect(store.readSession('x'.repeat(256 * 1024))).rejects.toThrow();
      expect(escaped).toEqual([]);
      store.terminate();
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      if (pid !== undefined) killFixturePid(pid);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when a request times out', async () => {
    const store = await ExternalDurableCoordinationStore.connect({
      ...providerCommand(['--slow']),
      requestTimeoutMs: 100,
    });
    await expect(store.readSession('missing')).rejects.toThrow(/timed out/);
    store.terminate();
  });

  it('isolates a single slow request timeout while sibling in-flight calls succeed and discards the late answer', async () => {
    const warnings: string[] = [];
    const store = await ExternalDurableCoordinationStore.connect({
      ...providerCommand(['--delay-key=slow-key:250']),
      requestTimeoutMs: 120,
      onWarning: message => warnings.push(message),
    });
    const slow = store.readSession('slow-key');
    const fast = store.readSession('fast-key');
    await expect(fast).resolves.toBeUndefined();
    await expect(slow).rejects.toThrow(/timed out/);
    // Wait past the delayed answer (250ms) and verify the provider stays alive
    // and silently discards the late response for the timed-out request id.
    await new Promise(resolve => setTimeout(resolve, 200));
    await expect(store.readSession('after-late')).resolves.toBeUndefined();
    await store.close();
    expect(warnings.some(msg => msg.includes('timed out'))).toBe(true);
  });

  it('exposes readStoreTime only when advertised by provider hello capabilities', async () => {
    const store = await ExternalDurableCoordinationStore.connect(providerCommand(['--store-time-capability']));
    expect(typeof store.readStoreTime).toBe('function');
    await expect(store.readStoreTime!()).resolves.toBe(234);
    await store.close();
  });

  it('exposes readSessionLease only when advertised by provider hello capabilities and redacts stderr', async () => {
    const stderrLines: string[] = [];
    const store = await ExternalDurableCoordinationStore.connect({
      ...providerCommand(['--read-lease-capability', '--emit-stderr']),
      onStderrLine: line => stderrLines.push(line),
    });
    expect(typeof store.readSessionLease).toBe('function');
    await expect(store.readSessionLease!('leased-key')).resolves.toEqual({
      sessionKey: 'leased-key',
      ownerId: 'owner-1',
      epoch: 3,
      leaseUntil: 9_999,
    });
    await expect(store.readSessionLease!('free-key')).resolves.toBeUndefined();
    await vi.waitFor(() => expect(stderrLines.length).toBeGreaterThan(0));
    expect(stderrLines.join('\n')).not.toContain('topsecret');
    expect(stderrLines.join('\n')).toContain('[redacted]');
    await store.close();
  });

  it('exposes deleteAuxiliaryState only when advertised by provider hello capabilities', async () => {
    const legacy = await ExternalDurableCoordinationStore.connect(providerCommand());
    expect(legacy.deleteAuxiliaryState).toBeUndefined();
    await legacy.close();

    const modern = await ExternalDurableCoordinationStore.connect(
      providerCommand(['--delete-auxiliary-capability']),
    );
    expect(typeof modern.deleteAuxiliaryState).toBe('function');
    const lease = { sessionKey: 'auxiliary::k', ownerId: 'o', epoch: 1, leaseUntil: 9_999 };
    await expect(modern.deleteAuxiliaryState!({ lease, expectedRevision: 1 }))
      .resolves.toEqual({ kind: 'deleted' });
    await expect(modern.deleteAuxiliaryState!({ lease, expectedRevision: 2 }))
      .resolves.toEqual({ kind: 'not_found' });
    await expect(modern.deleteAuxiliaryState!({ lease, expectedRevision: 3 }))
      .resolves.toMatchObject({ kind: 'conflict', current: { stateKey: 'auxiliary::k', revision: 9 } });
    await modern.close();
  });

  it('exposes readInboxStatus only when advertised by provider hello capabilities (#4070)', async () => {
    const legacy = await ExternalDurableCoordinationStore.connect(providerCommand());
    expect(legacy.readInboxStatus).toBeUndefined();
    await legacy.close();

    const modern = await ExternalDurableCoordinationStore.connect(
      providerCommand(['--read-inbox-status-capability']),
    );
    expect(typeof modern.readInboxStatus).toBe('function');
    await expect(modern.readInboxStatus!('evt-completed'))
      .resolves.toEqual({ eventId: 'evt-completed', state: 'completed', updatedAt: 100, completedAt: 100 });
    await expect(modern.readInboxStatus!('evt-queued'))
      .resolves.toEqual({ eventId: 'evt-queued', state: 'queued', updatedAt: 100 });
    await expect(modern.readInboxStatus!('evt-claimed'))
      .resolves.toEqual({ eventId: 'evt-claimed', state: 'claimed', updatedAt: 100 });
    await expect(modern.readInboxStatus!('evt-missing'))
      .resolves.toBeUndefined();
    await expect(modern.readInboxStatus!('evt-mismatched'))
      .rejects.toThrow(/mismatched inbox status/);
    await modern.close();
  });

  it('exposes readCoordinationQueueStats only when advertised by provider hello capabilities', async () => {
    const legacy = await ExternalDurableCoordinationStore.connect(providerCommand());
    expect(legacy.readCoordinationQueueStats).toBeUndefined();
    await legacy.close();

    const modern = await ExternalDurableCoordinationStore.connect(
      providerCommand(['--read-queue-stats-capability']),
    );
    expect(typeof modern.readCoordinationQueueStats).toBe('function');
    await expect(modern.readCoordinationQueueStats!()).resolves.toEqual({
      sampledAt: 100_000,
      inbox: { queued: 2, claimed: 1, expiredClaims: 0, completed: 10, oldestQueuedAt: 95_000 },
      outbox: { pending: 1, reserved: 0, attempting: 1, ambiguous: 1, delivered: 20, oldestPendingAt: 98_000, oldestAmbiguousAt: 90_000, expiredReserved: 0, expiredAttempting: 0 },
      controlOperations: { pending: 0, attempting: 0, ambiguous: 0, completed: 5 },
    });
    await modern.close();
  });

  it('rejects a queue-stats provider that advertises the capability but returns the old partial shape', async () => {
    // Fail closed: missing mandatory expired derivations must not be projected
    // as healthy zeros by the summary path.
    const oldShape = await ExternalDurableCoordinationStore.connect(
      providerCommand(['--read-queue-stats-capability', '--read-queue-stats-old-shape']),
    );
    expect(typeof oldShape.readCoordinationQueueStats).toBe('function');
    await expect(oldShape.readCoordinationQueueStats!()).rejects.toThrow(/invalid readCoordinationQueueStats result/);
    await oldShape.close();
  });

  it('exposes pruneTerminalCoordinationRecords only when advertised by provider hello capabilities', async () => {
    const legacy = await ExternalDurableCoordinationStore.connect(providerCommand());
    expect(legacy.pruneTerminalCoordinationRecords).toBeUndefined();
    await legacy.close();

    const modern = await ExternalDurableCoordinationStore.connect(
      providerCommand(['--prune-queues-capability']),
    );
    expect(typeof modern.pruneTerminalCoordinationRecords).toBe('function');
    const lease = { sessionKey: 'auxiliary::queue-gc::lease', ownerId: 'o', epoch: 1, leaseUntil: 9_999 };
    await expect(modern.pruneTerminalCoordinationRecords!({ lease, limitPerTable: 1 }))
      .resolves.toEqual({ kind: 'stale_lease' });
    await expect(modern.pruneTerminalCoordinationRecords!({ lease, inboxCompletedBefore: 100, limitPerTable: 2 }))
      .resolves.toEqual({
        kind: 'pruned',
        inboxDeleted: 3,
        hasMore: true,
      });
    await expect(modern.pruneTerminalCoordinationRecords!({ lease, inboxCompletedBefore: 100, limitPerTable: 10 }))
      .resolves.toEqual({
        kind: 'pruned',
        inboxDeleted: 3,
        hasMore: false,
      });
    await modern.close();
  });
});

describe('durable coordination runtime configuration', () => {
  it.each([
    undefined,
    '',
    '   ',
  ])('treats an absent or blank coordination mode as disabled (%#)', async mode => {
    await expect(initializeDurableCoordinationRuntime({
      ...(mode === undefined ? {} : { BOTMUX_COORDINATION_MODE: mode }),
    })).resolves.toBeUndefined();
  });

  it('accepts the lifecycle default environment as disabled', async () => {
    await expect(initializeDurableCoordinationRuntime(resolveDaemonEnv({})))
      .resolves.toBeUndefined();
  });

  it('rejects unsupported non-empty coordination modes and keeps primary fail-closed', async () => {
    await expect(initializeDurableCoordinationRuntime({ BOTMUX_COORDINATION_MODE: 'unexpected' }))
      .rejects.toThrow(/must be disabled, shadow, or primary/);
    await expect(initializeDurableCoordinationRuntime({ BOTMUX_COORDINATION_MODE: 'primary' }))
      .rejects.toThrow(/primary is unavailable/);
  });

  it('starts a shadow provider from an absolute executable plus JSON args', async () => {
    const { command, args } = providerCommand();
    const runtime = await initializeDurableCoordinationRuntime({
      ...process.env,
      BOTMUX_COORDINATION_MODE: 'shadow',
      BOTMUX_COORDINATION_PROVIDER_BIN: command,
      BOTMUX_COORDINATION_PROVIDER_ARGS_JSON: JSON.stringify(args),
    });
    expect(runtime?.mode).toBe('shadow');
    expect(runtime?.provider).toBe('fixture');
    await runtime?.close();
  });

  it('starts primary only when the fully-wired daemon explicitly opts in', async () => {
    const { command, args } = providerCommand();
    const runtime = await initializeDurableCoordinationRuntime({
      ...process.env,
      BOTMUX_COORDINATION_MODE: 'primary',
      BOTMUX_COORDINATION_PROVIDER_BIN: command,
      BOTMUX_COORDINATION_PROVIDER_ARGS_JSON: JSON.stringify(args),
    }, { allowPrimary: true });
    expect(runtime?.mode).toBe('primary');
    await runtime?.close();
  });

  it('rejects relative provider executables before spawn', async () => {
    await expect(initializeDurableCoordinationRuntime({
      BOTMUX_COORDINATION_MODE: 'shadow',
      BOTMUX_COORDINATION_PROVIDER_BIN: './provider',
    })).rejects.toThrow(/absolute executable path/);
  });
});
