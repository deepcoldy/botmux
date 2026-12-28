import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AntigravityBackgroundReplyPreview,
  antigravityDeferredPreservedFinalSuppressed,
  antigravityFoldedSuccessorFinalCoversCandidate,
  antigravityPreviewSuppressedByFinalSend,
  buildAntigravityDeferredPreservedBatch,
  hasAntigravitySilentSentinel,
  isAntigravitySilentBackgroundReply,
  resolveAntigravityFoldedSuccessorFinalDelivery,
  isAntigravityBackgroundReply,
  isAntigravityOrdinaryProgress,
  shouldDeferAntigravityPreservedFinal,
  shouldEmitAntigravityBackgroundReply,
} from '../src/services/antigravity-background-reply.js';
import { drainAntigravityTranscript, hasAntigravityPendingTasks } from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { LocalPassthroughTurnTracker } from '../src/core/local-passthrough-turn.js';
import { createAntigravityAdapter, isAntigravityInterruptedScreen, parseAntigravityFooterCounts, parseAntigravityFooterEvidence, parseAntigravityFooterSubagents } from '../src/adapters/cli/antigravity.js';
import {
  shouldDeferAntigravityQuietFinalForProgramStatus,
  shouldFireIdleAfterAntigravityQuietFlush,
} from '../src/core/program-status-gate.js';
import { STALE_PROGRAM_STATUS_QUIET_MS } from '../src/utils/stale-program-status.js';
import {
  antigravitySupersededHostDeferIndex,
  attributableBridgeReplyMarkers,
  attributableSupersededFinalMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  buildBridgeSendMarkerContent,
  composeFailedBridgeFallbackContent,
  isBridgeNothingToSendFinal,
  isFinalBridgeSendMarker,
  resolveAntigravityFoldedHostDeliveredFinalMarkers,
  shouldDeferAntigravitySupersededHostEmit,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

afterEach(() => vi.useRealTimers());

function rig() {
  const root = mkdtempSync(join(tmpdir(), 'agy-background-reply-'));
  const path = join(root, 'transcript.jsonl');
  const markerPath = join(root, 'turn-sends.jsonl');
  const queue = new CodexBridgeQueue();
  const scope: Record<string, any> = {
    structuredBridgeIs: (id: string) => id === 'antigravity',
    antigravityPendingRebind: false,
    antigravityBridgeState: () => scope.state,
    state: {},
    WORKER_STARTED_AT_MS: 0,
    hasAntigravityPendingTasks,
    antigravityBackgroundReplyPreview: new AntigravityBackgroundReplyPreview(),
    codexBridgeFallbackActive: () => true,
    sessionId: 'sid-background',
    replyDeliveryMode: () => 'transcript',
    bridgeMarkerPath: () => markerPath,
    closeRequested: false,
    existsSync, readFileSync,
    codexBridgeQueue: queue,
    codexBridgeOffset: 0,
    codexBridgePendingTail: '',
    backend: {},
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    cliAdapter: createAntigravityAdapter(),
    screen: '>\n────────\n? for shortcuts · 1 task(s) · /tasks',
    captureAntigravityFooterScreen: () => scope.screen,
    busyProbeRegion: (s: string) => s,
    stripAnsiScreenText: (s: string) => s,
    isAntigravityInterruptedScreen,
    parseAntigravityFooterCounts, parseAntigravityFooterEvidence, parseAntigravityFooterSubagents,
    antigravityInterruptedFallbackWatchdog: { observe: () => false },
    antigravityFooterSubagents: 0,
    antigravityHeldForFooterSubagents: false,
    antigravityFooterTaskEvidenceForActiveTurn: () => scope.newTask,
    newTask: true,
    shouldDeferAntigravityQuietFinalForProgramStatus: () => false,
    shouldFireIdleAfterAntigravityQuietFlush: () => false,
    STALE_PROGRAM_STATUS_QUIET_MS: 1000,
    lastInitConfig: { cliId: 'antigravity', chatId: 'oc_test', rootMessageId: 'om_root', promptInjection: 'default' },
    followUpReplyLive: undefined,
    foldReplyEnabled: () => scope.followUpReplyLive ?? scope.lastInitConfig?.followUpReply === true,
    send: vi.fn(),
    log: vi.fn(),
    emitReadyCodexTurns: vi.fn(),
    codexBridgeIngest: vi.fn((options: any) => {
      const result = drainAntigravityTranscript(path, scope.codexBridgeOffset, scope.state, {
        flushTrailingFinal: options.flushAntigravityTrailingFinal,
        expectedTrailingFinal: options.expectedAntigravityTrailingFinal,
      });
      scope.state = result.state;
      queue.ingest(result.events);
      options.onDrainedEvents(result.events);
    }),
  };
  scope.readSendMarkers = loadWorkerFunction('readSendMarkers', scope);
  scope.publishAntigravityBackgroundReply = loadWorkerFunction('publishAntigravityBackgroundReply', scope);
  scope.setFollowUpReplyLive = loadWorkerFunction('setFollowUpReplyLive', scope);
  const tick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
  const observe = loadWorkerFunction<(event: any, turn: any) => void>('observeCodexMidTurnReply', scope);
  queue.setMidTurnReplyObserver(observe);
  const terminals: Array<{ turnId: string; status: string }> = [];
  const terminalDispositions: Array<{ turnId: string; outputDisposition: string }> = [];
  const settleScope: Record<string, any> = {
    cliSpawnGeneration: 1,
    isExistingAppServerSharedBridge: () => false,
    universalOutputHandoff: false,
    workerSessionEventScope: undefined,
    recoverTraexQuotaTurn: () => false,
    traexNativeContinuation: { hasTranscriptContinuation: () => false },
    modelRemovalReceipts: new Map(),
    deliveredFinalFailureNoticeSuppressed: () => false,
    usageLimitTracker: { noteTurnCompleted: () => {} },
    ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE: 'antigravity_turn_superseded',
    frozenImReplyTurn: () => false,
    zeroPromptTerminalSync: () => scope.lastInitConfig?.promptInjection === 'none',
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
    antigravitySupersededHostDeferIndex,
    shouldDeferAntigravitySupersededHostEmit,
    shouldSuppressStructuredFallback,
    isBridgeNothingToSendFinal,
    bridgePostText,
    formatLocalTurnFields: (u: string, c: string) => ({ userText: u, content: c }),
    attributableExplicitReplyMarkersForTurnWindow: loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', {}),
    notifyExplicitRepliesObserved: () => {},
    armPostTerminalInputFence: vi.fn(),
    checkpointCodexAdoptRecovery: vi.fn(),
    checkpointStructuredBridgeRecovery: vi.fn(),
    releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
    retireRpcLifecycleFromStructuredTerminal: vi.fn(),
    retireStructuredTurnAttribution: vi.fn(),
    emitTurnTerminal: (turnId: string, status: string, _errorCode?: string, _dispatchAttempt?: number, outputDisposition?: string) => {
      terminals.push({ turnId, status });
      if (outputDisposition !== undefined) terminalDispositions.push({ turnId, outputDisposition });
    },
  };
  for (const [key, value] of Object.entries(settleScope)) {
    if (!(key in scope)) scope[key] = value;
  }
  const realEmitReadyCodexTurns = loadWorkerFunction<() => void>('emitReadyCodexTurns', scope);
  let step = 0;
  const append = (...records: object[]) => {
    appendFileSync(path, records.map(record => JSON.stringify({ step_index: step++, created_at: new Date().toISOString(), ...record }) + '\n').join(''));
    const result = drainAntigravityTranscript(path, scope.codexBridgeOffset, scope.state);
    scope.state = result.state;
    scope.codexBridgeOffset = result.newOffset;
    scope.codexBridgePendingTail = result.pendingTail;
    queue.ingest(result.events);
  };
  return { scope, queue, append, tick, settle: realEmitReadyCodexTurns, terminals, terminalDispositions,
    markers: (records: object[]) => writeFileSync(markerPath, records.map(record => JSON.stringify(record) + '\n').join('')),
    close: () => rmSync(root, { recursive: true, force: true }) };
}

const user = (content: string) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const answer = (content: string) => ({ type: 'PLANNER_RESPONSE', content });
const running = { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-watcher' };

describe('Antigravity replies while background work is still running', () => {
  it('does not attribute a pre-input planner record to the successor and still posts current progress', () => {
    const h = rig();
    try {
      h.scope.lastInitConfig.followUpReply = true;
      h.queue.mark('om_A', 'request A', Date.now());
      h.append({ ...user('request A'), step_index: 0 });
      h.queue.mark('om_B', 'request B', Date.now());
      h.append({ ...user('request B'), step_index: 5 });
      h.append({
        step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'LATE_A_NARRATION',
        tool_calls: [{ name: 'read_file', args: { path: 'a.ts' } }],
      });
      h.append({
        step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'CURRENT_B_NARRATION',
        tool_calls: [{ name: 'read_file', args: { path: 'b.ts' } }],
      });
      const progress = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply');
      expect(progress).toEqual([expect.objectContaining({
        turnId: 'om_B', answer: 'CURRENT_B_NARRATION', antigravityProgress: true,
      })]);
    } finally { h.close(); }
  });

  it('suppresses tool narration at or before an error step and permits newer recovery progress', () => {
    const h = rig();
    try {
      h.scope.lastInitConfig.followUpReply = true;
      h.queue.mark('om_error', 'request error', Date.now());
      h.append(user('request error'));
      h.append({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'ERROR', content: 'model failed' });
      h.append({
        step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'STALE_BEFORE_ERROR',
        tool_calls: [{ name: 'read_file', args: { path: 'stale.ts' } }],
      });
      h.append({
        step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'STALE_AT_ERROR',
        tool_calls: [{ name: 'read_file', args: { path: 'equal.ts' } }],
      });
      h.append({
        step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'RECOVERY_PROGRESS',
        tool_calls: [{ name: 'read_file', args: { path: 'recovery.ts' } }],
      });
      const progress = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply');
      expect(progress).toEqual([expect.objectContaining({
        turnId: 'om_error', answer: 'RECOVERY_PROGRESS', antigravityProgress: true,
      })]);
    } finally { h.close(); }
  });

  it('posts planner text alongside foreground tools once and keeps the final independent', () => {
    const h = rig();
    try {
      h.scope.lastInitConfig.followUpReply = true;
      h.queue.mark('om_foreground', 'Evaluate this issue', Date.now());
      h.append(user('Evaluate this issue'), {
        type: 'PLANNER_RESPONSE', status: 'DONE', content: 'I am checking the implementation.',
        tool_calls: [{ name: 'read_file', args: { path: 'worker.ts' } }],
      });
      const progress = h.scope.send.mock.calls.map(([msg]: any[]) => msg);
      expect(progress).toEqual([expect.objectContaining({
        type: 'absorbed_reply', turnId: 'om_foreground',
        answer: 'I am checking the implementation.', progress: true, antigravityProgress: true,
      })]);
      expect(progress[0].backgroundProgress).toBeUndefined();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.tick(); h.tick();
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      h.append(answer('Here is the completed evaluation.'));
      h.scope.newTask = false;
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_foreground', finalText: 'Here is the completed evaluation.' },
      ]);
    } finally { h.close(); }
  });

  it('gates speculative Antigravity background previews on followUpReply and suppresses wakeup placeholders when botmux send delivers final', () => {
    expect(shouldEmitAntigravityBackgroundReply({ replyDelivery: 'send', followUpReply: false })).toBe(false);
    expect(shouldEmitAntigravityBackgroundReply({ replyDelivery: 'send', followUpReply: true })).toBe(true);
    expect(shouldEmitAntigravityBackgroundReply({ replyDelivery: 'transcript', followUpReply: false })).toBe(true);
    expect(shouldEmitAntigravityBackgroundReply({ replyDelivery: 'send', zeroPrompt: true, followUpReply: false })).toBe(true);
    expect(shouldEmitAntigravityBackgroundReply({ replyDelivery: 'send', adoptMode: true, followUpReply: false })).toBe(true);
    expect(shouldEmitAntigravityBackgroundReply({ replyDelivery: 'send', preservedFinal: true, followUpReply: false })).toBe(true);
    expect(shouldDeferAntigravityPreservedFinal({ replyDelivery: 'send', preservedFinal: true, followUpReply: false })).toBe(true);
    expect(shouldDeferAntigravityPreservedFinal({ replyDelivery: 'send', preservedFinal: true, followUpReply: true })).toBe(false);
    expect(shouldDeferAntigravityPreservedFinal({ replyDelivery: 'transcript', preservedFinal: true, followUpReply: false })).toBe(false);
    expect(shouldDeferAntigravityPreservedFinal({ replyDelivery: 'send', zeroPrompt: true, preservedFinal: true, followUpReply: false })).toBe(false);
    expect(shouldDeferAntigravityPreservedFinal({ replyDelivery: 'send', adoptMode: true, preservedFinal: true, followUpReply: false })).toBe(false);

    vi.useFakeTimers({ now: 1_796_100_000_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      const markedAt = Date.now();
      h.queue.mark('om_send_bg_explicit_final', '核查门神与队列状态', markedAt);
      h.append(
        user('核查门神与队列状态'),
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-70' },
        answer('Waiting for the Doorgod query task (task-70) to complete.'),
      );
      // Quiet-tick preview must stay suppressed in send mode when followUpReply is off.
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();

      // Wakeup 1 launches a second background task; neither wakeup may leak its
      // `Waiting for task-N` placeholder mid-turn while followUpReply is off.
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-70 content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-80' },
        answer('Waiting for rta-grant-tcs-perm (task-80) to complete.'),
      );
      expect(h.scope.send).not.toHaveBeenCalled();

      // Wakeup 2: the model delivers its authoritative answer via `botmux send --response-kind final`
      // and ends the transcript with `BOTMUX_NOTHING_TO_SEND`.
      vi.advanceTimersByTime(1000);
      h.markers([{
        sessionId: 'sid-background',
        turnId: 'om_send_bg_explicit_final',
        responseKind: 'final',
        messageId: 'om_explicit_final_card',
        sentAtMs: Date.now(),
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }]);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-80 content=Task finished\n</SYSTEM_MESSAGE>' },
        answer('BOTMUX_NOTHING_TO_SEND'),
      );
      expect(h.scope.send).not.toHaveBeenCalled();

      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      h.settle();
      // Authoritative final send marker suppresses both deferred wakeup placeholders AND fallback final_output.
      expect(h.scope.send).not.toHaveBeenCalled();
      expect(h.terminals).toContainEqual({ turnId: 'om_send_bg_explicit_final', status: 'completed' });

      // Legacy unclassified short `botmux send` + `BOTMUX_NOTHING_TO_SEND` also suppresses a longer waiting placeholder.
      vi.advanceTimersByTime(1000);
      const legacyMarkedAt = Date.now();
      h.scope.screen = '>\n────────\n? for shortcuts · 1 task(s) · /tasks';
      h.scope.newTask = true;
      h.queue.mark('om_send_bg_legacy_short', '帮我授权', legacyMarkedAt);
      h.append(
        user('帮我授权'),
        running,
        answer(`Waiting for the long permission grant verification script (task-193) to finish executing: ${'checking_cluster_shard_status_'.repeat(6)}`),
      );
      vi.advanceTimersByTime(500);
      h.markers([{
        sessionId: 'sid-background',
        turnId: 'om_send_bg_legacy_short',
        messageId: 'om_legacy_short_card',
        sentAtMs: Date.now(),
        contentLength: 3,
        previewText: '已授权',
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }]);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer('BOTMUX_NOTHING_TO_SEND'),
      );
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      h.settle();
      expect(h.scope.send).not.toHaveBeenCalled();
      expect(h.terminals).toContainEqual({ turnId: 'om_send_bg_legacy_short', status: 'completed' });

      // Turning followUpReply on live flushes already-deferred preserved finals and enables live previews.
      vi.advanceTimersByTime(1000);
      h.scope.screen = '>\n────────\n? for shortcuts · 1 task(s) · /tasks';
      h.scope.newTask = true;
      h.queue.mark('om_send_bg_live_on', '继续跑测试', Date.now());
      h.append(
        user('继续跑测试'),
        running,
        answer('Held pre-wakeup status before live switch.'),
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        running,
        answer('Waiting for test suite.'),
      );
      expect(h.scope.send).not.toHaveBeenCalled();
      h.scope.setFollowUpReplyLive(true);
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        turnId: 'om_send_bg_live_on',
        answer: 'Held pre-wakeup status before live switch.',
        progress: true,
        backgroundProgress: true,
        antigravityPreservedFinal: true,
      }));
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        turnId: 'om_send_bg_live_on',
        answer: 'Waiting for test suite.',
        progress: true,
        backgroundProgress: true,
      }));
    } finally { h.close(); }
  });

  it('preserves a pre-wakeup conclusion at turn settlement when no final botmux send occurred (including progress-only or bare-sentinel post-wakeup)', () => {
    vi.useFakeTimers({ now: 1_796_200_000_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      const conclusion = '完整结论：目标群 ID 是 oc_conclusion_5232，所有校验均已通过。';
      const cleanup = '收尾附言：任务结束了。';
      const markedAt = Date.now();
      h.queue.mark('om_pre_wakeup_conclusion', '核验目标群', markedAt);
      // Even if an explicit progress send happened, a missing final send must NOT swallow the conclusion.
      h.markers([{
        sessionId: 'sid-background',
        turnId: 'om_pre_wakeup_conclusion',
        responseKind: 'progress',
        messageId: 'om_progress_only',
        sentAtMs: markedAt + 100,
        contentLength: 6,
        previewText: '正在核验目标群',
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }]);
      h.append(user('核验目标群'), running, answer(conclusion));

      // No speculative card while the task is running with followUpReply off.
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();

      // At wakeup time the worker holds the pre-wakeup text until turn settlement
      // can verify whether `botmux send --response-kind final` covered the turn.
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(cleanup),
      );
      expect(h.scope.send).not.toHaveBeenCalled();

      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual([
        expect.objectContaining({
          type: 'absorbed_reply',
          turnId: 'om_pre_wakeup_conclusion',
          answer: conclusion,
          backgroundProgress: true,
          antigravityPreservedFinal: true,
        }),
        expect.objectContaining({
          type: 'final_output',
          turnId: 'om_pre_wakeup_conclusion',
          content: cleanup,
        }),
      ]);

      // Zero-marker turn ending with bare `BOTMUX_NOTHING_TO_SEND` after wakeup still preserves pre-wakeup conclusion,
      // and verbatim same-text post-wakeup fallback emits only `final_output` without duplicate `absorbed_reply`.
      expect(antigravityDeferredPreservedFinalSuppressed({
        turnId: 'om_zero_send_sentinel',
        markTimeMs: markedAt,
        candidateText: conclusion,
        turnFinalText: 'BOTMUX_NOTHING_TO_SEND',
        markers: [],
        sessionId: 'sid-background',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
      })).toBe(false);

      h.scope.send.mockClear();
      vi.advanceTimersByTime(1000);
      h.scope.screen = '>\n────────\n? for shortcuts · 1 task(s) · /tasks';
      h.scope.newTask = true;
      h.markers([]);
      h.queue.mark('om_same_text_send_fallback', '重复同文结论', Date.now());
      h.append(
        user('重复同文结论'),
        running,
        answer(conclusion),
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(conclusion),
      );
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      h.scope.send.mockImplementationOnce(() => { throw new Error('final IPC lost'); });
      expect(() => h.settle()).toThrow('final IPC lost');
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({
        turnId: 'om_same_text_send_fallback',
      })).toHaveLength(1);
      h.scope.send.mockClear();
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual([
        expect.objectContaining({
          type: 'final_output',
          turnId: 'om_same_text_send_fallback',
          content: conclusion,
        }),
      ]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({
        turnId: 'om_same_text_send_fallback',
      })).toEqual([]);
    } finally { h.close(); }
  });

  it.each([
    { postWakeup: '收尾附言：任务结束了。', emitsCleanup: true },
    { postWakeup: 'BOTMUX_NOTHING_TO_SEND', emitsCleanup: false },
  ])('recovers a non-empty preserved conclusion with a trailing sentinel and zero send markers (cleanup=$emitsCleanup)', ({ postWakeup, emitsCleanup }) => {
    vi.useFakeTimers({ now: 1_796_200_100_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;
      const turnId = `om_sentinel_conclusion_${emitsCleanup}`;
      const conclusion = '完整结论：根因、修复与全部验证证据均已确认，不能在轮末丢失。';
      h.markers([]);
      h.queue.mark(turnId, '保留带尾哨兵的完整结论', Date.now());
      h.append(user('保留带尾哨兵的完整结论'), running, answer(`${conclusion}\nBOTMUX_NO_REPLY`));
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();

      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(postWakeup),
      );
      expect(h.scope.send).not.toHaveBeenCalled();
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      h.settle();

      const expected: any[] = [expect.objectContaining({
        type: 'absorbed_reply',
        turnId,
        answer: conclusion,
        backgroundProgress: true,
        antigravityPreservedFinal: true,
      })];
      if (emitsCleanup) expected.push(expect.objectContaining({
        type: 'final_output', turnId, content: postWakeup,
      }));
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual(expected);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId })).toEqual([]);
    } finally { h.close(); }
  });

  it('strips a wrapped sentinel and trailing citation on immediate transcript preservation', () => {
    const h = rig();
    const citation = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>';
    const conclusion = '唤醒前的完整结论必须经即时 preservation 保留，且不能带出包装哨兵。';
    try {
      h.scope.replyDeliveryMode = () => 'transcript';
      h.queue.mark('om_immediate_preserved_sentinel', '即时保留完整结论', Date.now());
      h.append(
        user('即时保留完整结论'),
        running,
        answer(`${conclusion}\n\`BOTMUX_NO_REPLY\`\n${citation}`),
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
      );
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual([
        expect.objectContaining({
          type: 'absorbed_reply',
          turnId: 'om_immediate_preserved_sentinel',
          answer: conclusion,
          antigravityPreservedFinal: true,
        }),
      ]);
    } finally { h.close(); }
  });

  it.each([
    { sentinel: 'BOTMUX_NO_REPLY', wrapped: false },
    { sentinel: '`BOTMUX_NO_REPLY`', wrapped: true },
  ])('deduplicates identical preserved/final text without leaking the sentinel (wrapped=$wrapped)', ({ sentinel, wrapped }) => {
    vi.useFakeTimers({ now: 1_796_200_200_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;
      const turnId = `om_same_sentinel_final_${wrapped}`;
      const conclusion = '唤醒前后逐字相同的完整结论只能交付一次，且不得携带哨兵。';
      const carrier = `${conclusion}\n${sentinel}`;
      h.markers([]);
      h.queue.mark(turnId, '同文包装哨兵去重', Date.now());
      h.append(
        user('同文包装哨兵去重'),
        running,
        answer(carrier),
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(carrier),
      );
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual([
        expect.objectContaining({ type: 'final_output', turnId, content: conclusion }),
      ]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId })).toEqual([]);
      expect(h.terminalDispositions).toEqual([]);
    } finally { h.close(); }
  });

  it.each([
    { label: 'bare', text: 'BOTMUX_NOTHING_TO_SEND' },
    { label: 'backtick', text: '`BOTMUX_NO_REPLY`' },
    { label: 'fence', text: '```\nBOTMUX_NOTHING_TO_SEND\n```' },
    { label: 'bold', text: '**BOTMUX_NO_REPLY**' },
  ])('records deliberate silent terminal evidence without emitting pure $label sentinels', ({ label, text }) => {
    const h = rig();
    const turnId = `om_pure_silent_terminal_${label}`;
    try {
      h.markers([]);
      h.queue.mark(turnId, '纯静默终态', Date.now());
      h.append(user('纯静默终态'), answer(text));
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      h.tick();
      h.settle();
      expect(h.scope.send).not.toHaveBeenCalled();
      expect(h.terminals).toContainEqual({ turnId, status: 'completed' });
      expect(h.terminalDispositions).toEqual([{ turnId, outputDisposition: 'nothing_to_send' }]);
    } finally { h.close(); }
  });

  it.each([
    { label: 'early-bare', text: 'BOTMUX_NOTHING_TO_SEND' },
    { label: 'early-backtick', text: '`BOTMUX_NO_REPLY`' },
  ])('keeps silent terminal evidence when the early gate suppresses $label pure text', ({ label, text }) => {
    const h = rig();
    const turnId = `om_pure_silent_terminal_${label}`;
    const markedAt = Date.now();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.queue.mark(turnId, '提前 gate 的纯静默终态', markedAt);
      h.markers([{
        sessionId: 'sid-background', turnId, messageId: `om_final_${label}`,
        sentAtMs: markedAt + 100, responseKind: 'final', deliveryKind: 'current_session_send',
        targetChatId: 'oc_test', targetRootMessageId: 'om_root',
      }]);
      h.append(user('提前 gate 的纯静默终态'), answer(text));
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      h.tick();
      h.settle();
      expect(h.scope.send).not.toHaveBeenCalled();
      expect(h.terminalDispositions).toEqual([{ turnId, outputDisposition: 'nothing_to_send' }]);
    } finally { h.close(); }
  });

  it.each([
    { acknowledged: false, expected: 'recovers the expired pending carrier' },
    { acknowledged: true, expected: 'does not duplicate an acknowledged carrier' },
  ])('hot-off settlement across the preview budget $expected', ({ acknowledged }) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = true;
      const turnId = `om_preview_budget_${acknowledged ? 'acked' : 'pending'}`;
      const conclusion = '完整结论：长任务前的全部核验证据必须保留。';
      const cleanup = '短收尾附言。';
      h.queue.mark(turnId, '核验长任务', Date.now());
      h.append(user('核验长任务'), running, answer(conclusion));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const first = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .find((msg: any) => msg.type === 'absorbed_reply');
      expect(first).toMatchObject({ turnId, answer: conclusion, backgroundProgress: true });
      if (acknowledged) {
        h.scope.antigravityBackgroundReplyPreview.acknowledge(turnId, first.dispatchAttempt, first.replyUuid);
      }

      // The wakeup itself is still inside the old 60s recovery budget, but the
      // deferred turn settles after it expires. Only an actual ACK may suppress
      // the last-chance retry; an expired unknown POST keeps its provider UUID.
      h.scope.followUpReplyLive = false;
      vi.advanceTimersByTime(58_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(cleanup),
      );
      vi.advanceTimersByTime(2000);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      h.tick(); h.tick(); h.settle();

      const frames = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply');
      expect(frames).toHaveLength(acknowledged ? 1 : 2);
      if (!acknowledged) {
        expect(frames[1]).toMatchObject({
          turnId,
          answer: conclusion,
          replyUuid: first.replyUuid,
          antigravityPreservedFinal: true,
        });
      }
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'final_output'))
        .toMatchObject([{ turnId, content: cleanup }]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({
        turnId, dispatchAttempt: first.dispatchAttempt,
      })).toEqual([]);
    } finally { h.close(); }
  });

  it('hot-on settlement recovers expired pending and retains the candidate after IPC failure', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = true;
      const turnId = 'om_hot_on_expired_pending';
      const conclusion = '完整结论：热开同样是防吞结算入口。';
      h.queue.mark(turnId, '核验热开', Date.now());
      h.append(user('核验热开'), running, answer(conclusion));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const first = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .find((msg: any) => msg.type === 'absorbed_reply');
      expect(first).toMatchObject({ turnId, answer: conclusion, backgroundProgress: true });
      const liveTurn = h.queue.peek().find(turn => turn.turnId === turnId)!;

      h.scope.followUpReplyLive = false;
      vi.advanceTimersByTime(58_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer('短收尾附言。'),
      );
      vi.advanceTimersByTime(2000);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals(liveTurn)).toHaveLength(1);

      h.scope.send.mockImplementationOnce(() => { throw new Error('hot-on IPC lost'); });
      expect(() => h.scope.setFollowUpReplyLive(true)).toThrow('hot-on IPC lost');
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals(liveTurn)).toHaveLength(1);

      h.scope.send.mockClear();
      h.scope.setFollowUpReplyLive(true);
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual([
        expect.objectContaining({
          type: 'absorbed_reply', turnId, answer: conclusion,
          replyUuid: first.replyUuid, antigravityPreservedFinal: true,
        }),
      ]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals(liveTurn)).toEqual([]);
    } finally { h.close(); }
  });

  it('reuses a fresh pending carrier when rebind changes the deferred candidate UUID', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = true;
      const turnId = 'om_rebind_fresh_pending';
      const conclusion = '完整结论：重绑前后必须继续使用同一投递载体。';
      const cleanup = '短收尾附言。';
      h.queue.mark(turnId, '核验重绑', Date.now());
      h.append(user('核验重绑'), running, answer(conclusion));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const first = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .find((msg: any) => msg.type === 'absorbed_reply');
      expect(first).toMatchObject({ turnId, answer: conclusion, backgroundProgress: true });

      h.scope.followUpReplyLive = false;
      const liveTurn = h.queue.peek().find(turn => turn.turnId === turnId)!;
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(cleanup),
      );
      const deferred = [...h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals(liveTurn)];
      expect(deferred).toHaveLength(1);
      // Model the authoritative path correction: the same preserved body is
      // replayed under a new path-qualified UUID while the old POST is pending.
      h.scope.antigravityBackgroundReplyPreview.clearDeferredPreservedFinals(liveTurn);
      h.scope.antigravityBackgroundReplyPreview.deferPreservedFinal(liveTurn, {
        ...deferred[0], uuid: '/brain/rebound/transcript.jsonl:900',
      });

      // Settle inside the old UUID's 5s in-flight dedup window. This is the one
      // scheduled settlement opportunity; it must continue the original carrier.
      vi.advanceTimersByTime(1000);
      h.scope.screen = '? for shortcuts'; h.scope.newTask = false;
      h.tick(); h.tick(); h.settle();
      const frames = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply');
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatchObject({
        turnId, answer: conclusion, replyUuid: first.replyUuid, antigravityPreservedFinal: true,
      });
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals(liveTurn)).toEqual([]);

      // The turn is already settled; no timer or later ACK may emit a third copy.
      vi.advanceTimersByTime(10_000);
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply')).toHaveLength(2);
    } finally { h.close(); }
  });

  it('gates ordinary Antigravity tool narration on live followUpReply while keeping background replies automatic', () => {
    const h = rig();
    try {
      h.queue.mark('om_gate', 'Investigate', Date.now());
      h.append(user('Investigate'), {
        type: 'PLANNER_RESPONSE', status: 'DONE', content: 'HIDDEN_WHEN_OFF',
        tool_calls: [{ name: 'read_file', args: { path: 'a.ts' } }],
      });
      expect(h.scope.send).not.toHaveBeenCalled();

      // Turning followUpReply on live enables subsequent tool narration immediately.
      h.scope.followUpReplyLive = true;
      h.append({
        type: 'PLANNER_RESPONSE', status: 'DONE', content: 'SHOWN_WHEN_ON',
        tool_calls: [{ name: 'read_file', args: { path: 'b.ts' } }],
      });
      const ordinary = h.scope.send.mock.calls.at(-1)?.[0];
      expect(ordinary).toEqual(expect.objectContaining({
        type: 'absorbed_reply', turnId: 'om_gate', answer: 'SHOWN_WHEN_ON', progress: true, antigravityProgress: true,
      }));
      expect(isAntigravityOrdinaryProgress('antigravity', ordinary)).toBe(true);
      expect(isAntigravityBackgroundReply('antigravity', ordinary)).toBe(false);
      expect(isAntigravityOrdinaryProgress('codex', ordinary)).toBe(false);

      // Turning it back off live suppresses further tool narration.
      h.scope.followUpReplyLive = false;
      h.append({
        type: 'PLANNER_RESPONSE', status: 'DONE', content: 'HIDDEN_AGAIN',
        tool_calls: [{ name: 'read_file', args: { path: 'c.ts' } }],
      });
      expect(h.scope.send).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  it('publishes the ready answer without settling work and lets a new turn finish over the old footer count', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      h.queue.mark('om_first', 'Start watcher', Date.now());
      h.append(user('Start watcher'), running, answer('Watcher started. Here is the completed report.'));
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply', turnId: 'om_first', answer: 'Watcher started. Here is the completed report.',
        progress: true, backgroundProgress: true,
      }));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(true);
      expect(h.queue.drainEmittable()).toEqual([]);
      h.tick();
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      h.queue.mark('om_second', 'Status?', Date.now());
      h.append(user('Status?'), answer('Still watching; the report is ready.'));
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([
        expect.objectContaining({ turnId: 'om_first', terminalErrorCode: 'antigravity_turn_superseded' }),
        expect.objectContaining({ turnId: 'om_second', finalText: 'Still watching; the report is ready.' }),
      ]);
    } finally { h.close(); }
  });

  it('does not publish while busy, blocked, torn or locally owned; a completion still emits its own final', () => {
    const h = rig();
    try {
      h.queue.mark('om_first', 'Start watcher', Date.now());
      h.append(user('Start watcher'), running, answer('Waiting for watcher'));
      h.tick();
      h.scope.screen = 'esc to cancel\n? for shortcuts';
      h.scope.noteAntigravityWorkingOwner = () => {};
      h.tick();
      h.scope.screen = '? for shortcuts · 1 task(s)';
      h.scope.codexBridgePendingTail = '{';
      h.tick();
      h.scope.codexBridgePendingTail = '';
      h.scope.shouldDeferAntigravityQuietFinalForProgramStatus = () => true;
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();
      h.scope.shouldDeferAntigravityQuietFinalForProgramStatus = () => false;
      h.append({ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' }, answer('Watcher finished with its result.'));
      h.scope.screen = '? for shortcuts';
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ turnId: 'om_first', finalText: 'Watcher finished with its result.' }]);
    } finally { h.close(); }
  });

  it('retains the previous answer when a follow-up arrives before any quiet tick, including one-batch replay', () => {
    const h = rig();
    try {
      h.queue.mark('om_first', 'Start watcher', Date.now());
      h.queue.mark('om_second', 'Status?', Date.now());
      h.append(user('Start watcher'), running, answer('Report ready.'), user('Status?'), answer('Still running.'));
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'om_first', answer: 'Report ready.', backgroundProgress: true }));
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      h.scope.newTask = false;
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_first', terminalErrorCode: 'antigravity_turn_superseded' },
        { turnId: 'om_second', finalText: 'Still running.' },
      ]);
    } finally { h.close(); }
  });

  it('retries an unacknowledged preview, fences receipts by owner/attempt and suppresses the silence sentinel', () => {
    vi.useFakeTimers();
    const previews = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_first', dispatchAttempt: 2 };
    const candidate = { kind: 'assistant_final' as const, uuid: 'file:100', timestampMs: Date.now(), text: 'Report' };
    const first = previews.take(owner, candidate)!;
    expect(isAntigravityBackgroundReply('antigravity', first)).toBe(true);
    expect(isAntigravityBackgroundReply('codex', first)).toBe(false);
    expect(previews.take(owner, candidate)).toBeUndefined();
    previews.acknowledge(owner.turnId, 1, candidate.uuid);
    vi.advanceTimersByTime(5_000);
    expect(previews.take(owner, candidate)).toEqual(first);
    previews.acknowledge(owner.turnId, 2, candidate.uuid);
    vi.advanceTimersByTime(60_000);
    expect(previews.take(owner, candidate)).toBeUndefined();
    expect(previews.take({ ...owner, isLocal: true }, candidate)).toBeUndefined();
    expect(previews.take(owner, { ...candidate, uuid: 'file:200', text: 'BOTMUX_NOTHING_TO_SEND' })).toBeUndefined();
  });

  it('deduplicates the same answer across path-qualified uuids after an authoritative rebind replay', () => {
    // The SYSTEM_MESSAGE preservation event re-emits the held answer under a
    // uuid qualified by the transcript path. An authoritative rebind that
    // replays the live interval from the corrected path (or a compact→full
    // upgrade) therefore produces a NEW uuid for the identical text; uuid-only
    // dedup would post a second progress card (and re-upload a long-text file).
    vi.useFakeTimers({ now: 1_796_000_000_000 });
    const previews = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_rebind', dispatchAttempt: 0 };
    const body = '完整排查结论：根因、复现步骤与修复建议。'.repeat(10);
    const oldUuid = '/brain/old-conv/transcript.jsonl:120';
    const realUuid = '/brain/real-conv/transcript.jsonl:240';
    const candidate = (uuid: string, text = body) =>
      ({ kind: 'assistant_final' as const, uuid, timestampMs: Date.now(), text });

    const first = previews.take(owner, candidate(oldUuid));
    expect(first).toBeDefined();
    expect(first).toMatchObject({ turnId: 'om_rebind', answer: body, backgroundProgress: true });
    // Delivery receipt for the old-path uuid (daemon acks after the card/file).
    previews.acknowledge(owner.turnId, owner.dispatchAttempt, oldUuid);
    // Rebind replay from the corrected path: same text, new path-qualified uuid.
    expect(previews.take(owner, candidate(realUuid))).toBeUndefined();
    // A genuinely different answer for the same turn is still published.
    expect(previews.take(owner, candidate('/brain/real-conv/transcript.jsonl:300', '另一条不同的进度正文'))).toBeDefined();
    // Dedup is per owner: a new Lark turn with the same text must deliver.
    const nextOwner = { turnId: 'om_rebind_next', dispatchAttempt: 0 };
    expect(previews.take(nextOwner, candidate('/brain/real-conv/transcript.jsonl:400'))).toBeDefined();
  });

  it('bounds cross-uuid text dedup to the one-hour idempotency window', () => {
    vi.useFakeTimers({ now: 1_796_000_000_000 });
    const previews = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_rebind_ttl', dispatchAttempt: 0 };
    const body = '跨路径重放去重窗口正文。'.repeat(8);
    const candidate = (uuid: string) =>
      ({ kind: 'assistant_final' as const, uuid, timestampMs: Date.now(), text: body });
    const oldUuid = '/brain/old/transcript.jsonl:10';
    expect(previews.take(owner, candidate(oldUuid))).toBeDefined();
    previews.acknowledge(owner.turnId, owner.dispatchAttempt, oldUuid);
    // Inside the window a new path-qualified uuid with the same text is suppressed.
    vi.advanceTimersByTime(59 * 60_000);
    expect(previews.take(owner, candidate('/brain/real/transcript.jsonl:20'))).toBeUndefined();
    // Past the 1h window the fingerprint expires and the cross-uuid emit is allowed.
    vi.advanceTimersByTime(2 * 60_000);
    expect(previews.take(owner, candidate('/brain/real/transcript.jsonl:30'))).toBeDefined();
  });

  it('retries an unacknowledged cross-uuid rebind replay after the 5s window while throttling within 5s', () => {
    vi.useFakeTimers({ now: 1_796_000_000_000 });
    const root = mkdtempSync(join(tmpdir(), 'agy-rebind-unacked-'));
    try {
      const oldPath = join(root, 'old-transcript.jsonl');
      const realPath = join(root, 'real-transcript.jsonl');
      const body = '未确认投递的排查结论，rebind 后必须允许超时重试。'.repeat(6);
      const records = [
        { step_index: 0, created_at: new Date().toISOString(), ...user('排查一下') },
        { step_index: 1, created_at: new Date().toISOString(), ...running },
        { step_index: 2, created_at: new Date().toISOString(), ...answer(body) },
        {
          step_index: 3,
          created_at: new Date().toISOString(),
          type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>',
        },
      ].map(r => JSON.stringify(r) + '\n').join('');
      writeFileSync(oldPath, records);
      writeFileSync(realPath, records);

      const oldPreserved = drainAntigravityTranscript(oldPath, 0).events.find(e => e.antigravityBackgroundProgress);
      const realPreserved = drainAntigravityTranscript(realPath, 0).events.find(e => e.antigravityBackgroundProgress);
      expect(oldPreserved?.assistantMessage).toBe(body);
      expect(realPreserved?.assistantMessage).toBe(body);
      expect(oldPreserved!.uuid).not.toBe(realPreserved!.uuid);

      const previews = new AntigravityBackgroundReplyPreview();
      const owner = { turnId: 'om_rebind_unacked', dispatchAttempt: 1 };
      const oldCandidate = { ...oldPreserved!, text: oldPreserved!.assistantMessage! };
      const realCandidate = { ...realPreserved!, text: realPreserved!.assistantMessage! };

      // First attempt on old path is handed to IPC but NEVER acknowledged.
      const first = previews.take(owner, oldCandidate);
      expect(first).toMatchObject({ turnId: 'om_rebind_unacked', answer: body, replyUuid: oldCandidate.uuid });

      // Immediate rebind inside the 5s in-flight window stays throttled to
      // avoid racing a concurrent duplicate card.
      vi.advanceTimersByTime(2_000);
      expect(previews.take(owner, realCandidate)).toBeUndefined();

      // Past the 5s unacked retry window, rebind replay under the new path uuid
      // MUST be allowed to recover delivery.
      vi.advanceTimersByTime(4_000);
      const retried = previews.take(owner, realCandidate);
      expect(retried).toMatchObject({ turnId: 'om_rebind_unacked', answer: body, replyUuid: realCandidate.uuid });

      // Once the retried uuid is acknowledged, both the older pre-rebind uuid
      // and any subsequent path replay are suppressed within the 1h window.
      previews.acknowledge(owner.turnId, owner.dispatchAttempt, realCandidate.uuid);
      vi.advanceTimersByTime(10_000);
      expect(previews.take(owner, oldCandidate)).toBeUndefined();
      expect(previews.take(owner, { ...realCandidate, uuid: '/brain/third/transcript.jsonl:99' })).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('delivers a follow-up answer while an earlier watcher survives only in the footer', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      h.queue.mark('om_watch', 'Start watcher', Date.now());
      h.append(user('Start watcher'), running, answer('Watcher started.'));
      h.tick(); vi.advanceTimersByTime(1000); h.tick();
      const first = h.scope.send.mock.calls.at(-1)![0];
      h.scope.antigravityBackgroundReplyPreview.acknowledge(first.turnId, first.dispatchAttempt, first.replyUuid);

      h.queue.mark('om_update', 'Update the document', Date.now());
      h.append(user('Update the document'), {
        type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { path: 'design.md' } }],
      }, { type: 'GENERIC', status: 'DONE', content: 'Document read.' }, answer('The document is updated.'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
      h.tick(); vi.advanceTimersByTime(1000); h.tick();

      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        turnId: 'om_update', answer: 'The document is updated.', backgroundProgress: true, progress: true,
      }));
      expect(h.scope.state.provisionalFinal?.text).toBe('The document is updated.');
      expect(h.queue.drainEmittable().some(turn => turn.turnId === 'om_update')).toBe(false);
    } finally { h.close(); }
  });

  it('waits for a footer-only preview receipt before flushing the same candidate as a terminal', () => {
    vi.useFakeTimers();
    const h = rig();
    try {
      h.queue.mark('om_footer_only', 'Status?', Date.now());
      h.append(user('Status?'), answer('Footer-only report body.'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
      h.tick(); // arm the two-tick candidate latch
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      const preview = h.scope.send.mock.calls[0]![0];
      expect(preview).toMatchObject({ answer: 'Footer-only report body.', backgroundProgress: true });
      // Footer evidence clears without any new transcript record.
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      vi.advanceTimersByTime(5000);
      h.tick();
      expect(h.scope.send).toHaveBeenCalledTimes(2);
      expect(h.scope.send.mock.calls[1]![0].replyUuid).toBe(preview.replyUuid);
      // A stale attempt's receipt cannot release this delivery barrier.
      h.scope.antigravityBackgroundReplyPreview.acknowledge('om_footer_only', 99, preview.replyUuid);
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.scope.antigravityBackgroundReplyPreview.acknowledge('om_footer_only', undefined, preview.replyUuid);
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toEqual([
        expect.objectContaining({ turnId: 'om_footer_only', finalText: 'Footer-only report body.' }),
      ]);
      expect(h.scope.antigravityBackgroundReplyPreview.hasAcknowledgedText(
        { turnId: 'om_footer_only' }, 'Footer-only report body.',
      )).toBe(true);
    } finally { h.close(); }
  });

  it('arms idle recovery when the quiet tick observes a silent subagent exit before the screen sampler', () => {
    const h = rig();
    try {
      h.queue.mark('om_silent_exit', 'Status?', Date.now());
      h.append(user('Status?'), answer('Subagent completed.'));
      h.scope.antigravityFooterSubagents = 1;
      h.scope.antigravityHeldForFooterSubagents = true;
      h.scope.screen = '>\n────────\n? for shortcuts   auto · Gemini 4 Neon · xhigh';
      h.scope.newTask = false;
      h.scope.isPromptReady = false;
      h.scope.isFlushing = false;
      h.scope.cliName = () => 'Antigravity';
      h.scope.scheduleBusyPatternIdleProbe = vi.fn();
      h.scope.observeAntigravityFooterBackgroundTasks = loadWorkerFunction('observeAntigravityFooterBackgroundTasks', h.scope);
      h.tick(); h.tick();
      expect(h.scope.scheduleBusyPatternIdleProbe).toHaveBeenCalledWith('Antigravity subagent-idle');
      expect(h.scope.antigravityFooterSubagents).toBe(0);
      expect(h.scope.send).not.toHaveBeenCalled();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_silent_exit', finalText: 'Subagent completed.' },
      ]);
    } finally { h.close(); }
  });

  it.each([['task', 1], ['task', 2], ['subagent', 1], ['subagent', 2]] as const)('re-arms after a %s footer clears following %i blocked ticks, preserving the callback final', (kind, blockedTicks) => {
    vi.useFakeTimers();
    const h = rig();
    try {
      h.queue.mark('om_callback', 'Status?', Date.now());
      h.append(user('Status?'), answer('INTERIM_WAITING_NARRATION'));
      h.scope.screen = `>\n────────\n? for shortcuts · 1 ${kind}(s)`;
      for (let i = 0; i < blockedTicks; i++) h.tick();
      h.scope.screen = '>\n────────\n? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.append(answer('REAL_FINAL_AFTER_CALLBACK'));
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ turnId: 'om_callback', finalText: 'REAL_FINAL_AFTER_CALLBACK' }]);
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)).toEqual(blockedTicks < 2 ? [] : [
        expect.objectContaining({ answer: 'INTERIM_WAITING_NARRATION', progress: true, backgroundProgress: true }),
      ]);
    } finally { h.close(); }
  });

  describe.each(['quiet', 'fold'] as const)('%s entry delivery policy', entry => {
    const drive = (h: ReturnType<typeof rig>, text: string) => {
      h.queue.mark('om_report', 'Report', Date.now(), 2);
      h.append(user('Report'), running, answer(text));
      if (entry === 'quiet') { h.tick(); h.tick(); }
      else {
        h.queue.mark('om_next', 'Next', Date.now());
        h.append(user('Next'));
      }
    };

    it.each([
      ['same source', {}, false],
      ['different session', { sessionId: 'another-session' }, true],
      ['different turn', { turnId: 'another-turn' }, true],
      ['different attempt', { dispatchAttempt: 1 }, true],
      ['different chat', { targetChatId: 'oc_elsewhere', deliveryKind: 'detoured_send' }, true],
    ] as const)('uses exact send receipts: %s', (_name, override, emits) => {
      const h = rig();
      try {
        h.markers([{ sessionId: 'sid-background', turnId: 'om_report', dispatchAttempt: 2,
          sentAtMs: Date.now(), responseKind: 'final', deliveryKind: 'current_session_send',
          targetChatId: 'oc_test', targetRootMessageId: 'om_root', ...override }]);
        drive(h, 'Already explicitly delivered report.');
        expect(h.scope.send).toHaveBeenCalledTimes(emits ? 1 : 0);
      } finally { h.close(); }
    });

    it.each([
      ['BOTMUX_NOTHING_TO_SEND\n\nBOTMUX_NOTHING_TO_SEND', '', ''],
      ['BOTMUX_NO_REPLY', '', ''],
      ['`BOTMUX_NO_REPLY`', '', ''],
      ['Report ready.\n\nBOTMUX_NOTHING_TO_SEND', '', 'Report ready.'],
      ['Waiting for subagent...\n`BOTMUX_NO_REPLY`', '', 'Waiting for subagent...'],
      ['Waiting for task-1... BOTMUX_NO_REPLY', '', 'Waiting for task-1...'],
      ['说明：我们在代码里用 BOTMUX_NO_REPLY 标记静默轮次，目前继续核验中。',
        '说明：我们在代码里用 BOTMUX_NO_REPLY 标记静默轮次，目前继续核验中。',
        '说明：我们在代码里用 BOTMUX_NO_REPLY 标记静默轮次，目前继续核验中。'],
    ])('separates speculative silence from lossless preservation for %s', (text, quietVisible, foldVisible) => {
      const h = rig();
      try {
        drive(h, text);
        const visible = entry === 'quiet' ? quietVisible : foldVisible;
        if (visible) expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ answer: visible }));
        else expect(h.scope.send).not.toHaveBeenCalled();
      } finally { h.close(); }
    });

    it('keeps adopt text literal rather than interpreting the managed send sentinel', () => {
      const h = rig();
      try {
        h.scope.lastInitConfig.adoptMode = true;
        drive(h, 'Report ready.\n\nBOTMUX_NOTHING_TO_SEND');
        expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ answer: 'Report ready.\n\nBOTMUX_NOTHING_TO_SEND' }));
      } finally { h.close(); }
    });
  });

  it.each(['busy', 'blocked'] as const)('requires a new quiet interval after a %s viewport veto', veto => {
    const h = rig();
    try {
      h.queue.mark('om_veto', 'Status?', Date.now());
      h.append(user('Status?'), answer('INTERIM'));
      h.scope.screen = '>\n────────\n? for shortcuts · 1 task(s)\nesc to cancel';
      h.scope.noteAntigravityWorkingOwner = () => {};
      h.scope.shouldDeferAntigravityQuietFinalForProgramStatus = () => veto === 'blocked';
      if (veto === 'blocked') h.scope.screen = '>\n────────\n? for shortcuts · 1 task(s)';
      h.tick(); h.tick();
      h.scope.shouldDeferAntigravityQuietFinalForProgramStatus = () => false;
      h.scope.screen = '>\n────────\n? for shortcuts';
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.append(answer('REAL_FINAL'));
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ turnId: 'om_veto', finalText: 'REAL_FINAL' }]);
    } finally { h.close(); }
  });

  it('retains a known task hold across unknown footer frames until an authoritative zero arrives', () => {
    const h = rig();
    try {
      h.queue.mark('om_unknown', 'Status?', Date.now());
      h.append(user('Status?'), answer('INTERIM'));
      h.tick(); h.tick();
      h.scope.screen = '? for shortcuts';
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.scope.screen = '>\n────────\n? for shortcuts';
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.append(answer('REAL_FINAL'));
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ turnId: 'om_unknown', finalText: 'REAL_FINAL' }]);
    } finally { h.close(); }
  });

  it('tracks screen tasks before any candidate exists and waits across an unknown frame', () => {
    const h = rig();
    try {
      h.queue.mark('om_before_answer', 'Status?', Date.now());
      h.append(user('Status?'));
      h.tick();
      h.scope.screen = '? for shortcuts';
      h.append(answer('INTERIM_AFTER_PREVIOUS_FOOTER'));
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.scope.screen = '>\n────────\n? for shortcuts';
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.append(answer('REAL_FINAL'));
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ finalText: 'REAL_FINAL' }]);
    } finally { h.close(); }
  });

  it.each([false, true])('hands screen waits to transcript completion, including one-drain completion (fast: %s)', fast => {
    const h = rig();
    try {
      h.queue.mark('om_handoff', 'Status?', Date.now());
      h.append(user('Status?'), answer('INTERIM'));
      h.tick(); h.tick();
      const launch = [{ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: {} }] }, running];
      const completion = [{ type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' }, answer('REAL_FINAL')];
      if (fast) h.append(...launch, ...completion);
      else {
        h.append(...launch);
        expect(h.scope.state.provisionalFinal).toBeUndefined();
        h.tick();
        h.append(...completion);
      }
      h.scope.screen = '? for shortcuts';
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ finalText: 'REAL_FINAL' }]);
    } finally { h.close(); }
  });
  it.each([
    {
      label: 'manage_task kill',
      start: [{ type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-kill' }],
      kill: { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: 'native/task-kill' } }] },
    },
    {
      label: 'manage_subagents kill_all',
      start: [{ type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\n{ "conversationId": "sub-kill-1" }' }],
      kill: { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill_all' } }] },
    },
  ])('records settlement for explicit kill: $label and releases the post-kill final across an unknown footer frame', ({ start, kill }) => {
    // backgroundWorkSettledUuid originally only tracked SYSTEM_MESSAGE
    // completions. Explicit manage_task/manage_subagents kills also clear the
    // pending waits (abandonCommandWaits/abandonSubagentWaits); without a
    // settlement identity the per-owner screen task hold survives an
    // unparseable ready frame and blocks the real post-kill final forever.
    const h = rig();
    try {
      h.queue.mark('om_kill', 'Stop the watcher', Date.now());
      // Establish a screen-side task hold from the positive default footer frame.
      h.append(user('Stop the watcher'), answer('INTERIM_WAITING'));
      h.tick(); h.tick();
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        answer: 'INTERIM_WAITING', backgroundProgress: true, progress: true,
      }));
      expect(h.queue.drainEmittable()).toEqual([]);
      // One drain: the work starts, is explicitly killed, then the real final lands.
      h.append(...start, kill, answer('REAL_FINAL_AFTER_KILL'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
      expect(h.scope.state.backgroundWorkSettledUuid).toBeTruthy();
      // Ready viewport whose footer counts cannot be parsed: the stale screen
      // hold must be invalidated by the kill settlement, not block the flush.
      h.scope.screen = '? for shortcuts';
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_kill', finalText: 'REAL_FINAL_AFTER_KILL' },
      ]);
    } finally { h.close(); }
  });

  it.each([
    ['task', { name: 'manage_task', args: { Action: 'kill', TaskId: 'native/task-watcher' } }],
    ['task', { function: { name: 'manage_task', arguments: JSON.stringify({ Action: '"kill"', TaskId: '"native/task-watcher"' }) } }],
    ['subagent', { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: ['agent-one'] } }],
    ['subagent', { name: 'manage_subagents', args: { Action: '"kill_all"' } }],
    ['subagent', { function: { name: 'manage_subagents', arguments: JSON.stringify({ Action: '"kill"', ConversationIds: '["agent-one"]' }) } }],
  ] as const)('settles an explicit %s kill in one drain and releases the real final', (kind, kill) => {
    const h = rig();
    try {
      h.queue.mark('om_kill', 'Status?', Date.now());
      h.append(user('Status?'), answer('INTERIM'));
      h.tick(); h.tick();
      const launch = kind === 'task' ? running : {
        type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\n{"conversationId":"agent-one"}',
      };
      h.append(launch, { type: 'PLANNER_RESPONSE', tool_calls: [kill] }, answer('REAL_FINAL_AFTER_KILL'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
      expect(h.scope.state.backgroundWorkSettledUuid).toBeDefined();
      h.scope.screen = '? for shortcuts';
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([{ turnId: 'om_kill', finalText: 'REAL_FINAL_AFTER_KILL' }]);
    } finally { h.close(); }
  });

  it.each([
    { name: 'manage_task', args: { Action: 'kill', TaskId: 'native/task-other' } },
    { name: 'manage_task', args: { Action: 'kill' } },
    { name: 'manage_task', args: { Action: 'poll', TaskId: 'native/task-watcher' } },
  ])('does not treat an unrelated or invalid task action as settlement: %j', call => {
    const h = rig();
    try {
      h.queue.mark('om_unrelated_kill', 'Status?', Date.now());
      h.append(user('Status?'), answer('INTERIM'));
      h.tick(); h.tick();
      h.append(running, { type: 'PLANNER_RESPONSE', tool_calls: [call] }, answer('STILL_WAITING'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(true);
      expect(h.scope.state.backgroundWorkSettledUuid).toBeUndefined();
      h.scope.screen = '? for shortcuts';
      h.tick(); h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
    } finally { h.close(); }
  });

  it.each(['task', 'subagent'] as const)(
    're-arms the quiet latch after %s footer evidence clears so the interim is not released early',
    (kind) => {
      // The latch only proves candidate uuid/offset stability,
      // not that the viewport footer evidence stayed clear. On the first tick
      // after a non-zero footer becomes authoritative zero the old interim must
      // not flush; a later transcript callback final wins after re-stabilisation.
      vi.useFakeTimers();
      const h = rig();
      try {
        h.queue.mark('om_rearm', 'Review status?', Date.now());
        h.append(user('Review status?'), answer('INTERIM_WAITING_NARRATION'));
        expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
        if (kind === 'subagent') {
          h.scope.screen = '>\n────────\n? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)';
        }
        h.tick(); // arm the candidate latch
        vi.advanceTimersByTime(1000);
        h.tick(); // stable footer-only wait may display narration, never a terminal
        expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
          answer: 'INTERIM_WAITING_NARRATION', backgroundProgress: true, progress: true,
        }));
        expect(h.queue.drainEmittable()).toEqual([]);
        // Footer evidence clears on one tick: this tick only re-arms. Use a
        // complete ready viewport (the parser only treats a full footer line as
        // an authoritative zero; the bare marker substring is not a frame).
        h.scope.screen = '>\n────────\n? for shortcuts   auto · Gemini 4 Neon · xhigh';
        h.scope.newTask = false;
        h.tick();
        expect(h.queue.drainEmittable()).toEqual([]);
        // The real callback final lands and becomes the current candidate.
        h.append(answer('REAL_FINAL_AFTER_CALLBACK'));
        h.tick(); // arm the new candidate
        vi.advanceTimersByTime(1000);
        h.tick(); // stable -> release the real final exactly once
        expect(h.queue.drainEmittable().map((event: any) => event.finalText))
          .toEqual(['REAL_FINAL_AFTER_CALLBACK']);
      } finally { h.close(); }
    },
  );

  it.each(['task', 'subagent'] as const)('does not settle a partial %s kill while another wait remains', kind => {
    const h = rig();
    try {
      h.queue.mark('om_partial_kill', 'Status?', Date.now());
      h.append(user('Status?'));
      const created = (id: string) => ({ type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{"conversationId":"${id}"}` });
      const launches = kind === 'task'
        ? [running, { ...running, content: 'Tool is running as a background task with task id: native/task-other' }]
        : [created('agent-one'), created('agent-two')];
      const kill = kind === 'task'
        ? { name: 'manage_task', args: { Action: 'kill', TaskId: 'native/task-watcher' } }
        : { name: 'manage_subagents', args: { Action: 'kill', ConversationIds: ['agent-one'] } };
      h.append(...launches, { type: 'PLANNER_RESPONSE', tool_calls: [kill] }, answer('STILL_WAITING'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(true);
      expect(h.scope.state.backgroundWorkSettledUuid).toBeUndefined();
      expect(h.queue.drainEmittable()).toEqual([]);
    } finally { h.close(); }
  });

  it.each(['ERROR', 'FAILED'])('does not use a %s planner kill as settlement evidence', status => {
    const h = rig();
    try {
      h.queue.mark('om_failed_kill', 'Status?', Date.now());
      h.append(user('Status?'), running, { type: 'PLANNER_RESPONSE', status,
        tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: 'native/task-watcher' } }] });
      expect(h.scope.state.backgroundWorkSettledUuid).toBeUndefined();
      expect(h.queue.drainEmittable()).toEqual([]);
    } finally { h.close(); }
  });

  it.each([false, true])('does not promote heuristic foreground recovery to explicit settlement (unrelated kill: %s)', includeKill => {
    const h = rig();
    try {
      h.queue.mark('om_heuristic', 'Status?', Date.now());
      const calls: object[] = [{ name: 'read_file', args: {} }];
      if (includeKill) calls.unshift({ name: 'manage_task', args: { Action: 'kill', TaskId: 'unrelated-task' } });
      h.append(user('Status?'), { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
        { type: 'PLANNER_RESPONSE', tool_calls: calls });
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
      expect(h.scope.state.backgroundWorkSettledUuid).toBeUndefined();
    } finally { h.close(); }
  });

  it('suppresses the quiet-tick preview when the exact turn already sent a final marker', () => {
    // In default send mode with followUpReply enabled, an explicit final send for
    // the same turn/thread deduplicates the preview via the shared gate.
    vi.useFakeTimers();
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = true;
      h.queue.mark('om_sent_quiet', 'Report?', Date.now());
      h.append(user('Report?'), running, answer('Already explicitly delivered report.'));
      h.markers([
        { responseKind: 'final', turnId: 'om_sent_quiet', sentAtMs: Date.now() },
      ]);
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  it('suppresses the fold new-input preview when the old turn already sent a final marker', () => {
    // The fast new-input fold entry point must apply the same exact-turn dedup.
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = true;
      h.queue.mark('om_first', 'Start watcher', Date.now());
      h.queue.mark('om_second', 'Status?', Date.now());
      h.markers([
        { responseKind: 'final', turnId: 'om_first', sentAtMs: Date.now() },
      ]);
      h.append(user('Start watcher'), running, answer('Report ready.'), user('Status?'), answer('Still running.'));
      expect(h.scope.send).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  it('suppresses bare, backtick-wrapped, prefix+trailing and multi-line waiting sentinels while keeping legitimate replies and adopt mode intact', () => {
    const previews = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_sentinel', dispatchAttempt: 0 };
    const candidate = (text: string, uuid: string) =>
      ({ kind: 'assistant_final' as const, uuid, timestampMs: Date.now(), text });
    const citation = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>';

    // Pure sentinels (plain, repeated, whitespace-padded, backtick/fenced/bold wrapped) -> suppressed.
    for (const [idx, text] of [
      'BOTMUX_NOTHING_TO_SEND',
      'BOTMUX_NO_REPLY',
      '  BOTMUX_NO_REPLY  ',
      'BOTMUX_NOTHING_TO_SEND\n\nBOTMUX_NOTHING_TO_SEND',
      '`BOTMUX_NO_REPLY`',
      '  `BOTMUX_NOTHING_TO_SEND`  ',
      '```BOTMUX_NO_REPLY```',
      '```\nBOTMUX_NO_REPLY\n```',
      '```text\nBOTMUX_NOTHING_TO_SEND\n```',
      '**BOTMUX_NO_REPLY**',
      '**`BOTMUX_NOTHING_TO_SEND`**',
      // Prefix narration / multi-line waiting prose + trailing sentinel -> suppressed.
      'Report ready.\n\nBOTMUX_NOTHING_TO_SEND',
      'Report done.\nBOTMUX_NO_REPLY',
      '已派发 3 个子代理并行排查，等待结果汇总。\n`BOTMUX_NO_REPLY`',
      'Batch 1 completed.\nStill waiting for Batch 2 to finish.\n\nBOTMUX_NOTHING_TO_SEND',
      'Batch 1 completed.\nStill waiting for Batch 2...\n\n```\nBOTMUX_NO_REPLY\n```',
      'Waiting for subagent (task-70) to finish. BOTMUX_NO_REPLY',
      '正在等待子代理返回中：`BOTMUX_NOTHING_TO_SEND`',
      `Waiting for subagents...\n\`BOTMUX_NO_REPLY\`\n${citation}`,
    ].entries()) {
      expect(hasAntigravitySilentSentinel(text), `sentinel detected for: ${text}`).toBe(true);
      expect(isAntigravitySilentBackgroundReply(text, false), `silent reply for: ${text}`).toBe(true);
      expect(previews.take(owner, candidate(text, `silent-${idx}`)), `take suppressed for: ${text}`)
        .toBeUndefined();
    }

    // Normal replies & mid-body concept discussions -> NOT suppressed.
    for (const [idx, text] of [
      '正常进度：已完成前两项子任务核验。',
      '我们在代码里用 BOTMUX_NO_REPLY 标记静默轮次，目前正在继续排查剩余问题。',
      '我们约定的静默哨兵是 `BOTMUX_NO_REPLY`。',
      '说明：如果无需回复可以输出 `BOTMUX_NOTHING_TO_SEND`，本轮我会继续跟踪构建。',
      'BOTMUX_NOTHING_TO_SEND\n\n以上是协议说明，下面汇报当前真实进度。',
      'Updated constant MY_BOTMUX_NO_REPLY_FLAG and BRIDGE_NO_REPLY_SENTINEL_LEGACY.',
      '```ts\nconst TOKEN = "BOTMUX_NO_REPLY";\n```',
    ].entries()) {
      expect(hasAntigravitySilentSentinel(text), `not sentinel for: ${text}`).toBe(false);
      expect(isAntigravitySilentBackgroundReply(text, false), `not silent for: ${text}`).toBe(false);
      expect(previews.take(owner, candidate(text, `visible-${idx}`))?.answer).toBe(text);
    }

    // adopt mode keeps the transcript channel's literal sentinel convention.
    const adopt = new AntigravityBackgroundReplyPreview();
    expect(isAntigravitySilentBackgroundReply('Report ok.\nBOTMUX_NOTHING_TO_SEND', true)).toBe(false);
    expect(adopt.take(owner, candidate('Report ok.\nBOTMUX_NOTHING_TO_SEND', 'adopt-1'), { adoptMode: true })?.answer)
      .toBe('Report ok.\nBOTMUX_NOTHING_TO_SEND');
  });

  it('exposes the exact-turn final-send suppression predicate', () => {
    const markers = [
      { responseKind: 'final' as const, turnId: 'om_x', dispatchAttempt: 0, sentAtMs: 1 },
    ];
    expect(antigravityPreviewSuppressedByFinalSend({
      turnId: 'om_x', dispatchAttempt: 0, text: 'same body', markers,
    })).toBe(true);
    expect(antigravityPreviewSuppressedByFinalSend({
      turnId: 'om_other', dispatchAttempt: 0, text: 'same body', markers,
    })).toBe(false);
    expect(antigravityPreviewSuppressedByFinalSend({
      turnId: 'om_x', dispatchAttempt: 0, text: 'same body', markers, adoptMode: true,
    })).toBe(false);
  });

  it('remembers positive explicit-delivery evidence even if a later marker read is unavailable', () => {
    vi.useFakeTimers();
    const previews = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_delivered', dispatchAttempt: 2 };
    const candidate = { kind: 'assistant_final' as const, uuid: 'report:1', timestampMs: Date.now(), text: 'Report' };
    expect(previews.take(owner, candidate)).toBeDefined();
    vi.advanceTimersByTime(6000);
    expect(previews.take(owner, candidate, { markers: [
      { turnId: owner.turnId, dispatchAttempt: 2, sentAtMs: Date.now(), responseKind: 'final' },
    ] })).toBeUndefined();
    vi.advanceTimersByTime(6000);
    expect(previews.take(owner, candidate)).toBeUndefined();
  });

  it('flushes the trailing final when footer tasks are solely standing IsDaemon crons, while still holding mixed ordinary tasks', () => {
    const h = rig();
    try {
      const daemonLaunch = {
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'schedule', args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '每30分钟巡检' } },
          { name: 'schedule', args: { CronExpression: '0 19 9 12 *', IsDaemon: true, Prompt: '明天19:00提醒' } },
        ],
      };
      const daemon1 = {
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-12-08T19:47:10+08:00\nTool is running as a background task with task id: conv/task-8486\nTask Description: Cron: */30 * * * *, Prompt: 每30分钟巡检\n',
      };
      const daemon2 = {
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-12-08T19:47:12+08:00\nTool is running as a background task with task id: conv/task-8487\nTask Description: Cron: 0 19 9 12 *, Prompt: 明天19:00提醒\n',
      };
      h.scope.screen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks';
      h.scope.newTask = true; // footer rose 0 -> 2 during this turn
      h.queue.mark('om_daemon_turn', '配置两个常驻定时任务', Date.now());
      h.append(user('配置两个常驻定时任务'), daemonLaunch, daemon1, daemon2, answer('已为你配置好两个定时任务。'));
      expect(hasAntigravityPendingTasks(h.scope.state)).toBe(false);
      expect(h.scope.state.activeDaemonTaskIds).toEqual(['conv/task-8486', 'conv/task-8487']);

      // Footer shows 2 tasks, but both are accounted standing daemons -> flushes
      // cleanly on the 2nd quiet tick instead of deadlocking forever.
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_daemon_turn', finalText: '已为你配置好两个定时任务。' },
      ]);
      expect(h.scope.send).not.toHaveBeenCalled();

      // Mixed case (reverse of A1'): 2 standing daemons + 1 transcript-tracked
      // ordinary task (footer = 3 -> 2 after completion SYSTEM_MESSAGE).
      // Holds while ordinary task runs, then flushes cleanly once transcript settles it.
      h.scope.cliSpawnGeneration = 1;
      h.scope.codexBridgeFallbackActive = () => true;
      h.scope.antigravityFooterTurnBaseline = {
        cliSpawnGeneration: 1,
        turnId: 'om_mixed_turn',
        count: 2,
        lastCount: 3,
        preExistingDaemonCap: 2,
        observedCurrentPending: false,
        sawIncrease: true,
        daemonIdsAtStart: ['conv/task-8486', 'conv/task-8487'],
      };
      h.scope.screen = '>\n────────\n? for shortcuts · 3 task(s) · /tasks';
      h.queue.mark('om_mixed_turn', '再跑一个普通任务', Date.now());
      h.append(
        user('再跑一个普通任务'),
        {
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'Tool is running as a background task with task id: conv/task-ord-1\nTask Description: bun test\n',
        },
        answer('正在跑普通任务'),
      );
      h.tick();
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);

      // Ordinary task completes in transcript -> footer drops 3 -> 2 (only the 2
      // standing daemons remain, effective count = 0) -> flushes cleanly.
      h.append(
        {
          type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE>\n[Message] sender=conv/task-ord-1 content=Task id "conv/task-ord-1" finished with result: ok\n</SYSTEM_MESSAGE>',
        },
        answer('普通任务已完成。'),
      );
      h.scope.screen = '>\n────────\n? for shortcuts · 2 task(s) · /tasks';
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_mixed_turn', finalText: '普通任务已完成。' },
      ]);

      // R3 P2-3 + R4 test fix: genuinely trigger the antigravity_interrupted
      // cleanup branch (`isAntigravityInterruptedScreen` === true) and prove
      // `clearAntigravityTranscriptTurnState` clears turn-local daemon state
      // (`currentTurnDaemonTaskIds`) while preserving `pendingDaemonKills` and
      // `activeDaemonTaskIds` so a delayed GENERIC DONE still correlates.
      const interruptDaemon = 'conv/task-interrupt-daemon';
      h.queue.mark('om_interrupt_turn', '中断回合', Date.now());
      h.append(user('中断回合'));
      h.scope.state = {
        ...h.scope.state,
        ignoredDaemonTaskIds: [interruptDaemon],
        activeDaemonTaskIds: [interruptDaemon],
        currentTurnDaemonTaskIds: [interruptDaemon],
        pendingDaemonKills: [{ taskId: interruptDaemon, stepIndex: 5 }],
      };
      h.scope.structuredBridgeDriverState = h.scope.state;
      const owner = h.queue.peek().find(t => t.turnId === 'om_interrupt_turn');
      expect(owner?.started).toBe(true);
      h.scope.antigravityObservedWorkingOwner = owner;
      h.scope.screen = '⎿ Interrupted · What should Antigravity CLI do instead?\n>\n────────\n? for shortcuts';
      expect(isAntigravityInterruptedScreen(h.scope.screen)).toBe(true);
      h.tick();
      expect(h.scope.emitReadyCodexTurns).toHaveBeenCalledTimes(1);
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_interrupt_turn', terminalErrorCode: 'antigravity_interrupted' },
      ]);
      // Proves the real interrupted cleanup branch executed:
      expect(h.scope.structuredBridgeDriverState.currentTurnDaemonTaskIds).toBeUndefined();
      // Proves pendingDaemonKills + activeDaemonTaskIds survived the cleanup:
      expect(h.scope.structuredBridgeDriverState.pendingDaemonKills).toEqual([
        { taskId: interruptDaemon, stepIndex: 5 },
      ]);
      expect(h.scope.structuredBridgeDriverState.activeDaemonTaskIds).toEqual([interruptDaemon]);
      // And a delayed GENERIC DONE for step 5 still retires the daemon:
      h.scope.state = h.scope.structuredBridgeDriverState;
      h.append({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Killed.' });
      expect(h.scope.state.activeDaemonTaskIds).toBeUndefined();
      expect(h.scope.state.pendingDaemonKills).toBeUndefined();
    } finally { h.close(); }
  });
  it('publishes background reply preview under OSC heldWorking and deduplicates when SYSTEM_MESSAGE later wakes the turn', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = rig();
    try {
      let blocked: { kind: string } | null = null;
      h.scope.shouldDeferAntigravityQuietFinalForProgramStatus = shouldDeferAntigravityQuietFinalForProgramStatus;
      h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
      h.scope.idleDetector = {
        programStatusBlock: () => blocked,
        programStatusHeldWorking: () => true,
        programStatusQuietMs: () => 5_000,
      };
      const fullConclusion = '排查完了：完整根因分析与复现步骤。'.repeat(20);
      h.queue.mark('om_case1', '看下这个问题', Date.now());
      h.append(user('看下这个问题'), running, answer(fullConclusion));

      // Explicit block (e.g. permission/auth dialog) still suppresses preview.
      blocked = { kind: 'permission' };
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();

      // Unblocked OSC `working` (expected while a background task is running)
      // must NOT block preview behind the 60s stale-OSC timer.
      blocked = null;
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        turnId: 'om_case1',
        answer: fullConclusion,
        progress: true,
        backgroundProgress: true,
      }));
      const previewUuid = h.scope.send.mock.calls[0][0].replyUuid;
      h.scope.antigravityBackgroundReplyPreview.acknowledge('om_case1', 0, previewUuid);

      // 7 minutes later, the background task times out and wakes the model,
      // which only writes a short cleanup note. The SYSTEM_MESSAGE preservation
      // event carries the same uuid and is deduplicated; the cleanup note
      // flushes as the turn's assistant_final.
      vi.advanceTimersByTime(7 * 60_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task timed out\n</SYSTEM_MESSAGE>' },
        answer('顺手清理了残留后台命令，不影响以上结论。'),
      );
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      h.scope.screen = '? for shortcuts';
      h.scope.idleDetector.programStatusHeldWorking = () => false;
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_case1', finalText: '顺手清理了残留后台命令，不影响以上结论。' },
      ]);
    } finally { h.close(); }
  });

  it('preserves a held answer when SYSTEM_MESSAGE wakes the turn before any quiet-tick preview fires', () => {
    const h = rig();
    try {
      const idsConclusion = '找到了，日会群 ID: 7698972091995687935，反馈群 ID: 7698972091995687936。';
      const wakeupFollowup = '其余 3 个存量群也核验完毕，确认就是上面两个 ID。';
      h.queue.mark('om_case2', '找到这两个群 id', Date.now());
      // Model outputs the full answer while task-8392 is still running, and the
      // task completes before two quiet ticks can elapse (same-batch or <2s).
      h.append(
        user('找到这两个群 id'),
        running,
        answer(idsConclusion),
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        answer(wakeupFollowup),
      );
      expect(h.scope.send).toHaveBeenCalledTimes(1);
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        turnId: 'om_case2',
        answer: idsConclusion,
        progress: true,
        backgroundProgress: true,
      }));
      h.scope.screen = '? for shortcuts';
      h.tick();
      h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_case2', finalText: wakeupFollowup },
      ]);
    } finally { h.close(); }
  });

  it('accumulates candidateAgeMs across OSC heldWorking deferrals instead of resetting to 0 every tick', () => {
    vi.useFakeTimers({ now: 2_000_000 });
    const h = rig();
    try {
      let lastOscAt = Date.now() - STALE_PROGRAM_STATUS_QUIET_MS;
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.scope.shouldDeferAntigravityQuietFinalForProgramStatus = shouldDeferAntigravityQuietFinalForProgramStatus;
      h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
      h.scope.idleDetector = {
        programStatusBlock: () => null,
        programStatusHeldWorking: () => true,
        programStatusQuietMs: (now = Date.now()) => now - lastOscAt,
      };
      h.queue.mark('om_stale_osc', 'Done?', Date.now());
      h.append(user('Done?'), answer('Final without OSC idle'));

      // Defers across the 60s window without resetting FirstSeenAtMs.
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      vi.advanceTimersByTime(30_000);
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      vi.advanceTimersByTime(29_000);
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);

      // At 60s, candidateAgeMs reaches STALE_PROGRAM_STATUS_QUIET_MS: arms a
      // fresh quiet tick first (no premature flush on the boundary tick), then
      // flushes cleanly on the confirming tick.
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_stale_osc', finalText: 'Final without OSC idle' },
      ]);

      // Sanity check: changing the candidate resets age tracking so a newer
      // candidate cannot inherit an older candidate's elapsed wait.
      lastOscAt = Date.now() - STALE_PROGRAM_STATUS_QUIET_MS;
      h.queue.mark('om_stale_osc_2', 'Second?', Date.now());
      h.append(user('Second?'), answer('Draft 1'));
      h.tick();
      vi.advanceTimersByTime(55_000);
      h.tick();
      h.append(answer('Draft 2'));
      vi.advanceTimersByTime(10_000);
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      expect(h.queue.drainEmittable()).toEqual([]);
    } finally { h.close(); }
  });

  it('fires idle when antigravity_interrupted settles a cancelled turn whose OSC 7501 idle report was lost', () => {
    const h = rig();
    try {
      const fireIdle = vi.fn();
      h.scope.shouldFireIdleAfterAntigravityQuietFlush = shouldFireIdleAfterAntigravityQuietFlush;
      h.scope.noteAntigravityWorkingOwner = loadWorkerFunction('noteAntigravityWorkingOwner', h.scope);
      h.scope.idleDetector = {
        programStatusBlock: () => null,
        programStatusHeldWorking: () => true,
        programStatusQuietMs: () => 500,
        fireIdle,
      };
      h.queue.mark('om_cancel', 'Cancel me', Date.now());
      h.append(user('Cancel me'));
      // First tick observes live working screen so the interrupted screen is
      // attributable to this exact owner.
      h.scope.screen = 'Working...\r\nesc to cancel\r\n';
      h.tick();
      expect(fireIdle).not.toHaveBeenCalled();

      // User cancels -> interrupted screen renders, but OSC `idle` was lost.
      h.scope.screen = '⎿  Interrupted · What should Antigravity CLI do instead?\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
      h.tick();
      expect(h.scope.emitReadyCodexTurns).toHaveBeenCalledTimes(1);
      expect(fireIdle).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  it.each([
    ['blocked', { blocked: true, heldWorking: false, successorStarted: false, footerTasks: false }],
    ['not heldWorking', { blocked: false, heldWorking: false, successorStarted: false, footerTasks: false }],
    ['successor already started', { blocked: false, heldWorking: true, successorStarted: true, footerTasks: false }],
    ['surviving footer background task', { blocked: false, heldWorking: true, successorStarted: false, footerTasks: true }],
  ])('does not fire idle after antigravity_interrupted when OSC/queue state is %s', (_label, mode) => {
    const h = rig();
    try {
      const fireIdle = vi.fn();
      h.scope.shouldFireIdleAfterAntigravityQuietFlush = shouldFireIdleAfterAntigravityQuietFlush;
      h.scope.noteAntigravityWorkingOwner = loadWorkerFunction('noteAntigravityWorkingOwner', h.scope);
      h.scope.idleDetector = {
        programStatusBlock: () => (mode.blocked ? { kind: 'permission', msg: 'Approve' } : null),
        programStatusHeldWorking: () => mode.heldWorking,
        programStatusQuietMs: () => 500,
        fireIdle,
      };
      h.queue.mark('om_cancel', 'Cancel me', Date.now());
      h.append(user('Cancel me'));
      h.scope.screen = 'Working...\r\nesc to cancel\r\n';
      h.tick();

      if (mode.successorStarted) {
        h.queue.mark('om_next', 'Next turn', Date.now() + 10);
        const nextTurn = h.queue.peek().find((t: any) => t.turnId === 'om_next');
        if (nextTurn) nextTurn.started = true;
      }

      h.scope.screen = mode.footerTasks
        ? '⎿  Interrupted · What should Antigravity CLI do instead?\r\n────────\r\n>\r\n────────\r\n? for shortcuts · 1 task(s)\r\n'
        : '⎿  Interrupted · What should Antigravity CLI do instead?\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
      h.tick();
      expect(h.scope.emitReadyCodexTurns).toHaveBeenCalledTimes(1);
      expect(fireIdle).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  it('does not release the OSC working hold on interrupt when a type-ahead successor is still unstarted', () => {
    // Regression: the interrupted settle must not drop a global working hold
    // that may already belong to an admitted/type-ahead successor whose
    // transcript turn has not started yet (the same early-OSC window).
    const h = rig();
    try {
      const fireIdle = vi.fn();
      h.scope.noteAntigravityWorkingOwner = loadWorkerFunction('noteAntigravityWorkingOwner', h.scope);
      h.scope.idleDetector = {
        programStatusBlock: () => null,
        programStatusHeldWorking: () => true,
        programStatusQuietMs: () => 500,
        fireIdle,
      };
      h.queue.mark('om_cancel', 'Cancel me', Date.now());
      h.append(user('Cancel me'));
      h.scope.screen = 'Working...\r\nesc to cancel\r\n';
      h.tick();

      h.queue.mark('om_next', 'Next real task', Date.now() + 10);
      const nextTurn = h.queue.peek().find((t: any) => t.turnId === 'om_next');
      expect(nextTurn?.started).toBe(false);
      expect(nextTurn?.finalText).toBeUndefined();

      h.scope.screen = '⎿  Interrupted · What should Antigravity CLI do instead?\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
      h.tick();
      expect(h.scope.emitReadyCodexTurns).toHaveBeenCalledTimes(1);
      expect(fireIdle).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  it('does not release the OSC working hold when a raw /clear successor is armed in the local passthrough tracker', () => {
    // P1 regression: raw `/clear` successors are absent from codexBridgeQueue
    // but held by LocalPassthroughTurnTracker / the current capture identity.
    // Releasing the global working hold would let markPromptReady settle them
    // early as completed/nothing_to_send while they are still running.
    const queue = new CodexBridgeQueue();
    const now = Date.now();
    queue.mark('om_cancel', 'Cancel me', now);
    queue.ingest([{ uuid: 'old-user', timestampMs: now, kind: 'user', text: 'Cancel me', sourceTurnId: 'native-old' }]);
    const owner = (queue as any).queue[0];
    owner.started = true;
    owner.sourceTurnId = 'native-old';
    owner.sourceSessionId = 'sess-1';

    const tracker = new LocalPassthroughTurnTracker();
    tracker.arm({ turnId: 'raw-clear-successor', cliSpawnGeneration: 1, command: '/clear' });
    const fireIdle = vi.fn();
    const interruptedScreen = '⎿  Interrupted · What should Antigravity CLI do instead?\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';

    const scope: Record<string, any> = {
      structuredBridgeIs: () => true,
      antigravityPendingRebind: false,
      antigravityBridgeState: () => ({ sourceTurnId: 'native-old' }),
      structuredBridgeDriverState: {},
      codexBridgeQueue: queue,
      localPassthroughTurnTracker: tracker,
      cliSpawnGeneration: 1,
      // Intentionally leave currentBotmuxTurnId/authority at the owner so this
      // case isolates the local-tracker signal itself.
      backend: {},
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      cliAdapter: createAntigravityAdapter('/bin/agy'),
      captureAntigravityFooterScreen: () => interruptedScreen,
      busyProbeRegion: (text: string) => text,
      isAntigravityInterruptedScreen,
      antigravityInterruptedFallbackWatchdog: { observe: vi.fn() },
      antigravityObservedWorkingOwner: owner,
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      idleDetector: { programStatusBlock: () => null, programStatusHeldWorking: () => true, fireIdle },
      emitReadyCodexTurns: vi.fn(),
      log: vi.fn(),
    };
    const tick = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
    tick();
    expect(fireIdle).not.toHaveBeenCalled();
  });

  it('emits an Antigravity predecessor confirmed by a successor USER_INPUT without waiting for prompt_ready', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-predecessor-emit-'));
    const path = join(root, 'transcript.jsonl');
    const queue = new CodexBridgeQueue();
    const emitReadyCodexTurns = vi.fn();
    let step = 0;
    const scope: Record<string, any> = {
      structuredBridgeIs: (id: string) => id === 'antigravity',
      bridgeSpecFor: (id?: string) => (id === 'antigravity' ? { stateCommit: 'ingest' } : undefined),
      codexBridgeFallbackActive: () => true,
      codexBridgeBaselineDone: true,
      codexBridgeRolloutPath: path,
      codexBridgeOffset: 0,
      codexBridgePendingTail: '',
      structuredBridgeDriverState: {},
      codexBridgeQueue: queue,
      rpcTurnsAwaitingActivation: new Map(),
      rpcTranscriptIngestBlockedByAwaitingActivation: () => false,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      cliAdapter: { id: 'antigravity', postTerminalPromptFence: false },
      emitReadyCodexTurns,
      structuredBridgeIngestPath: (p: string, offset: number, opts?: { flushAntigravityTrailingFinal?: boolean }) =>
        drainAntigravityTranscript(p, offset, scope.structuredBridgeDriverState ?? {}, {
          flushTrailingFinal: opts?.flushAntigravityTrailingFinal,
          adoptMode: scope.lastInitConfig?.adoptMode === true,
        }),
      checkpointStructuredBridgeRecovery: () => {},
      observeStructuredBackgroundTasks: () => {},
      noteSpawnArgvTurnStartTranscriptEvidence: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => {},
      refreshBackgroundWait: () => {},
      idleDetector: undefined,
      OrcaBackend: class {},
      backend: null,
      isPromptReady: false,
      log: () => {},
    };
    try {
      const ingest = loadWorkerFunction<(opts?: any) => void>('codexBridgeIngest', scope);
      queue.mark('om_turn_1', '贴一段排查报告', Date.now());
      queue.mark('om_turn_2', '看下这个问题', Date.now());
      appendFileSync(path, [
        { step_index: step++, created_at: new Date().toISOString(), ...user('贴一段排查报告') },
        { step_index: step++, created_at: new Date().toISOString(), ...answer('收到这段排查结论，请问你想让我做什么？') },
        { step_index: step++, created_at: new Date().toISOString(), ...user('看下这个问题') },
        { step_index: step++, created_at: new Date().toISOString(), ...running },
      ].map(r => JSON.stringify(r) + '\n').join(''));

      ingest();
      // Turn 1's assistant_final was confirmed by Turn 2's USER_INPUT while
      // Turn 2 is live and running — emitReadyCodexTurns must fire immediately.
      expect(emitReadyCodexTurns).toHaveBeenCalledTimes(1);
      expect(queue.drainEmittable()).toMatchObject([
        { turnId: 'om_turn_1', finalText: '收到这段排查结论，请问你想让我做什么？' },
      ]);
      expect(queue.peek()).toMatchObject([{ turnId: 'om_turn_2', started: true }]);
      expect(queue.peek()[0]?.finalText).toBeUndefined();

      // Single-turn trailing flush (no live successor) keeps its existing
      // prompt_ready / subagent-idle delivery path instead of emitting inside ingest.
      emitReadyCodexTurns.mockClear();
      appendFileSync(path, [
        { step_index: step++, created_at: new Date().toISOString(), type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        { step_index: step++, created_at: new Date().toISOString(), ...answer('排查完成。') },
      ].map(r => JSON.stringify(r) + '\n').join(''));
      ingest({ flushAntigravityTrailingFinal: true });
      expect(emitReadyCodexTurns).not.toHaveBeenCalled();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('eager predecessor emit delivers A while keeping a trailing superseded host B deferred behind active C', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-eager-abc-'));
    const path = join(root, 'transcript.jsonl');
    const queue = new CodexBridgeQueue();
    const markers: BridgeSendMarker[] = [];
    const sentFinals: Array<{ turnId: string; content: string }> = [];
    const terminals: Array<{ turnId: string; status: string; errorCode?: string }> = [];
    let step = 0;
    const baseMs = 1_796_000_000_000;
    const scope: Record<string, any> = {
      sessionId: 'sid-eager-abc',
      cliSpawnGeneration: 1,
      structuredBridgeIs: (id: string) => id === 'antigravity',
      bridgeSpecFor: (id?: string) => (id === 'antigravity' ? { stateCommit: 'ingest' } : undefined),
      codexBridgeFallbackActive: () => true,
      codexBridgeBaselineDone: true,
      codexBridgeRolloutPath: path,
      codexBridgeOffset: 0,
      codexBridgePendingTail: '',
      structuredBridgeDriverState: {},
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      codexBridgeQueue: queue,
      rpcTurnsAwaitingActivation: new Map(),
      rpcTranscriptIngestBlockedByAwaitingActivation: () => false,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, promptInjection: 'none', chatId: 'oc_test', rootMessageId: 'om_root' },
      cliAdapter: { id: 'antigravity', postTerminalPromptFence: false },
      replyDeliveryMode: () => 'transcript',
      foldReplyEnabled: () => false,
      zeroPromptTerminalSync: () => false,
      isExistingAppServerSharedBridge: () => false,
      universalOutputHandoff: false,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      traexNativeContinuation: { hasTranscriptContinuation: () => false },
      modelRemovalReceipts: new Map(),
      deliveredFinalFailureNoticeSuppressed: () => false,
      usageLimitTracker: { noteTurnCompleted: () => {} },
      ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE: 'antigravity_turn_superseded',
      frozenImReplyTurn: () => false,
      readSendMarkers: () => markers,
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
      antigravitySupersededHostDeferIndex,
      shouldDeferAntigravitySupersededHostEmit,
      shouldSuppressStructuredFallback,
      isBridgeNothingToSendFinal,
      bridgePostText,
      formatLocalTurnFields: (u: string, c: string) => ({ userText: u, content: c }),
      attributableExplicitReplyMarkersForTurnWindow: loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', {}),
      notifyExplicitRepliesObserved: () => {},
      armPostTerminalInputFence: vi.fn(),
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: (turnId: string, status: string, errorCode?: string) => {
        terminals.push({ turnId, status, ...(errorCode ? { errorCode } : {}) });
      },
      send: (msg: any) => {
        if (msg?.type === 'final_output') sentFinals.push({ turnId: msg.turnId, content: msg.content });
      },
      structuredBridgeIngestPath: (p: string, offset: number, opts?: { flushAntigravityTrailingFinal?: boolean }) =>
        drainAntigravityTranscript(p, offset, scope.structuredBridgeDriverState ?? {}, {
          flushTrailingFinal: opts?.flushAntigravityTrailingFinal,
          adoptMode: scope.lastInitConfig?.adoptMode === true,
        }),
      observeStructuredBackgroundTasks: () => {},
      noteSpawnArgvTurnStartTranscriptEvidence: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => {},
      refreshBackgroundWait: () => {},
      idleDetector: undefined,
      OrcaBackend: class {},
      backend: null,
      isPromptReady: false,
      log: () => {},
    };
    try {
      scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
      const ingest = loadWorkerFunction<(opts?: any) => void>('codexBridgeIngest', scope);

      queue.mark('om_A', '第一轮问题', baseMs);
      queue.mark('om_B', '第二轮后台任务', baseMs + 1_000);
      queue.mark('om_C', '第三轮追问', baseMs + 2_000);

      // Single batch: A answered cleanly, B launched a background task and was
      // superseded by C (no exact final receipt for B yet), while C is running.
      appendFileSync(path, [
        { step_index: step++, created_at: new Date(baseMs + 100).toISOString(), ...user('第一轮问题') },
        { step_index: step++, created_at: new Date(baseMs + 200).toISOString(), ...answer('A 的完整回复') },
        { step_index: step++, created_at: new Date(baseMs + 1_100).toISOString(), ...user('第二轮后台任务') },
        { step_index: step++, created_at: new Date(baseMs + 1_200).toISOString(), ...running },
        { step_index: step++, created_at: new Date(baseMs + 1_300).toISOString(), ...answer('B 的后台等待正文') },
        { step_index: step++, created_at: new Date(baseMs + 2_100).toISOString(), ...user('第三轮追问') },
      ].map(r => JSON.stringify(r) + '\n').join(''));

      ingest();

      // A must be emitted immediately, while B must NOT settle prematurely as
      // `ambiguous / antigravity_turn_superseded` while C is still live.
      expect(sentFinals).toEqual([{ turnId: 'om_A', content: 'A 的完整回复' }]);
      expect(terminals).toEqual([{ turnId: 'om_A', status: 'completed' }]);
      expect(queue.peek().map(t => ({
        turnId: t.turnId,
        started: t.started,
        terminalStatus: t.terminalStatus,
        terminalErrorCode: t.terminalErrorCode,
      }))).toEqual([
        { turnId: 'om_B', started: true, terminalStatus: 'ambiguous', terminalErrorCode: 'antigravity_turn_superseded' },
        { turnId: 'om_C', started: true, terminalStatus: undefined, terminalErrorCode: undefined },
      ]);

      // Once B's exact final send receipt arrives, B settles cleanly as
      // completed without emitting an ambiguous terminal or duplicate text.
      markers.push({
        sessionId: 'sid-eager-abc',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        turnId: 'om_B',
        messageId: 'om_reply_B',
        responseKind: 'final',
        sentAtMs: baseMs + 2_500,
      });
      scope.emitReadyCodexTurns();
      expect(sentFinals).toEqual([{ turnId: 'om_A', content: 'A 的完整回复' }]);
      expect(terminals).toEqual([
        { turnId: 'om_A', status: 'completed' },
        { turnId: 'om_B', status: 'completed' },
      ]);
      expect(queue.peek().map(t => t.turnId)).toEqual(['om_C']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('suppresses a verbatim repeated final after an acknowledged wakeup preview (general wake branch)', () => {
    // R3 P2: the wakeup preservation event delivers the held conclusion as an
    // acknowledged background progress card; when the post-wakeup planner step
    // restates the SAME text (new uuid) it becomes an independent assistant_final.
    // The identical text must not be posted again as final_output.
    const root = mkdtempSync(join(tmpdir(), 'agy-same-text-'));
    const path = join(root, 'transcript.jsonl');
    const queue = new CodexBridgeQueue();
    const preview = new AntigravityBackgroundReplyPreview();
    const markers: BridgeSendMarker[] = [];
    const sentFinals: Array<{ turnId: string; content: string }> = [];
    const absorbed: Array<{ turnId: string; answer: string; replyUuid?: string }> = [];
    const terminals: Array<{ turnId: string; status: string }> = [];
    const BODY = '同一份完整结论：根因、复现步骤与修复建议，逐字一致。';
    const baseMs = 1_796_000_000_000;
    let step = 0;
    const rec = (r: object) => JSON.stringify({ step_index: step++, created_at: new Date(baseMs + step * 100).toISOString(), ...r }) + '\n';
    const scope: Record<string, any> = {
      sessionId: 'sid-same-text',
      cliSpawnGeneration: 1,
      structuredBridgeIs: (id: string) => id === 'antigravity',
      bridgeSpecFor: (id?: string) => (id === 'antigravity' ? { stateCommit: 'ingest' } : undefined),
      codexBridgeFallbackActive: () => true,
      codexBridgeBaselineDone: true,
      codexBridgeRolloutPath: path,
      codexBridgeOffset: 0,
      codexBridgePendingTail: '',
      structuredBridgeDriverState: {},
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      codexBridgeQueue: queue,
      antigravityBackgroundReplyPreview: preview,
      rpcTurnsAwaitingActivation: new Map(),
      rpcTranscriptIngestBlockedByAwaitingActivation: () => false,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, promptInjection: 'none', chatId: 'oc_test', rootMessageId: 'om_root' },
      cliAdapter: { id: 'antigravity', postTerminalPromptFence: false },
      replyDeliveryMode: () => 'transcript',
      foldReplyEnabled: () => false,
      zeroPromptTerminalSync: () => false,
      isExistingAppServerSharedBridge: () => false,
      universalOutputHandoff: false,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      traexNativeContinuation: { hasTranscriptContinuation: () => false },
      modelRemovalReceipts: new Map(),
      deliveredFinalFailureNoticeSuppressed: () => false,
      usageLimitTracker: { noteTurnCompleted: () => {} },
      ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE: 'antigravity_turn_superseded',
      frozenImReplyTurn: () => false,
      readSendMarkers: () => markers,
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
      antigravitySupersededHostDeferIndex,
      shouldDeferAntigravitySupersededHostEmit,
      shouldSuppressStructuredFallback,
      isBridgeNothingToSendFinal,
      bridgePostText,
      formatLocalTurnFields: (u: string, c: string) => ({ userText: u, content: c }),
      attributableExplicitReplyMarkersForTurnWindow: loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', {}),
      notifyExplicitRepliesObserved: () => {},
      armPostTerminalInputFence: vi.fn(),
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: (turnId: string, status: string) => { terminals.push({ turnId, status }); },
      send: (msg: any) => {
        if (msg?.type === 'final_output') sentFinals.push({ turnId: msg.turnId, content: msg.content });
        if (msg?.type === 'absorbed_reply') absorbed.push({ turnId: msg.turnId, answer: msg.answer, replyUuid: msg.replyUuid });
      },
      structuredBridgeIngestPath: (p: string, offset: number, opts?: { flushAntigravityTrailingFinal?: boolean }) =>
        drainAntigravityTranscript(p, offset, scope.structuredBridgeDriverState ?? {}, {
          flushTrailingFinal: opts?.flushAntigravityTrailingFinal,
          adoptMode: scope.lastInitConfig?.adoptMode === true,
        }),
      observeStructuredBackgroundTasks: () => {},
      noteSpawnArgvTurnStartTranscriptEvidence: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => {},
      refreshBackgroundWait: () => {},
      idleDetector: undefined,
      OrcaBackend: class {},
      backend: null,
      isPromptReady: false,
      log: () => {},
    };
    try {
      scope.publishAntigravityBackgroundReply = loadWorkerFunction('publishAntigravityBackgroundReply', scope);
      const observe = loadWorkerFunction('observeCodexMidTurnReply', scope);
      queue.setMidTurnReplyObserver(observe);
      scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
      const ingest = loadWorkerFunction<(opts?: any) => void>('codexBridgeIngest', scope);
      queue.mark('om_same_text', '同文重复场景', baseMs);
      appendFileSync(path, [
        rec(user('同文重复场景')),
        rec(running),
        rec(answer(BODY)),
        rec({ type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' }),
        rec(answer(BODY)),
      ].join(''));

      ingest();
      expect(absorbed).toHaveLength(1);
      expect(absorbed[0]!.answer).toBe(BODY);
      // Daemon confirms the background card delivery (the real IPC ack path).
      preview.acknowledge('om_same_text', 0, absorbed[0]!.replyUuid!);

      // The verbatim restatement is released as the turn's trailing final.
      ingest({ flushAntigravityTrailingFinal: true });
      scope.emitReadyCodexTurns();

      expect(sentFinals).toEqual([]);
      expect(terminals.some(t => t.turnId === 'om_same_text' && t.status === 'completed')).toBe(true);
      // The fingerprint is text-specific: a different final text still matches nothing.
      expect(preview.hasAcknowledgedText({ turnId: 'om_same_text', dispatchAttempt: 0 }, BODY)).toBe(true);
      expect(preview.hasAcknowledgedText({ turnId: 'om_same_text', dispatchAttempt: 0 }, `${BODY}补充`)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('covers the same-text final dedup through the ignored-daemon preemption preservation branch', () => {
    // Site A (ignoredDaemonCompletion + preempted timer) emits the same
    // preservation event shape; the acked-text fingerprint must dedup the
    // verbatim repeated final there too.
    const root = mkdtempSync(join(tmpdir(), 'agy-same-text-daemon-'));
    const path = join(root, 'transcript.jsonl');
    const queue = new CodexBridgeQueue();
    const preview = new AntigravityBackgroundReplyPreview();
    const markers: BridgeSendMarker[] = [];
    const sentFinals: Array<{ turnId: string; content: string }> = [];
    const absorbed: Array<{ turnId: string; answer: string; replyUuid?: string }> = [];
    const terminals: Array<{ turnId: string; status: string }> = [];
    const BODY = 'daemon 抢占回调前后逐字相同的完整结论。';
    const baseMs = 1_796_000_000_000;
    let step = 0;
    const rec = (r: object) => JSON.stringify({ step_index: step++, created_at: new Date(baseMs + step * 100).toISOString(), ...r }) + '\n';
    const scope: Record<string, any> = {
      sessionId: 'sid-same-text-daemon',
      cliSpawnGeneration: 1,
      structuredBridgeIs: (id: string) => id === 'antigravity',
      bridgeSpecFor: (id?: string) => (id === 'antigravity' ? { stateCommit: 'ingest' } : undefined),
      codexBridgeFallbackActive: () => true,
      codexBridgeBaselineDone: true,
      codexBridgeRolloutPath: path,
      codexBridgeOffset: 0,
      codexBridgePendingTail: '',
      structuredBridgeDriverState: {},
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      codexBridgeQueue: queue,
      antigravityBackgroundReplyPreview: preview,
      rpcTurnsAwaitingActivation: new Map(),
      rpcTranscriptIngestBlockedByAwaitingActivation: () => false,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, promptInjection: 'none', chatId: 'oc_test', rootMessageId: 'om_root' },
      cliAdapter: { id: 'antigravity', postTerminalPromptFence: false },
      replyDeliveryMode: () => 'transcript',
      foldReplyEnabled: () => false,
      zeroPromptTerminalSync: () => false,
      isExistingAppServerSharedBridge: () => false,
      universalOutputHandoff: false,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      traexNativeContinuation: { hasTranscriptContinuation: () => false },
      modelRemovalReceipts: new Map(),
      deliveredFinalFailureNoticeSuppressed: () => false,
      usageLimitTracker: { noteTurnCompleted: () => {} },
      ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE: 'antigravity_turn_superseded',
      frozenImReplyTurn: () => false,
      readSendMarkers: () => markers,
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
      antigravitySupersededHostDeferIndex,
      shouldDeferAntigravitySupersededHostEmit,
      shouldSuppressStructuredFallback,
      isBridgeNothingToSendFinal,
      bridgePostText,
      formatLocalTurnFields: (u: string, c: string) => ({ userText: u, content: c }),
      attributableExplicitReplyMarkersForTurnWindow: loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', {}),
      notifyExplicitRepliesObserved: () => {},
      armPostTerminalInputFence: vi.fn(),
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(),
      emitTurnTerminal: (turnId: string, status: string) => { terminals.push({ turnId, status }); },
      send: (msg: any) => {
        if (msg?.type === 'final_output') sentFinals.push({ turnId: msg.turnId, content: msg.content });
        if (msg?.type === 'absorbed_reply') absorbed.push({ turnId: msg.turnId, answer: msg.answer, replyUuid: msg.replyUuid });
      },
      structuredBridgeIngestPath: (p: string, offset: number, opts?: { flushAntigravityTrailingFinal?: boolean }) =>
        drainAntigravityTranscript(p, offset, scope.structuredBridgeDriverState ?? {}, {
          flushTrailingFinal: opts?.flushAntigravityTrailingFinal,
          adoptMode: scope.lastInitConfig?.adoptMode === true,
        }),
      observeStructuredBackgroundTasks: () => {},
      noteSpawnArgvTurnStartTranscriptEvidence: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => {},
      refreshBackgroundWait: () => {},
      idleDetector: undefined,
      OrcaBackend: class {},
      backend: null,
      isPromptReady: false,
      log: () => {},
    };
    try {
      scope.publishAntigravityBackgroundReply = loadWorkerFunction('publishAntigravityBackgroundReply', scope);
      const observe = loadWorkerFunction('observeCodexMidTurnReply', scope);
      queue.setMidTurnReplyObserver(observe);
      scope.emitReadyCodexTurns = loadWorkerFunction('emitReadyCodexTurns', scope);
      const ingest = loadWorkerFunction<(opts?: any) => void>('codexBridgeIngest', scope);
      queue.mark('om_daemon_same', 'daemon 同文场景', baseMs);

      // Phase 0: the explicit user input starts the queue turn.
      appendFileSync(path, rec(user('daemon 同文场景')));
      ingest();

      // Phase 1: mid-turn folded state with an ignored-daemon completion that
      // preempts a scheduled timer; the held conclusion is written at step 197,
      // the daemon wake at 198 emits the site-A preservation event, and the
      // post-wakeup planner restates the identical text at 199.
      Object.assign(scope.structuredBridgeDriverState, {
        ignoredDaemonTaskIds: ['conv-d/task-daemon7'],
        pendingTaskIds: ['conv-d/task-timer196'],
        taskRuns: [{ taskId: 'conv-d/task-timer196', runningStep: 196, timerCondition: { kind: 'any' } }],
      });
      step = 197;
      appendFileSync(path, [
        rec(answer(BODY)),
        rec({ type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T12:00:10Z sender=conv-d/task-daemon7 priority=MESSAGE_PRIORITY_HIGH content=daemon callback preempts timer\n</SYSTEM_MESSAGE>' }),
        rec(answer(BODY)),
      ].join(''));
      ingest();

      expect(absorbed).toHaveLength(1);
      expect(absorbed[0]!.answer).toBe(BODY);
      preview.acknowledge('om_daemon_same', 0, absorbed[0]!.replyUuid!);

      ingest({ flushAntigravityTrailingFinal: true });
      scope.emitReadyCodexTurns();

      expect(sentFinals).toEqual([]);
      expect(terminals.some(t => t.turnId === 'om_daemon_same' && t.status === 'completed')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});

describe('antigravityDeferredPreservedFinalSuppressed dispatch_report sentinel guard (#5304)', () => {
  const markedAt = 1_700_000_000_000;
  // Real `botmux report` markers are written by recordBridgeReplyMarker and carry
  // the same routing + fingerprint fields as send markers (see cli.ts
  // recordSuccessfulReportMarker). The candidate must clear the gate's
  // "materially longer" bar (>=2x and >=120 extra normalized chars) so the
  // first coverage call does not already suppress it: the sentinel branch is
  // the path under test.
  const reportText = '进度已上报';
  const longConclusion = `已完成全部根因定位与修复验证：${'重建索引、补齐边界用例、核对并发重试边界与日志落盘完整性。'.repeat(8)}`;
  const reportMarker: BridgeSendMarker = {
    sentAtMs: markedAt + 500,
    sessionId: 'sid-report',
    turnId: 'om_report_sentinel',
    messageId: 'om_report_msg',
    deliveryKind: 'dispatch_report',
    targetChatId: 'oc_test',
    targetRootMessageId: 'om_root',
    ...(buildBridgeSendMarkerContent(reportText) ?? {}),
  };
  const baseInput = {
    turnId: 'om_report_sentinel',
    markTimeMs: markedAt,
    candidateText: longConclusion,
    turnFinalText: 'BOTMUX_NOTHING_TO_SEND',
    sessionId: 'sid-report',
    chatId: 'oc_test',
    rootMessageId: 'om_root',
  } as const;

  it('does not suppress a longer pre-wakeup conclusion on a short dispatch_report marker plus bare sentinel', () => {
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      markers: [reportMarker],
    })).toBe(false);
  });

  it('keeps the dispatch_report coverage guard when the long candidate itself has a trailing sentinel', () => {
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      candidateText: `${longConclusion}\nBOTMUX_NO_REPLY`,
      markers: [reportMarker],
    })).toBe(false);
  });

  it('requires full dispatch_report coverage to pass turn and delivery attribution before suppressing', () => {
    const candidateText = `${longConclusion}\nBOTMUX_NO_REPLY`;
    const fullReport: BridgeSendMarker = {
      ...reportMarker,
      ...(buildBridgeSendMarkerContent(longConclusion) ?? {}),
    };
    for (const override of [
      { turnId: 'om_foreign_turn' },
      { targetChatId: 'oc_foreign' },
      { targetRootMessageId: 'om_foreign_root' },
      { terminalIndependent: true },
      { replyCardResponseKind: 'progress' },
    ] as const) {
      expect(antigravityDeferredPreservedFinalSuppressed({
        ...baseInput,
        candidateText,
        markers: [{ ...fullReport, ...override }],
      }), JSON.stringify(override)).toBe(false);
    }
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      candidateText,
      markers: [fullReport],
    })).toBe(true);
  });

  it('still suppresses when the dispatch report itself carried the full conclusion', () => {
    const fullReportMarker: BridgeSendMarker = {
      ...reportMarker,
      turnId: 'om_report_full',
      ...(buildBridgeSendMarkerContent(longConclusion) ?? {}),
    };
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      turnId: 'om_report_full',
      markers: [fullReportMarker],
    })).toBe(true);
  });

  it.each([false, true])('still suppresses on an explicit final marker when candidateSentinel=%s', withSentinel => {
    const explicitFinalMarker: BridgeSendMarker = {
      sentAtMs: markedAt + 500,
      sessionId: 'sid-report',
      turnId: 'om_explicit_final_sentinel',
      messageId: 'om_final_msg',
      deliveryKind: 'current_session_send',
      responseKind: 'final',
      targetChatId: 'oc_test',
      targetRootMessageId: 'om_root',
      ...(buildBridgeSendMarkerContent('最终答复已发') ?? {}),
    };
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      turnId: 'om_explicit_final_sentinel',
      candidateText: withSentinel ? `${longConclusion}\n\`BOTMUX_NO_REPLY\`` : longConclusion,
      markers: [explicitFinalMarker],
    })).toBe(true);
  });

  it('still credits a legacy kind-less send marker under the sentinel compatibility rule', () => {
    // Markers from older releases predate responseKind and dispatch_report
    // classification; they remain in completedMarkers and keep the historical
    // sentinel suppression (rolling-upgrade compatibility).
    const legacyMarker: BridgeSendMarker = {
      sentAtMs: markedAt + 500,
      sessionId: 'sid-report',
      turnId: 'om_legacy_sentinel',
      messageId: 'om_legacy_msg',
      targetChatId: 'oc_test',
      targetRootMessageId: 'om_root',
      ...(buildBridgeSendMarkerContent('短回复') ?? {}),
    };
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      turnId: 'om_legacy_sentinel',
      markers: [legacyMarker],
    })).toBe(true);
  });

  it('does not credit a content-less half-written dispatch_report via the legacy unstructured fallback', () => {
    // A parseable dispatch_report row that is missing contentLength (a torn or
    // corrupt journal entry) must not inherit the blanket "unstructured marker
    // covers the final" credit that exists for genuine pre-classification rows.
    const halfReport: BridgeSendMarker = {
      sentAtMs: markedAt + 500,
      sessionId: 'sid-report',
      turnId: 'om_report_half',
      messageId: 'om_half_msg',
      deliveryKind: 'dispatch_report',
      targetChatId: 'oc_test',
      targetRootMessageId: 'om_root',
    };
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      turnId: 'om_report_half',
      markers: [halfReport],
    })).toBe(false);

    // The same unprovable row must not be dropped inside take() at recovery,
    // otherwise the last preserved carrier is stuck even though the outer
    // settlement decision declined to clear it.
    const preview = new AntigravityBackgroundReplyPreview();
    const candidate = {
      uuid: 'u-half-report',
      text: longConclusion,
      antigravityBackgroundProgress: true,
    } as any;
    preview.deferPreservedFinal({ turnId: 'om_report_half' }, candidate);
    const taken = preview.take(
      { turnId: 'om_report_half', markTimeMs: markedAt },
      candidate,
      {
        sessionId: 'sid-report', chatId: 'oc_test', rootMessageId: 'om_root',
        replyDelivery: 'send', markers: [halfReport], recoverExpiredPreservedFinal: true,
      },
    );
    expect(taken).not.toBeUndefined();
  });

  it('does not treat a non-finite contentLength (JSON 1e400 -> Infinity) as coverage proof', () => {
    const infinityReport = {
      ...reportMarker,
      turnId: 'om_report_infinity',
      contentLength: Number.POSITIVE_INFINITY,
    } as BridgeSendMarker;
    expect(antigravityDeferredPreservedFinalSuppressed({
      ...baseInput,
      turnId: 'om_report_infinity',
      markers: [infinityReport],
    })).toBe(false);
  });
});

describe('publishAntigravityBackgroundReply production entry (#5304)', () => {
  it('defers the preserved final instead of dropping it when a half-written dispatch_report precedes deferral', () => {
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      const turnId = 'om_prod_half_report';
      const markedAt = 1_700_000_000_000;
      h.queue.mark(turnId, '生产入口半条 report', markedAt);
      // Real JSONL journal read by the production readSendMarkers.
      h.markers([{
        sentAtMs: markedAt + 500,
        sessionId: 'sid-background',
        turnId,
        messageId: 'om_half_prod_msg',
        deliveryKind: 'dispatch_report',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }]);
      const turn = h.queue.peek().find((t: any) => t.turnId === turnId);
      expect(turn).toBeTruthy();
      const longConclusion = '已完成全部根因定位与修复验证：'
        + '重建索引、补齐边界用例、核对并发重试边界与日志落盘完整性。'.repeat(8);
      const candidate = {
        uuid: 'u-prod-half',
        text: longConclusion,
        antigravityBackgroundProgress: true,
      } as any;
      // Returns true only when the early suppression gate considers the turn
      // already handled; the fixed path defers and returns false.
      const handled = h.scope.publishAntigravityBackgroundReply(turn, candidate);
      expect(handled).toBe(false);
      const deferred = h.scope.antigravityBackgroundReplyPreview
        .peekDeferredPreservedFinals({ turnId });
      expect(deferred).toHaveLength(1);
      expect(deferred[0]!.uuid).toBe('u-prod-half');
    } finally {
      h.close();
    }
  });

  it('defers a sentinel-bearing conclusion when the same-body report belongs to another turn', () => {
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      const turnId = 'om_prod_foreign_report';
      const markedAt = 1_700_000_100_000;
      const conclusion = '只有本轮同话题的有效投递证据才能覆盖这条完整结论。';
      h.queue.mark(turnId, '生产入口错误 turn 的同文 report', markedAt);
      h.markers([{
        sentAtMs: markedAt + 500,
        sessionId: 'sid-background',
        turnId: 'om_some_other_turn',
        messageId: 'om_foreign_report_msg',
        deliveryKind: 'dispatch_report',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
        ...buildBridgeSendMarkerContent(conclusion),
      }]);
      const turn = h.queue.peek().find((t: any) => t.turnId === turnId);
      const candidate = {
        uuid: 'u-prod-foreign-report',
        text: `${conclusion}\n\`BOTMUX_NO_REPLY\``,
        antigravityBackgroundProgress: true,
      } as any;
      expect(h.scope.publishAntigravityBackgroundReply(turn, candidate)).toBe(false);
      expect(h.scope.antigravityBackgroundReplyPreview
        .peekDeferredPreservedFinals({ turnId }).map((c: any) => c.uuid))
        .toEqual(['u-prod-foreign-report']);
    } finally {
      h.close();
    }
  });
});

