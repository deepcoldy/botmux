import { admitScheduledInput } from '../src/core/scheduled-input-admission.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { describe, expect, it, vi } from 'vitest';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { BackgroundTurnAuthorityHold } from '../src/core/background-turn-authority.js';
import { BackgroundTaskTracker } from '../src/services/claude-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import {
  isQueuedScheduleRun,
  mergeQueuedCliInput,
  pendingInputAllowsTypeAhead,
  pendingInputMayFlush,
  promoteInteractiveInputPastQuotaSchedules,
  promoteInteractiveInputPastSchedules,
  scheduledRecoveryInputTask,
  shouldStopPendingBatch,
  visibleTurnInputAllowsTypeAhead,
} from '../src/utils/pending-input-queue.js';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import { bridgeTurnOutcome, createUsageLimitTracker } from '../src/utils/usage-limit-tracker.js';
import { shouldAllowTypeAheadOnReattach } from '../src/services/queued-activation-reconcile.js';
import { programStatusBlockHoldsTypeAhead } from '../src/core/program-status-gate.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { AsyncSerialQueue } from '../src/utils/async-serial-queue.js';
import { runAdoptQueuedWriteSequence } from '../src/services/adopt-input-sequence.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { CodexRunnerFreshnessInputQueue } from '../src/services/codex-runner-freshness.js';
import { normalizeMojoLivePatch } from '../src/adapters/backend/mojo-types.js';
import { loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { DirectSubmitBindingTracker } from '../src/services/direct-submit-binding.js';

function harness(cliId = 'codex') {
  const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
  const authority = new ActiveTurnAuthority();
  authority.reserve({ turnId: 'old-attribution', caller });
  authority.markStarted({ turnId: 'old-attribution', caller });
  const scope: Record<string, any> = {
    isPromptReady: true, isFlushing: false, durableTurnInFlight: false,
    preserveActiveTurnAuthorityForReady: false,
    lastInitConfig: { cliId }, effectiveBackendType: 'tmux',
    activeTurnAuthority: authority,
    pendingMessages: [
      { turnId: 'schedule:tick', content: 'scheduled work', queueAfterActiveTurn: true, trustedCaller: { ...caller, source: 'schedule_creator' } },
      { turnId: 'human-question', content: 'question', trustedCaller: caller },
    ],
    pendingRawInputs: [], pendingAdoptMessages: [], pendingSessionRename: null,
    pendingInjections: [], commandLineWritesPending: 0,
    isCodexAppCliId: (id: string) => id === 'codex-app',
    isRemoteBackendType: (id: string) => ['riff', 'mojo', 'remote-runner'].includes(id),
    hasStructuredLifecycleBlock: () => false,
    directRpcTurnBlocksTypeAhead: () => false,
    bridgeHeadTurnAwaitingTerminal: () => false,
    crossPrincipalIsolationOn: () => false,
    releaseActiveTurnAuthority: vi.fn(() => authority.clear()),
    codexModelMigrationCheckNeeded: () => false,
    idleDetector: { isStartupPending: () => false },
    shouldHoldCodexRunnerInput: () => false,
    backend: { write: vi.fn(() => true) }, cliAdapter: {},
    currentInputDeliveryQuarantine: () => false,
    nativeSessionForkPending: () => false,
    holdForNativeSessionFork: () => false,
    releaseInterruptedStructuredBridgeOnFirstPrompt: () => {},
    bridgeQueue: { cliQueueDrained: () => {} },
    currentCodexObservedPid: () => {},
    hasPendingInputForFlush: () => scope.pendingMessages.length > 0,
    resetTraexAutoModelBeforePendingTurn: () => false,
    sessionRenameInFlight: () => false,
    shouldDeferUserFlush: () => false,
    refreshHookReviewInputHold: () => {},
    hookReviewHoldsQueuedWrite: () => false,
    pendingInputMayFlush, pendingInputAllowsTypeAhead, promoteInteractiveInputPastSchedules, programStatusBlockHoldsTypeAhead,

    rpcLifecycleFailClosedOwners: new Set(),
    probeStartupBlocker: () => false,
    readyGate: { shouldHold: () => false },
    codexBridgeFallbackActive: () => false,
    runtimePtyInputPolicy: () => ({ supportsTypeAhead: true, allowBackToBackWrites: true }),
    CodexAppFlushPromptReplay: class { consumeAfterFlush() { return false; } },
    bareShellChecked: true,
    firstWriteMayProceed: () => true,
    hasRunStartupCommands: true,
    traexAutoModelRuntimeEligible: () => false,
    beginCliWriteCycle: vi.fn(() => { scope.isPromptReady = false; }),
    log: vi.fn(),
  };
  scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
  scope.activeTurnBlocks = loadWorkerFunction('activeTurnBlocks', scope);
  scope.programStatusBlockedHoldsTypeAhead = loadWorkerFunction('programStatusBlockedHoldsTypeAhead', scope);
  scope.promotePendingHumanInterruption = loadWorkerFunction('promotePendingHumanInterruption', scope);
  scope.flushPending = loadWorkerFunction('flushPending', scope);
  return scope;
}

/** Drive the real worker write loop while replacing only its transport and
 * unrelated worker services. The caller controls the exact queued items. */
function installRealQueueWriteDrain(h: Record<string, any>, written: string[]): void {
  Object.assign(h, {
    shouldStopPendingBatch,
    freshnessInputQueue: { takeNormal: () => h.pendingMessages.shift() },
    cliAdapter: {
      id: 'claude-code',
      reliableTurnTerminal: true,
      writeInput: vi.fn(async (_be: unknown, text: string) => {
        written.push(text);
        return { submitted: true };
      }),
    },
    SubmissionWriteError: class extends Error {},
    adapterInputHandle: (be: unknown) => be,
    t: (k: string) => k,
    cliName: () => 'Claude',
    scheduleBusyPatternIdleProbe: vi.fn(),
    armInputDeliveryQuarantine: vi.fn(),
    maybeQueuePostSubmitNativeSessionTitle: () => false,
    deferTurnInputCommitUntilSubmission: () => false,
    redriveRejectedStructuredReady: vi.fn(),
    settleVerifiableSubmissionForJournal: vi.fn(),
    runAmbiguousSubmissionTransaction: async (
      _be: unknown,
      fn: () => Promise<any>,
      _settle: unknown,
      beforeWrite: () => void,
    ) => {
      beforeWrite();
      return { result: await fn(), recoveryFailureReason: undefined };
    },
    settleSubmission: () => {},
    syncQueuedTurnsFromMarkerDisk: () => false,
    currentTurnHasFinalEvidence: () => false,
    queuedTypeAheadTurns: [],
    currentBotmuxTurnId: 'om_prev_unclosed',
    currentBotmuxDispatchAttempt: undefined,
    turnTerminalEmitted: () => false,
    retiredTurnIds: new Set<string>(),
    markTurnRetired: (turnId: string) => { h.retiredTurnIds.add(turnId); },
    markActiveTurnStarted: vi.fn(),
    inflightInputs: { onWrite: vi.fn() },
    noteCliInputWritten: vi.fn(),
    writeCliPidMarker: vi.fn(),
    publishSandboxRelayCapability: vi.fn(),
    usageLimitTracker: { currentTurn: () => 1, beginTurn: () => 1, detectedThisTurn: () => false },
    markTurnExecutionStart: vi.fn(),
    resetFinalTransitionRetryBackoff: vi.fn(),
    stampMojoTurnMark: vi.fn(),
    send: vi.fn(),
    cliSpawnGeneration: 1,
    cliInterruptGeneration: 0,
    webTerminalInputGeneration: 0,
    cliGenerationTurnWrites: 0,
    webTerminalInputWireDirty: () => false,
    closeRequested: false,
    inlineParkedTraexSkillCatalog: () => {},
    attachDeferredPluginSkillCatalog: () => {},
    applyMojoLivePatch: () => {},
    settleFailedTurnRewindOffQueue: () => {},
    putBackStoppedRewindCutBeforeWrites: () => false,
    failedTurnRewindWriteEdge: () => 'proceed',
    traexNativeStartupInputIsPending: () => false,
    traexFirstInputAdmissionPending: false,
    traexNativeStartupInputPending: false,
    traexQuestionBridgeActive: () => false,
    traexQuestionDeliveryOwnsInput: () => false,
    sessionInputBlocksDeliveryNow: () => false,
    bareShellLaunchBlocked: false,
    isSettlingFirstFlush: false,
    awaitingPostSessionStartPromptEvidence: false,
    initialInputOwnershipPending: false,
    ambiguousSubmissionRecoveryHold: null,
    remoteRunnerRecoveredTurnInFlight: false,
    openingInputBoxSettled: true,
    codexRpcEngine: null,
    codexAppTurnLiveness: { hasActiveTurn: () => false },
    publishedCliInputBacklog: undefined,
    cliSubmissionInFlight: null,
    parseScheduledTurnId: () => null,
    recoverSessionRenameAfterPersistentReattach: () => false,
    admitTraexCatalogModelBeforeInput: () => false,
    acknowledgeQueuedActivation: () => {},
    recordStructuredInput: () => {},
    markOrdinaryImInputCommitted: () => {},
    inputDeliveryEvidence: { start: vi.fn(), completeWrite: vi.fn() },
    sendCliInputBacklog: () => {},
  });
}

describe('scheduled queue heads do not swallow human input', () => {
  it('retains raw commands and their bundled follow-up until a full runtime grant redrives the queue', async () => {
    const h = harness();
    const scope = new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker', generation: 1 });
    const binding = scope.beginRuntime(); const runtime = { runtimeId: 'runtime', epoch: 1 };
    let freshness: any;
    const queue = new CodexRunnerFreshnessInputQueue<any, any>(() => freshness, value => { freshness = value; });
    Object.assign(h, { workerSessionEventScope: scope, freshnessInputQueue: queue,
      pendingMessages: queue.normal, pendingRawInputs: queue.raw, currentBotmuxTurnId: undefined,
      hasPendingInputForFlush: () => queue.normal.length > 0 || queue.raw.length > 0,
      restoredObserverGrantWait: { decide: () => false }, deliverRawInput: vi.fn() });
    h.activeTurnAuthority.clear();
    const assign = loadWorkerMessageHandler('runtime_contract_assigned', h);
    const raw = loadWorkerMessageHandler('raw_input', h);
    await assign({ type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime, mayExecute: true, physicalOnly: true });
    const first = { type: 'raw_input', content: '/status', turnId: 'first', followUpContent: 'follow-up', followUpTurnId: 'follow-up' };
    const second = { type: 'raw_input', content: '/help', turnId: 'second' };
    await raw(first); await raw(second);
    await h.flushPending();
    expect(queue.raw).toEqual([first, second]);
    expect(h.deliverRawInput).not.toHaveBeenCalled();
    await assign({ type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime, mayExecute: true });
    expect(h.deliverRawInput.mock.calls.map((call: any[]) => call[0])).toEqual([first]);
    expect(queue.raw).toEqual([second]);
    await h.flushPending();
    expect(h.deliverRawInput.mock.calls.map((call: any[]) => call[0])).toEqual([first, second]);
    expect(queue.raw).toEqual([]);
    await assign({ type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime, mayExecute: true });
    expect(h.deliverRawInput).toHaveBeenCalledTimes(2);
  });

  it.each(['codex', 'claude-code'])('admits the controlling human past a blocked %s schedule, retaining authority and schedule', async cli => {
    const h = harness(cli);
    const oldAuthority = h.activeTurnAuthority.snapshot();
    const schedule = h.pendingMessages[0];
    const human = h.pendingMessages[1];
    // Halt at the real dequeue boundary. Selection is production code; this
    // fake boundary records exactly one next item, without executing a CLI.
    h.freshnessInputQueue = { takeNormal: vi.fn(() => {
      expect(h.pendingMessages[0]).toBe(human);
      h.pendingMessages.shift();
      return undefined;
    }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([schedule]);
    expect(h.activeTurnAuthority.snapshot()).toEqual(oldAuthority);
  });

  // These pin the end-to-end "no reorder, no dequeue" behaviour. The
  // durable/quarantined/startup cases return at flushPending's own earlier
  // gates (pendingInputMayFlush / currentInputDeliveryQuarantine /
  // isStartupPending), before the promotion call is reached — they do not
  // exercise the duplicate guards inside promotePendingHumanInterruption.
  it.each([
    ['durable in flight', { durableTurnInFlight: true }],
    ['RPC active', { directRpcTurnBlocksTypeAhead: () => true }],
    ['remote backend', { effectiveBackendType: 'remote-runner' }],
    ['Codex App', { lastInitConfig: { cliId: 'codex-app' } }],
    ['non-typeahead CLI', { runtimePtyInputPolicy: () => ({ supportsTypeAhead: false }) }],
    ['delivery quarantined', { currentInputDeliveryQuarantine: () => true }],
    ['startup pending', { idleDetector: { isStartupPending: () => true } }],
  ])('does not reorder or dequeue behind %s', async (_name, overrides) => {
    const h = harness(); Object.assign(h, overrides);
    const before = [...h.pendingMessages];
    h.freshnessInputQueue = { takeNormal: vi.fn() };
    await h.flushPending();
    expect(h.pendingMessages).toEqual(before);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('old-attribution');
  });

  it('lets an owner interrupt even while the preserved predecessor-ready attribution is live', async () => {
    const h = harness();
    // isPromptReady can refer to A while the identity already names B. The
    // fix must retain B and use authenticated steer, not manufacture a terminal.
    h.hasStructuredLifecycleBlock = () => true;
    h.bridgeHeadTurnAwaitingTerminal = () => true;
    h.isPromptReady = false;
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['schedule:tick']);
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('old-attribution');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
  });

  it('retains marker-promoted B through the real predecessor-ready transition and the next user drain', async () => {
    const h = harness();
    const pending = h.pendingMessages;
    Object.assign(h, {
      isPromptReady: false, pendingMessages: [],
      queuedTurnAdvanceConsumedForPrompt: { outputGeneration: 5, promotedTurnId: 'old-attribution' },
      ptyOutputGeneration: { snapshot: () => 5 }, queuedTypeAheadTurns: [], promptReadyEdges: 0,
      decideQueuedReadyTransition, inflightInputs: { onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] },
      backgroundTaskTracker: { pendingTurnAgents: () => 0 },
    });
    h.freshnessInputQueue = { onPromptReady: vi.fn() };
    h.idleDetector.adoptPromptReady = vi.fn();
    for (const name of ['traexFirstPromptViewportRejects', 'currentPostTerminalInputFence',
      'spawnArgvTurnStartGateHolds', 'syncQueuedTurnsFromMarkerDisk', 'shouldFlushInjectionsFirst']) h[name] = () => false;
    for (const name of ['stopStructuredStartGraceRecheck', 'stopBusyPatternIdleProbe',
      'judgeClaudeBridgeTurn', 'settleSessionRenameOnPrompt', 'releaseRawInputRestartGate',
      'maybeEmitWorkflowTranscriptOutput', 'send', 'refreshBackgroundWait', 'settleRestartAttemptOnReady']) h[name] = vi.fn();
    const flush = h.flushPending;
    h.flushPending = vi.fn();
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('old-attribution');
    h.pendingMessages = pending;
    h.flushPending = flush;
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['schedule:tick']);
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('old-attribution');
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
  });

  it('allows the authenticated task controller to interrupt a bot while retaining its authority', async () => {
    const h = harness(); const owner = h.pendingMessages[1].trustedCaller;
    h.activeTurnAuthority.clear();
    const active = { turnId: 'bot-work', caller: { ...owner, senderType: 'bot', requestUserOpenId: 'bot' }, controller: owner };
    h.activeTurnAuthority.reserve(active); h.activeTurnAuthority.markStarted(active);
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('bot-work');
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['schedule:tick']);
  });

  it('never lets an unrelated human bypass authority even with the ordinary isolation gate disabled', async () => {
    const h = harness();
    h.pendingMessages[1].trustedCaller = { requestUserOpenId: 'stranger', requestLarkAppId: 'app', senderType: 'user' };
    const before = [...h.pendingMessages];
    h.freshnessInputQueue = { takeNormal: vi.fn() };
    await h.flushPending();
    expect(h.pendingMessages).toEqual(before);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
  });

  it('types nothing ahead while the CLI reports an approval block; a question block drains like no block', async () => {
    // The live owner's message sits behind a scheduled head the active turn
    // blocks, so flushPending would type it ahead into the running turn. An
    // approval dialog on screen would take that text and its Enter as the
    // answer; a question is answered by exactly that message.
    const run = async (block: { kind?: string } | null) => {
      const h = harness();
      h.isPromptReady = false; // the turn that raised the dialog is running
      h.cliAdapter = { programStatusBlockedHoldsInput: true };
      h.idleDetector = { isStartupPending: () => false, programStatusBlock: () => block };
      h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
      await h.flushPending();
      return { taken: h.freshnessInputQueue.takeNormal.mock.calls.length, writes: h.beginCliWriteCycle.mock.calls.length };
    };
    const unblocked = await run(null);
    expect(unblocked.taken).toBeGreaterThan(0);
    expect(await run({ kind: 'permission' })).toEqual({ taken: 0, writes: 0 });
    expect(await run({})).toEqual({ taken: 0, writes: 0 });
    expect(await run({ kind: 'question' })).toEqual(unblocked);
  });

  it('drains the schedule first in FIFO order when no active turn blocks the head (CLI idle)', async () => {
    const h = harness();
    // No active turn means the head is not blocked, so the head gate must keep
    // promotion from firing even though a human waits behind a schedule: the
    // fix only reorders past a head that an active task genuinely blocks.
    h.activeTurnAuthority.clear();
    const human = h.pendingMessages[1];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([human]);
  });

  it.each(['claude-code', 'codex'])('promotes interactive human input past a serial %s schedule when busy with no activeTurnAuthority', async cli => {
    const h = harness(cli);
    // Live steward regression: background shell holds OSC 7501 `working`
    // (isPromptReady=false) while activeTurnAuthority was already released on
    // a background wake / local turn. A queued serial schedule at head cannot
    // type-ahead and must not deadlock subsequent interactive human messages.
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    h.awaitingFirstPrompt = false;
    const schedule = h.pendingMessages[0];
    const human = h.pendingMessages[1];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => {
      expect(h.pendingMessages[0]).toBe(human);
      h.pendingMessages.shift();
      return undefined;
    }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([schedule]);
  });

  it.each([1, 2])('drains %s interactive human message(s) in order past a blocked schedule and a decision-board hint without leaking either prefix item', async humanCount => {
    const h = harness('claude-code');
    h.activeTurnAuthority.clear();
    h.isPromptReady = false; // background shells keep OSC 7501 at working
    h.awaitingFirstPrompt = false;
    h.backgroundWaitTasks = 5; // the visible main turn is already closed
    const caller = h.pendingMessages[1].trustedCaller;
    const schedule = h.pendingMessages[0];
    const hint = {
      turnId: 'board:app:hint-173', content: 'decision-board hint',
    };
    const h1 = { turnId: 'om_human_1', content: 'first follow-up', trustedCaller: caller };
    const h2 = { turnId: 'om_human_2', content: 'second follow-up', trustedCaller: caller };
    const humans = [h1, h2].slice(0, humanCount);
    h.pendingMessages = [schedule, hint, ...humans];

    const written: string[] = [];
    installRealQueueWriteDrain(h, written);

    await h.flushPending();
    // Flush the microtask re-kick from `finally` that promotes and drains H2.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(written).toEqual(humans.map(item => item.content));
    expect(h.pendingMessages).toEqual([schedule, hint]);
    expect(h.armInputDeliveryQuarantine).not.toHaveBeenCalled();
  });

  it('does not leak a schedule exposed mid-flush after settleInputBox or admitTraexAutoModelPendingInput removes the promoted human', async () => {
    const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    const schedule = {
      turnId: 'schedule:3136b6d7:be8c5b17-cd82-433b-874f-32e17123755f',
      content: 'scheduled patrol',
      queueAfterActiveTurn: true as const,
      trustedCaller: { ...caller, source: 'schedule_creator' as const },
    };
    const makeBase = () => {
      const h = harness('claude-code');
      h.activeTurnAuthority.clear();
      h.isPromptReady = false;
      h.awaitingFirstPrompt = false;
      const human = { turnId: 'om_cancelled_mid_gate', content: 'cancel me', trustedCaller: caller };
      h.pendingMessages = [schedule, human];
      const written: string[] = [];
      Object.assign(h, {
        shouldStopPendingBatch,
        freshnessInputQueue: { takeNormal: () => h.pendingMessages.shift() },
        runAmbiguousSubmissionTransaction: async (_be: unknown, fn: () => Promise<any>, _settle: unknown, beforeWrite: () => void) => {
          beforeWrite();
          return { result: await fn(), recoveryFailureReason: undefined };
        },
        SubmissionWriteError: class extends Error {},
        adapterInputHandle: (be: unknown) => be,
        t: (k: string) => k,
        cliName: () => 'Claude',
        scheduleBusyPatternIdleProbe: vi.fn(),
        armInputDeliveryQuarantine: vi.fn(),
        maybeQueuePostSubmitNativeSessionTitle: () => false,
        deferTurnInputCommitUntilSubmission: () => false,
        redriveRejectedStructuredReady: vi.fn(),
        settleVerifiableSubmissionForJournal: vi.fn(),
        syncQueuedTurnsFromMarkerDisk: () => false,
        currentTurnHasFinalEvidence: () => true,
        queuedTypeAheadTurns: [],
        retiredTurnIds: new Set<string>(),
        markTurnRetired: (tid: string) => { h.retiredTurnIds.add(tid); },
        setCaptureIdentity: (tid?: string, attempt?: number) => {
          h.currentBotmuxTurnId = tid;
          h.currentBotmuxDispatchAttempt = attempt;
        },
        markActiveTurnStarted: vi.fn(),
        inflightInputs: { onWrite: vi.fn() },
        noteCliInputWritten: vi.fn(),
        writeCliPidMarker: vi.fn(),
        publishSandboxRelayCapability: vi.fn(),
        usageLimitTracker: { currentTurn: () => 1, beginTurn: () => 1, detectedThisTurn: () => false },
        markTurnExecutionStart: vi.fn(),
        resetFinalTransitionRetryBackoff: vi.fn(),
        stampMojoTurnMark: vi.fn(),
        send: vi.fn(),
        cliSpawnGeneration: 1,
        cliInterruptGeneration: 0,
        webTerminalInputGeneration: 0,
        cliGenerationTurnWrites: 0,
        webTerminalInputWireDirty: () => false,
        closeRequested: false,
        inlineParkedTraexSkillCatalog: () => {},
        attachDeferredPluginSkillCatalog: () => {},
        applyMojoLivePatch: () => {},
        settleFailedTurnRewindOffQueue: () => {},
        putBackStoppedRewindCutBeforeWrites: () => false,
        failedTurnRewindWriteEdge: () => 'proceed',
        traexNativeStartupInputIsPending: () => false,
        traexFirstInputAdmissionPending: false,
        traexNativeStartupInputPending: false,
        traexQuestionBridgeActive: () => false,
        traexQuestionDeliveryOwnsInput: () => false,
        sessionInputBlocksDeliveryNow: () => false,
        bareShellLaunchBlocked: false,
        isSettlingFirstFlush: false,
        awaitingPostSessionStartPromptEvidence: false,
        initialInputOwnershipPending: false,
        ambiguousSubmissionRecoveryHold: null,
        remoteRunnerRecoveredTurnInFlight: false,
        codexRpcEngine: null,
        codexAppTurnLiveness: { hasActiveTurn: () => false },
        publishedCliInputBacklog: undefined,
        cliSubmissionInFlight: null,
        parseScheduledTurnId: () => null,
        recoverSessionRenameAfterPersistentReattach: () => false,
        admitTraexCatalogModelBeforeInput: () => false,
        recordStructuredInput: () => {},
      });
      return { h, written, human };
    };

    // Gate A: head removed while awaiting settleInputBox
    const a = makeBase();
    a.h.openingInputBoxSettled = false;
    a.h.inputBoxJudgeable = () => true;
    a.h.cliAdapter = {
      id: 'claude-code',
      reliableTurnTerminal: true,
      settleInputBox: vi.fn(async () => {
        a.h.pendingMessages.splice(0, 1); // cancel promoted human -> exposes schedule
        return undefined;
      }),
      writeInput: vi.fn(async (_be: unknown, text: string) => { a.written.push(text); return { submitted: true }; }),
    };
    await a.h.flushPending();
    expect(a.written).toEqual([]);
    expect(a.h.pendingMessages).toEqual([schedule]);

    // Gate B: head removed while awaiting admitTraexAutoModelPendingInput
    const b = makeBase();
    b.h.openingInputBoxSettled = true;
    b.h.traexAutoModelRuntimeEligible = () => true;
    b.h.admitTraexAutoModelPendingInput = vi.fn(async () => {
      b.h.pendingMessages.splice(0, 1); // cancel promoted human -> exposes schedule
      return true;
    });
    b.h.cliAdapter = {
      id: 'claude-code',
      reliableTurnTerminal: true,
      writeInput: vi.fn(async (_be: unknown, text: string) => { b.written.push(text); return { submitted: true }; }),
    };
    await b.h.flushPending();
    expect(b.written).toEqual([]);
    expect(b.h.pendingMessages).toEqual([schedule]);
  });

  it('promotes and drains human #2 when promoted human #1 is dropped by canSubmit while busy', async () => {
    const h = harness('claude-code');
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    h.awaitingFirstPrompt = false;
    const caller = h.pendingMessages[1].trustedCaller;
    const schedule = h.pendingMessages[0];
    const h1 = { turnId: 'om_h1_drop', content: 'drop me', trustedCaller: caller };
    const h2 = { turnId: 'om_h2_keep', content: 'deliver me', trustedCaller: caller };
    h.pendingMessages = [schedule, h1, h2];
    const written: string[] = [];
    Object.assign(h, {
      shouldStopPendingBatch,
      freshnessInputQueue: { takeNormal: () => h.pendingMessages.shift() },
      workerSessionEventScope: {
        canSubmit: (tid: string) => tid !== 'om_h1_drop',
        enterTurn: () => {},
        currentBinding: () => undefined,
      },
      cliAdapter: {
        id: 'claude-code',
        reliableTurnTerminal: true,
        writeInput: vi.fn(async (_be: unknown, text: string) => { written.push(text); return { submitted: true }; }),
      },
      SubmissionWriteError: class extends Error {},
      adapterInputHandle: (be: unknown) => be,
      t: (k: string) => k,
      cliName: () => 'Claude',
      scheduleBusyPatternIdleProbe: vi.fn(),
      armInputDeliveryQuarantine: vi.fn(),
      maybeQueuePostSubmitNativeSessionTitle: () => false,
      deferTurnInputCommitUntilSubmission: () => false,
      redriveRejectedStructuredReady: vi.fn(),
      settleVerifiableSubmissionForJournal: vi.fn(),
      runAmbiguousSubmissionTransaction: async (_be: unknown, fn: () => Promise<any>, _settle: unknown, beforeWrite: () => void) => {
        beforeWrite();
        return { result: await fn(), recoveryFailureReason: undefined };
      },
      syncQueuedTurnsFromMarkerDisk: () => false,
      currentTurnHasFinalEvidence: () => true,
      queuedTypeAheadTurns: [],
      retiredTurnIds: new Set<string>(),
      markTurnRetired: (tid: string) => { h.retiredTurnIds.add(tid); },
      setCaptureIdentity: (tid?: string, attempt?: number) => {
        h.currentBotmuxTurnId = tid;
        h.currentBotmuxDispatchAttempt = attempt;
      },
      markActiveTurnStarted: vi.fn(),
      inflightInputs: { onWrite: vi.fn() },
      noteCliInputWritten: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      usageLimitTracker: { currentTurn: () => 1, beginTurn: () => 1, detectedThisTurn: () => false },
      markTurnExecutionStart: vi.fn(),
      resetFinalTransitionRetryBackoff: vi.fn(),
      stampMojoTurnMark: vi.fn(),
      send: vi.fn(),
      cliSpawnGeneration: 1,
      cliInterruptGeneration: 0,
      webTerminalInputGeneration: 0,
      cliGenerationTurnWrites: 0,
      webTerminalInputWireDirty: () => false,
      closeRequested: false,
      inlineParkedTraexSkillCatalog: () => {},
      attachDeferredPluginSkillCatalog: () => {},
      applyMojoLivePatch: () => {},
      settleFailedTurnRewindOffQueue: () => {},
      putBackStoppedRewindCutBeforeWrites: () => false,
      failedTurnRewindWriteEdge: () => 'proceed',
      traexNativeStartupInputIsPending: () => false,
      traexFirstInputAdmissionPending: false,
      traexNativeStartupInputPending: false,
      traexQuestionBridgeActive: () => false,
      traexQuestionDeliveryOwnsInput: () => false,
      sessionInputBlocksDeliveryNow: () => false,
      bareShellLaunchBlocked: false,
      isSettlingFirstFlush: false,
      awaitingPostSessionStartPromptEvidence: false,
      initialInputOwnershipPending: false,
      ambiguousSubmissionRecoveryHold: null,
      remoteRunnerRecoveredTurnInFlight: false,
      openingInputBoxSettled: true,
      codexRpcEngine: null,
      codexAppTurnLiveness: { hasActiveTurn: () => false },
      publishedCliInputBacklog: undefined,
      cliSubmissionInFlight: null,
      parseScheduledTurnId: () => null,
      recoverSessionRenameAfterPersistentReattach: () => false,
      admitTraexCatalogModelBeforeInput: () => false,
      recordStructuredInput: () => {},
    });

    await h.flushPending();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(written).toEqual(['deliver me']);
    expect(h.pendingMessages).toEqual([schedule]);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_rejected', turnId: 'om_h1_drop' }));
  });

  it('does not promote or re-kick in finally when WAKE_ACTIVE begins mid-write or Codex trustedCaller breaks the batch', async () => {
    const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    const schedule = {
      turnId: 'schedule:3136b6d7:be8c5b17-cd82-433b-874f-32e17123755f',
      content: 'scheduled patrol',
      queueAfterActiveTurn: true as const,
      trustedCaller: { ...caller, source: 'schedule_creator' as const },
    };
    const runCase = async (cli: 'claude-code' | 'codex', enterWakeDuringWrite: boolean) => {
      const h = harness(cli);
      h.activeTurnAuthority.clear();
      h.isPromptReady = false;
      h.awaitingFirstPrompt = false;
      const h1 = { turnId: 'om_h1', content: 'first', trustedCaller: caller };
      const h2 = { turnId: 'om_h2', content: 'second', trustedCaller: caller };
      h.pendingMessages = [schedule, h1, h2];
      let wakeActive = false;
      h.backgroundAuthorityHold = { isWakeActive: () => wakeActive, isIdleWaiting: () => false };
      const written: string[] = [];
      Object.assign(h, {
        shouldStopPendingBatch,
        freshnessInputQueue: { takeNormal: () => h.pendingMessages.shift() },
        cliAdapter: {
          id: cli,
          reliableTurnTerminal: true,
          writeInput: vi.fn(async (_be: unknown, text: string) => {
            written.push(text);
            if (enterWakeDuringWrite) wakeActive = true;
            return { submitted: true };
          }),
        },
        SubmissionWriteError: class extends Error {},
        adapterInputHandle: (be: unknown) => be,
        t: (k: string) => k,
        cliName: () => cli,
        scheduleBusyPatternIdleProbe: vi.fn(),
        armInputDeliveryQuarantine: vi.fn(),
        maybeQueuePostSubmitNativeSessionTitle: () => false,
        deferTurnInputCommitUntilSubmission: () => false,
        redriveRejectedStructuredReady: vi.fn(),
        settleVerifiableSubmissionForJournal: vi.fn(),
        runAmbiguousSubmissionTransaction: async (_be: unknown, fn: () => Promise<any>, _settle: unknown, beforeWrite: () => void) => {
          beforeWrite();
          return { result: await fn(), recoveryFailureReason: undefined };
        },
        syncQueuedTurnsFromMarkerDisk: () => false,
        currentTurnHasFinalEvidence: () => true,
        queuedTypeAheadTurns: [],
        retiredTurnIds: new Set<string>(),
        markTurnRetired: (tid: string) => { h.retiredTurnIds.add(tid); },
        setCaptureIdentity: (tid?: string, attempt?: number) => {
          h.currentBotmuxTurnId = tid;
          h.currentBotmuxDispatchAttempt = attempt;
        },
        markActiveTurnStarted: vi.fn(),
        inflightInputs: { onWrite: vi.fn() },
        noteCliInputWritten: vi.fn(),
        writeCliPidMarker: vi.fn(),
        publishSandboxRelayCapability: vi.fn(),
        usageLimitTracker: { currentTurn: () => 1, beginTurn: () => 1, detectedThisTurn: () => false },
        markTurnExecutionStart: vi.fn(),
        resetFinalTransitionRetryBackoff: vi.fn(),
        stampMojoTurnMark: vi.fn(),
        send: vi.fn(),
        cliSpawnGeneration: 1,
        cliInterruptGeneration: 0,
        webTerminalInputGeneration: 0,
        cliGenerationTurnWrites: 0,
        webTerminalInputWireDirty: () => false,
        closeRequested: false,
        inlineParkedTraexSkillCatalog: () => {},
        attachDeferredPluginSkillCatalog: () => {},
        applyMojoLivePatch: () => {},
        settleFailedTurnRewindOffQueue: () => {},
        putBackStoppedRewindCutBeforeWrites: () => false,
        failedTurnRewindWriteEdge: () => 'proceed',
        traexNativeStartupInputIsPending: () => false,
        traexFirstInputAdmissionPending: false,
        traexNativeStartupInputPending: false,
        traexQuestionBridgeActive: () => false,
        traexQuestionDeliveryOwnsInput: () => false,
        sessionInputBlocksDeliveryNow: () => false,
        bareShellLaunchBlocked: false,
        isSettlingFirstFlush: false,
        awaitingPostSessionStartPromptEvidence: false,
        initialInputOwnershipPending: false,
        ambiguousSubmissionRecoveryHold: null,
        remoteRunnerRecoveredTurnInFlight: false,
        openingInputBoxSettled: true,
        codexRpcEngine: null,
        codexAppTurnLiveness: { hasActiveTurn: () => false },
        publishedCliInputBacklog: undefined,
        cliSubmissionInFlight: null,
        parseScheduledTurnId: () => null,
        recoverSessionRenameAfterPersistentReattach: () => false,
        admitTraexCatalogModelBeforeInput: () => false,
        recordStructuredInput: () => {},
      });
      await h.flushPending();
      await Promise.resolve();
      await Promise.resolve();
      return { written, remaining: h.pendingMessages.map((m: any) => m.turnId) };
    };

    // WAKE_ACTIVE flips true during H1 write -> finally must NOT promote H2 or re-kick!
    expect(await runCase('claude-code', true)).toEqual({
      written: ['first'],
      remaining: [schedule.turnId, 'om_h2'],
    });
    // Codex trustedCaller breaks single-item batch -> finally must NOT bypass it to write H2!
    expect(await runCase('codex', false)).toEqual({
      written: ['first'],
      remaining: [schedule.turnId, 'om_h2'],
    });
  });

  it('does not promote past a schedule during cold startup boot or reattach open-turn gate', async () => {
    const boot = harness('claude-code');
    boot.activeTurnAuthority.clear();
    boot.isPromptReady = false;
    boot.awaitingFirstPrompt = true;
    boot.idleDetector = { isStartupPending: () => false, isStartupComplete: () => false };
    const bootBefore = [...boot.pendingMessages];
    boot.freshnessInputQueue = { takeNormal: vi.fn() };
    await boot.flushPending();
    expect(boot.pendingMessages).toEqual(bootBefore);
    expect(boot.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();

    const reattach = harness('claude-code');
    reattach.activeTurnAuthority.clear();
    reattach.isPromptReady = false;
    reattach.awaitingFirstPrompt = false;
    reattach.reattachOpenTurnGate = true;
    reattach.shouldAllowTypeAheadOnReattach = shouldAllowTypeAheadOnReattach;
    const reattachBefore = [...reattach.pendingMessages];
    reattach.freshnessInputQueue = { takeNormal: vi.fn() };
    await reattach.flushPending();
    expect(reattach.pendingMessages).toEqual(reattachBefore);
    expect(reattach.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
  });

  it('does not reorder the queue when OSC 7501 reports an approval block', async () => {
    const h = harness('codex');
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    h.cliAdapter = { programStatusBlockedHoldsInput: true };
    h.idleDetector = { isStartupPending: () => false, programStatusBlock: () => ({ kind: 'permission' }) };
    const before = [...h.pendingMessages];
    h.freshnessInputQueue = { takeNormal: vi.fn() };
    await h.flushPending();
    expect(h.pendingMessages).toEqual(before);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
  });

  it('promotes interactive human input past an ownerless scheduled turn id while still refusing non-schedule serial turns', () => {
    const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    const ownerlessSchedule = {
      turnId: 'schedule:3136b6d7:be8c5b17-cd82-433b-874f-32e17123755f',
      content: 'legacy cron task',
      queueAfterActiveTurn: true as const,
    };
    const human = { turnId: 'om_human', content: 'question', trustedCaller: caller };
    const pending = [ownerlessSchedule, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(true);
    expect(pending).toEqual([human, ownerlessSchedule]);

    const nonScheduleSerial = {
      turnId: 'om_serial_other',
      content: 'group fifo turn',
      queueAfterActiveTurn: true as const,
    };
    const blocked = [nonScheduleSerial, human];
    expect(promoteInteractiveInputPastSchedules(blocked, () => true)).toBe(false);
    expect(blocked).toEqual([nonScheduleSerial, human]);
  });

  it('does not re-kick flush from the finally clause when the drain wrote nothing', async () => {
    const h = harness();
    // The write loop dequeues nothing (a freshness hold) but, while that
    // iteration runs, a blocked schedule prefix and an authorized human
    // arrive, so promotion becomes possible exactly at the finally boundary.
    // The itemsWrittenInThisFlush > 0 condition must suppress the microtask
    // re-kick: removing it re-drives flushPending, which really promotes the
    // human and enters the write loop a second time.
    const schedule = { ...h.pendingMessages[0]! };
    const human = { ...h.pendingMessages[1]! };
    h.pendingMessages = [{ ...human, turnId: 'human-at-entry' }];
    let seeded = false;
    h.freshnessInputQueue = { takeNormal: vi.fn(() => {
      if (!seeded) {
        seeded = true;
        h.pendingMessages.shift();
        h.pendingMessages.push(schedule, human);
      }
      return undefined;
    }) };
    await h.flushPending();
    await Promise.resolve();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['schedule:tick', 'human-question']);
  });
});

describe('interactive selection preserves queue boundaries', () => {
  it('moves only the first human across a schedule prefix and keeps all other relative order', () => {
    const h = harness();
    const [s1, u1] = h.pendingMessages;
    const s2 = { ...s1, turnId: 'schedule:second' };
    const u2 = { ...u1, turnId: 'human-second' };
    const pending = [s1, s2, u1, u2];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(true);
    expect(pending).toEqual([u1, s1, s2, u2]);
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(false);
  });

  it.each([
    { dispatchAttempt: 2 }, { durablePrimaryInbox: true }, { queuedActivationToken: 'receipt' },
    { vcMeetingImTurnOrigin: {} }, { taskContinuation: {} }, { noReplay: true },
    { trustedCaller: { source: undefined } },
  ])('does not cross a protected queue head: %j', flags => {
    const h = harness(); Object.assign(h.pendingMessages[0], flags);
    const before = [...h.pendingMessages];
    expect(promoteInteractiveInputPastSchedules(h.pendingMessages, () => true)).toBe(false);
    expect(h.pendingMessages).toEqual(before);
  });

  it.each([
    { dispatchAttempt: 1 }, { durablePrimaryInbox: true }, { codexAppDispatchId: 'dispatch' },
    { queuedActivationToken: 'receipt' }, { vcMeetingImTurnOrigin: {} },
    { taskContinuation: {} }, { noReplay: true }, { traexAutoModelRecovery: true },
    { traexAutoModelContinuation: {} }, { codexAppInput: {} },
    { trustedCaller: { senderType: 'user', taskContinuation: {} } },
    { queueAfterActiveTurn: true },
    { trustedCaller: { senderType: 'bot' } },
    { trustedCaller: { senderType: 'user', source: 'failed_turn_recovery' } },
    { trustedCaller: { senderType: 'user', source: 'schedule_creator' } },
  ])('does not promote non-interactive or serial input: %j', flags => {
    const h = harness(); Object.assign(h.pendingMessages[1], flags);
    const before = [...h.pendingMessages];
    expect(promoteInteractiveInputPastSchedules(h.pendingMessages, () => true)).toBe(false);
    expect(h.pendingMessages).toEqual(before);
  });

  it('continues past a callerless non-serial decision-board hint behind a blocked schedule to the first human', () => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const hint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint',
    };
    const pending = [schedule, hint, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(true);
    expect(pending).toEqual([human, schedule, hint]);
  });

  it('keeps owner batches interactive while treating group-serial batches as barriers', () => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const batch = { turnId: 'board:app:8', content: 'owner submitted decisions', trustedCaller: human.trustedCaller };
    const interactive = [schedule, batch, human];
    expect(promoteInteractiveInputPastSchedules(interactive, () => true)).toBe(true);
    expect(interactive).toEqual([batch, schedule, human]);

    const serialBatch = { ...batch, queueAfterActiveTurn: true as const };
    const serial = [schedule, serialBatch, human];
    expect(promoteInteractiveInputPastSchedules(serial, () => true)).toBe(false);
    expect(serial).toEqual([schedule, serialBatch, human]);
  });

  it('never treats a hint with anomalous caller identity as a live human interruption', () => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const impersonatingHint = {
      turnId: 'board:app:hint-1-1', content: 'system hint', trustedCaller: human.trustedCaller,
    };
    const pending = [schedule, impersonatingHint, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(false);
    expect(pending).toEqual([schedule, impersonatingHint, human]);
  });

  it('does not treat a hint-shaped item carrying the steeredBot marker as a transparent notice', () => {
    const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    const heldBot = {
      turnId: 'om_held_bot', content: 'held bot', foreignBotInput: true as const,
      queueAfterActiveTurn: true as const, trustedCaller: peerBot,
    };
    // Callerless hint-shaped item that anomalously carries the #4771 steer marker.
    const anomalousHint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint', steeredBotInput: true as const,
    };
    const steeredBot = {
      turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
    };
    const pending = [heldBot, anomalousHint, steeredBot];
    expect(promoteInteractiveInputPastSchedules(pending, () => true, () => true, true)).toBe(false);
    expect(pending.map((x: any) => x.turnId)).toEqual(['om_held_bot', 'board:app:hint-1', 'om_steer']);
  });

  it('fails closed on a steeredBot-marked hint-shaped item before a human candidate', () => {
    // Human-candidate control for the P2-1 predicate: without the
    // `!item.steeredBotInput` exclusion the marker item is skipped as a
    // transparent hint and the human is wrongly promoted across it (the
    // steered-candidate case above is backstopped by the crossed-hint guard).
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const anomalousHint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint', steeredBotInput: true as const,
    };
    const pending = [schedule, anomalousHint, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(false);
    expect(pending.map((x: any) => x.turnId)).toEqual(['schedule:tick', 'board:app:hint-1', 'human-question']);
  });

  it('does not let a bot @steer candidate cross a transparent board hint in the prefix', () => {
    const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    const heldBot = {
      turnId: 'om_held_bot', content: 'held bot', foreignBotInput: true as const,
      queueAfterActiveTurn: true as const, trustedCaller: peerBot,
    };
    const hint = { turnId: 'board:app:hint-1', content: 'decision-board hint' };
    const steeredBot = {
      turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
    };
    const pending = [heldBot, hint, steeredBot];
    expect(promoteInteractiveInputPastSchedules(pending, () => true, () => true, true)).toBe(false);
    expect(pending.map((x: any) => x.turnId)).toEqual(['om_held_bot', 'board:app:hint-1', 'om_steer']);
  });

  it('still lets a bot @steer cross a bot-only held prefix without any board hint', () => {
    const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    const heldBot = {
      turnId: 'om_held_bot', content: 'held bot', foreignBotInput: true as const,
      queueAfterActiveTurn: true as const, trustedCaller: peerBot,
    };
    const steeredBot = {
      turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
    };
    const pending = [heldBot, steeredBot];
    expect(promoteInteractiveInputPastSchedules(pending, () => true, () => true, true)).toBe(true);
    expect(pending.map((x: any) => x.turnId)).toEqual(['om_steer', 'om_held_bot']);
  });

  it('applies the same transparent-notice rule to a quota-held automatic schedule', () => {
    const h = harness();
    const human = h.pendingMessages[1];
    const taskId = '3136b6d7';
    const turnId = `schedule:${taskId}:be8c5b17-cd82-433b-874f-32e17123755f`;
    const schedule = {
      ...h.pendingMessages[0], turnId,
      scheduledRun: { taskId, runId: 'run-1', turnId, trigger: 'scheduler' as const },
    };
    const hint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint',
    };
    const pending = [schedule, hint, human];
    expect(promoteInteractiveInputPastQuotaSchedules(pending, () => true)).toBe(true);
    expect(pending).toEqual([human, schedule, hint]);
  });

  it('does not overtake a deliverable non-serial notice already at the queue head', () => {
    const h = harness();
    const human = h.pendingMessages[1];
    const hint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint',
    };
    const pending = [hint, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(false);
    expect(pending).toEqual([hint, human]);
  });

  it.each([
    ['durable attempt', { dispatchAttempt: 1, durablePrimaryInbox: true }],
    ['group serial', { queueAfterActiveTurn: true }],
    ['continuation', { taskContinuation: { sourceTurnId: 'source' } }],
    ['caller continuation', { trustedCaller: { senderType: 'bot', taskContinuation: { sourceTurnId: 'source' } } }],
    ['meeting', { vcMeetingImTurnOrigin: {} }],
    ['Codex App dispatch', { codexAppDispatchId: 'dispatch' }],
    ['Codex App structured input', { codexAppInput: {} }],
  ])('does not cross a %s barrier after a transparent notice', (_name, flags) => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const hint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint',
    };
    const barrier = { turnId: 'om_barrier', content: 'barrier', ...flags } as any;
    const pending = [schedule, hint, barrier, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true, () => true)).toBe(false);
    expect(pending).toEqual([schedule, hint, barrier, human]);
  });

  it('fails closed on a callerless legacy item instead of assuming it is a system notice', () => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const unknown = { turnId: 'om_legacy_unknown', content: 'unknown sender' };
    const pending = [schedule, unknown, human];
    expect(promoteInteractiveInputPastSchedules(pending, () => true)).toBe(false);
    expect(pending).toEqual([schedule, unknown, human]);
  });

  it('does not skip an unauthorized first human behind a notice to reach an authorized later human', () => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const hint = {
      turnId: 'board:app:hint-1', content: 'decision-board hint',
    };
    const later = { ...human, turnId: 'later-owner' };
    const pending = [schedule, hint, human, later];
    expect(promoteInteractiveInputPastSchedules(pending, input => input.turnId === 'later-owner')).toBe(false);
    expect(pending).toEqual([schedule, hint, human, later]);
  });

  it('does not skip an unauthorized first human to reach an authorized later human', () => {
    const h = harness();
    h.pendingMessages.push({ ...h.pendingMessages[1], turnId: 'later-owner' });
    const before = [...h.pendingMessages];
    expect(promoteInteractiveInputPastSchedules(h.pendingMessages, input => input.turnId === 'later-owner')).toBe(false);
    expect(h.pendingMessages).toEqual(before);
  });
});

