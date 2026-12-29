import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
  countAntigravityUserInputMatches,
  drainAntigravityTranscript,
  drainAntigravityTranscriptForRestartScan,
  findCompletedAntigravityTurnIdsPaired,
  hasAntigravityPendingTasks,
  hasAntigravityTranscriptPendingTasks,
  hashAntigravitySubmittedText,
  resolveAntigravityCandidateMinByteOffset,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import {
  attributableBridgeReplyMarkers,
  attributableSupersededFinalMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  buildBridgeSendMarkerContent,
  composeFailedBridgeFallbackContent,
  exactDeliveredFinalBridgeSendMarkers,
  isBridgeNothingToSendFinal,
  isFinalBridgeSendMarker,
  resolveAntigravityFoldedHostDeliveredFinalMarkers,
  shouldDeferAntigravitySupersededHostEmit,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import {
  antigravityRestartTurnOpen,
  hasInterruptedWork,
  mergeInterruptedWork,
  shouldSynthesizeJournalInterruption,
  structuredTurnOpen,
  transcriptTailOffset,
  withoutReportedTasks,
} from '../src/services/restart-interruption.js';
import { CodexBridgeQueue, selectStaleRestoredJournalTurns } from '../src/services/codex-bridge-queue.js';
import { checkpointCodexAdoptTurns, restoreCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import {
  planBridgeTurnRecovery,
  readBridgeTurnJournal,
  selectRestorableBridgeTurns,
  writeBridgeTurnJournal,
  type BridgeTurnJournalEntry,
} from '../src/services/bridge-turn-journal.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { shouldNotifyTurnFailure } from '../src/services/turn-failure-notice.js';
import { bridgeSpecFor } from '../src/adapters/cli/registry.js';
import {
  isAntigravityIdleComposerScreen,
  isAntigravityInterruptedScreen,
  parseAntigravityFooterBackgroundTasks,
  parseAntigravityFooterCounts,
  parseAntigravityFooterEvidence,
  parseAntigravityFooterSubagents,
} from '../src/adapters/cli/antigravity.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { isValidMarkerIdentityTurnId } from '../src/core/turn-id-shape.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SESSION_ID = 'sid-agy-folded';
const CHAT_ID = 'oc_thread_chat';
const ROOT_MSG_ID = 'om_root_topic';
const HOST_TURN_ID = 'om_turn_host';
const FOLDED_TURN_ID = 'om_turn_folded';
const CONVERSATION_ID = '11111111-2222-3333-4444-555555555555';

const IDLE_FOOTER = '────────\n>\n────────\n? for shortcuts';
const ONE_TASK_FOOTER = `${IDLE_FOOTER} · gemini-4-neon · 1 task(s) · /tasks`;

function larkEnvelope(turnId: string, body: string): string {
  return [
    `<session_id>${SESSION_ID}</session_id>`,
    `<message_location message_id="${turnId}" placement="thread" root_message_id="${ROOT_MSG_ID}" />`,
    `<user_message>\n${body}\n</user_message>`,
  ].join('\n\n');
}

function userRecord(step: number, iso: string, turnId: string, body: string) {
  return {
    step_index: step,
    created_at: iso,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${larkEnvelope(turnId, body)}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
  };
}

function bgRunningRecord(step: number, iso: string, taskId: string, description = 'Run long job') {
  return {
    step_index: step,
    created_at: iso,
    source: 'TOOL',
    type: 'GENERIC',
    status: 'RUNNING',
    // Real launch records put the header line (phrase + task id) first, with
    // optional `Created At:` prefix; `Task Description:` follows (PR #4063's
    // header-only parser keys off the first non-metadata line).
    content: `Tool is running as a background task with task id: ${taskId}\nTask Description: ${description}`,
  };
}

function bgDoneSystemRecord(step: number, iso: string, taskId: string, content = 'Task finished with exit code 0') {
  return {
    step_index: step,
    created_at: iso,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso} sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`,
  };
}

function reminderSystemRecord(step: number, iso: string, text: string) {
  return {
    step_index: step,
    created_at: iso,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `<SYSTEM_MESSAGE>\nReminder: ${text}\n</SYSTEM_MESSAGE>`,
  };
}

function plannerRecord(step: number, iso: string, content: string, status: string = 'DONE') {
  return {
    step_index: step,
    created_at: iso,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status,
    content,
  };
}

function genericDoneRecord(step: number, iso: string, content: string) {
  return {
    step_index: step,
    created_at: iso,
    source: 'TOOL',
    type: 'GENERIC',
    status: 'DONE',
    content,
  };
}

function stepless(record: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...record };
  delete copy.step_index;
  return copy;
}

function buildProductionRecords(opts: {
  includeManualSuspend?: boolean;
  tailRecord?: Record<string, unknown> | null;
} = {}): Record<string, unknown>[] {
  const { includeManualSuspend = true } = opts;
  const records: Record<string, unknown>[] = [
    userRecord(205, '2026-12-01T16:21:03Z', HOST_TURN_ID, 'Execute multi-stage long workflow'),
    bgRunningRecord(233, '2026-12-01T16:24:50Z', `${CONVERSATION_ID}/task-bg-1`, 'bg_task_1'),
    plannerRecord(234, '2026-12-01T16:25:07Z', 'Waiting for bg_task_1 to finish.'),
    userRecord(235, '2026-12-01T16:26:35Z', FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
    plannerRecord(244, '2026-12-01T16:27:51Z', 'Progress update sent for the follow-up.'),
    bgDoneSystemRecord(245, '2026-12-01T16:30:41Z', `${CONVERSATION_ID}/task-bg-1`, 'bg_task_1 completed'),
    bgRunningRecord(265, '2026-12-01T16:34:24Z', `${CONVERSATION_ID}/task-bg-2`, 'bg_task_2'),
    bgDoneSystemRecord(267, '2026-12-01T16:40:27Z', `${CONVERSATION_ID}/task-bg-2`, 'bg_task_2 completed'),
    bgRunningRecord(279, '2026-12-01T16:41:40Z', `${CONVERSATION_ID}/task-bg-3`, 'bg_task_3'),
    bgDoneSystemRecord(281, '2026-12-01T16:54:04Z', `${CONVERSATION_ID}/task-bg-3`, 'bg_task_3 completed'),
    bgRunningRecord(284, '2026-12-01T16:54:43Z', `${CONVERSATION_ID}/task-bg-4`, 'bg_task_4'),
    reminderSystemRecord(286, '2026-12-01T17:09:57Z', 'bg_task_4 wait timeout reminder; still running.'),
    bgDoneSystemRecord(291, '2026-12-01T17:15:06Z', `${CONVERSATION_ID}/task-bg-4`, 'bg_task_4 completed'),
    genericDoneRecord(302, '2026-12-01T17:16:41Z', 'botmux send --response-kind final delivered (om_final_host)'),
  ];
  if (includeManualSuspend) {
    records.push(genericDoneRecord(304, '2026-12-01T17:17:05Z', `botmux suspend ${SESSION_ID} queued`));
  }
  if (opts.tailRecord !== null) {
    records.push(opts.tailRecord ?? plannerRecord(305, '2026-12-01T17:17:07Z', 'BOTMUX_NOTHING_TO_SEND'));
  }
  return records;
}

function makeMarker(overrides: Partial<BridgeSendMarker> & { sentAtMs: number }): BridgeSendMarker {
  const { sentAtMs, ...rest } = overrides;
  return {
    sessionId: SESSION_ID,
    sentAtMs,
    deliveryKind: 'current_session_send',
    targetChatId: CHAT_ID,
    targetRootMessageId: ROOT_MSG_ID,
    ...rest,
  };
}

let tempRoot: string;
let logsDir: string;
let fullPath: string;
let compactPath: string;

function writePaired(records: readonly Record<string, unknown>[]): void {
  const body = records.map(rec => JSON.stringify(rec)).join('\n') + '\n';
  writeFileSync(fullPath, body);
  writeFileSync(compactPath, body);
}

function appendPaired(records: readonly Record<string, unknown>[]): void {
  const body = records.map(rec => JSON.stringify(rec)).join('\n') + '\n';
  appendFileSync(fullPath, body);
  appendFileSync(compactPath, body);
}

function createWorkerBridgeHarness(opts: {
  markers: BridgeSendMarker[];
  cliId?: string;
  adoptMode?: boolean;
  hostDispatchAttempt?: number;
  screen?: string;
}) {
  const queue = new CodexBridgeQueue();
  const emittedTerminals: Array<{
    turnId: string;
    status: string;
    errorCode?: string;
    dispatchAttempt?: number;
    outputDisposition?: string;
    mergedTurnMeta?: Record<string, unknown>;
  }> = [];
  const emittedMessages: Array<Record<string, unknown>> = [];
  const observedExplicitReplies: Array<{ turnId: string; markers: readonly BridgeSendMarker[] }> = [];
  const usageOutcomes: string[] = [];
  const retiredTurns: Array<{ turnId: string; dispatchAttempt?: number }> = [];

  const scope: Record<string, any> = {
    sessionId: SESSION_ID,
    lastInitConfig: {
      cliId: opts.cliId ?? 'antigravity',
      adoptMode: opts.adoptMode === true,
      chatId: CHAT_ID,
      rootMessageId: ROOT_MSG_ID,
      cliSessionId: CONVERSATION_ID,
      workingDir: tempRoot,
      env: { HOME: tempRoot },
    },
    effectiveBackendType: 'tmux',
    isRemoteBackendType: () => false,
    codexBridgeQueue: queue,
    codexBridgeRolloutPath: fullPath,
    codexBridgeOffset: 0,
    codexBridgePendingTail: '',
    codexBridgeBaselineDone: true,
    structuredBridgeDriverState: {} as AntigravityTranscriptState,
    antigravityBridgeState: () => (scope.structuredBridgeDriverState as AntigravityTranscriptState | undefined) ?? {},
    antigravityFooterBackgroundTasks: 0,
    antigravityFooterSubagents: 0,
    antigravityHeldForFooterSubagents: false,
    antigravityFooterTurnBaseline: undefined,
    awaitingFirstPrompt: false,
    backend: opts.screen !== undefined ? { isReattach: false } : null,
    backendScreenEvidenceIsAuthoritativeForMutation: () => opts.screen !== undefined,
    captureBackendScreen: () => opts.screen ?? '',
    captureAntigravityFooterScreen: () => opts.screen ?? '',
    isAntigravityIdleComposerScreen,
    isAntigravityInterruptedScreen,
    parseAntigravityFooterBackgroundTasks,
    parseAntigravityFooterCounts,
    parseAntigravityFooterEvidence,
    parseAntigravityFooterSubagents,
    activeTurnAuthority: new ActiveTurnAuthority(),
    emittedTurnTerminals: new TurnTerminalDeduper(),
    cliSpawnGeneration: 1,
    lastSpawnEffectiveCliSessionId: CONVERSATION_ID,
    inputDeliveryObservedCliSessionId: CONVERSATION_ID,
    cliAdapter: {
      id: opts.cliId ?? 'antigravity',
      runnerFramedInput: false,
      resolveActiveSessionId: () => CONVERSATION_ID,
    },
    currentBotmuxTurnId: HOST_TURN_ID,
    currentBotmuxDispatchAttempt: opts.hostDispatchAttempt,
    currentBotmuxCallerOpenId: 'ou_user',
    queuedTurnAdvanceConsumedForPrompt: undefined,
    queuedTypeAheadTurns: [] as Array<{ turnId: string; dispatchAttempt?: number }>,
    retiredTurnIds: new Set<string>(),
    recentSubmittedTurnTexts: new Map<string, any>(),
    cliPidMarker: join(tempRoot, 'pid-marker.json'),
    rpcEnginePidMarker: undefined,
    universalOutputHandoff: undefined,
    workerSessionEventScope: undefined,
    restoredObserverGrantWait: { hold: () => false },
    executionObserverSupported: () => false,
    traexNativeContinuation: { hasTranscriptContinuation: () => false },
    traexModelAccessSwitchNotice: undefined,
    recoverTraexQuotaTurn: () => false,
    usageLimitTracker: { noteTurnCompleted: (outcome: string) => usageOutcomes.push(outcome) },
    isExistingAppServerSharedBridge: () => false,
    zeroPromptTerminalSync: () => false,
    replyDeliveryMode: () => 'send' as const,
    deliveredFinalFailureNoticeSuppressed: () => false,
    frozenImReplyTurn: () => false,
    structuredBridgeIs: (id: string) => id === (opts.cliId ?? 'antigravity'),
    codexBridgeFallbackActive: () => true,
    ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
    hasAntigravityPendingTasks,
    hasAntigravityTranscriptPendingTasks,
    resolveAntigravityTranscriptPath: (cid: string) => (cid === CONVERSATION_ID ? fullPath : null),
    resolveFileBridgePath: () => fullPath,
    resolveLiveAntigravityTranscriptPath: () => fullPath,
    currentAntigravityObservedPid: () => undefined,
    readSendMarkers: () => opts.markers,
    bridgeGateInputForTurn,
    structuredFallbackKind,
    attributableBridgeReplyMarkers,
    attributableSupersededFinalMarkers,
    composeFailedBridgeFallbackContent,
    failedBridgeFailureText: (code?: string, summary?: string) => summary ?? code ?? 'failed',
    emptyCompletedBridgeFallbackContent: () => 'empty',
    bridgeTurnOutcome: (turn: { terminalStatus?: string }) =>
      !turn.terminalStatus || turn.terminalStatus === 'completed' ? 'answered' : 'none',
    isFinalBridgeSendMarker,
    resolveAntigravityFoldedHostDeliveredFinalMarkers,
    shouldDeferAntigravitySupersededHostEmit,
    shouldSuppressStructuredFallback,
    isBridgeNothingToSendFinal,
    bridgePostText,
    formatLocalTurnFields: (u: string, c: string) => ({ userText: u, content: c }),
    attributableExplicitReplyMarkersForTurnWindow: loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', {}),
    notifyExplicitRepliesObserved: (turnId: string, markers: readonly BridgeSendMarker[]) => {
      observedExplicitReplies.push({ turnId, markers });
    },
    armPostTerminalInputFence: vi.fn(),
    checkpointCodexAdoptRecovery: vi.fn(),
    checkpointStructuredBridgeRecovery: vi.fn(),
    releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
    retireRpcLifecycleFromStructuredTerminal: vi.fn(),
    retireStructuredTurnAttribution: (turns: readonly { turnId: string; dispatchAttempt?: number }[]) => {
      retiredTurns.push(...turns);
    },
    emitTurnTerminal: (
      turnId: string,
      status: string,
      errorCode?: string,
      dispatchAttempt?: number,
      outputDisposition?: string,
      _retryable?: boolean,
      _completedAtMs?: number,
      _errorDetail?: string,
      _continuationFailure?: unknown,
      _providerTiming?: unknown,
      _composerRefusal?: unknown,
      mergedTurnMeta?: Record<string, unknown>,
    ) => {
      emittedTerminals.push({
        turnId,
        status,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
        ...(outputDisposition !== undefined ? { outputDisposition } : {}),
        ...(mergedTurnMeta !== undefined ? { mergedTurnMeta } : {}),
      });
    },
    send: (msg: Record<string, unknown>) => emittedMessages.push(msg),
    log: vi.fn(),
    existsSync,
    readFileSync,
    statSync,
    basename,
    join,
    atomicWriteFileSync,
    withPidMarkerLock: (_p: string, fn: () => void) => fn(),
    findCompletedAntigravityTurnIdsPaired,
    hashAntigravitySubmittedText,
    resolveAntigravityCandidateMinByteOffset,
    countAntigravityUserInputMatches,
    markerIdentityTurnId: loadWorkerFunction('markerIdentityTurnId', { isValidMarkerIdentityTurnId }),
    markTurnRetired: (id?: string) => { if (id) scope.retiredTurnIds.add(id); },
    dropQueuedTurnRecord: (turnId: string) => {
      const before = scope.queuedTypeAheadTurns.length;
      scope.queuedTypeAheadTurns = scope.queuedTypeAheadTurns.filter((q: any) => q.turnId !== turnId);
      return scope.queuedTypeAheadTurns.length !== before;
    },
    writeCliPidMarker: vi.fn(),
  };

  const hostAuthority = {
    turnId: HOST_TURN_ID,
    ...(opts.hostDispatchAttempt !== undefined ? { dispatchAttempt: opts.hostDispatchAttempt } : {}),
  };
  scope.activeTurnAuthority.reserve(hostAuthority);
  scope.activeTurnAuthority.markStarted(hostAuthority);

  scope.codexBridgeIngest = (ingestOpts: { flushAntigravityTrailingFinal?: boolean; signalIdle?: boolean } = {}) => {
    const res = drainAntigravityTranscript(
      scope.codexBridgeRolloutPath,
      scope.codexBridgeOffset,
      scope.antigravityBridgeState(),
      {
        adoptMode: opts.adoptMode === true,
        flushTrailingFinal: ingestOpts.flushAntigravityTrailingFinal === true,
      },
    );
    scope.codexBridgeOffset = res.newOffset;
    scope.codexBridgePendingTail = res.pendingTail;
    scope.structuredBridgeDriverState = res.state;
    scope.codexBridgeQueue.ingest(res.events);
    return true;
  };
  scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
  scope.codexBridgeDrainAndMaybeEmit = (drainOpts: { signalIdle?: boolean } = {}) => {
    scope.codexBridgeIngest(drainOpts);
    scope.emitReadyCodexTurns();
  };
  scope.hasLiveAntigravityPendingTasks = loadWorkerFunction('hasLiveAntigravityPendingTasks', scope);
  scope.reconcileCompletedAntigravityTurnsAtPromptReady = loadWorkerFunction(
    'reconcileCompletedAntigravityTurnsAtPromptReady',
    scope,
  );

  return {
    scope,
    queue,
    emittedTerminals,
    emittedMessages,
    observedExplicitReplies,
    usageOutcomes,
    retiredTurns,
  };
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'agy-folded-suspend-'));
  logsDir = join(tempRoot, '.gemini', 'antigravity-cli', 'brain', CONVERSATION_ID, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  fullPath = join(logsDir, 'transcript_full.jsonl');
  compactPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(fullPath, '');
  writeFileSync(compactPath, '');
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('Antigravity folded follow-up + host final + manual_suspend settlement', () => {
  it.each([
    { label: 'with manual_suspend (production timeline)', includeManualSuspend: true },
    { label: 'without manual_suspend (control timeline)', includeManualSuspend: false },
  ])('keeps host open across premature drains and settles as completed once exact final arrives $label', ({ includeManualSuspend }) => {
    const finalBody = 'All 4 background tasks completed. Final verification report delivered.';
    // Realistic causal ordering: NO final marker exists until step 302 (17:16:41Z).
    const markers: BridgeSendMarker[] = [
      makeMarker({
        turnId: HOST_TURN_ID,
        sentAtMs: Date.parse('2026-12-01T16:25:05Z'),
        responseKind: 'progress',
        messageId: 'om_prog_host_1',
        ...buildBridgeSendMarkerContent('Started bg_task_1'),
      }),
    ];

    const h = createWorkerBridgeHarness({ markers, screen: ONE_TASK_FOOTER });
    h.queue.mark(HOST_TURN_ID, larkEnvelope(HOST_TURN_ID, 'Execute multi-stage long workflow'), Date.parse('2026-12-01T16:21:00Z'));

    const allRecords = buildProductionRecords({ includeManualSuspend });

    // Phase 1 (steps 205..234): host starts and launches bg_task_1.
    appendPaired(allRecords.slice(0, 3));
    h.scope.codexBridgeDrainAndMaybeEmit();
    expect(hasAntigravityPendingTasks(h.scope.antigravityBridgeState())).toBe(true);
    expect(h.emittedTerminals).toEqual([]);

    // Phase 2 (steps 235..244): folded follow-up arrives while bg_task_1 is RUNNING and replies progress.
    h.scope.queuedTypeAheadTurns.push({ turnId: FOLDED_TURN_ID });
    h.queue.mark(FOLDED_TURN_ID, larkEnvelope(FOLDED_TURN_ID, 'Quick status check while task 1 runs?'), Date.parse('2026-12-01T16:26:34Z'));
    markers.push(makeMarker({
      turnId: FOLDED_TURN_ID,
      sentAtMs: Date.parse('2026-12-01T16:27:50Z'),
      responseKind: 'progress',
      messageId: 'om_prog_folded',
      ...buildBridgeSendMarkerContent('Task 1 is still running'),
    }));
    appendPaired(allRecords.slice(3, 5));

    // At 16:28:07Z onIdle: drainBridges() calls codexBridgeDrainAndMaybeEmit() BEFORE markPromptReady().
    // Host MUST remain held (not prematurely emitted as ambiguous) while folded collector is still open.
    h.scope.codexBridgeDrainAndMaybeEmit();
    expect(h.emittedTerminals).toEqual([]);
    expect(h.queue.peek().map(t => t.turnId)).toEqual([HOST_TURN_ID, FOLDED_TURN_ID]);

    const reconcile = h.scope.reconcileCompletedAntigravityTurnsAtPromptReady();
    expect(reconcile.reconciled).toBe(true);
    expect(h.scope.queuedTypeAheadTurns).toEqual([]);
    expect(h.scope.retiredTurnIds.has(FOLDED_TURN_ID)).toBe(true);
    expect(h.scope.hasLiveAntigravityPendingTasks(ONE_TASK_FOOTER)).toBe(true);
    expect(h.emittedTerminals).toEqual([]);
    expect(h.scope.activeTurnAuthority.snapshot()?.turnId).toBe(HOST_TURN_ID);

    // Even if footer capture is unavailable while bg_task_1 is still running before step 245,
    // calling hasLiveAntigravityPendingTasks() / emitReadyCodexTurns() must NOT prematurely close turn_host.
    h.scope.backend = null;
    h.scope.hasLiveAntigravityPendingTasks();
    expect(h.emittedTerminals).toEqual([]);

    // Phase 3 (steps 245..291): bg_task_1 wakes, bg_task_2/3/4 launch & finish.
    // Check both mid-bg_task_2 (pending in transcript) and post-bg_task_4 synthesis gap (0 tasks, BEFORE final marker).
    appendPaired(allRecords.slice(5, 7));
    expect(h.scope.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.emittedTerminals).toEqual([]);

    appendPaired(allRecords.slice(7, 13)); // through step 291 (bg_task_4 done), BEFORE step 302 final send
    h.scope.backend = { isReattach: false };
    h.scope.hasLiveAntigravityPendingTasks(IDLE_FOOTER);
    h.scope.codexBridgeDrainAndMaybeEmit();
    expect(h.emittedTerminals).toEqual([]);

    // Phase 4 (steps 302..305): host delivers botmux send --response-kind final (+ optional suspend) and outputs BOTMUX_NOTHING_TO_SEND.
    markers.push(makeMarker({
      turnId: HOST_TURN_ID,
      sentAtMs: Date.parse('2026-12-01T17:16:41Z'),
      responseKind: 'final',
      messageId: 'om_final_host',
      ...buildBridgeSendMarkerContent(finalBody),
    }));
    appendPaired(allRecords.slice(13));
    expect(h.scope.hasLiveAntigravityPendingTasks(IDLE_FOOTER)).toBe(false);

    // 17:17:20Z: turn_host settles as completed (NOT ambiguous / structured_turn_aborted).
    expect(h.emittedTerminals).toEqual([
      {
        turnId: HOST_TURN_ID,
        status: 'completed',
        outputDisposition: 'explicit_final_delivered',
      },
    ]);
    expect(shouldNotifyTurnFailure({ status: h.emittedTerminals[0]!.status as 'completed' })).toBe(false);
    expect(h.emittedMessages.filter(msg => msg.type === 'final_output')).toEqual([]);
    expect(h.observedExplicitReplies).toContainEqual(
      expect.objectContaining({
        turnId: HOST_TURN_ID,
        markers: expect.arrayContaining([expect.objectContaining({ messageId: 'om_final_host', responseKind: 'final' })]),
      }),
    );
    expect(h.usageOutcomes).toContain('answered');

    // 17:17:21Z: quiet tick flushes step=305 (BOTMUX_NOTHING_TO_SEND) onto turn_folded, allowing deferred suspend to fulfill.
    h.scope.codexBridgeIngest({ flushAntigravityTrailingFinal: true });
    h.scope.emitReadyCodexTurns();
    expect(h.emittedTerminals).toEqual([
      {
        turnId: HOST_TURN_ID,
        status: 'completed',
        outputDisposition: 'explicit_final_delivered',
      },
      {
        turnId: FOLDED_TURN_ID,
        status: 'completed',
        outputDisposition: 'nothing_to_send',
        mergedTurnMeta: {
          supersededFinalDelivered: true,
          supersededFinalSourceTurnId: HOST_TURN_ID,
        },
      },
    ]);
    expect(h.emittedMessages.filter(msg => msg.type === 'final_output')).toEqual([]);
  });

  it('suppresses post-send completion narration on the trailing folded collector without swallowing a genuine new reply', () => {
    const finalBody = 'Completed all tasks and verified CI green.';
    const markers: BridgeSendMarker[] = [
      makeMarker({
        turnId: HOST_TURN_ID,
        sentAtMs: Date.parse('2026-12-01T17:16:41Z'),
        responseKind: 'final',
        messageId: 'om_final_host',
        ...buildBridgeSendMarkerContent(finalBody),
      }),
    ];

    const narrationHarness = createWorkerBridgeHarness({ markers, screen: IDLE_FOOTER });
    narrationHarness.queue.mark(HOST_TURN_ID, larkEnvelope(HOST_TURN_ID, 'Execute multi-stage long workflow'), Date.parse('2026-12-01T16:21:00Z'));
    narrationHarness.queue.mark(FOLDED_TURN_ID, larkEnvelope(FOLDED_TURN_ID, 'Quick status check while task 1 runs?'), Date.parse('2026-12-01T16:26:34Z'));
    writePaired(buildProductionRecords({
      includeManualSuspend: true,
      tailRecord: plannerRecord(305, '2026-12-01T17:17:07Z', '已通过 botmux 发送最终答复。'),
    }));
    narrationHarness.scope.codexBridgeIngest();
    narrationHarness.scope.emitReadyCodexTurns();
    narrationHarness.scope.codexBridgeIngest({ flushAntigravityTrailingFinal: true });
    narrationHarness.scope.emitReadyCodexTurns();

    expect(narrationHarness.emittedMessages.filter(m => m.type === 'final_output')).toEqual([]);
    expect(narrationHarness.emittedTerminals).toEqual([
      { turnId: HOST_TURN_ID, status: 'completed', outputDisposition: 'explicit_final_delivered' },
      {
        turnId: FOLDED_TURN_ID,
        status: 'completed',
        mergedTurnMeta: {
          supersededFinalDelivered: true,
          supersededFinalSourceTurnId: HOST_TURN_ID,
        },
      },
    ]);

    const distinctAnswer = 'Answering your follow-up specifically: the cache key format is tenant:env:version.';
    const distinctHarness = createWorkerBridgeHarness({ markers, screen: IDLE_FOOTER });
    distinctHarness.queue.mark(HOST_TURN_ID, larkEnvelope(HOST_TURN_ID, 'Execute multi-stage long workflow'), Date.parse('2026-12-01T16:21:00Z'));
    distinctHarness.queue.mark(FOLDED_TURN_ID, larkEnvelope(FOLDED_TURN_ID, 'Quick status check while task 1 runs?'), Date.parse('2026-12-01T16:26:34Z'));
    writePaired(buildProductionRecords({
      includeManualSuspend: false,
      tailRecord: plannerRecord(305, '2026-12-01T17:17:07Z', distinctAnswer),
    }));
    distinctHarness.scope.codexBridgeIngest();
    distinctHarness.scope.emitReadyCodexTurns();
    distinctHarness.scope.codexBridgeIngest({ flushAntigravityTrailingFinal: true });
    distinctHarness.scope.emitReadyCodexTurns();

    expect(distinctHarness.emittedMessages.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: FOLDED_TURN_ID, content: distinctAnswer }),
    ]);
  });

  it('settles durable host by exact dispatchAttempt and deduplicates echoed final body on non-durable folded collector', () => {
    const finalBody = 'Attempt 2 complete final summary';
    const markers: BridgeSendMarker[] = [
      makeMarker({
        turnId: HOST_TURN_ID,
        dispatchAttempt: 2,
        sentAtMs: Date.parse('2026-12-01T17:16:41Z'),
        responseKind: 'final',
        messageId: 'om_final_attempt_2',
        ...buildBridgeSendMarkerContent(finalBody),
      }),
    ];
    const h = createWorkerBridgeHarness({ markers, hostDispatchAttempt: 2, screen: IDLE_FOOTER });
    h.queue.mark(HOST_TURN_ID, larkEnvelope(HOST_TURN_ID, 'Execute multi-stage long workflow'), Date.parse('2026-12-01T16:21:00Z'), 2);
    h.queue.mark(FOLDED_TURN_ID, larkEnvelope(FOLDED_TURN_ID, 'Quick status check while task 1 runs?'), Date.parse('2026-12-01T16:26:34Z'));
    writePaired(buildProductionRecords({
      includeManualSuspend: true,
      tailRecord: plannerRecord(305, '2026-12-01T17:17:07Z', finalBody),
    }));

    h.scope.codexBridgeIngest();
    h.scope.emitReadyCodexTurns();
    h.scope.codexBridgeIngest({ flushAntigravityTrailingFinal: true });
    h.scope.emitReadyCodexTurns();

    expect(h.emittedMessages.filter(m => m.type === 'final_output')).toEqual([]);
    expect(h.emittedTerminals).toEqual([
      {
        turnId: HOST_TURN_ID,
        status: 'completed',
        dispatchAttempt: 2,
        outputDisposition: 'explicit_final_delivered',
      },
      {
        turnId: FOLDED_TURN_ID,
        status: 'completed',
        mergedTurnMeta: {
          supersededFinalDelivered: true,
          supersededFinalSourceTurnId: HOST_TURN_ID,
        },
      },
    ]);
  });

  it('keeps the pending veto until a folded successor clears, then settles an exact-final host', () => {
    const successorTaskId = `${CONVERSATION_ID}/task-folded-successor`;
    const h = createWorkerBridgeHarness({
      markers: [makeMarker({
        turnId: HOST_TURN_ID,
        sentAtMs: Date.parse('2026-12-01T16:26:41Z'),
        responseKind: 'final',
        messageId: 'om_final_host_before_successor_done',
      })],
    });
    h.queue.mark(HOST_TURN_ID, larkEnvelope(HOST_TURN_ID, 'Host work'), Date.parse('2026-12-01T16:21:00Z'));
    h.queue.mark(FOLDED_TURN_ID, larkEnvelope(FOLDED_TURN_ID, 'Folded work'), Date.parse('2026-12-01T16:26:34Z'));
    writePaired([
      userRecord(1, '2026-12-01T16:21:03Z', HOST_TURN_ID, 'Host work'),
      bgRunningRecord(2, '2026-12-01T16:24:50Z', `${CONVERSATION_ID}/task-host-before-fold`),
      userRecord(3, '2026-12-01T16:26:35Z', FOLDED_TURN_ID, 'Folded work'),
      bgRunningRecord(4, '2026-12-01T16:26:40Z', successorTaskId),
    ]);

    // This path deliberately reports live work without emitting while the
    // successor is pending. Once that exact task settles, the same host's
    // already-delivered final can be promoted without waiting for another send.
    expect(h.scope.hasLiveAntigravityPendingTasks()).toBe(true);
    expect(h.emittedTerminals).toEqual([]);

    appendPaired([
      bgDoneSystemRecord(5, '2026-12-01T16:27:00Z', successorTaskId, 'successor done'),
    ]);
    expect(h.scope.hasLiveAntigravityPendingTasks()).toBe(false);
    expect(h.emittedTerminals).toEqual([
      {
        turnId: HOST_TURN_ID,
        status: 'completed',
        outputDisposition: 'explicit_final_delivered',
      },
    ]);
  });
});

describe('Strict negative cases — never mask real interruptions or foreign/progress deliveries', () => {
  function runFoldedHostSettlement(opts: {
    markers: BridgeSendMarker[];
    records?: Record<string, unknown>[];
    cliId?: string;
    adoptMode?: boolean;
    hostDispatchAttempt?: number;
    flushTrailingFinal?: boolean;
  }) {
    const h = createWorkerBridgeHarness({
      markers: opts.markers,
      cliId: opts.cliId,
      adoptMode: opts.adoptMode,
      hostDispatchAttempt: opts.hostDispatchAttempt,
      screen: IDLE_FOOTER,
    });
    h.queue.mark(
      HOST_TURN_ID,
      larkEnvelope(HOST_TURN_ID, 'Execute multi-stage long workflow'),
      Date.parse('2026-12-01T16:21:00Z'),
      opts.hostDispatchAttempt,
    );
    h.queue.mark(
      FOLDED_TURN_ID,
      larkEnvelope(FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
      Date.parse('2026-12-01T16:26:34Z'),
    );
    writePaired(opts.records ?? buildProductionRecords({ includeManualSuspend: true }));
    h.scope.codexBridgeIngest({ flushAntigravityTrailingFinal: opts.flushTrailingFinal ?? true });
    h.scope.emitReadyCodexTurns();
    return h;
  }

  it('never promotes host when only progress/auxiliary/unclassified sends exist (no final)', () => {
    const h = runFoldedHostSettlement({
      markers: [
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T17:16:41Z'), responseKind: 'progress', messageId: 'om_prog' }),
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T17:16:42Z'), responseKind: 'auxiliary', messageId: 'om_aux' }),
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T17:16:43Z'), messageId: 'om_legacy' }),
      ],
    });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      errorCode: ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
      mergedTurnMeta: { supersededByTurnId: FOLDED_TURN_ID },
    });
  });

  it('never promotes host when final receipt belongs to a different turn (e.g. turn_folded)', () => {
    const h = runFoldedHostSettlement({
      markers: [
        makeMarker({ turnId: FOLDED_TURN_ID, sentAtMs: Date.parse('2026-12-01T17:16:41Z'), responseKind: 'final', messageId: 'om_folded_final' }),
        makeMarker({ turnId: 'om_unrelated', sentAtMs: Date.parse('2026-12-01T17:16:42Z'), responseKind: 'final', messageId: 'om_other_final' }),
      ],
    });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      errorCode: ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
      mergedTurnMeta: { supersededByTurnId: FOLDED_TURN_ID },
    });
  });

  it('never promotes host when final receipt belongs to a different dispatchAttempt', () => {
    const h = runFoldedHostSettlement({
      hostDispatchAttempt: 2,
      markers: [
        makeMarker({ turnId: HOST_TURN_ID, dispatchAttempt: 1, sentAtMs: Date.parse('2026-12-01T17:16:41Z'), responseKind: 'final', messageId: 'om_att_1' }),
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T17:16:42Z'), responseKind: 'final', messageId: 'om_att_none' }),
      ],
    });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      dispatchAttempt: 2,
      errorCode: ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
      mergedTurnMeta: { supersededByTurnId: FOLDED_TURN_ID },
    });
  });

  it.each([
    { label: 'missing messageId receipt', patch: { messageId: '' } },
    { label: 'terminalIndependent marker', patch: { terminalIndependent: true as const } },
    { label: 'replyCardResponseKind progress', patch: { replyCardResponseKind: 'progress' as const } },
    { label: 'different chat target', patch: { deliveryKind: 'detoured_send' as const, targetChatId: 'oc_other_chat' } },
    { label: 'different topic root', patch: { deliveryKind: 'detoured_send' as const, targetRootMessageId: 'om_other_root' } },
    { label: 'different sessionId', patch: { sessionId: 'sid-foreign' } },
    { label: 'sent before turn markTimeMs', patch: { sentAtMs: Date.parse('2026-12-01T16:20:00Z') } },
  ])('rejects invalid final marker ($label) and keeps host ambiguous', ({ patch }) => {
    const marker = makeMarker({
      turnId: HOST_TURN_ID,
      sentAtMs: Date.parse('2026-12-01T17:16:41Z'),
      responseKind: 'final',
      messageId: 'om_final_host',
      ...patch,
    });
    const h = runFoldedHostSettlement({ markers: [marker] });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      errorCode: ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
      mergedTurnMeta: { supersededByTurnId: FOLDED_TURN_ID },
    });
  });

  it('emits untyped structured_turn_aborted (never silently HOL-dropped) when non-adopt bg-task host hits ERROR_MESSAGE before USER_INPUT', () => {
    const records: Record<string, unknown>[] = [
      userRecord(205, '2026-12-01T16:21:03Z', HOST_TURN_ID, 'Execute multi-stage long workflow'),
      bgRunningRecord(233, '2026-12-01T16:24:50Z', `${CONVERSATION_ID}/task-bg-1`, 'bg_task_1'),
      { step_index: 234, created_at: '2026-12-01T16:25:00Z', source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'upstream gateway error' },
      userRecord(235, '2026-12-01T16:26:35Z', FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
      plannerRecord(244, '2026-12-01T16:27:51Z', 'Done'),
    ];
    const h = runFoldedHostSettlement({
      records,
      markers: [
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T16:25:10Z'), responseKind: 'final', messageId: 'om_final_host' }),
      ],
    });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      errorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({ status: 'ambiguous', errorCode: 'structured_turn_aborted' })).toBe(true);
  });

  it.each([
    { label: 'content-only PLANNER_RESPONSE status=ERROR', errRecord: plannerRecord(234, '2026-12-01T16:25:00Z', 'partial', 'ERROR') },
    { label: 'tool_calls PLANNER_RESPONSE status=FAILED', errRecord: { step_index: 234, created_at: '2026-12-01T16:25:00Z', source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'FAILED', tool_calls: [{ name: 'manage_task', args: {} }] } },
    { label: 'out-of-order lower step_index after ERROR_MESSAGE', errRecord: null },
    { label: 'mixed step-indexed and stepless ERROR_MESSAGE', errRecord: 'mixed' as const },
  ])('keeps error latch across $label and emits untyped structured_turn_aborted', ({ errRecord }) => {
    const records: Record<string, unknown>[] = [
      userRecord(205, '2026-12-01T16:21:03Z', HOST_TURN_ID, 'Execute multi-stage long workflow'),
      bgRunningRecord(233, '2026-12-01T16:24:50Z', `${CONVERSATION_ID}/task-bg-1`, 'bg_task_1'),
    ];
    if (errRecord === null) {
      records.push(
        { step_index: 234, created_at: '2026-12-01T16:25:00Z', source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'err' },
        // Out-of-order lower/equal step_index MUST NOT clear the error latch.
        plannerRecord(234, '2026-12-01T16:25:01Z', 'stale reply'),
      );
    } else if (errRecord === 'mixed') {
      records.push(
        { step_index: 234, created_at: '2026-12-01T16:25:00Z', source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'indexed err' },
        { created_at: '2026-12-01T16:25:01Z', source: 'SYSTEM', type: 'ERROR', status: 'DONE', content: 'stepless err' },
        plannerRecord(235, '2026-12-01T16:25:02Z', 'uncomparable reply'),
      );
    } else {
      records.push(errRecord);
    }
    records.push(
      userRecord(236, '2026-12-01T16:26:35Z', FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
      plannerRecord(244, '2026-12-01T16:27:51Z', 'Done'),
    );
    const h = runFoldedHostSettlement({
      records,
      markers: [
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T16:25:10Z'), responseKind: 'final', messageId: 'om_final_host' }),
      ],
    });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      errorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({ status: 'ambiguous', errorCode: 'structured_turn_aborted' })).toBe(true);
  });

  it.each([
    { label: 'bare post-fold ERROR_MESSAGE', trailing: [] as Record<string, unknown>[] },
    { label: 'post-fold ERROR_MESSAGE followed by GENERIC status=ERROR', trailing: [{ step_index: 306, created_at: '2026-12-01T17:17:08Z', source: 'TOOL', type: 'GENERIC', status: 'ERROR', content: 'tool failed' }] },
    { label: 'post-fold ERROR_MESSAGE followed by async SYSTEM_MESSAGE callback', trailing: [bgDoneSystemRecord(306, '2026-12-01T17:17:08Z', `${CONVERSATION_ID}/task-bg-4`, 'late notice')] },
    { label: 'post-fold ERROR_MESSAGE followed by newer USER_INPUT resetting live state', trailing: [userRecord(306, '2026-12-01T17:17:10Z', 'om_turn_third', 'Next turn')] },
  ])('refuses promotion and downgrades to structured_turn_aborted on $label', ({ trailing }) => {
    const records = [
      ...buildProductionRecords({
        includeManualSuspend: true,
        tailRecord: {
          step_index: 305,
          created_at: '2026-12-01T17:17:07Z',
          source: 'SYSTEM',
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          content: 'stream aborted unexpectedly',
        },
      }),
      ...trailing,
    ];
    const h = runFoldedHostSettlement({
      records,
      flushTrailingFinal: false,
      markers: [
        makeMarker({ turnId: HOST_TURN_ID, sentAtMs: Date.parse('2026-12-01T17:16:41Z'), responseKind: 'final', messageId: 'om_final_host' }),
      ],
    });
    expect(h.emittedTerminals[0]).toEqual({
      turnId: HOST_TURN_ID,
      status: 'ambiguous',
      errorCode: 'structured_turn_aborted',
    });
    expect(shouldNotifyTurnFailure({ status: 'ambiguous', errorCode: 'structured_turn_aborted' })).toBe(true);
  });

  it('never promotes antigravity_interrupted, cli_exit, failed, local turns, adopt mode, or other CLIs', () => {
    const marker = makeMarker({
      turnId: HOST_TURN_ID,
      sentAtMs: Date.parse('2026-12-01T17:16:41Z'),
      responseKind: 'final',
      messageId: 'om_final_host',
    });
    const baseTurn = {
      sessionId: SESSION_ID,
      chatId: CHAT_ID,
      rootMessageId: ROOT_MSG_ID,
      turnId: HOST_TURN_ID,
      markTimeMs: Date.parse('2026-12-01T16:21:00Z'),
      isLocal: false,
      terminalStatus: 'ambiguous' as const,
      terminalErrorCode: ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE,
    };

    expect(exactDeliveredFinalBridgeSendMarkers(baseTurn, [marker])).toHaveLength(1);
    expect(exactDeliveredFinalBridgeSendMarkers({ ...baseTurn, isLocal: true }, [marker])).toEqual([]);
    expect(resolveAntigravityFoldedHostDeliveredFinalMarkers({
      cliId: 'antigravity',
      adoptMode: false,
      turn: { ...baseTurn, isLocal: true },
      markers: [marker],
    })).toEqual([]);
    expect(resolveAntigravityFoldedHostDeliveredFinalMarkers({
      cliId: 'antigravity',
      adoptMode: false,
      turn: { ...baseTurn, terminalErrorCode: 'antigravity_interrupted' },
      markers: [marker],
    })).toEqual([]);
    expect(resolveAntigravityFoldedHostDeliveredFinalMarkers({
      cliId: 'antigravity',
      adoptMode: false,
      turn: { ...baseTurn, terminalErrorCode: 'cli_exit' },
      markers: [marker],
    })).toEqual([]);
    expect(resolveAntigravityFoldedHostDeliveredFinalMarkers({
      cliId: 'antigravity',
      adoptMode: false,
      turn: { ...baseTurn, terminalStatus: 'failed' },
      markers: [marker],
    })).toEqual([]);
    expect(resolveAntigravityFoldedHostDeliveredFinalMarkers({
      cliId: 'antigravity',
      adoptMode: true,
      turn: baseTurn,
      markers: [marker],
    })).toEqual([]);
    expect(resolveAntigravityFoldedHostDeliveredFinalMarkers({
      cliId: 'codex',
      adoptMode: false,
      turn: baseTurn,
      markers: [marker],
    })).toEqual([]);
  });
});

describe('Antigravity cold-resume restart interruption scan & journal recovery', () => {
  const RESUME_BEFORE_MS = Date.parse('2026-12-01T17:19:08Z');

  function runScan(beforeMs = RESUME_BEFORE_MS) {
    const scope: Record<string, any> = {
      restartInterruptionScanBeforeMs: beforeMs,
      restoredDeploymentTurnId: undefined,
      lastInitConfig: { cliId: 'antigravity' },
      pendingRestartInterruption: undefined,
      reportedInterruptedTaskIds: new Set<string>(),
      transcriptTailOffset,
      bridgeSpecFor,
      structuredBridgeIs: (id: string) => id === 'antigravity',
      drainAntigravityTranscriptForRestartScan,
      antigravityRestartTurnOpen,
      structuredTurnOpen,
      mergeInterruptedWork,
      withoutReportedTasks,
      hasInterruptedWork,
      log: vi.fn(),
    };
    const scan = loadWorkerFunction<(path: string, family: 'structured') => void>('scanRestartInterruption', scope);
    scan(fullPath, 'structured');
    return scope;
  }

  it('reports turnOpen=false after clean folded + final + manual_suspend sequence ending on BOTMUX_NOTHING_TO_SEND', () => {
    writePaired(buildProductionRecords({ includeManualSuspend: true }));
    const scope = runScan();
    expect(scope.pendingRestartInterruption).toBeUndefined();
    expect(scope.log).not.toHaveBeenCalledWith(expect.stringContaining('turnOpen=true'));
  });

  describe('subagent restart callbacks', () => {
    const child = 'agent-old';
    const at = '2026-12-01T17:00:00Z';
    const user = userRecord(0, at, HOST_TURN_ID, 'Start a child');
    const create = (step: number, id = child) => genericDoneRecord(step, at,
      `Created the following subagent:\n{"conversationId":"${id}"}`);
    const stop = (step: number) => bgDoneSystemRecord(step, at, 'system',
      '[Notice] All your subagents and background tasks have been stopped due to server restart.');
    const report = stepless(bgDoneSystemRecord(0, at, child, 'Child finished'));
    const scan = () => drainAntigravityTranscriptForRestartScan(fullPath, 0, RESUME_BEFORE_MS);

    it.each(['live', 'cold'])('flushes the held answer after a stepless stopped-child report in %s replay', mode => {
      writePaired([user, create(1), stop(2), plannerRecord(3, at, 'Answer after stop')]);
      const held = drainAntigravityTranscript(fullPath, 0);
      expect(held.state.provisionalFinal?.text).toBe('Answer after stop');
      appendPaired([report]);
      const result = mode === 'live'
        ? drainAntigravityTranscript(fullPath, held.newOffset, held.state, { flushTrailingFinal: true })
        : scan();
      expect(result.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Answer after stop']);
    });

    it.each(['live', 'cold'])('flushes a %s answer after a stepless report from a child folded before the stop', mode => {
      writePaired([user, create(1), userRecord(2, at, FOLDED_TURN_ID, 'Follow up'), stop(3),
        plannerRecord(4, at, 'Follow-up answer'), report]);
      const result = mode === 'live' ? drainAntigravityTranscript(fullPath, 0, {}, { flushTrailingFinal: true }) : scan();
      expect(result.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Follow-up answer']);
      if ('hasUnclosedTailActivity' in result) expect(antigravityRestartTurnOpen(result, RESUME_BEFORE_MS)).toBe(false);
    });

    it('keeps a folded child through an anonymous command cancellation', () => {
      writePaired([user, create(1), userRecord(2, at, FOLDED_TURN_ID, 'Follow up'),
        { ...bgDoneSystemRecord(3, at, child), content: 'Task was cancelled' },
        stop(4), plannerRecord(5, at, 'Follow-up answer'), report]);
      const result = drainAntigravityTranscript(fullPath, 0, {}, { flushTrailingFinal: true });
      expect(result.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Follow-up answer']);
    });

    it('keeps the owner floor for a stepless folded child when a stop arrives out of order', () => {
      writePaired([userRecord(5, at, HOST_TURN_ID, 'Start a child'), stepless(create(6)),
        userRecord(8, at, FOLDED_TURN_ID, 'Follow up'), stop(4), plannerRecord(9, at, 'Waiting for new information'), report]);
      const live = drainAntigravityTranscript(fullPath, 0, {}, { flushTrailingFinal: true });
      for (const result of [live, scan()]) {
        expect(result.state.releasedOrphanTaskIds ?? []).not.toContain(child);
        expect(result.events).toContainEqual(expect.objectContaining({ kind: 'cot', assistantMessage: 'Waiting for new information' }));
      }
    });

    it('isolates a child still open in cold history after its folded cursor entry was evicted', () => {
      const siblings = Array.from({ length: 256 }, (_, i) => `child-${i}`);
      writePaired([user, create(1), ...siblings.map((id, i) => create(i + 2, id)),
        userRecord(258, at, FOLDED_TURN_ID, 'Follow up'),
        { ...plannerRecord(259, at, ''), tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill', ConversationIds: siblings } }] },
        stop(260), plannerRecord(261, at, 'Follow-up answer'), report]);
      expect(scan().events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Follow-up answer']);
    });

    it.each(['report', 'kill', 'kill_all'])('settles a folded child on its normal %s before a later restart', action => {
      writePaired([user, create(1), userRecord(2, at, FOLDED_TURN_ID, 'Follow up')]);
      const detached = drainAntigravityTranscript(fullPath, 0);
      expect(detached.state.pendingSubagentIds).toBeUndefined();
      const settlement = action === 'report' ? report : {
        ...plannerRecord(3, at, ''), tool_calls: [{ name: 'manage_subagents', args: { Action: action, ConversationIds: [child] } }],
      };
      appendPaired([settlement, stop(4), plannerRecord(5, at, 'Waiting for new information'), report]);
      const result = drainAntigravityTranscript(fullPath, detached.newOffset, detached.state, { flushTrailingFinal: true });
      expect(result.state.releasedOrphanTaskIds ?? []).not.toContain(child);
      expect(result.events).toContainEqual(expect.objectContaining({
        kind: 'cot', assistantMessage: 'Waiting for new information',
      }));
    });

    it.each(['live', 'cold'])('isolates a stopped child whose creation record lands late in %s replay', mode => {
      writePaired([user, stop(2), plannerRecord(3, at, 'Answer after stop')]);
      const held = drainAntigravityTranscript(fullPath, 0);
      appendPaired([create(1), report]);
      const result = mode === 'live'
        ? drainAntigravityTranscript(fullPath, held.newOffset, held.state, { flushTrailingFinal: true })
        : scan();
      expect(result.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Answer after stop']);
    });

    it.each(['indexed', 'stepless'])('accepts a reused child ID and keeps its newer %s launch across a late stop', mode => {
      writePaired([user, create(1), stop(2), userRecord(5, at, FOLDED_TURN_ID, 'Restart the child'),
        mode === 'indexed' ? create(6) : stepless(create(6)), stop(4), create(3), plannerRecord(7, at, 'Waiting for child')]);
      const live = drainAntigravityTranscript(fullPath, 0, {}, { flushTrailingFinal: true });
      for (const result of [live, scan()]) {
        expect(result.state.pendingSubagentIds).toEqual([child]);
        expect(result.events.some(e => e.kind === 'assistant_final')).toBe(false);
      }
      appendPaired([report, plannerRecord(8, at, 'Child finished work')]);
      const done = drainAntigravityTranscript(fullPath, live.newOffset, live.state, { flushTrailingFinal: true });
      for (const result of [done, scan()]) {
        expect(result.state.pendingSubagentIds).toBeUndefined();
        expect(result.events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Child finished work']);
      }
    });
  });

  describe('baseline-existing cold resume with a journaled trailing final', () => {
    const now = Date.now();
    const tHost = now - 60_000;
    const tBg1 = now - 50_000;
    const tFolded = now - 40_000;
    const tBg1Done = now - 30_000;
    const tFinal = now - 10_000;
    const tBefore = now - 2_000;

    const runAttach = (
      records: Record<string, unknown>[],
      opts: {
        preAttachTurn?: { turnId: string; body: string; markTimeMs: number };
        journalTurn?: { turnId: string; body: string; markTimeMs: number };
        journalOffsetAtMark?: number;
        journalCursor?: BridgeTurnJournalEntry['antigravityCursor'];
        additionalJournalEntries?: BridgeTurnJournalEntry[];
      } = {},
    ) => {
      const journalTurn = opts.journalTurn ?? {
        turnId: FOLDED_TURN_ID,
        body: 'Quick status check while task 1 runs?',
        markTimeMs: tFolded - 500,
      };
      writePaired(records);
      const journalPath = join(tempRoot, `${SESSION_ID}.structured`);
      writeBridgeTurnJournal(journalPath, [{
        turnId: journalTurn.turnId,
        jsonlPath: fullPath,
        offsetAtMark: opts.journalOffsetAtMark ?? 0,
        ...(opts.journalCursor ? { antigravityCursor: opts.journalCursor } : {}),
        markTimeMs: journalTurn.markTimeMs,
        fingerprint: larkEnvelope(journalTurn.turnId, journalTurn.body),
      }, ...(opts.additionalJournalEntries ?? [])]);
      return attachJournal(journalPath, opts.preAttachTurn);
    };

    function attachJournal(journalPath: string, preAttachTurn?: { turnId: string; body: string; markTimeMs: number }) {
      const drainedEvents: Array<{ kind: string; text: string; timestampMs: number }> = [];
      const emitBatches: Array<Array<{ turnId: string; finalText?: string; terminalStatus?: string }>> = [];
      const recovery = { restored: 0 };
      const queue = new CodexBridgeQueue();
      if (preAttachTurn) {
        queue.mark(
          preAttachTurn.turnId,
          larkEnvelope(preAttachTurn.turnId, preAttachTurn.body),
          preAttachTurn.markTimeMs,
        );
      }
      const scope: Record<string, any> = {
        sessionId: SESSION_ID,
        lastInitConfig: { cliId: 'antigravity', adoptMode: false },
        restartInterruptionScanBeforeMs: tBefore,
        restartInterruptionScanEligible: true,
        restoredDeploymentTurnId: undefined,
        pendingRestartInterruption: undefined,
        reportedInterruptedTaskIds: new Set<string>(),
        codexBridgeQueue: queue,
        codexBridgeRolloutPath: undefined,
        codexBridgeOffset: 0,
        codexBridgePendingTail: '',
        codexBridgeBaselineDone: false,
        structuredBridgeRecoveryAttempted: false,
        structuredBridgeDriverState: undefined,
        ompQuietCandidateKey: undefined,
        ompQuietCandidateCompleteOffset: undefined,
        antigravityQuietCandidateKey: undefined,
        antigravityQuietCandidateCompleteOffset: undefined,
        antigravityFullUpgradeAttemptKey: undefined,
        codexBridgeUnprovenSession: undefined,
        codexSubagentLimitTracker: { clear: vi.fn() },
        clearCodexCapacityMonitor: vi.fn(),
        codexServiceTierTracker: { bind: vi.fn() },
        structuredBridgeIs: (id: string) => id === 'antigravity',
        nativeSessionForkPending: () => false,
        backend: null,
        OrcaBackend: class {},
        antigravityRecoveryAttachPath: (p: string) => p,
        structuredBridgeJournalPath: () => journalPath,
        codexAdoptJournalPath: () => undefined,
        selectRestorableBridgeTurns,
        readBridgeTurnJournal,
        planBridgeTurnRecovery,
        restoreCodexAdoptTurns: (...args: Parameters<typeof restoreCodexAdoptTurns>) => {
          const result = restoreCodexAdoptTurns(...args);
          recovery.restored = result.restored;
          return result;
        },
        selectStaleRestoredJournalTurns,
        shouldSynthesizeJournalInterruption,
        baselineJsonlCursor,
        transcriptTailOffset,
        bridgeSpecFor,
        drainAntigravityTranscriptForRestartScan,
        antigravityRestartTurnOpen,
        structuredTurnOpen,
        mergeInterruptedWork,
        withoutReportedTasks,
        hasInterruptedWork,
        structuredBridgeIngestPath: (p: string, off: number, opts?: {
          flushAntigravityTrailingFinal?: boolean;
          expectedAntigravityTrailingFinal?: { uuid: string; offset: number };
        }) => {
          const result = drainAntigravityTranscript(
            p,
            off,
            (scope.structuredBridgeDriverState as AntigravityTranscriptState | undefined) ?? {},
            {
            adoptMode: false,
            flushTrailingFinal: opts?.flushAntigravityTrailingFinal === true,
            expectedTrailingFinal: opts?.expectedAntigravityTrailingFinal,
          });
          drainedEvents.push(...result.events.map(event => ({ kind: event.kind, text: event.text, timestampMs: event.timestampMs })));
          return result;
        },
        emitReadyCodexTurns: vi.fn(() => {
          emitBatches.push(queue.drainEmittable().map(turn => ({
            turnId: turn.turnId,
            finalText: turn.finalText,
            terminalStatus: turn.terminalStatus,
          })));
        }),
        checkpointStructuredBridgeRecovery: vi.fn(),
        checkpointCodexAdoptRecovery: vi.fn(),
        idleDetector: { fireIdle: vi.fn() },
        codexBridgeStartTimer: vi.fn(),
        codexBridgeWatcher: null,
        fsWatch: () => ({ close: vi.fn() }),
        existsSync,
        statSync,
        send: vi.fn(),
        log: vi.fn(),
      };
      scope.scanRestartInterruption = loadWorkerFunction('scanRestartInterruption', scope);
      const attach = loadWorkerFunction<(path: string, mode: 'baseline-existing') => void>('codexBridgeAttach', scope);
      attach(fullPath, 'baseline-existing');
      return { scope, queue, drainedEvents, emitBatches, recovery };
    }

    describe('worker restart cursor', () => {
      const oldId = 'work/task-old';
      const body = 'Follow up';
      const at = (step: number) => new Date(tFolded + step * 100).toISOString();
      const user = (step: number) => userRecord(step, at(step), FOLDED_TURN_ID, body);
      const stop = (step: number) => bgDoneSystemRecord(step, at(step), 'system',
        '[Notice] All your subagents and background tasks have been stopped due to server restart.');

      function checkpointAtMark(markOffset: number, markTimeMs = tFolded) {
        const journalPath = join(tempRoot, 'worker-checkpoint.json');
        const queue = new CodexBridgeQueue();
        queue.mark(FOLDED_TURN_ID, larkEnvelope(FOLDED_TURN_ID, body), markTimeMs, undefined,
          { jsonlPath: fullPath, offsetAtMark: markOffset });
        return {
          journalPath,
          write(result: ReturnType<typeof drainAntigravityTranscript>) {
            loadWorkerFunction<(strict: boolean) => void>('checkpointStructuredBridgeRecovery', {
              structuredBridgeIs: (id: string) => id === 'antigravity',
              structuredBridgeJournalPath: () => journalPath,
              structuredBridgeRecoveryAttempted: true, structuredBridgeDriverState: result.state,
              codexBridgeRolloutPath: fullPath, codexBridgeOffset: result.newOffset, codexBridgeQueue: queue,
              checkpointCodexAdoptTurns,
            })(true);
            expect(readBridgeTurnJournal(journalPath).map(entry => entry.offsetAtMark)).toEqual([markOffset]);
          },
        };
      }

      it.each(['before', 'after'])('protects the anonymous wait when the first checkpoint is %s the folded input', order => {
        writePaired([userRecord(0, at(0), HOST_TURN_ID, 'Run build'), bgRunningRecord(1, at(1), oldId)]);
        const previous = drainAntigravityTranscript(fullPath, 0);
        const checkpoint = checkpointAtMark(previous.newOffset);
        if (order === 'before') checkpoint.write(previous);
        appendPaired([user(2)]);
        const folded = drainAntigravityTranscript(fullPath, previous.newOffset, previous.state);
        checkpoint.write(folded);
        appendPaired([
          stop(3), { ...bgRunningRecord(4, at(4), oldId), content: 'Tool is running as a background task' },
          bgDoneSystemRecord(5, at(5), oldId, 'Command stopped'), plannerRecord(6, at(6), 'Waiting for new command'),
        ]);
        const continuous = drainAntigravityTranscript(fullPath, folded.newOffset, folded.state, { flushTrailingFinal: true });
        const restarted = attachJournal(checkpoint.journalPath);
        expect(restarted.recovery.restored).toBe(1);
        const quiet = drainAntigravityTranscript(fullPath, restarted.scope.codexBridgeOffset,
          restarted.scope.structuredBridgeDriverState, { flushTrailingFinal: true });
        for (const state of [continuous.state, quiet.state]) expect(state.hasPendingAnonymousTask).toBe(true);
        expect([...continuous.events, ...restarted.drainedEvents, ...quiet.events].some(e => e.kind === 'assistant_final')).toBe(false);
      });

      it('skips a pre-stop RUNNING appended after the worker checkpoint', () => {
        writePaired([userRecord(0, at(0), HOST_TURN_ID, 'Run build'), bgRunningRecord(1, at(1), oldId), stop(5)]);
        const stopped = drainAntigravityTranscript(fullPath, 0);
        const checkpoint = checkpointAtMark(stopped.newOffset);
        checkpoint.write(stopped);
        appendPaired([user(6), bgRunningRecord(2, at(7), oldId), plannerRecord(8, at(8), 'Build was stopped')]);
        const continuous = drainAntigravityTranscript(fullPath, stopped.newOffset, stopped.state, { flushTrailingFinal: true });
        const restarted = attachJournal(checkpoint.journalPath);
        expect(restarted.recovery.restored).toBe(1);
        for (const state of [continuous.state, restarted.scope.structuredBridgeDriverState]) {
          expect(state.pendingTaskIds).toBeUndefined();
          expect(state.releasedOrphanTaskIds).toContain(oldId);
        }
        for (const events of [continuous.events, restarted.drainedEvents]) {
          expect(events.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual(['Build was stopped']);
        }
      });

      it('holds an unstamped reply whose checkpoint was taken after the cold scan cutoff', () => {
        writePaired([stop(5)]);
        const stopped = drainAntigravityTranscript(fullPath, 0);
        const checkpoint = checkpointAtMark(stopped.newOffset, tBefore + 1);
        checkpoint.write(stopped);
        appendPaired([{ ...user(6), created_at: undefined }, { ...plannerRecord(7, at(7), 'New reply'), created_at: undefined }]);
        const restarted = attachJournal(checkpoint.journalPath);
        expect(restarted.recovery.restored).toBe(1);
        expect(restarted.drainedEvents.some(event => event.kind === 'assistant_final')).toBe(false);
        const quiet = drainAntigravityTranscript(fullPath, restarted.scope.codexBridgeOffset,
          restarted.scope.structuredBridgeDriverState, { flushTrailingFinal: true });
        expect(quiet.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['New reply']);
      });
    });

    it('restores a clean final without masking a genuinely unfinished turn', () => {
      // Positive: cleanly completed turn suspended before the 2-tick quiet flush.
      const clean = runAttach([
        userRecord(205, new Date(tHost).toISOString(), HOST_TURN_ID, 'Execute multi-stage long workflow'),
        bgRunningRecord(233, new Date(tBg1).toISOString(), `${CONVERSATION_ID}/task-bg-1`, 'bg_task_1'),
        userRecord(235, new Date(tFolded).toISOString(), FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
        bgDoneSystemRecord(245, new Date(tBg1Done).toISOString(), `${CONVERSATION_ID}/task-bg-1`, 'done'),
        genericDoneRecord(302, new Date(tFinal - 1_000).toISOString(), 'botmux send --response-kind final'),
        plannerRecord(305, new Date(tFinal).toISOString(), 'BOTMUX_NOTHING_TO_SEND'),
      ]);
      expect(clean.scope.pendingRestartInterruption).toBeUndefined();
      expect(clean.recovery.restored).toBeGreaterThan(0);
      expect(clean.drainedEvents).toContainEqual(expect.objectContaining({
        kind: 'assistant_final',
        text: 'BOTMUX_NOTHING_TO_SEND',
      }));
      expect(clean.emitBatches.flat()).toContainEqual(expect.objectContaining({
        turnId: FOLDED_TURN_ID,
        finalText: 'BOTMUX_NOTHING_TO_SEND',
      }));
      expect(selectStaleRestoredJournalTurns(clean.queue.peek())).toEqual([]);
      expect(clean.scope.emitReadyCodexTurns).toHaveBeenCalled();

      // Negative: genuinely unfinished turn (missing step 305) MUST still report turnOpen=true.
      const unfinished = runAttach([
        userRecord(205, new Date(tHost).toISOString(), HOST_TURN_ID, 'Execute multi-stage long workflow'),
        bgRunningRecord(233, new Date(tBg1).toISOString(), `${CONVERSATION_ID}/task-bg-1`, 'bg_task_1'),
        userRecord(235, new Date(tFolded).toISOString(), FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
        bgDoneSystemRecord(245, new Date(tBg1Done).toISOString(), `${CONVERSATION_ID}/task-bg-1`, 'done'),
        genericDoneRecord(302, new Date(tFinal - 1_000).toISOString(), 'botmux send --response-kind final'),
      ]);
      expect(unfinished.scope.pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
      expect(unfinished.recovery.restored).toBeGreaterThan(0);
      expect(unfinished.emitBatches.flat()).toEqual([]);
    });

    it('re-anchors a persisted journal cursor when the transcript shrank while the worker was down', () => {
      const body = 'Quick status check while task 1 runs?';
      const result = runAttach([
        userRecord(10, new Date(tHost).toISOString(), FOLDED_TURN_ID, body),
        plannerRecord(11, new Date(tHost + 1_000).toISOString(), 'OLD_CONSUMED_REPLY'),
        userRecord(20, new Date(tFolded).toISOString(), FOLDED_TURN_ID, body),
        plannerRecord(21, new Date(tFinal).toISOString(), 'NEW_REPLY_AFTER_REBUILD'),
      ], {
        journalOffsetAtMark: 1_000_000,
        journalCursor: {
          transcriptPath: fullPath,
          transcriptFileIdentity: '1:old-inode',
          transcriptMaxStepIndex: 11,
          transcriptConsumedSteps: [
            { type: 'USER_INPUT', ranges: [{ start: 10, end: 10 }] },
            { type: 'PLANNER_RESPONSE', ranges: [{ start: 11, end: 11 }] },
          ],
          transcriptCursorComplete: true,
          releasedOrphanTaskIds: ['cid/task-released-A'],
        },
      });

      expect(result.recovery.restored).toBeGreaterThan(0);
      expect(result.drainedEvents).toContainEqual(expect.objectContaining({
        kind: 'assistant_final', text: 'NEW_REPLY_AFTER_REBUILD',
      }));
      expect(result.drainedEvents).not.toContainEqual(expect.objectContaining({
        text: 'OLD_CONSUMED_REPLY',
      }));
      expect(result.emitBatches.flat().filter(turn => turn.finalText === 'NEW_REPLY_AFTER_REBUILD'))
        .toHaveLength(1);
      expect(result.scope.codexBridgeOffset).toBeLessThan(1_000_000);
      expect(result.scope.structuredBridgeDriverState.transcriptGeneration).toBe(1);
      // Released-orphan provenance is part of the restored cursor and survives
      // the reanchor drain, so a late stale task notice stays isolated.
      expect(result.scope.structuredBridgeDriverState.releasedOrphanTaskIds)
        .toContain('cid/task-released-A');
    });

    it('uses the earliest consistent cursor for pending marks at different offsets', () => {
      const turnA = FOLDED_TURN_ID;
      const turnB = 'om_pending_b_after_shrink';
      const bodyA = 'Question A before shrink';
      const bodyB = 'Question B before shrink';
      const atA = tFolded;
      const atB = tFolded + 10_000;
      const earlyCursor: NonNullable<BridgeTurnJournalEntry['antigravityCursor']> = {
        transcriptPath: fullPath,
        transcriptFileIdentity: '1:shared-old-inode',
        transcriptMaxStepIndex: 2,
        transcriptConsumedSteps: [
          { type: 'USER_INPUT', ranges: [{ start: 1, end: 1 }] },
          { type: 'PLANNER_RESPONSE', ranges: [{ start: 2, end: 2 }] },
        ],
        transcriptTail: { start: 0, endOffset: 1000, sha256: '0'.repeat(64) },
        transcriptCursorComplete: true,
      };
      const laterCursor: NonNullable<BridgeTurnJournalEntry['antigravityCursor']> = {
        ...earlyCursor,
        transcriptMaxStepIndex: 21,
        transcriptConsumedSteps: [
          { type: 'USER_INPUT', ranges: [{ start: 1, end: 1 }, { start: 20, end: 20 }] },
          { type: 'PLANNER_RESPONSE', ranges: [{ start: 2, end: 2 }, { start: 21, end: 21 }] },
        ],
        transcriptTail: { start: 0, endOffset: 2000, sha256: '1'.repeat(64) },
      };
      const result = runAttach([
        userRecord(1, new Date(tHost).toISOString(), 'om_old', 'Already consumed history'),
        plannerRecord(2, new Date(tHost + 1000).toISOString(), 'OLD_CONSUMED_REPLY'),
        userRecord(20, new Date(atA).toISOString(), turnA, bodyA),
        plannerRecord(21, new Date(atA + 1000).toISOString(), 'PENDING_REPLY_A'),
        userRecord(30, new Date(atB).toISOString(), turnB, bodyB),
        plannerRecord(31, new Date(atB + 1000).toISOString(), 'PENDING_REPLY_B'),
      ], {
        journalTurn: { turnId: turnA, body: bodyA, markTimeMs: atA - 500 },
        journalOffsetAtMark: 1_000_000,
        journalCursor: earlyCursor,
        additionalJournalEntries: [{
          turnId: turnB,
          jsonlPath: fullPath,
          offsetAtMark: 1_100_000,
          markTimeMs: atB - 500,
          fingerprint: larkEnvelope(turnB, bodyB),
          antigravityCursor: laterCursor,
        }],
      });

      expect(result.recovery.restored).toBe(2);
      const delivered = result.emitBatches.flat();
      expect(delivered.filter(turn => turn.finalText === 'PENDING_REPLY_A')).toHaveLength(1);
      expect(delivered.filter(turn => turn.finalText === 'PENDING_REPLY_B')).toHaveLength(1);
      expect(result.drainedEvents).not.toContainEqual(expect.objectContaining({ text: 'OLD_CONSUMED_REPLY' }));
      expect(delivered.filter(turn => turn.finalText !== undefined)).toHaveLength(2);
    });

    it('does not bypass invalid-offset recovery for an incomplete persisted cursor', () => {
      const result = runAttach([
        userRecord(20, new Date(tFolded).toISOString(), FOLDED_TURN_ID, 'Quick status check while task 1 runs?'),
        plannerRecord(21, new Date(tFinal).toISOString(), 'MUST_NOT_USE_INCOMPLETE_CURSOR'),
      ], {
        journalOffsetAtMark: 1_000_000,
        journalCursor: {
          transcriptPath: fullPath,
          transcriptFileIdentity: '1:old-inode',
          transcriptMaxStepIndex: 11,
          transcriptCursorComplete: false,
        },
      });
      expect(result.recovery.restored).toBe(0);
      expect(result.drainedEvents).toEqual([]);
      expect(result.scope.codexBridgeOffset).toBe(statSync(fullPath).size);
    });

    it('does not let a verified pre-restart candidate flush a marked post-restart successor final', () => {
      const postRestartTurnId = 'om_after_resume_quiet_window';
      const postRestartCandidate = 'New turn candidate still waiting for quiet confirmation';
      const result = runAttach([
        userRecord(1, new Date(tHost).toISOString(), HOST_TURN_ID, 'Old question'),
        plannerRecord(2, new Date(tHost + 1_000).toISOString(), 'old complete answer'),
        userRecord(3, new Date(tBefore + 1_000).toISOString(), postRestartTurnId, 'New input after resume'),
        plannerRecord(4, new Date(tBefore + 2_000).toISOString(), postRestartCandidate),
      ], {
        journalTurn: {
          turnId: HOST_TURN_ID,
          body: 'Old question',
          markTimeMs: tHost - 500,
        },
        preAttachTurn: {
          turnId: postRestartTurnId,
          body: 'New input after resume',
          markTimeMs: tBefore + 500,
        },
      });

      expect(result.scope.pendingRestartInterruption).toBeUndefined();
      expect(result.recovery.restored).toBeGreaterThan(0);
      expect(result.emitBatches.flat()).toContainEqual(expect.objectContaining({
        turnId: HOST_TURN_ID,
        finalText: 'old complete answer',
      }));
      expect(result.emitBatches.flat().some(turn => turn.turnId === postRestartTurnId)).toBe(false);
      expect(result.drainedEvents).not.toContainEqual(expect.objectContaining({
        kind: 'assistant_final',
        text: postRestartCandidate,
      }));
      const successor = result.queue.peek().find(turn => turn.turnId === postRestartTurnId);
      expect(successor?.started).toBe(true);
      expect(successor?.finalText).toBeUndefined();

      // The blocked cold flush must not drop the successor candidate: a later
      // viewport-confirmed quiet flush still releases exactly this retained state.
      const quiet = drainAntigravityTranscript(
        fullPath,
        result.scope.codexBridgeOffset,
        result.scope.structuredBridgeDriverState,
        { flushTrailingFinal: true },
      );
      expect(quiet.events).toContainEqual(expect.objectContaining({
        kind: 'assistant_final',
        text: postRestartCandidate,
      }));
    });
  });

  it('reports turnOpen=false for a normal completed single turn with trailing CHECKPOINT, pure Reminder, or post-restart torn tail', () => {
    const records = [
      userRecord(1, '2026-12-01T16:00:00Z', HOST_TURN_ID, 'Simple task'),
      genericDoneRecord(2, '2026-12-01T16:00:05Z', 'tool output'),
      plannerRecord(3, '2026-12-01T16:00:08Z', 'Finished.'),
      { step_index: 4, created_at: '2026-12-01T16:00:09Z', type: 'CHECKPOINT', status: 'DONE' },
      reminderSystemRecord(5, '2026-12-01T16:00:10Z', 'stay concise'),
      // Explicit post-restart record followed by a torn line belonging to the resumed process:
      userRecord(6, '2026-12-01T17:19:09Z', 'om_after_resume', 'Resumed follow-up'),
    ];
    writeFileSync(fullPath, `${records.map(r => JSON.stringify(r)).join('\n')}\n{"step_index":7,"type":"GENERIC","status":"RUN`);
    const scope = runScan();
    expect(scope.pendingRestartInterruption).toBeUndefined();
  });

  it('reports turnOpen=false when a transient error recovered at a strictly newer step_index before completion', () => {
    writePaired([
      userRecord(1, '2026-12-01T16:00:00Z', HOST_TURN_ID, 'Retryable task'),
      { step_index: 2, created_at: '2026-12-01T16:00:05Z', type: 'ERROR_MESSAGE', status: 'DONE', content: 'transient retry' },
      plannerRecord(3, '2026-12-01T16:00:08Z', 'Recovered and finished.'),
    ]);
    expect(runScan().pendingRestartInterruption).toBeUndefined();
  });

  it('ignores post-restart records stamped at/after beforeMs so a new turn neither hides nor fabricates interruption', () => {
    writePaired([
      ...buildProductionRecords({ includeManualSuspend: true }),
      userRecord(306, '2026-12-01T17:19:08Z', 'om_post_resume', 'New message after resume'),
    ]);
    expect(runScan().pendingRestartInterruption).toBeUndefined();

    writePaired([
      userRecord(1, '2026-12-01T17:15:00Z', HOST_TURN_ID, 'Interrupted turn'),
      genericDoneRecord(2, '2026-12-01T17:15:05Z', 'partial tool output'),
      plannerRecord(3, '2026-12-01T17:19:09Z', 'Resumed process reply'),
    ]);
    expect(runScan().pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
  });

  it('retires a uniquely attributable folded host task on a legacy single-task cancellation', () => {
    writePaired([
      userRecord(1, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Run one background task'),
      bgRunningRecord(2, '2026-12-01T17:00:05Z', `${CONVERSATION_ID}/task-cancel-one`),
      userRecord(3, '2026-12-01T17:00:10Z', FOLDED_TURN_ID, 'Folded follow-up'),
      {
        step_index: 4,
        created_at: '2026-12-01T17:00:15Z',
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: 'Task was cancelled',
      },
      plannerRecord(5, '2026-12-01T17:00:20Z', 'Folded answer'),
    ]);
    const scan = drainAntigravityTranscriptForRestartScan(fullPath, 0, RESUME_BEFORE_MS);
    expect(scan.events).toContainEqual(expect.objectContaining({
      kind: 'assistant_final',
      text: 'Folded answer',
    }));
    expect(antigravityRestartTurnOpen(scan, RESUME_BEFORE_MS)).toBe(false);
    expect(runScan().pendingRestartInterruption).toBeUndefined();
  });

  it('keeps a single-task cancellation ambiguous when two folded host tasks are still open', () => {
    writePaired([
      userRecord(1, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Run two background tasks'),
      bgRunningRecord(2, '2026-12-01T17:00:05Z', `${CONVERSATION_ID}/task-cancel-a`),
      bgRunningRecord(3, '2026-12-01T17:00:06Z', `${CONVERSATION_ID}/task-cancel-b`),
      userRecord(4, '2026-12-01T17:00:10Z', FOLDED_TURN_ID, 'Folded follow-up'),
      {
        step_index: 5,
        created_at: '2026-12-01T17:00:15Z',
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: 'Task was cancelled',
      },
      plannerRecord(6, '2026-12-01T17:00:20Z', 'Folded answer'),
    ]);
    const scan = drainAntigravityTranscriptForRestartScan(fullPath, 0, RESUME_BEFORE_MS);
    expect(scan.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(antigravityRestartTurnOpen(scan, RESUME_BEFORE_MS)).toBe(true);
  });

  it('uses the same pure-stepless error recovery semantics for live delivery and restart scan', () => {
    writePaired([
      stepless(userRecord(0, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Legacy question')),
      {
        created_at: '2026-12-01T17:00:05Z',
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        content: 'Transient legacy error',
      },
      stepless(plannerRecord(0, '2026-12-01T17:00:10Z', 'Recovered answer')),
    ]);
    const live = drainAntigravityTranscript(fullPath, 0, {}, { flushTrailingFinal: true });
    expect(live.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual([
      'Recovered answer',
    ]);
    const scan = drainAntigravityTranscriptForRestartScan(fullPath, 0, RESUME_BEFORE_MS);
    expect(scan.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual([
      'Recovered answer',
    ]);
    expect(antigravityRestartTurnOpen(scan, RESUME_BEFORE_MS)).toBe(false);
    expect(runScan().pendingRestartInterruption).toBeUndefined();
  });

  it.each([
    {
      label: 'crashed right after folded step 244 while host bg_task_1 is STILL RUNNING (no step 245)',
      records: buildProductionRecords({ includeManualSuspend: false }).slice(0, 5),
      beforeMs: Date.parse('2026-12-01T16:28:10Z'),
    },
    {
      label: 'suspended mid-turn before step=305 PLANNER_RESPONSE (right after botmux suspend)',
      records: buildProductionRecords({ includeManualSuspend: true, tailRecord: null }),
    },
    {
      label: 'background task still RUNNING with only waiting narration',
      records: [
        userRecord(1, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Run build'),
        bgRunningRecord(2, '2026-12-01T17:00:05Z', `${CONVERSATION_ID}/task-still-running`, 'build'),
        plannerRecord(3, '2026-12-01T17:00:06Z', 'Waiting for background build...'),
      ],
    },
    {
      label: 'subagent still pending with only waiting narration',
      records: [
        userRecord(1, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Review PR'),
        genericDoneRecord(2, '2026-12-01T17:00:05Z', 'Created the following subagent:\n{"conversationId":"sub-live-1"}'),
        plannerRecord(3, '2026-12-01T17:00:06Z', 'Waiting for reviewer subagent...'),
      ],
    },
    {
      label: 'crashed right after background task completion SYSTEM_MESSAGE before planner replied',
      records: buildProductionRecords({ includeManualSuspend: false, tailRecord: null }).slice(0, -1),
    },
    {
      label: 'ended on unrecovered ERROR_MESSAGE',
      records: buildProductionRecords({
        includeManualSuspend: true,
        tailRecord: {
          step_index: 305,
          created_at: '2026-12-01T17:17:07Z',
          source: 'SYSTEM',
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          content: 'fatal model error',
        },
      }),
    },
    {
      label: 'pure legacy error discards an older candidate without a recovery reply',
      records: [
        stepless(userRecord(0, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Legacy question')),
        stepless(plannerRecord(0, '2026-12-01T17:00:04Z', 'Stale answer from before the error')),
        {
          created_at: '2026-12-01T17:00:05Z',
          source: 'SYSTEM',
          type: 'ERROR_MESSAGE',
          status: 'DONE',
          content: 'Unrecovered legacy error',
        },
      ],
    },
    {
      label: 'ended on non-DONE PLANNER_RESPONSE (status=RUNNING)',
      records: buildProductionRecords({
        includeManualSuspend: true,
        tailRecord: plannerRecord(305, '2026-12-01T17:17:07Z', 'Partial output...', 'RUNNING'),
      }),
    },
    {
      label: 'ended on empty content-only PLANNER_RESPONSE',
      records: buildProductionRecords({
        includeManualSuspend: true,
        tailRecord: plannerRecord(305, '2026-12-01T17:17:07Z', '   ', 'DONE'),
      }),
    },
    {
      label: 'crashed right after USER_INPUT with no response',
      records: [userRecord(1, '2026-12-01T17:15:00Z', HOST_TURN_ID, 'Just submitted')],
    },
    {
      label: 'empty USER_INPUT followed by GENERIC + ERROR_MESSAGE after a prior completed final',
      records: [
        plannerRecord(100, '2026-12-01T17:00:00Z', 'Prior answer'),
        { step_index: 101, created_at: '2026-12-01T17:01:00Z', source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '' },
        genericDoneRecord(102, '2026-12-01T17:01:05Z', 'started tool'),
        { step_index: 103, created_at: '2026-12-01T17:01:06Z', source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'err' },
      ],
    },
  ])('still reports turnOpen=true for genuinely unfinished transcript ($label)', ({ records, beforeMs }) => {
    writePaired(records);
    expect(runScan(beforeMs ?? RESUME_BEFORE_MS).pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
  });

  it('still reports turnOpen=true on a torn trailing JSONL line or untimestamped pre-restart error', () => {
    const lines = buildProductionRecords({ includeManualSuspend: true }).map(rec => JSON.stringify(rec)).join('\n');
    writeFileSync(fullPath, `${lines}\n{"step_index":306,"type":"GENERIC","status":"RUN`);
    expect(runScan().pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });

    // Untimestamped pre-restart ERROR_MESSAGE + torn line when beforeMs < Date.now() must NOT flip sawPostRestartRecord.
    const pastBeforeMs = Date.now() - 5_000;
    const completedBefore = [
      userRecord(1, new Date(pastBeforeMs - 20_000).toISOString(), HOST_TURN_ID, 'Work'),
      plannerRecord(2, new Date(pastBeforeMs - 10_000).toISOString(), 'Done'),
      { step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', content: 'untimestamped error' },
    ];
    writeFileSync(fullPath, `${completedBefore.map(r => JSON.stringify(r)).join('\n')}\n{"step_index":4,"type":"GENERIC","status":"RUN`);
    expect(runScan(pastBeforeMs).pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
  });

  it('detects an open turn when transcriptTailOffset starts mid-turn after USER_INPUT', () => {
    const records = [
      userRecord(1, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Long turn'),
      genericDoneRecord(2, '2026-12-01T17:00:05Z', 'x'.repeat(200)),
      genericDoneRecord(3, '2026-12-01T17:00:10Z', 'still working on tools'),
    ];
    writePaired(records);
    const firstLineLen = Buffer.byteLength(`${JSON.stringify(records[0])}\n`, 'utf8');
    const scan = drainAntigravityTranscriptForRestartScan(fullPath, firstLineLen, RESUME_BEFORE_MS);
    expect(antigravityRestartTurnOpen(scan, RESUME_BEFORE_MS)).toBe(true);
  });

  it('does not misreport interruption on cold resume after schedule(TimerCondition="any") was silently cancelled by command completion, while keeping turnOpen=true if timer fired first', () => {
    const cmdId = `${CONVERSATION_ID}/task-184`;
    const timerId = `${CONVERSATION_ID}/task-196`;
    const commonPrefix = [
      userRecord(182, '2026-12-01T17:00:00Z', HOST_TURN_ID, 'Run command and wait'),
      {
        step_index: 183,
        created_at: '2026-12-01T17:00:01Z',
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'bun run build' } }],
      },
      bgRunningRecord(184, '2026-12-01T17:00:02Z', cmdId, 'bun run build'),
      {
        step_index: 195,
        created_at: '2026-12-01T17:00:03Z',
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{
          name: 'schedule',
          args: { DurationSeconds: 20, Prompt: 'Check build', TimerCondition: 'any' },
        }],
      },
      bgRunningRecord(196, '2026-12-01T17:00:04Z', timerId, 'Timer: 20s, Prompt: Check build'),
      plannerRecord(197, '2026-12-01T17:00:05Z', 'Waiting for build...'),
    ];

    // Command finishes before timer -> timer silently cancelled -> cold resume must report clean idle.
    writePaired([
      ...commonPrefix,
      bgDoneSystemRecord(198, '2026-12-01T17:00:12Z', cmdId),
      plannerRecord(199, '2026-12-01T17:00:13Z', 'BOTMUX_NOTHING_TO_SEND'),
    ]);
    expect(runScan().pendingRestartInterruption).toBeUndefined();

    // Control invariant: timer fires FIRST while real command task-184 is STILL RUNNING -> turnOpen=true.
    writePaired([
      ...commonPrefix,
      bgDoneSystemRecord(198, '2026-12-01T17:00:24Z', timerId, 'Check build'),
      plannerRecord(199, '2026-12-01T17:00:25Z', 'Build still running...'),
    ]);
    expect(runScan().pendingRestartInterruption).toEqual({ turnOpen: true, tasks: [] });
  });
});
