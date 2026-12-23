/**
 * Regression tests for GitHub Issue #4566:
 * Claude Code (>= 2.1.212) automatically injects the exact standalone nudge
 *
 *   [Your previous response had no visible output. Please continue and produce
 *   a user-visible response.]
 *
 * after an intermediate assistant response with no user-visible text
 * (thinking-only / empty content + `stop_reason: "end_turn"`), and immediately
 * continues the same model turn. That record is intra-turn continuation
 * machinery with the same lifecycle semantics as a blocking Stop-hook
 * continuation (see test/claude-stop-hook-block-continuation.test.ts): the
 * active IM turn must reopen its provisional terminal, keep its turn
 * authority / liveTurnId, and keep attributing later tool calls and the final
 * reply to the original IM turn. A human message that quotes or references
 * the sentence inside longer prose must still be treated as a real user turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BridgeTurnQueue,
  CLI_QUEUE_HOLD_MAX_MS,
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
  isClaudeEmptyOutputContinuationEvent,
  isClaudeMemoryToolUse,
  isMeaningfulUserEvent,
  joinAssistantText,
  trailingAssistantText,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';
import {
  BackgroundTurnAuthorityHold,
  LegacyAgentAckPairer,
  applyClaudeTranscriptEventToAuthorityHold,
} from '../src/core/background-turn-authority.js';
import { claudeInterruptedWork } from '../src/services/restart-interruption.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const NUDGE_TEXT = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
const T0_MS = Date.parse('2026-12-04T09:00:00.000Z');

function ts(offsetSeconds: number, offsetMs = 0): string {
  return new Date(T0_MS + offsetSeconds * 1000 + offsetMs).toISOString();
}

function appendJsonl(path: string, events: readonly TranscriptEvent[]): void {
  appendFileSync(path, events.map(ev => `${JSON.stringify(ev)}\n`).join(''));
}

function mkUser(uuid: string, content: string, timestamp: string): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    parentUuid: null,
    timestamp,
    message: { role: 'user', content },
  };
}

function mkAssistant(
  uuid: string,
  parentUuid: string,
  text: string,
  timestamp: string,
  stopReason: string | null = 'end_turn',
): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: stopReason,
      content: [{ type: 'text', text }],
    },
  };
}

/** A text-less terminal assistant record: the exact trigger shape from real
 *  Claude Code transcripts (an empty-string text block with end_turn), plus
 *  the empty-array and thinking-only variants. */
function mkEmptyEndTurnAssistant(
  uuid: string,
  parentUuid: string,
  timestamp: string,
  shape: 'empty-text-block' | 'empty-array' | 'thinking-only' = 'empty-text-block',
): TranscriptEvent {
  const content = shape === 'empty-array'
    ? []
    : shape === 'thinking-only'
      ? [{ type: 'thinking', thinking: '(thinking only, no visible output)' }]
      : [{ type: 'text', text: '' }];
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content,
    },
  };
}

function mkAssistantToolUse(
  uuid: string,
  parentUuid: string,
  toolId: string,
  toolName: string,
  timestamp: string,
  input: Record<string, unknown> = { cmd: 'echo ok' },
): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: toolId, name: toolName, input }],
    },
  };
}

function mkToolResult(uuid: string, parentUuid: string, toolUseId: string, timestamp: string): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    parentUuid,
    timestamp,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }],
    },
  };
}

/** Claude Code's built-in empty-output continuation nudge. `isMeta` mirrors
 *  the observed 2.1.319 transcript record (true); the issue reproduction uses
 *  the plain non-isMeta shape. */
function mkNudge(
  uuid: string,
  parentUuid: string,
  timestamp: string,
  opts: { isMeta?: boolean; arrayBlock?: boolean; padded?: boolean } = {},
): TranscriptEvent {
  const text = opts.padded ? `\n  ${NUDGE_TEXT}  \n` : NUDGE_TEXT;
  const content = opts.arrayBlock ? [{ type: 'text', text: NUDGE_TEXT }] : text;
  return {
    type: 'user',
    ...(opts.isMeta ? { isMeta: true } : {}),
    uuid,
    parentUuid,
    timestamp,
    message: { role: 'user', content },
  };
}

function mkApiRequest(timestamp: string, id?: string): TranscriptEvent {
  return {
    type: 'api-request',
    querySource: 'repl_main_thread',
    timestamp,
    ...(id ? { id } : {}),
  };
}

function mkTurnDuration(uuid: string, parentUuid: string, timestamp: string): TranscriptEvent {
  return {
    type: 'system',
    subtype: 'turn_duration',
    uuid,
    parentUuid,
    timestamp,
  };
}

interface EmptyOutputHarness {
  dir: string;
  jsonlPath: string;
  queue: BridgeTurnQueue;
  watchdog: ClaudeOpenTurnWatchdog;
  scope: Record<string, unknown>;
  sentMessages: Array<Record<string, unknown>>;
  terminals: Array<{ turnId: string; status: string; errorCode?: string; dispatchAttempt?: number }>;
  released: Array<{ turnId: string; source: string; action: string }>;
  logs: string[];
  ingestNow: () => void;
  hold: (source?: string) => boolean;
  cleanup: () => void;
}

/** Worker-function harness mirroring test/claude-stop-hook-block-continuation.test.ts:
 *  drives the REAL extracted worker lifecycle functions (`emitReadyTurns`,
 *  provisional-exit watch, watchdog reconciliation) against a transcript file
 *  and a recording `emitTurnTerminal` seam. */
