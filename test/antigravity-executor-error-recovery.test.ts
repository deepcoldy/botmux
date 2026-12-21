import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ANTIGRAVITY_PROVIDER_ERROR_CODES,
  AntigravityNativeQuotaLog,
  classifyAntigravityExecutorError,
  currentAntigravityNativeExecutorError,
  currentAntigravityNativeQuota,
  evaluateAntigravityExecutorErrorSettlement,
  ingestAntigravityNativeLogLine,
  isAntigravityProviderErrorCode,
  type AntigravityNativeExecutorError,
  type AntigravityNativeLogState,
} from '../src/services/antigravity-native-quota.js';
import {
  bridgeGateInputForTurn,
  hasDeliveredFinalBridgeMarker,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { clearAntigravityTranscriptTurnState } from '../src/services/antigravity-transcript.js';
import { isProviderRecoveryCli } from '../src/services/provider-recovery-policy.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const INPUT_LINE = (text: string, ts = 'I1221 07:57:37.335000') =>
  `${ts} 13864 input_loop.go:151] HandleUserInput called with text: ${JSON.stringify(text)}`;

const STREAM_RESPONSE_LINE = (ts = 'I1221 08:00:53.380917') =>
  `${ts} 93393 http_helpers.go:844] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x645eb7fa653c0cef ResponseID: sNwoa_GdC_mx694Pt8-QuAs`;

const EXECUTOR_404_LINE = (ts = 'E1221 08:01:11.208229') =>
  `${ts} 93393 errorreport.go:271] agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.`;

const EXECUTOR_CANCEL_LINE = (ts = 'E1221 08:01:15.000000') =>
  `${ts} 93393 errorreport.go:271] agent executor error: generating and executing: context canceled`;

const EXECUTOR_GENERIC_429_LINE = (ts = 'E1221 08:01:16.000000') =>
  `${ts} 93393 errorreport.go:271] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).`;

const EXECUTOR_QUOTA_LINE = (ts = 'E1221 08:02:00.000000', wait = '3h') =>
  `${ts} 93393 errorreport.go:271] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in ${wait}.`;

describe('classifyAntigravityExecutorError', () => {
  it('classifies transient upstream failures including HTTP 404 NOT_FOUND and 5xx as retryable', () => {
    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.',
    )).toEqual({ errorCode: 'provider_server_error', retryable: true });

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (Unavailable, HTTP 503): service unavailable',
    )).toEqual({ errorCode: 'provider_server_error', retryable: true });

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (Internal, HTTP 500): INTERNAL (code 500)',
    )).toEqual({ errorCode: 'provider_server_error', retryable: true });

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (DeadlineExceeded, HTTP 504): context deadline exceeded',
    )).toEqual({ errorCode: 'provider_server_error', retryable: true });

    expect(classifyAntigravityExecutorError(
      'generating and executing: unexpected EOF while reading stream',
    )).toEqual({ errorCode: 'provider_unexpected_eof', retryable: true });

    expect(classifyAntigravityExecutorError(
      'generating and executing: read tcp: connection reset by peer',
    )).toEqual({ errorCode: 'provider_unexpected_eof', retryable: true });
  });

  it('classifies auth, permission, and invalid request failures as non-retryable', () => {
    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (Unauthenticated, HTTP 401): token expired',
    )).toEqual({ errorCode: 'provider_authentication_failed', retryable: false });

    expect(classifyAntigravityExecutorError(
      'error getting token source: You are not logged into Antigravity.',
    )).toEqual({ errorCode: 'provider_authentication_failed', retryable: false });

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (PermissionDenied, HTTP 403): forbidden',
    )).toEqual({ errorCode: 'provider_permission_denied', retryable: false });

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (InvalidArgument, HTTP 400): bad payload',
    )).toEqual({ errorCode: 'provider_invalid_request', retryable: false });

    expect(classifyAntigravityExecutorError(
      'generating and executing: HTTP 422 unprocessable entity',
    )).toEqual({ errorCode: 'provider_invalid_request', retryable: false });
  });

  it('ignores 429 quota/rate-limit refusals, user cancellations, and unrelated local errors', () => {
    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED (code 429): Individual quota reached.',
    )).toBeUndefined();

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (ResourceExhausted, HTTP 429): Resource has been exhausted',
    )).toBeUndefined();

    expect(classifyAntigravityExecutorError(
      'generating and executing: context canceled',
    )).toBeUndefined();

    expect(classifyAntigravityExecutorError(
      'generating and executing: transport error (Canceled, code 1): cancelled by user',
    )).toBeUndefined();

    expect(classifyAntigravityExecutorError(
      'local tool execution failed: ENOENT',
    )).toBeUndefined();
  });
});

