import { createServer, type Server } from 'node:http';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import {
  composeRowFromActive,
  composeRowFromClosed,
  composeRowFromPersistedActive,
} from '../src/core/dashboard-rows.js';
import {
  clearWorkerQueueState,
  composeSessionQueueState,
  normalizeSessionQueueState,
  recordWorkerQueueState,
  UNKNOWN_SESSION_QUEUE_STATE,
} from '../src/core/session-queue-state.js';
import type { DaemonSession } from '../src/core/types.js';
import { cliAuthBind, verifyHmac } from '../src/dashboard/auth.js';
import { prefixRestartNote } from '../src/services/restart-interruption.js';
import {
  normalizeSessionRow,
  UNKNOWN_OBSERVE_QUEUE_STATE,
  type RawSessionRow,
} from '../src/services/session-observe.js';
import { fetchObserveSession } from '../src/services/session-observe-command-fetch.js';
import { saveUnsentInputs, takeUnsentInputs } from '../src/services/unsent-input-journal.js';
import type { Session } from '../src/types.js';
import {
  ensurePendingCliInputEnqueuedAt,
  mergeQueuedCliInput,
  promoteInteractiveInputPastSchedules,
  resetPreservingPendingCliInputs,
  summarizePendingCliInputQueue,
  type PendingCliInput,
} from '../src/utils/pending-input-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const SECRET = 'observe-queue-enqueued-at-secret';

const trustedUser = {
  requestUserOpenId: 'ou_user_a',
  requestUserUnionId: 'on_user_a',
  requestLarkAppId: 'cli_queue_test',
  senderType: 'user' as const,
};

const trustedOtherUser = {
  requestUserOpenId: 'ou_user_b',
  requestUserUnionId: 'on_user_b',
  requestLarkAppId: 'cli_queue_test',
  senderType: 'user' as const,
};

function makeFakeWorker(pid = 4242) {
  const worker = new EventEmitter() as any;
  worker.pid = pid;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn(() => { worker.killed = true; });
  return worker;
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess_queue_1',
    larkAppId: 'cli_queue_test',
    chatId: 'oc_queue',
    chatType: 'group',
    rootMessageId: 'om_queue_root',
    scope: 'thread',
    title: 'Queue observe test',
    cliId: 'claude-code',
    backendType: 'pty',
    workingDir: '/workspace/demo',
    status: 'active',
    createdAt: new Date(1_700_000_000_000).toISOString(),
    lastMessageAt: new Date(1_700_000_010_000).toISOString(),
    ...overrides,
  } as Session;
}

function makeDaemonSession(
  overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {},
): DaemonSession {
  const { sessionOverrides, ...rest } = overrides;
  const session = makeSession(sessionOverrides);
  const worker = 'worker' in rest ? rest.worker : makeFakeWorker();
  return {
    session,
    worker,
    workerPort: 9001,
    workerToken: 'tok',
    workerReady: true,
    larkAppId: session.larkAppId ?? 'cli_queue_test',
    chatId: session.chatId,
    chatType: session.chatType,
    scope: session.scope,
    spawnedAt: 1_700_000_000_000,
    lastMessageAt: 1_700_000_010_000,
    hasHistory: true,
    workingDir: session.workingDir,
    displayMode: 'hidden',
    lastScreenContent: '',
    lastScreenStatus: 'idle',
    initConfig: { backendType: 'pty' },
    ...rest,
  } as unknown as DaemonSession;
}

let server: Server | undefined;
let tmpRoot: string | undefined;

afterEach(async () => {
  vi.useRealTimers();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = undefined;
});

