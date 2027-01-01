import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { sameTrustedPrincipal } from '../src/core/active-turn-authority.js';
import { managedTurnEpochValue, noteManagedTurnPublication, beginManagedTurnOriginPending, hasManagedTurnOriginPending, settleManagedTurnOriginPending } from '../src/core/managed-turn-epoch.js';
import type { DaemonSession } from '../src/core/types.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

it('advances the daemon epoch only for a distinct turn-bearing execution', async () => {
  const worker = { send: vi.fn(), connected: true, killed: false };
  const ds = {
    session: { sessionId: 'epoch-session', status: 'active', cliId: 'claude-code' },
    worker, workerGeneration: 1,
  } as unknown as DaemonSession;
  const handle = loadWorkerPoolMessageHandlers(['managed_turn_origin'], {
    ds, worker, workerGeneration: 1, t: 'epoch-test', botCfg: {},
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    randomBytes, currentGatewayCallerOpenId: () => undefined, sameTrustedPrincipal,
    noteManagedTurnPublication,
    currentTurnProcessIdentities: () => undefined, noteTurnDispatchAttempt: () => {},
    ensureAutomaticTaskContinuationLease: () => {}, sessionController: undefined,
  });
  const publish = async (turnId?: string, identityTurnId?: string, dispatchAttempt?: number) => {
    await handle({
      type: 'managed_turn_origin', sessionId: 'epoch-session',
      capability: randomBytes(32).toString('hex'),
      ...(turnId ? { turnId } : {}),
      ...(identityTurnId ? { identityTurnId } : {}),
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    });
  };

  expect(managedTurnEpochValue(ds)).toBe(0);
  await publish('om_a');
  expect(managedTurnEpochValue(ds)).toBe(1);
  await publish('om_a'); // Same-execution capability rotation is not a successor.
  expect(managedTurnEpochValue(ds)).toBe(1);
  await publish('om_a', 'om_a', 1);
  expect(managedTurnEpochValue(ds)).toBe(2);
  await publish('om_envelope_alias', 'om_a', 1); // Same logical execution envelope.
  expect(managedTurnEpochValue(ds)).toBe(2);

  ds.managedTurnOrigin = undefined; // Revocation does not move the epoch backwards.
  expect(managedTurnEpochValue(ds)).toBe(2);
  await publish('om_b');
  expect(managedTurnEpochValue(ds)).toBe(3);
  await publish(); // Anonymous residue/capability rotation has no turn epoch.
  expect(managedTurnEpochValue(ds)).toBe(3);
});

it('clears pending on out-of-order settlement without rolling back the epoch', () => {
  const ds = { session: { sessionId: 'pending-epoch' } } as DaemonSession;
  const first = beginManagedTurnOriginPending(ds, { turnId: 'om_first' }, 'event-first');
  noteManagedTurnPublication(ds, { turnId: 'om_first' });
  const second = beginManagedTurnOriginPending(ds, { turnId: 'om_second' }, 'event-second');
  noteManagedTurnPublication(ds, { turnId: 'om_second' });
  expect(beginManagedTurnOriginPending(ds, { turnId: 'om_second' }, 'event-second')).toBe(second);
  expect(hasManagedTurnOriginPending(ds)).toBe(true);
  expect(managedTurnEpochValue(ds)).toBe(2);

  settleManagedTurnOriginPending(ds, first);
  expect(hasManagedTurnOriginPending(ds)).toBe(true);
  expect(managedTurnEpochValue(ds)).toBe(2);
  settleManagedTurnOriginPending(ds, second);
  expect(hasManagedTurnOriginPending(ds)).toBe(false);
  expect(managedTurnEpochValue(ds)).toBe(2);

  // A rejected publication cannot strand later ownerless admissions either:
  // their baseline is the latest epoch, and pending reaches zero on every path.
  const third = beginManagedTurnOriginPending(ds, { turnId: 'om_third' }, 'event-third');
  noteManagedTurnPublication(ds, { turnId: 'om_third' });
  settleManagedTurnOriginPending(ds, third);
  expect(hasManagedTurnOriginPending(ds)).toBe(false);
  expect(managedTurnEpochValue(ds)).toBe(3);

  const oldRevoke = beginManagedTurnOriginPending(ds, {
    type: 'managed_turn_origin_revoked', turnId: 'om_second',
  }, 'event-old-revoke');
  expect(hasManagedTurnOriginPending(ds)).toBe(true);
  expect(managedTurnEpochValue(ds)).toBe(3);
  settleManagedTurnOriginPending(ds, oldRevoke);
  expect(hasManagedTurnOriginPending(ds)).toBe(false);
  expect(managedTurnEpochValue(ds)).toBe(3);
});

it('prunes deferred events from the old worker generation and rebuilds the fence on replay', () => {
  const ds = { session: { sessionId: 'pending-generation' }, workerGeneration: 1 } as DaemonSession;
  const first = beginManagedTurnOriginPending(ds, { turnId: 'om_old' }, 'event-old');
  expect(hasManagedTurnOriginPending(ds)).toBe(true);

  ds.workerGeneration = 2;
  expect(hasManagedTurnOriginPending(ds)).toBe(false);
  const replacement = beginManagedTurnOriginPending(ds, { turnId: 'om_old' }, 'event-old');
  expect(replacement).not.toBe(first);
  expect(replacement.generation).toBe(2);
  expect(hasManagedTurnOriginPending(ds)).toBe(true);
  settleManagedTurnOriginPending(ds, replacement);
  expect(hasManagedTurnOriginPending(ds)).toBe(false);
});

it('does not advance the epoch for an ingest-rejected publication', async () => {
  const worker = { send: vi.fn(), connected: true, killed: false };
  const ds = {
    session: { sessionId: 'epoch-reject', status: 'active', cliId: 'claude-code' },
    worker, workerGeneration: 1,
  } as unknown as DaemonSession;
  const scope: any = {
    ds, worker, workerGeneration: 1, contractWorker: {},
    sessionController: { ingest: vi.fn(() => ({ kind: 'reject', reason: 'stale_publication' })), ref: {}, store: {} },
    logger: { warn: vi.fn(), debug: vi.fn(), error: vi.fn(), info: vi.fn() }, t: 'epoch-reject',
  };
  await loadWorkerPoolClosure('handleWorkerMessage', scope)({
    type: 'managed_turn_origin', sessionId: 'epoch-reject', turnId: 'om_stale', capability: 'stale-capability',
  });
  expect(managedTurnEpochValue(ds)).toBe(0);
});
