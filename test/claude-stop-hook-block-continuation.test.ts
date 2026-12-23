/**
 * Regression & reproduction tests for GitHub Issue #4034:
 * Claude Code Stop hook block (`decision: "block"` / `Stop hook feedback:` /
 * `stop_hook_summary` continuation / same-turn `api-request`) must keep the
 * active turn open until the rewritten answer completes, instead of releasing
 * turn authority early, forwarding the rejected draft, and dropping the
 * rewritten answer as a suppressed `local-headless-*` (`local-typed`) turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BridgeTurnQueue,
  liveFoldedReplyUuids,
  makeFingerprint,
  noteHostFinalCarried,
  PROVISIONAL_EXIT_WATCH_MS,
} from '../src/services/bridge-turn-queue.js';
import {
  CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS,
  CLAUDE_OPEN_TURN_POLL_MS,
  ClaudeOpenTurnWatchdog,
} from '../src/services/claude-open-turn-watchdog.js';
import {
  attributableBridgeReplyMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  finalBridgeSendMarkerCoversOwnThread,
  hasTrailingBridgeSentinelLine,
  isBridgeNothingToSendFinal,
  isFinalBridgeSendMarker,
  parseTrailingBridgeNeedsInput,
  shouldSuppressBridgeEmit,
} from '../src/services/bridge-fallback-gate.js';
import {
  BackgroundTaskTracker,
  drainTranscript,
  isClaudeMemoryToolUse,
  isClaudeStopHookBlockingSummary,
  isClaudeStopHookContinuationAttachment,
  isClaudeStopHookFeedbackEvent,
  isClaudeStopHookStoppedContinuationEvent,
  joinAssistantText,
  trailingAssistantText,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';
import {
  ClaudeTranscriptTurnEnd,
  claudeTranscriptLatestTurnState,
} from '../src/utils/stale-program-status.js';
import { claudeInterruptedWork } from '../src/services/restart-interruption.js';
import {
  BackgroundTurnAuthorityHold,
  LegacyAgentAckPairer,
  applyClaudeTranscriptEventToAuthorityHold,
} from '../src/core/background-turn-authority.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

function appendJsonl(path: string, events: readonly TranscriptEvent[]): void {
  appendFileSync(path, events.map(ev => `${JSON.stringify(ev)}\n`).join(''));
}

function mkUser(uuid: string, content: string, ts: string): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    parentUuid: null,
    timestamp: ts,
    message: { role: 'user', content },
  };
}

function mkAssistant(
  uuid: string,
  parentUuid: string,
  text: string,
  ts: string,
  stopReason: string | null = 'end_turn',
): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp: ts,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: stopReason,
      content: [{ type: 'text', text }],
    },
  };
}

function mkAssistantToolUse(
  uuid: string,
  parentUuid: string,
  toolId: string,
  toolName: string,
  ts: string,
): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp: ts,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: toolId, name: toolName, input: { cmd: 'echo ok' } }],
    },
  };
}

function mkToolResult(uuid: string, parentUuid: string, toolUseId: string, ts: string): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    parentUuid,
    timestamp: ts,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }],
    },
  };
}

function mkStopHookFeedback(uuid: string, parentUuid: string, reason: string, ts: string): TranscriptEvent {
  return {
    type: 'user',
    isMeta: true,
    uuid,
    parentUuid,
    timestamp: ts,
    message: { role: 'user', content: `Stop hook feedback:\n${reason}` },
  };
}

function mkStopHookSummary(
  uuid: string,
  parentUuid: string,
  ts: string,
  opts: {
    hookErrors?: string[];
    failedHookErrorIndexes?: number[];
    hookAdditionalContext?: string[];
    preventedContinuation?: boolean;
    stopReason?: string;
  } = {},
): TranscriptEvent {
  return {
    type: 'system',
    subtype: 'stop_hook_summary',
    uuid,
    parentUuid,
    timestamp: ts,
    hookErrors: opts.hookErrors ?? [],
    ...(opts.failedHookErrorIndexes !== undefined ? { failedHookErrorIndexes: opts.failedHookErrorIndexes } : {}),
    hookAdditionalContext: opts.hookAdditionalContext ?? [],
    preventedContinuation: opts.preventedContinuation ?? false,
    stopReason: opts.stopReason ?? '',
  };
}

function mkApiRequest(ts: string, id?: string): TranscriptEvent {
  return {
    type: 'api-request',
    querySource: 'repl_main_thread',
    timestamp: ts,
    ...(id ? { id } : {}),
  };
}

function mkTurnDuration(uuid: string, parentUuid: string, ts: string): TranscriptEvent {
  return {
    type: 'system',
    subtype: 'turn_duration',
    uuid,
    parentUuid,
    timestamp: ts,
  };
}

interface WorkerStopHookHarness {
  dir: string;
  jsonlPath: string;
  queue: BridgeTurnQueue;
  watchdog: ClaudeOpenTurnWatchdog;
  scope: Record<string, unknown>;
  sentMessages: Array<Record<string, unknown>>;
  terminals: Array<{ turnId: string; status: string; errorCode?: string; dispatchAttempt?: number }>;
  released: Array<{ turnId: string; source: string; action: string }>;
  logs: string[];
  redrives: () => number;
  setCliAlive: (v: boolean) => void;
  ingestNow: () => void;
  hold: (source?: string) => boolean;
  awaitingTerminal: (opts?: { startedOnly?: boolean }) => boolean;
  expireWait: () => void;
  reconcile: () => void;
  updateProvisional: () => void;
  disarm: () => void;
  cleanup: () => void;
}

function createWorkerStopHookHarness(opts: {
  durationMarkerSeen?: boolean;
  bareQuietMs?: number;
  inflightQuietMs?: number;
  replyDelivery?: 'send' | 'transcript';
} = {}): WorkerStopHookHarness {
  const dir = mkdtempSync(join(tmpdir(), 'bmx-stop-hook-4034-'));
  const jsonlPath = join(dir, 'session.jsonl');
  writeFileSync(jsonlPath, '');

  const queue = new BridgeTurnQueue();
  if (opts.durationMarkerSeen !== false) queue.noteDurationMarkerObserved();

  const watchdog = new ClaudeOpenTurnWatchdog({
    bareQuietMs: opts.bareQuietMs ?? 3_000,
    inflightQuietMs: opts.inflightQuietMs ?? 60_000,
    userStopQuietMs: 1_500,
  });

  const sentMessages: Array<Record<string, unknown>> = [];
  const terminals: Array<{ turnId: string; status: string; errorCode?: string; dispatchAttempt?: number }> = [];
  const released: Array<{ turnId: string; source: string; action: string }> = [];
  const logs: string[] = [];
  const backend = { id: 'herdr-1' };
  let offset = 0;
  let redrives = 0;
  let cliAlive = true;

  const scope: Record<string, unknown> = {
    bridgeJsonlPath: jsonlPath,
    lastInitConfig: { cliId: 'claude-code', chatId: 'oc_chat', rootMessageId: 'om_root', adoptMode: false },
    sessionId: 'sess-4034',
    bridgeQueue: queue,
    bridgeTranscriptGeneration: 1,
    cliSpawnGeneration: 1,
    backend,
    isPromptReady: false,
    idleTranscriptSettleInFlight: false,
    provisionalExitTimer: null,
    provisionalExitBoundTurn: null,
    provisionalExitBoundActivitySeq: 0,
    PROVISIONAL_EXIT_WATCH_MS,
    claudeOpenTurnWatchdog: watchdog,
    claudeOpenTurnWatchdogTimer: null,
    claudeAwaitingMarkerSafetyTimer: null,
    claudeOpenTurnHeldRelease: null,
    claudeUserPromptSubmittedTurnId: undefined,
    claudeUserPromptSubmittedDispatchAttempt: undefined,
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    CLAUDE_OPEN_TURN_POLL_MS,
    CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS,
    ptyOutputGeneration: { snapshot: () => 1 },
    backendScreenRevision: 1,
    cliAdapter: { readyPattern: /❯/, busyPattern: /esc to interrupt/ },
    backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    captureBackendScreen: () => '',
    backgroundTaskTracker: { pendingTurnAgents: () => 0 },
    idleDetector: {
      reset: vi.fn(),
      fireIdle: vi.fn(() => { redrives++; }),
      isIdleNow: () => false,
      programStatusHeldBusy: () => false,
      programStatusHeldWorking: () => false,
      screenShowsPrompt: () => true,
    },
    busyReadyLogThrottle: { shouldLog: () => true },
    cliProcessAliveFromBackend: () => cliAlive,
    readSendMarkers: () => [],
    zeroPromptTerminalSync: () => false,
    replyDeliveryMode: () => opts.replyDelivery ?? 'transcript',
    shouldSuppressBridgeEmit,
    attributableExplicitReplyMarkersForTurnWindow: (
      turnId: string,
      gateInput: Parameters<typeof attributableBridgeReplyMarkers>[0],
      nextBoundaryMs: number | undefined,
      markers: Parameters<typeof attributableBridgeReplyMarkers>[2],
    ) => attributableBridgeReplyMarkers({ ...gateInput, turnId }, nextBoundaryMs, markers),
    finalBridgeSendMarkerCoversOwnThread,
    isFinalBridgeSendMarker,
    notifyExplicitRepliesObserved: () => {},
    workerFinalOutputHandoff: null,
    finalHandoffAdmissionEnabled: false,
    universalOutputHandoff: null,
    journalBridgeTurnClear: () => {},
    bridgeFingerprintScanLastMs: new Map(),
    rememberTurnLinkRefMode: () => {},
    drainTranscript,
    followUpReplyEnabled: () => false,
    foldBackgroundUpdatesEnabled: () => false,
    sentTerminalTurnStarts: new WeakSet(),
    deferredTerminalTurnStarts: new WeakSet(),
    liveFoldedReplyUuids,
    noteHostFinalCarried,
    joinAssistantText,
    trailingAssistantText,
    isClaudeMemoryToolUse,
    hasTrailingBridgeSentinelLine,
    parseTrailingBridgeNeedsInput,
    bridgeGateInputForTurn,
    usageLimitTracker: { noteTurnCompleted: () => {} },
    isBridgeNothingToSendFinal,
    bridgePostText,
    send: (msg: Record<string, unknown>) => { sentMessages.push(msg); },
    emitTurnTerminal: (
      turnId: string,
      status: string,
      errorCode?: string,
      dispatchAttempt?: number,
    ) => {
      terminals.push({ turnId, status, ...(errorCode ? { errorCode } : {}), ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) });
    },
    emittedTurnTerminals: new TurnTerminalDeduper(),
    log: (msg: string) => { logs.push(msg); },
    markPromptReady: vi.fn(() => { redrives++; }),
    hasStructuredLifecycleBlock: () => false,
  };

  for (const name of [
    'clearSubmittedClaudeTurnIf',
    'hasSubmittedUnstartedClaudeHead',
    'openClaudeLifecycleTurn',
    'claudeOpenTurnKey',
    'stopClaudeOpenTurnWatchdogTimers',
    'disarmClaudeOpenTurnWatchdog',
    'disarmProvisionalExitWatch',
    'noteBridgeTurnCloseWaitExpired',
    'noteClaudeOpenTurnUserStop',
    'captureClaudeOpenTurnObservation',
    'openClaudeTurnHasExplicitFinalSend',
    'fireClaudeRedriveEdge',
    'settleDurableClaudeTurnAmbiguous',
    'maybeHoldOpenClaudeTurn',
    'reconcileClaudeOpenTurnWatchdogAfterIngest',
    'updateProvisionalExitWatch',
    'bridgeHeadTurnAwaitingTerminal',
    'emitReadyTurns',
  ]) {
    scope[name] = loadWorkerFunction(name, scope);
  }

  const ingestNow = () => {
    const drained = drainTranscript(jsonlPath, offset);
    offset = drained.newOffset;
    queue.ingest(drained.events, jsonlPath);
    (scope.updateProvisionalExitWatch as () => void)();
    try {
      (scope.emitReadyTurns as (opts?: unknown) => void)({ explicitTerminalOnly: true });
    } finally {
      (scope.reconcileClaudeOpenTurnWatchdogAfterIngest as () => void)();
    }
  };
  scope.bridgeIngest = ingestNow;

  return {
    dir,
    jsonlPath,
    queue,
    watchdog,
    scope,
    sentMessages,
    terminals,
    released,
    logs,
    redrives: () => redrives,
    setCliAlive: (v: boolean) => { cliAlive = v; },
    ingestNow,
    hold: (source = 'herdr-done') =>
      (scope.maybeHoldOpenClaudeTurn as (s: string, be: unknown, cb: (t: { turnId: string }, src: string, action: string) => void) => boolean)(
        source,
        backend,
        (t, src, action) => { released.push({ turnId: t.turnId, source: src, action }); },
      ),
    awaitingTerminal: (o) => (scope.bridgeHeadTurnAwaitingTerminal as (opts?: { startedOnly?: boolean }) => boolean)(o),
    expireWait: () => (scope.noteBridgeTurnCloseWaitExpired as () => void)(),
    reconcile: () => (scope.reconcileClaudeOpenTurnWatchdogAfterIngest as () => void)(),
    updateProvisional: () => (scope.updateProvisionalExitWatch as () => void)(),
    disarm: () => {
      (scope.disarmClaudeOpenTurnWatchdog as () => void)();
      (scope.disarmProvisionalExitWatch as () => void)();
    },
    cleanup: () => {
      (scope.disarmClaudeOpenTurnWatchdog as () => void)();
      (scope.disarmProvisionalExitWatch as () => void)();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Claude Code Stop hook block continuation (#4034)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reproduces #4034 timeline: holds turn across Stop hook block and forwards only the rewritten final answer', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
    try {
      const prompt = '请总结今天的变更';
      const draft = '草稿（违反用户 Stop 钩子规则）'.repeat(60);
      const rewritten = '重写后的最终合规答复';

      h.queue.mark('trg_4034', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkApiRequest('2026-11-30T04:37:00.600Z', 'req-1'),
      ]);
      h.ingestNow();

      // T+0.0s (04:37:10.669): assistant emits draft with stop_reason=end_turn
      appendJsonl(h.jsonlPath, [
        mkAssistant('a1', 'u1', draft, '2026-11-30T04:37:10.669Z', 'end_turn'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

      // T+0.2s (04:37:10.846): Stop hook rejects draft and writes Stop hook feedback
      vi.advanceTimersByTime(200);
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb1', 'a1', '请改写，去掉违规内容', '2026-11-30T04:37:10.846Z'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('idle');

      // T+6.2s (04:37:16.905): stop_hook_summary + new api-request at T+6.25s
      vi.advanceTimersByTime(6_000);
      appendJsonl(h.jsonlPath, [
        mkStopHookSummary('s1', 'fb1', '2026-11-30T04:37:16.905Z', {
          hookErrors: ['请改写，去掉违规内容'],
          preventedContinuation: false,
        }),
        mkApiRequest('2026-11-30T04:37:16.926Z', 'req-2'),
      ]);
      h.ingestNow();

      // T+6.4s..T+15.0s: past the 6s marker safety window; Herdr also fires done
      vi.advanceTimersByTime(2_000);
      expect(h.hold('herdr-done')).toBe(true);
      vi.advanceTimersByTime(6_000);

      // Must NOT have prematurely forwarded draft or released trg_4034 authority
      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.terminals).toEqual([]);
      expect(h.redrives()).toBe(0);

      // T+15.8s (04:37:26.482): model produces rewritten final answer + clean stop + turn_duration
      appendJsonl(h.jsonlPath, [
        mkAssistant('a2', 's1', rewritten, '2026-11-30T04:37:26.482Z', 'end_turn'),
        mkStopHookSummary('s2', 'a2', '2026-11-30T04:37:26.800Z', {
          hookErrors: [],
          preventedContinuation: false,
        }),
        mkTurnDuration('td1', 's2', '2026-11-30T04:37:26.900Z'),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({
        type: 'final_output',
        turnId: 'trg_4034',
        content: rewritten,
        lastUuid: 'a2',
      });
      expect(h.terminals).toEqual([
        { turnId: 'trg_4034', status: 'completed' },
      ]);
      expect(h.logs.some(line => line.includes('local-typed'))).toBe(false);
      expect(h.queue.peek()).toEqual([]);
      expect(h.redrives()).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('cancels the 6s marker safety release if Stop hook feedback + summary + api-request flush just before safety fires', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
    try {
      const prompt = '延迟落盘复现';
      h.queue.mark('trg_late_flush', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', '被打回的旧稿', '2026-11-30T04:37:10.669Z', 'end_turn'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

      // Stop hook records flush to disk right before the 6s timer fires (no intermediate poll)
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb1', 'a1', '请改写', '2026-11-30T04:37:10.846Z'),
        mkStopHookSummary('s1', 'fb1', '2026-11-30T04:37:16.905Z', {
          hookErrors: ['请改写'],
          preventedContinuation: false,
        }),
        mkApiRequest('2026-11-30T04:37:16.926Z', 'req-2'),
      ]);
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);

      // markerSafetyRelease ran bridgeIngest(), saw Stop hook continuation, and stood down!
      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.terminals).toEqual([]);
      expect(h.redrives()).toBe(0);
      expect(h.queue.peek()[0]?.turnId).toBe('trg_late_flush');
      expect(h.queue.peek()[0]?.terminalObserved).toBe(false);

      // Rewritten final arrives 9s later
      vi.advanceTimersByTime(9_000);
      appendJsonl(h.jsonlPath, [
        mkAssistant('a2', 's1', '最终重写版', '2026-11-30T04:37:26.482Z', 'end_turn'),
        mkTurnDuration('td1', 'a2', '2026-11-30T04:37:26.600Z'),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ turnId: 'trg_late_flush', content: '最终重写版', lastUuid: 'a2' });
      expect(h.terminals).toEqual([{ turnId: 'trg_late_flush', status: 'completed' }]);
      expect(h.logs.some(line => line.includes('local-typed'))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('handles multiple consecutive Stop hook blocks and mid-rewrite tool calls, forwarding only the final rewrite', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
    try {
      const prompt = '多轮打回测试';
      h.queue.mark('om_multi_block', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', '第一版草稿（被打回）', '2026-11-30T04:37:05.000Z', 'end_turn'),
      ]);
      h.ingestNow();

      // Round 1 block
      vi.advanceTimersByTime(500);
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb1', 'a1', '第一轮规则未满足', '2026-11-30T04:37:05.500Z'),
        mkStopHookSummary('s1', 'fb1', '2026-11-30T04:37:07.000Z', { hookErrors: ['第一轮规则未满足'], preventedContinuation: false }),
        mkApiRequest('2026-11-30T04:37:07.100Z', 'req-2'),
      ]);
      h.ingestNow();
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 2_000);
      expect(h.terminals).toEqual([]);

      // Round 2 draft -> blocked again!
      appendJsonl(h.jsonlPath, [
        mkAssistant('a2', 's1', '第二版草稿（再次被打回）', '2026-11-30T04:37:15.000Z', 'end_turn'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

      vi.advanceTimersByTime(300);
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb2', 'a2', '第二轮请先跑校验命令再重写', '2026-11-30T04:37:15.300Z'),
        mkStopHookSummary('s2', 'fb2', '2026-11-30T04:37:16.000Z', { hookErrors: ['第二轮请先跑校验命令再重写'], preventedContinuation: false }),
        mkApiRequest('2026-11-30T04:37:16.100Z', 'req-3'),
      ]);
      h.ingestNow();

      // Round 3 uses a tool before writing the final answer
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 1_000);
      appendJsonl(h.jsonlPath, [
        mkAssistantToolUse('a3_tool', 's2', 'tu_1', 'Bash', '2026-11-30T04:37:23.000Z'),
        mkToolResult('tr_1', 'a3_tool', 'tu_1', '2026-11-30T04:37:24.000Z'),
        mkApiRequest('2026-11-30T04:37:24.100Z', 'req-4'),
        mkAssistant('a3', 'tr_1', '第三版最终定稿', '2026-11-30T04:37:28.000Z', 'end_turn'),
        mkStopHookSummary('s3', 'a3', '2026-11-30T04:37:28.200Z', { hookErrors: [], preventedContinuation: false }),
        mkTurnDuration('td1', 's3', '2026-11-30T04:37:28.300Z'),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({
        turnId: 'om_multi_block',
        content: '第三版最终定稿',
        lastUuid: 'a3',
      });
      expect(h.terminals).toEqual([{ turnId: 'om_multi_block', status: 'completed' }]);
      expect(h.logs.some(line => line.includes('local-typed'))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('settles normally when preventedContinuation: true halts continuation (including after an earlier blocking Stop hook)', () => {
    // Sub-case A: Hook 1 blocked, Hook 2 returned continue: false -> turn_duration settles immediately
    {
      const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
      try {
        const prompt = 'hook2 阻止继续';
        h.queue.mark('om_prevent_a', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
        appendJsonl(h.jsonlPath, [
          mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
          mkAssistant('a1', 'u1', '唯一答复正文', '2026-11-30T04:37:05.000Z', 'end_turn'),
          mkStopHookFeedback('fb1', 'a1', 'hook 1 block', '2026-11-30T04:37:05.200Z'),
        ]);
        h.ingestNow();
        expect(h.queue.peek()[0]?.terminalObserved).toBe(false);

        appendJsonl(h.jsonlPath, [
          {
            type: 'attachment',
            uuid: 'att_stop',
            parentUuid: 'fb1',
            timestamp: '2026-11-30T04:37:05.400Z',
            attachment: { type: 'hook_stopped_continuation', hookEvent: 'Stop', hookName: 'Stop', message: 'stop now' },
          },
          mkStopHookSummary('s1', 'att_stop', '2026-11-30T04:37:05.500Z', {
            hookErrors: ['hook 1 block'],
            preventedContinuation: true,
            stopReason: 'stop now',
          }),
          mkTurnDuration('td1', 's1', '2026-11-30T04:37:05.600Z'),
        ]);
        h.ingestNow();

        const finals = h.sentMessages.filter(m => m.type === 'final_output');
        expect(finals).toHaveLength(1);
        expect(finals[0]).toMatchObject({ turnId: 'om_prevent_a', content: '唯一答复正文', lastUuid: 'a1' });
        expect(h.terminals).toEqual([{ turnId: 'om_prevent_a', status: 'completed' }]);
      } finally {
        h.cleanup();
      }
    }

    // Sub-case B: Hook 1 blocked, Hook 2 set preventedContinuation: true, NO turn_duration -> settles via 6s safety (never hangs 120s)
    {
      const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
      try {
        const prompt = 'prevented without duration';
        h.queue.mark('om_prevent_b', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
        appendJsonl(h.jsonlPath, [
          mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
          mkAssistant('a1', 'u1', '截断前答复', '2026-11-30T04:37:05.000Z', 'end_turn'),
          mkStopHookFeedback('fb1', 'a1', 'hook 1 block', '2026-11-30T04:37:05.200Z'),
          mkStopHookSummary('s1', 'fb1', '2026-11-30T04:37:05.500Z', {
            hookErrors: ['hook 1 block'],
            preventedContinuation: true,
            stopReason: 'halted by hook 2',
          }),
        ]);
        h.ingestNow();
        expect(h.queue.peek()[0]?.terminalObserved).toBe(true);
        expect(h.queue.peek()[0]?.awaitingDurationMarker).toBe(true);
        expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

        vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
        expect(h.sentMessages.filter(m => m.type === 'final_output')).toHaveLength(1);
        expect(h.terminals).toEqual([{ turnId: 'om_prevent_b', status: 'completed' }]);
      } finally {
        h.cleanup();
      }
    }
  });

  it('does NOT falsely reopen on non-blocking Stop hook errors (both pre- and post-failedHookErrorIndexes builds)', () => {
    // 2.1.318 shape: hook_non_blocking_error + hookErrors without failedHookErrorIndexes
    {
      const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
      try {
        const prompt = 'non blocking 21318';
        h.queue.mark('om_nb_old', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
        appendJsonl(h.jsonlPath, [
          mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
          mkAssistant('a1', 'u1', '正常答复', '2026-11-30T04:37:05.000Z', 'end_turn'),
          {
            type: 'attachment',
            uuid: 'att_nb',
            parentUuid: 'a1',
            timestamp: '2026-11-30T04:37:05.100Z',
            attachment: { type: 'hook_non_blocking_error', hookEvent: 'Stop', hookName: 'Stop' },
          },
          mkStopHookSummary('s1', 'att_nb', '2026-11-30T04:37:05.200Z', {
            hookErrors: ['custom non-blocking stderr'],
            preventedContinuation: false,
          }),
        ]);
        h.ingestNow();

        // Must stay awaitingDurationMarker (NOT reopened into 120s in_flight_model!)
        expect(h.queue.peek()[0]?.terminalObserved).toBe(true);
        expect(h.queue.peek()[0]?.awaitingDurationMarker).toBe(true);
        expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

        vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
        expect(h.terminals).toEqual([{ turnId: 'om_nb_old', status: 'completed' }]);
      } finally {
        h.cleanup();
      }
    }

    // 2.1.332 shape: failedHookErrorIndexes distinguishes non-blocking [0] from blocking [1]
    {
      const nonBlockingOnly = mkStopHookSummary('s_nb', 'a1', '2026-11-30T04:37:05.200Z', {
        hookErrors: ['custom stderr'],
        failedHookErrorIndexes: [0],
        preventedContinuation: false,
      });
      const mixedBlocking = mkStopHookSummary('s_mix', 'a1', '2026-11-30T04:37:05.200Z', {
        hookErrors: ['custom stderr', '请改写'],
        failedHookErrorIndexes: [0],
        preventedContinuation: false,
      });
      expect(isClaudeStopHookBlockingSummary(nonBlockingOnly)).toBe(false);
      expect(isClaudeStopHookBlockingSummary(mixedBlocking)).toBe(true);
    }
  });

  it('reopens on attachment-only Stop hook continuation (hook_blocking_error / Stop hook_additional_context) and excludes draft from trailingAssistantText', () => {
    for (const attachment of [
      { type: 'hook_blocking_error', hookEvent: 'Stop', hookName: 'Stop', blockingError: { blockingError: 'rewrite please' } },
      { type: 'hook_additional_context', hookEvent: 'Stop', hookName: 'Stop', content: ['Add verification notes and rewrite'] },
    ]) {
      const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
      try {
        const prompt = `attachment stop ${attachment.type}`;
        h.queue.mark('om_att', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
        appendJsonl(h.jsonlPath, [
          mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
          mkAssistant('a1', 'u1', 'Draft before attachment block', '2026-11-30T04:37:05.000Z', 'end_turn'),
        ]);
        h.ingestNow();

        appendJsonl(h.jsonlPath, [
          {
            type: 'attachment',
            uuid: 'att_block',
            parentUuid: 'a1',
            timestamp: '2026-11-30T04:37:05.200Z',
            attachment,
          },
        ]);
        h.ingestNow();
        expect(isClaudeStopHookContinuationAttachment({
          type: 'attachment',
          attachment,
        })).toBe(true);
        expect(h.queue.peek()[0]?.terminalObserved).toBe(false);
        expect(h.queue.peek()[0]?.awaitingDurationMarker).toBe(false);

        vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 2_000);
        expect(h.terminals).toEqual([]);

        appendJsonl(h.jsonlPath, [
          mkAssistant('a2', 'att_block', 'Rewritten after attachment block', '2026-11-30T04:37:15.000Z', 'end_turn'),
          mkTurnDuration('td1', 'a2', '2026-11-30T04:37:15.200Z'),
        ]);
        h.ingestNow();

        const finals = h.sentMessages.filter(m => m.type === 'final_output');
        expect(finals).toHaveLength(1);
        expect(finals[0]).toMatchObject({
          turnId: 'om_att',
          content: 'Rewritten after attachment block',
          lastUuid: 'a2',
        });
      } finally {
        h.cleanup();
      }
    }
  });

  it('reopens provisional terminal on same-turn main-thread api-request even without Stop hook feedback, but not after turn_duration', () => {
    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    q.mark('om_api_only', makeFingerprint('api fallback'), Date.parse('2026-11-30T04:37:00.000Z'), 'api fallback');
    q.ingest([
      mkUser('u1', 'api fallback', '2026-11-30T04:37:00.500Z'),
      mkAssistant('a1', 'u1', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
    ]);
    expect(q.peek()[0]?.awaitingDurationMarker).toBe(true);

    // Same-turn api-request arrives before turn_duration -> reopens
    q.ingest([mkApiRequest('2026-11-30T04:37:06.000Z', 'req-2')]);
    expect(q.peek()[0]?.terminalObserved).toBe(false);
    expect(q.peek()[0]?.awaitingDurationMarker).toBe(false);
    expect(q.getOpenTurnEvidence(q.peek()[0]!).apiRequestInFlight).toBe(true);

    // Rewritten answer + turn_duration close it permanently
    q.ingest([
      mkAssistant('a2', 'a1', 'rewritten', '2026-11-30T04:37:12.000Z', 'end_turn'),
      mkTurnDuration('td1', 'a2', '2026-11-30T04:37:12.200Z'),
    ]);
    expect(q.peek()[0]?.closedByDurationMarker).toBe(true);

    // An api-request AFTER turn_duration must NEVER reopen a closed turn
    q.ingest([mkApiRequest('2026-11-30T04:37:13.000Z', 'req-3')]);
    expect(q.peek()[0]?.closedByDurationMarker).toBe(true);
    expect(q.peek()[0]?.terminalObserved).toBe(true);
  });

  it('protects the first turn of a fresh session (durationMarkerSeen=false) by disarming provisionalExitTimer and not poisoning durationMarkerWaitExpired', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: false });
    try {
      const prompt = '首轮打回测试';
      h.queue.mark('om_first_turn', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', '首轮被打回草稿', '2026-11-30T04:37:05.000Z', 'end_turn'),
      ]);
      h.ingestNow();
      expect(h.scope.provisionalExitTimer).not.toBeNull();

      // Stop hook feedback arrives within 200ms -> reopens turn so provisionalExitTimer
      // becomes a safe no-op and never poisons durationMarkerWaitExpired
      vi.advanceTimersByTime(200);
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb1', 'a1', '请重写', '2026-11-30T04:37:05.200Z'),
      ]);
      h.ingestNow();
      expect(h.queue.isFreshHeadAwaitingMarker(h.queue.peek()[0]!)).toBe(false);

      // Even if a Herdr idle settle expires and provisionalExitTimer elapses while
      // the rewrite runs, nothing is emitted and durationMarkerWaitExpired stays false
      expect(h.awaitingTerminal()).toBe(true);
      h.expireWait();
      vi.advanceTimersByTime(PROVISIONAL_EXIT_WATCH_MS + 5_000);
      expect(h.scope.provisionalExitTimer).toBeNull();
      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.terminals).toEqual([]);

      // Rewritten final + turn_duration arrive
      appendJsonl(h.jsonlPath, [
        mkAssistant('a2', 'fb1', '首轮重写终稿', '2026-11-30T04:37:15.000Z', 'end_turn'),
        mkTurnDuration('td1', 'a2', '2026-11-30T04:37:15.100Z'),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ turnId: 'om_first_turn', content: '首轮重写终稿', lastUuid: 'a2' });
      expect(h.terminals).toEqual([{ turnId: 'om_first_turn', status: 'completed' }]);
    } finally {
      h.cleanup();
    }
  });

  it('keeps durable turns (dispatchAttempt) open across Stop hook block without settling ambiguous', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
    try {
      const prompt = 'durable stop hook';
      h.queue.mark('om_dur_4034', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt, 2);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', 'durable draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

      vi.advanceTimersByTime(200);
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb1', 'a1', 'rewrite durable', '2026-11-30T04:37:05.200Z'),
        mkApiRequest('2026-11-30T04:37:05.300Z', 'req-2'),
      ]);
      h.ingestNow();

      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 3_000);
      expect(h.terminals).toEqual([]);

      appendJsonl(h.jsonlPath, [
        mkAssistant('a2', 'fb1', 'durable final rewrite', '2026-11-30T04:37:15.000Z', 'end_turn'),
        mkTurnDuration('td1', 'a2', '2026-11-30T04:37:15.100Z'),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({
        turnId: 'om_dur_4034',
        dispatchAttempt: 2,
        content: 'durable final rewrite',
      });
      expect(h.terminals).toEqual([{ turnId: 'om_dur_4034', status: 'completed', dispatchAttempt: 2 }]);
    } finally {
      h.cleanup();
    }
  });

  it('restores a previously held Herdr/idle watchdog from awaiting-marker-redrive back to holding on Stop hook reopen', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true, inflightQuietMs: 12_000 });
    try {
      const prompt = 'held watchdog restore';
      h.queue.mark('om_held_restore', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkApiRequest('2026-11-30T04:37:00.600Z', 'req-1'),
      ]);
      h.ingestNow();

      // Herdr done held before a1
      expect(h.hold('herdr-done')).toBe(true);
      expect(h.watchdog.getPhase()).toBe('holding');

      // a1 moves watchdog to awaiting-marker-redrive (preserving savedSource = herdr-done)
      appendJsonl(h.jsonlPath, [
        mkAssistant('a1', 'u1', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');
      expect(h.watchdog.savedEvidenceSource()).toBe('herdr-done');

      // Stop hook feedback reopens turn -> restores 'holding' and cancels 6s marker safety timer!
      appendJsonl(h.jsonlPath, [
        mkStopHookFeedback('fb1', 'a1', 'please rewrite', '2026-11-30T04:37:05.200Z'),
      ]);
      h.ingestNow();
      expect(h.watchdog.getPhase()).toBe('holding');
      expect(h.watchdog.savedEvidenceSource()).toBe('herdr-done');

      // Past 6s marker safety (still inside 12s inflightQuietMs): must NOT release!
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 1_000);
      expect(h.released).toEqual([]);
      expect(h.terminals).toEqual([]);

      // If CLI dies during rewrite, restored bounded watchdog still releases cleanly with preserved source!
      h.setCliAlive(false);
      vi.advanceTimersByTime(CLAUDE_OPEN_TURN_POLL_MS);
      expect(h.released).toEqual([{ turnId: 'om_held_restore', source: 'herdr-done', action: 'release-dead' }]);
    } finally {
      h.cleanup();
    }
  });

  it('does not leak the rejected draft when the post-Stop-hook rewrite is interrupted or hits an API error', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
    try {
      const prompt = 'rewrite interrupted';
      h.queue.mark('om_interrupt', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', 'draft that must not leak', '2026-11-30T04:37:05.000Z', 'end_turn'),
        mkStopHookFeedback('fb1', 'a1', 'rewrite', '2026-11-30T04:37:05.200Z'),
        mkApiRequest('2026-11-30T04:37:05.300Z', 'req-2'),
        {
          type: 'user',
          uuid: 'int_1',
          parentUuid: 'fb1',
          timestamp: '2026-11-30T04:37:08.000Z',
          interruptedMessageId: 'a1',
          message: { role: 'user', content: '[Request interrupted by user]' },
        },
      ]);
      h.ingestNow();

      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.terminals).toEqual([{ turnId: 'om_interrupt', status: 'cancelled', errorCode: 'user_interrupted' }]);
    } finally {
      h.cleanup();
    }
  });

  it('keeps normal turns zero-delay and still binds human prompts that literally start with "Stop hook feedback:"', () => {
    const humanPrompt = 'Stop hook feedback: why did my hook fire?';
    const humanUserEv = mkUser('u_human', humanPrompt, '2026-11-30T04:37:00.500Z');
    expect(isClaudeStopHookFeedbackEvent(humanUserEv)).toBe(false);

    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    q.mark('om_human_literal', makeFingerprint(humanPrompt), Date.parse('2026-11-30T04:37:00.000Z'), humanPrompt);
    q.ingest([
      humanUserEv,
      mkAssistant('a1', 'u_human', 'Because your hook exited 2.', '2026-11-30T04:37:02.000Z', 'end_turn'),
      mkStopHookSummary('s1', 'a1', '2026-11-30T04:37:02.100Z', { hookErrors: [], preventedContinuation: false }),
      mkTurnDuration('td1', 's1', '2026-11-30T04:37:02.200Z'),
    ]);

    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready).toHaveLength(1);
    expect(ready[0]?.isLocal).toBeFalsy();
    expect(ready[0]).toMatchObject({
      turnId: 'om_human_literal',
      assistantUuids: ['a1'],
      terminalOutcome: { status: 'completed' },
    });
  });

  it('keeps BackgroundTaskTracker, ClaudeTranscriptTurnEnd, claudeInterruptedWork, and BackgroundTurnAuthorityHold consistent across Stop hook block', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-stop-trackers-'));
    try {
      const jsonl = join(dir, 't.jsonl');
      const t0 = Date.parse('2026-11-30T04:37:00.000Z');
      const u1 = mkUser('u1', 'launch and answer', '2026-11-30T04:37:00.000Z');
      const bgLaunch: TranscriptEvent = {
        type: 'user',
        uuid: 'tr_bg',
        parentUuid: 'a0',
        timestamp: '2026-11-30T04:37:02.000Z',
        toolUseResult: { backgroundTaskId: 'bg-1' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: 'launched' }] },
      };
      const a1 = mkAssistant('a1', 'tr_bg', 'draft', '2026-11-30T04:37:10.669Z', 'end_turn');
      const fb1 = mkStopHookFeedback('fb1', 'a1', 'rewrite', '2026-11-30T04:37:10.846Z');
      const s1 = mkStopHookSummary('s1', 'fb1', '2026-11-30T04:37:16.905Z', {
        hookErrors: ['rewrite'],
        failedHookErrorIndexes: [],
        preventedContinuation: false,
      });
      const req2 = mkApiRequest('2026-11-30T04:37:16.926Z', 'req-2');
      const a2 = mkAssistant('a2', 's1', 'rewritten', '2026-11-30T04:37:26.482Z', 'end_turn');
      const td1 = mkTurnDuration('td1', 'a2', '2026-11-30T04:37:26.600Z');

      // 1. BackgroundTaskTracker: mainTurnOpen stays true during Stop hook rewrite (backgroundWait === 0)
      const bg = new BackgroundTaskTracker();
      for (const ev of [u1, bgLaunch, a1]) bg.observe(ev);
      expect(bg.backgroundWait(t0 + 11_000)).toBe(1);
      bg.observe(fb1);
      expect(bg.backgroundWait(t0 + 12_000)).toBe(0);
      bg.observe(s1);
      bg.observe(req2);
      expect(bg.backgroundWait(t0 + 17_000)).toBe(0);
      bg.observe(a2);
      bg.observe(td1);
      expect(bg.backgroundWait(t0 + 27_000)).toBe(1);

      // 2. ClaudeTranscriptTurnEnd + claudeTranscriptLatestTurnState
      const turnEnd = new ClaudeTranscriptTurnEnd();
      turnEnd.observe([u1, a1], t0 + 10_669);
      expect(turnEnd.endedForMs(t0 + 10_700)).toBe(31);
      turnEnd.observe([fb1], t0 + 10_846);
      expect(turnEnd.endedForMs(t0 + 15_000)).toBeUndefined();
      turnEnd.observe([s1, req2], t0 + 16_926);
      expect(turnEnd.endedForMs(t0 + 20_000)).toBeUndefined();
      turnEnd.observe([a2, td1], t0 + 26_600);
      expect(turnEnd.endedForMs(t0 + 26_700)).toBe(100);

      writeFileSync(jsonl, [u1, a1, fb1, s1, req2].map(ev => `${JSON.stringify(ev)}\n`).join(''));
      expect(claudeTranscriptLatestTurnState(jsonl)).toBe('open');
      appendJsonl(jsonl, [a2, td1]);
      expect(claudeTranscriptLatestTurnState(jsonl)).toBe('closed');

      // 3. claudeInterruptedWork detects an interrupted mid-rewrite turn, and NOT a preventedContinuation stop
      expect(claudeInterruptedWork([u1, a1, fb1, s1, req2], t0 + 20_000).turnOpen).toBe(true);
      const stopped = mkStopHookSummary('s_stop', 'fb1', '2026-11-30T04:37:12.000Z', {
        hookErrors: ['rewrite'],
        preventedContinuation: true,
      });
      expect(isClaudeStopHookStoppedContinuationEvent(stopped)).toBe(true);
      expect(claudeInterruptedWork([u1, a1, fb1, stopped], t0 + 20_000).turnOpen).toBe(false);

      // 4. BackgroundTurnAuthorityHold clears provisional foreground end during Stop hook continuation
      const hold = new BackgroundTurnAuthorityHold();
      const pairer = new LegacyAgentAckPairer();
      hold.onForegroundTurnStarted({
        turnId: 'om_bg',
        caller: { senderType: 'user', requestUserOpenId: 'ou_1', requestLarkAppId: 'app_1' },
      });
      applyClaudeTranscriptEventToAuthorityHold(hold, a1, pairer, t0 + 10_669);
      expect(hold.isForegroundProvisionalEndObserved()).toBe(true);
      applyClaudeTranscriptEventToAuthorityHold(hold, fb1, pairer, t0 + 10_846);
      expect(hold.isForegroundProvisionalEndObserved()).toBe(false);
      applyClaudeTranscriptEventToAuthorityHold(hold, stopped, pairer, t0 + 12_000);
      expect(hold.isForegroundProvisionalEndObserved()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Finding 1A/1B: trailingAssistantText never leaks a Stop-hook-rejected draft when continuation yields no text, and never concatenates draft across api-request-only reopen', () => {
    const u1 = mkUser('u1', 'write reply', '2026-11-30T04:37:00.000Z');
    const a1 = mkAssistant('a1', 'u1', 'REJECTED DRAFT', '2026-11-30T04:37:05.000Z', 'end_turn');
    const fb1 = mkStopHookFeedback('fb1', 'a1', 'must rewrite', '2026-11-30T04:37:05.200Z');
    const req2 = mkApiRequest('2026-11-30T04:37:06.000Z', 'req-2');
    const a2 = mkAssistant('a2', 'a1', 'REWRITTEN FINAL', '2026-11-30T04:37:12.000Z', 'end_turn');
    const u2 = mkUser('u2', 'follow up question', '2026-11-30T04:37:20.000Z');
    const td1 = mkTurnDuration('td1', 'fb1', '2026-11-30T04:37:15.000Z');

    // 1A: Rejected draft followed by Stop hook feedback + no rewrite text (CLI exit / timeout / follow-up / empty duration) -> ''
    expect(trailingAssistantText([u1, a1, fb1], ['a1'])).toBe('');
    expect(trailingAssistantText([u1, a1, fb1, u2], ['a1'])).toBe('');
    expect(trailingAssistantText([u1, a1, fb1, td1], ['a1'])).toBe('');
    expect(trailingAssistantText([u1, a1, req2], ['a1'])).toBe('');

    // 1A control: Hook 2 preventedContinuation: true halts continuation -> preserves a1
    const halted = mkStopHookSummary('s_halt', 'fb1', '2026-11-30T04:37:05.500Z', {
      hookErrors: ['must rewrite'],
      preventedContinuation: true,
    });
    expect(trailingAssistantText([u1, a1, fb1, halted, td1], ['a1'])).toBe('REJECTED DRAFT');

    // 1A control: Next turn's api-request after turn_duration or <task-notification> does not suppress a1
    expect(trailingAssistantText([u1, a1, td1, req2], ['a1'])).toBe('REJECTED DRAFT');
    const bgNotice: TranscriptEvent = {
      type: 'user',
      uuid: 'tn1',
      parentUuid: 'a1',
      timestamp: '2026-11-30T04:37:05.500Z',
      message: { role: 'user', content: '<task-notification><task-id>t1</task-id><status>completed</status></task-notification>' },
    };
    expect(trailingAssistantText([u1, a1, bgNotice, req2], ['a1'])).toBe('REJECTED DRAFT');

    // 1B: api-request-only reopen without Stop hook feedback/summary returns ONLY a2 (never concatenates a1 + a2)
    expect(trailingAssistantText([u1, a1, req2, a2], ['a1', 'a2'])).toBe('REWRITTEN FINAL');

    // 1B control: pause_turn continuation across api-request still joins both parts of the same answer
    const aPause = mkAssistant('a_pause', 'u1', 'Part one.', '2026-11-30T04:37:05.000Z', 'pause_turn');
    const aCont = mkAssistant('a_cont', 'a_pause', 'Part two.', '2026-11-30T04:37:07.000Z', 'end_turn');
    expect(trailingAssistantText([u1, aPause, req2, aCont], ['a_pause', 'a_cont'])).toBe('Part one.\n\nPart two.');
  });

  it('Finding 3: pre-2.1.332 stop_hook_summary with hookErrors alone (no failedHookErrorIndexes, no Stop hook feedback) stays fail-closed', () => {
    const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
    try {
      const prompt = 'pre-21332 raw stderr';
      h.queue.mark('om_raw_stderr', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', 'Final answer', '2026-11-30T04:37:05.000Z', 'end_turn'),
        // No hook_non_blocking_error attachment and no failedHookErrorIndexes
        mkStopHookSummary('s1', 'a1', '2026-11-30T04:37:05.200Z', {
          hookErrors: ['sh: 1: my-hook: not found'],
          preventedContinuation: false,
        }),
      ]);
      h.ingestNow();

      // Must NOT falsely reopen into 120s in_flight_model!
      expect(h.queue.peek()[0]?.terminalObserved).toBe(true);
      expect(h.queue.peek()[0]?.awaitingDurationMarker).toBe(true);
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
      expect(h.terminals).toEqual([{ turnId: 'om_raw_stderr', status: 'completed' }]);
    } finally {
      h.cleanup();
    }
  });

  it('Finding 4: restoring a held program-status edge across Stop hook reopen + streaming chunk keeps holding (and releases immediately if CLI died)', () => {
    // Sub-case A: program-status edge held before a1 -> fb1 + streaming stop_reason:null arrive in same batch -> restores 'holding' via forceHold
    {
      const h = createWorkerStopHookHarness({ durationMarkerSeen: true, inflightQuietMs: 12_000, bareQuietMs: 4_000 });
      try {
        const prompt = 'program status restore';
        h.queue.mark('om_ps_restore', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
        appendJsonl(h.jsonlPath, [
          mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
          mkApiRequest('2026-11-30T04:37:00.600Z', 'req-1'),
        ]);
        h.ingestNow();

        expect(h.hold('program-status')).toBe(true);
        appendJsonl(h.jsonlPath, [
          mkAssistant('a1', 'u1', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
        ]);
        h.ingestNow();
        expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

        // Reopen + intermediate stop_reason:null text chunk in same batch (clears awaitingPostToolAssistant while apiRequestInFlight=false)
        appendJsonl(h.jsonlPath, [
          mkStopHookFeedback('fb1', 'a1', 'rewrite', '2026-11-30T04:37:05.200Z'),
          mkAssistant('a2_part', 'fb1', 'Rewriting...', '2026-11-30T04:37:06.000Z', null),
        ]);
        h.ingestNow();
        expect(h.watchdog.getPhase()).toBe('holding');
        expect(h.watchdog.savedEvidenceSource()).toBe('program-status');

        // Bounded release still fires if the rewrite stalls instead of stranding
        vi.advanceTimersByTime(5_000);
        expect(h.released).toEqual([{ turnId: 'om_ps_restore', source: 'program-status', action: 'release-timeout' }]);
      } finally {
        h.cleanup();
      }
    }

    // Sub-case B: CLI already dead when reopen lands -> releases held edge immediately with 'release-dead'
    {
      const h = createWorkerStopHookHarness({ durationMarkerSeen: true });
      try {
        const prompt = 'dead on reopen';
        h.queue.mark('om_dead_reopen', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
        appendJsonl(h.jsonlPath, [
          mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
          mkApiRequest('2026-11-30T04:37:00.600Z', 'req-1'),
        ]);
        h.ingestNow();
        expect(h.hold('herdr-done')).toBe(true);

        appendJsonl(h.jsonlPath, [
          mkAssistant('a1', 'u1', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
        ]);
        h.ingestNow();
        expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');

        h.setCliAlive(false);
        appendJsonl(h.jsonlPath, [
          mkStopHookFeedback('fb1', 'a1', 'rewrite', '2026-11-30T04:37:05.200Z'),
        ]);
        h.ingestNow();
        expect(h.watchdog.isActive()).toBe(false);
        expect(h.released).toEqual([{ turnId: 'om_dead_reopen', source: 'herdr-done', action: 'release-dead' }]);
      } finally {
        h.cleanup();
      }
    }
  });

  it('holds a sticky reopened turn across visible null chunks and emits only the rewritten final', () => {
    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    const prompt = 'sticky reopened idle drain';
    q.mark('om_sticky_reopened', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt);
    const opening = [
      mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
      mkAssistant('a1', 'u1', 'rejected draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
      mkStopHookFeedback('fb1', 'a1', 'rewrite', '2026-11-30T04:37:05.200Z'),
      mkStopHookSummary('s1', 'fb1', '2026-11-30T04:37:05.300Z', {
        hookErrors: ['rewrite'], failedHookErrorIndexes: [], preventedContinuation: false,
      }),
      mkAssistant('a_part', 's1', 'unfinished rewrite chunk', '2026-11-30T04:37:05.400Z', null),
    ];
    q.ingest(opening);

    const head = q.peek()[0]!;
    expect(head.stopHookReopened).toBe(true);
    expect(head.terminalObserved).toBe(false);
    expect(q.isStopHookReopenedOpen(head)).toBe(true);
    expect(q.drainEmittable()).toEqual([]);
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);

    const ending = [
      mkAssistantToolUse('a_tool', 'a_part', 'tu_rewrite', 'Bash', '2026-11-30T04:37:06.000Z'),
      mkToolResult('tr_rewrite', 'a_tool', 'tu_rewrite', '2026-11-30T04:37:06.100Z'),
      mkApiRequest('2026-11-30T04:37:06.200Z', 'req-final'),
      mkAssistant('a_final', 'tr_rewrite', 'rewritten final only', '2026-11-30T04:37:07.000Z', 'end_turn'),
      mkTurnDuration('td_final', 'a_final', '2026-11-30T04:37:07.100Z'),
    ];
    q.ingest(ending);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({
      turnId: 'om_sticky_reopened', closedByDurationMarker: true, stopHookReopened: false,
    });
    expect(trailingAssistantText([...opening, ...ending], ['a1', 'a_part', 'a_final'])).toBe('rewritten final only');
  });

  it('keeps bounded-release and dead-writer restore exits open for a sticky reopened turn', () => {
    const reopenedQueue = (opts: { restoredFromJournal?: boolean } = {}): BridgeTurnQueue => {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      const prompt = `bounded reopened ${opts.restoredFromJournal === true}`;
      q.mark('om_reopened_exit', makeFingerprint(prompt), Date.parse('2026-11-30T04:37:00.000Z'), prompt, undefined, opts);
      q.ingest([
        mkUser('u1', prompt, '2026-11-30T04:37:00.500Z'),
        mkAssistant('a1', 'u1', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
        mkStopHookFeedback('fb1', 'a1', 'rewrite', '2026-11-30T04:37:05.200Z'),
        mkAssistant('a_part', 'fb1', 'partial rewrite', '2026-11-30T04:37:05.400Z', null),
      ]);
      expect(q.isStopHookReopenedOpen(q.peek()[0]!)).toBe(true);
      return q;
    };

    const bounded = reopenedQueue();
    expect(bounded.drainEmittable({
      terminalBoundary: true,
      onlyTurn: { turnId: 'om_reopened_exit', dispatchAttempt: undefined },
    })).toHaveLength(1);

    const teardown = reopenedQueue();
    expect(teardown.drainEmittable({ terminalBoundary: true, releaseHeldTerminals: true })).toHaveLength(1);

    const restored = reopenedQueue({ restoredFromJournal: true });
    expect(restored.drainEmittable({ terminalBoundary: true })).toHaveLength(1);
  });

  it('preserves the existing idle exit for local and adopt turns outside the bounded watchdog scope', () => {
    const adopt = new BridgeTurnQueue();
    adopt.noteDurationMarkerObserved();
    const adoptPrompt = 'adopt reopened idle';
    adopt.mark('om_adopt_reopened', makeFingerprint(adoptPrompt), Date.parse('2026-11-30T04:37:00.000Z'), adoptPrompt);
    adopt.ingest([
      mkUser('u_adopt', adoptPrompt, '2026-11-30T04:37:00.500Z'),
      mkAssistant('a_adopt', 'u_adopt', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
      mkStopHookFeedback('fb_adopt', 'a_adopt', 'rewrite', '2026-11-30T04:37:05.200Z'),
      mkAssistant('a_adopt_part', 'fb_adopt', 'partial', '2026-11-30T04:37:05.400Z', null),
    ]);
    expect(adopt.isStopHookReopenedOpen(adopt.peek()[0]!)).toBe(true);
    expect(adopt.drainEmittable({ terminalBoundary: true, adoptMode: true })).toHaveLength(1);

    const local = new BridgeTurnQueue();
    local.noteDurationMarkerObserved();
    local.ingest([
      mkUser('u_local', 'local terminal input', '2026-11-30T04:37:00.500Z'),
      mkAssistant('a_local', 'u_local', 'draft', '2026-11-30T04:37:05.000Z', 'end_turn'),
      mkStopHookFeedback('fb_local', 'a_local', 'rewrite', '2026-11-30T04:37:05.200Z'),
      mkAssistant('a_local_part', 'fb_local', 'partial', '2026-11-30T04:37:05.400Z', null),
    ]);
    expect(local.peek()[0]?.isLocal).toBe(true);
    expect(local.isStopHookReopenedOpen(local.peek()[0]!)).toBe(true);
    expect(local.drainEmittable({ terminalBoundary: true })).toHaveLength(1);
  });
});