describe('PendingCliInput enqueuedAt tracking and queue summarization', () => {
  it('records enqueuedAt on enqueue, counts per queued entry when coalesced, and preserves earliest timestamp', () => {
    const t1 = 1_700_000_001_000;
    const t2 = 1_700_000_002_500;
    const t3 = 1_700_000_004_000;
    const t4 = 1_700_000_009_000;

    const pending: PendingCliInput[] = [];
    const first = ensurePendingCliInputEnqueuedAt(
      { content: 'msg 1', turnId: 'om_1', trustedCaller: trustedUser },
      t1,
    );
    pending.push(first);
    expect(first.enqueuedAt).toBe(t1);
    expect(summarizePendingCliInputQueue(pending)).toEqual({ pendingCount: 1, oldestEnqueuedAt: t1 });

    // Coalescing two follow-ups into the first entry keeps count=1 (not 3) and earliest enqueuedAt=t1.
    const second = ensurePendingCliInputEnqueuedAt(
      { content: 'msg 2', turnId: 'om_2', trustedCaller: trustedUser },
      t2,
    );
    expect(mergeQueuedCliInput(pending, second)).toBe(true);
    const third = ensurePendingCliInputEnqueuedAt(
      { content: 'msg 3', turnId: 'om_3', trustedCaller: trustedUser },
      t3,
    );
    expect(mergeQueuedCliInput(pending, third)).toBe(true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.structuredSourceTurnIds).toEqual(['om_1', 'om_2', 'om_3']);
    expect(pending[0]?.enqueuedAt).toBe(t1);
    expect(summarizePendingCliInputQueue(pending)).toEqual({ pendingCount: 1, oldestEnqueuedAt: t1 });

    // Different trusted caller cannot coalesce -> creates entry #2.
    const fourth = ensurePendingCliInputEnqueuedAt(
      { content: 'other user', turnId: 'om_4', trustedCaller: trustedOtherUser },
      t4,
    );
    expect(mergeQueuedCliInput(pending, fourth)).toBe(false);
    pending.push(fourth);
    expect(summarizePendingCliInputQueue(pending)).toEqual({ pendingCount: 2, oldestEnqueuedAt: t1 });

    // Re-stamping preserves original enqueuedAt.
    ensurePendingCliInputEnqueuedAt(pending[0]!, t4 + 99_000);
    expect(pending[0]?.enqueuedAt).toBe(t1);

    // Dequeuing head advances oldestEnqueuedAt to the second entry.
    pending.shift();
    expect(summarizePendingCliInputQueue(pending)).toEqual({ pendingCount: 1, oldestEnqueuedAt: t4 });

    // Draining queue clears count to 0 and oldestEnqueuedAt to null.
    pending.shift();
    expect(summarizePendingCliInputQueue(pending)).toEqual({ pendingCount: 0, oldestEnqueuedAt: null });
  });

  it('keeps the minimum enqueuedAt when merging an earlier timestamp into a later tail', () => {
    const pending: PendingCliInput[] = [
      { content: 'later', turnId: 'om_later', trustedCaller: trustedUser, enqueuedAt: 5_000 },
    ];
    expect(mergeQueuedCliInput(pending, {
      content: 'earlier',
      turnId: 'om_earlier',
      trustedCaller: trustedUser,
      enqueuedAt: 2_000,
    })).toBe(true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.enqueuedAt).toBe(2_000);
  });

  it('preserves enqueuedAt across reset, schedule promotion reorder, restart note prefix, and unsent-input journal persistence', () => {
    const tSched = 1_700_000_010_000;
    const tHuman = 1_700_000_020_000;
    const scheduleItem: PendingCliInput = {
      content: 'scheduled check',
      turnId: 'schedule:a1b2c3d4:00000001-1234-1234-1234-123456789abc',
      queueAfterActiveTurn: true,
      trustedCaller: { ...trustedUser, source: 'schedule_creator' },
      enqueuedAt: tSched,
    };
    const humanItem: PendingCliInput = {
      content: 'urgent follow-up',
      turnId: 'om_human',
      trustedCaller: trustedUser,
      enqueuedAt: tHuman,
    };
    const pending: PendingCliInput[] = [scheduleItem, humanItem];

    // Promotion moves newer human ahead of older schedule, but oldestEnqueuedAt still finds min (tSched).
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(true);
    expect(pending[0]?.turnId).toBe('om_human');
    expect(pending[0]?.enqueuedAt).toBe(tHuman);
    expect(pending[1]?.enqueuedAt).toBe(tSched);
    expect(summarizePendingCliInputQueue(pending)).toEqual({ pendingCount: 2, oldestEnqueuedAt: tSched });

    // Reset preserves entries and their enqueuedAt.
    resetPreservingPendingCliInputs(pending, () => { pending.length = 0; });
    expect(pending.map(item => item.enqueuedAt)).toEqual([tHuman, tSched]);

    // Restart note prefix preserves enqueuedAt.
    const prefixed = prefixRestartNote(pending[0]!, '[note]');
    expect(prefixed.enqueuedAt).toBe(tHuman);

    // Persistence through unsent-input journal preserves enqueuedAt.
    tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-queue-journal-'));
    const journalPath = join(tmpRoot, 'session.unsent.json');
    expect(saveUnsentInputs(journalPath, pending, tHuman + 5_000)).toBe(2);
    const restored = takeUnsentInputs(journalPath, { nowMs: tHuman + 10_000 });
    expect(restored.inputs.map(item => item.enqueuedAt)).toEqual([tHuman, tSched]);
    expect(summarizePendingCliInputQueue(restored.inputs)).toEqual({
      pendingCount: 2,
      oldestEnqueuedAt: tSched,
    });
  });
});

