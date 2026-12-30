import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { sameTrustedPrincipal } from '../src/core/active-turn-authority.js';
import { managedTurnEpochValue, noteManagedTurnPublication } from '../src/core/managed-turn-epoch.js';
import type { DaemonSession } from '../src/core/types.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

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
