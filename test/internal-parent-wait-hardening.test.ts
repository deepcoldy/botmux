import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InternalParentWaitCoordinator,
  InternalParentWaitStore,
  type InternalParentWaitHost,
  type InternalWaitRequest,
  type InternalWaitTurn,
} from '../src/core/internal-parent-wait.js';

const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const turnTuple = (key: InternalWaitTurn) => [key.larkAppId, key.sessionId, key.turnId, key.dispatchAttempt ?? null];

function makeRequest(overrides: Partial<InternalWaitRequest> = {}): InternalWaitRequest {
  const base: InternalWaitRequest = {
    parentTaskId: 'parent-1',
    planRevision: 1,
    turn: { larkAppId: 'app-1', sessionId: 'sess-1', turnId: 'om_orig_1', dispatchAttempt: 1 },
    origin: {
      chatId: 'oc_chat_1',
      rootMessageId: 'om_root_1',
      sourceMessageId: 'om_orig_1',
      requesterOpenId: 'ou_user_1',
      authContextRef: 'host-ref-1',
    },
    execution: {
      workerGeneration: 1,
      nativeSessionId: 'native-sess-1',
      nativeTurnId: 'native-turn-1',
      runtimeBindingId: 'binding-1',
    },
  };
  return {
    ...base,
    ...overrides,
    turn: { ...base.turn, ...overrides.turn },
    origin: { ...base.origin, ...overrides.origin },
    execution: { ...base.execution, ...overrides.execution },
  };
}

function fixture(overrides: Partial<InternalParentWaitHost> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-parent-wait-hardening-'));
  dirs.push(dir);
  const store = new InternalParentWaitStore(dir);
  const host: InternalParentWaitHost = {
    interruptExactTurn: vi.fn(async () => 'confirmed' as const),
    probeTerminal: vi.fn(async () => 'confirmed' as const),
    sessionState: vi.fn(() => 'idle' as const),
    dispatchWake: vi.fn(async (_record, controls) => (controls.beforeDispatch() ? 'accepted' : 'refused')),
    probeWake: vi.fn(async () => 'unknown' as const),
    ...overrides,
  };
  return { dir, store, host, coordinator: new InternalParentWaitCoordinator(store, host) };
}

function waitFilePath(dir: string, turn: InternalWaitTurn): string {
  return join(dir, 'internal-parent-wait-v1', `${hash(turnTuple(turn))}.json`);
}

function ownershipFilePath(dir: string, appId: string, parentTaskId: string): string {
  return join(dir, 'internal-parent-ownership-v1', `${hash([appId, parentTaskId])}.json`);
}

function nativeAcceptancePath(dir: string, turn: InternalWaitTurn): string {
  return join(dir, 'internal-parent-native-v1', `${hash(turnTuple(turn))}.json`);
}

function nativeTerminalPath(dir: string, turn: InternalWaitTurn): string {
  return join(dir, 'internal-parent-native-terminal-v1', `${hash(turnTuple(turn))}.json`);
}

function readOwnershipDoc(dir: string, appId: string, parentTaskId: string): Record<string, any> {
  return JSON.parse(readFileSync(ownershipFilePath(dir, appId, parentTaskId), 'utf8'));
}

