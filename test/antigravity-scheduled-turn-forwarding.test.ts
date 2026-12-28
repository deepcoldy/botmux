import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexBridgeQueue, codexBridgeEventRolloutOffset } from '../src/services/codex-bridge-queue.js';
import { BridgeTurnQueue } from '../src/services/bridge-turn-queue.js';
import {
  drainAntigravityTranscript,
  reconcileAntigravityDaemonHistory,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import {
  attributableBridgeReplyMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  composeFailedBridgeFallbackContent,
  isBridgeNothingToSendFinal,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import { bridgeTurnOutcome } from '../src/utils/usage-limit-tracker.js';
import {
  deleteScheduledTaskAnchor,
  markScheduledTaskFired,
  markScheduledTaskPendingCancel,
  markScheduledTaskWaitOriginEmitted,
  readScheduledTaskAnchorAttempts,
  readScheduledTaskAnchorState,
  readScheduledTaskAnchors,
  upsertScheduledTaskAnchor,
} from '../src/services/bridge-scheduled-anchors.js';
import {
  AntigravityBackgroundReplyPreview,
  isAntigravityOneShotScheduleWaitPlaceholder,
  shouldSuppressAntigravityOneShotScheduleFallback,
} from '../src/services/antigravity-background-reply.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createEmitHarness(opts: {
  zeroPrompt: boolean;
  adoptMode?: boolean;
  apiOnly?: boolean;
  replyDelivery?: 'send' | 'transcript';
  followUpReply?: boolean;
  frozenImReplyTurn?: (turnId: string) => boolean;
  antigravityBackgroundReplyPreview?: AntigravityBackgroundReplyPreview;
  markers?: BridgeSendMarker[];
  sessionDataDir?: string;
}) {
  const queue = new CodexBridgeQueue(Date.now);
  const claudeQueue = new BridgeTurnQueue();
  const sent: any[] = [];
  const emittedTerminals: any[] = [];
  const scope: Record<string, any> = {
    sessionId: 'sess-agy-cron',
    lastInitConfig: {
      cliId: 'antigravity',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      adoptMode: opts.adoptMode === true,
      ...(opts.apiOnly === true ? { apiOnly: true } : {}),
      promptInjection: opts.zeroPrompt ? 'none' : 'default',
      ...(opts.followUpReply === true ? { followUpReply: true } : {}),
    },
    ...(opts.antigravityBackgroundReplyPreview ? { antigravityBackgroundReplyPreview: opts.antigravityBackgroundReplyPreview } : {}),
    cliSpawnGeneration: 1,
    bridgeQueue: claudeQueue,
    codexBridgeQueue: queue,
    recoverTraexQuotaTurn: () => false,
    checkpointCodexAdoptRecovery: vi.fn(),
    checkpointStructuredBridgeRecovery: vi.fn(),
    armPostTerminalInputFence: vi.fn(),
    isExistingAppServerSharedBridge: () => false,
    zeroPromptTerminalSync: () => opts.zeroPrompt && opts.adoptMode !== true,
    structuredBridgeIs: (id: string) => id === 'antigravity',
    antigravityBridgeState: () => ({}),
    readSendMarkers: () => opts.markers ?? [],
    attributableBridgeReplyMarkers,
    bridgeGateInputForTurn,
    composeFailedBridgeFallbackContent,
    structuredFallbackKind,
    emptyCompletedBridgeFallbackContent: () => 'empty completed fallback',
    bridgePostText,
    bridgeTurnOutcome,
    isBridgeNothingToSendFinal,
    replyDeliveryMode: () => opts.replyDelivery ?? (opts.zeroPrompt ? 'transcript' : 'send'),
    foldReplyEnabled: () => opts.followUpReply === true,
    shouldSuppressStructuredFallback,
    deliveredFinalFailureNoticeSuppressed: () => false,
    frozenImReplyTurn: opts.frozenImReplyTurn ?? (() => false),
    modelRemovalReceiptKey: () => 'k',
    modelRemovalReceipts: new Map(),
    isModelRemovalAbort: () => false,
    notifyExplicitRepliesObserved: vi.fn(),
    attributableExplicitReplyMarkersForTurnWindow: () => [],
    usageLimitTracker: { noteTurnCompleted: vi.fn() },
    send: vi.fn((msg: any) => sent.push(msg)),
    releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
    retireRpcLifecycleFromStructuredTerminal: vi.fn(),
    emitTurnTerminal: vi.fn((...args: any[]) => emittedTerminals.push(args)),
    retireStructuredTurnAttribution: vi.fn(),
    truncatePreambleText: (text: string, length: number) => text.slice(0, length),
    LOCAL_TURN_USER_MAX: 1000,
    LOCAL_TURN_ASSISTANT_MAX: 6000,
    log: vi.fn(),
    readScheduledTaskAnchorAttempts,
    readScheduledTaskAnchorState,
    readScheduledTaskAnchors,
    upsertScheduledTaskAnchor,
    markScheduledTaskWaitOriginEmitted,
    markScheduledTaskFired,
    markScheduledTaskPendingCancel,
    deleteScheduledTaskAnchor,
    scheduledAnchorsRestored: false,
  };
  scope.formatLocalTurnFields = loadWorkerFunction('formatLocalTurnFields', scope);
  scope.scheduledTaskAnchorsFilePath = () =>
    opts.sessionDataDir ? join(opts.sessionDataDir, 'turn-marks', 'sess-agy-cron.cron-anchors.json') : undefined;
  scope.currentScheduledAnchorWriterGeneration = loadWorkerFunction('currentScheduledAnchorWriterGeneration', scope);
  scope.persistScheduledTaskAnchor = loadWorkerFunction('persistScheduledTaskAnchor', scope);
  scope.persistScheduledTaskWaitOrigin = loadWorkerFunction('persistScheduledTaskWaitOrigin', scope);
  scope.persistScheduledTaskFired = loadWorkerFunction('persistScheduledTaskFired', scope);
  scope.scheduledTaskFiredDurably = loadWorkerFunction('scheduledTaskFiredDurably', scope);
  scope.persistScheduledTaskPendingCancel = loadWorkerFunction('persistScheduledTaskPendingCancel', scope);
  scope.removePersistedScheduledTaskAnchor = loadWorkerFunction('removePersistedScheduledTaskAnchor', scope);
  scope.syncCronTaskAnchorsToDaemon = loadWorkerFunction('syncCronTaskAnchorsToDaemon', scope);
  scope.restoreScheduledTaskAnchorsOnce = loadWorkerFunction('restoreScheduledTaskAnchorsOnce', scope);
  scope.emittedOneShotScheduleOriginTerminals = new Set<string>();
  scope.oneShotScheduleOriginKey = loadWorkerFunction('oneShotScheduleOriginKey', scope);
  scope.oneShotScheduleOriginProofKey = loadWorkerFunction('oneShotScheduleOriginProofKey', scope);
  scope.oneShotScheduleOriginAttemptFromProofKey = loadWorkerFunction('oneShotScheduleOriginAttemptFromProofKey', scope);
  scope.flushRetiredOneShotScheduleOwners = loadWorkerFunction('flushRetiredOneShotScheduleOwners', scope);
  scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
  queue.setScheduledTaskAnchorObserver(
    (taskId, anchor, dispatchAttempt) => {
      scope.persistScheduledTaskAnchor(taskId, anchor, dispatchAttempt);
      scope.syncCronTaskAnchorsToDaemon();
    },
    (taskId, expected) => {
      scope.removePersistedScheduledTaskAnchor(taskId, expected);
      scope.syncCronTaskAnchorsToDaemon();
    },
    (taskId) => {
      scope.persistScheduledTaskFired(taskId);
    },
    (owner) => {
      scope.persistScheduledTaskPendingCancel(owner);
    },
  );
  return { scope, queue, sent, emittedTerminals };
}