// The daemon marks a foreign bot's message (no `@steer`) queueAfterActiveTurn;
// this drives the real worker drain with that input while a turn is running.
describe('held bot→bot input at the real worker drain', () => {
  const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
  const heldBot = (turnId = 'om_bot') => ({
    turnId, content: 'bot follow-up', queueAfterActiveTurn: true as const, foreignBotInput: true as const, trustedCaller: peerBot,
  });
  // A bot's input in a configured serial group (or a workflow handoff): serial,
  // but not held by the bot→bot rule, so it keeps master's prompt-ready wait.
  const serialGroupBot = (turnId = 'om_serial_bot') => ({
    turnId, content: 'group fifo', queueAfterActiveTurn: true as const, trustedCaller: peerBot,
  });
  const takeHead = (h: Record<string, any>) => ({ takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) });

  it.each(['codex', 'claude-code'])('%s: is not written into the running turn and drains as soon as the CLI is idle', async cli => {
    const h = harness(cli);
    h.pendingMessages = [heldBot()];
    h.freshnessInputQueue = takeHead(h);
    // Busy: the active turn owns the CLI and the prompt is not ready; earlier
    // background work still counted does not mean this turn has ended.
    h.isPromptReady = false;
    h.backgroundWaitTasks = 1;
    await h.flushPending();
    // Its prompt can already be back while the running turn still holds authority.
    h.isPromptReady = true;
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_bot']);
    // The turn ended: its idle edge releases the authority and re-arms readiness.
    h.activeTurnAuthority.clear();
    h.isPromptReady = true;
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([]);
  });

  it.each([
    ['codex', 'owner'], ['claude-code', 'owner'], ['claude-code', 'another member'],
  ])('%s: does not hold back a human follow-up from the %s', async (cli, who) => {
    const h = harness(cli);
    const human = {
      turnId: 'om_human', content: 'correction',
      trustedCaller: { requestUserOpenId: who === 'owner' ? 'owner' : 'ou_other', requestLarkAppId: 'app', senderType: 'user' as const },
    };
    const bot = heldBot();
    h.isPromptReady = false;
    h.pendingMessages = [bot, human];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => {
      expect(h.pendingMessages[0]).toBe(human);
      h.pendingMessages.shift();
      return undefined;
    }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([bot]);
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('old-attribution');
  });

  // A foreign bot's message whose first line was @steer: the daemon let it into
  // the running turn, so a held bot input ahead of it must not keep it back.
  const steeredBot = (turnId = 'om_steer') => ({
    turnId, content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
  });

  it.each(['codex', 'claude-code'])('%s: lets a bot @steer input past held bot inputs into the running turn', async cli => {
    const h = harness(cli);
    const held = [heldBot('om_b1'), heldBot('om_b2')];
    const steer = steeredBot();
    h.isPromptReady = false;
    h.pendingMessages = [...held, steer];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => {
      expect(h.pendingMessages[0]).toBe(steer);
      h.pendingMessages.shift();
      return undefined;
    }) };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual(held);
  });

  it('lets a human ahead of a bot @steer input go first, then the steer, keeping the held bots in order', async () => {
    const h = harness('claude-code');
    const human = { turnId: 'om_human', content: 'correction',
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const } };
    const held = [heldBot('om_b1'), heldBot('om_b2')];
    h.isPromptReady = false;
    h.pendingMessages = [held[0], human, held[1], steeredBot()];
    const written: string[] = [];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { written.push(h.pendingMessages[0].turnId); h.pendingMessages.shift(); return undefined; }) };
    await h.flushPending();
    await h.flushPending();
    expect(written).toEqual(['om_human', 'om_steer']);
    expect(h.pendingMessages).toEqual(held);
  });

  it('keeps a bot @steer input behind held bots where it could not enter the turn', async () => {
    const isolated = harness('claude-code');
    isolated.crossPrincipalIsolationOn = () => true;
    // A Codex RPC native turn takes only a human steer (hybridRpcInputMaySteer).
    const rpc = harness('codex');
    rpc.codexRpcEngine = {};
    rpc.hybridRpcTurnBlocksAdministrativeInput = () => false;
    for (const h of [isolated, rpc]) {
      h.isPromptReady = false;
      h.pendingMessages = [heldBot(), steeredBot()];
      h.freshnessInputQueue = { takeNormal: vi.fn() };
      await h.flushPending();
      expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
      expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_bot', 'om_steer']);
    }
  });

  it('keeps a bot input without the @steer marker, or one the daemon held, behind held bot inputs', async () => {
    for (const late of [
      { turnId: 'om_plain', content: 'plain', trustedCaller: peerBot },
      { ...heldBot('om_late'), steeredBotInput: true as const },
    ]) {
      const h = harness('claude-code');
      h.isPromptReady = false;
      h.pendingMessages = [heldBot(), late];
      h.freshnessInputQueue = { takeNormal: vi.fn() };
      await h.flushPending();
      expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
      expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_bot', late.turnId]);
    }
  });

  // R2 P2 (PR #4771): the flush-start promotion targets the active turn. The
  // async settleInputBox check can span that turn's terminal; the stale reorder
  // must be rolled back so the earlier held bot dequeues first.
  const controllableSettle = (h: Record<string, any>) => {
    let resolveSettle: () => void = () => {};
    const settled = new Promise<void>((resolve) => { resolveSettle = resolve; });
    let entered: () => void = () => {};
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const settleMock = vi.fn(async () => {
      entered();
      await settled;
      return undefined;
    });
    h.openingInputBoxSettled = false;
    h.inputBoxJudgeable = () => true;
    h.adapterInputHandle = (target: unknown) => target;
    h.cliAdapter = { settleInputBox: settleMock };
    return { entered: () => enteredP, resolve: () => resolveSettle(), mock: settleMock };
  };
  const recordDequeueBoundary = (h: Record<string, any>) => {
    const dequeued: string[] = [];
    h.freshnessInputQueue = {
      takeNormal: vi.fn(() => {
        const head = h.pendingMessages.shift();
        if (head) dequeued.push(head.turnId);
        return undefined; // record selection at the real dequeue seam, no CLI write
      }),
    };
    return dequeued;
  };

  it('rolls back a promoted bot @steer when the target turn ends during the settle await, keeping held bots first', async () => {
    const h = harness('claude-code');
    h.isPromptReady = false;
    h.backgroundWaitTasks = 1;
    h.pendingMessages = [heldBot(), steeredBot()];
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flushP = h.flushPending();
    await vi.waitFor(() => expect(settle.mock).toHaveBeenCalledOnce(), { timeout: 5000 });
    await settle.entered();
    // The running turn terminates while the settle async check is in flight.
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    settle.resolve();
    await flushP;
    expect(dequeued).toEqual(['om_bot']);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_steer']);
  });

  it('keeps the promoted bot @steer ahead when the target turn stays active through the settle await', async () => {
    const h = harness('claude-code');
    h.isPromptReady = false;
    h.pendingMessages = [heldBot(), steeredBot()];
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flushP = h.flushPending();
    await vi.waitFor(() => expect(settle.mock).toHaveBeenCalledOnce(), { timeout: 5000 });
    await settle.entered();
    settle.resolve(); // the authority on 'old-attribution' stays active
    await flushP;
    expect(dequeued).toEqual(['om_steer']);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_bot']);
  });

  it('selects the earlier held bot first when the turn already ended before the flush', async () => {
    const h = harness('claude-code');
    h.isPromptReady = false;
    h.backgroundWaitTasks = 1;
    h.activeTurnAuthority.clear();
    h.pendingMessages = [heldBot(), steeredBot()];
    const dequeued = recordDequeueBoundary(h);
    await h.flushPending();
    expect(dequeued).toEqual(['om_bot']);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_steer']);
  });

  // R3 P2: rolling the stale promotion back must re-run the current head gates;
  // the restored held bot must not reach the dequeue seam through gates already
  // evaluated for the old promoted head.
  it('does not dequeue the restored held bot after rollback without boundary evidence and while not ready', async () => {
    const h = harness('claude-code');
    h.isPromptReady = false;
    h.pendingMessages = [heldBot(), steeredBot()];
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flushP = h.flushPending();
    await vi.waitFor(() => expect(settle.mock).toHaveBeenCalledOnce(), { timeout: 5000 });
    await settle.entered();
    // Turn A terminates during the settle await: authority released, no
    // background/visible-turn evidence, CLI still not prompt-ready.
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    settle.resolve();
    await flushP;
    expect(dequeued).toEqual([]);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_bot', 'om_steer']);
  });

  it('does not dequeue the restored held bot after rollback when a new active turn blocks it', async () => {
    const ownerCaller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    const h = harness('claude-code');
    h.crossPrincipalIsolationOn = () => true;
    h.isPromptReady = false;
    // Flush starts with turn A owned by the same bot principal as the queued
    // inputs, so the bot @steer promotion is admitted under isolation.
    h.activeTurnAuthority.clear();
    h.activeTurnAuthority.reserve({ turnId: 'om_active_a', caller: peerBot });
    h.activeTurnAuthority.markStarted({ turnId: 'om_active_a', caller: peerBot });
    h.pendingMessages = [heldBot('om_held_repl'), steeredBot('om_steer_repl')];
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flushP = h.flushPending();
    await vi.waitFor(() => expect(settle.mock).toHaveBeenCalledOnce(), { timeout: 5000 });
    await settle.entered();
    // Turn A is replaced by a human-owned active turn B during the await.
    h.activeTurnAuthority.clear();
    h.activeTurnAuthority.reserve({ turnId: 'om_next_b', caller: ownerCaller });
    h.activeTurnAuthority.markStarted({ turnId: 'om_next_b', caller: ownerCaller });
    h.isPromptReady = false;
    settle.resolve();
    await flushP;
    expect(dequeued).toEqual([]);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_held_repl', 'om_steer_repl']);
  });

  // R4 P2: a prompt-ready edge accepted during the settle await triggers a
  // nested flush that is swallowed by the active flush mutex. After rolling the
  // stale promotion back, the outer flush must observe the new readiness and
  // auto-drain the restored held bot in the SAME call (no manual re-flush).
  it('auto-drains the restored held bot in the same flush when readiness arrives during settle', async () => {
    const h = harness('claude-code');
    h.isPromptReady = false;
    h.pendingMessages = [heldBot('om_held_ready'), steeredBot('om_steer_ready')];
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flushP = h.flushPending();
    await vi.waitFor(() => expect(settle.mock).toHaveBeenCalledOnce(), { timeout: 5000 });
    await settle.entered();
    // Terminal releases authority and markPromptReady accepts prompt-ready; its
    // nested ready-edge flush meets isFlushing=true and returns (swallowed).
    h.activeTurnAuthority.clear();
    h.isPromptReady = true;
    await h.flushPending();
    settle.resolve();
    await flushP;
    expect(dequeued).toEqual(['om_held_ready']);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_steer_ready']);
  });

  it('keeps the principal gate when cross-principal isolation is on', async () => {
    const h = harness('claude-code');
    h.crossPrincipalIsolationOn = () => true;
    const other = { turnId: 'om_other', content: 'correction',
      trustedCaller: { requestUserOpenId: 'ou_other', requestLarkAppId: 'app', senderType: 'user' as const } };
    h.isPromptReady = false;
    h.pendingMessages = [heldBot(), other];
    h.freshnessInputQueue = { takeNormal: vi.fn() };
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_bot', 'om_other']);
  });

  // Claude Code keeps OSC 7501 at `working` while a background Bash / Agent /
  // Monitor runs after its turn ended, so no prompt-ready edge comes until all
  // of it stops. The held input waits for the visible turn, not for that.
  it.each(['codex', 'claude-code'])('%s: goes once the visible turn ended even though background work keeps the CLI busy', async cli => {
    const h = harness(cli);
    h.activeTurnAuthority.clear(); // turn_terminal released the turn
    h.isPromptReady = false;
    h.pendingMessages = [heldBot()];
    h.freshnessInputQueue = takeHead(h);
    // A reattached mid-turn CLI without restored authority: no proof the turn ended.
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    // The transcript reports the main turn ended with background work running.
    h.backgroundWaitTasks = 1;
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([]);
  });

  it('supersedes an idle background authority hold the way a human message does', async () => {
    const h = harness('claude-code');
    let phase = 'HELD_WAITING_BG';
    h.backgroundAuthorityHold = { isWakeActive: () => false, isIdleWaiting: () => phase !== 'IDLE', phase: () => phase };
    h.supersedeBackgroundAuthorityHold = vi.fn(() => { phase = 'IDLE'; h.activeTurnAuthority.clear(); });
    h.isPromptReady = false;
    h.pendingMessages = [heldBot()];
    h.freshnessInputQueue = takeHead(h);
    await h.flushPending();
    expect(h.supersedeBackgroundAuthorityHold).toHaveBeenCalledWith('superseded_by_message');
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
  });

  it('waits while a wake notice is pending (WAKE_PENDING) and does not supersede it', async () => {
    const h = harness('claude-code');
    h.backgroundAuthorityHold = { isWakeActive: () => false, isIdleWaiting: () => true, phase: () => 'WAKE_PENDING' };
    h.supersedeBackgroundAuthorityHold = vi.fn();
    h.isPromptReady = false;
    h.pendingMessages = [heldBot()];
    h.freshnessInputQueue = takeHead(h);
    await h.flushPending();
    expect(h.supersedeBackgroundAuthorityHold).not.toHaveBeenCalled();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
  });

  it.each([
    ['background still running after the visible turn', (h: Record<string, any>) => {
      h.activeTurnAuthority.clear();
      h.backgroundWaitTasks = 1;
    }],
    ['an idle background hold', (h: Record<string, any>) => {
      let phase = 'HELD_WAITING_BG';
      h.backgroundAuthorityHold = { isWakeActive: () => false, isIdleWaiting: () => phase !== 'IDLE', phase: () => phase };
      h.supersedeBackgroundAuthorityHold = vi.fn(() => { phase = 'IDLE'; h.activeTurnAuthority.clear(); });
    }],
  ])('keeps arrival order with %s: the bot goes first, the human follows', async (_name, setUp) => {
    const h = harness('claude-code');
    setUp(h);
    h.isPromptReady = false;
    const human = { turnId: 'om_human', content: 'correction',
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const } };
    h.pendingMessages = [heldBot(), human];
    const taken: string[] = [];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { taken.push(h.pendingMessages.shift().turnId); return undefined; }) };
    await h.flushPending();
    expect(taken[0]).toBe('om_bot');
  });

  it.each([
    ['background still running after the visible turn', (h: Record<string, any>) => {
      h.activeTurnAuthority.clear();
      h.backgroundWaitTasks = 1;
    }],
    ['an idle background hold', (h: Record<string, any>) => {
      h.backgroundAuthorityHold = { isWakeActive: () => false, isIdleWaiting: () => true, phase: () => 'HELD_WAITING_BG' };
      h.supersedeBackgroundAuthorityHold = vi.fn();
    }],
  ])('leaves a group serial bot input on the prompt-ready wait with %s', async (_name, setUp) => {
    const h = harness('claude-code');
    setUp(h);
    h.isPromptReady = false;
    h.pendingMessages = [serialGroupBot()];
    h.freshnessInputQueue = takeHead(h);
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.supersedeBackgroundAuthorityHold ?? vi.fn()).not.toHaveBeenCalled();
  });

  it('is written at the start of a real background hold, not after its 30 minute lease', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const h = harness('claude-code');
      const owner = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
      h.activeTurnAuthority.clear();
      h.activeTurnAuthority.reserve({ turnId: 'om_owner_turn', caller: owner });
      h.activeTurnAuthority.markStarted({ turnId: 'om_owner_turn', caller: owner });
      const hold = new BackgroundTurnAuthorityHold();
      hold.onForegroundTurnStarted({ turnId: 'om_owner_turn', caller: owner });
      hold.onTaskLaunched({ taskId: 'bash-dev-server', kind: 'shell', atMs: Date.now() });
      expect(hold.onForegroundTurnTerminal({ turnId: 'om_owner_turn', status: 'completed' }, Date.now())).toBe(true);
      expect(hold.isIdleWaiting()).toBe(true);
      h.backgroundAuthorityHold = hold;
      h.supersedeBackgroundAuthorityHold = vi.fn((reason: any) => {
        if (hold.onSuperseded(reason).action === 'revoke') h.activeTurnAuthority.clear();
      });
      h.isPromptReady = false; // OSC 7501 `working` while the background shell runs
      h.pendingMessages = [heldBot()];
      h.freshnessInputQueue = takeHead(h);
      await h.flushPending();
      expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
      expect(hold.isBackgroundHeld()).toBe(false);
      expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('re-drives the queue at the visible turn boundary only for a held bot head', async () => {
    const h = harness('claude-code');
    h.flushPending = vi.fn();
    h.backgroundWaitTasks = 1;
    const redrive = loadWorkerFunction<() => void>('redriveVisibleTurnInputAtBoundary', h);
    // A turn still holds authority: background counts alone are no boundary.
    h.pendingMessages = [heldBot()];
    redrive();
    await Promise.resolve();
    expect(h.flushPending).not.toHaveBeenCalled();
    h.activeTurnAuthority.clear();
    h.pendingMessages = [{ turnId: 'om_human', content: 'q', trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' } }];
    redrive();
    await Promise.resolve();
    expect(h.flushPending).not.toHaveBeenCalled();
    h.pendingMessages = [heldBot()];
    redrive();
    await Promise.resolve();
    expect(h.flushPending).toHaveBeenCalledOnce();
  });

  it.each(['owner', 'another member'])('lets the %s past a mixed held bot and schedule prefix', async who => {
    const h = harness('claude-code');
    const [schedule] = h.pendingMessages;
    const human = {
      turnId: 'om_human', content: 'correction',
      trustedCaller: { requestUserOpenId: who === 'owner' ? 'owner' : 'ou_other', requestLarkAppId: 'app', senderType: 'user' as const },
    };
    const bot = heldBot();
    h.isPromptReady = false;
    h.pendingMessages = [bot, schedule, human];
    h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
    await h.flushPending();
    // A schedule in the prefix keeps its principal gate: only the controller passes.
    if (who === 'owner') {
      expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
      expect(h.pendingMessages).toEqual([bot, schedule]);
    } else {
      expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
      expect(h.pendingMessages).toEqual([bot, schedule, human]);
    }
  });

  it('restores the followed reply if the target Codex turn ends during admission', async () => {
    const h = harness('codex');
    h.lastInitConfig.sessionId = 'source';
    const human = h.pendingMessages[1];
    const reply = { ...heldBot(), trustedCaller: { ...peerBot, taskContinuation: {
      appId: 'app', openId: 'owner', sourceSessionId: 'source', sourceTurnId: 'om_source',
    } } };
    h.isPromptReady = false;
    h.pendingMessages = [reply, human];
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flush = h.flushPending();
    await vi.waitFor(() => expect(settle.mock).toHaveBeenCalledOnce());
    expect(h.pendingMessages[0]).toBe(human);
    h.activeTurnAuthority.clear();
    h.isPromptReady = true;
    settle.resolve();
    await flush;
    expect(dequeued).toEqual(['om_bot']);
    expect(h.pendingMessages).toEqual([human]);
  });

  it.each(['before', 'after'])('keeps recovery first and restores the followed reply when the target closes %s recovery drains', async closePhase => {
    const h = harness('codex');
    h.lastInitConfig.sessionId = 'source';
    const human = h.pendingMessages[1];
    const reply = { ...heldBot(), trustedCaller: { ...peerBot, taskContinuation: {
      appId: 'app', openId: 'owner', sourceSessionId: 'source', sourceTurnId: 'om_source',
    } } };
    const recovery = { turnId: 'om_recovery', content: 'recovery', queuedActivationToken: 'recovery-token' };
    h.isPromptReady = false;
    h.pendingMessages = [reply, human];
    h.cliSpawnGeneration = 1;
    h.unconfirmedQueuedActivations = new Map([['recovery-token', { item: recovery, generation: 0 }]]);
    h.queuedActivationReceipts = { has: () => true, isSettled: () => false, cancel: vi.fn() };
    h.authorizedQueuedActivationReplays = new Map();
    const replay = loadWorkerFunction<() => number>('authorizeUnconfirmedQueuedActivationReplay', h);
    const settle = controllableSettle(h);
    const dequeued = recordDequeueBoundary(h);
    const flushing = h.flushPending();
    await settle.entered();
    expect(h.pendingMessages[0]).toBe(human);
    // The authorized restart prepends its own recovery owner and invalidates the
    // in-flight admission generation. Closing the target before OR after this
    // recovery drains must not discard the older turn-bound reorder.
    h.cliSpawnGeneration += 1;
    expect(replay()).toBe(1);
    if (closePhase === 'before') h.activeTurnAuthority.clear();
    h.isPromptReady = true;
    settle.resolve();
    await flushing;
    expect(dequeued).toEqual([]);
    await h.flushPending();
    expect(dequeued).toEqual(['om_recovery']);
    expect(h.pendingMessages.map((item: any) => item.turnId)).toEqual(
      closePhase === 'before' ? ['om_bot', 'human-question'] : ['human-question', 'om_bot'],
    );
    if (closePhase === 'after') h.activeTurnAuthority.clear();
    // The dequeue-only fake performs no CLI write, while flush still begins a
    // synthetic write cycle. Re-arm the real prompt-ready edge for this new drain.
    h.isPromptReady = true;
    await h.flushPending();
    expect(dequeued).toEqual(['om_recovery', 'om_bot']);
    expect(h.pendingMessages).toEqual([human]);
  });

  it.each(['owner', 'other', 'callerless', 'serial', 'durable', 'wrong-app', 'wrong-source', 'wrong-session', 'other-cli', 'other-callerless', 'noncodex-callerless', 'rpc', 'bot-steer', 'union-owner'])(
    'Codex: only the active controller may pass a waiting cross-chat reply (%s)', async scenario => {
      const h = harness(scenario === 'other-cli' || scenario === 'noncodex-callerless' ? 'claude-code' : 'codex');
      h.lastInitConfig.sessionId = 'source';
      if (scenario === 'rpc') {
        h.codexRpcEngine = {};
        h.hybridRpcTurnBlocksAdministrativeInput = () => false;
      }
      h.lastInitConfig.sessionId = 'source';
      const human = h.pendingMessages[1];
      if (scenario === 'other' || scenario === 'other-callerless') human.trustedCaller = { ...human.trustedCaller, requestUserOpenId: 'other' };
      if (scenario === 'union-owner') {
        const activeCaller = { ...human.trustedCaller, requestUserUnionId: 'on_owner' };
        h.activeTurnAuthority.clear();
        h.activeTurnAuthority.reserve({ turnId: 'old-attribution', caller: activeCaller });
        h.activeTurnAuthority.markStarted({ turnId: 'old-attribution', caller: activeCaller });
        // Lark's host-owned caller may attest only union_id. Both active-turn
        // gates accept that principal; the continuation comparison must agree.
        human.trustedCaller = { requestUserUnionId: 'on_owner', requestLarkAppId: 'app', senderType: 'user' as const };
      }
      const reply = {
        ...heldBot(),
        foreignBotInput: scenario === 'serial' ? undefined : true,
        durablePrimaryInbox: scenario === 'durable' ? true : undefined,
        trustedCaller: scenario.endsWith('callerless') ? undefined : {
          ...peerBot, taskContinuation: {
            appId: scenario === 'wrong-app' ? 'other-app' : 'app',
            openId: scenario === 'wrong-source' ? 'other' : 'owner',
            ...(scenario === 'union-owner' ? { unionId: 'on_owner' } : {}),
            sourceSessionId: scenario === 'wrong-session' ? 'other' : 'source', sourceTurnId: 'om_source',
          },
        },
      };
      h.isPromptReady = false;
      if (scenario === 'bot-steer') Object.assign(human, steeredBot());
      h.pendingMessages = [reply, human];
      h.freshnessInputQueue = takeHead(h);
      await h.flushPending();
      const passes = scenario === 'owner' || scenario === 'callerless' || scenario === 'union-owner';
      expect(h.pendingMessages).toEqual(passes ? [reply] : [reply, human]);
      expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledTimes(passes ? 1 : 0);
    });

  it('uses the schedule gate for any prefix holding a schedule and the bot gate for a bot-only prefix', () => {
    const h = harness();
    const [schedule, human] = h.pendingMessages;
    const scheduleGate = vi.fn(() => false);
    const botGate = vi.fn(() => true);
    for (const prefix of [[heldBot(), schedule], [schedule, heldBot()]]) {
      const pending = [...prefix, human];
      expect(promoteInteractiveInputPastSchedules(pending, scheduleGate, botGate)).toBe(false);
      expect(pending).toEqual([...prefix, human]);
    }
    const botsOnly = [heldBot('om_b1'), heldBot('om_b2'), human];
    expect(promoteInteractiveInputPastSchedules(botsOnly, scheduleGate, botGate)).toBe(true);
    expect(botsOnly.map(x => x.turnId)).toEqual(['human-question', 'om_b1', 'om_b2']);
    // Without the bot gate the prefix stays schedule-only (existing callers).
    const legacy = [heldBot(), human];
    expect(promoteInteractiveInputPastSchedules(legacy, () => true)).toBe(false);
    // A group serial bot input or workflow handoff is no held bot input: as on master.
    const serial = [serialGroupBot(), human];
    expect(promoteInteractiveInputPastSchedules(serial, () => true, () => true)).toBe(false);
    // A bot @steer input passes only a bot-only prefix, through the bot gate, and never a schedule.
    const steer = { turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const,
      trustedCaller: { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const } };
    for (const prefix of [[heldBot(), schedule], [schedule, heldBot()], [schedule]]) {
      const pending = [...prefix, steer];
      expect(promoteInteractiveInputPastSchedules(pending, () => true, () => true, true)).toBe(false);
      expect(pending).toEqual([...prefix, steer]);
    }
    const blocked = [heldBot(), steer];
    expect(promoteInteractiveInputPastSchedules(blocked, scheduleGate, () => false, true)).toBe(false);
    const steerPast = [heldBot('om_b1'), steer];
    expect(promoteInteractiveInputPastSchedules(steerPast, scheduleGate, botGate, true)).toBe(true);
    expect(steerPast.map(x => x.turnId)).toEqual(['om_steer', 'om_b1']);
    // Only when the caller lets steered bots join, and only for a bot caller.
    expect(promoteInteractiveInputPastSchedules([heldBot(), steer], scheduleGate, botGate)).toBe(false);
    expect(promoteInteractiveInputPastSchedules([heldBot(), steer], () => true)).toBe(false);
    const { trustedCaller: _caller, ...callerless } = steer;
    expect(promoteInteractiveInputPastSchedules([heldBot(), callerless], scheduleGate, botGate, true)).toBe(false);
  });
});

describe('Antigravity folded background hold with a held bot input', () => {
  function foldedHold(head: Record<string, unknown>, composerIdle = true) {
    const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'om_folded', caller });
    authority.markStarted({ turnId: 'om_folded', caller });
    const scope: Record<string, any> = {
      antigravityFoldedBackgroundHold: { cliSpawnGeneration: 3, turnId: 'om_folded', dispatchAttempt: undefined, webTerminalSubmitGeneration: 7 },
      activeTurnAuthority: authority, cliSpawnGeneration: 3, cliRestartInProgress: false,
      webTerminalSubmitGeneration: 7, currentBotmuxTurnId: 'om_folded', currentBotmuxDispatchAttempt: undefined,
      durableTurnInFlight: false, pendingMessages: [head], pendingRawInputs: [], isFlushing: false,
      cancelAntigravityFoldedReconcilePending: vi.fn(() => { scope.antigravityFoldedBackgroundHold = undefined; }),
      revokePromptReadiness: vi.fn(),
      hasAntigravityFoldedLiveHoldEvidence: () => true,
      backend: {}, backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureAntigravityFooterScreen: () => 'screen', observeAntigravityFooterBackgroundTasks: vi.fn(),
      isAntigravityIdleComposerScreen: () => composerIdle,
      isPromptReady: true, idleDetector: { reset: vi.fn() }, refreshBackgroundWait: vi.fn(), publishScreenStatus: vi.fn(),
    };
    return { scope, retain: loadWorkerFunction<(quiet?: boolean) => boolean>('retainAntigravityFoldedBackgroundHold', scope) };
  }

  const botHead = () => ({ turnId: 'om_bot', content: 'reply', queueAfterActiveTurn: true, foreignBotInput: true,
    trustedCaller: { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' } });

  it('settles the completed turn through the ready path so the held bot input drains', () => {
    const { scope, retain } = foldedHold(botHead());
    expect(retain()).toBe(false);
    expect(scope.cancelAntigravityFoldedReconcilePending).toHaveBeenCalledOnce();
    expect(scope.revokePromptReadiness).toHaveBeenCalledOnce();
  });

  it.each([
    ['a busy composer', { composerIdle: false, authoritative: true }],
    ['non-authoritative screen evidence', { composerIdle: true, authoritative: false }],
  ])('keeps the hold for the next idle edge on %s', (_name, { composerIdle, authoritative }) => {
    const { scope, retain } = foldedHold(botHead(), composerIdle);
    scope.backendScreenEvidenceIsAuthoritativeForMutation = () => authoritative;
    expect(retain(true)).toBe(true);
    expect(scope.cancelAntigravityFoldedReconcilePending).not.toHaveBeenCalled();
    expect(scope.revokePromptReadiness).not.toHaveBeenCalled();
    expect(scope.antigravityFoldedBackgroundHold).toBeDefined();
    // From an idle edge: stay non-ready and re-arm the detector for the next one.
    expect(retain()).toBe(true);
    expect(scope.revokePromptReadiness).toHaveBeenCalledOnce();
    expect(scope.idleDetector.reset).toHaveBeenCalledOnce();
    expect(scope.publishScreenStatus).toHaveBeenCalledWith('working');
  });

  it('keeps dropping the hold without settlement for a type-ahead head', () => {
    const { scope, retain } = foldedHold({ turnId: 'om_human', content: 'q',
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' } });
    expect(retain()).toBe(true);
    expect(scope.cancelAntigravityFoldedReconcilePending).toHaveBeenCalledOnce();
    expect(scope.revokePromptReadiness).not.toHaveBeenCalled();
  });
});


describe('adopt refork initial continuation waits for the actual pane', () => {
  it.each(['codex', 'claude-code'])('does not treat a reserved %s init turn as an idle pane', async cli => {
    const h = harness(cli);
    const trustedCaller = {
      requestUserOpenId: 'ou_reply_bot', requestLarkAppId: 'app', senderType: 'bot' as const,
      taskContinuation: {
        appId: 'app', openId: 'ou_source', sourceSessionId: 'source', sourceTurnId: 'om_source',
      },
    };
    // Adopt init reserves B in the replacement worker even while the external
    // pane is still running A. Authority matches B, but is not readiness proof.
    const item = { content: 'continuation B', turnId: 'om_reply_b', trustedCaller };
    h.activeTurnAuthority.clear();
    expect(h.activeTurnAuthority.reserve({ turnId: item.turnId, caller: trustedCaller })).toBe(true);
    h.lastInitConfig = { cliId: cli, adoptMode: true };
    h.pendingMessages = [item];
    h.isPromptReady = false;
    h.freshnessInputQueue = { takeNormal: vi.fn(() => {
      h.pendingMessages.shift();
      return undefined;
    }) };
    expect(h.activeTurnBlocks(item)).toBe(false);

    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.beginCliWriteCycle).not.toHaveBeenCalled();
    expect(h.pendingMessages).toEqual([item]);

    // The same item remains recoverable and drains once the real pane is idle.
    h.isPromptReady = true;
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([]);
  });
});

describe('scheduled admission at the real worker drain', () => {
  const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  const scheduled = () => ({ turnId, content: 'latest complete envelope', queueAfterActiveTurn: true as const,
    scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId, trigger: 'scheduler' as const } });
  function ready() {
    const h = harness(); h.activeTurnAuthority.clear(); h.pendingMessages = [scheduled()];
    h.send = vi.fn(); h.freshnessInputQueue = { takeNormal: vi.fn(() => { h.pendingMessages.shift(); return undefined; }) };
    return h;
  }

  it.each(['done', 'paused', 'revoked', 'superseded'])('never dequeues a queued schedule when host reports %s', async state => {
    const h = ready(); const task: any = { id: 'a1b2c3d4', lastRunId: 'run-1', enabled: true };
    if (state === 'done') task.untilDone = { status: 'done' };
    if (state === 'paused') { task.enabled = false; task.disabledReason = 'manual'; }
    if (state === 'superseded') task.lastRunId = 'run-2';
    h.requestScheduledInputAdmission = vi.fn(async () => admitScheduledInput(
      { scheduledRun: scheduled().scheduledRun } as any, 'app', turnId, () => state === 'revoked' ? undefined : task));
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages).toEqual([]);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_rejected', turnId }));
  });

  it('rechecks after busy becomes idle and retains ordinary input after a rejected automatic input', async () => {
    const h = ready(); h.isPromptReady = false;
    h.requestScheduledInputAdmission = vi.fn(async () => 'reject');
    await h.flushPending(); expect(h.requestScheduledInputAdmission).not.toHaveBeenCalled();
    const human = { turnId: 'om_human', content: 'continue ordinary work' };
    h.pendingMessages.push(human); h.isPromptReady = true;
    await h.flushPending();
    expect(h.requestScheduledInputAdmission).toHaveBeenCalledOnce();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([]);
  });

  it('does not dequeue while an asynchronous host decision is pending', async () => {
    const h = ready(); const task: any = { id: 'a1b2c3d4', lastRunId: 'run-1', enabled: true };
    let reply!: () => void;
    h.requestScheduledInputAdmission = () => new Promise(resolve => {
      reply = () => resolve(admitScheduledInput({ scheduledRun: scheduled().scheduledRun } as any, 'app', turnId, () => task));
    });
    const flush = h.flushPending(); await Promise.resolve();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    task.enabled = false; task.disabledReason = 'manual'; reply(); await flush;
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
  });

  it.each(['backend', 'generation', 'head', 'web epoch'])('refuses a stale allowed ACK after %s changes during admission', async change => {
    const h = ready(); const original = h.pendingMessages[0];
    h.requestScheduledInputAdmission = vi.fn(async () => {
      if (change === 'backend') h.backend = {};
      if (change === 'generation') h.cliSpawnGeneration = 2;
      if (change === 'head' && h.requestScheduledInputAdmission.mock.calls.length === 1) h.pendingMessages[0] = { ...original, content: 'replacement head' };
      if (change === 'web epoch') h.webTerminalInputGeneration = 1;
      return change === 'head' && h.requestScheduledInputAdmission.mock.calls.length > 1 ? 'retain' : 'allow';
    });
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages).toHaveLength(1);
    expect(h.isPromptReady).toBe(true);
  });

  it('retains the exact head when host authority is unavailable', async () => {
    const h = ready(); h.requestScheduledInputAdmission = async () => 'retain';
    const before = [...h.pendingMessages]; await h.flushPending();
    expect(h.pendingMessages).toEqual(before);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.isPromptReady).toBe(true);
  });

  it('retries a retained admission on a generation-fenced timer without an external ready edge', async () => {
    vi.useFakeTimers();
    try {
      const h = ready();
      h.requestScheduledInputAdmission = vi.fn()
        .mockResolvedValueOnce('retain').mockResolvedValueOnce('allow');
      await h.flushPending();
      expect(h.requestScheduledInputAdmission).toHaveBeenCalledOnce();
      expect(h.pendingMessages).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
      expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
      expect(h.pendingMessages).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  const failedTurnId = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
  const failedAt = Date.parse('2026-05-01T12:09:00Z');
  const nextNoon = Date.parse('2026-05-02T12:00:00Z');
  it.each([
    { name: 'admits the next daily Codex run', cliId: 'codex', previous: failedTurnId, enqueuedAt: nextNoon, admit: true },
    { name: 'holds the pre-failure backlog', cliId: 'codex', previous: failedTurnId, enqueuedAt: failedAt - 1, admit: false },
    { name: 'does not replay the failed turn', cliId: 'codex', previous: turnId, enqueuedAt: nextNoon, admit: false },
    { name: 'preserves the Claude quota hold', cliId: 'claude-code', previous: failedTurnId, enqueuedAt: nextNoon, admit: false },
  ])('after quota exhaustion, $name', async ({ cliId, previous, enqueuedAt, admit }) => {
    vi.useFakeTimers({ now: nextNoon });
    try {
      const h = ready();
      h.lastInitConfig.cliId = cliId;
      h.currentBotmuxTurnId = previous;
      h.lastTurnFailureSurfacedAtMs = failedAt;
      const tick = { ...scheduled(), enqueuedAt };
      h.pendingMessages = [tick];
      const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
      tracker.beginTurn('');
      // The previous turn's retry hint is still in the future when the next tick arrives.
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
        retryLabel: '12:01 PM', retryReady: false });
      tracker.noteTurnCompleted('failed');
      h.usageLimitTracker = tracker;
      h.lastTurnFailureSurfacedTurnId = previous;
      h.lastTurnFailureSurfacedTurnSeq = tracker.currentTurn();
      h.requestScheduledInputAdmission = vi.fn(async () => 'allow');

      await h.flushPending();
      expect(h.requestScheduledInputAdmission).toHaveBeenCalledTimes(admit ? 1 : 0);
      expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledTimes(admit ? 1 : 0);
      expect(h.pendingMessages).toEqual(admit ? [] : [tick]);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a fresh Codex tick admissible after a limited current turn answers and completes', async () => {
    vi.useFakeTimers({ now: nextNoon });
    try {
      const { scope, submitFailureChains } = workerSubmitHarness();
      const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
        retryLabel: '12:01 PM', retryReady: false });
      tracker.noteTurnCompleted('failed');
      const item = { ...scheduled(), enqueuedAt: nextNoon };
      scope.pendingMessages.splice(0, scope.pendingMessages.length, item);
      Object.assign(scope, {
        lastInitConfig: { cliId: 'codex' }, usageLimitTracker: tracker,
        currentBotmuxTurnId: failedTurnId, lastTurnFailureSurfacedAtMs: failedAt,
        lastTurnFailureSurfacedTurnId: failedTurnId, lastTurnFailureSurfacedTurnSeq: tracker.currentTurn(),
        currentCodexObservedPid: () => {}, directSubmitBindingTracker: new DirectSubmitBindingTracker(),
        sessionId: 'sid', kimiActivityObserver: undefined, thinkingTurn: undefined,
        traexQuotaPending: undefined, traexModelAccessSwitchNotice: undefined,
        submitFailureChains, cancelSubmitFailureChainForTerminal: vi.fn(),
        emittedTurnTerminals: new TurnTerminalDeduper(), traexAutoModelController: undefined,
        turnExecutionClock: { settle: () => undefined, forget: vi.fn() },
        releaseActiveTurnAuthority: () => true, scheduleConsumedQueuedTurnAdvance: vi.fn(),
        retireTerminatedQueuedTurn: vi.fn(), terminalReleasesDurableTurn: () => false,
        remoteRunnerRecoveredTurnInFlight: false, sandboxRelayCapability: null,
        completeManagedTurnOriginRevocation: vi.fn(),
        cliAdapter: { reliableTurnTerminal: true, writeInput: vi.fn(async () => ({ submitted: true })) },
      });
      const emitTerminal = loadWorkerFunction<any>('emitTurnTerminal', scope);
      scope.requestScheduledInputAdmission = vi.fn(async () => 'allow');

      // T1 starts limited, then produces an answer and a completed terminal.
      scope.currentBotmuxTurnId = 'om_t1_human';
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 120_000,
        retryLabel: '12:02 PM', retryReady: false });
      tracker.noteTurnCompleted('answered');
      emitTerminal('om_t1_human', 'completed');
      expect(tracker.classify('', 'idle')).toEqual({ status: 'idle' });
      expect(tracker.detectedThisTurn(tracker.currentTurn())).toBe(true);
      expect(tracker.limitActiveThisTurn(tracker.currentTurn())).toBe(false);

      await scope.flushPending();

      // Queue-head and write-edge admission both run; no later beginTurn is needed.
      expect(scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
      expect(scope.pendingMessages).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a fresh Codex tick admissible after the same failed turn retires capture identity', async () => {
    vi.useFakeTimers({ now: nextNoon });
    try {
      const { scope } = workerSubmitHarness();
      const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
        retryLabel: '12:01 PM', retryReady: false });
      tracker.noteTurnCompleted('failed');
      const item = { ...scheduled(), enqueuedAt: nextNoon };
      const humanFailedTurn = 'om_t0_human';
      scope.pendingMessages.splice(0, scope.pendingMessages.length, item);
      Object.assign(scope, {
        lastInitConfig: { cliId: 'codex' }, usageLimitTracker: tracker,
        currentBotmuxTurnId: humanFailedTurn, lastTurnFailureSurfacedAtMs: failedAt,
        lastTurnFailureSurfacedTurnId: humanFailedTurn, lastTurnFailureSurfacedTurnSeq: tracker.currentTurn(),
        currentCodexObservedPid: () => {}, currentBotmuxLinkRefMode: undefined,
        currentVcMeetingImTurnOrigin: undefined, currentTurnSteerPromoted: false,
        turnExecutionClock: { forget: vi.fn() }, releaseActiveTurnAuthority: vi.fn(),
        markTurnRetired: vi.fn((id: string) => scope.retiredTurnIds.add(id)),
        writeCliPidMarker: vi.fn(), traexNativeContinuation: { noteBotmuxTurnRetired: vi.fn() },
        captureIdentityAnnounced: false, captureRevision: 0,
        cliAdapter: { reliableTurnTerminal: true, writeInput: vi.fn(async () => ({ submitted: true })) },
      });
      scope.setCaptureIdentity = loadWorkerFunction('setCaptureIdentity', scope);
      const retire = loadWorkerFunction<any>('retireStructuredTurnAttribution', scope);
      scope.requestScheduledInputAdmission = vi.fn(async () => 'allow');

      // Real post-terminal retirement clears capture without opening a new turn.
      retire([{ turnId: humanFailedTurn }]);
      expect(scope.currentBotmuxTurnId).toBeUndefined();
      expect(tracker.currentTurn()).toBe(1);
      expect(tracker.limitActiveThisTurn(1)).toBe(true);

      await scope.flushPending();

      expect(scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
      expect(scope.pendingMessages).toEqual([]);
      expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { terminalStatus: 'completed', mapped: false }, { terminalStatus: 'completed', mapped: true },
    { terminalStatus: 'failed', mapped: false }, { terminalStatus: 'failed', mapped: true },
  ] as const)('a late predecessor $terminalStatus answer cannot clear the current limited turn (mapped=$mapped)', async ({ terminalStatus, mapped }) => {
    const tick = { ...scheduled(), enqueuedAt: nextNoon };
    const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
    const t0Seq = tracker.beginTurn('');
    const queue = new CodexBridgeQueue();
    queue.mark('om_t0', 'older question', failedAt);
    queue.ingest([
      { uuid: 'u-t0', kind: 'user', text: 'older question', timestampMs: failedAt + 1 },
      { uuid: 'a-t0', kind: 'assistant_final', text: '', timestampMs: failedAt + 2,
        terminalStatus, ...(terminalStatus === 'failed' ? { terminalErrorCode: 'provider_failed' } : {}) },
    ]);
    const { scope } = workerSubmitHarness();
    scope.usageLimitTracker = tracker;
    if (mapped) {
      const marked = queue.peek().find(turn => turn.turnId === 'om_t0');
      loadWorkerFunction<any>('rememberBridgeTurnUsageSeq', scope)(marked);
    }
    const t1Seq = tracker.beginTurn('');
    tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 120_000,
      retryLabel: '12:02 PM', retryReady: false });
    scope.pendingMessages.splice(0, scope.pendingMessages.length, tick);
    Object.assign(scope, {
      sessionId: 'sid', universalOutputHandoff: false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: queue,
      checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false, armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false },
      isExistingAppServerSharedBridge: () => false, readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false, structuredBridgeIs: () => false,
      structuredFallbackKind: () => 'none', replyDeliveryMode: () => 'explicit', bridgeTurnOutcome,
      notifyExplicitRepliesObserved: vi.fn(), attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [], usageLimitTracker: tracker,
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(), emitTurnTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(), send: vi.fn(), log: vi.fn(),
      currentBotmuxTurnId: 'om_t1', lastTurnFailureSurfacedAtMs: failedAt,
      lastTurnFailureSurfacedTurnId: 'om_t0', lastTurnFailureSurfacedTurnSeq: t0Seq,
      currentCodexObservedPid: () => {}, codexBridgeFallbackActive: () => false,
      cliAdapter: { reliableTurnTerminal: true, writeInput: vi.fn(async () => ({ submitted: true })) },
    });
    scope.requestScheduledInputAdmission = vi.fn(async () => 'allow');

    loadWorkerFunction('emitReadyCodexTurns', scope)();

    expect(tracker.detectedThisTurn(t1Seq)).toBe(true);
    expect(tracker.limitActiveThisTurn(t1Seq)).toBe(true);
    await scope.flushPending();
    expect(scope.requestScheduledInputAdmission).not.toHaveBeenCalled();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.pendingMessages).toEqual([tick]);
  });

  it.each([false, true])('binds a local answer to its captured tracker seq (successor limited=%s)', successorLimited => {
    const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
    const localSeq = tracker.beginTurn('');
    tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
      retryLabel: '12:01 PM', retryReady: false });
    const localTurn = { turnId: 'codex-local-u0', dispatchAttempt: undefined };
    const scope: Record<string, any> = {
      usageLimitTracker: tracker, currentBotmuxTurnId: 'om_previous', currentBotmuxDispatchAttempt: undefined,
    };
    const remember = loadWorkerFunction<any>('rememberBridgeTurnUsageSeq', scope);
    const complete = loadWorkerFunction<any>('noteBridgeTurnCompleted', scope);
    remember(localTurn);
    if (successorLimited) {
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 120_000,
        retryLabel: '12:02 PM', retryReady: false });
    }

    complete(localTurn, 'answered');

    expect(tracker.limitActiveThisTurn(successorLimited ? localSeq + 1 : localSeq)).toBe(successorLimited);
  });

  it('lets an authorized human past a fresh Codex tick before that tick requests admission', async () => {
    vi.useFakeTimers({ now: nextNoon });
    try {
      const h = ready();
      const tick = { ...scheduled(), enqueuedAt: nextNoon };
      const human = { turnId: 'om_human', content: 'urgent question', trustedCaller: {
        requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const,
      } };
      h.pendingMessages = [tick, human];
      h.currentBotmuxTurnId = failedTurnId;
      h.lastTurnFailureSurfacedAtMs = failedAt;
      const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
        retryLabel: '12:01 PM', retryReady: false });
      tracker.noteTurnCompleted('failed');
      h.usageLimitTracker = tracker;
      h.lastTurnFailureSurfacedTurnId = failedTurnId;
      h.lastTurnFailureSurfacedTurnSeq = tracker.currentTurn();
      h.requestScheduledInputAdmission = vi.fn(async () => 'allow');
      const dequeued: string[] = [];
      h.freshnessInputQueue = { takeNormal: vi.fn(() => {
        const item = h.pendingMessages.shift();
        if (item) dequeued.push(item.turnId);
        return undefined;
      }) };

      await h.flushPending();

      expect(dequeued).toEqual(['om_human']);
      expect(h.pendingMessages).toEqual([tick]);
      expect(h.requestScheduledInputAdmission).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['allow', 'reject'] as const)('rechecks an %s admission after another limited turn opens during the await', async decision => {
    vi.useFakeTimers({ now: nextNoon });
    try {
      const h = ready();
      const tick = { ...scheduled(), enqueuedAt: nextNoon };
      h.pendingMessages = [tick];
      h.currentBotmuxTurnId = failedTurnId;
      h.lastTurnFailureSurfacedAtMs = failedAt;
      const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
        retryLabel: '12:01 PM', retryReady: false });
      tracker.noteTurnCompleted('failed');
      h.usageLimitTracker = tracker;
      h.lastTurnFailureSurfacedTurnId = failedTurnId;
      h.lastTurnFailureSurfacedTurnSeq = tracker.currentTurn();
      h.requestScheduledInputAdmission = vi.fn(async () => {
        h.currentBotmuxTurnId = 'om_t1_human';
        tracker.beginTurn('');
        tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 120_000,
          retryLabel: '12:02 PM', retryReady: false });
        return decision;
      });

      await h.flushPending();

      expect(h.requestScheduledInputAdmission).toHaveBeenCalledOnce();
      expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
      expect(h.pendingMessages).toEqual(decision === 'allow' ? [tick] : []);
      if (decision === 'reject') {
        expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_rejected', turnId }));
      }
    } finally { vi.useRealTimers(); }
  });

  it('does not drain an automatic backlog while a confirmed quota limit remains active', async () => {
    const h = ready(); h.usageLimitTracker = { currentTurn: () => 4, detectedThisTurn: () => true };
    h.requestScheduledInputAdmission = vi.fn(async () => 'allow');
    for (let n = 0; n < 3; n++) { h.isPromptReady = true; await h.flushPending(); }
    expect(h.requestScheduledInputAdmission).not.toHaveBeenCalled();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages).toHaveLength(1);
    h.pendingMessages[0].scheduledRun.trigger = 'dashboard';
    await h.flushPending(); expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
  });

  it.each([true, false])('lets an authorized human past the quota-held automatic head (typeAhead=%s)', async supportsTypeAhead => {
    const h = ready();
    const human = { turnId: 'om_human', content: 'urgent question', trustedCaller: {
      requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const,
    } };
    h.pendingMessages.push(human);
    h.usageLimitTracker = { currentTurn: () => 4, detectedThisTurn: () => true };
    h.runtimePtyInputPolicy = () => ({ supportsTypeAhead, allowBackToBackWrites: true });
    h.requestScheduledInputAdmission = vi.fn(async () => 'allow');
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual([turnId]);
    expect(h.requestScheduledInputAdmission).not.toHaveBeenCalled();
  });

  it.each(['jwt-new', null] as const)('does not revive an older Mojo credential by promoting a human past a hint (%s)', async humanJwt => {
    const h = ready();
    const hint = {
      turnId: 'board:app:hint-173-1', content: 'older hint', mojoLivePatch: { jwt: 'jwt-old' },
    };
    const human = {
      turnId: 'om_human_new', content: 'newer human', mojoLivePatch: { jwt: humanJwt },
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const },
    };
    h.pendingMessages = [{ ...h.pendingMessages[0], mojoLivePatch: { jwt: 'jwt-schedule-old' } }, hint, human];
    const written: string[] = [];
    const appliedJwt: Array<string | null> = [];
    installRealQueueWriteDrain(h, written);
    h.parseScheduledTurnId = parseScheduledTurnId;
    h.effectiveBackendType = 'mojo';
    h.backend = {
      write: vi.fn(() => true),
      applyLivePatch: (patch: { jwt: string | null }) => appliedJwt.push(patch.jwt),
      submitTurn: async (input: { content: string }) => {
        written.push(input.content);
        return { submitted: true };
      },
    };
    h.usageLimitTracker = { currentTurn: () => 4, beginTurn: () => 4, detectedThisTurn: () => true };
    h.normalizeMojoLivePatch = normalizeMojoLivePatch;
    h.pushMojoLivePatchToBackend = loadWorkerFunction('pushMojoLivePatchToBackend', h);
    h.applyMojoLivePatch = loadWorkerFunction('applyMojoLivePatch', h);
    h.retireScheduledTaskItem = loadWorkerFunction('retireScheduledTaskItem', h);

    await h.flushPending();
    expect(written).toEqual([]);
    expect(appliedJwt).toEqual([]);
    expect(h.pendingMessages.map((item: any) => item.turnId)).toEqual([turnId, hint.turnId, human.turnId]);

    // A human cancels the blocked schedule. The retained hint must still precede
    // the newer turn, including when that newer turn clears the credential.
    h.retireScheduledTaskItem('a1b2c3d4', h.cliSubmissionInFlight);
    await h.flushPending();
    expect(written).toEqual([hint.content, human.content]);
    expect(appliedJwt).toEqual(['jwt-old', humanJwt]);
  });

  it.each([
    ['ownerless automatic input without a serial marker', 'tmux', false],
    ['idle remote-runner', 'remote-runner', true],
  ])('lets an authorized human past a quota-held %s', async (_name, backendType, serial) => {
    const h = ready();
    if (!serial) delete h.pendingMessages[0].queueAfterActiveTurn;
    h.effectiveBackendType = backendType;
    h.pendingMessages.push({ turnId: 'om_human', content: 'urgent question', trustedCaller: {
      requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const,
    } });
    h.usageLimitTracker = { currentTurn: () => 4, detectedThisTurn: () => true };
    h.runtimePtyInputPolicy = () => ({ supportsTypeAhead: false, allowBackToBackWrites: true });
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual([turnId]);
  });

  it('STOP clears the associated automatic backlog while ordinary, manual and other-task inputs stay usable', async () => {
    const h = ready(); h.currentBotmuxTurnId = turnId;
    const manual = { ...scheduled(), turnId: 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc',
      scheduledRun: { ...scheduled().scheduledRun, turnId: 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc', trigger: 'dashboard' } };
    const other = { ...scheduled(), turnId: 'schedule:bbbbbbbb:12345678-1234-1234-1234-123456789abc',
      scheduledRun: { ...scheduled().scheduledRun, taskId: 'bbbbbbbb', turnId: 'schedule:bbbbbbbb:12345678-1234-1234-1234-123456789abc' } };
    const human = { turnId: 'om_human', content: 'ordinary' };
    const unknownManual = { ...scheduled(), turnId: 'schedule:a1b2c3d4:bbbbbbbb-1234-1234-1234-123456789abc',
      scheduledRun: { ...scheduled().scheduledRun, turnId: 'schedule:a1b2c3d4:bbbbbbbb-1234-1234-1234-123456789abc', trigger: undefined } };
    h.pendingMessages.push(human, manual, other, unknownManual);
    h.effectiveBackendType = 'remote-runner'; // exits after the real stop queue cleanup; never drives a real terminal
    await loadWorkerFunction<any>('handleTermAction', h)('ctrlc');
    expect(h.pendingMessages).toEqual([human, manual, other, unknownManual]);
    h.effectiveBackendType = 'tmux'; h.isPromptReady = true;
    await h.flushPending(); expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages).toEqual([manual, other, unknownManual]);
  });

  it('STOP discards ordinary recovery but preserves an independent dashboard manual run', async () => {
    const h = ready(); h.currentBotmuxTurnId = turnId;
    const recoveryTurn = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
    const recovery = { ...scheduled(), turnId: recoveryTurn,
      scheduledRun: { ...scheduled().scheduledRun, turnId: recoveryTurn, trigger: 'dashboard' as const, recoveryOfTurnId: turnId } };
    const manualTurn = 'schedule:a1b2c3d4:bbbbbbbb-1234-1234-1234-123456789abc';
    const manual = { ...scheduled(), turnId: manualTurn,
      scheduledRun: { ...scheduled().scheduledRun, turnId: manualTurn, trigger: 'dashboard' as const } };
    h.pendingMessages.push(recovery, manual);
    h.effectiveBackendType = 'remote-runner';
    await loadWorkerFunction<any>('handleTermAction', h)('ctrlc');
    expect(h.pendingMessages).toEqual([manual]);
  });

  it('STOP during a human turn preserves every scheduled task backlog', async () => {
    const h = ready(); h.currentBotmuxTurnId = 'om_active_human';
    const other = { ...scheduled(), turnId: 'schedule:bbbbbbbb:12345678-1234-1234-1234-123456789abc',
      scheduledRun: { ...scheduled().scheduledRun, taskId: 'bbbbbbbb', turnId: 'schedule:bbbbbbbb:12345678-1234-1234-1234-123456789abc' } };
    const human = { turnId: 'om_next_human', content: 'ordinary' };
    h.pendingMessages.push(other, human);
    const before = [...h.pendingMessages];
    h.effectiveBackendType = 'remote-runner';
    await loadWorkerFunction<any>('handleTermAction', h)('ctrlc');
    expect(h.pendingMessages).toEqual(before);
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_rejected' }));
  });

  it('times out an authenticated IPC admission without releasing the head', async () => {
    vi.useFakeTimers();
    try {
      const h = ready(); const request = loadWorkerFunction<any>('requestScheduledInputAdmission', h)(h.pendingMessages[0]);
      expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'admit_scheduled_input', turnId }));
      await vi.advanceTimersByTimeAsync(5_000); expect(await request).toBe('retain');
    } finally { vi.useRealTimers(); }
  });
});