function createEmptyOutputHarness(opts: { durationMarkerSeen?: boolean } = {}): EmptyOutputHarness {
  const dir = mkdtempSync(join(tmpdir(), 'bmx-empty-output-4566-'));
  const jsonlPath = join(dir, 'session.jsonl');
  writeFileSync(jsonlPath, '');

  const queue = new BridgeTurnQueue();
  if (opts.durationMarkerSeen !== false) queue.noteDurationMarkerObserved();

  const watchdog = new ClaudeOpenTurnWatchdog({
    bareQuietMs: 3_000,
    inflightQuietMs: 60_000,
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
    sessionId: 'sess-4566',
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
    replyDeliveryMode: () => 'transcript',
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
    ingestNow,
    hold: (source = 'herdr-done') =>
      (scope.maybeHoldOpenClaudeTurn as (s: string, be: unknown, cb: (t: { turnId: string }, src: string, action: string) => void) => boolean)(
        source,
        backend,
        (t, src, action) => { released.push({ turnId: t.turnId, source: src, action }); },
      ),
    cleanup: () => {
      (scope.disarmClaudeOpenTurnWatchdog as () => void)();
      (scope.disarmProvisionalExitWatch as () => void)();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('isClaudeEmptyOutputContinuationEvent (#4566 predicate)', () => {
  it('matches the exact standalone nudge in every persisted shape', () => {
    expect(isClaudeEmptyOutputContinuationEvent(mkNudge('n1', 'a0', ts(1)))).toBe(true);
    // Real Claude Code 2.1.319 transcript record: isMeta:true + bare string.
    expect(isClaudeEmptyOutputContinuationEvent(mkNudge('n2', 'a0', ts(1), { isMeta: true }))).toBe(true);
    // Array-of-blocks form with a single text block.
    expect(isClaudeEmptyOutputContinuationEvent(mkNudge('n3', 'a0', ts(1), { arrayBlock: true }))).toBe(true);
    // Surrounding whitespace/newlines from JSONL formatting.
    expect(isClaudeEmptyOutputContinuationEvent(mkNudge('n4', 'a0', ts(1), { padded: true }))).toBe(true);
  });

  it('excludes the nudge from isMeaningfulUserEvent for both isMeta and plain shapes', () => {
    for (const ev of [
      mkNudge('n_plain', 'a0', ts(1)),
      mkNudge('n_meta', 'a0', ts(1), { isMeta: true }),
      mkNudge('n_arr', 'a0', ts(1), { arrayBlock: true }),
    ]) {
      expect(isClaudeEmptyOutputContinuationEvent(ev)).toBe(true);
      expect(isMeaningfulUserEvent(ev)).toBe(false);
    }
  });

  it('does NOT match human prose that quotes, prefixes, or extends the sentence', () => {
    const quoted = `The CLI injected "${NUDGE_TEXT}" after my empty reply — what does it mean?`;
    const quotedEv = mkUser('h_quote', quoted, ts(2));
    expect(isClaudeEmptyOutputContinuationEvent(quotedEv)).toBe(false);
    expect(isMeaningfulUserEvent(quotedEv)).toBe(true);

    const prefixed = mkUser('h_prefix', `Note: ${NUDGE_TEXT}`, ts(2));
    expect(isClaudeEmptyOutputContinuationEvent(prefixed)).toBe(false);
    expect(isMeaningfulUserEvent(prefixed)).toBe(true);

    const extended = mkUser('h_extend', `${NUDGE_TEXT} Also run the tests.`, ts(2));
    expect(isClaudeEmptyOutputContinuationEvent(extended)).toBe(false);
    expect(isMeaningfulUserEvent(extended)).toBe(true);

    const translated = mkUser('h_translate', '请翻译这句话：' + NUDGE_TEXT, ts(2));
    expect(isClaudeEmptyOutputContinuationEvent(translated)).toBe(false);
    expect(isMeaningfulUserEvent(translated)).toBe(true);
  });

  it('rejects near-misses, sidechain records, compact summaries, tool results and nullish input', () => {
    const swappedWord = mkUser('x1', NUDGE_TEXT.replace('response', 'reply'), ts(3));
    expect(isClaudeEmptyOutputContinuationEvent(swappedWord)).toBe(false);
    expect(isMeaningfulUserEvent(swappedWord)).toBe(true);

    const missingPeriod = mkUser('x2', NUDGE_TEXT.replace('response.]', 'response]'), ts(3));
    expect(isClaudeEmptyOutputContinuationEvent(missingPeriod)).toBe(false);

    const sidechain = mkNudge('x3', 'a0', ts(3));
    (sidechain as Record<string, unknown>).isSidechain = true;
    expect(isClaudeEmptyOutputContinuationEvent(sidechain)).toBe(false);

    const compact = mkNudge('x4', 'a0', ts(3), { isMeta: true });
    (compact as Record<string, unknown>).isCompactSummary = true;
    expect(isClaudeEmptyOutputContinuationEvent(compact)).toBe(false);

    expect(isClaudeEmptyOutputContinuationEvent(mkToolResult('tr', 'a', 'tu', ts(3)))).toBe(false);
    expect(isClaudeEmptyOutputContinuationEvent(null)).toBe(false);
    expect(isClaudeEmptyOutputContinuationEvent(undefined)).toBe(false);
  });
});

describe('BridgeTurnQueue empty-output continuation lifecycle (#4566)', () => {
  it('keeps the bound IM turn open across the nudge and attributes the later answer to it', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      const prompt = '长任务：排查 409 turn_changed';
      q.mark('trg_4566', makeFingerprint(prompt), T0_MS, prompt, 1);

      q.ingest([
        mkUser('u1', prompt, ts(0.5)),
        mkAssistantToolUse('a_tool0', 'u1', 'tu0', 'Bash', ts(5), { command: 'ls -la' }),
        mkToolResult('tr0', 'a_tool0', 'tu0', ts(5.2)),
        mkEmptyEndTurnAssistant('a_empty', 'tr0', ts(10)),
      ]);
      const provisional = q.peek()[0]!;
      expect(provisional.turnId).toBe('trg_4566');
      expect(provisional.isLocal).toBeFalsy();
      expect(provisional.terminalObserved).toBe(true);
      expect(provisional.awaitingDurationMarker).toBe(true);
      // The provisional end_turn is held for the duration marker.
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

      const evidenceBefore = q.getOpenTurnEvidence(provisional);
      q.ingest([mkNudge('n1', 'a_empty', ts(10.2), { isMeta })]);

      const head = q.peek()[0]!;
      expect(head.turnId).toBe('trg_4566');
      expect(head.isLocal).toBeFalsy();
      expect(head.terminalObserved).toBe(false);
      expect(head.awaitingDurationMarker).toBe(false);
      expect(head.stopHookReopened).toBe(true);
      expect(head.closedByDurationMarker).toBeFalsy();
      const evidence = q.getOpenTurnEvidence(head);
      expect(evidence.awaitingPostToolAssistant).toBe(true);
      expect(evidence.activitySeq).toBeGreaterThan(evidenceBefore.activitySeq);
      // No drain shape may emit the IM turn terminal while the continuation runs.
      expect(q.drainEmittable()).toEqual([]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
      expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);

      // Continuation: a managed-tool call + result, then the real final answer.
      q.ingest([
        mkApiRequest(ts(10.3), 'req-cont'),
        mkAssistantToolUse('a_tool1', 'n1', 'tu1', 'Bash', ts(12), { command: 'botmux chat members oc_chat' }),
        mkToolResult('tr1', 'a_tool1', 'tu1', ts(12.2)),
        mkAssistant('a_final', 'tr1', '续推后产出的最终可见答复', ts(20)),
        mkTurnDuration('td1', 'a_final', ts(20.1)),
      ]);

      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready).toHaveLength(1);
      expect(ready[0]).toMatchObject({
        turnId: 'trg_4566',
        dispatchAttempt: 1,
        closedByDurationMarker: true,
      });
      expect(ready[0]?.assistantUuids).toEqual(['a_final']);
      expect(q.peek()).toEqual([]);
    }
  });

  it('survives two consecutive empty-output continuations without closing the IM turn', () => {
    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    const prompt = '连续两次空输出续推';
    q.mark('trg_double', makeFingerprint(prompt), T0_MS, prompt);

    q.ingest([
      mkUser('u1', prompt, ts(0.5)),
      mkEmptyEndTurnAssistant('a_e1', 'u1', ts(1)),
    ]);
    q.ingest([mkNudge('n1', 'a_e1', ts(1.1))]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'trg_double', terminalObserved: false, stopHookReopened: true });

    // The continuation model call again returns a text-less end_turn.
    q.ingest([
      mkApiRequest(ts(1.2), 'req-2'),
      mkEmptyEndTurnAssistant('a_e2', 'n1', ts(2), 'thinking-only'),
    ]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'trg_double', terminalObserved: true, awaitingDurationMarker: true });

    q.ingest([mkNudge('n2', 'a_e2', ts(2.1), { isMeta: true })]);
    const reopened = q.peek()[0]!;
    expect(reopened.turnId).toBe('trg_double');
    expect(reopened.terminalObserved).toBe(false);
    expect(reopened.awaitingDurationMarker).toBe(false);
    expect(reopened.stopHookReopened).toBe(true);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

    q.ingest([
      mkAssistant('a_final', 'n2', '第二次续推后终于有可见答复', ts(3)),
      mkTurnDuration('td1', 'a_final', ts(3.1)),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready).toHaveLength(1);
    expect(ready[0]?.turnId).toBe('trg_double');
    expect(ready[0]?.assistantUuids).toEqual(['a_final']);
    expect(q.peek()).toEqual([]);
  });

  it('binds a human message containing the nudge sentence as a real new Lark turn', () => {
    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    const quoted = `我在日志里看到 ${NUDGE_TEXT}，这是怎么回事？`;
    q.mark('trg_human_quote', makeFingerprint(quoted), T0_MS, quoted);

    q.ingest([mkUser('u_human', quoted, ts(0.5))]);
    const head = q.peek()[0]!;
    expect(head.turnId).toBe('trg_human_quote');
    expect(head.isLocal).toBeFalsy();
    expect(head.started).toBe(true);

    q.ingest([
      mkAssistant('a1', 'u_human', '这是 CLI 的空输出自动续推提示。', ts(1)),
      mkTurnDuration('td1', 'a1', ts(1.1)),
    ]);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready).toHaveLength(1);
    expect(ready[0]?.turnId).toBe('trg_human_quote');
    expect(ready[0]?.assistantUuids).toEqual(['a1']);
  });

  it('absorbs a nudge after turn_duration or with no collecting turn instead of synthesizing local-<uuid>', () => {
    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    const prompt = '本轮已正常收尾';
    q.mark('trg_closed', makeFingerprint(prompt), T0_MS, prompt);
    q.ingest([
      mkUser('u1', prompt, ts(0.5)),
      mkAssistant('a1', 'u1', '最终答复', ts(1)),
      mkTurnDuration('td1', 'a1', ts(1.1)),
    ]);
    expect(q.peek()[0]?.closedByDurationMarker).toBe(true);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toHaveLength(1);
    expect(q.peek()).toEqual([]);

    // Late/replayed nudge after the turn closed: machinery, never a new turn.
    q.ingest([mkNudge('n_late', 'td1', ts(1.2))]);
    expect(q.peek()).toEqual([]);

    // Orphan nudge with no queue context at all.
    const q2 = new BridgeTurnQueue();
    q2.ingest([mkNudge('n_orphan', 'a_missing', ts(0.5))]);
    expect(q2.peek()).toEqual([]);
  });
});