describe('resolveAntigravityFoldedSuccessorFinalDelivery (folded batch deferred preserved settlement)', () => {
  const hasFoldedSuccessor = (input: Parameters<typeof resolveAntigravityFoldedSuccessorFinalDelivery>[0]) =>
    resolveAntigravityFoldedSuccessorFinalDelivery(input) !== undefined;
  const baseScope = {
    sessionId: 'sid-folded',
    chatId: 'oc_test',
    rootMessageId: 'om_root',
    replyDelivery: 'send' as const,
  };
  const hostTurn = {
    turnId: 'om_turn_a',
    antigravityFoldedChainId: 'folded-chain-1',
    markTimeMs: 1_000_000,
    started: true,
    terminalStatus: 'ambiguous' as const,
    terminalErrorCode: 'antigravity_turn_superseded',
  };
  const midTurn = {
    turnId: 'om_turn_b',
    antigravityFoldedChainId: 'folded-chain-1',
    markTimeMs: 1_050_000,
    started: true,
    terminalStatus: 'completed' as const,
  };
  const finalTurn = {
    turnId: 'om_turn_c',
    antigravityFoldedChainId: 'folded-chain-1',
    markTimeMs: 1_100_000,
    started: true,
    terminalStatus: 'completed' as const,
  };
  const hostProgress: BridgeSendMarker = {
    sentAtMs: 1_010_000,
    sessionId: 'sid-folded',
    turnId: 'om_turn_a',
    responseKind: 'progress',
    messageId: 'om_msg_progress_a',
    deliveryKind: 'current_session_send',
    targetChatId: 'oc_test',
    targetRootMessageId: 'om_root',
  };
  const midProgressUnderHost: BridgeSendMarker = {
    sentAtMs: 1_060_000,
    sessionId: 'sid-folded',
    turnId: 'om_turn_a',
    responseKind: 'progress',
    messageId: 'om_msg_progress_b',
    deliveryKind: 'current_session_send',
    targetChatId: 'oc_test',
    targetRootMessageId: 'om_root',
  };
  const successorFinal: BridgeSendMarker = {
    sentAtMs: 1_200_000,
    sessionId: 'sid-folded',
    turnId: 'om_turn_c',
    responseKind: 'final',
    messageId: 'om_msg_final_c',
    deliveryKind: 'current_session_send',
    targetChatId: 'oc_test',
    targetRootMessageId: 'om_root',
  };

  it('suppresses a superseded host turn when it sent own-thread progress and a folded successor delivered final', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [midTurn, finalTurn],
      markers: [hostProgress, successorFinal],
    })).toBe(true);
  });

  it('suppresses an intermediate folded turn whose progress was still stamped with the superseded host turnId', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: midTurn,
      precedingTurns: [hostTurn],
      followingTurns: [finalTurn],
      markers: [hostProgress, midProgressUnderHost, successorFinal],
    })).toBe(true);
  });

  it('fails closed when the superseded host had zero explicit botmux send markers (never swallows an unsent conclusion)', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [successorFinal],
    })).toBe(false);
  });

  it('fails closed on non-final dispatch_report, terminalIndependent, or cross-chat progress markers', () => {
    const dispatchReport: BridgeSendMarker = {
      ...hostProgress,
      deliveryKind: 'dispatch_report',
    };
    const terminalIndependent: BridgeSendMarker = {
      ...hostProgress,
      terminalIndependent: true,
    };
    const crossChatProgress: BridgeSendMarker = {
      ...hostProgress,
      deliveryKind: 'detoured_send',
      targetChatId: 'oc_other',
    };
    for (const marker of [dispatchReport, terminalIndependent, crossChatProgress]) {
      expect(hasFoldedSuccessor({
        ...baseScope,
        turn: hostTurn,
        precedingTurns: [],
        followingTurns: [finalTurn],
        markers: [marker, successorFinal],
      })).toBe(false);
    }
  });

  it('fails closed when the successor final landed in another chat or another topic', () => {
    const otherChatFinal: BridgeSendMarker = {
      ...successorFinal,
      deliveryKind: 'detoured_send',
      targetChatId: 'oc_other',
    };
    const otherTopicFinal: BridgeSendMarker = {
      ...successorFinal,
      deliveryKind: 'detoured_send',
      targetRootMessageId: 'om_other_root',
    };
    for (const badFinal of [otherChatFinal, otherTopicFinal]) {
      expect(hasFoldedSuccessor({
        ...baseScope,
        turn: hostTurn,
        precedingTurns: [],
        followingTurns: [finalTurn],
        markers: [hostProgress, badFinal],
      })).toBe(false);
    }
  });

  it('fails closed on endedWithError, failed/aborted successor, non-send modes, and non-superseded turns', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, successorFinal],
      endedWithError: true,
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [{ ...finalTurn, terminalStatus: 'failed' }],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      adoptMode: true,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      zeroPrompt: true,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      replyDelivery: 'transcript',
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: { ...hostTurn, terminalStatus: 'completed', terminalErrorCode: undefined },
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
  });

  it('accepts root-owned activity for a later superseded host in the same chain', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: {
        ...midTurn,
        terminalStatus: 'ambiguous' as const,
        terminalErrorCode: 'antigravity_turn_superseded',
      },
      precedingTurns: [hostTurn],
      followingTurns: [finalTurn],
      markers: [midProgressUnderHost, successorFinal],
    })).toBe(true);
  });

  it('fails closed without queue-proven lineage or when final/activity belongs to another chain', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: { ...hostTurn, antigravityFoldedChainId: undefined },
      precedingTurns: [],
      followingTurns: [{ ...finalTurn, antigravityFoldedChainId: undefined }],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [{ ...finalTurn, antigravityFoldedChainId: 'folded-chain-2' }],
      markers: [hostProgress, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: midTurn,
      precedingTurns: [{ ...hostTurn, antigravityFoldedChainId: 'folded-chain-2' }],
      followingTurns: [finalTurn],
      markers: [midProgressUnderHost, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [{ ...hostProgress, turnId: 'om_other_chain_activity' }, successorFinal],
    })).toBe(false);
  });

  it('fails closed on the current or an earlier intermediate structured_turn_aborted', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: { ...midTurn, terminalStatus: 'ambiguous' as const, terminalErrorCode: 'structured_turn_aborted' },
      precedingTurns: [hostTurn],
      followingTurns: [finalTurn],
      markers: [midProgressUnderHost, successorFinal],
    })).toBe(false);
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: midTurn,
      precedingTurns: [hostTurn, {
        turnId: 'om_turn_aborted_between', antigravityFoldedChainId: 'folded-chain-1', started: true,
        terminalStatus: 'ambiguous' as const, terminalErrorCode: 'structured_turn_aborted',
      }],
      followingTurns: [finalTurn],
      markers: [midProgressUnderHost, successorFinal],
    })).toBe(false);
  });

  it('rejects activity that landed only after the latest successor final', () => {
    expect(hasFoldedSuccessor({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [{ ...hostProgress, sentAtMs: successorFinal.sentAtMs + 1 }, successorFinal],
    })).toBe(false);
  });

  it('covers a candidate only with the successor final complete content fingerprint', () => {
    const candidate = '完整结论：构建失败，需要回滚。';
    const exactFinal = { ...successorFinal, ...buildBridgeSendMarkerContent(candidate) };
    const delivery = resolveAntigravityFoldedSuccessorFinalDelivery({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, exactFinal],
    });
    expect(delivery).toBeDefined();
    expect(antigravityFoldedSuccessorFinalCoversCandidate(candidate, delivery)).toBe(true);
    expect(antigravityFoldedSuccessorFinalCoversCandidate(`${candidate}\nBOTMUX_NO_REPLY`, delivery)).toBe(true);
    expect(antigravityFoldedSuccessorFinalCoversCandidate(`${candidate}\n\`BOTMUX_NO_REPLY\``, delivery)).toBe(true);
    expect(antigravityFoldedSuccessorFinalCoversCandidate('另一条从未投递的结论', delivery)).toBe(false);
    expect(antigravityFoldedSuccessorFinalCoversCandidate(candidate, resolveAntigravityFoldedSuccessorFinalDelivery({
      ...baseScope,
      turn: hostTurn,
      precedingTurns: [],
      followingTurns: [finalTurn],
      markers: [hostProgress, successorFinal],
    }))).toBe(false);

    const longCandidate = `完整正文${'x'.repeat(4_500)}`;
    const truncatedLegacyFinal = {
      ...successorFinal,
      ...buildBridgeSendMarkerContent(longCandidate),
      contentHash: undefined,
    };
    expect(antigravityFoldedSuccessorFinalCoversCandidate(longCandidate, {
      finalMarkers: [truncatedLegacyFinal], latestFinalSentAtMs: successorFinal.sentAtMs,
    })).toBe(false);
  });

  it('delivers a unique host conclusion while suppressing only the exactly covered sibling candidate', () => {
    vi.useFakeTimers({ now: 1_797_845_800_000 });
    const h = rig();
    const covered = '已覆盖结论：域名问题已经答复。';
    const unique = '独有结论：构建产物校验失败，必须回滚。';
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;
      const turnAMarkedAt = Date.now();
      h.queue.mark('om_mixed_host', '检查构建并答复域名问题', turnAMarkedAt);
      h.append(user('检查构建并答复域名问题'), running, answer(covered));
      vi.advanceTimersByTime(2_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-unique' },
        answer(unique),
      );
      vi.advanceTimersByTime(2_000);
      h.queue.mark('om_mixed_successor', '继续处理', Date.now());
      h.append(user('继续处理'));
      vi.advanceTimersByTime(1_000);
      h.markers([
        {
          sessionId: 'sid-background', turnId: 'om_mixed_host', responseKind: 'progress',
          messageId: 'om_mixed_progress', sentAtMs: turnAMarkedAt + 500,
          deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
          ...buildBridgeSendMarkerContent('一条与两个候选都无关的 progress'),
        },
        {
          sessionId: 'sid-background', turnId: 'om_mixed_successor', responseKind: 'final',
          messageId: 'om_mixed_final', sentAtMs: Date.now(),
          deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
          ...buildBridgeSendMarkerContent(covered),
        },
      ]);
      h.append(answer('BOTMUX_NOTHING_TO_SEND'));
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      h.settle();

      const delivered = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply' || msg.type === 'final_output');
      expect(delivered).toEqual([expect.objectContaining({
        type: 'absorbed_reply', turnId: 'om_mixed_host', answer: unique, antigravityPreservedFinal: true,
      })]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId: 'om_mixed_host' })).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('cleans each candidate before combining and preserves every non-empty sentinel prefix', () => {
    const citation = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>';
    const batch = buildAntigravityDeferredPreservedBatch([
      { uuid: 'first', timestampMs: 1, kind: 'cot', text: 'FIRST_VISIBLE\nBOTMUX_NOTHING_TO_SEND' },
      { uuid: 'prefix-sentinel', timestampMs: 2, kind: 'cot', text: 'WAITING_PREFIX\nBOTMUX_NOTHING_TO_SEND' },
      { uuid: 'backtick-sentinel', timestampMs: 3, kind: 'cot', text: 'WRAPPED_PREFIX\n`BOTMUX_NO_REPLY`' },
      { uuid: 'sentinel-only', timestampMs: 4, kind: 'cot', text: 'BOTMUX_NOTHING_TO_SEND' },
      { uuid: 'wrapped-sentinel-only', timestampMs: 5, kind: 'cot', text: '`BOTMUX_NOTHING_TO_SEND`' },
      { uuid: 'citation-only', timestampMs: 6, kind: 'cot', text: citation },
      { uuid: 'last', timestampMs: 7, kind: 'cot', text: 'SECOND_VISIBLE' },
    ]);
    const visible = 'FIRST_VISIBLE\n\nWAITING_PREFIX\n\nWRAPPED_PREFIX\n\nSECOND_VISIBLE';
    expect(batch).toMatchObject({
      text: visible,
      assistantMessage: visible,
      antigravityBackgroundProgress: true,
    });
    expect(buildAntigravityDeferredPreservedBatch([
      { uuid: 'sentinel-only', timestampMs: 1, kind: 'cot', text: 'BOTMUX_NO_REPLY' },
      { uuid: 'backtick-sentinel', timestampMs: 2, kind: 'cot', text: '`BOTMUX_NOTHING_TO_SEND`' },
      { uuid: 'citation-only', timestampMs: 3, kind: 'cot', text: citation },
    ])).toBeUndefined();
  });

  function stageVisibleEmptyIntermediate(
    h: ReturnType<typeof rig>, namespace: string, texts: [string, string], finalBody: string,
  ): string {
    h.scope.replyDeliveryMode = () => 'send';
    h.scope.lastInitConfig.followUpReply = false;
    const a = `om_${namespace}_a`;
    const b = `om_${namespace}_b`;
    const c = `om_${namespace}_c`;
    const aAt = Date.now();
    h.queue.mark(a, `${namespace} A`, aAt);
    h.append(user(`${namespace} A`), running);
    vi.advanceTimersByTime(1_000);
    h.queue.mark(b, `${namespace} B`, Date.now());
    h.append(
      user(`${namespace} B`),
      { type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: native/${namespace}-1` },
      answer(texts[0]),
    );
    vi.advanceTimersByTime(1_000);
    h.append(
      { type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] sender=native/${namespace}-1 content=Task finished\n</SYSTEM_MESSAGE>` },
      { type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: native/${namespace}-2` },
      answer(texts[1]),
    );
    vi.advanceTimersByTime(1_000);
    h.queue.mark(c, `${namespace} C`, Date.now());
    h.append(user(`${namespace} C`));
    h.markers([
      {
        sessionId: 'sid-background', turnId: a, responseKind: 'progress',
        messageId: `om_${namespace}_activity`, sentAtMs: aAt + 1_100,
        deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
      },
      {
        sessionId: 'sid-background', turnId: c, responseKind: 'final',
        messageId: `om_${namespace}_final`, sentAtMs: Date.now(),
        deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
        ...buildBridgeSendMarkerContent(finalBody),
      },
    ]);
    h.append(answer('BOTMUX_NOTHING_TO_SEND'));
    h.scope.screen = '? for shortcuts';
    h.scope.newTask = false;
    h.tick();
    vi.advanceTimersByTime(1_000);
    h.tick();
    return b;
  }

  it('retains the only visible source on IPC failure and clears it after retry', () => {
    vi.useFakeTimers({ now: 1_797_845_950_000 });
    const h = rig();
    const citation = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>';
    try {
      const b = stageVisibleEmptyIntermediate(h, 'mixed_ipc', [`MIXED_VISIBLE\n${citation}`, citation], 'UNRELATED');
      const preview = h.scope.antigravityBackgroundReplyPreview;
      expect(preview.peekDeferredPreservedFinals({ turnId: b })).toHaveLength(1);
      h.scope.send.mockImplementationOnce(() => { throw new Error('mixed batch IPC failure'); });
      expect(() => h.settle()).toThrow('mixed batch IPC failure');
      expect(preview.peekDeferredPreservedFinals({ turnId: b }).map((candidate: any) => candidate.text))
        .toEqual([`MIXED_VISIBLE\n${citation}`]);
      h.scope.send.mockClear();
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply' && msg.turnId === b))
        .toEqual([expect.objectContaining({ answer: 'MIXED_VISIBLE' })]);
      expect(preview.peekDeferredPreservedFinals({ turnId: b })).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('retires visible-empty sources when the cleaned whole batch is covered', () => {
    vi.useFakeTimers({ now: 1_797_846_050_000 });
    const h = rig();
    const citation = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>';
    try {
      const b = stageVisibleEmptyIntermediate(h, 'covered_empty', ['COVERED_VISIBLE', citation], 'COVERED_VISIBLE');
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply' && msg.turnId === b)).toEqual([]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId: b })).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('retires a batch whose sources all become visible-empty', () => {
    vi.useFakeTimers({ now: 1_797_846_150_000 });
    const h = rig();
    const citation = '<oai-mem-citation><citation_entries></citation_entries><rollout_ids></rollout_ids></oai-mem-citation>';
    try {
      const b = stageVisibleEmptyIntermediate(h, 'all_empty', ['`BOTMUX_NOTHING_TO_SEND`', citation], 'UNRELATED');
      h.settle();
      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply' && msg.turnId === b)).toEqual([]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId: b })).toEqual([]);
    } finally {
      h.close();
    }
  });

  it('preserves a non-empty sentinel prefix inside the combined last-chance worker reply', () => {
    vi.useFakeTimers({ now: 1_797_845_850_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;
      const aAt = Date.now();
      h.queue.mark('om_batch_sentinel_a', 'batch A', aAt);
      h.append(user('batch A'), running, answer('A_WAIT'));
      vi.advanceTimersByTime(1_000);
      h.queue.mark('om_batch_sentinel_b', 'batch B', Date.now());
      h.append(
        user('batch B'),
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-b1' },
        answer('B_FIRST_WAITING\nBOTMUX_NOTHING_TO_SEND'),
      );
      vi.advanceTimersByTime(1_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-b1 content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-b2' },
        answer('B_SECOND_VISIBLE'),
      );
      vi.advanceTimersByTime(1_000);
      h.queue.mark('om_batch_sentinel_c', 'batch C', Date.now());
      h.append(user('batch C'));
      h.markers([
        {
          sessionId: 'sid-background', turnId: 'om_batch_sentinel_a', responseKind: 'progress',
          messageId: 'om_batch_activity', sentAtMs: aAt + 1_100,
          deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
        },
        {
          sessionId: 'sid-background', turnId: 'om_batch_sentinel_c', responseKind: 'final',
          messageId: 'om_batch_final', sentAtMs: Date.now(),
          deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
          ...buildBridgeSendMarkerContent('UNRELATED_SUCCESSOR_FINAL'),
        },
      ]);
      h.append(answer('BOTMUX_NOTHING_TO_SEND'));
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      h.settle();

      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply' && msg.turnId === 'om_batch_sentinel_b'))
        .toEqual([expect.objectContaining({ answer: 'B_FIRST_WAITING\n\nB_SECOND_VISIBLE' })]);
    } finally {
      h.close();
    }
  });

  it('defers sentinel-bearing candidates for lossless settlement and still requires positive delivery evidence', () => {
    const preview = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_defer_silent' };
    preview.deferPreservedFinal(owner, {
      uuid: 'silent-1', timestampMs: 1, kind: 'cot', text: 'Waiting for subagents...\nBOTMUX_NO_REPLY',
    });
    preview.deferPreservedFinal(owner, {
      uuid: 'silent-2', timestampMs: 2, kind: 'cot', text: '`BOTMUX_NOTHING_TO_SEND`',
    });
    preview.deferPreservedFinal(owner, {
      uuid: 'visible-1', timestampMs: 3, kind: 'cot', text: '我们在正文里讨论 BOTMUX_NO_REPLY 哨兵的用法，继续等待结果。',
    });
    expect(preview.peekDeferredPreservedFinals(owner).map(c => c.uuid)).toEqual(['silent-1', 'visible-1']);

    // A non-empty prefix without delivery evidence must survive settlement;
    // backtick-wrapped turnFinalText still uses the legacy marker coverage rule.
    expect(antigravityDeferredPreservedFinalSuppressed({
      turnId: 'om_defer_silent',
      markTimeMs: 1_000,
      candidateText: '已派发后台任务，等待返回。\n`BOTMUX_NO_REPLY`',
      markers: [],
      sessionId: 'sid-background',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
    })).toBe(false);
    expect(antigravityDeferredPreservedFinalSuppressed({
      turnId: 'om_defer_silent',
      markTimeMs: 1_000,
      candidateText: '较长的等待中文本：'.repeat(30),
      turnFinalText: '`BOTMUX_NOTHING_TO_SEND`',
      markers: [{
        sessionId: 'sid-background',
        turnId: 'om_defer_silent',
        messageId: 'om_short_legacy',
        sentAtMs: 1_500,
        contentLength: 4,
        previewText: '已处理完',
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }],
      sessionId: 'sid-background',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
    })).toBe(true);
    expect(antigravityDeferredPreservedFinalSuppressed({
      turnId: 'om_defer_silent',
      markTimeMs: 1_000,
      candidateText: '正常结论正文：讨论 `BOTMUX_NO_REPLY` 不会误杀。',
      markers: [],
      sessionId: 'sid-background',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
    })).toBe(false);
  });

  it('never lets visible-empty sentinels exhaust the bounded deferred queue and evict a real conclusion', () => {
    const preview = new AntigravityBackgroundReplyPreview();
    const owner = { turnId: 'om_bounded_empty_sentinels' };
    preview.deferPreservedFinal(owner, {
      uuid: 'real-conclusion', timestampMs: 1, kind: 'cot',
      text: '唯一真实结论必须一直留在有界暂存队列中。\n`BOTMUX_NO_REPLY`',
    });
    for (let index = 0; index < 40; index++) {
      preview.deferPreservedFinal(owner, {
        uuid: `empty-${index}`, timestampMs: index + 2, kind: 'cot',
        text: index % 2 === 0 ? '`BOTMUX_NO_REPLY`' : '```\nBOTMUX_NOTHING_TO_SEND\n```',
      });
    }
    expect(preview.peekDeferredPreservedFinals(owner).map(c => c.uuid)).toEqual(['real-conclusion']);
  });

  it('suppresses speculative sentinel narration but preserves the non-empty wakeup carrier and final reply end-to-end', () => {
    const h = rig();
    try {
      h.scope.lastInitConfig.followUpReply = true;
      h.queue.mark('om_e2e_silent_wait', '并发排查三个模块', Date.now());
      h.append(
        user('并发排查三个模块'),
        {
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '正在派发子代理，保持静默。\n`BOTMUX_NO_REPLY`',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run check' } }],
        },
        running,
        answer('Batch 1 launched.\nWaiting for remaining subagents...\n\n`BOTMUX_NOTHING_TO_SEND`'),
      );
      // Neither tool narration nor quiet-tick preview may leak silent-sentinel turns.
      h.tick();
      h.tick();
      expect(h.scope.send).not.toHaveBeenCalled();

      // Wakeup preservation is the last lossless carrier, not a speculative
      // preview: strip the sentinel and retain its non-empty prefix.
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        {
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '说明：我们在排查中提到 `BOTMUX_NO_REPLY` 只是日志引用，下面汇总最终结果。',
          tool_calls: [{ name: 'read_file', args: { path: 'report.md' } }],
        },
        answer('三个模块全部排查完成，未发现异常。'),
      );
      const emittedProgress = h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply');
      expect(emittedProgress).toEqual([
        expect.objectContaining({
          turnId: 'om_e2e_silent_wait',
          answer: 'Batch 1 launched.\nWaiting for remaining subagents...',
          antigravityPreservedFinal: true,
        }),
        expect.objectContaining({
          turnId: 'om_e2e_silent_wait',
          answer: '说明：我们在排查中提到 `BOTMUX_NO_REPLY` 只是日志引用，下面汇总最终结果。',
          antigravityProgress: true,
        }),
      ]);

      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      h.tick();
      expect(h.queue.drainEmittable()).toMatchObject([
        { turnId: 'om_e2e_silent_wait', finalText: '三个模块全部排查完成，未发现异常。' },
      ]);
    } finally {
      h.close();
    }
  });

  it('does not repost a combined carrier already delivered verbatim as the successor final', () => {
    vi.useFakeTimers({ now: 1_797_845_900_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;
      const aAt = Date.now();
      h.queue.mark('om_exact_batch_a', 'exact batch A', aAt);
      h.append(user('exact batch A'), running, answer('EXACT_FIRST'));
      vi.advanceTimersByTime(1_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-watcher content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-exact-2' },
        answer('EXACT_SECOND'),
      );
      vi.advanceTimersByTime(1_000);
      h.queue.mark('om_exact_batch_b', 'exact batch B', Date.now());
      h.append(user('exact batch B'));
      h.markers([
        {
          sessionId: 'sid-background', turnId: 'om_exact_batch_a', responseKind: 'progress',
          messageId: 'om_exact_activity', sentAtMs: aAt + 500,
          deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
        },
        {
          sessionId: 'sid-background', turnId: 'om_exact_batch_b', responseKind: 'final',
          messageId: 'om_exact_final', sentAtMs: Date.now(),
          deliveryKind: 'current_session_send', targetChatId: 'oc_test', targetRootMessageId: 'om_root',
          ...buildBridgeSendMarkerContent('EXACT_FIRST\n\nEXACT_SECOND'),
        },
      ]);
      h.append(answer('BOTMUX_NOTHING_TO_SEND'));
      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1_000);
      h.tick();
      h.settle();

      expect(h.scope.send.mock.calls.map(([msg]: any[]) => msg)
        .filter((msg: any) => msg.type === 'absorbed_reply' && msg.turnId === 'om_exact_batch_a'))
        .toEqual([]);
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId: 'om_exact_batch_a' }))
        .toEqual([]);
    } finally {
      h.close();
    }
  });

  it('coalesces unproven waiting placeholders without dropping text after a same-chain successor final', () => {
    vi.useFakeTimers({ now: 1_797_845_750_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;

      const turnAMarkedAt = Date.now();
      h.queue.mark('om_folded_a', '检查配置并发布', turnAMarkedAt);
      h.append(
        user('检查配置并发布'),
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-1' },
        answer('Waiting for SCM build 1.0.0.16 (~6 min).'),
      );
      vi.advanceTimersByTime(5_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-1 content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-2' },
        answer('Waiting for SCM build 1.0.0.17 (240s timer).'),
      );
      vi.advanceTimersByTime(5_000);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-2 content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-3' },
        answer('Waiting for SCM build 1.0.0.19 (390s timer).'),
      );
      expect(h.scope.send).not.toHaveBeenCalled();

      // Turn B arrives while task-3 is still pending -> Turn A closes as antigravity_turn_superseded
      // and defers its third waiting placeholder; Turn B runs a backgrounded send and answers with progress.
      vi.advanceTimersByTime(5_000);
      const turnBMarkedAt = Date.now();
      h.queue.mark('om_folded_b', '顺便问下域名成本', turnBMarkedAt);
      h.append(
        user('顺便问下域名成本'),
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-send-b' },
        answer('Answered the domain question via botmux; waiting for task-3.'),
      );
      expect(h.scope.send).not.toHaveBeenCalled();

      // Turn C arrives and eventually delivers the single merged `botmux send --response-kind final`.
      vi.advanceTimersByTime(5_000);
      const turnCMarkedAt = Date.now();
      h.queue.mark('om_folded_c', '那就申请新域名', turnCMarkedAt);
      h.append(
        user('那就申请新域名'),
        { type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: native/task-4' },
        answer('Waiting for 1.0.0.20 rollout.'),
      );
      vi.advanceTimersByTime(5_000);
      h.markers([
        {
          sessionId: 'sid-background',
          turnId: 'om_folded_a',
          responseKind: 'progress',
          messageId: 'om_prog_a1',
          sentAtMs: turnAMarkedAt + 1_000,
          deliveryKind: 'current_session_send',
          targetChatId: 'oc_test',
          targetRootMessageId: 'om_root',
        },
        {
          sessionId: 'sid-background',
          turnId: 'om_folded_a',
          responseKind: 'progress',
          messageId: 'om_prog_b_under_a',
          sentAtMs: turnBMarkedAt + 1_000,
          deliveryKind: 'current_session_send',
          targetChatId: 'oc_test',
          targetRootMessageId: 'om_root',
        },
        {
          sessionId: 'sid-background',
          turnId: 'om_folded_c',
          responseKind: 'final',
          messageId: 'om_final_c',
          sentAtMs: Date.now(),
          deliveryKind: 'current_session_send',
          targetChatId: 'oc_test',
          targetRootMessageId: 'om_root',
        },
      ]);
      h.append(
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-3 content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-send-b content=Task finished\n</SYSTEM_MESSAGE>' },
        { type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=native/task-4 content=Task finished\n</SYSTEM_MESSAGE>' },
        answer('BOTMUX_NOTHING_TO_SEND'),
      );
      const foldedTurns = h.queue.peek();
      const foldedChainId = foldedTurns[0]?.antigravityFoldedChainId;
      expect(typeof foldedChainId).toBe('string');
      expect(foldedTurns.map(turn => ({ turnId: turn.turnId, chainId: turn.antigravityFoldedChainId }))).toEqual([
        { turnId: 'om_folded_a', chainId: foldedChainId },
        { turnId: 'om_folded_b', chainId: foldedChainId },
        { turnId: 'om_folded_c', chainId: foldedChainId },
      ]);

      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();

      // A failed combined IPC must retain every source candidate. The restored
      // queue then retries the same batch without dropping or splitting it.
      h.scope.send.mockImplementationOnce(() => { throw new Error('injected combined IPC failure'); });
      expect(() => h.settle()).toThrow('injected combined IPC failure');
      expect(h.scope.antigravityBackgroundReplyPreview.peekDeferredPreservedFinals({ turnId: 'om_folded_a' }))
        .toHaveLength(3);
      h.scope.send.mockClear();
      h.settle();

      // A's three unproven waiting texts share one lossless carrier; B's unique
      // answer remains visible. C's own exact final suppresses its waiting text.
      const deliveredPreserved = h.scope.send.mock.calls
        .map(([msg]: any[]) => msg)
        .filter((msg: any) => msg?.type === 'absorbed_reply' || msg?.type === 'final_output');
      expect(deliveredPreserved.map((msg: any) => msg.turnId)).toEqual(['om_folded_a', 'om_folded_b']);
      expect(deliveredPreserved[0]).toMatchObject({
        type: 'absorbed_reply',
        answer: [
          'Waiting for SCM build 1.0.0.16 (~6 min).',
          'Waiting for SCM build 1.0.0.17 (240s timer).',
          'Waiting for SCM build 1.0.0.19 (390s timer).',
        ].join('\n\n'),
        antigravityPreservedFinal: true,
      });
      expect(deliveredPreserved[1]).toMatchObject({
        type: 'absorbed_reply',
        answer: 'Answered the domain question via botmux; waiting for task-3.',
        antigravityPreservedFinal: true,
      });
      expect(h.terminals).toContainEqual({ turnId: 'om_folded_c', status: 'completed' });
    } finally {
      h.close();
    }
  });

  it('still delivers a superseded host pre-wakeup conclusion when the host never called botmux send', () => {
    vi.useFakeTimers({ now: 1_797_846_000_000 });
    const h = rig();
    try {
      h.scope.replyDeliveryMode = () => 'send';
      h.scope.lastInitConfig.followUpReply = false;

      const hostConclusion = '完整结论：未调用 botmux send 的宿主前置结论必须保留。';
      const turnAMarkedAt = Date.now();
      h.queue.mark('om_unsent_host', '问题一', turnAMarkedAt);
      h.append(
        user('问题一'),
        running,
        answer(hostConclusion),
      );
      vi.advanceTimersByTime(2_000);
      const turnBMarkedAt = Date.now();
      h.queue.mark('om_followup_final', '问题二', turnBMarkedAt);
      h.append(user('问题二'));
      vi.advanceTimersByTime(1_000);
      h.markers([{
        sessionId: 'sid-background',
        turnId: 'om_followup_final',
        responseKind: 'final',
        messageId: 'om_followup_only_final',
        sentAtMs: Date.now(),
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }]);
      h.append(answer('BOTMUX_NOTHING_TO_SEND'));

      h.scope.screen = '? for shortcuts';
      h.scope.newTask = false;
      h.tick();
      vi.advanceTimersByTime(1000);
      h.tick();
      h.settle();

      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply',
        turnId: 'om_unsent_host',
        answer: hostConclusion,
        backgroundProgress: true,
        antigravityPreservedFinal: true,
      }));
    } finally {
      h.close();
    }
  });
});