it('checks host schedule authority before an adopted pane opens or writes the turn', async () => {
  const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  const backend = { write: vi.fn() };
  const scope = { backend, cliAdapter: {}, rememberTurnLinkRefMode: () => {},
    captureAdoptWriteFence: () => ({ backend }), adoptWriteFenceIsCurrent: () => true,
    requestScheduledInputAdmission: vi.fn(async () => 'reject'), send: vi.fn(),
    renderer: { markNewTurn: vi.fn() },
  };
  const result = await loadWorkerFunction<any>('writeAdoptMessage', scope)('scheduled prompt', turnId,
    undefined, undefined, undefined, undefined, undefined, undefined, true);
  expect(result).toBe('admission-rejected');
  expect(backend.write).not.toHaveBeenCalled();
  expect(scope.renderer.markNewTurn).not.toHaveBeenCalled();
});

describe('adopt admission rejection queue release', () => {
  it.each([
    ['admission-rejected', 2, 0],
    ['refused-before-write', 1, 1],
  ])('re-drives ready peers only for %s', async (outcome, expectedCalls, remaining) => {
    const h = harness(); h.activeTurnAuthority.clear();
    h.lastInitConfig = { cliId: 'codex', adoptMode: true };
    const rejected = { turnId: 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc', content: 'scheduled' };
    const human = { turnId: 'om_adopt_human', content: 'next' };
    h.pendingMessages = []; h.pendingAdoptMessages = [rejected, human];
    h.hasPendingInputForFlush = () => h.pendingAdoptMessages.length > 0;
    h.runAdoptMessageForCapturedGeneration = vi.fn(async () => outcome);
    await h.flushPending();
    await Promise.resolve(); await Promise.resolve();
    expect(h.runAdoptMessageForCapturedGeneration).toHaveBeenCalledTimes(expectedCalls);
    expect(h.pendingAdoptMessages).toHaveLength(remaining);
  });
});

describe('adopt scheduled queue recovery', () => {
  const adoptTurn = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  const automatic = () => ({ turnId: adoptTurn, content: 'automatic',
    scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId: adoptTurn, trigger: 'scheduler' as const } });

  it.each(['logical-turn', 'tracker-turn', 'logical-and-tracker-turn'] as const)(
    'does not reuse T0 failure freshness after %s changes without a terminal', async changed => {
    const failedAt = Date.parse('2026-05-01T12:09:00Z');
    const nextNoon = Date.parse('2026-05-02T12:00:00Z');
    const failedTurn = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
    const currentHumanTurn = 'om_t1_human';
    const tick = { ...automatic(), enqueuedAt: nextNoon };
    const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
    tracker.beginTurn('');
    tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
      retryLabel: '12:01 PM', retryReady: false });
    tracker.noteTurnCompleted('failed');
    const failedTurnSeq = tracker.currentTurn();
    if (changed !== 'logical-turn') {
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 120_000,
        retryLabel: '12:02 PM', retryReady: false });
    }
    const backend = { write: vi.fn() };
    const scope: Record<string, any> = {
      backend, cliAdapter: {}, lastInitConfig: { cliId: 'codex', adoptMode: true },
      currentBotmuxTurnId: currentHumanTurn, lastTurnFailureSurfacedAtMs: failedAt,
      lastTurnFailureSurfacedTurnId: changed === 'logical-turn' ? failedTurn : currentHumanTurn,
      lastTurnFailureSurfacedTurnSeq: changed === 'logical-turn' ? tracker.currentTurn() : failedTurnSeq,
      usageLimitTracker: tracker,
      rememberTurnLinkRefMode: () => {}, captureAdoptWriteFence: () => ({ backend }),
      adoptWriteFenceIsCurrent: () => true, send: vi.fn(), renderer: { markNewTurn: vi.fn() },
      requestScheduledInputAdmission: vi.fn(async () => 'reject'),
    };
    const write = loadWorkerFunction<any>('writeAdoptMessage', scope);

    const result = await write(tick.content, tick.turnId, undefined, undefined, undefined, undefined,
      undefined, undefined, true, tick.scheduledRun, tick);

    expect(result).toBe('stale-before-write');
    expect(scope.requestScheduledInputAdmission).not.toHaveBeenCalled();
    expect(backend.write).not.toHaveBeenCalled();
  });

  it.each([1, 2])('rechecks a fresh tick after adopt admission call %s when another limited turn opens during the await', async failingCall => {
    const failedAt = Date.parse('2026-05-01T12:09:00Z');
    const nextNoon = Date.parse('2026-05-02T12:00:00Z');
    const failedTurn = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
    const tick = { ...automatic(), enqueuedAt: nextNoon };
    const { scope } = workerSubmitHarness();
    const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
    tracker.beginTurn('');
    tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 60_000,
      retryLabel: '12:01 PM', retryReady: false });
    tracker.noteTurnCompleted('failed');
    Object.assign(scope, {
      lastInitConfig: { cliId: 'codex', adoptMode: true }, usageLimitTracker: tracker,
      currentBotmuxTurnId: failedTurn, lastTurnFailureSurfacedAtMs: failedAt,
      lastTurnFailureSurfacedTurnId: failedTurn, lastTurnFailureSurfacedTurnSeq: tracker.currentTurn(),
      rememberTurnLinkRefMode: vi.fn(), captureAdoptWriteFence: () => ({ backend: scope.backend }),
      adoptWriteFenceIsCurrent: () => true, renderer: { markNewTurn: vi.fn() },
      markTurnRetired: vi.fn(), supersedeBackgroundAuthorityHold: vi.fn(),
      adoptComposerConflict: () => undefined, codexBridgeFallbackActive: () => false,
      isStructuredBridgeAdoptInputCli: () => true,
      cliAdapter: { writeInput: vi.fn(async () => ({ submitted: true })) },
    });
    let admissionCalls = 0;
    scope.requestScheduledInputAdmission = vi.fn(async () => {
      admissionCalls++;
      if (admissionCalls !== failingCall) return 'allow';
      // T1 starts and is limited while T0's fresh tick is awaiting admission.
      scope.currentBotmuxTurnId = 'om_t1_human';
      tracker.beginTurn('');
      tracker.noteStructuredLimit({ limited: true, kind: 'usage', retryAtMs: nextNoon + 120_000,
        retryLabel: '12:02 PM', retryReady: false });
      return 'allow';
    });
    const write = loadWorkerFunction<any>('writeAdoptMessage', scope);

    const result = await write(tick.content, tick.turnId, undefined, undefined, undefined, undefined,
      undefined, undefined, true, tick.scheduledRun, tick);

    expect(result).toBe('stale-before-write');
    expect(scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(failingCall);
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(scope.renderer.markNewTurn).not.toHaveBeenCalled();
  });

  it('lets an authorized human past a quota-held automatic adopt head', async () => {
    const h = harness(); h.activeTurnAuthority.clear();
    h.lastInitConfig = { cliId: 'codex', adoptMode: true };
    const tick = automatic(); const human = { turnId: 'om_adopt_human', content: 'urgent', trustedCaller: {
      requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const,
    } };
    h.pendingMessages = []; h.pendingAdoptMessages = [tick, human];
    h.hasPendingInputForFlush = () => h.pendingAdoptMessages.length > 0;
    h.usageLimitTracker = { currentTurn: () => 4, detectedThisTurn: () => true };
    h.runAdoptMessageForCapturedGeneration = vi.fn(async (item: any, requeue: () => void) => {
      if (item === human) return 'completed';
      requeue();
      return 'stale-before-write';
    });
    await h.flushPending(); await Promise.resolve(); await Promise.resolve();
    expect(h.runAdoptMessageForCapturedGeneration.mock.calls[0][0]).toBe(human);
    expect(h.pendingAdoptMessages).toEqual([tick]);
  });

  it('retries a retained adopt admission against the original queue item', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(); h.activeTurnAuthority.clear();
      const tick = automatic();
      h.send = vi.fn();
      h.pendingMessages = []; h.pendingAdoptMessages = [tick];
      h.lastInitConfig = { cliId: 'codex', adoptMode: true };
      h.hasPendingInputForFlush = () => h.pendingAdoptMessages.length > 0;
      h.rememberTurnLinkRefMode = () => {};
      h.captureAdoptWriteFence = () => ({ backend: h.backend });
      h.adoptWriteFenceIsCurrent = () => true;
      h.runAdoptQueuedWriteSequence = runAdoptQueuedWriteSequence;
      h.adoptWriteQueue = new AsyncSerialQueue();
      h.writeAdoptMessage = loadWorkerFunction('writeAdoptMessage', h);
      h.runAdoptMessageForCapturedGeneration = loadWorkerFunction('runAdoptMessageForCapturedGeneration', h);
      h.requestScheduledInputAdmission = vi.fn()
        .mockResolvedValueOnce('retain').mockResolvedValueOnce('reject');
      await h.flushPending();
      expect(h.pendingAdoptMessages).toEqual([tick]);
      expect(h.requestScheduledInputAdmission).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve(); await Promise.resolve();
      expect(h.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
      expect(h.pendingAdoptMessages).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

describe('schedule admission after terminal write mutex', () => {
  it.each(['pause', 'unavailable', 'stop', 'generation'])('refuses a write after an earlier ACK when %s intervenes during mutex wait', async state => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const item = { turnId, content: 'queued schedule', queueAfterActiveTurn: true as const,
      scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId, trigger: 'scheduler' as const } };
    const task: any = { id: 'a1b2c3d4', enabled: true, lastRunId: 'run-1' };
    let release!: () => void; let current = true;
    const prepare = vi.fn(); const write = vi.fn(async () => ({ submitted: true })); const held: string[] = [];
    const backend = { captureAmbiguousSubmissionFence: () => 1 };
    const scope: any = { backend, cliSubmissionInFlight: { item, scheduledWritePending: true },
      requestScheduledInputAdmission: vi.fn(async () => state === 'unavailable' && !task.enabled ? 'retain'
        : admitScheduledInput({ scheduledRun: item.scheduledRun } as any, 'app', turnId, () => task)),
      ambiguousSubmissionWriteTail: new Promise<void>(resolve => { release = resolve; }),
      webTerminalInputWireDirty: () => false,
      captureAmbiguousSubmissionFence: () => 1,
      confirmAmbiguousSubmissionAfterSuccess: () => undefined,
      cancelAmbiguousSubmissionAfterFailure: vi.fn(() => undefined),
      AmbiguousSubmissionBlockedError: class extends Error {},
      rewrapSubmissionFailure: (err: Error, recovery: unknown, started: boolean) => ({ message: err.message, recoveryFailureReason: recovery, submissionStarted: started }),
      SubmissionWriteError: class extends Error {},
    };
    const gate = loadWorkerFunction<any>('runScheduledCliInputWrite', scope);
    const transaction = loadWorkerFunction<any>('runAmbiguousSubmissionTransaction', scope);
    expect(await scope.requestScheduledInputAdmission(item)).toBe('allow');
    const pending = transaction(backend, () => gate(item, () => current, prepare, write, (decision: string) => held.push(decision)));
    const caught = pending.catch((error: Error) => error);
    await Promise.resolve(); expect(write).not.toHaveBeenCalled();
    if (state === 'generation') current = false;
    else if (state === 'stop') scope.cliSubmissionInFlight.scheduledWriteCancelled = true;
    else { task.enabled = false; task.disabledReason = 'manual'; }
    release(); await caught;
    expect(scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
    expect(prepare).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    expect(held).toEqual([state === 'unavailable' || state === 'generation' ? 'retain' : 'reject']);
    expect(scope.cancelAmbiguousSubmissionAfterFailure).toHaveBeenCalledOnce();
  });
});

it.each(['structured', 'raw'])('leaves %s adopted authority untouched after a late pause refusal and starts the next resumed schedule normally', async transport => {
  const taskId = 'a1b2c3d4';
  const turn = (suffix: string) => `schedule:${taskId}:${suffix}-1234-1234-1234-123456789abc`;
  const firstTurn = turn('12345678'); const nextTurn = turn('aaaaaaaa');
  const caller = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'app', senderType: 'user' as const,
    source: 'schedule_creator' as const, taskId };
  const task: any = { id: taskId, enabled: true, lastRunId: 'run-1' };
  let release!: () => void;
  const authority = new ActiveTurnAuthority();
  const writeInput = vi.fn(async () => ({ submitted: true }));
  const backend = { captureAmbiguousSubmissionFence: () => 1, sendText: vi.fn(), sendSpecialKeys: vi.fn() };
  const calls: any[] = [];
  const scope: any = {
    backend, lastInitConfig: { cliId: 'codex', adoptMode: true }, cliAdapter: { writeInput },
    activeTurnAuthority: authority, crossPrincipalIsolationOn: () => true,
    rememberTurnLinkRefMode: () => {}, captureAdoptWriteFence: () => ({ backend }), adoptWriteFenceIsCurrent: () => true,
    requestScheduledInputAdmission: vi.fn(async (item: any) => admitScheduledInput({
      scheduledRun: { taskId, runId: task.lastRunId, turnId: item.turnId, trigger: 'scheduler' },
    } as any, 'app', item.turnId, () => task)),
    renderer: { markNewTurn: vi.fn() }, writeCliPidMarker: vi.fn(), publishSandboxRelayCapability: vi.fn(),
    markTurnRetired: vi.fn(), supersedeBackgroundAuthorityHold: vi.fn(), markTurnExecutionStart: vi.fn(),
    beginCliWriteCycle: vi.fn(), adoptComposerConflict: () => undefined, codexBridgeFallbackActive: () => false,
    isStructuredBridgeAdoptInputCli: () => transport === 'structured', adapterInputHandle: () => backend,
    settleVerifiableSubmissionForJournal: () => true,
    redriveRejectedStructuredReady: vi.fn(), send: (msg: any) => calls.push(msg), log: vi.fn(),
    ambiguousSubmissionWriteTail: new Promise<void>(resolve => { release = resolve; }),
    webTerminalInputWireDirty: () => false, captureAmbiguousSubmissionFence: () => 1,
    confirmAmbiguousSubmissionAfterSuccess: () => undefined, cancelAmbiguousSubmissionAfterFailure: () => undefined,
    AmbiguousSubmissionBlockedError: class extends Error {},
    rewrapSubmissionFailure: (err: Error, recovery: unknown, started: boolean) => ({ message: err.message, recoveryFailureReason: recovery, submissionStarted: started }),
    SubmissionWriteError: class extends Error {},
  };
  scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
  scope.markActiveTurnStarted = loadWorkerFunction('markActiveTurnStarted', scope);
  scope.setCaptureIdentity = loadWorkerFunction('setCaptureIdentity', scope);
  scope.runAmbiguousSubmissionTransaction = loadWorkerFunction('runAmbiguousSubmissionTransaction', scope);
  const write = loadWorkerFunction<any>('writeAdoptMessage', scope);
  const pending = write('first scheduled envelope', firstTurn, undefined, undefined, undefined, caller,
    undefined, undefined, true, { taskId, runId: 'run-1', turnId: firstTurn, trigger: 'scheduler' });
  await Promise.resolve(); await Promise.resolve();
  expect(scope.requestScheduledInputAdmission).toHaveBeenCalledOnce();
  expect(authority.snapshot()).toBeUndefined();
  expect(scope.currentBotmuxTurnId).toBeUndefined();
  expect(scope.renderer.markNewTurn).not.toHaveBeenCalled();
  task.enabled = false; task.disabledReason = 'manual'; release();
  expect(await pending).toBe('admission-rejected');
  expect(writeInput).not.toHaveBeenCalled();
  expect(backend.sendText).not.toHaveBeenCalled(); expect(backend.sendSpecialKeys).not.toHaveBeenCalled();
  expect(authority.snapshot()).toBeUndefined();
  expect(scope.currentBotmuxTurnId).toBeUndefined();
  expect(calls.filter(msg => msg.type === 'capture_identity')).toEqual([]);
  expect(scope.usageLimitTracker.currentTurn()).toBe(0);
  expect(scope.writeCliPidMarker).not.toHaveBeenCalled();
  expect(scope.publishSandboxRelayCapability).not.toHaveBeenCalled();

  task.enabled = true; task.disabledReason = undefined; task.lastRunId = 'run-2';
  expect(await write('resumed scheduled envelope', nextTurn, undefined, undefined, undefined, caller,
    undefined, undefined, true, { taskId, runId: 'run-2', turnId: nextTurn, trigger: 'scheduler' })).toBe('completed');
  if (transport === 'structured') expect(writeInput).toHaveBeenCalledExactlyOnceWith(backend, 'resumed scheduled envelope', undefined);
  else {
    expect(backend.sendText).toHaveBeenCalledExactlyOnceWith('resumed scheduled envelope');
    expect(backend.sendSpecialKeys).toHaveBeenCalledExactlyOnceWith('Enter');
  }
  expect(authority.snapshot()).toMatchObject({ turnId: nextTurn, started: true });
  expect(scope.currentBotmuxTurnId).toBe(nextTurn);
  expect(scope.usageLimitTracker.currentTurn()).toBe(1);
});