describe('BridgeTurnQueue empty-output continuation lineage isolation (#4566 R5)', () => {
  it('isolates a drained old turn\'s late nudge, answer and duration from the current provisional turn', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      q.mark('om_old', makeFingerprint('old turn'), T0_MS, 'old turn');
      q.ingest([
        mkUser('u_old', 'old turn', ts(0.5)),
        mkEmptyEndTurnAssistant('a_old_empty', 'u_old', ts(1)),
        mkTurnDuration('td_old', 'a_old_empty', ts(1.1)),
      ], '/t/session.jsonl');
      expect(q.drainEmittable({ explicitTerminalOnly: true }).map(turn => turn.turnId)).toEqual(['om_old']);

      q.mark('om_current', makeFingerprint('current turn'), T0_MS + 2_000, 'current turn');
      q.ingest([
        mkUser('u_current', 'current turn', ts(2)),
        mkEmptyEndTurnAssistant('a_current_empty', 'u_current', ts(3)),
      ], '/t/session.jsonl');
      expect(q.peek()[0]).toMatchObject({
        turnId: 'om_current', terminalObserved: true, awaitingDurationMarker: true,
      });

      // The old branch arrives only after the old turn drained and the current
      // turn became provisional. Neither its answer nor its duration may close
      // or be delivered as the current turn.
      q.ingest([
        mkNudge('n_old_late', 'a_old_empty', ts(3.1), { isMeta }),
        mkAssistant('a_old_final', 'n_old_late', 'OLD TURN ANSWER', ts(3.2)),
        mkTurnDuration('td_old_final', 'a_old_final', ts(3.3)),
      ], '/t/session.jsonl');
      expect(q.peek()).toHaveLength(1);
      expect(q.peek()[0]).toMatchObject({
        turnId: 'om_current', terminalObserved: true, awaitingDurationMarker: true,
      });
      expect(q.peek()[0]?.assistantUuids).toEqual([]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

      // The current turn's own final still settles normally after the stale
      // branch; no old or headless-local answer is emitted.
      q.ingest([
        mkAssistant('a_current_final', 'a_current_empty', 'CURRENT TURN ANSWER', ts(4)),
        mkTurnDuration('td_current', 'a_current_final', ts(4.1)),
      ], '/t/session.jsonl');
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready).toHaveLength(1);
      expect(ready[0]?.turnId).toBe('om_current');
      expect(ready[0]?.isLocal).toBeFalsy();
      expect(ready[0]?.assistantUuids).toEqual(['a_current_final']);
      expect(q.peek()).toEqual([]);
    }
  });

  it('isolates descendants of a same-chain nudge that arrives after its own duration', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      const prompt = 'closed before the late continuation';
      q.mark('om_closed', makeFingerprint(prompt), T0_MS, prompt);
      q.ingest([
        mkUser('u1', prompt, ts(0.5)),
        mkEmptyEndTurnAssistant('a_empty', 'u1', ts(1)),
        mkTurnDuration('td1', 'a_empty', ts(1.1)),
      ], '/t/session.jsonl');
      q.ingest([
        mkNudge('n_late', 'a_empty', ts(1.2), { isMeta }),
        mkAssistant('a_late_final', 'n_late', 'LATE OLD ANSWER', ts(1.3)),
        mkTurnDuration('td_late', 'a_late_final', ts(1.4)),
      ], '/t/session.jsonl');

      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(turn => turn.turnId)).toEqual(['om_closed']);
      expect(ready[0]?.assistantUuids).toEqual([]);
      expect(q.peek()).toEqual([]);
    }
  });

  it('extends a lineage-matching recent-unobserved anchor across the nudge', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      const prompt = 'unobserved boundary then empty-output continuation';
      q.mark('om_unobserved', makeFingerprint(prompt), Date.now() - 5_000, prompt);
      q.ingest([mkUser('u1', prompt, ts(0.5))], '/t/session.jsonl');
      expect(q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true })[0]?.turnId)
        .toBe('om_unobserved');

      q.ingest([
        mkEmptyEndTurnAssistant('a_empty_late', 'u1', ts(1)),
        mkNudge('n_late', 'a_empty_late', ts(1.1), { isMeta }),
        mkAssistant('a_final_late', 'n_late', 'RECOVERED CURRENT ANSWER', ts(2)),
        mkTurnDuration('td_late', 'a_final_late', ts(2.1)),
      ], '/t/session.jsonl');
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready).toHaveLength(1);
      expect(ready[0]).toMatchObject({ turnId: 'om_unobserved', isLocal: false });
      expect(ready[0]?.assistantUuids).toEqual(['a_final_late']);
      expect(q.isLateUnobservedRecovery(ready[0]!)).toBe(true);
    }
  });
});

