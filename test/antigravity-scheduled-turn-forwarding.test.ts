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
  bridgeGateInputForTurn,
  bridgePostText,
  isBridgeNothingToSendFinal,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import { bridgeTurnOutcome } from '../src/utils/usage-limit-tracker.js';
import {
  deleteScheduledTaskAnchor,
  readScheduledTaskAnchors,
  upsertScheduledTaskAnchor,
} from '../src/services/bridge-scheduled-anchors.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createEmitHarness(opts: {
  zeroPrompt: boolean;
  adoptMode?: boolean;
  replyDelivery?: 'send' | 'transcript';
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
      promptInjection: opts.zeroPrompt ? 'none' : 'default',
    },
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
    bridgeGateInputForTurn,
    structuredFallbackKind,
    bridgePostText,
    bridgeTurnOutcome,
    isBridgeNothingToSendFinal,
    replyDeliveryMode: () => opts.replyDelivery ?? (opts.zeroPrompt ? 'transcript' : 'send'),
    shouldSuppressStructuredFallback,
    deliveredFinalFailureNoticeSuppressed: () => false,
    frozenImReplyTurn: () => false,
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
    readScheduledTaskAnchors,
    upsertScheduledTaskAnchor,
    deleteScheduledTaskAnchor,
    scheduledAnchorsRestored: false,
  };
  scope.formatLocalTurnFields = loadWorkerFunction('formatLocalTurnFields', scope);
  scope.scheduledTaskAnchorsFilePath = () =>
    opts.sessionDataDir ? join(opts.sessionDataDir, 'turn-marks', 'sess-agy-cron.cron-anchors.json') : undefined;
  scope.persistScheduledTaskAnchor = loadWorkerFunction('persistScheduledTaskAnchor', scope);
  scope.removePersistedScheduledTaskAnchor = loadWorkerFunction('removePersistedScheduledTaskAnchor', scope);
  scope.syncCronTaskAnchorsToDaemon = loadWorkerFunction('syncCronTaskAnchorsToDaemon', scope);
  scope.restoreScheduledTaskAnchorsOnce = loadWorkerFunction('restoreScheduledTaskAnchorsOnce', scope);
  scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
  queue.setScheduledTaskAnchorObserver(
    (taskId, anchor) => {
      scope.persistScheduledTaskAnchor(taskId, anchor);
      scope.syncCronTaskAnchorsToDaemon();
    },
    (taskId) => {
      scope.removePersistedScheduledTaskAnchor(taskId);
      scope.syncCronTaskAnchorsToDaemon();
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
});