describe('ownership TOCTOU, lock ordering, and monotonic claim transitions', () => {
  it('concurrent cancellation racing claimWake does not leave a phantom claimed entry in ownership', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-cancel-race', 300).wake!;

    const origRead = store.read.bind(store);
    let cancelledOnce = false;
    vi.spyOn(store, 'read').mockImplementation(key => {
      const value = origRead(key);
      if (!cancelledOnce) {
        cancelledOnce = true;
        // Simulate another process cancelling after claimWake's pre-lock read and before mutate acquires the wait lock.
        new InternalParentWaitStore(dir).markCancelled(req.turn, undefined, 350);
      }
      return value;
    });

    expect(store.claimWake(req.turn, wake.stableTurnId, 400)).toBe(false);
    expect(origRead(req.turn)?.phase).toBe('cancelled_waiting_delivery');
    const doc = readOwnershipDoc(dir, req.turn.larkAppId, req.parentTaskId);
    expect(doc.claims[hash('intent-cancel-race')]).toBeUndefined();
  });

  it('concurrent cancellation racing settleWake is an idempotent no-op and does not mutate ownership', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-settle-race', 300).wake!;
    expect(store.claimWake(req.turn, wake.stableTurnId, 400)).toBe(true);

    const beforeOwnership = readFileSync(ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId), 'utf8');
    const origRead = store.read.bind(store);
    let cancelledOnce = false;
    vi.spyOn(store, 'read').mockImplementation(key => {
      const value = origRead(key);
      if (!cancelledOnce) {
        cancelledOnce = true;
        new InternalParentWaitStore(dir).markCancelled(req.turn, undefined, 450);
      }
      return value;
    });

    expect(() => store.settleWake(req.turn, wake.stableTurnId, 'accepted', 500)).not.toThrow();
    expect(origRead(req.turn)?.phase).toBe('cancelled_waiting_delivery');
    expect(readFileSync(ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId), 'utf8')).toBe(beforeOwnership);
  });

  it('concurrent cancellation racing recordWakeAcceptance throws and leaves ownership unpolluted', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-accept-race', 300).wake!;
    expect(store.claimWake(req.turn, wake.stableTurnId, 400)).toBe(true);

    const beforeOwnership = readFileSync(ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId), 'utf8');
    const origRead = store.read.bind(store);
    let cancelledOnce = false;
    vi.spyOn(store, 'read').mockImplementation(key => {
      const value = origRead(key);
      if (!cancelledOnce) {
        cancelledOnce = true;
        new InternalParentWaitStore(dir).markCancelled(req.turn, undefined, 450);
      }
      return value;
    });

    expect(() =>
      store.recordWakeAcceptance(req.turn, wake.stableTurnId, { sessionId: 'cold-1', workerGeneration: 2, dispatchAttempt: 1 }, 500),
    ).toThrow(/without issuance/);
    expect(readFileSync(ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId), 'utf8')).toBe(beforeOwnership);
  });

  it('settleWake refuses to downgrade an accepted claim to refused and rejects accepting a refused claim', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-monotonic', 300).wake!;
    expect(store.claimWake(req.turn, wake.stableTurnId, 400)).toBe(true);
    store.settleWake(req.turn, wake.stableTurnId, 'accepted', 500);

    // Resumed record + accepted claim cannot be downgraded to refused.
    expect(() => store.settleWake(req.turn, wake.stableTurnId, 'refused', 600)).toThrow(/downgrade/);
    expect(store.read(req.turn)?.phase).toBe('resumed');
    expect(readOwnershipDoc(dir, req.turn.larkAppId, req.parentTaskId).claims[hash('intent-monotonic')].phase).toBe('accepted');

    // Even if a crash left the wait file at 'issuing' while ownership journal already recorded 'accepted',
    // settleWake('refused') must still refuse to downgrade.
    const waitPath = waitFilePath(dir, req.turn);
    const row = JSON.parse(readFileSync(waitPath, 'utf8'));
    row.phase = 'issuing';
    delete row.wake.acceptedAt;
    writeFileSync(waitPath, JSON.stringify(row));
    expect(() => store.settleWake(req.turn, wake.stableTurnId, 'refused', 700)).toThrow(/downgrade/);
    expect(readOwnershipDoc(dir, req.turn.larkAppId, req.parentTaskId).claims[hash('intent-monotonic')].phase).toBe('accepted');

    // Conversely, if ownership claim is already 'refused' while wait file lagged in 'issuing',
    // settleWake('accepted') must reject promoting a refused claim.
    const ownerPath = ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId);
    const ownerDoc = JSON.parse(readFileSync(ownerPath, 'utf8'));
    ownerDoc.claims[hash('intent-monotonic')].phase = 'refused';
    delete ownerDoc.claims[hash('intent-monotonic')].acceptedAt;
    writeFileSync(ownerPath, JSON.stringify(ownerDoc));
    expect(() => store.settleWake(req.turn, wake.stableTurnId, 'accepted', 800)).toThrow(/not in claimed state/);
  });

  it('recordWakeAcceptance rejects refused claims, enforces journal dispatch, strips extra keys, and compares key-order-agnostically', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-exec-norm', 300).wake!;
    const dispatch = { sessionId: 'cold-s', workerGeneration: 3, dispatchAttempt: 2, bootId: 'boot-1' };
    expect(store.claimWake(req.turn, wake.stableTurnId, 400, dispatch)).toBe(true);

    // Reject whitespace sessionId.
    expect(() =>
      store.recordWakeAcceptance(req.turn, wake.stableTurnId, { sessionId: '   ', workerGeneration: 3, dispatchAttempt: 2 }, 410),
    ).toThrow(/invalid wake execution/);

    // Strip wait record's dispatch to prove prior.dispatch from ownership journal is still enforced.
    const waitPath = waitFilePath(dir, req.turn);
    const waitJson = JSON.parse(readFileSync(waitPath, 'utf8'));
    delete waitJson.wake.dispatch;
    writeFileSync(waitPath, JSON.stringify(waitJson));
    expect(() =>
      store.recordWakeAcceptance(req.turn, wake.stableTurnId, { sessionId: 'wrong-s', workerGeneration: 3, dispatchAttempt: 2 }, 420),
    ).toThrow(/dispatch mismatch/);

    // Accept with extra unknown properties; verify only whitelisted fields are persisted.
    const dirtyExec = { workerGeneration: 3, sessionId: 'cold-s', dispatchAttempt: 2, injectedSecret: 'nope' } as unknown as {
      sessionId: string;
      workerGeneration: number;
      dispatchAttempt: number;
    };
    store.recordWakeAcceptance(req.turn, wake.stableTurnId, dirtyExec, 430);
    const persisted = store.read(req.turn)!;
    expect(persisted.wake?.execution).toEqual({ sessionId: 'cold-s', workerGeneration: 3, dispatchAttempt: 2 });
    expect('injectedSecret' in (persisted.wake?.execution as Record<string, unknown>)).toBe(false);

    // Reordered keys in idempotent replay must succeed without false conflict.
    expect(() =>
      store.recordWakeAcceptance(req.turn, wake.stableTurnId, { dispatchAttempt: 2, workerGeneration: 3, sessionId: 'cold-s' }, 440),
    ).not.toThrow();

    // Refused claim must be rejected by recordWakeAcceptance even if wait file lagged in issuing.
    const req2 = makeRequest({
      parentTaskId: 'parent-2',
      turn: { larkAppId: 'app-1', sessionId: 'sess-2', turnId: 'om_orig_2', dispatchAttempt: 1 },
    });
    store.prepare(req2, 100);
    store.confirmTerminal(req2.turn, req2.execution, 200);
    const wake2 = store.queueWake(req2.turn, 'intent-refused', 300).wake!;
    expect(store.claimWake(req2.turn, wake2.stableTurnId, 400)).toBe(true);
    const owner2Path = ownershipFilePath(dir, req2.turn.larkAppId, req2.parentTaskId);
    const owner2Doc = JSON.parse(readFileSync(owner2Path, 'utf8'));
    owner2Doc.claims[hash('intent-refused')].phase = 'refused';
    writeFileSync(owner2Path, JSON.stringify(owner2Doc));
    expect(() =>
      store.recordWakeAcceptance(req2.turn, wake2.stableTurnId, { sessionId: 'cold-2', workerGeneration: 2, dispatchAttempt: 1 }, 450),
    ).toThrow(/refused claim/);
  });
});