describe('BridgeTurnQueue isolated-continuation boundary interactions (#4566 R5 review)', () => {
  function addDrainedOldTurn(q: BridgeTurnQueue, source = '/t/old.jsonl'): void {
    q.mark('om_old', makeFingerprint('old turn'), T0_MS, 'old turn');
    q.ingest([
      mkUser('u_old', 'old turn', ts(0.5)),
      mkEmptyEndTurnAssistant('a_old_empty', 'u_old', ts(1)),
      mkTurnDuration('td_old', 'a_old_empty', ts(1.1)),
    ], source);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(turn => turn.turnId)).toEqual(['om_old']);
  }

  function addProvisionalCurrent(q: BridgeTurnQueue, source = '/t/old.jsonl'): void {
    q.mark('om_current', makeFingerprint('current turn'), T0_MS + 2_000, 'current turn');
    q.ingest([
      mkUser('u_current', 'current turn', ts(2)),
      mkEmptyEndTurnAssistant('a_current_empty', 'u_current', ts(3)),
    ], source);
  }

  function addStaleNudge(q: BridgeTurnQueue, isMeta: boolean): void {
    q.ingest([mkNudge('n_old_late', 'a_old_empty', ts(3.1), { isMeta })], '/t/old.jsonl');
  }

  function addStaleAnswerAndDuration(q: BridgeTurnQueue): void {
    q.ingest([
      mkAssistant('a_old_final', 'n_old_late', 'OLD TURN ANSWER', ts(3.2)),
      mkTurnDuration('td_old_final', 'a_old_final', ts(3.3)),
    ], '/t/old.jsonl');
  }

  function queueWithStaleBranch(isMeta: boolean): BridgeTurnQueue {
    const q = new BridgeTurnQueue();
    q.noteDurationMarkerObserved();
    addDrainedOldTurn(q);
    addProvisionalCurrent(q);
    addStaleNudge(q, isMeta);
    addStaleAnswerAndDuration(q);
    return q;
  }

  it('lets genuine next prompts and interrupts cross an isolated branch', () => {
    for (const isMeta of [false, true]) {
      for (const boundary of ['prompt', 'interrupt'] as const) {
        const q = queueWithStaleBranch(isMeta);
        if (boundary === 'prompt') {
          q.mark('om_next', makeFingerprint('next real turn'), T0_MS + 5_000, 'next real turn');
          q.ingest([
            { ...mkUser('u_next', 'next real turn', ts(5)), parentUuid: 'td_old_final' },
            mkAssistant('a_next', 'u_next', 'NEXT TURN ANSWER', ts(5.1)),
            mkTurnDuration('td_next', 'a_next', ts(5.2)),
          ], '/t/old.jsonl');
          const next = q.drainEmittable({ explicitTerminalOnly: true }).find(turn => turn.turnId === 'om_next');
          expect(next?.started).toBe(true);
          expect(next?.isLocal).toBeFalsy();
          expect(next?.assistantUuids).toEqual(['a_next']);
        } else {
          q.ingest([{
            ...mkUser('u_interrupt', '[Request interrupted by user]', ts(5)),
            parentUuid: 'a_old_final', interruptedMessageId: 'msg_interrupt',
          }], '/t/old.jsonl');
          const current = q.drainEmittable({ explicitTerminalOnly: true })
            .find(turn => turn.turnId === 'om_current');
          expect(current).toBeDefined();
          expect(current?.terminalObserved).toBe(true);
          expect(current?.closedByDurationMarker).toBe(true);
        }
      }
    }
  });

  it('keeps visible fallback delivery when an unobserved recovery window expires', () => {
    vi.useFakeTimers();
    try {
      const q = new BridgeTurnQueue();
      const prompt = 'expired recovery fallback';
      q.mark('om_unobserved', makeFingerprint(prompt), Date.now() - 5_000, prompt);
      q.ingest([mkUser('u1', prompt, ts(0.5))], '/t/session.jsonl');
      q.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      q.ingest([mkEmptyEndTurnAssistant('a_empty', 'u1', ts(1))], '/t/session.jsonl');
      vi.advanceTimersByTime(CLI_QUEUE_HOLD_MAX_MS + 1);
      q.ingest([
        mkNudge('n_after_cap', 'a_empty', ts(2)),
        mkAssistant('a_after_cap', 'n_after_cap', 'VISIBLE FALLBACK', ts(2.1)),
        mkTurnDuration('td_after_cap', 'a_after_cap', ts(2.2)),
      ], '/t/session.jsonl');
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready.map(turn => turn.turnId)).toEqual(['local-headless-a_after_cap']);
      expect(ready[0]?.assistantUuids).toEqual(['a_after_cap']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a carried turn\'s valid continuation from the rotated JSONL path', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      addProvisionalCurrent(q, '/t/old.jsonl');
      q.markPendingTurnsCarriedAcrossGeneration();
      q.resetDurationMarkerVerdicts();
      q.ingest([
        mkNudge('n_current', 'a_current_empty', ts(3.1), { isMeta }),
        mkAssistant('a_current_final', 'n_current', 'CARRIED ANSWER', ts(4)),
        mkTurnDuration('td_current', 'a_current_final', ts(4.1)),
      ], '/t/new.jsonl');
      const ready = q.drainEmittable({ explicitTerminalOnly: true });
      expect(ready).toHaveLength(1);
      expect(ready[0]?.turnId).toBe('om_current');
      expect(ready[0]?.carriedAcrossGeneration).toBe(true);
      expect(ready[0]?.assistantUuids).toEqual(['a_current_final']);
    }
  });

  it('keeps isolating an old-path stale answer after generation reset', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      addDrainedOldTurn(q);
      addProvisionalCurrent(q);
      addStaleNudge(q, isMeta);
      q.markPendingTurnsCarriedAcrossGeneration();
      q.resetDurationMarkerVerdicts();
      addStaleAnswerAndDuration(q);
      expect(q.peek()[0]).toMatchObject({ turnId: 'om_current', terminalObserved: true, awaitingDurationMarker: true });
      expect(q.peek()[0]?.assistantUuids).toEqual([]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    }
  });

  it('does not let an unparented api-request reopen current in either stale-nudge order', () => {
    for (const isMeta of [false, true]) {
      for (const order of ['api-first', 'nudge-first'] as const) {
        const q = new BridgeTurnQueue();
        q.noteDurationMarkerObserved();
        addDrainedOldTurn(q);
        addProvisionalCurrent(q);
        if (order === 'api-first') q.ingest([mkApiRequest(ts(3.05), `req-${order}-${isMeta}`)], '/t/old.jsonl');
        addStaleNudge(q, isMeta);
        if (order === 'nudge-first') q.ingest([mkApiRequest(ts(3.15), `req-${order}-${isMeta}`)], '/t/old.jsonl');
        addStaleAnswerAndDuration(q);
        expect(q.peek()[0]).toMatchObject({
          turnId: 'om_current', terminalObserved: true, awaitingDurationMarker: true, stopHookReopened: false,
        });
        expect(q.peek()[0]?.assistantUuids).toEqual([]);
        expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);

        q.ingest([
          mkAssistant('a_current_final', 'a_current_empty', 'CURRENT ANSWER', ts(4)),
          mkTurnDuration('td_current', 'a_current_final', ts(4.1)),
        ], '/t/old.jsonl');
        const ready = q.drainEmittable({ explicitTerminalOnly: true });
        expect(ready.map(turn => turn.turnId)).toEqual(['om_current']);
        expect(ready[0]?.assistantUuids).toEqual(['a_current_final']);
      }
    }
  });

  it('does not synthesize local-headless output for a same-chain late branch after drain', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      addDrainedOldTurn(q);
      q.ingest([
        mkNudge('n_old_late', 'a_old_empty', ts(2), { isMeta }),
        mkAssistant('a_old_final', 'n_old_late', 'LATE OLD ANSWER', ts(2.1)),
        mkTurnDuration('td_old_final', 'a_old_final', ts(2.2)),
      ], '/t/old.jsonl');
      expect(q.peek()).toEqual([]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    }
  });

  it('keeps current-turn lineage protection after isolated-UUID eviction', () => {
    for (const isMeta of [false, true]) {
      const q = new BridgeTurnQueue();
      q.noteDurationMarkerObserved();
      addDrainedOldTurn(q);
      addProvisionalCurrent(q);
      addStaleNudge(q, isMeta);
      // Exceed the bounded branch store. The current chain remains the fallback
      // authority even when the victim root itself has been evicted.
      for (let i = 0; i < 600; i++) {
        q.ingest([mkNudge(`n_other_${i}`, `a_other_${i}`, ts(3.1), { isMeta })], '/t/old.jsonl');
      }
      addStaleAnswerAndDuration(q);
      expect(q.peek()[0]).toMatchObject({ turnId: 'om_current', terminalObserved: true, awaitingDurationMarker: true });
      expect(q.peek()[0]?.assistantUuids).toEqual([]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    }
  });
});