describe('Antigravity native log executor error correlation', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('correlates 404 executor error with the exact HandleUserInput and records prior stream response timestamp', () => {
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    ingestAntigravityNativeLogLine(state, INPUT_LINE('review MR !102'), refNow);
    ingestAntigravityNativeLogLine(state, STREAM_RESPONSE_LINE('I1221 08:00:53.380917'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);

    const err = currentAntigravityNativeExecutorError(state, 'review MR !102');
    expect(err).toEqual(expect.objectContaining({
      nativeEpisodeKey: 'log:E1221 08:01:11.208229',
      errorCode: 'provider_server_error',
      retryable: true,
      inputSequence: 1,
    }));
    expect(err?.lastSuccessAtMs).toBeTypeOf('number');
    expect(err?.occurredAtMs).toBeTypeOf('number');
    expect(err!.occurredAtMs!).toBeGreaterThan(err!.lastSuccessAtMs!);
    expect(currentAntigravityNativeExecutorError(state, 'different input')).toBeUndefined();
    expect(currentAntigravityNativeQuota(state, 'review MR !102')).toBeUndefined();
  });

  it('clears executorError when agy internally recovers with a subsequent streamGenerateContent response', () => {
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task A')).toBeDefined();

    ingestAntigravityNativeLogLine(state, STREAM_RESPONSE_LINE('I1221 08:01:14.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task A')).toBeUndefined();
  });

  it('clears a lingering executorError when a later context canceled or generic 429 supersedes it on the same input', () => {
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);

    const cancelState: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(cancelState, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(cancelState, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(cancelState, 'task A')).toBeDefined();
    ingestAntigravityNativeLogLine(cancelState, EXECUTOR_CANCEL_LINE('E1221 08:01:15.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(cancelState, 'task A')).toBeUndefined();

    const rateLimitState: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(rateLimitState, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(rateLimitState, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(rateLimitState, 'task A')).toBeDefined();
    ingestAntigravityNativeLogLine(rateLimitState, EXECUTOR_GENERIC_429_LINE('E1221 08:01:16.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(rateLimitState, 'task A')).toBeUndefined();
  });

  it('clears executorError on the next HandleUserInput and keeps 429 quota refusals on the quota path', () => {
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task A')).toBeDefined();

    ingestAntigravityNativeLogLine(state, INPUT_LINE('task B'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task A')).toBeUndefined();
    expect(currentAntigravityNativeExecutorError(state, 'task B')).toBeUndefined();

    ingestAntigravityNativeLogLine(state, EXECUTOR_QUOTA_LINE('E1221 08:02:00.000000', '2h'), refNow);
    expect(currentAntigravityNativeQuota(state, 'task B')?.nativeEpisodeKey).toBe('log:E1221 08:02:00.000000');
    expect(currentAntigravityNativeExecutorError(state, 'task B')).toBeUndefined();
  });

  it('ignores executor errors logged before the first HandleUserInput', () => {
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:11.208229'));
    expect(state.executorError).toBeUndefined();
  });

  it('reads executor errors incrementally from disk via AntigravityNativeQuotaLog', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-exec-err-'));
    tempDirs.push(root);
    const reader = new AntigravityNativeQuotaLog('sess-404', root);
    mkdirSync(dirname(reader.path), { recursive: true });
    writeFileSync(reader.path, `${INPUT_LINE('check mr')}\n${STREAM_RESPONSE_LINE()}\n${EXECUTOR_404_LINE()}\n`);

    const state = reader.read();
    const err = currentAntigravityNativeExecutorError(state, 'check mr');
    expect(err).toEqual(expect.objectContaining({
      nativeEpisodeKey: 'log:E1221 08:01:11.208229',
      errorCode: 'provider_server_error',
      retryable: true,
    }));
  });
});

describe('evaluateAntigravityExecutorErrorSettlement', () => {
  const sampleError: AntigravityNativeExecutorError = {
    nativeEpisodeKey: 'log:E1221 08:01:11.208229',
    errorCode: 'provider_server_error',
    retryable: true,
    summary: 'NOT_FOUND (code 404): Requested entity was not found.',
    inputSequence: 2,
    occurredAtMs: 1_700_000_010_000,
    lastSuccessAtMs: 1_700_000_000_000,
  };

  const baseInput = () => ({
    executorError: sampleError,
    consumedEpisodeKeys: new Set<string>(),
    hasQuotaRefusal: false,
    adoptMode: false,
    restoredFromJournal: false,
    ownerMatchesWrittenTurn: true,
    minInputSequence: 1,
    writtenAtMs: 1_700_000_000_000,
    hasProvisionalFinal: false,
    hasDeliveredFinalMarker: false,
    screenBusy: false,
    programStatusBlocked: false,
    programStatusHeldWorking: false,
    backgroundWorkHolds: false,
    idleObserved: true,
  });

  it('settles as failed when all guards pass and no final reply was delivered', () => {
    expect(evaluateAntigravityExecutorErrorSettlement(baseInput())).toEqual({
      settle: 'failed',
      error: sampleError,
    });
  });

  it('settles as completed_delivered when an explicit final reply already landed before the trailing error', () => {
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      hasDeliveredFinalMarker: true,
    })).toEqual({
      settle: 'completed_delivered',
      error: sampleError,
    });
  });

  it.each([
    ['missing error', { executorError: undefined }],
    ['already consumed episode', { consumedEpisodeKeys: new Set([sampleError.nativeEpisodeKey]) }],
    ['active quota refusal', { hasQuotaRefusal: true }],
    ['adopt mode', { adoptMode: true }],
    ['journal-restored turn', { restoredFromJournal: true }],
    ['written turn mismatch', { ownerMatchesWrittenTurn: false }],
    ['stale log inputSequence not newer than pre-write watermark', { minInputSequence: 2 }],
    ['stale error timestamp older than write time', { writtenAtMs: 1_700_000_250_000 }],
    ['provisional final present', { hasProvisionalFinal: true }],
    ['screen still busy', { screenBusy: true }],
    ['program-status blocked', { programStatusBlocked: true }],
    ['program-status still working', { programStatusHeldWorking: true }],
    ['background work pending', { backgroundWorkHolds: true }],
    ['idle not observed yet', { idleObserved: false }],
  ])('fails closed when %s', (_label, overrides) => {
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      ...overrides,
    })).toEqual({ settle: 'none' });
  });
});

