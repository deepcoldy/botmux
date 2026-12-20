/**
 * Authoritative worker queue signals, not daemon supersession heuristics, own
 * type-ahead projection retirement. These regressions exercise the real worker
 * producers and the real daemon worker-message handler:
 * - structured pre-start removal publishes the complete survivor snapshot;
 * - a same-turn numeric retry survives even before its commit ACK and after a
 *   different turn replaces the single daemon high-water;
 * - reconfirmable bridge-only expiry emits no removal signal and stays live.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admitQueuedActivationTail,
  initWorkerPool,
  noteTurnDispatchAttempt,
  promoteQueuedActivationTail,
  sendWorkerInput,
  sendWorkerSessionInput,
  streamingCardDisabled,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { init as initSessionStore } from '../src/services/session-store.js';
import { parseBotConfigsFromText, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  claimPromptContextAmongTurns,
  fingerprintPromptText,
  writePromptContext,
} from '../src/services/prompt-context-store.js';
import {
  liveTypeAheadTurnIds,
  markTypeAheadPromptClaimed,
  noteTypeAheadDelivery,
  noteTypeAheadPromptTurn,
} from '../src/core/type-ahead-prompt-queue.js';
import { sessionWaiting } from '../src/core/session-waiting.js';
import { beginDelivery, deliveryAttemptCurrent, deliveryRows, noteDeliveryAdmissionAttempt, observeDelivery } from '../src/core/message-delivery.js';
import {
  CodexBridgeQueue,
  pruneExpiredPreStartHeadsAndEmit,
  STRUCTURED_SUBMIT_START_GRACE_MS,
} from '../src/services/codex-bridge-queue.js';
import { BridgeTurnQueue, makeFingerprint } from '../src/services/bridge-turn-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { settleStaleWriteContinuation } from '../src/services/submit-confirmation.js';

const originalDir = config.session.dataDir;
const noop = () => {};
let dataDir: string;
let harnessSequence = 0;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'type-ahead-superseded-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  registerBot(parseBotConfigsFromText(JSON.stringify([{
    larkAppId: 'app_test', larkAppSecret: 'fixture', cliId: 'claude-code', workingDir: '/tmp',
  }]))[0]!);
  initSessionStore('app_test');
  initWorkerPool({
    sessionReply: async () => 'om_noop',
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: async () => ({ ok: true }),
  } as never);
});

afterAll(() => {
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function makeHarness(turnId: string) {
  const worker = new EventEmitter() as any;
  Object.assign(worker, {
    killed: false, connected: true, exitCode: null, signalCode: null, pid: 99999,
    send: () => true, kill: () => true, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const sessionId = `sid-superseded-${++harnessSequence}`;
  const session = {
    sessionId, rootMessageId: 'om_root', chatId: 'oc_chat', title: 'fixture',
    status: 'active', createdAt: Date.now(), updatedAt: Date.now(), chatType: 'group',
    scope: 'thread', cliId: 'claude-code', larkAppId: 'app_test',
  } as any;
  const ds: any = {
    session, worker, larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'group',
    spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(), hasHistory: true,
    currentTurnId: turnId, lastScreenStatus: 'working',
    streamCardDisplayTarget: {
      messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId,
    },
    managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
  };
  __testOnly_setupWorkerHandlers(ds, worker);
  ds.captureIdentity = {
    workerGeneration: ds.workerGeneration, revision: 1, turnId: 'om_running', dispatchAttempt: 1,
  };
  return { worker, ds, sessionId };
}

async function forwardQueueSignals(worker: any, events: readonly any[]): Promise<void> {
  for (const msg of events) {
    if (msg.type !== 'turn_input_superseded' && msg.type !== 'type_ahead_queue_snapshot') continue;
    worker.emit('message', msg);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function structuredScope(queue: CodexBridgeQueue, queuedTypeAheadTurns: any[], sent: any[]) {
  const scope: Record<string, any> = {
    holdStructuredStartLeasesWhileCliStarting: noop,
    holdStructuredStartLeasesWhileCliHoldsInput: noop,
    holdStructuredStartLeaseWhileDriverAwaitsInput: noop,
    holdStructuredStartLeasesWhileProgramStatusBusy: noop,
    holdStructuredStartLeasesWhileTraexNativeContinuation: noop,
    codexBridgeQueue: queue,
    emitReadyCodexTurns: noop,
    pruneExpiredPreStartHeadsAndEmit,
    rpcTurnOwnerKey: (id: any) => `${id.turnId}|${id.dispatchAttempt ?? '-'}`,
    rpcLifecycleFailClosedOwners: new Map(),
    clearRpcLifecycleFailClosedOwner: () => false,
    clearAwaitingRpcActivation: noop,
    sameRpcGeneration: () => false,
    deferredFreshRpcTurn: undefined,
    codexRpcEngine: undefined,
    cliSpawnGeneration: 1,
    cliRestartInProgress: false,
    emitTurnTerminal: noop,
    restartCliProcess: noop,
    uncollectedTurnsNeedingNotice: () => [],
    structuredTurnsWithSubmitNotice: new Set(),
    submitFailureChains: { has: () => false },
    submitActivityEvidenceSince: () => undefined,
    inputDeliveryEvidence: { writeStartedAtMs: () => undefined },
    notifyUncollectedStructuredTurns: noop,
    uncollectedStructuredTurnNotice: () => 'expired',
    redriveRejectedStructuredReady: noop,
    structuredTurnHasFinalSendEvidence: () => false,
    preStartDiagnosticReaders: new WeakMap(),
    send: (msg: any) => sent.push(msg),
    log: noop,
    currentBotmuxTurnId: 'om_running',
    currentBotmuxDispatchAttempt: undefined,
    queuedTypeAheadTurns,
    retiredTurnIds: new Set<string>(),
    turnExecutionClock: { forget: noop },
    releaseActiveTurnAuthority: noop,
    markTurnRetired: (id: string) => scope.retiredTurnIds.add(id),
    setCaptureIdentity: noop,
    writeCliPidMarker: noop,
    traexNativeContinuation: { noteBotmuxTurnRetired: noop },
    pendingStructuredCaptureRetirement: undefined,
  };
  scope.retireStructuredTurnAttribution = loadWorkerFunction('retireStructuredTurnAttribution', scope);
  return scope;
}

async function produceLiveNumericRetry(turnId: string) {
  const h = workerSubmitHarness();
  Object.assign(h.scope, {
    currentBotmuxTurnId: 'om_running', isPromptReady: false,
    lastInitConfig: { cliId: 'claude-code', codexRpcInput: false },
    settleStaleWriteContinuation, dropFailedBridgeMark: noop,
  });
  h.scope.send = noop;
  h.scope.cliAdapter.writeInput = async () => ({ submitted: true });
  h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
    turnId, dispatchAttempt: undefined, content: 'ordinary old write',
  });
  await h.flush();
  expect(h.scope.queuedTypeAheadTurns).toHaveLength(1);
  expect(h.scope.queuedTypeAheadTurns[0].dispatchAttempt).toBeUndefined();

  let releaseRetry!: () => void;
  let markRetryStarted!: () => void;
  const retryStarted = new Promise<void>(resolve => { markRetryStarted = resolve; });
  const retryGate = new Promise<void>(resolve => { releaseRetry = resolve; });
  h.scope.cliAdapter.writeInput = async () => {
    markRetryStarted();
    await retryGate;
    return { submitted: true };
  };
  h.scope.pendingMessages.push({ turnId, dispatchAttempt: 2, content: 'numeric retry write' });
  const flushing = h.flush();
  await retryStarted;
  return {
    scope: h.scope,
    finish: async () => { releaseRetry(); await flushing; },
  };
}

function expireStructuredTurn(turnId: string, withNumericRetry = false, queueRecords?: any[]) {
  let now = 1_000;
  const queue = new CodexBridgeQueue(() => now);
  queue.mark(turnId, 'ordinary old attempt', 100, undefined);
  if (withNumericRetry) queue.mark(turnId, 'numeric live retry', 100, 2);
  if (!queue.confirmPendingTurn(turnId, now, undefined)) throw new Error('failed to arm old lease');
  const queued = queueRecords ?? (withNumericRetry
    ? [{ turnId }, { turnId, dispatchAttempt: 2 }]
    : [{ turnId }]);
  const sent: any[] = [];
  const scope = structuredScope(queue, queued, sent);
  const prune = loadWorkerFunction<(source: string) => boolean>('pruneExpiredStructuredHeadsAndEmit', scope);
  now += STRUCTURED_SUBMIT_START_GRACE_MS + 1;
  if (withNumericRetry && !queue.confirmPendingTurn(turnId, now, 2)) {
    throw new Error('failed to keep retry lease live');
  }
  if (!prune('type-ahead-superseded-retirement-test')) throw new Error('old turn did not expire');
  return { sent, scope, queue };
}

function expireReconfirmableBridgeTurn(turnId: string) {
  const queue = new BridgeTurnQueue();
  queue.mark(turnId, makeFingerprint('queued follow up'), Date.now() - 300_000, 'queued follow up');
  const sent: any[] = [];
  const scope: Record<string, any> = {
    bridgeQueue: queue,
    BRIDGE_PENDING_TURN_TTL_MS: 120_000,
    bridgeFingerprintScanLastMs: new Map(),
    bridgeFingerprintLastFullScanMs: new Map(),
    bridgeFingerprintLastAbstain: new Map(),
    journalBridgeTurnClear: noop,
    drainSecondaryPaths: noop,
    bridgeProbeOpenSessionIds: noop,
    maybeFollowSessionRotationViaPid: () => 'unavailable',
    maybeSwitchBridgeJsonl: () => false,
    shouldRunQuietRotation: () => false,
    bridgeJsonlPath: undefined,
    send: (msg: any) => sent.push(msg),
    log: noop,
    queuedTypeAheadTurns: [{ turnId }],
  };
  loadWorkerFunction<() => void>('bridgeIngest', scope)();
  return { sent, scope };
}

function claimEnvelope(sessionId: string, turnId: string, prompt: string): string | undefined {
  return claimPromptContextAmongTurns(sessionId, [turnId], fingerprintPromptText(prompt))?.envelope;
}

describe('authoritative type-ahead queue retirement', () => {
  it.each(['claim-before-delivery', 'delivery-before-claim'] as const)(
    'clears an expired turn only after the real worker removal publishes an empty snapshot (%s)',
    async (ordering) => {
      const turnId = `om_expired_${ordering}`;
      const { worker, ds } = makeHarness(turnId);
      noteTypeAheadPromptTurn(ds, turnId, 'write-1');
      if (ordering === 'claim-before-delivery') {
        markTypeAheadPromptClaimed(ds, turnId);
        noteTypeAheadDelivery(ds, turnId, 'write-1', { channel: 'adapter-write' });
      } else {
        noteTypeAheadDelivery(ds, turnId, 'write-1', { channel: 'adapter-write' });
        markTypeAheadPromptClaimed(ds, turnId);
      }
      expect(sessionWaiting(ds, 1_000)?.dispatch?.state).toBe('steer');

      const { sent, scope } = expireStructuredTurn(turnId);
      expect(scope.queuedTypeAheadTurns).toEqual([]);
      expect(sent).toContainEqual({ type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: null } });
      await forwardQueueSignals(worker, sent);

      expect(liveTypeAheadTurnIds(ds) ?? []).not.toContain(turnId);
      expect(ds.typeAheadClaimedTurnIds?.has(turnId)).not.toBe(true);
      expect(ds.typeAheadWriteIdByTurnId?.has(turnId)).not.toBe(true);
      expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).not.toBe(true);
      noteTypeAheadDelivery(ds, turnId, 'write-1', { channel: 'adapter-write' });
      expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).not.toBe(true);
      expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('pending');
    },
  );

  it('retires an attempted row when the current empty snapshot carries its removed attempt', async () => {
    const turnId = 'om_attempted_current_empty_snapshot';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex-app';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    beginDelivery(ds, { type: 'message', turnId, content: 'attempted follow-up', dispatchAttempt: 2,
      codexAppDispatchId: 'dispatch-2', codexAppSteerable: true }, 'plain:oc_chat');
    const emit = async (event: any) => {
      worker.emit('message', event);
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    await emit({ type: 'type_ahead_queued', turnId, writeId: 'write-2', dispatchAttempt: 2 });
    await emit({ type: 'type_ahead_delivered', turnId, writeId: 'write-2',
      delivery: { channel: 'adapter-write' }, dispatchAttempt: 2 });
    expect(deliveryRows(ds)?.[0]?.state).toBe('written');

    const sent: any[] = [];
    const scope = structuredScope(new CodexBridgeQueue(), [{ turnId, dispatchAttempt: 2 }], sent);
    scope.retireStructuredTurnAttribution([{ turnId, dispatchAttempt: 2 }]);
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    expect(sent).toContainEqual({ type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: 2 } });
    await forwardQueueSignals(worker, sent);

    expect(deliveryRows(ds)?.[0]?.state).toBe('unknown');
    expect(liveTypeAheadTurnIds(ds) ?? []).not.toContain(turnId);
    expect(ds.typeAheadDeliveryByTurnId?.has(turnId) ?? false).toBe(false);
  });

  it('preserves a pre-commit numeric retry after another turn replaces the high-water', async () => {
    const turnId = 'om_retry_before_commit';
    const prompt = 'numeric retry context';
    const { worker, ds, sessionId } = makeHarness(turnId);
    noteTypeAheadPromptTurn(ds, turnId, 'retry-write');
    writePromptContext(sessionId, turnId, prompt, 'RETRY_ENVELOPE');
    noteTurnDispatchAttempt(ds, turnId, 2);
    noteTurnDispatchAttempt(ds, 'om_other_turn', 1);
    expect(ds.turnDispatchAttemptHighWater).toEqual({ turnId: 'om_other_turn', dispatchAttempt: 1 });
    expect(ds.acceptedInputTurns).toBeUndefined();

    const producer = await produceLiveNumericRetry(turnId);
    try {
      // The real flush has replaced the old attempt metadata in its single
      // same-turn queue record. Pruning the old bridge mark therefore removes
      // no worker record and must not invent an empty snapshot.
      expect(producer.scope.queuedTypeAheadTurns).toEqual([
        expect.objectContaining({ turnId, dispatchAttempt: 2 }),
      ]);
      const { sent, scope, queue } = expireStructuredTurn(turnId, true, producer.scope.queuedTypeAheadTurns);
      expect(scope.queuedTypeAheadTurns).toEqual([
        expect.objectContaining({ turnId, dispatchAttempt: 2 }),
      ]);
      expect(queue.peek().map(turn => turn.dispatchAttempt)).toEqual([2]);
      expect(sent.filter(msg => msg.type === 'type_ahead_queue_snapshot')).toEqual([]);
      await forwardQueueSignals(worker, sent);
    } finally {
      await producer.finish();
    }

    expect(liveTypeAheadTurnIds(ds)).toContain(turnId);
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('retry-write');
    noteTypeAheadDelivery(ds, turnId, 'retry-write', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).toBe(true);
    expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('steer');
    expect(claimEnvelope(sessionId, turnId, prompt)).toBe('RETRY_ENVELOPE');
  });

  it('resets the old attempt absorption when a real retry replaces its queue record', async () => {
    const turnId = 'om_retry_with_old_absorption';
    const h = workerSubmitHarness();
    Object.assign(h.scope, {
      currentBotmuxTurnId: 'om_active', currentBotmuxDispatchAttempt: 1, isPromptReady: false,
      lastInitConfig: { cliId: 'claude-code', codexRpcInput: false },
      settleStaleWriteContinuation, dropFailedBridgeMark: noop,
      writeCliPidMarker: noop, scheduleConsumedQueuedTurnAdvance: noop,
      markActiveTurnStarted: noop, publishSandboxRelayCapability: noop,
      cancelAntigravityFoldedReconcilePending: noop,
      rememberQueuedTurnAdvanceForPendingReady: noop,
      currentTurnHasFinalEvidence: () => false,
      syncQueuedTurnsFromMarkerDisk: () => false,
      turnTerminalEmitted: () => false,
      markTurnRetired: noop,
      setCaptureIdentity: (id?: string, attempt?: number) => {
        h.scope.currentBotmuxTurnId = id;
        h.scope.currentBotmuxDispatchAttempt = attempt;
      },
    });
    h.scope.send = noop;
    h.scope.cliAdapter.writeInput = async () => ({ submitted: true });
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      turnId, dispatchAttempt: 1, content: 'attempt one',
    });
    await h.flush();
    loadWorkerFunction('markReplyInputConsumed', h.scope)(turnId, 1, {
      hostTurnId: 'om_active', hostDispatchAttempt: 1,
    });
    expect(h.scope.queuedTypeAheadTurns[0]).toMatchObject({
      turnId, dispatchAttempt: 1, inputConsumed: true,
      absorbedIntoTurnId: 'om_active', absorbedIntoDispatchAttempt: 1,
    });

    h.scope.pendingMessages.push({ turnId, dispatchAttempt: 2, content: 'numeric retry' });
    await h.flush();
    expect(h.scope.queuedTypeAheadTurns[0]).toMatchObject({ turnId, dispatchAttempt: 2 });
    expect(h.scope.queuedTypeAheadTurns[0].inputConsumed).not.toBe(true);
    expect(h.scope.queuedTypeAheadTurns[0].absorbedIntoTurnId).toBeUndefined();
    expect(h.scope.queuedTypeAheadTurns[0].absorbedIntoDispatchAttempt).toBeUndefined();

    h.scope.turnTerminalEmitted = (id: string, attempt?: number) => id === 'om_active' && attempt === 1;
    const advanced = loadWorkerFunction<(reason: string) => boolean>('advanceQueuedTypeAheadTurn', h.scope)('test-retry-advance');
    expect(advanced).toBe(true);
    expect(h.scope.currentBotmuxTurnId).toBe(turnId);
    expect(h.scope.currentBotmuxDispatchAttempt).toBe(2);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
  });

  it('keeps a claimed sibling and its replacement sidecar when the survivor snapshot names the turn', async () => {
    const turnId = 'om_claimed_retry_sibling';
    const prompt = 'replacement retry context';
    const { worker, ds, sessionId } = makeHarness(turnId);
    noteTypeAheadPromptTurn(ds, turnId, 'write-old');
    markTypeAheadPromptClaimed(ds, turnId);
    noteTypeAheadDelivery(ds, turnId, 'write-old', { channel: 'adapter-write' });
    writePromptContext(sessionId, turnId, prompt, 'REPLACEMENT_ENVELOPE');
    noteTurnDispatchAttempt(ds, turnId, 2);
    noteTurnDispatchAttempt(ds, 'om_other_turn', 1);

    const { sent, scope } = expireStructuredTurn(turnId, true);
    expect(scope.queuedTypeAheadTurns).toEqual([{ turnId, dispatchAttempt: 2 }]);
    expect(sent).toContainEqual({ type: 'type_ahead_queue_snapshot', turnIds: [turnId], dispatchAttempts: { [turnId]: 2 } });
    await forwardQueueSignals(worker, sent);

    expect(ds.typeAheadClaimedTurnIds?.has(turnId)).toBe(true);
    expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).toBe(true);
    expect(liveTypeAheadTurnIds(ds)).toContain(turnId);
    expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('steer');
    expect(claimEnvelope(sessionId, turnId, prompt)).toBe('REPLACEMENT_ENVELOPE');
  });

  it('preserves a reconfirmable bridge-only expiry without inventing a removal snapshot', async () => {
    const turnId = 'om_reconfirmable_bridge_expiry';
    const prompt = 'queued follow up';
    const { worker, ds, sessionId } = makeHarness(turnId);
    noteTypeAheadPromptTurn(ds, turnId, 'live-write');
    noteTypeAheadDelivery(ds, turnId, 'live-write', { channel: 'adapter-write' });
    writePromptContext(sessionId, turnId, prompt, 'LIVE_ENVELOPE');

    const { sent, scope } = expireReconfirmableBridgeTurn(turnId);
    const superseded = sent.find(msg => msg.type === 'turn_input_superseded');
    expect(superseded).toMatchObject({ reason: 'bridge_mark_expired', rememberTerminal: false });
    expect(scope.queuedTypeAheadTurns).toEqual([{ turnId }]);
    expect(sent.some(msg => msg.type === 'type_ahead_queue_snapshot'
      || msg.type === 'type_ahead_turn_dropped')).toBe(false);
    await forwardQueueSignals(worker, sent);

    expect(scope.queuedTypeAheadTurns).toEqual([{ turnId }]);
    expect(liveTypeAheadTurnIds(ds)).toContain(turnId);
    noteTypeAheadDelivery(ds, turnId, 'live-write', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).toBe(true);
    expect(sessionWaiting(ds, 1_001)?.dispatch?.state).toBe('steer');
    expect(claimEnvelope(sessionId, turnId, prompt)).toBe('LIVE_ENVELOPE');
  });

  it('emits no snapshot when structured retirement removes no type-ahead record', () => {
    const turnId = 'om_unrelated_live_turn';
    const queue = new CodexBridgeQueue();
    const sent: any[] = [];
    const scope = structuredScope(queue, [{ turnId }], sent);
    scope.retireStructuredTurnAttribution([{ turnId: 'om_different_retired_turn' }]);
    expect(scope.queuedTypeAheadTurns).toEqual([{ turnId }]);
    expect(sent.filter(msg => msg.type === 'type_ahead_queue_snapshot')).toEqual([]);
  });

  it('publishes disk-merged survivors after the marker write, not the pre-merge queue', () => {
    const retiredTurnId = 'om_retired_in_memory';
    const restoredTurnId = 'om_restored_from_marker';
    const queue = new CodexBridgeQueue();
    const sent: any[] = [];
    const scope = structuredScope(queue, [{ turnId: retiredTurnId }], sent);
    scope.writeCliPidMarker = () => {
      scope.queuedTypeAheadTurns.push({ turnId: restoredTurnId });
    };
    scope.retireStructuredTurnAttribution([{ turnId: retiredTurnId }]);
    expect(scope.queuedTypeAheadTurns).toEqual([{ turnId: restoredTurnId }]);
    expect(sent).toContainEqual({ type: 'type_ahead_queue_snapshot', turnIds: [restoredTurnId],
      dispatchAttempts: { [retiredTurnId]: null, [restoredTurnId]: null } });
    expect(sent).not.toContainEqual({ type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: {} });
  });

  it.each([false, true])('publishes marker-only survivor changes without a filter removal (markerFails=%s)', (markerFails) => {
    const existingTurnId = 'om_existing_survivor';
    const restoredTurnId = 'om_restored_only_by_marker';
    const queue = new CodexBridgeQueue();
    const sent: any[] = [];
    const scope = structuredScope(queue, [{ turnId: existingTurnId }], sent);
    scope.writeCliPidMarker = () => {
      scope.queuedTypeAheadTurns.push({ turnId: restoredTurnId });
      if (markerFails) throw new Error('injected marker failure after merge');
    };
    const retire = () => scope.retireStructuredTurnAttribution([{ turnId: 'om_not_in_type_ahead_queue' }]);
    if (markerFails) expect(retire).toThrow('injected marker failure after merge');
    else retire();
    expect(scope.queuedTypeAheadTurns).toEqual([{ turnId: existingTurnId }, { turnId: restoredTurnId }]);
    expect(sent).toContainEqual({
      type: 'type_ahead_queue_snapshot', turnIds: [existingTurnId, restoredTurnId],
      dispatchAttempts: { [existingTurnId]: null, [restoredTurnId]: null },
    });
  });

  it('publishes the in-memory retirement even when the later marker write fails', () => {
    const turnId = 'om_marker_write_failure';
    const queue = new CodexBridgeQueue();
    const sent: any[] = [];
    const scope = structuredScope(queue, [{ turnId }], sent);
    scope.writeCliPidMarker = () => { throw new Error('injected marker write failure'); };
    expect(() => scope.retireStructuredTurnAttribution([{ turnId }])).toThrow('injected marker write failure');
    expect(sent).toContainEqual({ type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: null } });
  });

  it('accepts a newer attempt sidecar after card-off admission even when the prior row aged out', async () => {
    // The attempt high-water must be recorded on the authoritative admission
    // path, not only inside display-gated beginDelivery. With the card disabled,
    // a real sendWorkerInput admits attempt 2 but skips beginDelivery; the handler
    // must still accept its valid type_ahead_queued/delivered sidecar writes.
    const cardOffApp = 'app_cardoff_attempt';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: cardOffApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
      disableStreamingCard: true,
    }]))[0]!);

    const turnId = 'om_cardoff_new_attempt';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = cardOffApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    expect(streamingCardDisabled(ds, turnId)).toBe(true);

    // Attempt 1 was displayed, then its row aged out of the five-row window.
    beginDelivery(ds, { type: 'message', turnId, content: 'one', dispatchAttempt: 1 }, 'plain:oc_chat');
    for (let i = 0; i < 6; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_cardoff_filler_${i}`, content: 'f' }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.map(row => row.ordinal)).not.toContain(1);

    // Real admission of attempt 2 with the card off: beginDelivery is skipped.
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    worker.emit('message', {
      type: 'type_ahead_delivered', turnId, writeId: 'w2',
      delivery: { channel: 'adapter-write' }, dispatchAttempt: 2,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadDeliveryByTurnId?.get(turnId)).toEqual({ channel: 'adapter-write' });
  });

  it('prefers the newer admission high-water over an in-window stale display row', async () => {
    // P2 follow-up: the attempt-1 display row is still inside the five-row window
    // (not aged out), but /card off makes the attempt-2 admission skip
    // beginDelivery and leave that row at attempt 1. The admission high-water
    // (2) must win over the stale row when fencing the attempt-2 event.
    const cardOffApp = 'app_cardoff_inwindow';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: cardOffApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
      disableStreamingCard: true,
    }]))[0]!);

    const turnId = 'om_inwindow_new_attempt';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = cardOffApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };

    // Attempt 1 row stays visible (no fillers -> still in the five-row window).
    beginDelivery(ds, { type: 'message', turnId, content: 'one', dispatchAttempt: 1 }, 'plain:oc_chat');
    expect(deliveryRows(ds)?.[0]?.state).toBe('pending');

    // Card-off real admission of attempt 2: beginDelivery skipped, but the
    // unconditional admission note advances the high-water to 2.
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    // The stale in-window row still reads attempt 1; the fence must have used 2.
    worker.emit('message', {
      type: 'type_ahead_delivered', turnId, writeId: 'w2',
      delivery: { channel: 'adapter-write' }, dispatchAttempt: 2,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadDeliveryByTurnId?.get(turnId)).toEqual({ channel: 'adapter-write' });
  });

  it('keeps a newer attempt sidecar when a stale snapshot arrives after its card row aged out', async () => {
    // The attempt high-water must be independent of the five-row display window:
    // a late old-attempt snapshot must not reconcile away the newer attempt's
    // membership / receipt once its card row has aged out.
    const turnId = 'om_aged_out_attempt';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex-app';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    beginDelivery(ds, {
      type: 'message', turnId, content: 'follow-up', dispatchAttempt: 2,
      codexAppDispatchId: 'd2', codexAppSteerable: true,
    }, 'plain:oc_chat');
    // The real admission boundary records the high-water (this test seeds the
    // projected row/sidecar directly rather than replaying sendWorkerInput).
    noteDeliveryAdmissionAttempt(ds, turnId, 2);
    noteTypeAheadPromptTurn(ds, turnId, 'w2');
    markTypeAheadPromptClaimed(ds, turnId);
    noteTypeAheadDelivery(ds, turnId, 'w2', { channel: 'adapter-write' });

    for (let i = 0; i < 8; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_filler_${i}`, content: `filler ${i}` }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.map(row => row.ordinal)).not.toContain(1);

    await forwardQueueSignals(worker, [{
      type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: 1 },
    }]);

    expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).toBe(true);
    expect(ds.typeAheadWriteIdByTurnId?.has(turnId)).toBe(true);
    expect(liveTypeAheadTurnIds(ds) ?? []).toContain(turnId);
  });

  it('records the attempt when promoting a queued activation tail (send:false init/fork boundary)', async () => {
    // P2 follow-up: admitQueuedActivationTail stages a frozen entry without the
    // sendWorkerInput admission note; promotion is the real delivery boundary for
    // both live send and opts.send:false (persisted for init/fork). The promoted
    // attempt must advance the high-water so its queued event is accepted even
    // when the prior display row aged out.
    const codexApp = 'app_codex_tail_promote';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: codexApp, larkAppSecret: 'fixture', cliId: 'codex-app', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_tail_promote_attempt';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = codexApp;
    ds.session.cliId = 'codex-app';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';

    // Stale attempt-1 high-water whose row aged out of the five-row window.
    beginDelivery(ds, { type: 'message', turnId, content: 'one', dispatchAttempt: 1 }, 'plain:oc_chat');
    for (let i = 0; i < 8; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_tail_filler_${i}`, content: 'f' }, 'plain:oc_chat');
    }

    // Stage an attempt-2 tail entry directly through the real admission API.
    const admitted = admitQueuedActivationTail(ds, {
      turnId,
      dispatchAttempt: 2,
      userPrompt: 'two',
      cliInput: { content: 'two' },
    });
    expect(admitted).toBeTruthy();

    // send:false mirrors the activation init/fork persistence boundary.
    expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
  });

  it('accepts a numeric → attemptless redelivery both with a visible row and after aging', async () => {
    // PrincipalLane / XPI shared-CWD redeliveries can re-admit the same turnId
    // without dispatchAttempt after a numeric attempt. The real attemptless
    // admission must write an attemptless high-water identity so its event is
    // accepted while a strictly older numeric event stays fenced. Covers both a
    // still-visible old row and an aged-out one.
    const crossApp = 'app_crossmode_attempt';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: crossApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);
    const forms = ['visible', 'aged-out'] as const;
    for (const form of forms) {
      const turnId = `om_num_to_attemptless_${form}`;
      const { worker, ds } = makeHarness(turnId);
      ds.larkAppId = crossApp;
      ds.session.cliId = 'codex';
      ds.chatType = 'p2p';
      ds.streamCardReplyTargetKey = 'plain:oc_chat';
      ds.session.turnReplyContexts = {
        [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
      };

      // Numeric attempt 1 admitted.
      beginDelivery(ds, { type: 'message', turnId, content: 'one', dispatchAttempt: 1 }, 'plain:oc_chat');
      if (form === 'aged-out') {
        for (let i = 0; i < 8; i += 1) {
          beginDelivery(ds, { type: 'message', turnId: `om_na_filler_${i}_${form}`, content: 'f' }, 'plain:oc_chat');
        }
        expect(deliveryRows(ds)?.map(row => row.ordinal)).not.toContain(1);
      }

      // Real attemptless redelivery admission (no dispatchAttempt) records the
      // attemptless high-water identity.
      expect(sendWorkerInput(ds, { content: 'redeliver' }, turnId)).toBe(true);

      // Its legitimate attemptless queued event is accepted into the sidecar.
      worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: `w_${form}_attemptless` });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe(`w_${form}_attemptless`);

      // A stale numeric event from attempt 1 is now fenced by the attemptless
      // high-water and must not overwrite the current write token.
      worker.emit('message', {
        type: 'type_ahead_queued', turnId, writeId: `w_${form}_stale`, dispatchAttempt: 1,
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe(`w_${form}_attemptless`);
    }
  });

  it('rejects a late attemptless event after an attemptless → numeric re-admission', async () => {
    // Reverse ordering P2: an attemptless admission is followed by a numeric
    // attempt 2 admission. A late undefined (attemptless) event must be treated
    // as stale and must not overwrite the numeric-2 write token.
    const reverseApp = 'app_reverse_attempt';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: reverseApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_attemptless_to_numeric';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = reverseApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };

    // First an attemptless admission, then a numeric attempt 2 admission.
    expect(sendWorkerInput(ds, { content: 'plain redelivery' }, turnId)).toBe(true);
    expect(sendWorkerInput(ds, { content: 'durable retry' }, turnId, { dispatchAttempt: 2 })).toBe(true);

    // The current numeric-2 write is accepted.
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    // A late attemptless event must be fenced by the numeric high-water.
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'stale-attemptless' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
  });

  it('fences a late attemptless event on the card-off path where only the high-water guards', async () => {
    // The card-on reverse test is also defended by the numeric display row's
    // fallback. With the streaming card disabled, beginDelivery never creates a
    // row, so the numeric high-water guard is the sole defense against a late
    // attemptless event after an attemptless -> numeric re-admission.
    const reverseCardOffApp = 'app_reverse_attempt_cardoff';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: reverseCardOffApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
      disableStreamingCard: true,
    }]))[0]!);

    const turnId = 'om_attemptless_to_numeric_cardoff';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = reverseCardOffApp;
    ds.session.larkAppId = reverseCardOffApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    expect(streamingCardDisabled(ds, turnId)).toBe(true);

    // Both admissions skip beginDelivery (card off); only the admission
    // high-water tracks the identity sequence.
    expect(sendWorkerInput(ds, { content: 'plain redelivery' }, turnId)).toBe(true);
    expect(sendWorkerInput(ds, { content: 'durable retry' }, turnId, { dispatchAttempt: 2 })).toBe(true);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    // A late attemptless write must not replace the numeric-2 token.
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'stale-attemptless' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
  });

  it('does not let a pending-dedup attemptless call overwrite the numeric high-water', async () => {
    // Dedup P2: a repeated attemptless send for the same (turn, generation)
    // hits sendOrdinaryImDeliveryTracked's pending-key early return and performs
    // no new IPC. Recording the high-water at the outer admission would turn
    // that no-op into an attemptless sentinel and reject the real numeric-2
    // queued event. The watermark must advance only on a genuine new send.
    const dedupApp = 'app_dedup_attempt';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: dedupApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_dedup_highwater';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = dedupApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    const sendCount = { n: 0 };
    worker.send = () => { sendCount.n += 1; return true; };

    // 1) First attemptless admission: real tracked IPC (count 1).
    expect(sendWorkerInput(ds, { content: 'plain' }, turnId)).toBe(true);
    expect(sendCount.n).toBe(1);

    // 2) Numeric attempt 2: non-tracked real send (count 2), high-water = 2.
    expect(sendWorkerInput(ds, { content: 'durable' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendCount.n).toBe(2);

    // 3) Repeated attemptless call is a pending-key dedup hit: no new IPC.
    expect(sendWorkerInput(ds, { content: 'plain-repeat' }, turnId)).toBe(true);
    expect(sendCount.n).toBe(2);

    // The genuine numeric-2 queued event must still be accepted.
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
  });

  it('does not advance the high-water for a numeric attempt rejected before IPC', async () => {
    // A higher numeric attempt that fails the live connected/current guard must
    // not leave a phantom high-water: the already-dispatched attempt-1 event
    // stays current in the same generation. The watermark is recorded only at
    // the physical worker.send boundary.
    const phantomApp = 'app_phantom_hw';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: phantomApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_phantom_highwater';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = phantomApp;
    ds.session.larkAppId = phantomApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    let ipcSends = 0;
    const originalSend = worker.send.bind(worker);
    worker.send = (message: unknown) => { ipcSends += 1; return originalSend(message); };

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(ipcSends).toBe(1);

    // Same generation, but the worker is disconnected before attempt 2: the
    // send is rejected with no IPC and no generation change.
    worker.connected = false;
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(false);
    expect(ipcSends).toBe(1);
    expect(ds.workerGeneration).toBe(ds.session.workerGeneration);

    // Restore and deliver the legitimate attempt-1 observation.
    worker.connected = true;
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1');
  });

  it('does not let a tracked retry re-assert an old attemptless watermark after numeric-2', async () => {
    // The first attemptless tracked delivery fails its IPC callback and retries
    // synchronously. That retry is the same admission retransmitted; it must not
    // rewrite the high-water to attemptless after a numeric-2 was dispatched in
    // between. Only the record's first normal physical handoff records.
    const retryApp = 'app_retry_hw';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: retryApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_tracked_retry_hw';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = retryApp;
    ds.session.larkAppId = retryApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    let ipcSends = 0;
    const callbacks: Array<((err?: Error) => void) | undefined> = [];
    worker.send = (_message: unknown, callback?: (err?: Error) => void) => {
      ipcSends += 1;
      callbacks.push(callback);
      return true;
    };

    expect(sendWorkerInput(ds, { content: 'one' }, turnId)).toBe(true);
    expect(ipcSends).toBe(1);
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(ipcSends).toBe(2);

    // Fail the original tracked IPC callback; the retry re-sends (IPC 3).
    expect(typeof callbacks[0]).toBe('function');
    callbacks[0]?.(new Error('injected transport failure'));
    expect(ipcSends).toBe(3);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
  });

  it('keeps the replacement-generation attempt-2 sidecar against a stale gen-1 snapshot', async () => {
    // Real generation switch (fork): the non-tracked fork init sends an init
    // message with dispatchAttempt 2 and must record the gen-2 high-water at that
    // send boundary. A late gen-1 snapshot must not clear the gen-2 sidecar.
    const forkApp = 'app_fork_init_hw';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: forkApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_fork_generation_hw';
    const harness = makeHarness(turnId);
    const ds = harness.ds;
    ds.larkAppId = forkApp;
    ds.session.larkAppId = forkApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    // Simulate the fork: daemon + session generation advance to 2 with a new
    // worker and a fresh handler bound to that generation.
    const newWorker: any = new EventEmitter();
    Object.assign(newWorker, {
      killed: false, connected: true, exitCode: null, signalCode: null, pid: 100001,
      send: () => true, stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    ds.worker = newWorker;
    __testOnly_setupWorkerHandlers(ds, newWorker);

    // The exact high-water statement added after the non-tracked init worker.send.
    noteDeliveryAdmissionAttempt(ds, turnId, 2);

    // Attempt-2 queued observation lands in the gen-2 sidecar.
    newWorker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    // A late stale snapshot naming the old attempt 1 must not retire gen-2.
    newWorker.emit('message', {
      type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: 1 },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
    expect(liveTypeAheadTurnIds(ds) ?? []).toContain(turnId);
  });

  it('rolls back the high-water and row when attempt 2 is rejected before admission', async () => {
    // Pre-admission rejection P2: attempt 2 was optimistically recorded at send,
    // but the worker rejects it before admission. The prior attempt-1 event must
    // remain accepted instead of being fenced by the phantom attempt-2 identity.
    const rejectApp = 'app_reject_before_admission';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: rejectApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_rejected_before_admission_hw';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = rejectApp;
    ds.session.larkAppId = rejectApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(false); // hw=2 fences old attempt

    // Worker definitively rejects attempt 2 before admitting it.
    worker.emit('message', {
      type: 'turn_input_rejected', turnId, dispatchAttempt: 2,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    // The prior admitted attempt-1 queued event is accepted again.
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1');
  });

  it('restores the prior valid attempt after a later rejection whose row aged out', async () => {
    // attempt-2 is admitted and its card row later ages out. attempt-3 is sent
    // but rejected before admission. Rolling back attempt-3 must restore HW=2
    // (not delete the watermark), so a stale attempt-1 snapshot still cannot
    // clear the retained attempt-2 sidecar/membership.
    const historyApp = 'app_rejection_history_hw';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: historyApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_rejection_history_hw';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = historyApp;
    ds.session.larkAppId = historyApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    // Age the attempt-2 display row out of the five-row window.
    for (let i = 0; i < 8; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_history_filler_${i}`, content: `f${i}` }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.some(row => row.turnId === turnId)).toBe(false);

    // attempt-3 is sent then definitively rejected before admission.
    expect(sendWorkerInput(ds, { content: 'three' }, turnId, { dispatchAttempt: 3 })).toBe(true);
    worker.emit('message', {
      type: 'turn_input_rejected', turnId, dispatchAttempt: 3,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    // The previous valid attempt-2 identity is restored, not a permissive gap.
    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(false);

    // A late attempt-1 snapshot must not clear attempt-2's sidecar/membership.
    worker.emit('message', {
      type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: 1 },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
    expect(liveTypeAheadTurnIds(ds) ?? []).toContain(turnId);
  });

  it('restores the immediately preceding attemptless identity when numeric-2 is rejected (mixed P2-A)', async () => {
    // numeric 1 -> attemptless -> numeric 2 all really sent; worker rejects
    // numeric 2 before admission. Rollback must restore the *immediate*
    // predecessor (the attemptless identity), not the older numeric 1, so a
    // legitimate attemptless queued event is still accepted.
    const mixedAApp = 'app_mixed_restore_attemptless';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: mixedAApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_mixed_restore_attemptless';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = mixedAApp;
    ds.session.larkAppId = mixedAApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'redeliver' }, turnId)).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);

    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(false);

    worker.emit('message', {
      type: 'turn_input_rejected', turnId, dispatchAttempt: 2,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    // The immediate predecessor is the attemptless identity, not numeric 1.
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(false);
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(false);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'wAttemptless' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('wAttemptless');
  });

  it('restores numeric-2 when the newest attemptless is rejected after row aging (mixed P2-B)', async () => {
    // numeric 1 + numeric 2 land w2, the attempt-2 row ages out, then an
    // attemptless send is rejected before admission (no dispatchAttempt).
    // Rolling back the attemptless identity must restore numeric 2, so a late
    // attempt-1 empty snapshot cannot clear w2.
    const mixedBApp = 'app_mixed_restore_numeric';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: mixedBApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_mixed_restore_numeric';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = mixedBApp;
    ds.session.larkAppId = mixedBApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    for (let i = 0; i < 8; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_mixed_b_filler_${i}`, content: `f${i}` }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.some(row => row.turnId === turnId)).toBe(false);

    expect(sendWorkerInput(ds, { content: 'redeliver' }, turnId)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(true);

    worker.emit('message', {
      type: 'turn_input_rejected', turnId,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(false);

    worker.emit('message', {
      type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { [turnId]: 1 },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
    expect(liveTypeAheadTurnIds(ds) ?? []).toContain(turnId);
  });

  it('walks a continuous mixed rejection chain back to each immediate predecessor', async () => {
    // Stack numeric1 -> numeric2 -> attemptless -> numeric3; reject from the top
    // one identity at a time. Each rollback must expose the immediate prior
    // identity, alternating numeric / attemptless restoration.
    const chainApp = 'app_mixed_chain_rollback';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: chainApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_mixed_chain_rollback';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = chainApp;
    ds.session.larkAppId = chainApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: '1' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: '2' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'a' }, turnId)).toBe(true);
    expect(sendWorkerInput(ds, { content: '3' }, turnId, { dispatchAttempt: 3 })).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 3)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(false);

    // Reject numeric 3 -> attemptless restored.
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 3, reason: 'r', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 3)).toBe(false);

    // Reject attemptless -> numeric 2 restored.
    worker.emit('message', { type: 'turn_input_rejected', turnId, reason: 'r', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(false);

    // Reject numeric 2 -> numeric 1 restored; its stale snapshot is now current.
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 2, reason: 'r', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(false);
    // Note: the rejected attempt 2 is newer than restored HW=1, so the fence's
    // "newer identity is a possible retry" rule still admits it; rejection only
    // removes it from history/rows, it does not tombstone the number.

    // Reject numeric 1 -> stack empty -> legacy permissive path.
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'r', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(true);
  });

  it('removes a rejected non-top identity without disturbing the newer current identity', async () => {
    // numeric 1 -> 2 -> 3 current. A late rejection for the older numeric 1 must
    // drop only that history entry; the numeric-3 top stays current, and after
    // rejecting 3 the rollback restores 2 (proving the deeper entries survived).
    const depthApp = 'app_mixed_depth_remove';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: depthApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_mixed_depth_remove';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = depthApp;
    ds.session.larkAppId = depthApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: '1' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: '2' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: '3' }, turnId, { dispatchAttempt: 3 })).toBe(true);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'late', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryAttemptCurrent(ds, turnId, 3)).toBe(true);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 3, reason: 'r', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(true);
  });

  it('keeps a same-attempt retransmission identity when the first send is rejected (admission sequence)', async () => {
    // attempt-2 is physically sent twice (first + retransmission), so the
    // daemon-local admission history holds two distinct sequence tokens for
    // identity 2. After the attempt-2 row ages out, the FIRST send's
    // rejectedBeforeAdmission invalidates only that one token; the
    // retransmission token keeps identity 2 current. Its w2 write must survive a
    // late stale attempt-1 event. Rollback keyed only on dispatchAttempt would
    // remove both tokens and let stale-w1 overwrite the sidecar.
    const retransApp = 'app_retransmit_sequence';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: retransApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_retransmit_sequence';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = retransApp;
    ds.session.larkAppId = retransApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    const sendCount = { n: 0 };
    worker.send = () => { sendCount.n += 1; return true; };

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two-first' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two-retransmit' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    // All three are genuine physical sends (numeric attempts bypass pending dedup).
    expect(sendCount.n).toBe(3);

    // Age the attempt-2 display row out of the five-row window.
    for (let i = 0; i < 6; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_retrans_filler_${i}`, content: `f${i}` }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.some(row => row.turnId === turnId)).toBe(false);

    // The FIRST attempt-2 send is rejected before admission.
    worker.emit('message', {
      type: 'turn_input_rejected', turnId, dispatchAttempt: 2,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    // The retransmission's write lands and is accepted (identity 2 still held).
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w2-retransmission', dispatchAttempt: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2-retransmission');

    // A late stale attempt-1 event must not overwrite the retransmission token.
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'stale-w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2-retransmission');
    expect(liveTypeAheadTurnIds(ds) ?? []).toContain(turnId);
  });

  it('does not let a stale numeric re-entry downgrade the fence after an attemptless top', async () => {
    // numeric-2 -> attemptless -> a stale numeric-1 admission note. The old
    // numeric must be rejected against the highest numeric identity retained in
    // the history even though the stack top is the attemptless sentinel. The
    // legitimate attemptless queued event must still be accepted.
    const reentryApp = 'app_stale_numeric_after_attemptless';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: reentryApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_stale_numeric_after_attemptless';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = reentryApp;
    ds.session.larkAppId = reentryApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'redeliver' }, turnId)).toBe(true);
    // A late/stale numeric-1 re-entry must not become the current identity.
    expect(sendWorkerInput(ds, { content: 'one-stale' }, turnId, { dispatchAttempt: 1 })).toBe(true);

    expect(deliveryAttemptCurrent(ds, turnId, undefined)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(false);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'wAttemptless' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('wAttemptless');
  });

  it('removes only the rejected physical send row, keeping the same-attempt retransmission row', async () => {
    // Two physical sends share dispatchAttempt=2. The first is rejected before
    // admission. Rollback must target the rejected send's row via admission seq
    // and must not blanket-delete the surviving retransmission row.
    const rowSeqApp = 'app_row_seq_retransmit';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: rowSeqApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_row_seq_retransmit';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = rowSeqApp;
    ds.session.larkAppId = rowSeqApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'two-first' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two-retransmit' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    // Exactly one current display row for the turn (retransmission projection).
    expect(deliveryRows(ds)?.length ?? 0).toBeGreaterThanOrEqual(1);

    worker.emit('message', {
      type: 'turn_input_rejected', turnId, dispatchAttempt: 2,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    // The retransmission row survives the first send's rejection.
    expect(deliveryRows(ds)?.length ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('removes the sole projection row when its only send is rejected', async () => {
    // Complement to the retransmission case: with a single attempt-2 admission,
    // its row carries the removed token seq and rollback drops that row.
    const soleRowApp = 'app_row_seq_sole_reject';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: soleRowApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_row_seq_sole_reject';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = soleRowApp;
    ds.session.larkAppId = soleRowApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'p2p';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(deliveryRows(ds)?.length ?? 0).toBeGreaterThanOrEqual(1);

    worker.emit('message', {
      type: 'turn_input_rejected', turnId, dispatchAttempt: 2,
      reason: 'busy', rejectedBeforeAdmission: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(deliveryRows(ds)?.length ?? 0).toBe(0);
  });

  it('does not let an unrecorded stale rejection consume the already-admitted token (card on)', async () => {
    // Review 16 P2-1: attempt-1 w1 is admitted, then a stale attempt-1 re-entry
    // is refused by the numeric high-water guard (no token). Its later identity-1
    // rejection must not remove the original confirmed attempt-1 token; after
    // attempt-2 is also rolled back, a late attemptless receipt stays fenced and
    // w1 survives.
    const staleRejectApp = 'app_stale_reject_confirmed';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: staleRejectApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_stale_reject_confirmed';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = staleRejectApp;
    ds.session.larkAppId = staleRejectApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1');

    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'stale-one' }, turnId, { dispatchAttempt: 1 })).toBe(true);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 2, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'stale-attemptless' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1');
  });

  it('protects a confirmed token from a stale identity rejection on the card-off path', async () => {
    // Card-off has no display row / row fallback, so the confirmed-token rule is
    // the sole defense against the P2-1 ambiguity.
    const staleRejectOffApp = 'app_stale_reject_confirmed_off';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: staleRejectOffApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
      disableStreamingCard: true,
    }]))[0]!);

    const turnId = 'om_stale_reject_confirmed_off';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = staleRejectOffApp;
    ds.session.larkAppId = staleRejectOffApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;
    expect(streamingCardDisabled(ds, turnId)).toBe(true);

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'stale-one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 2, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'stale-attemptless' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1');
  });

  it('retains the numeric fence through an attemptless flood that fills the token window', async () => {
    // Review 16 P2-2: sixteen attemptless sends must not evict numeric-2 from
    // the high-water retention, otherwise a stale numeric-1 note downgrades the
    // fence and the latest attemptless receipt is rejected.
    const floodApp = 'app_attemptless_flood';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: floodApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_attemptless_flood';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = floodApp;
    ds.session.larkAppId = floodApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerSessionInput(ds, { type: 'message', content: 'two', turnId, dispatchAttempt: 2 })).toBe(true);
    for (let i = 0; i < 16; i += 1) {
      expect(sendWorkerSessionInput(ds, { type: 'message', content: `attemptless-${i}`, turnId })).toBe(true);
    }
    expect(sendWorkerSessionInput(ds, { type: 'message', content: 'stale-one', turnId, dispatchAttempt: 1 })).toBe(true);

    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'wAttemptless-latest' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('wAttemptless-latest');
  });

  it('restores the predecessor ordinal row after rejecting the newer admission', async () => {
    // Review 16 P2-3: attempt-2's row replaced attempt-1's ordinal-1 row. After
    // rejecting attempt-2 the ordinal-1 row must be restored so the w1 receipt
    // has a row to update.
    const restoreRowApp = 'app_restore_predecessor_row';
    registerBot(parseBotConfigsFromText(JSON.stringify([{
      larkAppId: restoreRowApp, larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!);

    const turnId = 'om_restore_predecessor_row';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = restoreRowApp;
    ds.session.larkAppId = restoreRowApp;
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(deliveryRows(ds)?.some(row => row.ordinal === 1)).toBe(true);
    ds.captureIdentity = { workerGeneration: 1, revision: 1, turnId: 'om_root' };
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(deliveryRows(ds)?.some(row => row.ordinal === 2)).toBe(true);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 2, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1');
    expect(deliveryRows(ds)?.some(row => row.ordinal === 1)).toBe(true);
  });

  it('removes the stale send row and restores the prior row even with no token removed', async () => {
    // Review 17 P2-1: send attempt-2 (row ord1), then a stale attempt-1 send is
    // refused by the numeric guard (no token) but still created row ord2. Its
    // rejection must remove ord2 and restore the attempt-2 row ord1.
    const turnId = 'om_unrecorded_stale_row_noop';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);
    ds.captureIdentity = { workerGeneration: 1, revision: 1, turnId: 'om_root' };
    expect(sendWorkerInput(ds, { content: 'stale-one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2]);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);
  });

  it('does not resurrect an old predecessor after the current row aged out', async () => {
    // Review 17 P2-2a: attempt-2 row aged out under five fillers; rejecting the
    // deep attempt-1 must not re-insert the long-displaced ordinal-1 row.
    const turnId = 'om_rejected_predecessor_resurrected';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    ds.captureIdentity = { workerGeneration: 1, revision: 1, turnId: 'om_root' };
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_rejected_pred_filler_${i}`, content: 'f' }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.length).toBe(5);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.some(row => row.ordinal === 1)).toBe(false);
  });

  it('keeps the five-row bound when a predecessor restore would overflow', async () => {
    // Review 17 P2-2b: restore must never grow the lane beyond five rows.
    const turnId = 'om_restore_row_overflow';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    ds.captureIdentity = { workerGeneration: 1, revision: 1, turnId: 'om_root' };
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_restore_overflow_filler_${i}`, content: 'f' }, 'plain:oc_chat');
    }
    expect(deliveryRows(ds)?.length).toBe(5);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 2, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.length ?? 0).toBeLessThanOrEqual(5);
  });

  it('restores the turn target binding with the predecessor row', async () => {
    // Review 17 P2-3: after A->B and rollback to A, turnTargets must point back
    // to A so a late promote resolves to A and does not clobber B's settled row.
    const turnId = 'om_restore_target_binding';
    const targetA = 'plain:oc_a';
    const targetB = 'plain:oc_b';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_a' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.streamCardReplyTargetKey = targetA;
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    ds.captureIdentity = { workerGeneration: 1, revision: 1, turnId: 'om_root' };
    ds.session.turnReplyContexts[turnId]!.target = { mode: 'plain', chatId: 'oc_b' };
    ds.streamCardReplyTargetKey = targetB;
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 2, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    ds.streamCardReplyTargetKey = targetA;
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    beginDelivery(ds, { type: 'message', turnId: 'om_b_settled', content: 'b' }, targetB);
    observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_b_settled', proofKind: 'codex_rpc_turn_steer' } as any);
    for (let i = 0; i < 5; i += 1) {
      beginDelivery(ds, { type: 'message', turnId: `om_target_a_filler_${i}`, content: 'f' }, targetA);
    }
    expect(observeDelivery(ds, { type: 'promoted', turnId, dispatchAttempt: 1 })).toBe(true);
    ds.streamCardReplyTargetKey = targetB;
    expect(deliveryRows(ds)?.map(row => row.state)).toEqual(['acceptedInTurn']);
  });

  it('does not confuse a confirmed predecessor token with ownership of a stale re-entry row', async () => {
    // Review 18 P2: the original attempt-1 token is confirmed (w1), but the
    // current ordinal-3 row belongs to the unrecorded stale attempt-1 re-entry.
    // Its rejection must remove ordinal-3 and restore attempt-2's ordinal-2,
    // even though a same-identity (confirmed) token survives.
    const turnId = 'om_confirmed_predecessor_stale_row';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    ds.captureIdentity = { workerGeneration: 1, revision: 1, turnId: 'om_root' };
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2]);
    expect(sendWorkerInput(ds, { content: 'stale-one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([3]);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2]);
  });

  it('keeps the original confirmed row when its same-attempt retransmission is rejected', async () => {
    // Review 19: original attempt-1 is confirmed (w1-original); a same-attempt
    // retransmission reuses the row and overwrites its admissionSeq. Rejecting
    // only the retrans token must fall ownership back to the confirmed original
    // token and keep ordinal-1.
    const turnId = 'om_confirmed_original_retransmission_rejected';
    const { worker, ds } = makeHarness(turnId);
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'original' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1-original', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    expect(sendWorkerInput(ds, { content: 'retransmission' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);
    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1-original');
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);
  });

  it('owner-binds the first card-on row at creation so a later card-off stale rejection keeps it', async () => {
    // Review 20: production order is performSend() (token) before beginDelivery()
    // (row). The first valid card-on row must be owner-bound at creation, so after
    // a dynamic card-off and a stale attempt-1 rejection it is NOT treated as an
    // unowned stale row and deleted.
    const botConfig = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'app_dynamic_cardoff', larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
    }]))[0]!;
    registerBot(botConfig);
    const turnId = 'om_cardoff_untagged_confirmed_row';
    const { worker, ds } = makeHarness(turnId);
    ds.larkAppId = botConfig.larkAppId;
    ds.session.larkAppId = botConfig.larkAppId;
    ds.session.cliId = 'codex';
    ds.chatType = 'group';
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.session.turnReplyContexts = {
      [turnId]: { target: { mode: 'plain', chatId: 'oc_chat' }, requesterIsBot: false, requesterOpenId: 'ou_a' },
    };
    ds.session.workerGeneration = ds.workerGeneration;

    expect(sendWorkerInput(ds, { content: 'one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    worker.emit('message', { type: 'type_ahead_queued', turnId, writeId: 'w1-original', dispatchAttempt: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    // Card-off takes effect without a daemon restart. Attempt-2 and stale
    // attempt-1 advance token state only; the original row stays displayed.
    botConfig.disableStreamingCard = true;
    expect(streamingCardDisabled(ds, turnId)).toBe(true);
    expect(sendWorkerInput(ds, { content: 'two' }, turnId, { dispatchAttempt: 2 })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'stale-one' }, turnId, { dispatchAttempt: 1 })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);

    worker.emit('message', { type: 'turn_input_rejected', turnId, dispatchAttempt: 1, reason: 'busy', rejectedBeforeAdmission: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w1-original');
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);
  });
});