describe('promotePendingHumanInterruption steeredBot fail-closed (#5269)', () => {
  it('keeps FIFO when no activeTurnAuthority, !isPromptReady, and no visibleTurnClosed evidence', () => {
    const h = harness('claude');
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    const heldBot = {
      turnId: 'om_held_bot', content: 'held bot', foreignBotInput: true as const,
      queueAfterActiveTurn: true as const, trustedCaller: peerBot,
    };
    const steeredBot = {
      turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
    };
    h.pendingMessages = [heldBot, steeredBot];
    expect(h.promotePendingHumanInterruption()).toBe(false);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_held_bot', 'om_steer']);
  });

  it('still allows steeredBot past heldBot when activeTurnAuthority is live', () => {
    const h = harness('claude');
    h.isPromptReady = false;
    const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    const heldBot = {
      turnId: 'om_held_bot', content: 'held bot', foreignBotInput: true as const,
      queueAfterActiveTurn: true as const, trustedCaller: peerBot,
    };
    const steeredBot = {
      turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
    };
    h.pendingMessages = [heldBot, steeredBot];
    expect(h.promotePendingHumanInterruption()).toBe(true);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_steer', 'om_held_bot']);
  });

  it('does not select the @steer at the flush dequeue seam without turn evidence, then drains FIFO on ready', async () => {
    const h = harness('claude');
    h.activeTurnAuthority.clear();
    h.isPromptReady = false;
    const peerBot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    const heldBot = {
      turnId: 'om_held_bot', content: 'held bot', foreignBotInput: true as const,
      queueAfterActiveTurn: true as const, trustedCaller: peerBot,
    };
    const steeredBot = {
      turnId: 'om_steer', content: 'stop now', steeredBotInput: true as const, trustedCaller: peerBot,
    };
    h.pendingMessages = [heldBot, steeredBot];
    // Record selection at the real dequeue seam and stop the drain (no CLI write).
    const dequeued: string[] = [];
    h.freshnessInputQueue = {
      takeNormal: vi.fn(() => {
        const item = h.pendingMessages.shift();
        if (item) dequeued.push(item.turnId);
        return undefined;
      }),
    };
    await h.flushPending();
    expect(dequeued).toEqual([]);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_held_bot', 'om_steer']);

    // The boundary arrives via prompt-ready: the earlier held bot is selected first,
    // so the queue is not permanently stalled behind the evidence-less window.
    h.isPromptReady = true;
    await h.flushPending();
    expect(dequeued).toEqual(['om_held_bot']);
    expect(h.pendingMessages.map((x: any) => x.turnId)).toEqual(['om_steer']);
  });
});