describe('worker integration: empty-output continuation preserves turn authority (#4566)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not emit turn_terminal across the nudge; the final reply and terminal stay on the IM turn', () => {
    const h = createEmptyOutputHarness({ durationMarkerSeen: true });
    try {
      const prompt = '长任务中调用 chat members 的修复验证';
      h.queue.mark('trg_4566', makeFingerprint(prompt), T0_MS, prompt, 1);

      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, ts(0.5)),
        mkApiRequest(ts(0.6), 'req-1'),
        mkAssistantToolUse('a_tool0', 'u1', 'tu0', 'Bash', ts(5), { command: 'pwd' }),
        mkToolResult('tr0', 'a_tool0', 'tu0', ts(5.2)),
        mkEmptyEndTurnAssistant('a_empty', 'tr0', ts(10)),
      ]);
      h.ingestNow();
      expect(h.queue.peek()[0]).toMatchObject({ turnId: 'trg_4566', terminalObserved: true });

      // The exact Issue #4566 trigger shape: plain (non-isMeta) standalone nudge.
      appendJsonl(h.jsonlPath, [mkNudge('n1', 'a_empty', ts(10.2))]);
      h.ingestNow();

      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.terminals).toEqual([]);
      expect(h.released).toEqual([]);
      const reopenedHead = h.queue.peek()[0]!;
      expect(reopenedHead.turnId).toBe('trg_4566');
      expect(reopenedHead.isLocal).toBeFalsy();
      expect(reopenedHead).toMatchObject({
        terminalObserved: false,
        awaitingDurationMarker: false,
        stopHookReopened: true,
      });
      expect(h.logs.some(line => line.includes('local-typed'))).toBe(false);

      // Bounded marker-safety / provisional-exit windows must not release the
      // reopened turn while the continuation is still running.
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 5_000);
      h.ingestNow();
      expect(h.terminals).toEqual([]);
      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.queue.peek()[0]?.turnId).toBe('trg_4566');
      expect(h.hold('herdr-done')).toBe(true);
      expect(h.released).toEqual([]);

      // Continued work: the managed session tool call the issue reports as 409,
      // then the real final answer and the authoritative duration marker.
      appendJsonl(h.jsonlPath, [
        mkApiRequest(ts(10.3), 'req-2'),
        mkAssistantToolUse('a_tool1', 'n1', 'tu1', 'Bash', ts(12), { command: 'botmux chat members oc_chat' }),
        mkToolResult('tr1', 'a_tool1', 'tu1', ts(12.2)),
        mkAssistant('a_final', 'tr1', '续推后交付的最终答复', ts(20)),
        mkTurnDuration('td1', 'a_final', ts(20.1)),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({
        type: 'final_output',
        turnId: 'trg_4566',
        dispatchAttempt: 1,
        content: '续推后交付的最终答复',
        lastUuid: 'a_final',
      });
      expect(h.terminals).toEqual([
        { turnId: 'trg_4566', status: 'completed', dispatchAttempt: 1 },
      ]);
      expect(h.logs.some(line => line.includes('local-typed'))).toBe(false);
      expect(h.queue.peek()).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('handles the observed 2.1.319 transcript ordering (api-request marker before the isMeta nudge, empty text block)', () => {
    const h = createEmptyOutputHarness({ durationMarkerSeen: true });
    try {
      const prompt = '真实 transcript 顺序回归';
      h.queue.mark('trg_real_order', makeFingerprint(prompt), T0_MS, prompt);

      appendJsonl(h.jsonlPath, [
        mkUser('u1', prompt, ts(0.5)),
        mkAssistantToolUse('a_tool0', 'u1', 'tu0', 'Write', ts(5), { file_path: '/tmp/x' }),
        mkToolResult('tr0', 'a_tool0', 'tu0', ts(5.2)),
        // L731 shape: end_turn with a single empty-string text block.
        mkEmptyEndTurnAssistant('a_empty', 'tr0', ts(10), 'empty-text-block'),
        // L733: main-thread api-request marker is written before the nudge record.
        mkApiRequest(ts(10.1), 'req-cont'),
        // L734: isMeta:true standalone nudge.
        mkNudge('n1', 'a_empty', ts(10.2), { isMeta: true }),
      ]);
      h.ingestNow();

      expect(h.terminals).toEqual([]);
      expect(h.sentMessages.filter(m => m.type === 'final_output')).toEqual([]);
      expect(h.queue.peek()[0]).toMatchObject({ turnId: 'trg_real_order', terminalObserved: false });

      appendJsonl(h.jsonlPath, [
        mkAssistantToolUse('a_tool1', 'n1', 'tu1', 'Read', ts(12), { file_path: '/tmp/y' }),
        mkToolResult('tr1', 'a_tool1', 'tu1', ts(12.2)),
        mkAssistant('a_final', 'tr1', '真实顺序下的最终答复', ts(20)),
        mkTurnDuration('td1', 'a_final', ts(20.1)),
      ]);
      h.ingestNow();

      const finals = h.sentMessages.filter(m => m.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ turnId: 'trg_real_order', content: '真实顺序下的最终答复', lastUuid: 'a_final' });
      expect(h.terminals).toEqual([{ turnId: 'trg_real_order', status: 'completed' }]);
      expect(h.logs.some(line => line.includes('local-typed'))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('does not let BackgroundTurnAuthorityHold supersede the foreground authority at the nudge', () => {
    const hold = new BackgroundTurnAuthorityHold();
    const pairer = new LegacyAgentAckPairer();
    hold.onForegroundTurnStarted({
      turnId: 'om_4566_auth',
      caller: { senderType: 'user', requestUserOpenId: 'ou_test_fixture', requestLarkAppId: 'app_test_fixture' },
    });

    const aEmpty = mkEmptyEndTurnAssistant('a_empty', 'u1', ts(10));
    expect(applyClaudeTranscriptEventToAuthorityHold(hold, aEmpty, pairer, T0_MS + 10_000).action).toBe('none');
    expect(hold.phase()).toBe('FOREGROUND');
    expect(hold.isForegroundProvisionalEndObserved()).toBe(true);

    // Plain non-isMeta nudge (the Issue #4566 reproduction shape): before the
    // fix the shared isMeaningfulUserEvent classification made the hold emit a
    // `superseded_by_local_turn` revoke -> releaseActiveTurnAuthority.
    const plainNudge = mkNudge('n_plain', 'a_empty', ts(10.2));
    const plainTransition = applyClaudeTranscriptEventToAuthorityHold(hold, plainNudge, pairer, T0_MS + 10_200);
    expect(plainTransition.action).toBe('none');
    expect(hold.phase()).toBe('FOREGROUND');
    // The nudge is itself same-turn continuation activity: it clears the
    // provisional end even when the next api-request/assistant has not landed
    // yet (the half-persisted cutoff).
    expect(hold.isForegroundProvisionalEndObserved()).toBe(false);

    // The isMeta shape is absorbed the same way.
    const metaNudge = mkNudge('n_meta', 'a_empty', ts(10.3), { isMeta: true });
    expect(applyClaudeTranscriptEventToAuthorityHold(hold, metaNudge, pairer, T0_MS + 10_300).action).toBe('none');
    expect(hold.phase()).toBe('FOREGROUND');
    expect(hold.isForegroundProvisionalEndObserved()).toBe(false);

    // The continuation api-request keeps the provisional end cleared, exactly
    // like a Stop-hook continuation activity.
    applyClaudeTranscriptEventToAuthorityHold(hold, mkApiRequest(ts(10.4), 'req-cont'), pairer, T0_MS + 10_400);
    expect(hold.isForegroundProvisionalEndObserved()).toBe(false);

    // The genuine turn_duration closes the foreground turn cleanly.
    applyClaudeTranscriptEventToAuthorityHold(
      hold,
      mkTurnDuration('td1', 'a_final', ts(20.1)),
      pairer,
      T0_MS + 20_100,
    );
    expect(hold.phase()).toBe('IDLE');
  });
});

describe('cross-consumer half-persisted nudge keeps downstream turn state open (#4566 R2)', () => {
  // The nudge can be the LAST record on disk: the CLI exits, a worker starts a
  // restart scan, or a poll batch is split before the next api-request /
  // assistant record lands. Every turn-state consumer must read the nudge as
  // same-turn continuation (main turn still open), never as a closed turn and
  // never as a new human prompt (no promptSeq advance).
  function agentDispatch(uuid: string, toolUseId: string): TranscriptEvent {
    return {
      type: 'assistant',
      uuid,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { description: 'review', prompt: 'run a background review' } }],
      },
    } as TranscriptEvent;
  }

  function agentLaunchAck(uuid: string, toolUseId: string, agentId: string): TranscriptEvent {
    return {
      type: 'user',
      uuid,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nThe agent is working in the background.`,
        }],
      },
    } as TranscriptEvent;
  }

  it('claudeInterruptedWork reads the turn as open when the nudge is the last record (plain and isMeta)', () => {
    for (const isMeta of [false, true]) {
      const events = [
        mkUser('u1', '长任务中空输出续推后 CLI 退出的重启扫描', ts(0.5)),
        mkEmptyEndTurnAssistant('a_empty', 'u1', ts(10)),
        mkNudge('n1', 'a_empty', ts(10.2), { isMeta }),
      ];
      // Positive control: the same prefix ending at the empty end_turn has the
      // main turn closed (the terminal record wins before the nudge arrives).
      const closedAtEmptyEnd = claudeInterruptedWork(events.slice(0, 2), T0_MS + 120_000);
      expect(closedAtEmptyEnd.turnOpen).toBe(false);
      // The nudge-only cutoff must look like interrupted work in progress so the
      // restart path emits its recovery note instead of treating the turn as
      // finished.
      const interrupted = claudeInterruptedWork(events, T0_MS + 120_000);
      expect(interrupted.turnOpen).toBe(true);
    }
  });

  it('BackgroundTaskTracker clears backgroundWait while keeping the live agent and not advancing promptSeq', () => {
    for (const isMeta of [false, true]) {
      const tracker = new BackgroundTaskTracker();
      tracker.observe(mkUser('u1', '启动后台 Agent 后主回合空输出续推', ts(0.5)));
      tracker.observe(agentDispatch('a_dispatch', 'tu-agent'));
      tracker.observe(agentLaunchAck('ack', 'tu-agent', 'agent-bg-1'));
      tracker.observe(mkEmptyEndTurnAssistant('a_empty', 'ack', ts(10)));
      // Precondition / positive control: the agent is live and the empty end
      // closed the main turn -> the card's background-wait count is 1.
      expect(tracker.pending()).toBe(1);
      expect(tracker.backgroundWait()).toBe(1);

      tracker.observe(mkNudge('n1', 'a_empty', ts(10.2), { isMeta }));

      // The nudge continues the main turn: the waiting indicator clears while
      // the background agent itself stays tracked.
      expect(tracker.pending()).toBe(1);
      expect(tracker.backgroundWait()).toBe(0);
      // The internal continuation record must not move the genuine-prompt
      // boundary that gates pendingTurnAgents.
      expect((tracker as unknown as { promptSeq: number }).promptSeq).toBe(1);
    }
  });

  it('claudeInterruptedWork does not reopen after an authoritative turn_duration for a late nudge; an orphan tail nudge stays open', () => {
    for (const isMeta of [false, true]) {
      const events = [
        mkUser('u1', '回合已被 turn_duration 收尾后的迟到 nudge', ts(0.5)),
        mkEmptyEndTurnAssistant('a_empty', 'u1', ts(10)),
        mkTurnDuration('td1', 'a_empty', ts(10.5)),
        mkNudge('n_late', 'td1', ts(11), { isMeta }),
      ];
      // The authoritative duration closes the turn; a late/replayed nudge after
      // it must not fabricate interrupted work.
      const work = claudeInterruptedWork(events, T0_MS + 120_000);
      expect(work.turnOpen).toBe(false);
    }
    // A tail-truncated scan that only sees the orphan nudge (no duration or
    // terminal in the window) conservatively reads the turn as open.
    const orphan = claudeInterruptedWork([mkNudge('n_orphan', 'a_missing', ts(5))], T0_MS + 120_000);
    expect(orphan.turnOpen).toBe(true);
  });

  it('BackgroundTaskTracker keeps backgroundWait=1 when a late nudge arrives after turn_duration', () => {
    const agentDispatch = (uuid: string, toolUseId: string): TranscriptEvent => ({
      type: 'assistant',
      uuid,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { description: 'review', prompt: 'run' } }],
      },
    } as TranscriptEvent);
    const agentLaunchAck = (uuid: string, toolUseId: string, agentId: string): TranscriptEvent => ({
      type: 'user',
      uuid,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nThe agent is working in the background.`,
        }],
      },
    } as TranscriptEvent);
    for (const isMeta of [false, true]) {
      const tracker = new BackgroundTaskTracker();
      tracker.observe(mkUser('u1', '后台 Agent 回合已收尾后的迟到 nudge', ts(0.5)));
      tracker.observe(agentDispatch('a_dispatch', 'tu-agent'));
      tracker.observe(agentLaunchAck('ack', 'tu-agent', 'agent-bg-1'));
      tracker.observe(mkEmptyEndTurnAssistant('a_empty', 'ack', ts(10)));
      tracker.observe(mkTurnDuration('td1', 'a_empty', ts(10.5)));
      expect(tracker.pending()).toBe(1);
      expect(tracker.backgroundWait()).toBe(1);
      tracker.observe(mkNudge('n_late', 'td1', ts(11), { isMeta }));
      // The duration-closed main turn must stay ended: the background-wait
      // indicator remains and the live agent is still tracked.
      expect(tracker.pending()).toBe(1);
      expect(tracker.backgroundWait()).toBe(1);
      expect((tracker as unknown as { promptSeq: number }).promptSeq).toBe(1);
    }
  });

  it('BackgroundTurnAuthorityHold stays IDLE when a late nudge arrives after turn_duration', () => {
    for (const isMeta of [false, true]) {
      const hold = new BackgroundTurnAuthorityHold();
      const pairer = new LegacyAgentAckPairer();
      hold.onForegroundTurnStarted({
        turnId: 'om_r3_late',
        caller: { senderType: 'user', requestUserOpenId: 'ou_fixture', requestLarkAppId: 'app_fixture' },
      });
      applyClaudeTranscriptEventToAuthorityHold(hold, mkEmptyEndTurnAssistant('a_empty', 'u1', ts(10)), pairer, T0_MS + 10_000);
      applyClaudeTranscriptEventToAuthorityHold(hold, mkTurnDuration('td1', 'a_empty', ts(10.5)), pairer, T0_MS + 10_500);
      expect(hold.phase()).toBe('IDLE');
      const transition = applyClaudeTranscriptEventToAuthorityHold(
        hold,
        mkNudge('n_late', 'td1', ts(11), { isMeta }),
        pairer,
        T0_MS + 11_000,
      );
      expect(transition.action).toBe('none');
      expect(hold.phase()).toBe('IDLE');
    }
  });
});

