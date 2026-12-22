import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ANTIGRAVITY_PROVIDER_ERROR_CODES,
  AntigravityNativeQuotaLog,
  AntigravityTurnWriteWatermarks,
  antigravityTurnWriteKey,
  classifyAntigravityExecutorError,
  currentAntigravityNativeExecutorEpisode,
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

const EXECUTOR_503_LINE = (detail: string) =>
  `E1221 08:01:12.208229 93393 errorreport.go:271] agent executor error: ${detail}`;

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

    for (const detail of [
      'local tool execution failed: ENOENT',
      'local tool execution failed: unexpected EOF while decoding /tmp/config.json',
      'local tool execution failed: broken pipe writing child stdin',
      'local tool execution failed: HTTP 503 from local development server',
    ]) {
      expect(classifyAntigravityExecutorError(detail)).toBeUndefined();
    }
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
    expect(err?.occurredAtMs).toBeTypeOf('number');
    expect(err).not.toHaveProperty('lastSuccessAtMs');
    expect(currentAntigravityNativeExecutorError(state, 'different input')).toBeUndefined();
    expect(currentAntigravityNativeQuota(state, 'review MR !102')).toBeUndefined();
  });

  it('keeps executorError when an unassociated streamGenerateContent ResponseID follows it', () => {
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    const before = currentAntigravityNativeExecutorError(state, 'task A');
    expect(before).toBeDefined();

    // The log marker has no input/turn/task id: a subagent response must not
    // masquerade as the main turn's internal recovery.
    ingestAntigravityNativeLogLine(state, STREAM_RESPONSE_LINE('I1221 08:01:14.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task A')).toEqual(before);
    expect(before).not.toHaveProperty('lastSuccessAtMs');
  });

  it('keeps the main provider diagnostic but disables retry after later cancellation or generic 429', () => {
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);

    const cancelState: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(cancelState, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(cancelState, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(cancelState, 'task A')).toBeDefined();
    ingestAntigravityNativeLogLine(cancelState, EXECUTOR_CANCEL_LINE('E1221 08:01:15.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(cancelState, 'task A')?.retryable).toBe(false);

    const rateLimitState: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(rateLimitState, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(rateLimitState, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(rateLimitState, 'task A')).toBeDefined();
    ingestAntigravityNativeLogLine(rateLimitState, EXECUTOR_GENERIC_429_LINE('E1221 08:01:16.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(rateLimitState, 'task A')?.retryable).toBe(false);
  });

  it('does not re-arm recovery when a cancel precedes a late same-input provider error', () => {
    // Reverse ordering of the case above: cancel is observed first, then a late
    // classified 503/404 arrives after the native terminal was lost. The cancel
    // latch must fence the late error so it cannot dispatch [BOTMUX_RECOVERY].
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_CANCEL_LINE('E1221 08:01:15.000000'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:19.000000'), refNow);

    const error = currentAntigravityNativeExecutorError(state, 'task A');
    expect(error).toMatchObject({ errorCode: 'provider_server_error', retryable: false });
    const decision = evaluateAntigravityExecutorErrorSettlement({
      executorError: error,
      consumedEpisodeKeys: new Set<string>(), hasQuotaRefusal: false, adoptMode: false,
      restoredFromJournal: false, ownerMatchesWrittenTurn: true,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    });
    expect(decision).toEqual({ settle: 'failed', error });
    if (decision.settle === 'failed') expect(decision.error.retryable).toBe(false);

    // The fence resets on the next input, so a genuinely new turn can retry.
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task B'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:02:00.000000'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task B')?.retryable).toBe(true);
  });

  it('keeps quota ownership when a same-input provider error follows the quota refusal', () => {
    // quota -> 503 ordering: the later non-quota error must not erase state.quota
    // or convert the input into ordinary retryable providerRecovery.
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_QUOTA_LINE('E1221 08:02:00.000000', '2h'), refNow);
    expect(currentAntigravityNativeQuota(state, 'task A')).toBeDefined();

    ingestAntigravityNativeLogLine(
      state,
      'E1221 08:02:09.000000 93393 errorreport.go:271] agent executor error: generating and executing: transport error (Unavailable, HTTP 503): service unavailable',
      refNow,
    );

    const quota = currentAntigravityNativeQuota(state, 'task A');
    const error = currentAntigravityNativeExecutorError(state, 'task A');
    expect(quota).toBeDefined();
    expect(error).toMatchObject({ errorCode: 'provider_server_error', retryable: false });
    expect(evaluateAntigravityExecutorErrorSettlement({
      executorError: error,
      consumedEpisodeKeys: new Set<string>(), hasQuotaRefusal: Boolean(quota), adoptMode: false,
      restoredFromJournal: false, ownerMatchesWrittenTurn: true,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    })).toEqual({ settle: 'none' });
  });

  it.each([
    ['generic 429', EXECUTOR_GENERIC_429_LINE('E1221 08:01:03.000000')],
    ['local tool failure', 'E1221 08:01:03.000000 93393 errorreport.go:271] agent executor error: local tool execution failed: ENOENT missing'],
    ['auth 401', 'E1221 08:01:03.000000 93393 errorreport.go:271] agent executor error: generating and executing: transport error (Unauthenticated, HTTP 401): token expired'],
  ])('keeps the per-input recovery fence monotonic after %s then a retryable 503', (_label, firstLine) => {
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, firstLine, refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_503_LINE('generating and executing: transport error (Unavailable, HTTP 503): late'), refNow);
    // A later retryable classifier result must not re-arm recovery for the input.
    expect(currentAntigravityNativeExecutorError(state, 'task A')).toMatchObject({ retryable: false });

    // Only the next HandleUserInput opens a fresh recovery authority.
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task B'), refNow);
    ingestAntigravityNativeLogLine(state, 'E1221 08:02:09.000000 93393 errorreport.go:271] agent executor error: generating and executing: transport error (Unavailable, HTTP 503): new input', refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task B')?.retryable).toBe(true);
  });

  it('withholds a late quota refusal from the quota state machine after cancellation', () => {
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_CANCEL_LINE('E1221 08:01:15.000000'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_QUOTA_LINE('E1221 08:01:19.000000', '2h'), refNow);
    // The diagnostic may remain, but quota ownership must not be handed back.
    expect(currentAntigravityNativeQuota(state, 'task A')).toBeUndefined();
    expect(state.quota).toBeDefined();
  });

  it('rejects a closest-year future-mapped old log through the cross-generation freshness bound', () => {
    const readNow = Date.UTC(2026, 11, 22, 12, 0, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    // January glog timestamps carry no year; closest-year maps them to 2027 when
    // read in December 2026, which must not count as a fresh post-write input.
    ingestAntigravityNativeLogLine(state, INPUT_LINE('old', 'I0101 00:00:01.000000'), readNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E0101 00:00:02.000000'), readNow);
    const error = currentAntigravityNativeExecutorError(state, 'old')!;
    expect(error.inputOccurredAtMs).toBeGreaterThan(readNow); // demonstrates the mapping
    expect(evaluateAntigravityExecutorErrorSettlement({
      executorError: error,
      consumedEpisodeKeys: new Set<string>(), hasQuotaRefusal: false, adoptMode: false,
      restoredFromJournal: false, ownerMatchesWrittenTurn: true,
      minLogGeneration: 99, writtenAtMs: readNow - 1000, observedAtMs: readNow,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    })).toEqual({ settle: 'none' });
  });

  it.each([
    ['observedAtMs + 3000 future drift', 3_000, 'none'],
    ['one millisecond over the read instant', 1, 'none'],
    ['equal to the read instant', 0, 'failed'],
  ])('cross-generation time bound: %s', (_label, futureMs, expectedSettle) => {
    const readNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A', 'I1221 08:00:01.000000'), readNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:00:02.000000'), readNow);
    const error = currentAntigravityNativeExecutorError(state, 'task A')!;
    const inputAt = error.inputOccurredAtMs!;
    const decision = evaluateAntigravityExecutorErrorSettlement({
      executorError: error,
      consumedEpisodeKeys: new Set<string>(), hasQuotaRefusal: false, adoptMode: false,
      restoredFromJournal: false, ownerMatchesWrittenTurn: true,
      minLogGeneration: 99,
      writtenAtMs: inputAt - 10_000,
      observedAtMs: inputAt - futureMs,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    });
    expect(decision.settle).toBe(expectedSettle);
  });

  it.each(['context canceled', 'context cancelled'])('latches the cancel fence for the %s spelling', spelling => {
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(
      state,
      `E1221 08:01:15.000000 93393 errorreport.go:271] agent executor error: generating and executing: ${spelling}`,
      refNow,
    );
    // A late quota line must not upgrade the cancel fence back to quota ownership.
    ingestAntigravityNativeLogLine(state, EXECUTOR_QUOTA_LINE('E1221 08:01:19.000000', '2h'), refNow);
    expect(state.recoveryFence).toMatchObject({ sequence: 1, reason: 'cancel' });
    expect(currentAntigravityNativeQuota(state, 'task A')).toBeUndefined();
  });

  it('blocks automatic recovery without discarding the provider diagnostic when a later executor error is unclassified/local', () => {
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    ingestAntigravityNativeLogLine(state, INPUT_LINE('task A'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_404_LINE('E1221 08:01:11.208229'), refNow);
    expect(currentAntigravityNativeExecutorError(state, 'task A')?.retryable).toBe(true);

    // No turn/task id proves whether this belongs to the main turn or a
    // subagent. Preserve the main error for settlement, but fail closed on retry.
    ingestAntigravityNativeLogLine(
      state,
      'E1221 08:01:15.000000 93393 errorreport.go:271] agent executor error: local tool execution failed: ENOENT',
      refNow,
    );
    const error = currentAntigravityNativeExecutorError(state, 'task A');
    expect(error).toMatchObject({ errorCode: 'provider_server_error', retryable: false });
    expect(evaluateAntigravityExecutorErrorSettlement({
      executorError: error,
      consumedEpisodeKeys: new Set<string>(), hasQuotaRefusal: false, adoptMode: false,
      restoredFromJournal: false, ownerMatchesWrittenTurn: true,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    })).toEqual({ settle: 'failed', error });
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

  it('masks provider credentials before the structured Channel B failure fallback', async () => {
    const secret = 'bmx_test_credential_123456';
    const state: AntigravityNativeLogState = { inputSequence: 0 };
    const refNow = Date.UTC(2026, 11, 21, 8, 5, 0);
    ingestAntigravityNativeLogLine(state, INPUT_LINE('sensitive upstream failure'), refNow);
    ingestAntigravityNativeLogLine(state, EXECUTOR_503_LINE(
      `generating and executing: transport error (Unavailable, HTTP 503): Bearer ${secret} `
      + `https://provider.invalid/stream?access_token=${secret}`,
    ), refNow);
    const error = currentAntigravityNativeExecutorError(state, 'sensitive upstream failure')!;
    expect(error.summary).toContain('HTTP 503');
    expect(error.summary).not.toContain(secret);

    const queue = new CodexBridgeQueue();
    queue.mark('om_sensitive', 'sensitive upstream failure', 1);
    queue.ingest([
      { uuid: 'u-sensitive', timestampMs: 2, kind: 'user', text: 'sensitive upstream failure' },
      {
        uuid: 'e-sensitive', timestampMs: 3, kind: 'turn_aborted', text: '', terminalStatus: 'failed',
        terminalErrorCode: error.errorCode, terminalRetryable: error.retryable,
        terminalErrorSummary: error.summary,
      },
    ]);
    const gate = await import('../src/services/bridge-fallback-gate.js');
    const sent: any[] = [];
    const scope: Record<string, any> = {
      codexBridgeQueue: queue,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      universalOutputHandoff: undefined,
      checkpointCodexAdoptRecovery: () => {},
      checkpointStructuredBridgeRecovery: () => {},
      armPostTerminalInputFence: () => {},
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, chatId: 'oc_chat', rootMessageId: 'om_root' },
      sessionId: 'sess-sensitive',
      isExistingAppServerSharedBridge: () => false,
      structuredBridgeIs: (id: string) => id === 'antigravity',
      zeroPromptTerminalSync: () => false,
      replyDeliveryMode: () => 'send',
      deliveredFinalFailureNoticeSuppressed: () => false,
      readSendMarkers: () => [],
      bridgeGateInputForTurn: gate.bridgeGateInputForTurn,
      structuredFallbackKind: gate.structuredFallbackKind,
      shouldSuppressStructuredFallback: gate.shouldSuppressStructuredFallback,
      composeFailedBridgeFallbackContent: gate.composeFailedBridgeFallbackContent,
      bridgePostText: gate.bridgePostText,
      attributableBridgeReplyMarkers: gate.attributableBridgeReplyMarkers,
      bridgeTurnOutcome: () => 'failed',
      usageLimitTracker: { noteTurnCompleted: () => {} },
      notifyExplicitRepliesObserved: () => {},
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      traexModelAccessSwitchNotice: undefined,
      send: (message: any) => sent.push(message),
      emitTurnTerminal: () => {},
      retireStructuredTurnAttribution: () => {},
      releaseInputDeliveryQuarantineForStructuredTerminal: () => {},
      retireRpcLifecycleFromStructuredTerminal: () => {},
      log: () => {},
      t: (_key: string, params?: any) => params?.reason ? `FAILED: ${params.reason}` : _key,
      cliName: () => 'Antigravity',
      cliSpawnGeneration: 1,
      modelRemovalReceipts: new Map(),
      frozenImReplyTurn: () => false,
      isFinalBridgeSendMarker: gate.isFinalBridgeSendMarker,
      resolveAntigravityFoldedHostDeliveredFinalMarkers: () => [],
      antigravitySupersededHostDeferIndex: () => -1,
      isBridgeNothingToSendFinal: gate.isBridgeNothingToSendFinal,
    };
    scope.failedBridgeFailureText = loadWorkerFunction('failedBridgeFailureText', scope);
    loadWorkerFunction<() => void>('emitReadyCodexTurns', scope)();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'final_output', turnFailed: true, turnFailureCode: 'provider_server_error' });
    expect(sent[0].content).toContain('HTTP 503');
    expect(sent[0].content).not.toContain(secret);
  });

  it.each(['rename', 'truncate'] as const)('re-bases the pre-write sequence watermark after log %s', mode => {
    const root = mkdtempSync(join(tmpdir(), `botmux-agy-exec-${mode}-`));
    tempDirs.push(root);
    const reader = new AntigravityNativeQuotaLog(`sess-${mode}`, root);
    mkdirSync(dirname(reader.path), { recursive: true });
    const oldLines = Array.from({ length: 5 }, (_, index) =>
      INPUT_LINE(`old ${index}`, `I1221 07:5${index}:00.000000`)).join('\n') + '\n';
    writeFileSync(reader.path, oldLines);
    const sampled = reader.read();
    const sampledSequence = sampled.inputSequence;
    const sampledGeneration = reader.logGeneration;
    expect(sampledSequence).toBe(5);

    if (mode === 'rename') renameSync(reader.path, `${reader.path}.1`);
    writeFileSync(reader.path, `${INPUT_LINE('current turn', 'I1221 08:00:00.000000')}\n${EXECUTOR_404_LINE('E1221 08:00:02.000000')}\n`);
    const error = currentAntigravityNativeExecutorError(reader.read(), 'current turn')!;
    expect(error.inputSequence).toBe(1);
    expect(error.logGeneration).not.toBe(sampledGeneration);

    const common = {
      consumedEpisodeKeys: new Set<string>(), hasQuotaRefusal: false, adoptMode: false,
      restoredFromJournal: false, ownerMatchesWrittenTurn: true,
      writtenAtMs: error.inputOccurredAtMs!, hasProvisionalFinal: false,
      hasDeliveredFinalMarker: false, screenBusy: false, programStatusBlocked: false,
      programStatusHeldWorking: false, backgroundWorkHolds: false, idleObserved: true,
    };
    // A generation change makes the numeric ordinals incomparable; exact input
    // and write-time evidence still gate the current episode.
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...common, executorError: error,
      minInputSequence: sampledSequence, minLogGeneration: sampledGeneration,
    }).settle).toBe('failed');
    // Within one generation the original stale-episode guard remains intact.
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...common, executorError: error,
      minInputSequence: error.inputSequence, minLogGeneration: error.logGeneration,
    }).settle).toBe('none');
  });

  it('rejects same-byte input replay after a metadata-only generation change, then accepts a fresh identical input', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-metadata-replay-'));
    tempDirs.push(root);
    const reader = new AntigravityNativeQuotaLog('metadata-replay', root);
    mkdirSync(dirname(reader.path), { recursive: true });
    const oldContent = `${INPUT_LINE('继续', 'I1221 08:01:10.000000')}\n${EXECUTOR_404_LINE('E1221 08:01:11.000000')}\n`;
    writeFileSync(reader.path, oldContent);
    const sampled = reader.read();
    const minInputSequence = sampled.inputSequence;
    const minLogGeneration = reader.logGeneration;
    const oldError = currentAntigravityNativeExecutorError(sampled, '继续')!;
    const writtenAtMs = oldError.occurredAtMs! + 1_000;
    const base = (error: AntigravityNativeExecutorError) => ({
      executorError: error, consumedEpisodeKeys: new Set<string>(),
      hasQuotaRefusal: false, adoptMode: false, restoredFromJournal: false,
      ownerMatchesWrittenTurn: true, minInputSequence, minLogGeneration,
      writtenAtMs, hasProvisionalFinal: false, hasDeliveredFinalMarker: false,
      screenBusy: false, programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    });

    // Metadata maintenance changes mtime without changing a byte. Force a
    // visible timestamp on both Node and Bun instead of relying on mode/ctime
    // resolution differences between runtimes and filesystems.
    const future = new Date(Date.now() + 2_000);
    utimesSync(reader.path, future, future);
    const replayedError = currentAntigravityNativeExecutorError(reader.read(), '继续')!;
    expect(replayedError.logGeneration).not.toBe(minLogGeneration);
    expect(replayedError.inputOccurredAtMs).toBe(oldError.inputOccurredAtMs);
    expect(evaluateAntigravityExecutorErrorSettlement(base(replayedError)).settle).toBe('none');

    // The fresh same-text input is at/after the physical write, so it passes.
    writeFileSync(reader.path, oldContent
      + `${INPUT_LINE('继续', 'I1221 08:01:13.000000')}\n${EXECUTOR_404_LINE('E1221 08:01:14.000000')}\n`);
    const freshError = currentAntigravityNativeExecutorError(reader.read(), '继续')!;
    expect(freshError.inputOccurredAtMs).toBeGreaterThan(writtenAtMs);
    expect(evaluateAntigravityExecutorErrorSettlement(base(freshError)).settle).toBe('failed');
  });

  it('does not treat an empty pre-write sample as fresh-input proof after old-log replacement', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-empty-sample-'));
    tempDirs.push(root);
    const reader = new AntigravityNativeQuotaLog('empty-sample', root);
    mkdirSync(dirname(reader.path), { recursive: true });
    writeFileSync(reader.path, '');
    const sampled = reader.read();
    const minInputSequence = sampled.inputSequence;
    const minLogGeneration = reader.logGeneration;
    expect(minInputSequence).toBe(0);

    renameSync(reader.path, `${reader.path}.empty`);
    writeFileSync(reader.path, `${INPUT_LINE('继续')}\n${EXECUTOR_404_LINE()}\n`);
    const error = currentAntigravityNativeExecutorError(reader.read(), '继续')!;
    const writtenAtMs = error.occurredAtMs! + 1_000;
    expect(error.inputOccurredAtMs!).toBeLessThan(writtenAtMs);
    expect(evaluateAntigravityExecutorErrorSettlement({
      executorError: error, consumedEpisodeKeys: new Set<string>(),
      hasQuotaRefusal: false, adoptMode: false, restoredFromJournal: false,
      ownerMatchesWrittenTurn: true, minInputSequence, minLogGeneration, writtenAtMs,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    }).settle).toBe('none');
  });

  it('does not require raw input timestamps to be unique across generations', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-duplicate-input-time-'));
    tempDirs.push(root);
    const reader = new AntigravityNativeQuotaLog('duplicate-input-time', root);
    mkdirSync(dirname(reader.path), { recursive: true });
    writeFileSync(reader.path, `${INPUT_LINE('继续')}\n`);
    const sampled = reader.read();
    const minInputSequence = sampled.inputSequence;
    const minLogGeneration = reader.logGeneration;

    renameSync(reader.path, `${reader.path}.1`);
    writeFileSync(reader.path, `${INPUT_LINE('继续')}\n${EXECUTOR_404_LINE('E1221 08:01:14.000000')}\n`);
    const error = currentAntigravityNativeExecutorError(reader.read(), '继续')!;
    // Equality is valid ordering evidence for a same-millisecond write; no raw
    // timestamp uniqueness or string-identity comparison is involved.
    const writtenAtMs = error.inputOccurredAtMs!;
    expect(evaluateAntigravityExecutorErrorSettlement({
      executorError: error, consumedEpisodeKeys: new Set<string>(),
      hasQuotaRefusal: false, adoptMode: false, restoredFromJournal: false,
      ownerMatchesWrittenTurn: true, minInputSequence, minLogGeneration, writtenAtMs,
      hasProvisionalFinal: false, hasDeliveredFinalMarker: false, screenBusy: false,
      programStatusBlocked: false, programStatusHeldWorking: false,
      backgroundWorkHolds: false, idleObserved: true,
    }).settle).toBe('failed');
  });
});