describe('queued schedule run at the closed visible turn (background work only)', () => {
  // Live regression: a Claude Code session kept two background shells (PPE
  // wait scripts) running for days. OSC 7501 stayed `working`, so no
  // prompt-ready edge came. An automatic schedule run sat at the queue head
  // waiting for that edge; two dispatched-subtask reports (callerless trigger
  // turns) queued behind it, and a human question behind those could not be
  // promoted past them. Nothing was written for 42 hours.
  const turnId = 'schedule:5c4ed01e:2f6b2d4a-7a51-4c35-9d55-0f3c2b8f1e6a';
  const scheduled = () => ({ turnId, content: 'check the approval', queueAfterActiveTurn: true as const,
    scheduledRun: { taskId: '5c4ed01e', runId: 'run-4', turnId, trigger: 'scheduler' as const } });
  const report = (n: number) => ({ turnId: `trg_report-${n}`, content: `<botmux_task trusted="true">report ${n}</botmux_task>` });
  const human = () => ({ turnId: 'om_human', content: 'what are you waiting for',
    trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const } });

  function closedVisibleTurn() {
    const h = harness('claude-code');
    h.activeTurnAuthority.clear();
    h.isPromptReady = false; // OSC 7501 `working` while the background shells run
    h.awaitingFirstPrompt = false;
    h.backgroundWaitTasks = 2; // the transcript shows the main turn ended
    const written: string[] = [];
    installRealQueueWriteDrain(h, written);
    h.parseScheduledTurnId = parseScheduledTurnId;
    h.CodexAppFlushPromptReplay = class { consumeAfterFlush() { return false; } cancelSubmission() {} };
    // The schedule write path calls the transaction without a beforeWrite hook.
    h.runAmbiguousSubmissionTransaction = async (_be: unknown, fn: () => Promise<any>, _settle: unknown, beforeWrite?: () => void) => {
      beforeWrite?.();
      return { result: await fn(), recoveryFailureReason: undefined };
    };
    h.requestScheduledInputAdmission = vi.fn(async () => 'allow');
    return { h, written };
  }

  it('writes the schedule, the reports behind it and the human question in arrival order', async () => {
    const { h, written } = closedVisibleTurn();
    h.pendingMessages = [scheduled(), report(1), report(2), human()];
    await h.flushPending();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(written).toEqual(['check the approval',
      '<botmux_task trusted="true">report 1</botmux_task>',
      '<botmux_task trusted="true">report 2</botmux_task>',
      'what are you waiting for']);
    expect(h.pendingMessages).toEqual([]);
    // Host admission still decides the schedule write (selection and write edge).
    expect(h.requestScheduledInputAdmission).toHaveBeenCalled();
  });

  it('drains the same queue in the same order at a real prompt-ready edge', async () => {
    const { h, written } = closedVisibleTurn();
    h.isPromptReady = true;
    h.pendingMessages = [scheduled(), report(1), report(2), human()];
    await h.flushPending();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(written).toEqual(['check the approval',
      '<botmux_task trusted="true">report 1</botmux_task>',
      '<botmux_task trusted="true">report 2</botmux_task>',
      'what are you waiting for']);
  });

  it('keeps arrival order: the schedule goes first, the human follows', async () => {
    const { h, written } = closedVisibleTurn();
    h.pendingMessages = [scheduled(), human()];
    await h.flushPending();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(written).toEqual(['check the approval', 'what are you waiting for']);
  });

  it('keeps the schedule queued while the visible turn is still open and lets the owner past it', async () => {
    const { h, written } = closedVisibleTurn();
    const owner = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    // The owner's turn still holds authority: background counts alone are no boundary.
    h.activeTurnAuthority.reserve({ turnId: 'om_running', caller: owner });
    h.activeTurnAuthority.markStarted({ turnId: 'om_running', caller: owner });
    const schedule = scheduled();
    h.pendingMessages = [schedule, human()];
    await h.flushPending();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(written).toEqual(['what are you waiting for']);
    expect(h.pendingMessages).toEqual([schedule]);
    expect(h.requestScheduledInputAdmission).not.toHaveBeenCalled();
  });

  it('keeps the schedule queued without closed-turn evidence and writes it once the boundary shows', async () => {
    const { h, written } = closedVisibleTurn();
    h.backgroundWaitTasks = 0; // e.g. a background wake turn of the CLI's own is running
    h.pendingMessages = [scheduled()];
    await h.flushPending();
    expect(written).toEqual([]);
    expect(h.pendingMessages).toHaveLength(1);
    h.backgroundWaitTasks = 2;
    await h.flushPending();
    expect(written).toEqual(['check the approval']);
  });

  it.each([
    ['a durable attempt is in flight', (h: Record<string, any>) => { h.durableTurnInFlight = true; }],
    ['a wake notice is pending', (h: Record<string, any>) => {
      h.backgroundWaitTasks = 0;
      h.activeTurnAuthority.reserve({ turnId: 'om_owner_turn', caller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' } });
      h.backgroundAuthorityHold = { isWakeActive: () => false, isIdleWaiting: () => true, phase: () => 'WAKE_PENDING' };
      h.supersedeBackgroundAuthorityHold = vi.fn();
    }],
    ['a wake micro-turn is running', (h: Record<string, any>) => {
      h.backgroundAuthorityHold = { isWakeActive: () => true, isIdleWaiting: () => false, phase: () => 'WAKE_ACTIVE' };
    }],
  ])('does not write the schedule while %s', async (_name, setUp) => {
    const { h, written } = closedVisibleTurn();
    setUp(h);
    h.pendingMessages = [scheduled()];
    await h.flushPending();
    expect(written).toEqual([]);
    expect(h.pendingMessages).toHaveLength(1);
    expect(h.supersedeBackgroundAuthorityHold ?? vi.fn()).not.toHaveBeenCalled();
  });

  it.each([
    ['a group serial batch', { turnId: 'om_batch', content: 'group fifo', queueAfterActiveTurn: true as const,
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const } }],
    ['a run-as trigger', { turnId: 'trg_runas_x', content: 'run as', queueAfterActiveTurn: true as const }],
  ])('leaves %s on the prompt-ready wait', async (_name, item) => {
    const { h, written } = closedVisibleTurn();
    h.pendingMessages = [item];
    await h.flushPending();
    expect(written).toEqual([]);
    expect(h.pendingMessages).toEqual([item]);
  });

  it('discards a schedule the host rejects at the boundary and goes on with the queue', async () => {
    const { h, written } = closedVisibleTurn();
    h.requestScheduledInputAdmission = vi.fn(async () => 'reject');
    h.pendingMessages = [scheduled(), report(1)];
    await h.flushPending();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(written).toEqual(['<botmux_task trusted="true">report 1</botmux_task>']);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_rejected', turnId }));
  });

  it('waits behind an idle background hold without superseding it, and goes once the hold is gone', async () => {
    const { h, written } = closedVisibleTurn();
    const owner = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    h.backgroundWaitTasks = 0;
    h.activeTurnAuthority.reserve({ turnId: 'om_owner_turn', caller: owner });
    h.activeTurnAuthority.markStarted({ turnId: 'om_owner_turn', caller: owner });
    const hold = new BackgroundTurnAuthorityHold();
    hold.onForegroundTurnStarted({ turnId: 'om_owner_turn', caller: owner });
    hold.onTaskLaunched({ taskId: 'bash-ppe-wait', kind: 'shell', atMs: Date.now() });
    expect(hold.onForegroundTurnTerminal({ turnId: 'om_owner_turn', status: 'completed' }, Date.now())).toBe(true);
    h.backgroundAuthorityHold = hold;
    h.supersedeBackgroundAuthorityHold = vi.fn();
    h.pendingMessages = [scheduled()];
    await h.flushPending();
    expect(written).toEqual([]);
    expect(h.supersedeBackgroundAuthorityHold).not.toHaveBeenCalled();
    expect(h.requestScheduledInputAdmission).not.toHaveBeenCalled();
    expect(hold.isBackgroundHeld()).toBe(true);
    // The hold ends (TTL, tasks settled): its authority is released while the
    // shell keeps running, which is the closed visible turn.
    hold.reset(Date.now());
    h.activeTurnAuthority.clear();
    h.backgroundWaitTasks = 1;
    await h.flushPending();
    expect(written).toEqual(['check the approval']);
  });

  it('keeps the boundary when admission retains the schedule, so the timed retry writes it', async () => {
    vi.useFakeTimers();
    try {
      const { h, written } = closedVisibleTurn();
      const tracker = new BackgroundTaskTracker();
      tracker.launch('bash-ppe-wait', 'shell', { atMs: Date.now() });
      tracker.noteMainTurn(false);
      h.backgroundTaskTracker = tracker;
      h.backgroundWaitTasks = tracker.backgroundWait();
      // What the real write cycle does before any item is dequeued.
      h.beginCliWriteCycle = vi.fn(() => {
        h.isPromptReady = false;
        tracker.noteMainTurn(true, { workerWrite: true });
        h.backgroundWaitTasks = 0;
      });
      h.requestScheduledInputAdmission = vi.fn()
        .mockResolvedValueOnce('retain').mockResolvedValue('allow');
      h.pendingMessages = [scheduled()];
      await h.flushPending();
      expect(written).toEqual([]);
      expect(h.beginCliWriteCycle).toHaveBeenCalled();
      expect(tracker.backgroundWait()).toBe(1);
      expect(h.backgroundWaitTasks).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(written).toEqual(['check the approval']));
    } finally { vi.useRealTimers(); }
  });

  function trackedBoundary() {
    const { h, written } = closedVisibleTurn();
    const tracker = new BackgroundTaskTracker();
    tracker.launch('bash-ppe-wait', 'shell', { atMs: Date.now() });
    tracker.noteMainTurn(false);
    h.backgroundTaskTracker = tracker;
    h.backgroundWaitTasks = tracker.backgroundWait();
    h.promptReadinessRevision = 0;
    h.beginCliWriteCycle = vi.fn(() => {
      h.isPromptReady = false;
      tracker.noteMainTurn(true, { workerWrite: true });
      h.backgroundWaitTasks = 0;
    });
    return { h, written, tracker };
  }

  it('retries a retained schedule even if a sidechain line arrived during admission', async () => {
    vi.useFakeTimers();
    try {
      const { h, written, tracker } = trackedBoundary();
      h.requestScheduledInputAdmission = vi.fn()
        .mockImplementationOnce(async () => {
          tracker.observe({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] } } as any);
          return 'retain';
        })
        .mockResolvedValue('allow');
      h.pendingMessages = [scheduled(), report(1)];
      await h.flushPending();
      expect(written).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(written).toEqual(['check the approval', '<botmux_task trusted="true">report 1</botmux_task>']));
    } finally { vi.useRealTimers(); }
  });

  it('retries the schedule after a hold that has no retry of its own (readiness changed during admission)', async () => {
    vi.useFakeTimers();
    try {
      const { h, written } = trackedBoundary();
      h.requestScheduledInputAdmission = vi.fn()
        .mockImplementationOnce(async () => { h.promptReadinessRevision++; return 'allow'; })
        .mockResolvedValue('allow');
      h.pendingMessages = [scheduled()];
      await h.flushPending();
      expect(written).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(written).toEqual(['check the approval']));
    } finally { vi.useRealTimers(); }
  });

  it('retries again when the retry flush itself breaks without a retry of its own', async () => {
    vi.useFakeTimers();
    try {
      const { h, written } = trackedBoundary();
      let admissions = 0;
      h.requestScheduledInputAdmission = vi.fn(async () => {
        admissions++;
        if (admissions === 1) return 'retain'; // the first flush: retained, timed retry
        if (admissions === 2) h.promptReadinessRevision++; // the retry flush: readiness moved meanwhile
        return 'allow';
      });
      h.pendingMessages = [scheduled()];
      await h.flushPending();
      expect(written).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(h.requestScheduledInputAdmission).toHaveBeenCalledTimes(2));
      expect(written).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(written).toEqual(['check the approval']));
    } finally { vi.useRealTimers(); }
  });

  it('arms no retry for a schedule the queue would not write now (a turn started during admission)', async () => {
    const { h, written } = trackedBoundary();
    const retry = loadWorkerFunction<(item: unknown) => void>('scheduleScheduledAdmissionRetry', h);
    h.scheduleScheduledAdmissionRetry = vi.fn((item: unknown) => retry(item));
    const owner = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    h.requestScheduledInputAdmission = vi.fn(async () => {
      // The owner's turn starts meanwhile and the readiness moves with it.
      h.activeTurnAuthority.reserve({ turnId: 'om_local', caller: owner });
      h.activeTurnAuthority.markStarted({ turnId: 'om_local', caller: owner });
      h.promptReadinessRevision++;
      return 'allow';
    });
    h.pendingMessages = [scheduled()];
    await h.flushPending();
    expect(written).toEqual([]);
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual([turnId]);
    expect(h.scheduleScheduledAdmissionRetry).not.toHaveBeenCalled();
  });

  it('retries the schedule when a wake-up turn opened and closed again during admission', async () => {
    vi.useFakeTimers();
    try {
      const { h, written, tracker } = trackedBoundary();
      let admissions = 0;
      h.requestScheduledInputAdmission = vi.fn(async () => {
        if (++admissions === 1) {
          // The transcript watcher reads a whole wake-up turn while the shell runs on.
          tracker.observe({ type: 'user', uuid: 'w1', message: { role: 'user', content: 'continue' } } as any);
          tracker.observe({ type: 'system', subtype: 'turn_duration' } as any);
          h.promptReadinessRevision++;
        }
        return 'allow';
      });
      h.pendingMessages = [scheduled()];
      await h.flushPending();
      expect(written).toEqual([]);
      // The visible turn is closed again with the background shell still running.
      expect(tracker.hasOpenMainTurn()).toBe(false);
      expect(tracker.backgroundWait()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(written).toEqual(['check the approval']));
    } finally { vi.useRealTimers(); }
  });

  it('keeps backing off while a later gate holds the schedule after its admission allows', async () => {
    vi.useFakeTimers();
    try {
      const { h, written } = trackedBoundary();
      // A gate after the selection admission holds every dequeue.
      h.freshnessInputQueue = { takeNormal: vi.fn(() => undefined) };
      h.pendingMessages = [scheduled()];
      await h.flushPending();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(h.requestScheduledInputAdmission.mock.calls.length).toBeGreaterThan(1));
      // Backed off (1s, 2s, 4s, … up to 30s): a handful of admissions a minute, not one a second.
      expect(h.requestScheduledInputAdmission.mock.calls.length).toBeLessThanOrEqual(8);
      expect(written).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('hands the boundary back after a flush that began with a promoted head and wrote nothing', async () => {
    vi.useFakeTimers();
    try {
      const { h, written, tracker } = trackedBoundary();
      // The transcript has closed the owner's turn (the shell runs on) while
      // its authority is still held; the owner's message is promoted past the
      // schedule, bound to that turn.
      const owner = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
      h.activeTurnAuthority.reserve({ turnId: 'om_running', caller: owner });
      h.activeTurnAuthority.markStarted({ turnId: 'om_running', caller: owner });
      let promoted = false;
      h.promotePendingHumanInterruption = () => {
        if (promoted) return false;
        promoted = true;
        const [schedule, moved] = h.pendingMessages;
        h.pendingMessages.splice(0, 2, moved, schedule);
        h.pendingInterruptionPromotion = { targetTurnId: 'om_running', movedItem: moved, crossedPrefix: [schedule], turnBound: true };
        return true;
      };
      let releaseSettle: () => void = () => {};
      const settled = new Promise<void>((resolve) => { releaseSettle = resolve; });
      let settleEntered: () => void = () => {};
      const entered = new Promise<void>((resolve) => { settleEntered = resolve; });
      h.openingInputBoxSettled = false;
      h.inputBoxJudgeable = () => true;
      h.adapterInputHandle = (target: unknown) => target;
      h.cliAdapter = { ...h.cliAdapter, settleInputBox: vi.fn(async () => { settleEntered(); await settled; return undefined; }) };
      h.pendingMessages = [scheduled(), human()];
      const flushP = h.flushPending();
      await entered;
      // The authority is released during the settle await: the promotion is stale.
      h.activeTurnAuthority.clear();
      releaseSettle();
      await flushP;
      expect(written).toEqual([]);
      // The write cycle's marking is undone: the closed visible turn again.
      expect(tracker.hasOpenMainTurn()).toBe(false);
      expect(h.backgroundWaitTasks).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(written[0]).toBe('check the approval'));
    } finally { vi.useRealTimers(); }
  });

  it('keeps the write-cycle marking after a flush that typed startup commands', async () => {
    vi.useFakeTimers();
    try {
      const { h, written, tracker } = trackedBoundary();
      // The first flush of a fresh CLI types its startup commands, which may
      // start a turn of their own before the transcript shows it.
      h.hasRunStartupCommands = false;
      h.runStartupCommands = vi.fn(async () => true);
      h.runInitialNativeRename = vi.fn(async () => {});
      h.requestScheduledInputAdmission = vi.fn().mockResolvedValueOnce('retain').mockResolvedValue('allow');
      h.pendingMessages = [scheduled()];
      await h.flushPending();
      expect(h.runStartupCommands).toHaveBeenCalled();
      expect(tracker.hasOpenMainTurn()).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      expect(written).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  function bridgedTranscript(h: Record<string, any>, tracker: BackgroundTaskTracker) {
    // Claude bridge on: a record appended to the jsonl reaches the tracker only
    // when bridgeIngest() drains it.
    const jsonl: any[] = [];
    h.bridgeJsonlPath = '/nonexistent/wake-probe.jsonl';
    h.bridgeBaselineDone = true;
    h.bridgeIngest = vi.fn(() => { for (const ev of jsonl.splice(0)) tracker.observe(ev); });
    h.scheduleSubmitFailureNotify = vi.fn();
    h.bridgeMarkPendingTurn = vi.fn();
    h.idleDetector = { ...h.idleDetector, noteClaudePtyWrite: () => {}, isStartupComplete: () => true, reset: () => {} };
    return jsonl;
  }
  const wakeRecord = () => ({ type: 'user', uuid: 'w1', message: { role: 'user', content: 'continue with the next step' } });

  it('retains the schedule when the wake-up record is read only by the last drain before the write', async () => {
    const { h, written, tracker } = trackedBoundary();
    const jsonl = bridgedTranscript(h, tracker);
    let admissions = 0;
    h.requestScheduledInputAdmission = vi.fn(async () => { admissions++; return 'allow'; });
    // The CLI appends its wake-up record after the write-edge admission check
    // has read the transcript, just before the write is prepared.
    const cancelRetry = loadWorkerFunction<(item?: unknown) => void>('cancelScheduledAdmissionRetry', h);
    let woke = false;
    h.cancelScheduledAdmissionRetry = (item?: unknown) => {
      if (admissions === 2 && !woke) { woke = true; jsonl.push(wakeRecord()); }
      return cancelRetry(item);
    };
    h.pendingMessages = [scheduled()];
    await h.flushPending();
    expect(woke).toBe(true);
    expect(tracker.hasOpenMainTurn()).toBe(true);
    expect(written).toEqual([]);
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual([turnId]);
  });

  it('re-checks the boundary for a schedule restored behind a stale turn-bound promotion', async () => {
    const { h, written, tracker } = trackedBoundary();
    const jsonl = bridgedTranscript(h, tracker);
    // The owner's turn is still running: the schedule waits and the owner's
    // message is promoted past it to steer that turn, bound to it (as when it
    // also crossed a followed reply).
    const owner = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };
    h.activeTurnAuthority.reserve({ turnId: 'om_running', caller: owner });
    h.activeTurnAuthority.markStarted({ turnId: 'om_running', caller: owner });
    tracker.noteMainTurn(true);
    h.backgroundWaitTasks = 0;
    let promoted = false;
    h.promotePendingHumanInterruption = () => {
      if (promoted) return false;
      promoted = true;
      const [schedule, moved] = h.pendingMessages;
      h.pendingMessages.splice(0, 2, moved, schedule);
      h.pendingInterruptionPromotion = { targetTurnId: 'om_running', movedItem: moved, crossedPrefix: [schedule], turnBound: true };
      return true;
    };
    // The owner's input-box settle await spans the end of that turn.
    let releaseSettle: () => void = () => {};
    const settled = new Promise<void>((resolve) => { releaseSettle = resolve; });
    let settleEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => { settleEntered = resolve; });
    h.openingInputBoxSettled = false;
    h.inputBoxJudgeable = () => true;
    h.adapterInputHandle = (target: unknown) => target;
    h.cliAdapter = { ...h.cliAdapter, settleInputBox: vi.fn(async () => { settleEntered(); await settled; return undefined; }) };
    // The CLI wakes up while the restored schedule awaits its host admission.
    let woke = false;
    h.requestScheduledInputAdmission = vi.fn(async () => {
      if (!woke) { woke = true; jsonl.push(wakeRecord()); }
      return 'allow';
    });
    h.pendingMessages = [scheduled(), human()];
    const flushP = h.flushPending();
    await entered;
    h.activeTurnAuthority.clear();
    tracker.observe({ type: 'system', subtype: 'turn_duration' } as any);
    h.backgroundWaitTasks = tracker.backgroundWait();
    releaseSettle();
    await flushP;
    expect(h.requestScheduledInputAdmission).toHaveBeenCalled();
    expect(written).toEqual([]);
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual([turnId, 'om_human']);
  });

  it('retains the schedule when the CLI opens a wake-up turn during admission (read from the transcript)', async () => {
    const { h, written, tracker } = trackedBoundary();
    // Claude bridge on: a record appended to the jsonl reaches the tracker only
    // when bridgeIngest() drains it. Nothing else reads it during admission.
    const jsonl: any[] = [];
    h.bridgeJsonlPath = '/nonexistent/wake-probe.jsonl';
    h.bridgeBaselineDone = true;
    h.bridgeIngest = vi.fn(() => { for (const ev of jsonl.splice(0)) tracker.observe(ev); });
    h.scheduleSubmitFailureNotify = vi.fn();
    h.bridgeMarkPendingTurn = vi.fn();
    h.idleDetector = { ...h.idleDetector, noteClaudePtyWrite: () => {}, isStartupComplete: () => true, reset: () => {} };
    h.requestScheduledInputAdmission = vi.fn(async () => {
      jsonl.push({ type: 'user', uuid: 'w1', message: { role: 'user', content: 'continue with the next step' } });
      return 'allow';
    });
    h.pendingMessages = [scheduled()];
    await h.flushPending();
    expect(tracker.hasOpenMainTurn()).toBe(true);
    expect(written).toEqual([]);
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual([turnId]);
  });

  it.each([
    ['hold_ttl_exceeded', true], ['wake_pending_timeout', true], ['wake_turn_completed', true],
    ['superseded_by_local_turn', false], ['superseded_by_interrupt', false], ['superseded_by_clear', false],
    ['foreign_task_notification', false], ['cli_reset', false],
  ])('on a hold released by %s, re-drives a schedule head waiting behind it: %s', async (reason, redrives) => {
    const h = harness('claude-code');
    h.parseScheduledTurnId = parseScheduledTurnId;
    h.pendingMessages = [scheduled()];
    h.backend = {};
    h.cliRestartInProgress = false;
    h.closeRequested = false;
    h.backgroundWaitTasks = 1;
    h.flushPending = vi.fn();
    h.backgroundAuthorityHold = { nextDeadlineMs: () => undefined };
    Object.assign(h, {
      scheduleBackgroundHoldTimer: () => {},
      writeCliPidMarker: () => {},
      markTurnRetired: () => {},
      scheduleConsumedQueuedTurnAdvance: () => {},
      pendingStructuredCaptureRetirement: undefined,
      releaseActiveTurnAuthority: vi.fn(() => { h.activeTurnAuthority.clear(); return true; }),
    });
    h.redriveVisibleTurnInputAtBoundary = loadWorkerFunction('redriveVisibleTurnInputAtBoundary', h);
    const apply = loadWorkerFunction<(tr: any) => void>('applyBackgroundAuthorityTransition', h);
    apply({ action: 'revoke', turn: { turnId: 'old-attribution' }, reason });
    await Promise.resolve();
    expect(h.flushPending).toHaveBeenCalledTimes(redrives ? 1 : 0);
  });

  it('re-drives the queue at the visible turn boundary for a schedule head', async () => {
    const h = harness('claude-code');
    h.flushPending = vi.fn();
    h.parseScheduledTurnId = parseScheduledTurnId;
    h.backgroundWaitTasks = 2;
    const redrive = loadWorkerFunction<() => void>('redriveVisibleTurnInputAtBoundary', h);
    h.pendingMessages = [scheduled()];
    redrive();
    await Promise.resolve();
    expect(h.flushPending).not.toHaveBeenCalled(); // the owner's turn still holds authority
    h.activeTurnAuthority.clear();
    redrive();
    await Promise.resolve();
    expect(h.flushPending).toHaveBeenCalledOnce();
  });
});