describe('R4 segment boundary: an old duration flag must clear when a new segment starts (#4566)', () => {
  // The authoritative-close flag from a PREVIOUS turn's turn_duration must not
  // leak into a later segment that starts via a main-thread api-request or a
  // non-terminal assistant record (tool_use / wake activity), nor into a new
  // provisional end_turn after the duration. The R3 late-nudge shape
  // (duration directly followed by the nudge with no segment activity) stays
  // closed and is covered by the R3 cases above.
  const taskNotification = (uuid: string, at: string): TranscriptEvent => ({
    type: 'user',
    uuid,
    timestamp: at,
    message: {
      role: 'user',
      content: '<task-notification>\n<task-id>agent-bg-1</task-id>\n<tool-use-id>tu-old</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>',
    },
  });
  const agentDispatch = (uuid: string, toolUseId: string): TranscriptEvent => ({
    type: 'assistant',
    uuid,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { description: 'review', prompt: 'run' } }],
    },
  } as TranscriptEvent);
  const agentLaunchAck = (uuid: string, toolUseId: string, agentId: string): TranscriptEvent => ({
    type: 'user',
    uuid,
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nThe agent is working in the background.`,
      }],
    },
  } as TranscriptEvent);

  it('claudeInterruptedWork reopens for a new-turn nudge after api-request or assistant segment activity', () => {
    for (const segment of ['api-request', 'non-terminal-assistant'] as const) {
      for (const isMeta of [false, true]) {
        const events: TranscriptEvent[] = [
          mkUser('u_old', '旧回合 prompt', ts(0.5)),
          mkEmptyEndTurnAssistant('a_old_empty', 'u_old', ts(10)),
          mkTurnDuration('td_old', 'a_old_empty', ts(10.5)),
        ];
        if (segment === 'api-request') {
          events.push(mkApiRequest(ts(11), 'req-new-segment'));
        } else {
          // Wake notification then a tool_use assistant record (non-terminal).
          events.push(taskNotification('tn_wake', ts(10.8)));
          events.push(mkAssistantToolUse('a_new_tool', 'td_old', 'tu-new', 'Agent', ts(11), { prompt: 'next' }));
        }
        events.push(mkEmptyEndTurnAssistant('a_new_empty', segment === 'api-request' ? 'req-new-segment' : 'a_new_tool', ts(11.5)));
        events.push(mkNudge('n_new', 'a_new_empty', ts(12), { isMeta }));
        const work = claudeInterruptedWork(events, T0_MS + 120_000);
        expect(work.turnOpen, `segment=${segment} isMeta=${isMeta}`).toBe(true);
      }
    }
  });

  it('claudeInterruptedWork reopens for a new provisional end_turn that follows an old duration with no other signal', () => {
    for (const isMeta of [false, true]) {
      const events = [
        mkTurnDuration('td_old', 'a_old_empty', ts(10.5)),
        mkEmptyEndTurnAssistant('a_new_empty', 'td_old', ts(11)),
        mkNudge('n_new', 'a_new_empty', ts(11.2), { isMeta }),
      ];
      expect(claudeInterruptedWork(events, T0_MS + 120_000).turnOpen).toBe(true);
    }
  });

  it('BackgroundTaskTracker clears backgroundWait for a new-turn nudge after api-request or assistant segment activity', () => {
    for (const segment of ['api-request', 'non-terminal-assistant'] as const) {
      for (const isMeta of [false, true]) {
        const tracker = new BackgroundTaskTracker();
        tracker.observe(mkUser('u_old', '旧回合启动后台 Agent', ts(0.5)));
        tracker.observe(agentDispatch('a_dispatch', 'tu-agent'));
        tracker.observe(agentLaunchAck('ack', 'tu-agent', 'agent-bg-1'));
        tracker.observe(mkEmptyEndTurnAssistant('a_old_empty', 'ack', ts(10)));
        tracker.observe(mkTurnDuration('td_old', 'a_old_empty', ts(10.5)));
        expect(tracker.pending()).toBe(1);
        expect(tracker.backgroundWait()).toBe(1);

        if (segment === 'api-request') {
          tracker.observe(mkApiRequest(ts(11), 'req-new-segment'));
        } else {
          // Notification omitted: tail window only shows the assistant activity.
          tracker.observe(mkAssistantToolUse('a_new_tool', 'td_old', 'tu-new', 'Agent', ts(11), { prompt: 'next' }));
        }
        tracker.observe(mkEmptyEndTurnAssistant('a_new_empty', segment === 'api-request' ? 'req-new-segment' : 'a_new_tool', ts(11.5)));
        tracker.observe(mkNudge('n_new', 'a_new_empty', ts(12), { isMeta }));

        expect(tracker.pending(), `segment=${segment} isMeta=${isMeta} pending`).toBe(1);
        expect(tracker.backgroundWait(), `segment=${segment} isMeta=${isMeta} wait`).toBe(0);
        expect((tracker as unknown as { promptSeq: number }).promptSeq, `segment=${segment}`).toBe(1);
      }
    }
  });

  it('BackgroundTaskTracker reopens for a new provisional end_turn after an old duration', () => {
    for (const isMeta of [false, true]) {
      const tracker = new BackgroundTaskTracker();
      tracker.observe(mkUser('u_old', '后台 Agent 跨回合', ts(0.5)));
      tracker.observe(agentDispatch('a_dispatch', 'tu-agent'));
      tracker.observe(agentLaunchAck('ack', 'tu-agent', 'agent-bg-1'));
      tracker.observe(mkTurnDuration('td_old', 'a_old_empty', ts(10.5)));
      expect(tracker.backgroundWait()).toBe(1);
      tracker.observe(mkEmptyEndTurnAssistant('a_new_empty', 'td_old', ts(11)));
      tracker.observe(mkNudge('n_new', 'a_new_empty', ts(11.2), { isMeta }));
      expect(tracker.pending()).toBe(1);
      expect(tracker.backgroundWait()).toBe(0);
    }
  });
});