describe('park cancel/confirm races, tick beforeDispatch gate, error reconciliation, and reentrancy guard', () => {
  it('park returns refused for already cancelled wait and handles concurrent cancel during interruptExactTurn', async () => {
    const req = makeRequest();
    const { store, coordinator } = fixture({
      interruptExactTurn: vi.fn(async record => {
        store.markCancelled(record.turn);
        return 'confirmed';
      }),
    });
    expect(await coordinator.park(req)).toBe('refused');
    expect(store.read(req.turn)?.phase).toBe('cancelled_waiting_delivery');
    // Re-entering park on an already cancelled wait also returns 'refused'.
    expect(await coordinator.park(req)).toBe('refused');
  });

  it('park does not throw when concurrent confirmTerminal wins before interruptExactTurn returns refused', async () => {
    const req = makeRequest();
    const { store, coordinator } = fixture({
      interruptExactTurn: vi.fn(async record => {
        store.confirmTerminal(record.turn, record.execution);
        return 'refused';
      }),
    });
    expect(await coordinator.park(req)).toBe('waiting');
    expect(store.read(req.turn)?.phase).toBe('waiting');
  });

  it('park handles concurrent cancel before interruptExactTurn returns refused without crashing', async () => {
    const req = makeRequest();
    const { store, coordinator } = fixture({
      interruptExactTurn: vi.fn(async record => {
        store.markCancelled(record.turn);
        return 'refused';
      }),
    });
    expect(await coordinator.park(req)).toBe('refused');
    expect(store.read(req.turn)?.phase).toBe('cancelled_waiting_delivery');
  });

  it('tick beforeDispatch monotonic gate ignores a second callback and still settles wake', async () => {
    const req = makeRequest();
    let secondCallResult: boolean | undefined;
    const { store, coordinator } = fixture({
      dispatchWake: vi.fn(async (_record, controls) => {
        const first = controls.beforeDispatch({ sessionId: 'cold', workerGeneration: 2, dispatchAttempt: 1, bootId: 'b1' });
        expect(first).toBe(true);
        secondCallResult = controls.beforeDispatch({ sessionId: 'cold', workerGeneration: 2, dispatchAttempt: 1, bootId: 'b1' });
        return 'accepted';
      }),
    });
    await coordinator.park(req);
    store.queueWake(req.turn, 'intent-double-cb');
    await coordinator.tick(req.turn);
    expect(secondCallResult).toBe(false);
    expect(store.read(req.turn)?.phase).toBe('resumed');
  });

  it('tick marks wake reconciliation when dispatchWake throws after claiming, and does not when throwing before claiming', async () => {
    const req1 = makeRequest();
    const { store, coordinator } = fixture({
      dispatchWake: vi.fn(async (_record, controls) => {
        expect(controls.beforeDispatch()).toBe(true);
        throw new Error('transport_disconnected');
      }),
    });
    await coordinator.park(req1);
    store.queueWake(req1.turn, 'intent-throw-after');
    await expect(coordinator.tick(req1.turn)).rejects.toThrow('transport_disconnected');
    expect(store.read(req1.turn)).toMatchObject({
      phase: 'issuing',
      reconciliation: { stage: 'wake', reason: 'native_input_acceptance_unproven' },
    });

    const req2 = makeRequest({
      parentTaskId: 'parent-throw-before',
      turn: { larkAppId: 'app-1', sessionId: 'sess-2', turnId: 'om_throw_before', dispatchAttempt: 1 },
    });
    const f2 = fixture({
      dispatchWake: vi.fn(async () => {
        throw new Error('pre_claim_error');
      }),
    });
    await f2.coordinator.park(req2);
    f2.store.queueWake(req2.turn, 'intent-throw-before');
    await expect(f2.coordinator.tick(req2.turn)).rejects.toThrow('pre_claim_error');
    expect(f2.store.read(req2.turn)?.phase).toBe('wake_pending');
    expect(f2.store.read(req2.turn)?.reconciliation).toBeUndefined();
  });

  it('tick deduplicates concurrent in-flight ticks for the same turn and releases guard in finally', async () => {
    const req = makeRequest();
    let releaseProbe!: (value: 'unknown') => void;
    let probeCalls = 0;
    const { store, coordinator } = fixture({
      interruptExactTurn: vi.fn(async () => 'unknown' as const),
      probeTerminal: vi.fn(async () => {
        probeCalls++;
        if (probeCalls === 1) {
          return await new Promise<'unknown'>(resolve => {
            releaseProbe = resolve;
          });
        }
        return 'confirmed' as const;
      }),
    });
    await coordinator.park(req);

    const t1 = coordinator.tick(req.turn);
    const t2 = coordinator.tick(req.turn);
    await Promise.resolve();
    expect(probeCalls).toBe(1);
    releaseProbe('unknown');
    await Promise.all([t1, t2]);
    expect(probeCalls).toBe(1);

    // After first tick settles, the next tick must run normally (guard cleaned up).
    await coordinator.tick(req.turn);
    expect(probeCalls).toBe(2);
    expect(store.read(req.turn)?.phase).toBe('waiting');
  });
});