describe('a schedule run arriving at the closed visible turn', () => {
  const turnId = 'schedule:5c4ed01e:2f6b2d4a-7a51-4c35-9d55-0f3c2b8f1e6a';
  function arrival(visibleTurnClosed: boolean) {
    const pendingMessages: any[] = [];
    const log = vi.fn();
    const scope: Record<string, any> = {
      sessionId: 'sess', pendingMessages, pendingAdoptMessages: [], pendingRawInputs: [],
      rememberTurnLinkRefMode: () => {},
      activeTurnAuthority: new ActiveTurnAuthority(),
      traexAutoModelRuntimeEligible: () => false,
      cancelledQueuedTurnIds: new Set(),
      initPromptMaterialized: true, cliRestartInProgress: false,
      backend: {}, cliAdapter: { reliableTurnTerminal: true },
      freshnessInputQueue: { enqueueNormal: (next: any) => pendingMessages.push(next) },
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: true }),
      pendingInputAllowsTypeAhead, visibleTurnInputAllowsTypeAhead, mergeQueuedCliInput, shouldWriteNow,
      parseScheduledTurnId,
      durableTurnInFlight: false,
      activeTurnBlocks: () => false,
      directRpcTurnBlocksTypeAhead: () => false,
      programStatusBlockedHoldsTypeAhead: () => false,
      visibleTurnClosed: () => visibleTurnClosed,
      lastSpawnPersistentReattach: false, lastInitConfig: { cliId: 'claude-code' },
      isPromptReady: false, isFlushing: false, awaitingFirstPrompt: false,
      idleDetector: { isStartupComplete: () => true },
      codexRunnerFreshness: 'current', shouldHoldCodexRunnerInput: () => false,
      piSubmitReadyGate: { shouldHold: () => false },
      coalescePendingScheduledInputs: () => {}, preemptActiveTurnForNewMessage: () => false,
      tuiPromptBlocking: false, effectiveBackendType: 'tmux',
      recoverSessionRenameAfterPersistentReattach: () => false, sessionRenameInFlight: () => false,
      commandLineWritesPending: 0, cliName: () => 'Claude', scheduleBusyPatternIdleProbe: vi.fn(),
      flushPending: vi.fn(), log, send: () => {},
    };
    const sendToPty = loadWorkerFunction<(content: string, turnId?: string, opts?: any) => boolean>('sendToPty', scope);
    expect(sendToPty('check the approval', turnId, {
      scheduledRun: { taskId: '5c4ed01e', runId: 'run-4', turnId, trigger: 'scheduler' },
    })).toBe(true);
    return scope;
  }

  it('asks for a flush instead of waiting for a prompt-ready edge', () => {
    const scope = arrival(true);
    expect(scope.flushPending).toHaveBeenCalledOnce();
    expect(scope.pendingMessages).toHaveLength(1);
  });

  it('still queues as busy while the visible turn is open', () => {
    const scope = arrival(false);
    expect(scope.flushPending).not.toHaveBeenCalled();
    expect(scope.log).toHaveBeenCalledWith(expect.stringContaining('is busy'));
  });
});

