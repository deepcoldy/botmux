import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActiveTurnAuthority,
  waitsBehindOtherSender,
} from '../src/core/active-turn-authority.js';
import { isValidMarkerIdentityTurnId } from '../src/core/turn-id-shape.js';
import {
  inputForcesSerialTurn,
  mergeQueuedCliInput,
  type PendingCliInput,
} from '../src/utils/pending-input-queue.js';
import {
  saveUnsentInputs,
  takeUnsentInputs,
} from '../src/services/unsent-input-journal.js';
import type { TrustedCaller } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const APP = 'cli_others_recovery';
const person = (id: string): TrustedCaller => ({
  requestUserOpenId: `ou_${id}`, requestUserUnionId: `on_${id}`,
  requestLarkAppId: APP, senderType: 'user',
});
const A = person('a');
const B = person('b');
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function harness(activeCaller?: TrustedCaller) {
  const activeTurnAuthority = new ActiveTurnAuthority();
  if (activeCaller) {
    activeTurnAuthority.reserve({ turnId: 'om_a', caller: activeCaller });
    activeTurnAuthority.markStarted({ turnId: 'om_a', caller: activeCaller });
  }
  const pendingMessages: PendingCliInput[] = [];
  const scope: Record<string, any> = {
    activeTurnAuthority,
    waitsBehindOtherSender,
    inputForcesSerialTurn,
    pendingMessages,
    turnInputCommitDeferredForMaterialization: new Set(),
    cancelledQueuedTurnIds: new Set(),
    initPromptMaterialized: false,
    initialInputOwnershipPending: true,
    traexAutoModelRuntimeEligible: () => false,
    rememberTurnLinkRefMode: () => {},
    coalescePendingScheduledInputs: () => {},
    publishWorkerQueueState: () => {},
    fatalWorkerErrorPending: false,
    lastInitConfig: { cliId: 'claude-code', adoptMode: false },
    restoredDeploymentTurnId: undefined,
    backend: null,
    crashDiagnosticStopped: false,
    applyLaunchSettingsFromIpc: () => {},
    isOrdinaryImTurnId: () => false,
    finalHandoffAdmissionEnabled: false,
    releaseAntigravityEligibilityRestartHold: () => {},
    crossPrincipalIsolationOn: () => false,
    privateTurnBlocksSuccessor: () => false,
    reattachOpenTurnGate: false,
    remoteRunnerRecoveredTurnInFlight: false,
    isDutyTurn: () => false,
    baselineAntigravityFooterTasksForActiveTurn: () => {},
    deferTurnInputCommitUntilSubmission: () => false,
    acknowledgeTurnInputCommitted: () => {},
    setCaptureIdentity: () => {},
    refreshHostedHostToolsForActiveTurn: () => {},
    backgroundAuthorityHold: undefined,
    markerIdentityTurnId: (value: unknown) => isValidMarkerIdentityTurnId(value) ? value : undefined,
    send: () => {},
    log: () => {},
  };
  scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
  scope.activeTurnBlocks = loadWorkerFunction('activeTurnBlocks', scope);
  scope.adoptActiveTurnWhenIsolationOff = loadWorkerFunction('adoptActiveTurnWhenIsolationOff', scope);
  scope.markActiveTurnStarted = loadWorkerFunction('markActiveTurnStarted', scope);
  scope.adoptInitialActiveTurn = loadWorkerFunction('adoptInitialActiveTurn', scope);
  scope.sendToPty = loadWorkerFunction('sendToPty', scope);
  scope.receive = loadWorkerFunction('handleContractDaemonMessage', scope);
  return { scope, pendingMessages, activeTurnAuthority };
}

function journalRoundTrip(items: PendingCliInput[]): PendingCliInput[] {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-others-recovery-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'session.unsent.json');
  expect(saveUnsentInputs(path, items, 1_000)).toBe(items.length);
  return takeUnsentInputs(path, { nowMs: 1_001 }).inputs;
}