describe('Antigravity native scheduled turn forwarding', () => {
  it('routes recurring IsDaemon schedule replies to their create-time topic in zero-prompt mode without terminalLocal, and survives worker restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-sched-e2e-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'transcript.jsonl');
    const convId = 'ac7c5a4a-5f20-4c73-8412-25b05afb0d9e';
    const cronId = `${convId}/task-8486`;
    const baseMs = Date.UTC(2026, 11, 8, 11, 47, 0);
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1_000).toISOString();

    const h1 = createEmitHarness({ zeroPrompt: true, sessionDataDir: dir });
    h1.queue.setLocalTurns(true, baseMs);
    h1.queue.mark('om_origin_topic', '每 30 分钟巡检一次', baseMs);

    const turn1Lines = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(1), content: '<USER_REQUEST>\n每 30 分钟巡检一次\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts(2),
        tool_calls: [{ name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '巡检' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: ts(3),
        content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: */30 * * * *, Prompt: 巡检\n`,
      },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(4), content: '已为你配置好定时巡检。' },
    ];
    writeFileSync(transcriptPath, turn1Lines.map(r => JSON.stringify(r)).join('\n') + '\n');

    let state: AntigravityTranscriptState = {};
    const d1 = drainAntigravityTranscript(transcriptPath, 0, state, { flushTrailingFinal: true });
    state = d1.state;
    h1.queue.ingest(d1.events);
    h1.scope.emitReadyCodexTurns();

    // Anchor was persisted to disk and synced to daemon.
    expect(h1.sent.find(m => m.type === 'cron_task_anchors_sync')).toEqual({
      type: 'cron_task_anchors_sync',
      anchors: [{ taskId: cronId, turnId: 'om_origin_topic' }],
    });
    expect(h1.sent.find(m => m.type === 'final_output')).toMatchObject({
      type: 'final_output',
      turnId: 'om_origin_topic',
      content: '已为你配置好定时巡检。',
    });

    // Simulate worker restart before the first cron iteration fires:
    // new worker restores .cron-anchors.json and baselines at d1.newOffset (EOF).
    const h2 = createEmitHarness({ zeroPrompt: true, sessionDataDir: dir });
    h2.queue.setLocalTurns(true, baseMs + 1_000);
    h2.scope.restoreScheduledTaskAnchorsOnce();
    expect(h2.queue.scheduledTaskAnchor(cronId)).toBe('om_origin_topic');

    const cronFireLines = [
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: ts(1800),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(1800)} sender=${cronId} priority=MESSAGE_PRIORITY_HIGH content=【定时巡检】 (iteration 1)\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(1805), content: '【巡检 20:01】全区平稳（0 报错）。' },
    ];
    writeFileSync(transcriptPath, [...turn1Lines, ...cronFireLines].map(r => JSON.stringify(r)).join('\n') + '\n');

    const d2 = drainAntigravityTranscript(transcriptPath, d1.newOffset, {}, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: h2.queue.scheduledTaskIds(),
    });
    h2.queue.ingest(d2.events);
    h2.scope.emitReadyCodexTurns();

    const finals = h2.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      type: 'final_output',
      turnId: `scheduled-${cronId}@step-4`,
      replyTurnId: 'om_origin_topic',
      content: '【巡检 20:01】全区平稳（0 报错）。',
    });
    // Critical: daemon drops terminalLocal on scheduled-* turns, so it must NOT be set.
    expect(finals[0].terminalLocal).toBeUndefined();
    expect(finals[0].kind).toBeUndefined();
    expect(h2.emittedTerminals).toEqual([]);
  });

  it('forwards scheduled replies in default send mode while honoring BOTMUX_NOTHING_TO_SEND suppression', () => {
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send' });
    h.queue.restoreScheduledTaskAnchors(new Map([['cid/task-1', 'om_topic_send']]));
    h.queue.ingest([
      { uuid: 's1', timestampMs: 1_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: 'cid/task-1', scheduledFireId: 'fire-1' },
      { uuid: 'f1', timestampMs: 1_010, kind: 'assistant_final', text: '告警：接口错误率上升。' },
      { uuid: 's2', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: 'cid/task-1', scheduledFireId: 'fire-2' },
      { uuid: 'f2', timestampMs: 2_010, kind: 'assistant_final', text: 'BOTMUX_NOTHING_TO_SEND' },
    ]);
    h.scope.emitReadyCodexTurns();

    const finals = h.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      type: 'final_output',
      turnId: 'scheduled-fire-1',
      replyTurnId: 'om_topic_send',
      content: '告警：接口错误率上升。',
    });
    expect(finals[0].kind).toBeUndefined();
    expect(finals[0].terminalLocal).toBeUndefined();
    expect(h.emittedTerminals).toEqual([]);
  });

  it('flushes an autonomous scheduled turn on quiet tick after worker reattach even when the standing cron remains in the TUI footer, while extra footer tasks still hold', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-sched-quiet-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'transcript.jsonl');
    const convId = 'ac7c5a4a-5f20-4c73-8412-25b05afb0d9e';
    const cronId = `${convId}/task-8486`;
    const baseMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1_000).toISOString();

    const h = createEmitHarness({ zeroPrompt: true, sessionDataDir: dir });
    h.queue.restoreScheduledTaskAnchors(new Map([[cronId, 'om_origin_topic']]));

    const records = [
      {
        step_index: 10,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: ts(1),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(1)} sender=${cronId} priority=MESSAGE_PRIORITY_HIGH content=【定时巡检】\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(5), content: '【巡检】重启 reattach 后静默期刷新成功。' },
    ];
    writeFileSync(transcriptPath, records.map(r => JSON.stringify(r)).join('\n') + '\n');

    let driverState: AntigravityTranscriptState = {};
    const drained = drainAntigravityTranscript(transcriptPath, 0, driverState, {
      knownScheduledTaskIds: h.queue.scheduledTaskIds(),
    });
    driverState = drained.state;
    h.queue.ingest(drained.events);
    expect(driverState.provisionalFinal?.text).toBe('【巡检】重启 reattach 后静默期刷新成功。');

    let currentScreen = '❯ \n? for shortcuts   1 background task';
    let flushedCount = 0;
    const quietScope: Record<string, any> = {
      ...h.scope,
      antigravityPendingRebind: false,
      antigravityBridgeState: () => driverState,
      backend: { isReattach: true },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      cliAdapter: {
        busyPattern: /esc to cancel/i,
        readyPattern: /\? for shortcuts/,
      },
      captureAntigravityFooterScreen: () => currentScreen,
      busyProbeRegion: (s: string) => s,
      isAntigravityInterruptedScreen: () => false,
      stripAnsiScreenText: (s: string) => s,
      parseAntigravityFooterEvidence: (s: string) => {
        const match = s.match(/(\d+)\s+background\s+task/i);
        return { counts: { tasks: match ? Number(match[1]) : 0, subagents: 0 } };
      },
      antigravityFooterTurnBaseline: undefined,
      codexBridgeFallbackActive: () => true,
      antigravityPendingCommandCount: () => 0,
      antigravityFooterTaskEvidenceForActiveTurn: () => true,
      hasAntigravityPendingTasks: () => false,
      // master added an unacknowledged-preview gate to the quiet-flush path;
      // this footer-accounting test has no preview receipt to await.
      antigravityBackgroundReplyPreview: { hasUnacknowledgedText: () => false },
      publishAntigravityBackgroundReply: vi.fn(),
      activeTurnAuthority: { snapshot: () => ({ started: false }) },
      antigravityObservedWorkingOwner: undefined,
      antigravityInterruptedViewport: undefined,
      antigravityInterruptedFallbackWatchdog: { observe: vi.fn(() => false) },
      antigravityQuietCandidateKey: undefined,
      antigravityQuietCandidateCompleteOffset: undefined,
      antigravityQuietCandidateAgeKey: undefined,
      antigravityQuietCandidateAgeOffset: undefined,
      antigravityQuietCandidateFirstSeenAtMs: undefined,
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      antigravityQuietFooterTaskHolds: new WeakMap(),
      codexBridgeOffset: drained.newOffset,
      codexBridgePendingTail: '',
      idleDetector: {
        programStatusBlock: () => null,
        programStatusHeldWorking: () => false,
        programStatusQuietMs: () => Number.POSITIVE_INFINITY,
        fireIdle: vi.fn(),
      },
      STALE_PROGRAM_STATUS_QUIET_MS: 10_000,
      shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
      shouldFireIdleAfterAntigravityQuietFlush: () => false,
      codexBridgeIngest: (opts: any) => {
        const res = drainAntigravityTranscript(transcriptPath, drained.newOffset, driverState, {
          flushTrailingFinal: opts.flushAntigravityTrailingFinal,
          expectedTrailingFinal: opts.expectedAntigravityTrailingFinal,
          knownScheduledTaskIds: h.queue.scheduledTaskIds(),
        });
        driverState = res.state;
        flushedCount += res.events.filter(e => e.kind === 'assistant_final').length;
        h.queue.ingest(res.events);
        opts.onDrainedEvents?.(res.events);
        h.scope.emitReadyCodexTurns();
        return true;
      },
    };
    quietScope.accountedAntigravityFooterDaemons = loadWorkerFunction('accountedAntigravityFooterDaemons', quietScope);
    const maybeFlush = loadWorkerFunction('maybeFlushAntigravityTrailingFinalOnQuietTick', quietScope);

    // Explicit Lark turn / ready guard: the transcript-live cron is credited on reattach.
    expect(quietScope.accountedAntigravityFooterDaemons(1, { screenBusy: false })).toBe(1);
    // In same-process mode with a latched untrackedOrdinaryExcessFloor, even allowScheduledOwnerCredit honors the floor.
    quietScope.backend = { isReattach: false };
    quietScope.antigravityFooterTurnBaseline = {
      cliSpawnGeneration: 1,
      turnId: 'om_prev',
      count: 1,
      preExistingDaemonCap: 1,
      lastCount: 1,
      sawIncrease: true,
      untrackedOrdinaryExcessFloor: 1,
    };
    expect(quietScope.accountedAntigravityFooterDaemons(1, { observe: false, allowScheduledOwnerCredit: true })).toBe(0);

    // Restore reattach mode with no baseline: extra unaccounted footer task (2 vs 1 known cron) still holds the flush.
    quietScope.backend = { isReattach: true };
    quietScope.antigravityFooterTurnBaseline = undefined;
    currentScreen = '❯ \n? for shortcuts   2 background tasks';
    maybeFlush();
    maybeFlush();
    expect(flushedCount).toBe(0);

    // A durable anchor for a task retired while detached is not liveness proof.
    // Restoring it must not let that zombie ID hide the same ordinary footer task.
    h.queue.restoreScheduledTaskAnchors(new Map([[`${convId}/task-stale`, 'om_stale']]));
    maybeFlush();
    maybeFlush();
    expect(flushedCount).toBe(0);

    // When only the 1 known standing cron remains in the footer, two quiet ticks flush and forward it.
    currentScreen = '❯ \n? for shortcuts   1 background task';
    maybeFlush();
    expect(flushedCount).toBe(0);
    maybeFlush();
    expect(flushedCount).toBe(1);
    const finals = h.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      type: 'final_output',
      turnId: `scheduled-${cronId}@step-10`,
      replyTurnId: 'om_origin_topic',
      content: '【巡检】重启 reattach 后静默期刷新成功。',
    });
    expect(finals[0].terminalLocal).toBeUndefined();
  });

  it('keeps a cron-created cron anchored to the scheduled owner instead of an unrelated user in the same drain', () => {
    const h = createEmitHarness({ zeroPrompt: true });
    const oldCron = 'aaaaaaaa-1111-2222-3333-444444444444/task-old';
    const newCron = 'aaaaaaaa-1111-2222-3333-444444444444/task-new';
    h.queue.restoreScheduledTaskAnchors(new Map([[oldCron, 'om_origin']]));
    h.queue.mark('om_unrelated', 'unrelated', 1_000);
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-nested-cron-'));
    dirs.push(dir);
    const path = join(dir, 'transcript.jsonl');
    const at = (s: number) => new Date(1_000 + s * 1000).toISOString();
    writeFileSync(path, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(0), content: '<USER_REQUEST>\nunrelated\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(1), content: 'unrelated done' },
      { step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: at(2), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${at(2)} sender=${oldCron} priority=MESSAGE_PRIORITY_HIGH content=fire\n</SYSTEM_MESSAGE>` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(3), tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'nested' } }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(4), content: `Tool is running as a background task with task id: ${newCron}\nTask Description: Cron: */5 * * * *, Prompt: nested\n` },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(5), content: 'scheduled done' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const drained = drainAntigravityTranscript(path, 0, {}, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: h.queue.scheduledTaskIds(),
    });
    h.queue.ingest(drained.events);

    expect(drained.events.map(e => e.kind)).toEqual([
      'user', 'assistant_final', 'scheduled_turn_start', 'scheduled_task_created', 'assistant_final',
    ]);
    expect(h.queue.scheduledTaskAnchor(newCron)).toBe('om_origin');
    expect(h.queue.scheduledTaskAnchor(newCron)).not.toBe('om_unrelated');
  });

  it('reconciles every live cron on a no-frontier migration before crediting the footer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-daemon-reconcile-'));
    dirs.push(dir);
    const path = join(dir, 'transcript.jsonl');
    const cronA = 'aaaaaaaa-1111-2222-3333-444444444444/task-a';
    const cronB = 'aaaaaaaa-1111-2222-3333-444444444444/task-b';
    const at = (s: number) => new Date(10_000 + s * 1000).toISOString();
    const creation = (userStep: number, cronId: string, text: string) => [
      { step_index: userStep, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(userStep), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
      { step_index: userStep + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(userStep + 1), tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: text } }] },
      { step_index: userStep + 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(userStep + 2), content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: */5 * * * *, Prompt: ${text}\n` },
      { step_index: userStep + 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(userStep + 3), content: `${text} done` },
    ];
    writeFileSync(path, [...creation(0, cronA, 'A'), ...creation(4, cronB, 'B')].map(r => JSON.stringify(r)).join('\n') + '\n');
    const frontierOffset = statSync(path).size;

    const queue = new CodexBridgeQueue(Date.now);
    queue.restoreScheduledTaskAnchors(new Map([[cronA, 'om_A'], [cronB, 'om_B']]));
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'antigravity',
      codexBridgeQueue: queue,
      structuredBridgeDriverState: undefined,
      drainAntigravityTranscript,
      reconcileAntigravityDaemonHistory,
      codexBridgeEventRolloutOffset,
      statSync,
      send: vi.fn(),
      log: vi.fn(),
    };
    const reconcile = loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', scope);
    reconcile(path);
    expect(scope.structuredBridgeDriverState.activeDaemonTaskIds).toEqual([cronA, cronB]);

    writeFileSync(path, [
      ...creation(0, cronA, 'A'), ...creation(4, cronB, 'B'),
      { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: at(8), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${at(8)} sender=${cronA} priority=MESSAGE_PRIORITY_HIGH content=fire A\n</SYSTEM_MESSAGE>` },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(9), content: 'report A' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const drained = drainAntigravityTranscript(path, frontierOffset, scope.structuredBridgeDriverState, {
      knownScheduledTaskIds: queue.scheduledTaskIds(),
    });
    scope.structuredBridgeDriverState = drained.state;
    queue.ingest(drained.events);
    Object.assign(scope, {
      backend: { isReattach: true },
      activeTurnAuthority: { snapshot: () => ({ started: false }) },
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      antigravityFooterTurnBaseline: undefined,
      cliSpawnGeneration: 1,
      codexBridgeFallbackActive: () => true,
    });
    const accounted = loadWorkerFunction('accountedAntigravityFooterDaemons', scope);
    expect(accounted(2, { allowScheduledOwnerCredit: true })).toBe(2);
  });

  it('keeps the autonomous scheduled-owner all-daemon credit on reattach, while explicit turns credit only crons', () => {
    // The reattach branch credits transcript-live crons for every turn, but the
    // #4967 autonomous scheduled-owner path still credits every live daemon
    // (including a non-schedule dev server). The max() composition must keep
    // that arm alive even when a mixed cron+command footer is present.
    const cronId = 'aaaaaaaa-1111-2222-3333-444444444444/task-cron';
    const devId = 'aaaaaaaa-1111-2222-3333-444444444444/task-dev';
    const state: AntigravityTranscriptState = {
      activeDaemonTaskIds: [cronId, devId],
      scheduleDaemonTaskIds: [cronId],
    };
    const scope: Record<string, any> = {
      backend: { isReattach: true },
      antigravityFooterTurnBaseline: undefined,
      antigravityBridgeState: () => state,
    };
    const accounted = loadWorkerFunction('accountedAntigravityFooterDaemons', scope);

    scope.activeTurnAuthority = { snapshot: () => ({ started: false }) };
    expect(accounted(2, { allowScheduledOwnerCredit: true })).toBe(2);

    // A started explicit turn loses the all-daemon arm: only the cron is credited.
    scope.activeTurnAuthority = { snapshot: () => ({ started: true }) };
    expect(accounted(2)).toBe(1);

    // Pending kills are not liveness evidence for the autonomous all-daemon
    // arm either. The other live dev server keeps its credit; once it also has
    // a kill in flight, neither ID may cancel out an ordinary footer slot.
    state.pendingDaemonKills = [{ taskId: cronId, stepIndex: 8, isSchedule: true }];
    scope.activeTurnAuthority = { snapshot: () => ({ started: false }) };
    expect(accounted(2, { allowScheduledOwnerCredit: true })).toBe(1);
    state.pendingDaemonKills.push({ taskId: devId, stepIndex: 9 });
    expect(accounted(2, { allowScheduledOwnerCredit: true })).toBe(0);

    state.pendingDaemonKills = undefined;
    expect(accounted(2, { allowScheduledOwnerCredit: true })).toBe(2);
  });

  it('excludes pending kills from same-process scheduled-owner baseline credit', () => {
    const cronId = 'aaaaaaaa-1111-2222-3333-444444444444/task-cron';
    const devId = 'aaaaaaaa-1111-2222-3333-444444444444/task-dev';
    const state: AntigravityTranscriptState = {
      activeDaemonTaskIds: [cronId, devId],
      scheduleDaemonTaskIds: [cronId],
      currentTurnDaemonTaskIds: [cronId, devId],
      pendingDaemonKills: [
        { taskId: cronId, stepIndex: 8, isSchedule: true },
        { taskId: devId, stepIndex: 9 },
      ],
    };
    const baseline = {
      cliSpawnGeneration: 1,
      turnId: 'om_prev',
      count: 2,
      preExistingDaemonCap: 1,
      lastCount: 1,
      sawIncrease: true,
    };
    const scope: Record<string, any> = {
      backend: { isReattach: false },
      lastInitConfig: { cliId: 'antigravity' },
      cliSpawnGeneration: 1,
      antigravityFooterTurnBaseline: baseline,
      antigravityBridgeState: () => state,
      activeTurnAuthority: { snapshot: () => ({ started: false }) },
      codexBridgeFallbackActive: () => true,
      codexBridgeQueue: { peek: () => [] },
      antigravityPendingCommandCount: () => 0,
    };
    const accounted = loadWorkerFunction('accountedAntigravityFooterDaemons', scope);

    // Cover both pre-existing and same-turn daemon IDs after the footer has
    // already drained to the one untracked ordinary slot.
    expect(accounted(1, { observe: false, allowScheduledOwnerCredit: true })).toBe(0);
    scope.antigravityFooterTurnBaseline = { ...baseline, observedTurnDaemonIds: [cronId, devId] };
    expect(accounted(1, { observe: false, allowScheduledOwnerCredit: true })).toBe(0);

    // The no-matching-baseline arm must not reintroduce the same IDs through
    // currentTurnDaemonTaskIds after the scheduled-owner set filtered them.
    scope.antigravityFooterTurnBaseline = undefined;
    expect(accounted(1, { observe: false, allowScheduledOwnerCredit: true })).toBe(0);
    state.pendingDaemonKills = undefined;
    expect(accounted(1, { observe: false, allowScheduledOwnerCredit: true })).toBe(1);
  });

  it('restores an unanchored cron on attach, but leaves daemon-free sessions and unanchored failures quiet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-unanchored-reconcile-'));
    dirs.push(dir);
    const path = join(dir, 'transcript.jsonl');
    const cron = 'aaaaaaaa-1111-2222-3333-444444444444/task-2';
    const at = (s: number) => new Date(10_000 + s * 1000).toISOString();
    const userTurn = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(0), content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(1), content: 'hi' },
    ];
    const cronTurn = [
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(2), content: '<USER_REQUEST>\n每天 10 点发日报\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(3), tool_calls: [{ name: 'schedule', args: { CronExpression: '0 10 * * *', IsDaemon: true, Prompt: 'daily report' } }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(4), content: `Tool is running as a background task with task id: ${cron}\nTask Description: Cron: 0 10 * * *, Prompt: daily report\n` },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(5), content: '已设置。' },
    ];
    const attach = (records: any[], reconcileHistory: typeof reconcileAntigravityDaemonHistory = reconcileAntigravityDaemonHistory) => {
      writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
      const queue = new CodexBridgeQueue(Date.now);
      const scope: Record<string, any> = {
        lastInitConfig: { cliId: 'antigravity', adoptMode: false },
        structuredBridgeIs: (id: string) => id === 'antigravity',
        codexBridgeQueue: queue,
        codexBridgeOffset: statSync(path).size,
        structuredBridgeDriverState: undefined,
        reconcileAntigravityDaemonHistory: reconcileHistory,
        codexBridgeEventRolloutOffset,
        send: vi.fn(),
        log: vi.fn(),
      };
      loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', scope)(path);
      return { scope, queue };
    };

    // No cron anchor was ever persisted (created before anchors existed).
    const withCron = attach([...userTurn, ...cronTurn]);
    expect(withCron.scope.structuredBridgeDriverState).toMatchObject({
      activeDaemonTaskIds: [cron],
      scheduleDaemonTaskIds: [cron],
    });
    expect([...withCron.queue.scheduledTaskIds()]).toEqual([cron]);

    const daemonFree = attach(userTurn);
    expect(daemonFree.scope.structuredBridgeDriverState).toBeUndefined();
    expect(daemonFree.queue.scheduledTaskIds().size).toBe(0);

    const failing = () => { throw new Error('antigravity_daemon_reconcile_identity_changed'); };
    const unanchoredFailure = attach([...userTurn, ...cronTurn], failing as any);
    expect(unanchoredFailure.scope.send).not.toHaveBeenCalled();
    expect(unanchoredFailure.scope.structuredBridgeDriverState).toBeUndefined();

    writeFileSync(path, [...userTurn, ...cronTurn].map(r => JSON.stringify(r)).join('\n') + '\n');
    const anchoredQueue = new CodexBridgeQueue(Date.now);
    anchoredQueue.restoreScheduledTaskAnchors(new Map([[cron, 'om_origin']]));
    const anchoredScope: Record<string, any> = {
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'antigravity',
      codexBridgeQueue: anchoredQueue,
      codexBridgeOffset: statSync(path).size,
      structuredBridgeDriverState: undefined,
      reconcileAntigravityDaemonHistory: failing,
      codexBridgeEventRolloutOffset,
      send: vi.fn(),
      log: vi.fn(),
    };
    loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', anchoredScope)(path);
    expect(anchoredScope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'user_notify' }));
  });

  describe('unanchored cron state across an attach boundary', () => {
    const cron = 'bbbbbbbb-1111-2222-3333-444444444444/task-2';
    const at = (s: number) => new Date(50_000 + s * 1000).toISOString();
    const created = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(0), content: '<USER_REQUEST>\n每天 10 点发日报\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(1), tool_calls: [{ name: 'schedule', args: { CronExpression: '0 10 * * *', IsDaemon: true, Prompt: 'daily report' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(2), content: `Tool is running as a background task with task id: ${cron}\nTask Description: Cron: 0 10 * * *, Prompt: daily report\n` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(3), content: '已设置。' },
    ];
    const killPlanner = [
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(4), content: '<USER_REQUEST>\n停掉日报\n</USER_REQUEST>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(5), tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cron } }] },
    ];
    const killDone = [
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at(6), content: `Killed background task ${cron}` },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(7), content: '已停止。' },
    ];
    const lines = (records: any[]) => records.map(r => JSON.stringify(r)).join('\n') + '\n';

    // The bridge baselines at `baselineRecords` EOF; `appendBeforeScan` lands
    // after that baseline but before the attach-time reconciliation reads the
    // file, `appendAfterAttach` only after attach. The live drain then starts at
    // the baseline, exactly as codexBridgeAttach does.
    function attachAcross(baselineRecords: any[], appendBeforeScan: any[], appendAfterAttach: any[]) {
      const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-attach-window-'));
      dirs.push(dir);
      const path = join(dir, 'transcript.jsonl');
      writeFileSync(path, lines(baselineRecords));
      const baseline = statSync(path).size;
      if (appendBeforeScan.length) appendFileSync(path, lines(appendBeforeScan));
      const h = createEmitHarness({ zeroPrompt: true, sessionDataDir: dir });
      Object.assign(h.scope, {
        structuredBridgeDriverState: undefined,
        codexBridgeOffset: baseline,
        reconcileAntigravityDaemonHistory,
        codexBridgeEventRolloutOffset,
      });
      loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', h.scope)(path);
      if (appendAfterAttach.length) appendFileSync(path, lines(appendAfterAttach));
      const live = drainAntigravityTranscript(path, baseline, h.scope.structuredBridgeDriverState ?? {}, {
        knownScheduledTaskIds: h.queue.scheduledTaskIds(),
      });
      h.queue.ingest(live.events);
      return { h, live, state: live.state };
    }

    it('retires a cron whose kill was issued before detach and confirmed after attach', () => {
      const { h, live, state } = attachAcross([...created, ...killPlanner], [], killDone);
      expect(state.activeDaemonTaskIds ?? []).not.toContain(cron);
      expect(live.events.filter(e => e.kind === 'scheduled_task_retired').map(e => e.scheduledTaskId)).toEqual([cron]);
      expect(h.queue.scheduledTaskIds().has(cron)).toBe(false);
    });

    it('settles a kill confirmation appended between the baseline and the reconciliation scan exactly once', () => {
      const { h, live, state } = attachAcross([...created, ...killPlanner], killDone, []);
      expect(state.activeDaemonTaskIds ?? []).not.toContain(cron);
      expect(live.events.filter(e => e.kind === 'scheduled_task_retired').map(e => e.scheduledTaskId)).toEqual([cron]);
      expect(h.queue.scheduledTaskIds().has(cron)).toBe(false);
    });

    it('recognizes a cron whose schedule call landed before detach and its RUNNING record after attach', () => {
      const { h, live, state } = attachAcross(created.slice(0, 2), [], created.slice(2));
      expect(state.activeDaemonTaskIds).toEqual([cron]);
      expect(state.scheduleDaemonTaskIds).toEqual([cron]);
      expect(state.pendingTaskIds ?? []).toEqual([]);
      expect(live.events.filter(e => e.kind === 'scheduled_task_created').map(e => e.scheduledTaskId)).toEqual([cron]);
      expect(h.queue.scheduledTaskIds().has(cron)).toBe(true);
    });

    it('gives no reattach footer credit to a cron whose kill is still awaiting confirmation', () => {
      const { state } = attachAcross([...created, ...killPlanner], [], []);
      expect(state.activeDaemonTaskIds).toEqual([cron]);
      expect(state.pendingDaemonKills?.map(entry => entry.taskId)).toEqual([cron]);
      const scope: Record<string, any> = {
        backend: { isReattach: true },
        antigravityFooterTurnBaseline: undefined,
        antigravityBridgeState: () => state,
        activeTurnAuthority: { snapshot: () => ({ started: true }) },
      };
      // The native footer may already have dropped the killed cron's slot; the
      // single remaining slot can be an untracked ordinary task and must hold.
      expect(loadWorkerFunction('accountedAntigravityFooterDaemons', scope)(1)).toBe(0);
    });
  });

  it('leaves a wake appended during migration reconciliation eligible for live delivery', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-reconcile-append-'));
    dirs.push(dir);
    const path = join(dir, 'transcript.jsonl');
    const cronId = 'aaaaaaaa-1111-2222-3333-444444444444/task-live';
    const at = (s: number) => new Date(20_000 + s * 1000).toISOString();
    const created = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(0), content: '<USER_REQUEST>\ncreate\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(1), tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'report' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(2), content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: */5 * * * *, Prompt: report\n` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(3), content: 'created' },
    ];
    writeFileSync(path, created.map(r => JSON.stringify(r)).join('\n') + '\n');
    const baseline = statSync(path).size;
    const queue = new CodexBridgeQueue(Date.now);
    queue.restoreScheduledTaskAnchors(new Map([[cronId, 'om_origin']]));
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'antigravity',
      codexBridgeQueue: queue,
      structuredBridgeDriverState: undefined,
      codexBridgeOffset: baseline,
      codexBridgeEventRolloutOffset,
      send: vi.fn(),
      log: vi.fn(),
    };
    scope.reconcileAntigravityDaemonHistory = (target: string, known: ReadonlySet<string>) => {
      reconcileAntigravityDaemonHistory(target, known);
      // Return a second scan that includes records appended after the baseline,
      // simulating a CLI write observed by the migration scan itself.
      writeFileSync(path, [...created,
        { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: at(4), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${at(4)} sender=${cronId} priority=MESSAGE_PRIORITY_HIGH content=fire\n</SYSTEM_MESSAGE>` },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(5), content: 'live report' },
      ].map(r => JSON.stringify(r)).join('\n') + '\n');
      return reconcileAntigravityDaemonHistory(target, known);
    };
    const reconcile = loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', scope);
    reconcile(path);
    expect(queue.peek().filter(turn => turn.isScheduled)).toEqual([]);

    const live = drainAntigravityTranscript(path, baseline, scope.structuredBridgeDriverState, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: queue.scheduledTaskIds(),
    });
    queue.ingest(live.events);
    expect(queue.drainEmittable()).toMatchObject([{
      isScheduled: true, scheduledTaskId: cronId,
      replyAnchorTurnId: 'om_origin', finalText: 'live report',
    }]);
  });

  it('durably retires a pre-baseline cron before refusing its post-baseline zombie wake', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-reconcile-retire-'));
    dirs.push(dir);
    const path = join(dir, 'transcript.jsonl');
    const cronId = 'aaaaaaaa-1111-2222-3333-444444444444/task-zombie';
    const at = (s: number) => new Date(30_000 + s * 1000).toISOString();
    const records = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(0), content: '<USER_REQUEST>\ncreate\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(1), tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'report' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: at(2), content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: */5 * * * *, Prompt: report\n` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(3), content: 'created' },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(4), content: '<USER_REQUEST>\nkill\n</USER_REQUEST>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(5), tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }] },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: at(6), content: `Killed background task ${cronId}` },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(7), content: 'killed' },
    ];
    writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const baseline = statSync(path).size;
    const h = createEmitHarness({ zeroPrompt: true, sessionDataDir: dir });
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    upsertScheduledTaskAnchor(anchorsPath, cronId, 'om_z');
    h.scope.restoreScheduledTaskAnchorsOnce();
    Object.assign(h.scope, {
      structuredBridgeDriverState: undefined,
      codexBridgeOffset: baseline,
      reconcileAntigravityDaemonHistory,
      codexBridgeEventRolloutOffset,
    });
    const reconcile = loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', h.scope);
    reconcile(path);
    expect(h.queue.scheduledTaskIds().has(cronId)).toBe(false);
    expect(readScheduledTaskAnchors(anchorsPath).has(cronId)).toBe(false);

    writeFileSync(path, [...records,
      { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: at(8), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${at(8)} sender=${cronId} priority=MESSAGE_PRIORITY_HIGH content=zombie\n</SYSTEM_MESSAGE>` },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(9), content: 'zombie report' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const live = drainAntigravityTranscript(path, baseline, h.scope.structuredBridgeDriverState, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: h.queue.scheduledTaskIds(),
    });
    h.queue.ingest(live.events);
    h.scope.emitReadyCodexTurns();
    expect(h.queue.drainEmittable()).toEqual([]);
    expect(h.sent.filter(m => m.type === 'final_output' && m.content === 'zombie report')).toEqual([]);
  });

  it('suppresses one-shot schedule wait placeholders in explicit send mode (followUpReply off) across launching and chained wakeup turns, while delivering the final wakeup answer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-oneshot-wait-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'transcript.jsonl');
    const convId = '774e4aaa-14fd-41a8-939a-b57c7e05e54b';
    const timer1 = `${convId}/task-3033`;
    const timer2 = `${convId}/task-3039`;
    const baseMs = Date.UTC(2026, 11, 28, 8, 28, 20);
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1_000).toISOString();

    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: (turnId) => turnId === 'om_origin_human',
      markers: [{
        sentAtMs: baseMs + 28_000,
        sessionId: 'sess-agy-cron',
        turnId: 'om_origin_human',
        messageId: 'om_progress_ack',
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_chat',
        targetRootMessageId: 'om_root',
        responseKind: 'progress',
        contentLength: 42,
      }],
      sessionDataDir: dir,
    });
    h.queue.mark('om_origin_human', '你先自己把核心流程跑一遍，确定问题都ok了再给我看', baseMs);

    const turn1Lines = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(1), content: '<USER_REQUEST>\n你先自己把核心流程跑一遍，确定问题都ok了再给我看\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts(166),
        tool_calls: [{ name: 'schedule', args: { DurationSeconds: 45, Prompt: 'Check MR 23882 CI status' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: ts(172),
        content: `Tool is running as a background task with task id: ${timer1}\nTask Description: Timer: 45s, Prompt: Check MR 23882 CI status\n`,
      },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(176), content: 'Waiting for MR `!23882` CI checks to complete (45s timer scheduled).' },
    ];
    writeFileSync(transcriptPath, turn1Lines.map(r => JSON.stringify(r)).join('\n') + '\n');

    // Step 1: 45s timer fires naturally, flushing Turn 1's provisionalFinal and opening Turn 2.
    const turn2Lines = [
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: ts(221),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(221)} sender=${timer1} priority=MESSAGE_PRIORITY_HIGH content=Check MR 23882 CI status\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: ts(235),
        tool_calls: [{ name: 'schedule', args: { DurationSeconds: 90, Prompt: 'Check MR 23882 Build Check' } }],
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: ts(240),
        content: `Tool is running as a background task with task id: ${timer2}\nTask Description: Timer: 1m 30s, Prompt: Check MR 23882 Build Check\n`,
      },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(243), content: 'Waiting for MR `!23882` Build Check to finish (90s timer scheduled).' },
    ];
    writeFileSync(transcriptPath, [...turn1Lines, ...turn2Lines].map(r => JSON.stringify(r)).join('\n') + '\n');

    let state: AntigravityTranscriptState = {};
    const d1 = drainAntigravityTranscript(transcriptPath, 0, state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: h.queue.scheduledTaskIds(),
    });
    state = d1.state;
    expect(d1.events.filter(e => e.kind === 'scheduled_task_created')).toMatchObject([
      { scheduledTaskId: timer1, scheduledOneShot: true },
      { scheduledTaskId: timer2, scheduledOneShot: true },
    ]);
    h.queue.ingest(d1.events);
    h.scope.emitReadyCodexTurns();

    // Neither the launching human turn (even with frozenImReplyTurn=true) nor the
    // chained 90s wakeup turn should leak its waiting placeholder to Feishu.
    expect(h.sent.filter(m => m.type === 'final_output')).toEqual([]);
    // The human turn settles completed with outputDisposition='scheduled_wait',
    // so daemon requiredReplyDisplayDecision neither posts a missing-reply error
    // nor flashes required_reply_pending / leaks requiredReplyCotHolds.
    expect(h.emittedTerminals).toHaveLength(1);
    expect(h.emittedTerminals[0][0]).toBe('om_origin_human');
    expect(h.emittedTerminals[0][1]).toBe('completed');
    expect(h.emittedTerminals[0][4]).toBe('scheduled_wait');

    // Step 2: 90s timer fires, work finishes with no new one-shot timer -> final answer IS forwarded.
    const turn3Lines = [
      {
        step_index: 8,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: ts(333),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(333)} sender=${timer2} priority=MESSAGE_PRIORITY_HIGH content=Check MR 23882 Build Check\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(340), content: 'MR `!23882` 已合入并完成真机核心流程验收。' },
    ];
    writeFileSync(transcriptPath, [...turn1Lines, ...turn2Lines, ...turn3Lines].map(r => JSON.stringify(r)).join('\n') + '\n');

    const d2 = drainAntigravityTranscript(transcriptPath, d1.newOffset, state, {
      flushTrailingFinal: true,
      knownScheduledTaskIds: h.queue.scheduledTaskIds(),
    });
    h.queue.ingest(d2.events);
    h.scope.emitReadyCodexTurns();

    const finals = h.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      type: 'final_output',
      turnId: `scheduled-${timer2}@step-8`,
      replyTurnId: 'om_origin_human',
      content: 'MR `!23882` 已合入并完成真机核心流程验收。',
    });
  });

  it('still delivers the final answer when a one-shot timer is cancelled in the same turn before completion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-oneshot-kill-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'transcript.jsonl');
    const convId = '774e4aaa-14fd-41a8-939a-b57c7e05e54c';
    const timerId = `${convId}/task-50`;
    const baseMs = Date.UTC(2026, 11, 28, 9, 0, 0);
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1_000).toISOString();

    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
      sessionDataDir: dir,
    });
    h.queue.mark('om_kill_same_turn', '帮我看下结果', baseMs);

    const lines = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(1), content: '<USER_REQUEST>\n帮我看下结果\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(2), tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Poll' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: ts(3), content: `Tool is running as a background task with task id: ${timerId}\nTask Description: Timer: 1m, Prompt: Poll\n` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(4), tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: timerId } }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(5), content: `Task "${timerId}" cancelled.` },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(6), content: 'CI 已经直接绿了，定时器已取消，结论如下。' },
    ];
    writeFileSync(transcriptPath, lines.map(r => JSON.stringify(r)).join('\n') + '\n');

    const d = drainAntigravityTranscript(transcriptPath, 0, {}, { flushTrailingFinal: true });
    h.queue.ingest(d.events);
    h.scope.emitReadyCodexTurns();

    expect(h.sent.filter(m => m.type === 'final_output')).toMatchObject([{
      turnId: 'om_kill_same_turn',
      content: 'CI 已经直接绿了，定时器已取消，结论如下。',
    }]);
  });

  it('suppresses out-of-order one-shot schedule launches (GENERIC RUNNING before PLANNER_RESPONSE) in explicit send mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-oneshot-ooo-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'transcript.jsonl');
    const convId = '774e4aaa-14fd-41a8-939a-b57c7e05e54d';
    const timerId = `${convId}/task-60`;
    const baseMs = Date.UTC(2026, 11, 28, 9, 5, 0);
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1_000).toISOString();

    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
      sessionDataDir: dir,
    });
    h.queue.mark('om_ooo_timer', '盯一下构建', baseMs);

    const lines = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(1), content: '<USER_REQUEST>\n盯一下构建\n</USER_REQUEST>' },
      // Physical out-of-order: GENERIC RUNNING (step 2) written before PLANNER_RESPONSE (step 1).
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: ts(3), content: `Tool is running as a background task with task id: ${timerId}\nTask Description: Timer: 45s, Prompt: Check build\n` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(2), tool_calls: [{ name: 'schedule', args: { DurationSeconds: 45, Prompt: 'Check build' } }] },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(4), content: 'Waiting for build (45s timer scheduled).' },
    ];
    writeFileSync(transcriptPath, lines.map(r => JSON.stringify(r)).join('\n') + '\n');

    const d = drainAntigravityTranscript(transcriptPath, 0, {}, { flushTrailingFinal: true });
    expect(d.events.filter(e => e.kind === 'scheduled_task_created')).toMatchObject([
      { scheduledTaskId: timerId, scheduledOneShot: true },
    ]);
    h.queue.ingest(d.events);
    h.scope.emitReadyCodexTurns();

    expect(h.sent.filter(m => m.type === 'final_output')).toEqual([]);
  });

  it('preserves one-shot schedule fallback when followUpReply=true, transcript mode, adopt mode, zero-prompt, or recurring cron', () => {
    const runSingleTurn = (opts: {
      zeroPrompt: boolean;
      adoptMode?: boolean;
      replyDelivery?: 'send' | 'transcript';
      followUpReply?: boolean;
      cron?: boolean;
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-oneshot-modes-'));
      dirs.push(dir);
      const transcriptPath = join(dir, 'transcript.jsonl');
      const taskId = '774e4aaa-14fd-41a8-939a-b57c7e05e54e/task-70';
      const baseMs = Date.UTC(2026, 11, 28, 9, 10, 0);
      const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1_000).toISOString();
      const h = createEmitHarness({ ...opts, sessionDataDir: dir });
      h.queue.mark('om_mode_check', '安排定时任务', baseMs);
      const args = opts.cron
        ? { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '巡检' }
        : { DurationSeconds: 45, Prompt: 'Check CI' };
      const desc = opts.cron
        ? 'Cron: */30 * * * *, Prompt: 巡检'
        : 'Timer: 45s, Prompt: Check CI';
      const lines = [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(1), content: '<USER_REQUEST>\n安排定时任务\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(2), tool_calls: [{ name: 'schedule', args }] },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: ts(3), content: `Tool is running as a background task with task id: ${taskId}\nTask Description: ${desc}\n` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(4), content: 'Timer armed.' },
      ];
      writeFileSync(transcriptPath, lines.map(r => JSON.stringify(r)).join('\n') + '\n');
      const d = drainAntigravityTranscript(transcriptPath, 0, {}, { flushTrailingFinal: true });
      h.queue.ingest(d.events);
      h.scope.emitReadyCodexTurns();
      return h.sent.filter(m => m.type === 'final_output');
    };

    expect(runSingleTurn({ zeroPrompt: false, replyDelivery: 'send', followUpReply: true })).toHaveLength(1);
    expect(runSingleTurn({ zeroPrompt: false, replyDelivery: 'transcript', followUpReply: false })).toHaveLength(1);
    expect(runSingleTurn({ zeroPrompt: true, replyDelivery: 'transcript', followUpReply: false })).toHaveLength(1);
    expect(runSingleTurn({ zeroPrompt: false, adoptMode: true, replyDelivery: 'send', followUpReply: false })).toHaveLength(1);
    expect(runSingleTurn({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false, cron: true })).toHaveLength(1);
  });

  it('stamps scheduled_wait (never nothing_to_send or empty_answer) on both requiresReply and non-requiresReply one-shot wait turns', () => {
    for (const requiresReply of [true, false]) {
      for (const finalText of ['BOTMUX_NOTHING_TO_SEND', '']) {
        const h = createEmitHarness({
          zeroPrompt: false,
          replyDelivery: 'send',
          followUpReply: false,
          frozenImReplyTurn: () => requiresReply,
        });
        h.queue.mark('om_silent_oneshot', '盯 CI', 1_000);
        h.queue.ingest([
          { uuid: 'u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
          { uuid: 'c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-80', scheduledOneShot: true },
          { uuid: 'f1', timestampMs: 1_003, kind: 'assistant_final', text: finalText },
        ]);
        h.scope.emitReadyCodexTurns();
        expect(h.sent.filter(m => m.type === 'final_output')).toEqual([]);
        expect(h.emittedTerminals).toHaveLength(1);
        expect(h.emittedTerminals[0][1]).toBe('completed');
        expect(h.emittedTerminals[0][4]).toBe('scheduled_wait');
      }
    }
  });

  it('clears deferredPreservedFinals instead of leaking earlier waiting prose when the same turn yields to a one-shot timer', () => {
    const preview = new AntigravityBackgroundReplyPreview();
    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
      antigravityBackgroundReplyPreview: preview,
    });
    h.queue.mark('om_deferred_then_timer', '盯 CI', 1_000);
    h.queue.ingest([
      { uuid: 'u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-81', scheduledOneShot: true },
      { uuid: 'f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for MR `!23882` CI (45s timer scheduled).' },
    ]);
    preview.deferPreservedFinal(
      { turnId: 'om_deferred_then_timer' },
      { uuid: 'prev-1', timestampMs: 1_001, kind: 'assistant_final', text: 'Checking CI (task-1)...', antigravityBackgroundProgress: true },
    );
    h.scope.emitReadyCodexTurns();

    expect(h.sent.filter(m => m.type === 'final_output' || m.type === 'absorbed_reply')).toEqual([]);
    expect(preview.peekDeferredPreservedFinals({ turnId: 'om_deferred_then_timer' })).toEqual([]);
  });

  it('never swallows a real confirmation, conclusion, or substantive deferred preserved final when a one-shot timer is created (P1 fail-open)', () => {
    // 1. User-facing confirmation without botmux send must fail open and be delivered.
    const hConfirm = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
    });
    hConfirm.queue.mark('om_reminder_ack', '45 秒后提醒我查 CI', 1_000);
    hConfirm.queue.ingest([
      { uuid: 'u1', timestampMs: 1_001, kind: 'user', text: '45 秒后提醒我查 CI' },
      { uuid: 'c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-85', scheduledOneShot: true },
      { uuid: 'f1', timestampMs: 1_003, kind: 'assistant_final', text: '已设置 45 秒提醒，到点会把 CI 结论发给你。' },
    ]);
    hConfirm.scope.emitReadyCodexTurns();
    expect(hConfirm.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: 'om_reminder_ack', content: '已设置 45 秒提醒，到点会把 CI 结论发给你。' },
    ]);
    expect(hConfirm.emittedTerminals[0][4]).toBeUndefined();

    // 2. A substantive deferred preserved final is preserved (not cleared) even when the turn later yields with a wait placeholder.
    const preview = new AntigravityBackgroundReplyPreview();
    const hSubstantive = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
      antigravityBackgroundReplyPreview: preview,
    });
    hSubstantive.queue.mark('om_substantive_deferred', '先出初审结论再等 CI', 1_000);
    hSubstantive.queue.ingest([
      { uuid: 'u2', timestampMs: 1_001, kind: 'user', text: '先出初审结论再等 CI' },
      { uuid: 'c2', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-86', scheduledOneShot: true },
      { uuid: 'f2', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for MR `!23882` CI (45s timer scheduled).' },
    ]);
    preview.deferPreservedFinal(
      { turnId: 'om_substantive_deferred' },
      { uuid: 'prev-substantive', timestampMs: 1_001, kind: 'assistant_final', text: '初审发现 2 处空指针隐患，已修复并推送，接下来盯 CI。', antigravityBackgroundProgress: true },
    );
    hSubstantive.scope.emitReadyCodexTurns();
    expect(hSubstantive.sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(hSubstantive.sent.filter(m => m.type === 'absorbed_reply')).toMatchObject([
      { answer: '初审发现 2 处空指针隐患，已修复并推送，接下来盯 CI。', antigravityPreservedFinal: true },
    ]);

    // 3. Direct placeholder classifier spot-checks.
    expect(isAntigravityOneShotScheduleWaitPlaceholder('Waiting for MR `!23882` CI checks to complete (45s timer scheduled).')).toBe(true);
    expect(isAntigravityOneShotScheduleWaitPlaceholder('MR `!23882` merged (`a5f7f6f4547e`). Waiting for BFF PPE and Page PPE pipelines to finish (150s timer scheduled).')).toBe(true);
    expect(isAntigravityOneShotScheduleWaitPlaceholder('等待 CI 完成（已设置 45 秒定时检查）。')).toBe(true);
    expect(isAntigravityOneShotScheduleWaitPlaceholder('已设置 45 秒提醒，到点会把 CI 结论发给你。')).toBe(false);
    expect(isAntigravityOneShotScheduleWaitPlaceholder('CI failed with 2 errors (45s timer scheduled).')).toBe(false);
    expect(isAntigravityOneShotScheduleWaitPlaceholder('需要你确认是否继续合并？（45s timer scheduled）')).toBe(false);
  });

  it('delivers an English success conclusion instead of treating its timer suffix as wait-only narration', () => {
    const finalText = 'Waiting for deployment; all 12 checks passed and the release is healthy (45s timer scheduled).';
    expect(isAntigravityOneShotScheduleWaitPlaceholder(finalText)).toBe(false);
    expect(isAntigravityOneShotScheduleWaitPlaceholder('Waiting for deployment, all 12 checks succeeded (45s timer scheduled).')).toBe(false);
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true });
    h.queue.mark('om_english_conclusion', 'Deploy when ready', 1_000);
    h.queue.ingest([
      { uuid: 'english-conclusion-user', timestampMs: 1_001, kind: 'user', text: 'Deploy when ready' },
      { uuid: 'english-conclusion-create', timestampMs: 1_002, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: 'cid/task-english-conclusion', scheduledOneShot: true },
      { uuid: 'english-conclusion-final', timestampMs: 1_003, kind: 'assistant_final', text: finalText },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output')).toMatchObject([{
      turnId: 'om_english_conclusion', content: finalText,
    }]);
    expect(h.emittedTerminals[0]?.[4]).not.toBe('scheduled_wait');
  });

  it('uses logical steps and reversed native timestamps to keep an early creation with its real owner instead of a later independent turn', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-time-reverse-'));
    dirs.push(dir);
    const taskId = 'cid/task-time-reverse';
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_time_reverse_b', 'B request', 1_000, 1);
    h.queue.ingest([
      { uuid: 'time-reverse-create', timestampMs: 11_000, logicalStep: 4, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: taskId, scheduledOneShot: true },
    ]);
    h.queue.ingest([
      { uuid: 'time-reverse-user-b', timestampMs: 9_000, logicalStep: 2, kind: 'user', text: 'B request' },
      { uuid: 'time-reverse-final-b', timestampMs: 12_000, logicalStep: 5, kind: 'assistant_final',
        text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    expect(h.queue.peek()[0]?.createdOneShotScheduleTaskIds).toEqual([taskId]);
    expect(readScheduledTaskAnchors(join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json')).get(taskId))
      .toBe('om_time_reverse_b');
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output')).toEqual([]);

    h.queue.mark('om_time_reverse_c', 'C request', 13_000, 1);
    h.queue.ingest([
      { uuid: 'time-reverse-user-c', timestampMs: 13_000, logicalStep: 6, kind: 'user', text: 'C request' },
      { uuid: 'time-reverse-final-c', timestampMs: 14_000, logicalStep: 7, kind: 'assistant_final', text: 'C 的真实结论。' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output')).toMatchObject([{
      turnId: 'om_time_reverse_c', content: 'C 的真实结论。',
    }]);

    h.queue.ingest([
      { uuid: 'time-reverse-wake', timestampMs: 15_000, logicalStep: 8, kind: 'scheduled_turn_start', text: '',
        scheduledTaskId: taskId, scheduledFireId: `${taskId}@step-8` },
      { uuid: 'time-reverse-retire', timestampMs: 15_100, logicalStep: 9, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
      { uuid: 'time-reverse-answer', timestampMs: 15_200, logicalStep: 10, kind: 'assistant_final', text: 'B 的 CI 结论。' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output' && m.turnId === `scheduled-${taskId}@step-8`)).toMatchObject([{
      replyTurnId: 'om_time_reverse_b', content: 'B 的 CI 结论。',
    }]);
    expect(h.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);
  });

  it('emits cancellation for a retired scheduled wait without a fire, but not for natural wakeups or substantive finals', () => {
    for (const mode of ['kill', 'natural-wake', 'substantive'] as const) {
      const dir = mkdtempSync(join(tmpdir(), `bmx-agy-cancel-${mode}-`));
      dirs.push(dir);
      const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
        frozenImReplyTurn: () => true, sessionDataDir: dir });
      const taskId = `cid/task-cancel-${mode}`;
      h.queue.mark('om_cancel_origin', '盯 CI', 1_000, 2);
      h.queue.ingest([
        { uuid: `cancel-user-${mode}`, timestampMs: 1_001, kind: 'user', text: '盯 CI' },
        { uuid: `cancel-create-${mode}`, timestampMs: 1_002, kind: 'scheduled_task_created', text: '',
          scheduledTaskId: taskId, scheduledOneShot: true },
        { uuid: `cancel-final-${mode}`, timestampMs: 1_003, kind: 'assistant_final',
          text: mode === 'substantive' ? '已设置提醒并给出完整结论。' : 'Waiting for CI (45s timer scheduled).' },
      ]);
      h.scope.emitReadyCodexTurns();
      expect(h.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);

      if (mode === 'natural-wake') {
        h.queue.ingest([
          { uuid: 'cancel-wake-open', timestampMs: 1_004, kind: 'scheduled_turn_start', text: '',
            scheduledTaskId: taskId, scheduledFireId: `${taskId}@step-4` },
          { uuid: 'cancel-wake-retire', timestampMs: 1_005, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
          { uuid: 'cancel-wake-answer', timestampMs: 1_006, kind: 'assistant_final', text: '定时唤醒后的真实结论。' },
        ]);
      } else {
        h.queue.ingest([
          { uuid: `cancel-retire-${mode}`, timestampMs: 1_004, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
        ]);
      }
      h.scope.emitReadyCodexTurns();
      const cancellations = h.sent.filter(m => m.type === 'scheduled_wait_cancelled');
      if (mode === 'kill') {
        expect(cancellations).toMatchObject([{ turnId: 'om_cancel_origin', dispatchAttempt: 2 }]);
      } else {
        expect(cancellations).toEqual([]);
      }
      if (mode === 'substantive') {
        expect(h.queue.peekRetiredOneShotScheduleOwners()).toEqual([]);
        expect(readScheduledTaskAnchors(join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json')).size).toBe(0);
      }
      if (mode === 'natural-wake') {
        expect(h.sent.filter(m => m.type === 'final_output')).toMatchObject([{ content: '定时唤醒后的真实结论。' }]);
      }
    }
  });

  it('cleans a same-worker substantive final without requiring scheduled_wait proof', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-substantive-live-cleanup-'));
    dirs.push(dir);
    const taskId = 'cid/task-substantive-live-cleanup';
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_substantive_live_cleanup', '盯 CI', 1_000, 2);
    h.queue.ingest([
      { uuid: 'slc-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'slc-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'slc-f1', timestampMs: 1_003, kind: 'assistant_final', text: '已设置提醒并给出完整结论。' },
    ]);
    h.scope.emitReadyCodexTurns();
    h.queue.ingest([
      { uuid: 'slc-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(h.queue.peekRetiredOneShotScheduleOwners()).toEqual([]);
    expect(readScheduledTaskAnchors(anchorsPath).size).toBe(0);
  });

  it('buffers a one-shot creation that lands one transcript poll before USER_INPUT and attaches it when the owner arrives (P2 cross-poll)', () => {
    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
    });
    h.queue.mark('om_cross_poll', '盯 CI', 1_000);
    // Poll 1: one-shot creation arrives before USER_INPUT (no collecting owner yet).
    h.queue.ingest([
      { uuid: 'c_early', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-early', scheduledOneShot: true, logicalStep: 2 },
    ]);
    // Poll 2: USER_INPUT and wait placeholder arrive later.
    h.queue.ingest([
      { uuid: 'u_late', timestampMs: 1_001, kind: 'user', text: '盯 CI', logicalStep: 0 },
      { uuid: 'f_late', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(h.emittedTerminals).toHaveLength(1);
    expect(h.emittedTerminals[0][4]).toBe('scheduled_wait');
    expect(h.queue.scheduledTaskAnchor('cid/task-early')).toBe('om_cross_poll');

    // If the buffered creation was retired before USER_INPUT arrives, it must NOT attach.
    const hRetired = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
    });
    hRetired.queue.mark('om_cross_poll_retired', '盯 CI', 2_000);
    hRetired.queue.ingest([
      { uuid: 'c_early_r', timestampMs: 2_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-early-r', scheduledOneShot: true, logicalStep: 2 },
      { uuid: 'r_early_r', timestampMs: 2_002, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'cid/task-early-r' },
    ]);
    hRetired.queue.ingest([
      { uuid: 'u_late_r', timestampMs: 2_001, kind: 'user', text: '盯 CI', logicalStep: 0 },
      { uuid: 'f_late_r', timestampMs: 2_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    hRetired.scope.emitReadyCodexTurns();
    expect(hRetired.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: 'om_cross_poll_retired', content: 'Waiting for CI (45s timer scheduled).' },
    ]);
  });

  it('does not suppress apiOnly sessions, mismatched sourceTurnId creations, or failed turns', () => {
    // 1. apiOnly HTTP sessions must never hang on one-shot schedule wait.
    const hApi = createEmitHarness({
      zeroPrompt: false,
      apiOnly: true,
      replyDelivery: 'send',
      followUpReply: false,
    });
    hApi.queue.mark('trg_http_oneshot', 'run async', 1_000);
    hApi.queue.ingest([
      { uuid: 'u1', timestampMs: 1_001, kind: 'user', text: 'run async' },
      { uuid: 'c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-82', scheduledOneShot: true },
      { uuid: 'f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for build (45s timer scheduled).' },
    ]);
    hApi.scope.emitReadyCodexTurns();
    expect(hApi.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: 'trg_http_oneshot', content: 'Waiting for build (45s timer scheduled).' },
    ]);

    // 2. A scheduled_task_created with a mismatched sourceTurnId must not attach to an unrelated open turn.
    const hMismatch = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
    });
    hMismatch.queue.mark('om_unrelated', '独立问题', 1_000);
    hMismatch.queue.ingest([
      { uuid: 'u1', timestampMs: 1_001, kind: 'user', text: '独立问题', sourceTurnId: 'native-turn-A' },
      { uuid: 'c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-83', scheduledOneShot: true, sourceTurnId: 'native-turn-B' },
      { uuid: 'f1', timestampMs: 1_003, kind: 'assistant_final', text: '这是独立问题的真实结论。', sourceTurnId: 'native-turn-A' },
    ]);
    hMismatch.scope.emitReadyCodexTurns();
    expect(hMismatch.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: 'om_unrelated', content: '这是独立问题的真实结论。' },
    ]);

    // 3. A failed turn must still emit its failure fallback even after creating a one-shot timer.
    const hFailed = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
    });
    hFailed.scope.failedBridgeFailureText = (code?: string) => `failed:${code ?? 'unknown'}`;
    hFailed.queue.mark('om_failed_oneshot', '盯 CI', 1_000);
    hFailed.queue.ingest([
      { uuid: 'u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-84', scheduledOneShot: true },
      { uuid: 'f1', timestampMs: 1_003, kind: 'turn_aborted', text: '', terminalStatus: 'failed', terminalErrorCode: 'provider_error' },
    ]);
    hFailed.scope.emitReadyCodexTurns();
    expect(hFailed.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: 'om_failed_oneshot', turnFailed: true, turnFailureCode: 'provider_error' },
    ]);

    expect(shouldSuppressAntigravityOneShotScheduleFallback({
      cliId: 'antigravity',
      adoptMode: false,
      zeroPrompt: false,
      apiOnly: false,
      replyDelivery: 'send',
      followUpReply: false,
      fallbackKind: 'final',
      terminalStatus: 'completed',
      createdOneShotScheduleTaskIds: ['cid/task-90'],
    })).toBe(true);
    expect(shouldSuppressAntigravityOneShotScheduleFallback({
      cliId: 'codex',
      adoptMode: false,
      zeroPrompt: false,
      apiOnly: false,
      replyDelivery: 'send',
      followUpReply: false,
      fallbackKind: 'final',
      terminalStatus: 'completed',
      createdOneShotScheduleTaskIds: ['cid/task-90'],
    })).toBe(false);
  });

  it('fails open on English user-facing timer confirmations and promises instead of swallowing them', () => {
    const confirmations = [
      'Timer scheduled for 45 seconds. I will report the CI result then.',
      "I've scheduled a 45s timer and will send the CI result once it finishes.",
      'Scheduled a 45s timer. Will update you after CI completes.',
      'Waiting for CI (45s timer scheduled). I will report the result once it finishes.',
      '已设置 45 秒定时器，稍后汇报结果。',
    ];
    for (const text of confirmations) {
      expect(isAntigravityOneShotScheduleWaitPlaceholder(text)).toBe(false);
    }

    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
    });
    const exactReviewText = 'Timer scheduled for 45 seconds. I will report the CI result then.';
    h.queue.mark('om_en_confirm', 'Check CI in 45s', 1_000, 1);
    h.queue.ingest([
      { uuid: 'en-confirm-u', timestampMs: 1_001, kind: 'user', text: 'Check CI in 45s' },
      { uuid: 'en-confirm-c', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: 'cid/task-en-confirm', scheduledOneShot: true },
      { uuid: 'en-confirm-f', timestampMs: 1_003, kind: 'assistant_final', text: exactReviewText },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: 'om_en_confirm', content: exactReviewText },
    ]);
    expect(h.emittedTerminals[0]?.[4]).toBeUndefined();
  });

  it('never emits scheduled_wait_cancelled when scheduled_task_retired lands in a later poll after natural wakeup already drained', () => {
    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
    });
    const taskId = 'cid/task-late-retire';
    h.queue.mark('om_late_retire', '盯 CI', 1_000, 2);
    // Poll 1: origin enters scheduled_wait and drains.
    h.queue.ingest([
      { uuid: 'lr-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'lr-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'lr-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.emittedTerminals).toHaveLength(1);
    expect(h.emittedTerminals[0][4]).toBe('scheduled_wait');

    // Poll 2: natural wakeup opens and delivers final answer BEFORE scheduled_task_retired arrives.
    h.queue.ingest([
      { uuid: 'lr-s1', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: taskId, scheduledFireId: `${taskId}@step-4` },
      { uuid: 'lr-f2', timestampMs: 2_005, kind: 'assistant_final', text: 'CI 全部通过。' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'final_output')).toMatchObject([
      { turnId: `scheduled-${taskId}@step-4`, replyTurnId: 'om_late_retire', content: 'CI 全部通过。' },
    ]);

    // Poll 3: late scheduled_task_retired lands after the wake turn already drained from the queue.
    h.queue.ingest([
      { uuid: 'lr-r1', timestampMs: 2_010, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);
  });

  it('propagates originating dispatchAttempt through chained scheduled-* turns and across worker restart for cancellation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-chain-attempt-'));
    dirs.push(dir);
    const task1 = 'cid/task-chain-1';
    const task2 = 'cid/task-chain-2';
    const h1 = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
      sessionDataDir: dir,
    });
    h1.queue.mark('om_chain_origin', '盯 CI', 1_000, 3);
    h1.queue.ingest([
      { uuid: 'ch-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'ch-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task1, scheduledOneShot: true },
      { uuid: 'ch-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h1.scope.emitReadyCodexTurns();
    expect(h1.emittedTerminals[0][4]).toBe('scheduled_wait');

    // Simulate a worker restart before task1 fires: restore anchors + attempts from disk.
    const h2 = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
      sessionDataDir: dir,
    });
    h2.scope.restoreScheduledTaskAnchorsOnce('structured');
    expect(h2.queue.scheduledTaskAnchor(task1)).toBe('om_chain_origin');
    expect(h2.queue.scheduledTaskAnchorAttempt(task1)).toBe(3);

    // Chained scheduled-1 wakes up, creates task2, and yields again.
    h2.queue.ingest([
      { uuid: 'ch-s1', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: task1, scheduledFireId: `${task1}@step-4` },
      { uuid: 'ch-r1', timestampMs: 2_001, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task1 },
      { uuid: 'ch-c2', timestampMs: 2_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task2, scheduledOneShot: true },
      { uuid: 'ch-f2', timestampMs: 2_003, kind: 'assistant_final', text: 'Waiting for Build Check (90s timer scheduled).' },
    ]);
    expect(h2.queue.scheduledTaskAnchor(task2)).toBe('om_chain_origin');
    expect(h2.queue.scheduledTaskAnchorAttempt(task2)).toBe(3);
    h2.scope.emitReadyCodexTurns();
    expect(h2.sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(h2.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);

    // task2 is cancelled before firing -> emits scheduled_wait_cancelled with exact origin turnId & dispatchAttempt 3.
    h2.queue.ingest([
      { uuid: 'ch-r2', timestampMs: 3_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task2 },
    ]);
    h2.scope.emitReadyCodexTurns();
    expect(h2.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toMatchObject([
      { turnId: 'om_chain_origin', dispatchAttempt: 3 },
    ]);
  });

  it('settles a chained one-shot retirement arriving in the same poll as its final', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-chain-same-poll-'));
    dirs.push(dir);
    const task1 = 'cid/task-same-poll-1';
    const task2 = 'cid/task-same-poll-2';
    const h1 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir,
    });
    h1.queue.mark('om_same_poll_origin', '盯 CI', 1_000, 3);
    h1.queue.ingest([
      { uuid: 'sp-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'sp-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task1, scheduledOneShot: true },
      { uuid: 'sp-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h1.scope.emitReadyCodexTurns();

    const h2 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir,
    });
    h2.scope.restoreScheduledTaskAnchorsOnce('structured');
    // The scheduled final and its retirement are consumed before drainEmittable.
    // The closed scheduled turn must not count as its own remaining sibling.
    h2.queue.ingest([
      { uuid: 'sp-s1', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: task1, scheduledFireId: `${task1}@step-4` },
      { uuid: 'sp-r1', timestampMs: 2_001, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task1 },
      { uuid: 'sp-c2', timestampMs: 2_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task2, scheduledOneShot: true },
      { uuid: 'sp-f2', timestampMs: 2_003, kind: 'assistant_final', text: 'Waiting for Build Check (90s timer scheduled).' },
      { uuid: 'sp-r2', timestampMs: 2_004, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task2 },
    ]);
    h2.scope.emitReadyCodexTurns();
    expect(h2.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toMatchObject([
      { turnId: 'om_same_poll_origin', dispatchAttempt: 3 },
    ]);
  });

  it('drains a substantive sibling wake before considering another timer cancellation', () => {
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true });
    const task1 = 'cid/task-sibling-answer-1';
    const task2 = 'cid/task-sibling-answer-2';
    h.queue.mark('om_sibling_origin', '盯 CI', 1_000, 3);
    h.queue.ingest([
      { uuid: 'sb-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'sb-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task1, scheduledOneShot: true },
      { uuid: 'sb-c2', timestampMs: 1_003, kind: 'scheduled_task_created', text: '', scheduledTaskId: task2, scheduledOneShot: true },
      { uuid: 'sb-f1', timestampMs: 1_004, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h.scope.emitReadyCodexTurns();
    h.queue.ingest([
      { uuid: 'sb-s1', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '',
        scheduledTaskId: task1, scheduledFireId: `${task1}@step-4` },
      { uuid: 'sb-f2', timestampMs: 2_001, kind: 'assistant_final', text: 'CI 全部通过。' },
      { uuid: 'sb-r2', timestampMs: 2_002, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task2 },
    ]);
    const order: string[] = [];
    h.scope.send = (msg: any) => {
      h.sent.push(msg);
      if (msg.type === 'scheduled_wait_cancelled') order.push(`cancel:${msg.dispatchAttempt ?? ''}`);
      if (msg.type === 'final_output') order.push(`final:${msg.content}`);
    };
    h.scope.emitReadyCodexTurns();
    h.scope.emitReadyCodexTurns();
    expect(order).toEqual(['final:CI 全部通过。']);
  });

  it('does not cancel a numeric chained origin ahead of an attemptless replayed origin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-mixed-queued-origin-'));
    dirs.push(dir);
    const task1 = 'cid/task-mixed-origin-1';
    const task2 = 'cid/task-mixed-origin-2';
    const h1 = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h1.queue.mark('om_chain_origin', '盯 CI', 1_000, 3);
    h1.queue.ingest([
      { uuid: 'mq-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'mq-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task1, scheduledOneShot: true },
      { uuid: 'mq-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h1.scope.emitReadyCodexTurns();

    const h2 = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h2.scope.restoreScheduledTaskAnchorsOnce('structured');
    h2.queue.mark('om_chain_origin', '盯 CI', 1_500);
    h2.queue.ingest([
      { uuid: 'mq-legacy-u', timestampMs: 1_501, kind: 'user', text: '盯 CI' },
      { uuid: 'mq-legacy-c', timestampMs: 1_502, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: 'cid/task-mixed-legacy', scheduledOneShot: true },
      { uuid: 'mq-legacy-f', timestampMs: 1_503, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
      { uuid: 'mq-s1', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '',
        scheduledTaskId: task1, scheduledFireId: `${task1}@step-4` },
      { uuid: 'mq-r1', timestampMs: 2_001, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task1 },
      { uuid: 'mq-c2', timestampMs: 2_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task2, scheduledOneShot: true },
      { uuid: 'mq-f2', timestampMs: 2_003, kind: 'assistant_final', text: 'Waiting for Build Check (90s timer scheduled).' },
      { uuid: 'mq-r2', timestampMs: 2_004, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task2 },
    ]);
    h2.scope.emitReadyCodexTurns();
    h2.scope.emitReadyCodexTurns();
    expect(h2.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(h2.emittedTerminals.some(args => args[0] === 'om_chain_origin' && args[4] === 'scheduled_wait')).toBe(true);
  });

  it('orders turn_terminal strictly before scheduled_wait_cancelled when the first terminal IPC attempt fails', () => {
    const h = createEmitHarness({
      zeroPrompt: false,
      replyDelivery: 'send',
      followUpReply: false,
      frozenImReplyTurn: () => true,
    });
    const order: string[] = [];
    let failOnce = true;
    h.scope.emitTurnTerminal = vi.fn((...args: any[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('ipc_disconnected');
      }
      h.emittedTerminals.push(args);
      order.push(`terminal:${args[0]}:${args[4]}`);
    });
    h.scope.send = vi.fn((msg: any) => {
      h.sent.push(msg);
      if (msg.type === 'scheduled_wait_cancelled') {
        order.push(`cancel:${msg.turnId}:${msg.dispatchAttempt ?? ''}`);
      }
    });

    const taskId = 'cid/task-ipc-order';
    h.queue.mark('om_ipc_order', '盯 CI', 1_000, 4);
    h.queue.ingest([
      { uuid: 'io-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'io-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'io-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    expect(() => h.scope.emitReadyCodexTurns()).toThrow('ipc_disconnected');
    expect(order).toEqual([]);

    // Timer retires while the failed terminal is waiting to retry.
    h.queue.ingest([
      { uuid: 'io-r1', timestampMs: 1_004, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
    ]);
    // Retry must emit turn_terminal (scheduled_wait) FIRST, then scheduled_wait_cancelled AFTER.
    h.scope.emitReadyCodexTurns();
    expect(order).toEqual([
      'terminal:om_ipc_order:scheduled_wait',
      'cancel:om_ipc_order:4',
    ]);
  });

  it('rejects cancellation on attemptless-plus-numeric proof ambiguity but still accepts a unique attemptless proof', () => {
    const ambiguous = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true });
    ambiguous.queue.mark('om_chain_origin', '盯 CI', 1_000);
    ambiguous.queue.ingest([
      { uuid: 'amb-user', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'amb-create-1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: 'cid/task-chain-1', scheduledOneShot: true },
      { uuid: 'amb-final-1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    ambiguous.scope.emitReadyCodexTurns();
    ambiguous.scope.emittedOneShotScheduleOriginTerminals.add(
      ambiguous.scope.oneShotScheduleOriginKey('om_chain_origin'),
    );
    ambiguous.scope.emittedOneShotScheduleOriginTerminals.add(
      ambiguous.scope.oneShotScheduleOriginKey('om_chain_origin', 2),
    );
    // An exact numeric miss must not borrow the sole attemptless proof.
    expect(ambiguous.scope.oneShotScheduleOriginProofKey({ turnId: 'om_chain_origin', dispatchAttempt: 3 })).toBeUndefined();
    ambiguous.queue.ingest([
      { uuid: 'amb-wake-1', timestampMs: 1_004, kind: 'scheduled_turn_start', text: '',
        scheduledTaskId: 'cid/task-chain-1', scheduledFireId: 'cid/task-chain-1@step-4' },
      { uuid: 'amb-create-2', timestampMs: 1_005, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: 'cid/task-chain-2', scheduledOneShot: true },
      { uuid: 'amb-final-2', timestampMs: 1_006, kind: 'assistant_final', text: 'Waiting for the next CI poll (90s timer scheduled).' },
    ]);
    ambiguous.scope.emitReadyCodexTurns();
    ambiguous.queue.ingest([
      { uuid: 'amb-retire-2', timestampMs: 1_007, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'cid/task-chain-2' },
    ]);
    ambiguous.scope.emitReadyCodexTurns();
    expect(ambiguous.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);

    const unique = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true });
    unique.queue.mark('om_chain_origin', '盯 CI', 1_000);
    unique.queue.ingest([
      { uuid: 'unique-user', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'unique-create-1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: 'cid/task-chain-1', scheduledOneShot: true },
      { uuid: 'unique-final-1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    unique.scope.emitReadyCodexTurns();
    unique.queue.ingest([
      { uuid: 'unique-wake-1', timestampMs: 1_004, kind: 'scheduled_turn_start', text: '',
        scheduledTaskId: 'cid/task-chain-1', scheduledFireId: 'cid/task-chain-1@step-4' },
      { uuid: 'unique-create-2', timestampMs: 1_005, kind: 'scheduled_task_created', text: '',
        scheduledTaskId: 'cid/task-chain-2', scheduledOneShot: true },
      { uuid: 'unique-final-2', timestampMs: 1_006, kind: 'assistant_final', text: 'Waiting for the next CI poll (90s timer scheduled).' },
    ]);
    unique.scope.emitReadyCodexTurns();
    unique.queue.ingest([
      { uuid: 'unique-retire-2', timestampMs: 1_007, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'cid/task-chain-2' },
    ]);
    unique.scope.emitReadyCodexTurns();
    expect(unique.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toMatchObject([{
      turnId: 'om_chain_origin', dispatchAttempt: undefined,
    }]);
  });

  it('cancels a direct one-shot wait after worker restart via durable wait-origin proof, without false-cancelling natural wakeups, pre-terminal crashes, or substantive finals', () => {
    // 1. Direct one-shot timer retired in worker gen 2 before any wakeup -> MUST emit scheduled_wait_cancelled and then remove anchor.
    const dir1 = mkdtempSync(join(tmpdir(), 'bmx-agy-direct-restart-cancel-'));
    dirs.push(dir1);
    const task1 = 'cid/task-direct-restart-1';
    const anchorsPath1 = join(dir1, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const g1 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir1,
    });
    g1.scope.workerSessionEventScope = { worker: { workerId: 'w-1', generation: 1 }, provesExecutionEvent: () => true };
    g1.queue.mark('om_direct_restart', '盯 CI', 1_000, 2);
    g1.queue.ingest([
      { uuid: 'dr-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'dr-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task1, scheduledOneShot: true },
      { uuid: 'dr-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    g1.scope.emitReadyCodexTurns();
    expect(g1.emittedTerminals).toHaveLength(1);
    expect(g1.emittedTerminals[0][4]).toBe('scheduled_wait');
    expect(readScheduledTaskAnchorState(anchorsPath1).waitOrigins.get(task1)).toEqual({
      turnId: 'om_direct_restart', dispatchAttempt: 2,
    });

    // Worker gen 2 restarts, restores durable state, receives scheduled_task_retired before any wakeup.
    const g2 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir1,
    });
    g2.scope.workerSessionEventScope = { worker: { workerId: 'w-2', generation: 2 }, provesExecutionEvent: () => true };
    g2.scope.restoreScheduledTaskAnchorsOnce('structured');
    g2.queue.ingest([
      { uuid: 'dr-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task1 },
    ]);
    // Crash window: if send('scheduled_wait_cancelled') throws, durable anchor stays as pendingCancel!
    let failOnce = true;
    const origSend = g2.scope.send;
    g2.scope.send = vi.fn((msg: any) => {
      if (msg.type === 'scheduled_wait_cancelled' && failOnce) {
        failOnce = false;
        throw new Error('ipc_down');
      }
      origSend(msg);
    });
    g2.scope.emitReadyCodexTurns();
    expect(g2.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(readScheduledTaskAnchorState(anchorsPath1).pendingCancels.get(task1)).toEqual({
      turnId: 'om_direct_restart', dispatchAttempt: 2,
    });

    // Worker gen 3 restarts after that crash, restores pendingCancels directly, delivers scheduled_wait_cancelled, and deletes anchor.
    const g3 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir1,
    });
    g3.scope.workerSessionEventScope = { worker: { workerId: 'w-3', generation: 3 }, provesExecutionEvent: () => true };
    g3.scope.restoreScheduledTaskAnchorsOnce('structured');
    g3.scope.emitReadyCodexTurns();
    expect(g3.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toMatchObject([
      { turnId: 'om_direct_restart', dispatchAttempt: 2 },
    ]);
    expect(readScheduledTaskAnchors(anchorsPath1).has(task1)).toBe(false);

    // 2. Natural wakeup after restart -> persists fired=true so even a subsequent restart before retirement emits ZERO cancellations.
    const dir2 = mkdtempSync(join(tmpdir(), 'bmx-agy-direct-restart-wake-'));
    dirs.push(dir2);
    const task2 = 'cid/task-direct-restart-wake';
    const anchorsPath2 = join(dir2, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const w1 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir2,
    });
    w1.queue.mark('om_direct_wake', '盯 CI', 1_000, 3);
    w1.queue.ingest([
      { uuid: 'dw-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'dw-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: task2, scheduledOneShot: true },
      { uuid: 'dw-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    w1.scope.emitReadyCodexTurns();
    const w2 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir2,
    });
    w2.scope.restoreScheduledTaskAnchorsOnce('structured');
    w2.queue.ingest([
      { uuid: 'dw-s1', timestampMs: 2_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: task2, scheduledFireId: `${task2}@step-4` },
      { uuid: 'dw-f2', timestampMs: 2_005, kind: 'assistant_final', text: 'CI 全部通过。' },
    ]);
    w2.scope.emitReadyCodexTurns();
    expect(readScheduledTaskAnchorState(anchorsPath2).firedTaskIds.has(task2)).toBe(true);
    expect(readScheduledTaskAnchorState(anchorsPath2).waitOrigins.has(task2)).toBe(false);
    // Gen 3 restarts before scheduled_task_retired lands: MUST NOT cancel!
    const w3 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir2,
    });
    w3.scope.restoreScheduledTaskAnchorsOnce('structured');
    w3.queue.ingest([
      { uuid: 'dw-r1', timestampMs: 2_010, kind: 'scheduled_task_retired', text: '', scheduledTaskId: task2 },
    ]);
    w3.scope.emitReadyCodexTurns();
    expect(w3.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);

    // 3. Absorbed history during reconcile: natural wake before retire -> ZERO cancel; offline kill without wake -> cancel!
    const dir3 = mkdtempSync(join(tmpdir(), 'bmx-agy-direct-restart-absorb-'));
    dirs.push(dir3);
    const taskFiredOffline = 'cid/task-offline-fired';
    const taskKilledOffline = 'cid/task-offline-killed';
    const anchorsPath3 = join(dir3, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    markScheduledTaskWaitOriginEmitted(anchorsPath3, taskFiredOffline, { turnId: 'om_off_fired', dispatchAttempt: 1 }, 1_000, 1);
    markScheduledTaskWaitOriginEmitted(anchorsPath3, taskKilledOffline, { turnId: 'om_off_killed', dispatchAttempt: 4 }, 1_001, 1);
    const ab = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir3,
    });
    ab.scope.workerSessionEventScope = { worker: { workerId: 'w-2', generation: 2 }, provesExecutionEvent: () => true };
    ab.scope.restoreScheduledTaskAnchorsOnce('structured');
    ab.queue.absorb([
      { uuid: 'ab-s1', timestampMs: 1_500, kind: 'scheduled_turn_start', text: '', scheduledTaskId: taskFiredOffline, scheduledFireId: `${taskFiredOffline}@step-4` },
      { uuid: 'ab-r1', timestampMs: 1_501, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskFiredOffline },
      { uuid: 'ab-r2', timestampMs: 1_502, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskKilledOffline },
    ]);
    ab.scope.emitReadyCodexTurns();
    expect(ab.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toMatchObject([
      { turnId: 'om_off_killed', dispatchAttempt: 4 },
    ]);
    expect(readScheduledTaskAnchors(anchorsPath3).has(taskKilledOffline)).toBe(false);

    // 4. Plain anchor without terminalEmitted proof (e.g. substantive reply or pre-terminal crash) -> NEVER guesses cancel!
    const dir4 = mkdtempSync(join(tmpdir(), 'bmx-agy-direct-restart-no-proof-'));
    dirs.push(dir4);
    const taskSubstantive = 'cid/task-substantive-restart';
    const s1 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir4,
    });
    s1.queue.mark('om_substantive_restart', '45 秒后提醒我', 1_000, 5);
    s1.queue.ingest([
      { uuid: 'sr-u1', timestampMs: 1_001, kind: 'user', text: '45 秒后提醒我' },
      { uuid: 'sr-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskSubstantive, scheduledOneShot: true },
      { uuid: 'sr-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Timer scheduled for 45 seconds. I will report the CI result then.' },
    ]);
    s1.scope.emitReadyCodexTurns();
    const s2 = createEmitHarness({
      zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir4,
    });
    s2.scope.restoreScheduledTaskAnchorsOnce('structured');
    s2.queue.ingest([
      { uuid: 'sr-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskSubstantive },
    ]);
    s2.scope.emitReadyCodexTurns();
    expect(s2.sent.filter(m => m.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(s2.queue.peekRetiredOneShotScheduleOwners()).toEqual([]);
    expect(readScheduledTaskAnchors(join(dir4, 'turn-marks', 'sess-agy-cron.cron-anchors.json')).has(taskSubstantive)).toBe(false);
  });

  it('records natural fire during an active explicit turn instead of cancelling the fired origin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-active-explicit-fire-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'transcript.jsonl');
    const timer = 'cid/task-active-explicit-fire';
    const base = Date.UTC(2026, 11, 28, 8, 28, 20);
    const ts = (seconds: number) => new Date(base + seconds * 1000).toISOString();
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_active_fire_origin', 'watch CI', base, 2);
    const initial = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(1), content: '<USER_REQUEST>\nwatch CI\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(2), tool_calls: [{ name: 'schedule', args: { DurationSeconds: 45, Prompt: 'Check CI' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: ts(3), content: `Tool is running as a background task with task id: ${timer}\nTask Description: Timer: 45s, Prompt: Check CI\n` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(4), content: 'Waiting for CI (45s timer scheduled).' },
    ];
    writeFileSync(transcriptPath, initial.map(record => JSON.stringify(record)).join('\n') + '\n');
    let state: AntigravityTranscriptState = {};
    const first = drainAntigravityTranscript(transcriptPath, 0, state, { flushTrailingFinal: true });
    state = first.state;
    h.queue.ingest(first.events);
    h.scope.emitReadyCodexTurns();

    h.queue.mark('om_other_active', 'unrelated active request', base + 5_000);
    writeFileSync(transcriptPath, [...initial,
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(5), content: '<USER_REQUEST>\nunrelated active request\n</USER_REQUEST>' },
      { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts(6), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(6)} sender=${timer} priority=MESSAGE_PRIORITY_HIGH content=Check CI\n</SYSTEM_MESSAGE>` },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    const second = drainAntigravityTranscript(transcriptPath, first.newOffset, state, { flushTrailingFinal: true });
    expect(second.events.some(event => event.kind === 'scheduled_task_retired'
      && event.scheduledTaskId === timer && event.scheduledNaturalFire === true)).toBe(true);
    h.queue.ingest(second.events);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(h.queue.peekRetiredOneShotScheduleOwners()).toEqual([]);
  });

  it('records fire before an active explicit turn can return before its origin terminal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-fire-before-origin-terminal-'));
    dirs.push(dir);
    const taskId = 'cid/task-fire-before-origin-terminal';
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_fire_before_origin_terminal', 'watch CI', 1_000, 2);
    h.queue.ingest([
      { uuid: 'fbot-u1', timestampMs: 1_001, kind: 'user', text: 'watch CI' },
      { uuid: 'fbot-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'fbot-s1', timestampMs: 1_003, kind: 'scheduled_turn_start', text: '', scheduledTaskId: taskId, scheduledFireId: `${taskId}@step-4` },
      { uuid: 'fbot-f1', timestampMs: 1_004, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(readScheduledTaskAnchorState(anchorsPath).firedTaskIds.has(taskId)).toBe(true);
    h.queue.ingest([
      { uuid: 'fbot-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
  });

  it('does not make non-Antigravity scheduled turns depend on Antigravity fire persistence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-grok-scheduled-fire-'));
    dirs.push(dir);
    const taskId = 'cid/task-grok-scheduled-fire';
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.scope.lastInitConfig.cliId = 'grok';
    h.scope.markScheduledTaskFired = () => { throw new Error('EACCES: non-Antigravity persistence must not run'); };
    h.queue.restoreScheduledTaskAnchors(new Map([[taskId, 'om_grok_topic']]));
    h.queue.ingest([
      { uuid: 'grok-s1', timestampMs: 1_000, kind: 'scheduled_turn_start', text: '', scheduledTaskId: taskId, scheduledFireId: `${taskId}@step-4` },
      { uuid: 'grok-f1', timestampMs: 1_001, kind: 'assistant_final', text: 'Grok scheduled answer.' },
    ]);
    expect(() => h.scope.emitReadyCodexTurns()).not.toThrow();
    expect(h.sent.filter(message => message.type === 'final_output')).toMatchObject([
      { turnId: `scheduled-${taskId}@step-4`, replyTurnId: 'om_grok_topic', content: 'Grok scheduled answer.' },
    ]);
  });

  it('suppresses a natural retirement in absorb without creating a cancellation candidate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-absorb-natural-fire-'));
    dirs.push(dir);
    const taskId = 'cid/task-absorb-natural-fire';
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    expect(markScheduledTaskWaitOriginEmitted(anchorsPath, taskId,
      { turnId: 'om_absorb_natural', dispatchAttempt: 1 }, 1_000, 1)).toBe(true);
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.scope.restoreScheduledTaskAnchorsOnce('structured');
    const pending = vi.fn();
    h.queue.setScheduledTaskAnchorObserver(undefined, undefined, undefined, pending);
    h.queue.absorb([{ uuid: 'absorb-natural-retire', timestampMs: 2_000, kind: 'scheduled_task_retired',
      text: '', scheduledTaskId: taskId, scheduledNaturalFire: true }]);
    h.scope.emitReadyCodexTurns();
    expect(h.queue.peekRetiredOneShotScheduleOwners()).toEqual([]);
    expect(pending).not.toHaveBeenCalled();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
  });

  it('honors durable fire evidence written after the in-memory owner closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-durable-fired-readback-'));
    dirs.push(dir);
    const taskId = 'cid/task-durable-fired-readback';
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_durable_fired_readback', 'watch CI', 1_000, 2);
    h.queue.ingest([
      { uuid: 'dfr-u1', timestampMs: 1_001, kind: 'user', text: 'watch CI' },
      { uuid: 'dfr-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'dfr-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h.scope.emitReadyCodexTurns();
    // Another writer can persist natural fire after this worker already closed
    // the owner, leaving this process without an in-memory fired marker.
    markScheduledTaskFired(anchorsPath, taskId, 1_500);
    h.queue.ingest([
      { uuid: 'dfr-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(h.queue.peekRetiredOneShotScheduleOwners()).toEqual([]);
  });

  it('holds an attemptless origin behind an older numeric proof until its own terminal arrives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-attemptless-queued-origin-'));
    dirs.push(dir);
    const olderTask = 'cid/task-attemptless-older';
    const retryTask = 'cid/task-attemptless-retry';
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_shared_origin', 'watch CI', 1_000, 2);
    h.queue.ingest([
      { uuid: 'aqo-u1', timestampMs: 1_001, kind: 'user', text: 'watch CI' },
      { uuid: 'aqo-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: olderTask, scheduledOneShot: true },
      { uuid: 'aqo-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'CI is already green.' },
    ]);
    h.scope.emitReadyCodexTurns();
    h.queue.mark('om_shared_origin', 'watch CI', 2_000);
    h.queue.ingest([
      { uuid: 'aqo-u2', timestampMs: 2_001, kind: 'user', text: 'watch CI' },
      { uuid: 'aqo-c2', timestampMs: 2_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: retryTask, scheduledOneShot: true },
      { uuid: 'aqo-f2', timestampMs: 2_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
      { uuid: 'aqo-r2', timestampMs: 2_004, kind: 'scheduled_task_retired', text: '', scheduledTaskId: retryTask },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(h.emittedTerminals.some(args => args[0] === 'om_shared_origin'
      && args[3] === undefined && args[4] === 'scheduled_wait')).toBe(true);
  });

  it('restores and settles every durable origin beyond twenty without deleting unsettled anchors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-restore-overflow-'));
    dirs.push(dir);
    const anchorsPath = join(dir, 'anchors.json');
    for (let index = 0; index < 21; index += 1) {
      expect(markScheduledTaskWaitOriginEmitted(anchorsPath, `overflow-${index}`,
        { turnId: `om_overflow_${index}`, dispatchAttempt: index }, 1_000 + index, 1)).toBe(true);
    }
    const queue = new CodexBridgeQueue(() => 10_000);
    const state = readScheduledTaskAnchorState(anchorsPath);
    queue.setScheduledTaskAnchorObserver(undefined,
      (taskId, expected) => deleteScheduledTaskAnchor(anchorsPath, taskId, undefined, expected), undefined,
      owner => markScheduledTaskPendingCancel(anchorsPath, owner.taskId,
        { turnId: owner.turnId, ...(owner.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}) }, 10_000, 1));
    queue.restoreScheduledTaskAnchors(state.anchors, state.attempts, state);
    queue.ingest([
      { uuid: 'overflow-retire-oldest', timestampMs: 10_001, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'overflow-0' },
      { uuid: 'overflow-retire-newest', timestampMs: 10_002, kind: 'scheduled_task_retired', text: '', scheduledTaskId: 'overflow-20' },
    ]);
    expect(queue.peekRetiredOneShotScheduleOwners().map(owner => owner.taskId)).toEqual(expect.arrayContaining(['overflow-0', 'overflow-20']));
    queue.commitScheduledTaskAnchorRetirements();
    expect(readScheduledTaskAnchors(anchorsPath).has('overflow-0')).toBe(true);
    expect(readScheduledTaskAnchors(anchorsPath).has('overflow-20')).toBe(true);
    expect(readScheduledTaskAnchorState(anchorsPath).pendingCancels.has('overflow-0')).toBe(true);

    queue.takeRetiredOneShotScheduleOwner('overflow-0');
    queue.takeRetiredOneShotScheduleOwner('overflow-20');
    expect(readScheduledTaskAnchors(anchorsPath).has('overflow-0')).toBe(false);
    expect(readScheduledTaskAnchors(anchorsPath).has('overflow-20')).toBe(false);
  });

  it('keeps durable attemptless identity exact when a numeric proof exists, and accepts it when unambiguous', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-mixed-durable-attempt-'));
    dirs.push(dir);
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    expect(markScheduledTaskPendingCancel(anchorsPath, 'mixed-durable',
      { turnId: 'om_mixed_durable' }, 1_000, 1)).toBe(true);
    const mixed = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    mixed.scope.restoreScheduledTaskAnchorsOnce('structured');
    mixed.scope.emittedOneShotScheduleOriginTerminals.add(mixed.scope.oneShotScheduleOriginKey('om_mixed_durable', 7));
    mixed.scope.emitReadyCodexTurns();
    expect(mixed.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);

    const exact = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    exact.scope.restoreScheduledTaskAnchorsOnce('structured');
    exact.scope.emitReadyCodexTurns();
    expect(exact.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toMatchObject([
      { turnId: 'om_mixed_durable', dispatchAttempt: undefined },
    ]);
  });

  it('preserves the originating reply target when retirement precedes natural fire', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-retire-before-fire-'));
    dirs.push(dir);
    const taskId = 'cid/task-retire-before-fire';
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_retire_before_fire', '盯 CI', 1_000, 2);
    h.queue.ingest([
      { uuid: 'rbf-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'rbf-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'rbf-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    h.scope.emitReadyCodexTurns();
    h.queue.ingest([
      { uuid: 'rbf-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
      { uuid: 'rbf-s1', timestampMs: 2_001, kind: 'scheduled_turn_start', text: '', scheduledTaskId: taskId, scheduledFireId: `${taskId}@step-4` },
      { uuid: 'rbf-f2', timestampMs: 2_002, kind: 'assistant_final', text: 'CI passed naturally.' },
    ]);
    h.scope.emitReadyCodexTurns();
    expect(h.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toEqual([]);
    expect(h.sent.filter(message => message.type === 'final_output')).toMatchObject([
      { turnId: `scheduled-${taskId}@step-4`, replyTurnId: 'om_retire_before_fire', content: 'CI passed naturally.' },
    ]);
    expect(readScheduledTaskAnchorState(anchorsPath).firedTaskIds.has(taskId)).toBe(true);
  });

  it('retries wait-origin persistence after an injected write failure before allowing restart cancellation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-origin-write-retry-'));
    dirs.push(dir);
    const taskId = 'cid/task-origin-write-retry';
    const anchorsPath = join(dir, 'turn-marks', 'sess-agy-cron.cron-anchors.json');
    const h = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    h.queue.mark('om_origin_write_retry', '盯 CI', 1_000, 2);
    h.queue.ingest([
      { uuid: 'owr-u1', timestampMs: 1_001, kind: 'user', text: '盯 CI' },
      { uuid: 'owr-c1', timestampMs: 1_002, kind: 'scheduled_task_created', text: '', scheduledTaskId: taskId, scheduledOneShot: true },
      { uuid: 'owr-f1', timestampMs: 1_003, kind: 'assistant_final', text: 'Waiting for CI (45s timer scheduled).' },
    ]);
    const original = h.scope.markScheduledTaskWaitOriginEmitted;
    let fail = true;
    h.scope.markScheduledTaskWaitOriginEmitted = (...args: any[]) => {
      if (fail) throw new Error('EACCES: injected wait-origin write failure');
      return original(...args);
    };
    expect(() => h.scope.emitReadyCodexTurns()).toThrow('EACCES');
    expect(readScheduledTaskAnchorState(anchorsPath).waitOrigins.has(taskId)).toBe(false);
    fail = false;
    h.scope.emitReadyCodexTurns();
    expect(readScheduledTaskAnchorState(anchorsPath).waitOrigins.get(taskId)).toMatchObject({
      turnId: 'om_origin_write_retry', dispatchAttempt: 2,
    });

    const restarted = createEmitHarness({ zeroPrompt: false, replyDelivery: 'send', followUpReply: false,
      frozenImReplyTurn: () => true, sessionDataDir: dir });
    restarted.scope.restoreScheduledTaskAnchorsOnce('structured');
    restarted.queue.ingest([
      { uuid: 'owr-r1', timestampMs: 2_000, kind: 'scheduled_task_retired', text: '', scheduledTaskId: taskId },
    ]);
    restarted.scope.emitReadyCodexTurns();
    expect(restarted.sent.filter(message => message.type === 'scheduled_wait_cancelled')).toMatchObject([
      { turnId: 'om_origin_write_retry', dispatchAttempt: 2 },
    ]);
  });
});