describe('isQueuedScheduleRun', () => {
  const turnId = 'schedule:5c4ed01e:2f6b2d4a-7a51-4c35-9d55-0f3c2b8f1e6a';
  const base = { turnId, content: 'x', queueAfterActiveTurn: true as const };
  it.each([
    ['an automatic run', { ...base, scheduledRun: { taskId: '5c4ed01e', runId: 'r', turnId, trigger: 'scheduler' as const } }],
    ['a run under the schedule creator', { ...base, trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const, source: 'schedule_creator' as const } }],
    ['a legacy ownerless run', base],
  ])('accepts %s', (_name, item) => {
    expect(isQueuedScheduleRun(item as any)).toBe(true);
  });
  it.each([
    ['not queued behind the turn', { ...base, queueAfterActiveTurn: undefined }],
    ['not a schedule turn', { ...base, turnId: 'om_x' }],
    ['a durable attempt', { ...base, dispatchAttempt: 1 }],
    ['at-most-once', { ...base, noReplay: true }],
    ['a task continuation', { ...base, taskContinuation: { appId: 'app', openId: 'owner' } }],
    ['a failed-turn recovery', { ...base, trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const, source: 'failed_turn_recovery' as const } }],
  ])('rejects %s', (_name, item) => {
    expect(isQueuedScheduleRun(item as any)).toBe(false);
  });
  it('rejects a schedule recovery run, which keeps the schedule creator as its caller', () => {
    const recoveryTurnId = 'schedule:5c4ed01e:9a1f3c7e-2b4d-4e6f-8a0b-1c2d3e4f5a6b';
    const item = { turnId: recoveryTurnId, content: 'x', queueAfterActiveTurn: true as const,
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const, source: 'schedule_creator' as const },
      scheduledRun: { taskId: '5c4ed01e', runId: 'r2', turnId: recoveryTurnId, trigger: 'scheduler' as const, recoveryOfTurnId: turnId } };
    expect(scheduledRecoveryInputTask(item as any)).toBe('5c4ed01e');
    expect(isQueuedScheduleRun(item as any)).toBe(false);
  });
});