describe('head monotonicity, terminal exclusivity, and ownership projection verification', () => {
  it('prepare blocks same-revision takeover of active/cancelled waits and blocks reactivating delivered duties', () => {
    const { store } = fixture();
    const r1 = makeRequest({ planRevision: 1 });
    store.prepare(r1, 100);
    store.confirmTerminal(r1.turn, r1.execution, 200);

    // Same revision cannot hijack an active waiting head.
    const hijackSameRev = makeRequest({
      planRevision: 1,
      turn: { larkAppId: 'app-1', sessionId: 'sess-1', turnId: 'om_hijack_1', dispatchAttempt: 1 },
      execution: { workerGeneration: 1, nativeSessionId: 'native-sess-1', nativeTurnId: 'native-hijack-1', runtimeBindingId: 'binding-1' },
    });
    store.prepare(hijackSameRev, 300);
    expect(store.isCurrentWakeOwner(r1.turn)).toBe(true);
    expect(store.isCurrentWakeOwner(hijackSameRev.turn)).toBe(false);

    // Same revision cannot hijack a cancelled_waiting_delivery head either.
    store.markCancelled(r1.turn, undefined, 350);
    const hijackCancelled = makeRequest({
      planRevision: 1,
      turn: { larkAppId: 'app-1', sessionId: 'sess-1', turnId: 'om_hijack_2', dispatchAttempt: 1 },
      execution: { workerGeneration: 1, nativeSessionId: 'native-sess-1', nativeTurnId: 'native-hijack-2', runtimeBindingId: 'binding-1' },
    });
    store.prepare(hijackCancelled, 360);
    expect(store.isCurrentWakeOwner(r1.turn)).toBe(true);
    expect(store.isCurrentWakeOwner(hijackCancelled.turn)).toBe(false);

    // Delivered duty can NEVER be reactivated, even by a higher revision.
    store.markDelivered(r1.turn, { chatId: r1.origin.chatId, rootMessageId: r1.origin.rootMessageId, messageId: 'om_final_1' }, 400);
    const higherRevAfterDelivered = makeRequest({
      planRevision: 2,
      turn: { larkAppId: 'app-1', sessionId: 'sess-1', turnId: 'om_after_delivered', dispatchAttempt: 1 },
      execution: { workerGeneration: 1, nativeSessionId: 'native-sess-1', nativeTurnId: 'native-after', runtimeBindingId: 'binding-1' },
    });
    store.prepare(higherRevAfterDelivered, 500);
    expect(store.isCurrentWakeOwner(r1.turn)).toBe(true);
    expect(store.isCurrentWakeOwner(higherRevAfterDelivered.turn)).toBe(false);

    // Same-revision retry IS permitted when current head was aborted.
    const rAborted = makeRequest({
      parentTaskId: 'parent-aborted',
      planRevision: 1,
      turn: { larkAppId: 'app-1', sessionId: 'sess-a', turnId: 'om_aborted_1', dispatchAttempt: 1 },
    });
    store.prepare(rAborted, 100);
    store.abortBeforeStop(rAborted.turn, 'refused', 150);
    const rRetry = makeRequest({
      parentTaskId: 'parent-aborted',
      planRevision: 1,
      turn: { larkAppId: 'app-1', sessionId: 'sess-a', turnId: 'om_aborted_retry', dispatchAttempt: 1 },
      execution: { workerGeneration: 1, nativeSessionId: 'native-sess-1', nativeTurnId: 'native-retry', runtimeBindingId: 'binding-1' },
    });
    store.prepare(rRetry, 200);
    expect(store.isCurrentWakeOwner(rRetry.turn)).toBe(true);

    // After advanceContinuationRevision bumps resumed head from rev 1 -> rev 2, a stale rev 1 request cannot hijack.
    const rAdv = makeRequest({
      parentTaskId: 'parent-adv',
      planRevision: 1,
      turn: { larkAppId: 'app-1', sessionId: 'sess-adv', turnId: 'om_adv_1', dispatchAttempt: 1 },
    });
    store.prepare(rAdv, 100);
    store.confirmTerminal(rAdv.turn, rAdv.execution, 200);
    const wAdv = store.queueWake(rAdv.turn, 'intent-adv', 300).wake!;
    store.claimWake(rAdv.turn, wAdv.stableTurnId, 400);
    store.recordWakeAcceptance(rAdv.turn, wAdv.stableTurnId, { sessionId: 'cold-adv', workerGeneration: 2, dispatchAttempt: 1 }, 500);
    store.advanceContinuationRevision(rAdv.turn, wAdv.stableTurnId, { sessionId: 'cold-adv', workerGeneration: 2 }, 1, 2);
    const staleRev1 = makeRequest({
      parentTaskId: 'parent-adv',
      planRevision: 1,
      turn: { larkAppId: 'app-1', sessionId: 'sess-adv', turnId: 'om_stale_rev1', dispatchAttempt: 1 },
      execution: { workerGeneration: 2, nativeSessionId: 'native-sess-1', nativeTurnId: 'native-stale', runtimeBindingId: 'binding-1' },
    });
    store.prepare(staleRev1, 600);
    expect(store.isCurrentWakeOwner(rAdv.turn)).toBe(true);
    expect(store.isCurrentWakeOwner(staleRev1.turn)).toBe(false);
  });

  it('markDelivered rejects aborted waits and blank messageId', () => {
    const { store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.abortBeforeStop(req.turn, 'native stop refused', 200);

    expect(() =>
      store.markDelivered(req.turn, { chatId: req.origin.chatId, rootMessageId: req.origin.rootMessageId, messageId: 'om_msg' }, 300),
    ).toThrow(/cannot deliver aborted/);
    expect(store.read(req.turn)?.phase).toBe('aborted');

    const req2 = makeRequest({
      parentTaskId: 'parent-blank-msg',
      turn: { larkAppId: 'app-1', sessionId: 'sess-2', turnId: 'om_orig_2', dispatchAttempt: 1 },
    });
    store.prepare(req2, 100);
    expect(() =>
      store.markDelivered(req2.turn, { chatId: req2.origin.chatId, rootMessageId: req2.origin.rootMessageId, messageId: '   ' }, 200),
    ).toThrow(/receipt mismatch/);
  });

  it('verifyResumedOwner validates resumed records even when wake.execution is absent', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-no-exec', 300).wake!;
    store.claimWake(req.turn, wake.stableTurnId, 400);
    store.settleWake(req.turn, wake.stableTurnId, 'accepted', 500);
    expect(store.read(req.turn)?.wake?.execution).toBeUndefined();
    expect(store.currentOwner(req)?.phase).toBe('resumed');

    // Tamper ownership claim phase from accepted -> claimed; verifyResumedOwner must catch it without wake.execution.
    const ownerPath = ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId);
    const doc = JSON.parse(readFileSync(ownerPath, 'utf8'));
    doc.claims[hash('intent-no-exec')].phase = 'claimed';
    writeFileSync(ownerPath, JSON.stringify(doc));
    expect(() => store.currentOwner(req)).toThrow(/inconsistent internal wake ownership/);
  });

  it('currentOwner refuses to project tampered claims with wrong key, stableTurnId, or missing phase', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-proj', 300).wake!;
    store.claimWake(req.turn, wake.stableTurnId, 400);
    // Remove hot wait file to trigger reconstruction + claim projection in currentOwner.
    unlinkSync(waitFilePath(dir, req.turn));

    const ownerPath = ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId);
    const validDoc = JSON.parse(readFileSync(ownerPath, 'utf8'));
    const claimKey = hash('intent-proj');

    // Case 1: claim stored under wrong hash key (not hash(intentId)).
    const wrongKeyDoc = structuredClone(validDoc);
    wrongKeyDoc.claims['a'.repeat(64)] = wrongKeyDoc.claims[claimKey];
    delete wrongKeyDoc.claims[claimKey];
    writeFileSync(ownerPath, JSON.stringify(wrongKeyDoc));
    expect(() => store.currentOwner(req)).toThrow(/inconsistent internal wake ownership/);

    // Case 2: claim has forged stableTurnId not matching wakeTurnId(current, intentId).
    const forgedStableDoc = structuredClone(validDoc);
    forgedStableDoc.claims[claimKey].stableTurnId = `trg_runas_internal_${'b'.repeat(64)}`;
    writeFileSync(ownerPath, JSON.stringify(forgedStableDoc));
    expect(() => store.currentOwner(req)).toThrow(/inconsistent internal wake ownership/);

    // Case 3: claim missing phase.
    const missingPhaseDoc = structuredClone(validDoc);
    delete missingPhaseDoc.claims[claimKey].phase;
    writeFileSync(ownerPath, JSON.stringify(missingPhaseDoc));
    expect(() => store.currentOwner(req)).toThrow(/inconsistent internal wake ownership/);
  });
});