describe('evaluateAntigravityExecutorErrorSettlement', () => {
  const sampleError: AntigravityNativeExecutorError = {
    nativeEpisodeKey: 'log:E1221 08:01:11.208229',
    errorCode: 'provider_server_error',
    retryable: true,
    summary: 'NOT_FOUND (code 404): Requested entity was not found.',
    inputSequence: 2,
    logGeneration: 1,
    occurredAtMs: 1_700_000_010_000,
  };

  const baseInput = () => ({
    executorError: sampleError,
    consumedEpisodeKeys: new Set<string>(),
    hasQuotaRefusal: false,
    adoptMode: false,
    restoredFromJournal: false,
    ownerMatchesWrittenTurn: true,
    minInputSequence: 1,
    minLogGeneration: 1,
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

  it('R7#1 withholds a main-turn failure/retry when background activity was observed in the window even after its count returned to zero', () => {
    // The footer count is already zero (backgroundWorkHolds=false), but the
    // persistent per-owner latch proves a subagent/task episode ran. glog has
    // no turn/task id, so the trailing 404 cannot be positively attributed to
    // the main request: fail closed instead of auto-continuing the main turn.
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      backgroundActivityObserved: true,
    })).toEqual({ settle: 'none' });
  });

  it('R7#1 still closes a delivered final as completed when background activity was observed', () => {
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      backgroundActivityObserved: true,
      hasDeliveredFinalMarker: true,
    })).toEqual({ settle: 'completed_delivered', error: sampleError });
  });

  it('R7#2 closes the old head as ambiguous_unverified when a type-ahead successor is the latest writer', () => {
    const decision = evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      ownerMatchesWrittenTurn: false,
      newerOpenTurnAhead: true,
    });
    expect(decision).toEqual({ settle: 'ambiguous_unverified', error: sampleError });
  });

  it('R7#2 does not ambiguous-close a mismatched owner without a newer open turn', () => {
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      ownerMatchesWrittenTurn: false,
      newerOpenTurnAhead: false,
    })).toEqual({ settle: 'none' });
  });

  it('R7#2 conservative background gate wins over the type-ahead ambiguous closure', () => {
    expect(evaluateAntigravityExecutorErrorSettlement({
      ...baseInput(),
      ownerMatchesWrittenTurn: false,
      newerOpenTurnAhead: true,
      backgroundActivityObserved: true,
    })).toEqual({ settle: 'none' });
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
    minLogGeneration?: number;
    writtenAtMs?: number;
    markers?: BridgeSendMarker[];
    ineligibleTransport?: 'sharedServer' | 'existingAppServer';
    pendingWork?: boolean;
    reconcilePending?: boolean;
    successor?: { turnId: string; inputText: string; markTimeMs: number };
    latestWritten?: { turnId: string; content: string; dispatchAttempt?: number };
    backgroundLatched?: boolean;
    ownerWatermark?: {
      preWriteInputSequence?: number;
      preWriteLogGeneration?: number;
      writtenAtMs: number;
    };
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
    if (opts.successor) {
      // A type-ahead successor is marked/written while A still owns the head;
      // its transcript `user` event is not consumed until A dequeues, so model
      // it as an unstarted open mark (ingesting a second user event would run
      // the queue's supersession path and remove the still-running head).
      queue.mark(opts.successor.turnId, opts.successor.inputText, opts.successor.markTimeMs);
    }

    const turnWatermarks = new AntigravityTurnWriteWatermarks();
    if (opts.ownerWatermark) {
      turnWatermarks.note({
        turnId: opts.turnId,
        writtenAtMs: opts.ownerWatermark.writtenAtMs,
        ...(opts.ownerWatermark.preWriteInputSequence !== undefined
          ? { preWriteInputSequence: opts.ownerWatermark.preWriteInputSequence } : {}),
        ...(opts.ownerWatermark.preWriteLogGeneration !== undefined
          ? { preWriteLogGeneration: opts.ownerWatermark.preWriteLogGeneration } : {}),
      });
    }
    const backgroundObserved = new WeakSet<object>();
    if (opts.backgroundLatched) {
      const ownerTurn = queue.peek().find(t => t.started && t.finalText === undefined);
      if (ownerTurn) backgroundObserved.add(ownerTurn);
    }

    const drainedTerminals: Array<{
      turnId: string;
      status?: string;
      errorCode?: string;
      retryable?: boolean;
      summary?: string;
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
      lastInitConfig: {
        cliId: 'antigravity', adoptMode: false, chatId: 'oc_chat', rootMessageId: 'om_root',
        ...(opts.ineligibleTransport === 'sharedServer'
          ? { sharedServer: { transport: 'agy-connect' } } : {}),
        ...(opts.ineligibleTransport === 'existingAppServer'
          ? { existingAppServerEndpoint: 'http://127.0.0.1:9999' } : {}),
      },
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
      lastWrittenAntigravityLogGeneration: opts.minLogGeneration,
      lastWrittenCliInput: opts.latestWritten
        ? { turnId: opts.latestWritten.turnId, content: opts.latestWritten.content, ...(opts.latestWritten.dispatchAttempt !== undefined ? { dispatchAttempt: opts.latestWritten.dispatchAttempt } : {}) }
        : { turnId: opts.turnId, content: opts.inputText },
      antigravityTurnWriteWatermarks: turnWatermarks,
      antigravityOwnerBackgroundObserved: backgroundObserved,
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
      pendingWork: opts.pendingWork === true,
      reconcileCalls: 0,
      hasAntigravityPendingTasks: () => scope.pendingWork === true,
      reconcileAntigravityBridgePendingWithSummaryDb: () => {
        scope.reconcileCalls = (scope.reconcileCalls as number) + 1;
        if (opts.reconcilePending !== true || scope.pendingWork !== true) return false;
        scope.pendingWork = false;
        return true;
      },
      zeroPromptTerminalSync: () => false,
      clearAntigravityTranscriptTurnState,
      currentAntigravityNativeExecutorError,
      currentAntigravityNativeExecutorEpisode,
      supportsAntigravityReadyFooterQuota: () => false,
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
          });
        }
      },
    };
    scope.attributableExplicitReplyMarkersForTurnWindow = loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', scope);
    scope.currentAntigravityWrittenInput = loadWorkerFunction('currentAntigravityWrittenInput', scope);
    scope.readAntigravityNativeExecutorError = loadWorkerFunction('readAntigravityNativeExecutorError', scope);
    scope.readAntigravityNativeExecutorSnapshot = loadWorkerFunction('readAntigravityNativeExecutorSnapshot', scope);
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

  it.each(['sharedServer', 'existingAppServer'] as const)('keeps executor settlement out of %s sessions', ineligibleTransport => {
    const secret = 'bmx_test_credential_123456';
    const { scope, queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: `sess-${ineligibleTransport}`,
      logContent: `${INPUT_LINE('shared task')}\n${EXECUTOR_503_LINE(
        `generating and executing: transport error (Unavailable, HTTP 503): Bearer ${secret}`,
      )}\n`,
      turnId: 'om_shared', inputText: 'shared task', markTimeMs: 1_700_000_000_000,
      minInputSequence: 0, ineligibleTransport,
    });

    maybeFlush();
    expect((scope.readAntigravityNativeExecutorError as () => unknown)()).toBeUndefined();
    expect(drainedTerminals).toHaveLength(0);
    expect(queue.peek()).toHaveLength(1);
  });

  it.each([
    { reconcilePending: true, expectedTerminals: 1 },
    { reconcilePending: false, expectedTerminals: 0 },
  ])('settles an executor error behind orphan wait only after confirmed reconciliation ($reconcilePending)', ({ reconcilePending, expectedTerminals }) => {
    const { scope, queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: `sess-orphan-${reconcilePending}`,
      logContent: `${INPUT_LINE('orphan wait')}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_orphan', inputText: 'orphan wait', markTimeMs: 1_700_000_000_000,
      minInputSequence: 0, pendingWork: true, reconcilePending,
    });

    maybeFlush();
    expect(scope.reconcileCalls).toBe(1);
    expect(drainedTerminals).toHaveLength(expectedTerminals);
    expect(queue.peek()).toHaveLength(expectedTerminals === 1 ? 0 : 1);
    if (reconcilePending) {
      expect(drainedTerminals[0]).toMatchObject({ status: 'failed', errorCode: 'provider_server_error' });
    }
  });

  it('R7#2 advances the FIFO by closing the old head ambiguous/unverified when a type-ahead successor is the latest writer', () => {
    const markA = 1_700_000_000_000;
    const markB = markA + 1_000;
    const { queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-typeahead-fifo',
      // A is HandleUserInput seq1, B type-ahead is seq2; the late 404 is parsed
      // against the latest input (B) because glog carries no turn/task id.
      logContent: `${INPUT_LINE('task A')}\n${INPUT_LINE('task B')}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_A',
      inputText: 'task A',
      markTimeMs: markA,
      minInputSequence: 1,
      successor: { turnId: 'om_B', inputText: 'task B', markTimeMs: markB },
      latestWritten: { turnId: 'om_B', content: 'task B' },
      // A's own per-turn watermark is seq0; B overwrote the global one.
      ownerWatermark: { preWriteInputSequence: 0, writtenAtMs: 0 },
    });

    maybeFlush();

    // Exactly the old head is closed, as ambiguous (no auto-retry) — never a
    // retryable `failed` that would claim A's episode for B.
    expect(drainedTerminals).toHaveLength(1);
    expect(drainedTerminals[0]).toMatchObject({
      turnId: 'om_A',
      status: 'ambiguous',
      errorCode: 'antigravity_attribution_unverified',
    });
    expect(drainedTerminals[0]?.retryable).toBeUndefined();
    // FIFO advanced: only the type-ahead successor remains.
    expect(queue.peek().map(t => t.turnId)).toEqual(['om_B']);

    // The episode was consumed: a second tick cannot replay it onto B.
    maybeFlush();
    expect(drainedTerminals).toHaveLength(1);
  });

  it('R8 closes the old head ambiguous when B was physically written but its bridge queue mark has not landed yet', () => {
    // Kimi R8 blocker: noteCliInputWritten(B) has already replaced the global
    // latest-write identity, but codexBridgeQueue has no B turn yet (the mark /
    // durable enqueue is still in flight). The queue-only newerOpenTurnAhead
    // signal misses this window, so ambiguous_unverified was unreachable and A
    // wedged the FIFO. The current-generation write identity must still unblock.
    const { queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-typeahead-write-only',
      logContent: `${INPUT_LINE('task A')}\n${INPUT_LINE('task B')}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_A',
      inputText: 'task A',
      markTimeMs: 1_700_000_000_000,
      minInputSequence: 1,
      // No `successor` queue mark: B exists only as the latest written input.
      latestWritten: { turnId: 'om_B', content: 'task B' },
      ownerWatermark: { preWriteInputSequence: 0, writtenAtMs: 0 },
    });

    // Queue still contains only A at this instant.
    expect(queue.peek().map(t => t.turnId)).toEqual(['om_A']);
    maybeFlush();

    expect(drainedTerminals).toHaveLength(1);
    expect(drainedTerminals[0]).toMatchObject({
      turnId: 'om_A',
      status: 'ambiguous',
      errorCode: 'antigravity_attribution_unverified',
    });
    // A is drained; B has not been enqueued yet but will be admitted on its own.
    expect(queue.peek()).toHaveLength(0);
  });

  it('R9#1 closes A ambiguous when A errored in the log but B is written with no HandleUserInput flushed yet', () => {
    // Canonical type-ahead ordering Kimi R9#1: the log still has A as the latest
    // HandleUserInput (only one INPUT_LINE), A's 404 is parsed against A, while
    // B is already queue-marked and is the latest WRITTEN input but agy has not
    // logged B's input yet. Strict text correlation to B drops A's episode; the
    // unverified-episode path must still reach ambiguous_unverified and advance.
    const markA = 1_700_000_000_000;
    const { queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-typeahead-unlogged-b',
      logContent: `${INPUT_LINE('task A')}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_A',
      inputText: 'task A',
      markTimeMs: markA,
      minInputSequence: 0,
      successor: { turnId: 'om_B', inputText: 'task B', markTimeMs: markA + 1_000 },
      latestWritten: { turnId: 'om_B', content: 'task B' },
      ownerWatermark: { preWriteInputSequence: 0, writtenAtMs: 0 },
    });

    expect(queue.peek().map(t => t.turnId)).toEqual(['om_A', 'om_B']);
    maybeFlush();

    expect(drainedTerminals).toHaveLength(1);
    expect(drainedTerminals[0]).toMatchObject({
      turnId: 'om_A',
      status: 'ambiguous',
      errorCode: 'antigravity_attribution_unverified',
    });
    // A drained; the marked successor B remains as the next head.
    expect(queue.peek().map(t => t.turnId)).toEqual(['om_B']);
  });

  it('R9#1 pure episode helper flags the newer-written/unlogged-input window as exact:false', () => {
    const state: AntigravityNativeLogState = {
      inputSequence: 1,
      latestInput: { sequence: 1, text: 'task A' },
      executorError: {
        nativeEpisodeKey: 'log:E1', errorCode: 'provider_server_error', retryable: true,
        summary: '404', inputSequence: 1, logGeneration: 1,
      },
    };
    // Latest logged input A matches current written A → exact.
    expect(currentAntigravityNativeExecutorEpisode(state, 'task A')?.exact).toBe(true);
    // Latest written B differs and B is not in the log yet → unverified episode.
    const episode = currentAntigravityNativeExecutorEpisode(state, 'task B');
    expect(episode?.exact).toBe(false);
    expect(episode?.error.inputSequence).toBe(1);
    // Strict reader with B returns nothing (the old wedge).
    expect(currentAntigravityNativeExecutorError(state, 'task B')).toBeUndefined();
  });

  it('R7#1 suppresses a main-turn failure settlement when a background episode was latched for the owner', () => {
    const { queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-background-latch',
      logContent: `${INPUT_LINE('main task')}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_main',
      inputText: 'main task',
      markTimeMs: 1_700_000_000_000,
      minInputSequence: 0,
      backgroundLatched: true,
    });

    maybeFlush();
    expect(drainedTerminals).toHaveLength(0);
    expect(queue.peek()).toHaveLength(1);
  });

  it('R9#2 latches the owner from passive footer observation even after the count returns to zero', () => {
    const { scope, queue, drainedTerminals, maybeFlush } = buildQuietTickHarness({
      sessionId: 'sess-passive-bg-latch',
      logContent: `${INPUT_LINE('main task')}\n${EXECUTOR_404_LINE()}\n`,
      turnId: 'om_main',
      inputText: 'main task',
      markTimeMs: 1_700_000_000_000,
      minInputSequence: 0,
    });
    const owner = queue.peek().find(t => t.started && t.finalText === undefined)!;
    const counts = vi.fn()
      .mockReturnValueOnce({ tasks: 1, subagents: 0 })
      .mockReturnValueOnce({ tasks: 0, subagents: 0 });
    scope.parseAntigravityFooterCounts = counts;
    const observe = loadWorkerFunction<(screen: string) => void>(
      'observeAntigravityFooterBackgroundTasks', scope,
    );

    // Passive screen updates: one task appears, then the footer returns to zero
    // before any quiet tick observes positive evidence itself.
    observe('footer with 1 task');
    expect((scope.antigravityOwnerBackgroundObserved as WeakSet<object>).has(owner)).toBe(true);
    observe('footer zero');
    expect((scope.antigravityOwnerBackgroundObserved as WeakSet<object>).has(owner)).toBe(true);

    // The persistent latch must still suppress the possibly-background 404.
    maybeFlush();
    expect(drainedTerminals).toHaveLength(0);
    expect(queue.peek()).toHaveLength(1);
  });

  it('R7 per-turn watermark ledger keeps each open turn boundary and bounds eviction', () => {
    const ledger = new AntigravityTurnWriteWatermarks(2);
    ledger.note({ turnId: 'A', writtenAtMs: 1 });
    ledger.note({ turnId: 'B', writtenAtMs: 2 });
    expect(ledger.get('A')?.writtenAtMs).toBe(1);
    ledger.note({ turnId: 'C', writtenAtMs: 3 });
    expect(ledger.get('A')).toBeUndefined();
    expect(ledger.get('B')?.writtenAtMs).toBe(2);
    expect(ledger.get('C')?.writtenAtMs).toBe(3);
    // Same-turn re-write updates in place and stays retrievable.
    ledger.note({ turnId: 'B', dispatchAttempt: 1, writtenAtMs: 4 });
    expect(ledger.get('B', 1)?.writtenAtMs).toBe(4);
  });

  it('R9#4 retains a still-open head across >64 pending successor writes and prunes to the live queue', () => {
    const ledger = new AntigravityTurnWriteWatermarks(); // generous default cap
    ledger.note({ turnId: 'om_head', writtenAtMs: 1 });
    const active = new Set<string>([antigravityTurnWriteKey('om_head')]);
    for (let i = 0; i < 80; i += 1) {
      const id = `om_succ_${i}`;
      ledger.note({ turnId: id, writtenAtMs: 100 + i });
      active.add(antigravityTurnWriteKey(id));
    }
    // The open head is not evicted by the cumulative write count.
    expect(ledger.get('om_head')?.writtenAtMs).toBe(1);
    expect(ledger.get('om_succ_79')).toBeDefined();

    // Once most successors settle/drain, pruning to the live queue drops them
    // but keeps the head and any still-open turn.
    const live = new Set<string>([antigravityTurnWriteKey('om_head'), antigravityTurnWriteKey('om_succ_79')]);
    ledger.pruneToActive(live);
    expect(ledger.get('om_head')).toBeDefined();
    expect(ledger.get('om_succ_79')).toBeDefined();
    expect(ledger.get('om_succ_0')).toBeUndefined();
    ledger.forget('om_head');
    expect(ledger.get('om_head')).toBeUndefined();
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