describe('worker sendToPty and workerQueueState IPC publication', () => {
  it('stamps deterministic enqueuedAt and publishes accurate per-entry count and oldestEnqueuedAt transitions', () => {
    vi.useFakeTimers();
    const t1 = 1_700_001_000_000;
    const t2 = 1_700_001_005_000;
    const t3 = 1_700_001_012_000;
    vi.setSystemTime(t1);

    const pendingMessages: PendingCliInput[] = [];
    const pendingAdoptMessages: PendingCliInput[] = [];
    const pendingRawInputs: Array<{ type: 'raw_input'; content: string; enqueuedAt?: number }> = [];
    const ipc: Array<{ type: string; [key: string]: unknown }> = [];

    const scope: Record<string, any> = {
      sessionId: 'sess_worker_queue',
      pendingMessages,
      pendingAdoptMessages,
      pendingRawInputs,
      publishedWorkerQueueState: '',
      rememberTurnLinkRefMode: () => {},
      inputForcesSerialTurn: (input: { queueAfterActiveTurn?: true }) => input.queueAfterActiveTurn === true,
      activeTurnAuthority: new ActiveTurnAuthority(),
      traexAutoModelRuntimeEligible: () => false,
      traexAutoModelController: undefined,
      cancelledQueuedTurnIds: new Set(),
      initPromptMaterialized: true,
      cliRestartInProgress: false,
      backend: {},
      cliAdapter: { mergeQueuedInput: true },
      freshnessInputQueue: { enqueueNormal: (next: PendingCliInput) => pendingMessages.push(next) },
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: false }),
      pendingInputAllowsTypeAhead: () => false,
      activeTurnBlocks: () => false,
      directRpcTurnBlocksTypeAhead: () => false,
      programStatusBlockedHoldsTypeAhead: () => false,
      isHeldBotInput: () => false,
      heldBotInputAllowsTypeAhead: () => false,
      heldBotVisibleTurnClosed: () => false,
      lastSpawnPersistentReattach: false,
      lastInitConfig: { cliId: 'codex' },
      shouldWriteNow: () => false,
      isPromptReady: false,
      isFlushing: false,
      awaitingFirstPrompt: false,
      idleDetector: { isStartupComplete: () => true },
      codexRunnerFreshness: 'current',
      shouldHoldCodexRunnerInput: () => false,
      piSubmitReadyGate: { shouldHold: () => false },
      mergeQueuedCliInput,
      summarizePendingCliInputQueue,
      coalescePendingScheduledInputs: () => {},
      preemptActiveTurnForNewMessage: () => false,
      tuiPromptBlocking: false,
      effectiveBackendType: 'pty',
      recoverSessionRenameAfterPersistentReattach: () => false,
      sessionRenameInFlight: () => false,
      commandLineWritesPending: 0,
      cliName: () => 'Codex',
      scheduleBusyPatternIdleProbe: () => {},
      log: () => {},
      send: (msg: { type: string; [key: string]: unknown }) => ipc.push(msg),
    };

    scope.workerQueueStateKey = loadWorkerFunction('workerQueueStateKey', scope);
    scope.workerQueueState = loadWorkerFunction('workerQueueState', scope);
    scope.publishWorkerQueueState = loadWorkerFunction('publishWorkerQueueState', scope);
    const sendToPty = loadWorkerFunction<(content: string, turnId?: string, opts?: any) => boolean>('sendToPty', scope);

    // Baseline empty report on live idle worker.
    scope.publishWorkerQueueState();
    expect(ipc.at(-1)).toEqual({ type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null });

    // Enqueue entry #1 at t1.
    expect(sendToPty('first', 'om_1', { trustedCaller: trustedUser })).toBe(true);
    expect(pendingMessages).toHaveLength(1);
    expect(pendingMessages[0]?.enqueuedAt).toBe(t1);
    expect(ipc.at(-1)).toEqual({ type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: t1 });

    // Coalesce a second message at t2 into entry #1 -> still 1 queued entry, oldestEnqueuedAt stays t1.
    vi.setSystemTime(t2);
    const ipcCountBeforeCoalesce = ipc.length;
    expect(sendToPty('second coalesced', 'om_2', { trustedCaller: trustedUser })).toBe(true);
    expect(pendingMessages).toHaveLength(1);
    expect(pendingMessages[0]?.enqueuedAt).toBe(t1);
    expect(scope.workerQueueState()).toEqual({ pendingCount: 1, oldestEnqueuedAt: t1 });
    // Unchanged state deduplicates IPC emission.
    expect(ipc.length).toBe(ipcCountBeforeCoalesce);

    // Enqueue distinct entry #2 at t3 (different caller).
    vi.setSystemTime(t3);
    expect(sendToPty('distinct entry', 'om_3', { trustedCaller: trustedOtherUser })).toBe(true);
    expect(pendingMessages).toHaveLength(2);
    expect(ipc.at(-1)).toEqual({ type: 'worker_queue_state', pendingCount: 2, oldestEnqueuedAt: t1 });

    // Dequeue head -> count drops to 1, oldestEnqueuedAt advances to t3.
    pendingMessages.shift();
    scope.publishWorkerQueueState();
    expect(ipc.at(-1)).toEqual({ type: 'worker_queue_state', pendingCount: 1, oldestEnqueuedAt: t3 });

    // Drain last entry -> count drops to 0, oldestEnqueuedAt clears to null.
    pendingMessages.shift();
    scope.publishWorkerQueueState();
    expect(ipc.at(-1)).toEqual({ type: 'worker_queue_state', pendingCount: 0, oldestEnqueuedAt: null });
  });

  it('counts entries across normal, adopt, and raw worker queues and takes the earliest timestamp', () => {
    // Mutation guard: dropping any one of the three scanned queues must go red.
    const pendingMessages: PendingCliInput[] = [
      { content: 'normal', enqueuedAt: 1_700_002_000_000 } as PendingCliInput,
    ];
    const pendingAdoptMessages: PendingCliInput[] = [
      { content: 'adopt', enqueuedAt: 1_700_001_000_000 } as PendingCliInput,
    ];
    const pendingRawInputs: Array<{ enqueuedAt?: number }> = [
      { enqueuedAt: 1_700_003_000_000 },
      {}, // untimestamped raw entry still counts toward pendingCount
    ];
    const scope: Record<string, any> = {
      pendingMessages,
      pendingAdoptMessages,
      pendingRawInputs,
      summarizePendingCliInputQueue,
    };
    const workerQueueState = loadWorkerFunction<() => { pendingCount: number; oldestEnqueuedAt: number | null }>(
      'workerQueueState',
      scope,
    );

    expect(workerQueueState()).toEqual({ pendingCount: 4, oldestEnqueuedAt: 1_700_001_000_000 });

    pendingMessages.length = 0;
    pendingAdoptMessages.length = 0;
    pendingRawInputs.length = 0;
    expect(workerQueueState()).toEqual({ pendingCount: 0, oldestEnqueuedAt: null });
  });

  it('strips runtime scope from worker_queue_state and admits it through SessionEventGateway across runtime rebinds', () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-queue-gw-'));
    const appId = 'cli_queue_gw';
    const ref = { appId, sessionId: 'sess_queue_gw' };
    const store = new SessionContractStore(tmpRoot, appId);
    try {
      const ds = {
        larkAppId: appId,
        chatId: 'oc_gw',
        session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' },
        cliReadyGeneration: 0,
      } as DaemonSession;
      const controller = new SessionController(ds, store);
      const worker = controller.bindWorker(1).worker;
      const runtime = controller.reserveBinding('binding-old', worker);
      controller.bindRuntime('binding-old', worker, {
        backend: 'tmux', physicalId: '111:start1', nativeSessionId: 'native1', proof: 'process_start',
      });
      const workerScope = new WorkerSessionEventScope(ref, worker);
      const spawned = workerScope.beginRuntime();
      workerScope.assign(spawned.bindingId, runtime);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
        workerSessionEventScope: workerScope,
      });
      // Rebind runtime so spawned is stale; worker_queue_state must still pass as a worker-scoped event.
      controller.reserveBinding('binding-new', worker);
      controller.bindRuntime('binding-new', worker, {
        backend: 'tmux', physicalId: '222:start2', nativeSessionId: 'native1', proof: 'process_start',
      }, undefined, 'binding-old');

      const report = workerScope.run(spawned, () => metadata({
        type: 'worker_queue_state',
        pendingCount: 2,
        oldestEnqueuedAt: 1_700_000_001_000,
      }));
      expect(report.sessionContract.scope.runtime).toBeUndefined();
      expect(controller.ingest(report, worker)).toMatchObject({ kind: 'worker' });
    } finally {
      store.close();
    }
  });
});