describe('leaf symlink, non-regular file, size DoS protection, listHot single-read, and ownership schema validation', () => {
  it('rejects leaf symlinks across wait, ownership, native acceptance, and native terminal files while allowing symlinked dataDir', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);

    // Symlinked dataDir parent MUST still work.
    const aliasDir = join(dir, 'symlink-data-dir');
    symlinkSync(dir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(new InternalParentWaitStore(aliasDir).read(req.turn)?.phase).toBe('stopping');

    // Replace wait leaf with a symlink to an external JSON file.
    const outsideTarget = join(dir, 'outside-wait.json');
    writeFileSync(outsideTarget, readFileSync(waitFilePath(dir, req.turn), 'utf8'));
    unlinkSync(waitFilePath(dir, req.turn));
    symlinkSync(outsideTarget, waitFilePath(dir, req.turn));
    expect(() => store.read(req.turn)).toThrow(/symbolic link/);

    // listHot isolates the symlink error via onCorrupt rather than crashing recovery.
    const hotErrors: unknown[] = [];
    expect(store.listHot((_p, err) => hotErrors.push(err))).toEqual([]);
    expect(hotErrors).toHaveLength(1);

    // Replace ownership leaf with a dangling symlink: must fail closed and NOT overwrite the symlink.
    const ownerPath = ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId);
    unlinkSync(ownerPath);
    symlinkSync(join(dir, 'nonexistent-target.json'), ownerPath);
    expect(() => store.currentOwner(req)).toThrow(/symbolic link/);

    // Native acceptance leaf symlink rejected.
    const nativeAccDir = join(dir, 'internal-parent-native-v1');
    mkdirSync(nativeAccDir, { recursive: true });
    writeFileSync(join(dir, 'outside-native.json'), JSON.stringify({ turn: req.turn, execution: req.execution }));
    symlinkSync(join(dir, 'outside-native.json'), nativeAcceptancePath(dir, req.turn));
    expect(() => store.nativeAcceptance(req.turn)).toThrow(/symbolic link/);

    // Native terminal leaf symlink rejected.
    const nativeTermDir = join(dir, 'internal-parent-native-terminal-v1');
    mkdirSync(nativeTermDir, { recursive: true });
    symlinkSync(join(dir, 'outside-native.json'), nativeTerminalPath(dir, req.turn));
    expect(() => store.nativeTerminal(req.turn, req.execution)).toThrow(/symbolic link/);
  });

  it('rejects non-regular leaf files and oversized (>1 MiB) files without OOM and isolates them during recover', async () => {
    const { dir, store, coordinator } = fixture();
    const healthy = makeRequest();
    store.prepare(healthy, 100);
    store.confirmTerminal(healthy.turn, healthy.execution, 200);
    store.queueWake(healthy.turn, 'healthy-intent', 300);

    // Oversized file (> 1 MiB).
    const bigName = `${'a'.repeat(64)}.json`;
    const bigPath = join(dir, 'internal-parent-wait-v1', bigName);
    writeFileSync(bigPath, 'x'.repeat(1024 * 1024 + 64));

    // Directory placed at a valid hex64 .json filename.
    const dirName = `${'b'.repeat(64)}.json`;
    const dirAsFilePath = join(dir, 'internal-parent-wait-v1', dirName);
    mkdirSync(dirAsFilePath);

    const errors = await coordinator.recover();
    expect(errors).toHaveLength(2);
    expect(errors.map(e => e.error).sort()).toEqual([
      expect.stringMatching(/size limit/),
      expect.stringMatching(/non-regular/),
    ]);
    // Healthy record was still recovered despite both hostile entries.
    expect(store.read(healthy.turn)?.phase).toBe('resumed');
  });

  it('listHot does not resurrect archived SQLite receipts if a hot file disappears during scan', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 1);
    store.markDelivered(req.turn, { chatId: req.origin.chatId, rootMessageId: req.origin.rootMessageId, messageId: 'om_arch' }, 2);
    expect(store.compactTerminals(10 * 86400_000)).toBe(1);
    expect(readdirSync(join(dir, 'internal-parent-wait-v1')).filter(n => n.endsWith('.json'))).toHaveLength(0);
    expect(store.listHot()).toEqual([]);
    // Archived receipt remains readable via direct read() and list().
    expect(store.read(req.turn)?.delivery?.messageId).toBe('om_arch');
    expect(store.list()).toHaveLength(1);
  });

  it.each([
    ['heads is array', (d: any) => { d.heads = []; }],
    ['claims is array', (d: any) => { d.claims = []; }],
    ['non-hex head key', (d: any) => { d.heads.not_a_hex_key = Object.values(d.heads)[0]; }],
    ['mismatched head dutyKey', (d: any) => { const first = Object.values(d.heads)[0]; d.heads = { ['c'.repeat(64)]: first }; }],
    ['invalid claim phase', (d: any) => { const k = Object.keys(d.claims)[0]; d.claims[k].phase = 'bogus'; }],
  ])('ownership parser fails closed on malformed structure (%s) without overwriting disk file', (_label, mutateDoc) => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-schema', 300).wake!;
    store.claimWake(req.turn, wake.stableTurnId, 400);

    const ownerPath = ownershipFilePath(dir, req.turn.larkAppId, req.parentTaskId);
    const doc = JSON.parse(readFileSync(ownerPath, 'utf8'));
    mutateDoc(doc);
    const raw = JSON.stringify(doc);
    writeFileSync(ownerPath, raw);

    expect(() => store.currentOwner(req)).toThrow(/invalid parent ownership/);
    expect(readFileSync(ownerPath, 'utf8')).toBe(raw);
  });
});