describe('worker quiet tick Antigravity executor error integration', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function buildQuietTickHarness(opts: {
    sessionId: string;
    logContent: string;
    turnId: string;
    inputText: string;
    markTimeMs: number;
    minInputSequence?: number;
    writtenAtMs?: number;
    markers?: BridgeSendMarker[];
  }) {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-worker-404-'));
    tempDirs.push(root);
    const reader = new AntigravityNativeQuotaLog(opts.sessionId, root);
    mkdirSync(dirname(reader.path), { recursive: true });
    writeFileSync(reader.path, opts.logContent);

    const queue = new CodexBridgeQueue();
    queue.mark(opts.turnId, opts.inputText, opts.markTimeMs);
    queue.ingest([{
      uuid: 'u-1',
      timestampMs: opts.markTimeMs + 100,
      kind: 'user',
      text: opts.inputText,
    }]);

    const drainedTerminals: Array<{
      turnId: string;
      status?: string;
      errorCode?: string;
      retryable?: boolean;
      summary?: string;
      lastSuccessAtMs?: number;
    }> = [];
    const consumedKeys = new Set<string>();
    const scope: Record<string, unknown> = {
      sessionId: opts.sessionId,
      cliAdapter: {
        id: 'antigravity',
        busyPattern: /(?:^|\n)[ \t]*esc to cancel(?:\s|$)/i,
        readyPattern: /\? for shortcuts/i,
      },
      effectiveBackendType: 'pty',
      backend: { fake: true },
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, chatId: 'oc_chat', rootMessageId: 'om_root' },
      antigravityPendingRebind: false,
      antigravityObservedWorkingOwner: undefined,
      antigravityInterruptedViewport: undefined,
      antigravityInterruptedFallbackWatchdog: { observe: () => false },
      antigravityQuietCandidateKey: undefined,
      antigravityQuietCandidateCompleteOffset: undefined,
      antigravityQuietCandidateAgeKey: undefined,
      antigravityQuietCandidateAgeOffset: undefined,
      antigravityQuietCandidateFirstSeenAtMs: undefined,
      antigravityQuietFooterTaskHolds: new WeakMap(),
      antigravityFooterSubagents: 0,
      antigravityHeldForFooterSubagents: false,
      structuredBridgeDriverState: {},
      codexBridgeQueue: queue,
      isPromptReady: true,
      idleDetector: {
        programStatusBlock: () => undefined,
        programStatusHeldWorking: () => false,
      },
      antigravityNativeQuotaLog: reader,
      consumedAntigravityExecutorErrorKeys: consumedKeys,
      rememberConsumedAntigravityExecutorErrorKey: (k: string) => consumedKeys.add(k),
      cliSpawnGeneration: 1,
      lastWrittenCliInputSpawnGen: 1,
      lastWrittenCliInputWebSubmitGen: 0,
      webTerminalSubmitGeneration: 0,
      lastWrittenCliInputRawGen: 0,
      rawInputWriteGeneration: 0,
      lastWrittenCliInputAtMs: opts.writtenAtMs ?? 0,
      lastWrittenAntigravityLogInputSequence: opts.minInputSequence,
      lastWrittenCliInput: { turnId: opts.turnId, content: opts.inputText },
      structuredBridgeIs: (id: string) => id === 'antigravity',
      antigravityBridgeState: () => scope.structuredBridgeDriverState,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => '⚠ NOT_FOUND (code 404): Requested entity was not found.\nError ID: abc-215\n────\n>\n────\n? for shortcuts',
      busyProbeRegion: (s: string) => s,
      isRemoteBackendType: () => false,
      parseAntigravityFooterEvidence: () => ({ counts: { tasks: 0, subagents: 0 } }),
      parseAntigravityFooterBackgroundTasks: () => 0,
      isAntigravityInterruptedScreen: () => false,
      isAntigravityIdleComposerScreen: () => true,
      hasAntigravityPendingTasks: () => false,
      zeroPromptTerminalSync: () => false,
      clearAntigravityTranscriptTurnState,
      currentAntigravityNativeExecutorError,
      evaluateAntigravityExecutorErrorSettlement,
      readAntigravityNativeQuota: () => undefined,
      readSendMarkers: () => opts.markers ?? [],
      hasDeliveredFinalBridgeMarker,
      bridgeGateInputForTurn,
      log: vi.fn(),
      emitReadyCodexTurns: () => {
        for (const turn of queue.drainEmittable()) {
          drainedTerminals.push({
            turnId: turn.turnId,
            status: turn.terminalStatus,
            errorCode: turn.terminalErrorCode,
            retryable: turn.terminalRetryable,
            summary: turn.terminalErrorSummary,
            lastSuccessAtMs: turn.providerLastSuccessAtMs,
          });
        }
      },
    };
    scope.attributableExplicitReplyMarkersForTurnWindow = loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', scope);
    scope.currentAntigravityWrittenInput = loadWorkerFunction('currentAntigravityWrittenInput', scope);
    scope.readAntigravityNativeExecutorError = loadWorkerFunction('readAntigravityNativeExecutorError', scope);
    const maybeFlush = loadWorkerFunction<() => void>('maybeFlushAntigravityTrailingFinalOnQuietTick', scope);
    return { scope, queue, consumedKeys, drainedTerminals, maybeFlush };
  }

  it('settles a stalled 404 turn once with retryable=true and never replays after restart without a new write', () => {
    const { scope, consumedKeys, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-worker-404',
      logContent: `${INPUT_LINE('review mr 102')}\n${STREAM_RESPONSE_LINE()}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_404',
      inputText: 'review mr 102',
      markTimeMs: 1_700_000_000_000,
      minInputSequence: 0,
    });

    maybeFlush();
    expect(drainedTerminals).toHaveLength(1);
    expect(drainedTerminals[0]).toEqual(expect.objectContaining({
      turnId: 'om_404',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    }));
    expect(drainedTerminals[0]!.summary).toContain('NOT_FOUND (code 404)');
    expect(drainedTerminals[0]!.lastSuccessAtMs).toBeTypeOf('number');

    // Second tick on the same episode is a no-op.
    maybeFlush();
    expect(drainedTerminals).toHaveLength(1);

    // After a restart (no written input in this spawn generation), the old log
    // error is never read even if the episode set was reset.
    consumedKeys.clear();
    scope.cliSpawnGeneration = 2;
    const readExec = scope.readAntigravityNativeExecutorError as () => AntigravityNativeExecutorError | undefined;
    expect(readExec()).toBeUndefined();
  });

  it('does not kill a new identical-text turn after reconnect with a stale pre-write 404 from the persistent log', () => {
    // Persistent tmux agy still has an earlier "继续" + 404 at inputSequence=1.
    // The reconnected worker sampled minInputSequence=1 before writing the new
    // "继续" turn, and glog has not flushed the new HandleUserInput yet.
    const { queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-worker-stale',
      logContent: `${INPUT_LINE('继续')}\n${EXECUTOR_404_LINE('E1221 08:01:11.208229')}\n`,
      turnId: 'om_new_after_restart',
      inputText: '继续',
      markTimeMs: 1_700_000_300_000,
      minInputSequence: 1,
      writtenAtMs: 1_700_000_300_000,
    });

    maybeFlush();
    expect(drainedTerminals).toHaveLength(0);
    expect(queue.peek()).toHaveLength(1);
  });

  it('settles cleanly as completed instead of failing or wedging when a final reply was already delivered before a trailing 404', () => {
    const markTimeMs = 1_700_000_000_000;
    const markers: BridgeSendMarker[] = [{
      sessionId: 'sess-worker-delivered',
      turnId: 'om_sent_final',
      sentAtMs: markTimeMs + 500,
      deliveryKind: 'current_session_send',
      responseKind: 'final',
      messageId: 'om_final_msg',
      targetChatId: 'oc_chat',
      targetRootMessageId: 'om_root',
      targetSessionId: 'sess-worker-delivered',
      deliveryReceipt: {
        status: 'delivered',
        messages: [{ messageId: 'om_final_msg', kind: 'primary' }],
      },
    }];
    const { queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-worker-delivered',
      logContent: `${INPUT_LINE('ship it')}\n${STREAM_RESPONSE_LINE()}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_sent_final',
      inputText: 'ship it',
      markTimeMs,
      minInputSequence: 0,
      markers,
    });

    maybeFlush();
    expect(drainedTerminals).toHaveLength(1);
    expect(drainedTerminals[0]).toEqual(expect.objectContaining({
      turnId: 'om_sent_final',
      status: 'completed',
    }));
    expect(queue.peek()).toHaveLength(0);
  });
});

describe('isProviderRecoveryCli & isAntigravityProviderErrorCode', () => {
  it('enables window-paced providerRecovery for claude-code and antigravity only', () => {
    expect(isProviderRecoveryCli('claude-code')).toBe(true);
    expect(isProviderRecoveryCli('antigravity')).toBe(true);
    expect(isProviderRecoveryCli('codex')).toBe(false);
    expect(isProviderRecoveryCli('opencode')).toBe(false);
    expect(isProviderRecoveryCli(undefined)).toBe(false);
  });

  it('matches only the closed set of Antigravity provider error codes', () => {
    for (const code of ANTIGRAVITY_PROVIDER_ERROR_CODES) {
      expect(isAntigravityProviderErrorCode(code)).toBe(true);
    }
    expect(isAntigravityProviderErrorCode('antigravity_turn_superseded')).toBe(false);
    expect(isAntigravityProviderErrorCode('antigravity_conversation_retired')).toBe(false);
    expect(isAntigravityProviderErrorCode('execution_failed')).toBe(false);
    expect(isAntigravityProviderErrorCode(undefined)).toBe(false);
  });
});