describe('session-queue-state + dashboard-rows + normalizeSessionRow', () => {
  it('distinguishes known empty queue (0 / null) from unavailable queue state (unknown)', () => {
    const idleWorker = makeFakeWorker(1001);
    const idleDs = makeDaemonSession({ worker: idleWorker, lastScreenStatus: 'idle' });
    recordWorkerQueueState(idleWorker, { pendingCount: 0, oldestEnqueuedAt: null });

    const idleRow = composeRowFromActive(idleDs, { includeTokenUsage: false });
    const idleObserved = normalizeSessionRow(idleRow as unknown as RawSessionRow, { observedAt: 1_700_000_050_000 });
    expect(idleObserved.liveness).toBe('alive');
    expect(idleObserved.turn).toBe('idle');
    expect(idleObserved.queued).toBe(false);
    expect(idleObserved.queue).toEqual({ status: 'known', pendingCount: 0, oldestEnqueuedAt: null });

    // Unreported live worker -> unknown, NEVER 0.
    const unreportedDs = makeDaemonSession({
      worker: makeFakeWorker(1002),
      lastScreenStatus: 'idle',
      sessionOverrides: { sessionId: 'sess_unreported' },
    });
    const unreportedRow = composeRowFromActive(unreportedDs, { includeTokenUsage: false });
    expect(unreportedRow.queueState).toBeUndefined();
    const unreportedObserved = normalizeSessionRow(unreportedRow as unknown as RawSessionRow, { observedAt: 1_700_000_050_000 });
    expect(unreportedObserved.queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
    expect(unreportedObserved.queue.pendingCount).toBe('unknown');
    expect(unreportedObserved.queue.oldestEnqueuedAt).toBe('unknown');
  });

  it('combines live worker queue state with daemon queuedActivationTail entries and earliest enqueuedAt', () => {
    const worker = makeFakeWorker(2001);
    const ds = makeDaemonSession({
      worker,
      lastScreenStatus: 'working',
      sessionOverrides: {
        queuedActivationPending: true,
        queuedActivationTail: [
          {
            id: 'tail-1',
            order: 1,
            enqueuedAt: 1_700_000_003_000,
            userPrompt: 'tail first',
            cliInput: { content: 'tail first' },
            turnId: 'om_tail_1',
          },
          {
            id: 'tail-2',
            order: 2,
            enqueuedAt: 1_700_000_008_000,
            userPrompt: 'tail second',
            cliInput: { content: 'tail second' },
            turnId: 'om_tail_2',
          },
        ],
      },
    });
    recordWorkerQueueState(worker, { pendingCount: 1, oldestEnqueuedAt: 1_700_000_005_000 });

    const row = composeRowFromActive(ds, { includeTokenUsage: false });
    const observed = normalizeSessionRow(row as unknown as RawSessionRow, { observedAt: 1_700_000_020_000 });
    expect(observed.queuedActivationPending).toBe(true);
    expect(observed.queuedActivationTailCount).toBe(2);
    expect(observed.queue).toEqual({
      status: 'known',
      pendingCount: 3,
      oldestEnqueuedAt: 1_700_000_003_000,
    });

    // Clearing worker state on exit immediately reverts queue state to unknown (never stale or 0).
    clearWorkerQueueState(worker);
    expect(composeSessionQueueState(ds)).toBeUndefined();
    const afterClear = normalizeSessionRow(
      composeRowFromActive(ds, { includeTokenUsage: false }) as unknown as RawSessionRow,
      { observedAt: 1_700_000_025_000 },
    );
    expect(afterClear.queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
  });

  it('counts daemon-owned prompt, raw and bundled follow-up entries with their earliest timestamps', () => {
    const worker = makeFakeWorker(2101);
    const tPrompt = 1_700_000_001_000;
    const tRaw = 1_700_000_002_000;
    const tFollowUp = 1_700_000_003_000;
    const ds = makeDaemonSession({
      worker,
      pendingPrompt: 'opening behind repo selection',
      pendingPromptEnqueuedAt: tPrompt,
      pendingRawInput: '/compact',
      pendingRawInputEnqueuedAt: tRaw,
      pendingFollowUpInput: {
        userPrompt: 'follow up', cliInput: 'wrapped follow up', enqueuedAt: tFollowUp,
      },
    });
    // A live worker without a report still makes its own contribution unknown.
    expect(composeSessionQueueState(ds)).toBeUndefined();

    recordWorkerQueueState(worker, { pendingCount: 0, oldestEnqueuedAt: null });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 3, oldestEnqueuedAt: tPrompt,
    });

    ds.pendingPrompt = undefined;
    ds.pendingPromptEnqueuedAt = undefined;
    ds.pendingRawInput = undefined;
    ds.pendingRawInputEnqueuedAt = undefined;
    ds.pendingFollowUpInput = undefined;
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 0, oldestEnqueuedAt: null,
    });
  });

  it('does not double-count a live activation prompt mirror or hide an independent follow-up batch', () => {
    const worker = makeFakeWorker(2201);
    const tHead = 1_700_000_001_000;
    const tTail = 1_700_000_002_000;
    const ds = makeDaemonSession({
      worker,
      pendingPrompt: 'promoted head',
      pendingPromptEnqueuedAt: tHead,
      sessionOverrides: {
        queuedActivationPending: true,
        queuedActivationTail: [{
          id: 'tail-live', order: 1, enqueuedAt: tTail,
          userPrompt: 'remaining tail', cliInput: { content: 'remaining tail' }, turnId: 'om_tail_live',
        }],
      },
    });
    recordWorkerQueueState(worker, { pendingCount: 1, oldestEnqueuedAt: tHead });
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known', pendingCount: 2, oldestEnqueuedAt: tHead,
    });

    // This follower has not yet been folded into a durable tail entry. The
    // mirror itself is worker-owned, so an unrepresented follower must not yield 1/0.
    ds.pendingFollowUps = ['not folded yet'];
    expect(composeSessionQueueState(ds)).toBeUndefined();
  });

  it('exposes a daemon-owned pendingRepo opening without a worker, but not a bare empty placeholder', () => {
    const enqueuedAt = 1_700_000_001_000;
    const pending = makeDaemonSession({
      worker: null,
      pendingRepo: true,
      pendingPrompt: 'real opening',
      pendingPromptEnqueuedAt: enqueuedAt,
      lastScreenStatus: 'idle',
    });
    const observed = normalizeSessionRow(
      composeRowFromActive(pending, { includeTokenUsage: false }) as unknown as RawSessionRow,
      { observedAt: enqueuedAt + 1_000 },
    );
    expect(observed.liveness).toBe('not_running');
    expect(observed.pendingRepo).toBe(true);
    expect(observed.queue).toEqual({ status: 'known', pendingCount: 1, oldestEnqueuedAt: enqueuedAt });

    const empty = makeDaemonSession({
      worker: null,
      pendingRepo: true,
      pendingPrompt: '',
      lastScreenStatus: 'idle',
    });
    expect(composeSessionQueueState(empty)).toBeUndefined();
    expect(normalizeSessionRow(
      composeRowFromActive(empty, { includeTokenUsage: false }) as unknown as RawSessionRow,
      { observedAt: enqueuedAt + 1_000 },
    ).queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
  });

  it('excludes cancelledActivationTurnIds tombstoned tail entries from count and oldest', () => {
    const worker = makeFakeWorker(6001);
    recordWorkerQueueState(worker, { pendingCount: 0, oldestEnqueuedAt: null });
    const ds = makeDaemonSession({
      worker,
      lastScreenStatus: 'working',
      sessionOverrides: {
        cancelledActivationTurnIds: ['om_cancelled'],
        queuedActivationTail: [
          {
            id: 'tail-cancelled', order: 1, enqueuedAt: 1_700_000_001_000,
            userPrompt: 'cancelled first', cliInput: { content: 'cancelled' }, turnId: 'om_cancelled',
          },
          {
            id: 'tail-live', order: 2, enqueuedAt: 1_700_000_009_000,
            userPrompt: 'live second', cliInput: { content: 'live' }, turnId: 'om_live',
          },
        ],
      },
    });

    // The write-ahead cancel tombstone may coexist with the physical tail entry
    // until prune; composition must apply the same filter as promotion.
    expect(composeSessionQueueState(ds)).toEqual({
      status: 'known',
      pendingCount: 1,
      oldestEnqueuedAt: 1_700_000_009_000,
    });
  });

  it('reports unknown for killed worker, adopted unreported, dormant, parked, closed, failed probe, and malformed wire payloads', () => {
    const killedWorker = makeFakeWorker(3001);
    recordWorkerQueueState(killedWorker, { pendingCount: 2, oldestEnqueuedAt: 1_700_000_001_000 });
    killedWorker.killed = true;
    const killedDs = makeDaemonSession({ worker: killedWorker, lastScreenStatus: 'working' });
    expect(composeSessionQueueState(killedDs)).toBeUndefined();

    const adoptedDs = makeDaemonSession({
      worker: makeFakeWorker(3002),
      lastScreenStatus: 'working',
      adoptedFrom: { source: 'tmux', target: 'main:0.0', originalCliPid: 8888 } as any,
      sessionOverrides: { adoptedFrom: { source: 'tmux', target: 'main:0.0' } as any },
    });
    const adoptedObserved = normalizeSessionRow(
      composeRowFromActive(adoptedDs, { includeTokenUsage: false }) as unknown as RawSessionRow,
      { observedAt: 1_700_000_050_000 },
    );
    expect(adoptedObserved.backend.adopted).toBe(true);
    expect(adoptedObserved.queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);

    const dormantObserved = normalizeSessionRow(
      composeRowFromPersistedActive(makeSession({ status: 'active' })) as unknown as RawSessionRow,
      { observedAt: 1_700_000_050_000 },
    );
    expect(dormantObserved.liveness).toBe('not_running');
    expect(dormantObserved.queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);

    const closedObserved = normalizeSessionRow(
      composeRowFromClosed(makeSession({ status: 'closed', closedAt: new Date(1_700_000_040_000).toISOString() })) as unknown as RawSessionRow,
      { observedAt: 1_700_000_050_000 },
    );
    expect(closedObserved.liveness).toBe('closed');
    expect(closedObserved.queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);

    // Even if a buggy/stale wire payload includes queueState on a closed/dormant/parked/failed-probe row, normalize downgrades to unknown.
    const wireQueue = { status: 'known', pendingCount: 1, oldestEnqueuedAt: 1_700_000_001_000 };
    expect(normalizeSessionRow({ sessionId: 's_closed', status: 'closed', queueState: wireQueue }, { observedAt: 1_700_000_050_000 }).queue)
      .toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
    expect(normalizeSessionRow({ sessionId: 's_dormant', status: 'dormant', queueState: wireQueue }, { observedAt: 1_700_000_050_000 }).queue)
      .toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
    expect(normalizeSessionRow({ sessionId: 's_parked', status: 'idle', queued: true, queueState: wireQueue }, { observedAt: 1_700_000_050_000 }).queue)
      .toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
    expect(normalizeSessionRow(
      { sessionId: 's_failed', status: 'working', queued: false, queueState: wireQueue },
      { observedAt: 1_700_000_050_000, probe: { status: 'unreachable', source: 'daemon-ipc' } },
    ).queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);

    // Malformed payloads degrade to unknown, never 0.
    for (const malformed of [
      undefined,
      null,
      'unknown',
      { status: 'unknown', pendingCount: 'unknown', oldestEnqueuedAt: 'unknown' },
      { status: 'known', pendingCount: -1, oldestEnqueuedAt: null },
      { status: 'known', pendingCount: 1.5, oldestEnqueuedAt: 1000 },
      { status: 'known', pendingCount: 0, oldestEnqueuedAt: 1000 },
      { status: 'known', pendingCount: 1, oldestEnqueuedAt: -5 },
      { status: 'known', pendingCount: 1, oldestEnqueuedAt: Number.NaN },
      { status: 'known', pendingCount: 1, oldestEnqueuedAt: '1000' },
      { status: 'known', pendingCount: '2', oldestEnqueuedAt: 1000 },
    ]) {
      expect(normalizeSessionQueueState(malformed)).toEqual(UNKNOWN_SESSION_QUEUE_STATE);
    }
  });
});