describe('timestamp validation, clock rollback defense, overflow guards, and decode invariants', () => {
  it('rejects NaN, Infinity, negative, and fractional timestamps across all store mutation and compaction APIs', () => {
    const { store } = fixture();
    const req = makeRequest();
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5]) {
      expect(() => store.prepare(req, badNow)).toThrow(/timestamp/);
    }
    store.prepare(req, 100);
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => store.confirmTerminal(req.turn, req.execution, badNow)).toThrow(/timestamp/);
      expect(() => store.abortBeforeStop(req.turn, 'reason', badNow)).toThrow(/timestamp/);
      expect(() => store.queueWake(req.turn, 'intent', badNow)).toThrow(/timestamp/);
      expect(() => store.claimStopAttempt(req.turn, badNow)).toThrow(/timestamp/);
      expect(() => store.markReconciliation(req.turn, 'stop', 'reason', badNow)).toThrow(/timestamp/);
      expect(() => store.markCancelled(req.turn, undefined, badNow)).toThrow(/timestamp/);
      expect(() => store.markDelivered(req.turn, { chatId: req.origin.chatId, rootMessageId: req.origin.rootMessageId, messageId: 'm1' }, badNow)).toThrow(/timestamp/);
      expect(() => store.compactTerminals(badNow)).toThrow(/timestamp/);
    }
    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-ts', 300).wake!;
    expect(() => store.claimWake(req.turn, wake.stableTurnId, Number.NaN)).toThrow(/timestamp/);
    store.claimWake(req.turn, wake.stableTurnId, 400);
    expect(() => store.settleWake(req.turn, wake.stableTurnId, 'accepted', Number.NaN)).toThrow(/timestamp/);
    expect(() => store.recordWakeAcceptance(req.turn, wake.stableTurnId, { sessionId: 'cold', workerGeneration: 2 }, -5)).toThrow(/timestamp/);
  });

  it('claimStopAttempt enforces normal backoff, recovers immediately from NTP clock rollback, and saturates stopAttempts', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    const t0 = 1_700_000_000_000;
    store.prepare(req, t0);

    // First attempt succeeds and sets backoff of 30_000ms.
    expect(store.claimStopAttempt(req.turn, t0)).toBe(true);
    // Within backoff window -> suppressed.
    expect(store.claimStopAttempt(req.turn, t0 + 10_000)).toBe(false);
    // Clock rollback by 1 hour (nextStopAttemptAt - now > 300_000) -> immediately unfreezes.
    const rolledBack = t0 - 3_600_000;
    expect(store.claimStopAttempt(req.turn, rolledBack)).toBe(true);
    expect(store.read(req.turn)?.nextStopAttemptAt).toBe(rolledBack + 60_000);

    // Saturate stopAttempts at MAX_SAFE_INTEGER without overflowing precision.
    const p = waitFilePath(dir, req.turn);
    const row = JSON.parse(readFileSync(p, 'utf8'));
    row.stopAttempts = Number.MAX_SAFE_INTEGER;
    row.nextStopAttemptAt = rolledBack;
    writeFileSync(p, JSON.stringify(row));
    expect(store.claimStopAttempt(req.turn, rolledBack + 1)).toBe(true);
    expect(store.read(req.turn)?.stopAttempts).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects empty abortBeforeStop reason and invalid or overflowing advanceContinuationRevision', () => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    expect(() => store.abortBeforeStop(req.turn, '   ', 200)).toThrow(/abort reason/);
    expect(() => store.markReconciliation(req.turn, 'stop', '   ', 200)).toThrow(/reconciliation reason/);

    store.confirmTerminal(req.turn, req.execution, 200);
    const wake = store.queueWake(req.turn, 'intent-rev', 300).wake!;
    store.claimWake(req.turn, wake.stableTurnId, 400);
    store.recordWakeAcceptance(req.turn, wake.stableTurnId, { sessionId: 'cold', workerGeneration: 2, dispatchAttempt: 1 }, 500);

    expect(() => store.advanceContinuationRevision(req.turn, wake.stableTurnId, { sessionId: 'cold', workerGeneration: 2 }, 0, 1)).toThrow(/invalid continuation revision/);
    // MAX_SAFE_INTEGER + 1 is not a safe integer and must be rejected.
    const p = waitFilePath(dir, req.turn);
    const row = JSON.parse(readFileSync(p, 'utf8'));
    row.planRevision = Number.MAX_SAFE_INTEGER;
    writeFileSync(p, JSON.stringify(row));
    expect(() =>
      store.advanceContinuationRevision(req.turn, wake.stableTurnId, { sessionId: 'cold', workerGeneration: 2 }, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1),
    ).toThrow(/invalid continuation revision/);
  });

  it.each([
    ['version 0', (r: any) => { r.version = 0; }],
    ['negative preparedAt', (r: any) => { r.preparedAt = -1; }],
    ['null updatedAt', (r: any) => { r.updatedAt = null; }],
    ['blank stopRequestId', (r: any) => { r.stopRequestId = '   '; }],
    ['aborted without stopFailure', (r: any) => { r.phase = 'aborted'; delete r.stopFailure; }],
    ['wake_pending without wake', (r: any) => { r.phase = 'wake_pending'; delete r.wake; }],
    ['issuing with mismatched stableTurnId', (r: any) => { r.phase = 'issuing'; r.wake = { intentId: 'x', stableTurnId: `trg_runas_internal_${'0'.repeat(64)}` }; }],
    ['resumed without acceptedAt', (r: any) => { r.phase = 'resumed'; r.wake = { intentId: 'x', stableTurnId: r._validStableTurnId }; }],
    ['delivered with blank delivery.messageId', (r: any) => { r.phase = 'delivered'; r.delivery = { messageId: '  ', deliveredAt: 100 }; }],
  ])('decode rejects tampered record invariant (%s)', (_label, tamper) => {
    const { dir, store } = fixture();
    const req = makeRequest();
    store.prepare(req, 100);
    store.confirmTerminal(req.turn, req.execution, 200);
    const validStableTurnId = store.queueWake(req.turn, 'x', 300).wake!.stableTurnId;

    const p = waitFilePath(dir, req.turn);
    const row = JSON.parse(readFileSync(p, 'utf8'));
    row._validStableTurnId = validStableTurnId;
    tamper(row);
    delete row._validStableTurnId;
    writeFileSync(p, JSON.stringify(row));

    expect(() => store.read(req.turn)).toThrow(/corrupt internal parent wait/);
  });
});