describe('other-sender conditional queue across recovery', () => {
  it('re-evaluates an init-time input against the restored active principal, including after journal recovery', async () => {
    const h = harness();
    await h.scope.receive({
      type: 'message', content: 'B before active recovery', turnId: 'om_b',
      queueIfOtherSender: true, trustedCaller: B,
    });
    expect(h.pendingMessages).toHaveLength(1);
    expect(h.pendingMessages[0]).toMatchObject({
      turnId: 'om_b', queueIfOtherSender: true, trustedCaller: B,
    });
    expect(h.pendingMessages[0]?.queueAfterActiveTurn).toBeUndefined();
    const restored = journalRoundTrip(h.pendingMessages);
    expect(restored[0]).toMatchObject({ queueIfOtherSender: true, trustedCaller: B });

    for (const input of [h.pendingMessages[0]!, restored[0]!]) {
      h.activeTurnAuthority.clear();
      h.scope.adoptInitialActiveTurn({ turnId: 'om_a', trustedCaller: A, callerOpenId: A.requestUserOpenId }, true);
      expect(h.scope.activeTurnBlocks(input)).toBe(true);
      expect(h.scope.turnAuthorityIdentity(input).queueAfterActiveTurn).toBe(true);
      expect(() => h.scope.markActiveTurnStarted(input)).toThrow('turn authority mismatch before CLI write');
      expect(h.activeTurnAuthority.snapshot()).toMatchObject({ turnId: 'om_a', caller: A });

      h.activeTurnAuthority.clear();
      h.scope.markActiveTurnStarted(input);
      expect(h.activeTurnAuthority.snapshot()).toMatchObject({ turnId: 'om_b', caller: B });
      h.activeTurnAuthority.clear();
    }
  });

  it('keeps A/B/A2 serial after B becomes active, with the same boundary after journal recovery', async () => {
    const h = harness(A);
    await h.scope.receive({ type: 'message', content: 'B', turnId: 'om_b', queueIfOtherSender: true, trustedCaller: B });
    await h.scope.receive({ type: 'message', content: 'A2', turnId: 'om_a2', queueIfOtherSender: true, trustedCaller: A });
    expect(h.pendingMessages.map(item => item.turnId)).toEqual(['om_b', 'om_a2']);
    for (const item of h.pendingMessages) {
      expect(item).toMatchObject({ queueIfOtherSender: true, queueAfterActiveTurn: true });
    }
    const restored = journalRoundTrip(h.pendingMessages);
    for (const item of restored) expect(item.queueIfOtherSender).toBe(true);

    for (const queue of [h.pendingMessages, restored]) {
      h.activeTurnAuthority.clear();
      const [b, a2] = queue;
      h.scope.markActiveTurnStarted(b!);
      expect(h.activeTurnAuthority.snapshot()).toMatchObject({ turnId: 'om_b', caller: B });
      expect(h.scope.activeTurnBlocks(a2!)).toBe(true);
      expect(h.scope.turnAuthorityIdentity(a2!).queueAfterActiveTurn).toBe(true);
      expect(() => h.scope.markActiveTurnStarted(a2!)).toThrow('turn authority mismatch before CLI write');
      expect(h.activeTurnAuthority.snapshot()).toMatchObject({ turnId: 'om_b', caller: B });
      h.activeTurnAuthority.clear();
    }
  });

  it('orders a restored owner’s supplement behind an early other-sender item that has no serial flag yet', async () => {
    const h = harness();
    await h.scope.receive({
      type: 'message', content: 'B before active recovery', turnId: 'om_b',
      queueIfOtherSender: true, trustedCaller: B,
    });
    expect(h.pendingMessages[0]?.queueAfterActiveTurn).toBeUndefined();
    h.scope.adoptInitialActiveTurn({ turnId: 'om_a', trustedCaller: A, callerOpenId: A.requestUserOpenId }, true);
    await h.scope.receive({
      type: 'message', content: 'A supplement after recovery', turnId: 'om_a2',
      queueIfOtherSender: true, trustedCaller: A,
    });
    expect(h.pendingMessages.map(item => item.turnId)).toEqual(['om_b', 'om_a2']);
    expect(h.pendingMessages[1]).toMatchObject({
      queueIfOtherSender: true, queueAfterActiveTurn: true, trustedCaller: A,
    });
    expect(h.scope.activeTurnBlocks(h.pendingMessages[0]!)).toBe(true);
    expect(h.scope.activeTurnBlocks(h.pendingMessages[1]!)).toBe(true);
  });

  it('keeps mixed marked/unmarked envelopes separate through journal recovery and the write edge', async () => {
    for (const markedFirst of [true, false]) {
      const h = harness(B);
      const marked: PendingCliInput = {
        content: 'A marked after enabling the mode', turnId: 'om_a2',
        queueIfOtherSender: true, trustedCaller: A,
      };
      const unmarked: PendingCliInput = {
        content: 'A unmarked before enabling the mode', turnId: 'om_a1', trustedCaller: A,
      };
      const [first, second] = markedFirst ? [marked, unmarked] : [unmarked, marked];
      expect(mergeQueuedCliInput([first], second)).toBe(false);
      const restored = journalRoundTrip([first, second]);
      expect(restored).toHaveLength(2);
      expect(restored.map(item => item.queueIfOtherSender === true)).toEqual(
        markedFirst ? [true, false] : [false, true],
      );
      const restoredMarked = restored.find(item => item.queueIfOtherSender === true)!;
      expect(h.scope.activeTurnBlocks(restoredMarked)).toBe(true);
      expect(() => h.scope.markActiveTurnStarted(restoredMarked)).toThrow('turn authority mismatch before CLI write');
      expect(h.activeTurnAuthority.snapshot()?.caller).toEqual(B);
    }
  });
});