describe('botmux observe CLI E2E over real loopback HMAC daemon IPC', () => {
  it('exposes known counts/oldestEnqueuedAt and unknown unavailable states across listing, single-session, and missing probes', async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-observe-queue-e2e-'));
    const home = join(tmpRoot, 'home');
    const dataDir = join(tmpRoot, 'data');
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    // Build real PendingCliInput queue (2 entries, first coalesced from 2 messages).
    const tOldest = 1_700_005_001_000;
    const tCoalesced = 1_700_005_002_000;
    const tSecond = 1_700_005_009_000;
    const realQueue: PendingCliInput[] = [
      ensurePendingCliInputEnqueuedAt({ content: 'part 1', turnId: 'om_q1', trustedCaller: trustedUser }, tOldest),
    ];
    expect(mergeQueuedCliInput(
      realQueue,
      ensurePendingCliInputEnqueuedAt({ content: 'part 2', turnId: 'om_q2', trustedCaller: trustedUser }, tCoalesced),
    )).toBe(true);
    realQueue.push(
      ensurePendingCliInputEnqueuedAt({ content: 'second entry', turnId: 'om_q3', trustedCaller: trustedOtherUser }, tSecond),
    );
    const workerSummary = summarizePendingCliInputQueue(realQueue);
    expect(workerSummary).toEqual({ pendingCount: 2, oldestEnqueuedAt: tOldest });

    const queuedWorker = makeFakeWorker(5001);
    recordWorkerQueueState(queuedWorker, workerSummary);
    const queuedDs = makeDaemonSession({
      worker: queuedWorker,
      lastScreenStatus: 'working',
      sessionOverrides: { sessionId: 'sess-queued', larkAppId: 'cli_observe_queue' },
    });

    const idleWorker = makeFakeWorker(5002);
    recordWorkerQueueState(idleWorker, { pendingCount: 0, oldestEnqueuedAt: null });
    const idleDs = makeDaemonSession({
      worker: idleWorker,
      lastScreenStatus: 'idle',
      sessionOverrides: { sessionId: 'sess-idle-empty', larkAppId: 'cli_observe_queue' },
    });

    const unreportedDs = makeDaemonSession({
      worker: makeFakeWorker(5003),
      lastScreenStatus: 'working',
      adoptedFrom: { source: 'tmux', target: 'ext:0.0', originalCliPid: 7777 } as any,
      sessionOverrides: {
        sessionId: 'sess-adopted-unreported',
        larkAppId: 'cli_observe_queue',
        adoptedFrom: { source: 'tmux', target: 'ext:0.0' } as any,
      },
    });

    const dormantRow = composeRowFromPersistedActive(
      makeSession({ sessionId: 'sess-dormant', larkAppId: 'cli_observe_queue' }),
    );
    const rows = [
      composeRowFromActive(queuedDs, { includeTokenUsage: false }),
      composeRowFromActive(idleDs, { includeTokenUsage: false }),
      composeRowFromActive(unreportedDs, { includeTokenUsage: false }),
      dormantRow,
    ];

    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const ok = verifyHmac(
        SECRET,
        {
          ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
          nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
          sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
        },
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      if (!ok) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (pathname === '/api/sessions') {
        res.end(JSON.stringify({ sessions: rows }));
        return;
      }
      const match = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (match) {
        const id = decodeURIComponent(match[1]!);
        const found = rows.find(r => r.sessionId === id);
        if (!found) {
          res.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        res.end(JSON.stringify({ session: found }));
        return;
      }
      res.writeHead(404).end('not found');
    });

    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, 'cli_observe_queue.json'), JSON.stringify({
      larkAppId: 'cli_observe_queue',
      ipcPort: port,
      pid: process.pid,
      lastHeartbeat: Date.now(),
    }));

    const runCli = async (args: string[]) => {
      const child = spawnTsEvalWithRepoImports(
        `import { runObserveCommand } from './src/cli/observe-command.js';
         process.exitCode = await runObserveCommand(${JSON.stringify(args)});`,
        {
          cwd: process.cwd(),
          env: { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      return { status, stdout, stderr };
    };

    // 1. Listing via real CLI + HMAC daemon IPC.
    const listRes = await runCli(['--lark-app', 'cli_observe_queue']);
    expect(listRes.status, listRes.stderr).toBe(0);
    const snapshot = JSON.parse(listRes.stdout);
    const byId = new Map<string, any>(
      snapshot.daemons[0].sessions.map((s: any) => [s.identity.sessionId, s]),
    );

    expect(byId.get('sess-queued').queue).toEqual({
      status: 'known',
      pendingCount: 2,
      oldestEnqueuedAt: tOldest,
    });
    expect(byId.get('sess-idle-empty').queue).toEqual({
      status: 'known',
      pendingCount: 0,
      oldestEnqueuedAt: null,
    });
    expect(byId.get('sess-adopted-unreported').queue).toEqual({
      status: 'unknown',
      pendingCount: 'unknown',
      oldestEnqueuedAt: 'unknown',
    });
    expect(byId.get('sess-dormant').queue).toEqual({
      status: 'unknown',
      pendingCount: 'unknown',
      oldestEnqueuedAt: 'unknown',
    });

    // 2. Single-session probe for queued session and missing session.
    const singleQueued = await runCli(['--lark-app', 'cli_observe_queue', '--session', 'sess-queued']);
    expect(singleQueued.status, singleQueued.stderr).toBe(0);
    expect(JSON.parse(singleQueued.stdout).queue).toEqual({
      status: 'known',
      pendingCount: 2,
      oldestEnqueuedAt: tOldest,
    });

    const singleMissing = await runCli(['--lark-app', 'cli_observe_queue', '--session', 'sess-does-not-exist']);
    expect(singleMissing.status, singleMissing.stderr).toBe(0);
    const parsedMissing = JSON.parse(singleMissing.stdout);
    expect(parsedMissing.probe.status).toBe('not_found');
    expect(parsedMissing.queue).toEqual({
      status: 'unknown',
      pendingCount: 'unknown',
      oldestEnqueuedAt: 'unknown',
    });

    // 3. CLI help documents the queue field and unknown semantics.
    const helpRes = await runCli(['--help']);
    expect(helpRes.status, helpRes.stderr).toBe(0);
    expect(helpRes.stdout).toContain('queue:');
    expect(helpRes.stdout).toContain('oldestEnqueuedAt');
    expect(helpRes.stdout).toContain('unknown');

    // 4. Offline daemon synthesizeMissingSession also reports unknown (never 0).
    const offline = await fetchObserveSession('sess-offline', {
      larkAppId: 'cli_offline',
      discover: () => [],
      hostedLocally: () => true,
      fetch: async () => { throw new Error('unreached'); },
      secret: SECRET,
    });
    expect(offline.probe.status).toBe('daemon_offline');
    expect(offline.queue).toEqual(UNKNOWN_OBSERVE_QUEUE_STATE);
  });
});
