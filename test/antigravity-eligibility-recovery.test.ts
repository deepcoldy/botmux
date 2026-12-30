import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createAntigravityAdapter,
  detectAntigravityEligibilityFailureScreen,
  isAntigravityEligibilityFailureScreen,
} from '../src/adapters/cli/antigravity.js';
import {
  AntigravityEligibilityDaemonRecovery,
  AntigravityEligibilityRecoveryController,
  AntigravityNativeEligibilityLog,
  classifyAntigravityEligibilityError,
  currentAntigravityNativeEligibilityFailure,
  ingestAntigravityEligibilityLogLine,
  parseGoDurationMs,
  parseGoQuotedString,
  type AntigravityEligibilityLogState,
} from '../src/services/antigravity-eligibility-recovery.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { CodexBridgeQueue, pruneExpiredPreStartHeadsAndEmit } from '../src/services/codex-bridge-queue.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix = 'agy-eligibility-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) fn();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const INPUT_LINE = (text: string, ts = 'I0418 11:10:00.000000') =>
  `${ts} 238 input_loop.go:104] HandleUserInput called with text: ${JSON.stringify(text)}`;

const NOT_SENDING_LINE = (detail: string, ts = 'W0418 11:10:00.120000') =>
  `${ts} 238 conversation_manager.go:412] Not sending user message: Eligibility check failed: ${detail}`;

const SEND_FAILED_LINE = (detail: string, ts = 'E0418 11:10:00.125000') =>
  `${ts} 238 input_loop.go:155] SendUserMessage failed: send failed; already reported to the user: Eligibility check failed: ${detail}`;

const CASCADE_OK_LINE = (duration = '312ms', ts = 'I0418 11:10:01.000000') =>
  `${ts} 238 conversation_manager.go:501] SEND_USER_CASCADE_MESSAGE_LATENCY: ${duration} status:OK`;

const SENDING_USER_LINE = (cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ts = 'I0418 11:10:00.800000') =>
  `${ts} 238 conversation_manager.go:460] Sending user message to conversation ${cid}`;

const ELIGIBILITY_EOF_SCREEN = [
  '▀▀▀▀▀▀▀▀      Gemini 3.8 Pro (High)',
  '────────────────────────────────────────────────────────────────────────',
  '⚠ Eligibility Check',
  '  ⎿  Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
  '────────────────────────────────────────────────────────────────────────',
  '>',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts                                          auto · Gemini 3.8 Pro · high',
  '',
].join('\n');

const CLEAN_READY_SCREEN = [
  '▀▀▀▀▀▀▀▀      Gemini 3.8 Pro (High)',
  '────────────────────────────────────────────────────────────────────────',
  '>',
  '────────────────────────────────────────────────────────────────────────',
  '? for shortcuts                                          auto · Gemini 3.8 Pro · high',
  '',
].join('\n');

interface FakeTimerEntry {
  readonly id: number;
  readonly runAt: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers: FakeTimerEntry[] = [];
  return {
    now: () => nowMs,
    setTimeoutFn: (fn: () => void, ms: number): number => {
      const entry: FakeTimerEntry = {
        id: nextId++,
        runAt: nowMs + Math.max(0, ms),
        fn,
        cancelled: false,
      };
      timers.push(entry);
      return entry.id;
    },
    clearTimeoutFn: (id: number): void => {
      const entry = timers.find(t => t.id === id);
      if (entry) entry.cancelled = true;
    },
    advanceBy(ms: number): void {
      const target = nowMs + ms;
      while (true) {
        const next = timers
          .filter(t => !t.cancelled && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt)[0];
        if (!next) break;
        nowMs = next.runAt;
        next.cancelled = true;
        next.fn();
      }
      nowMs = target;
    },
    pendingCount(): number {
      return timers.filter(t => !t.cancelled).length;
    },
  };
}

describe('Antigravity Eligibility Check screen detector', () => {
  it('detects the native agy 1.6.x Eligibility Check block above an empty ready composer', () => {
    const detected = detectAntigravityEligibilityFailureScreen(ELIGIBILITY_EOF_SCREEN);
    expect(detected?.detail).toBe(
      'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
    );
    expect(isAntigravityEligibilityFailureScreen(ELIGIBILITY_EOF_SCREEN)).toBe(true);
  });

  it('reconstructs narrow-pane wrapped detail lines, tolerates ANSI SGR, CRLF, bare CR, stacked statusLine tails, and wrapped footers', () => {
    const wrapped = [
      '────────────────────────────────────',
      '⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: Post',
      '     "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist":',
      '     ⎿  unexpected EOF',
      '────────────────────────────────────',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '────────────────────────────────────',
      '? for shortcuts',
      'auto · Gemini 3.8 Pro · high',
      'ctx 12% · custom statusline tail',
      '',
    ].map(line => `\x1b[33m${line}\x1b[0m`).join('\r');

    const detected = detectAntigravityEligibilityFailureScreen(wrapped);
    expect(detected?.detail).toContain('loadCodeAssist');
    expect(detected?.detail).toContain('unexpected EOF');
  });

  it('does not let earlier conversation prose mentioning "esc to cancel" blind a ready Eligibility Check screen', () => {
    const screenWithProse = [
      '> Why did the UI say esc to cancel earlier?',
      '● That hint appears while a turn is running.',
      '────────────────────────────────────────────────────────────────────────',
      '⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: Post "https://example.invalid": EOF',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                                          auto · Gemini 3.8 Pro · high',
      '',
    ].join('\n');
    expect(detectAntigravityEligibilityFailureScreen(screenWithProse)?.detail).toContain('EOF');
  });

  it('fails closed when a narrow terminal hard-wraps a non-transient keyword across lines', () => {
    const wrapSplitAuth = [
      '────────────────────────',
      '⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: Unauthen',
      '     ticated: EOF',
      '────────────────────────',
      '>',
      '────────────────────────',
      '? for shortcuts',
      '',
    ].join('\n');
    const detected = detectAntigravityEligibilityFailureScreen(wrapSplitAuth);
    expect(detected).toBeDefined();
    expect(classifyAntigravityEligibilityError(detected!.rawDetail)).toEqual({
      transient: false,
      category: 'authentication',
    });
  });

  it('rejects working footers, drafted composers, indented prompt echoes, and stale scrollback notices', () => {
    // Real working footer
    expect(detectAntigravityEligibilityFailureScreen(
      ELIGIBILITY_EOF_SCREEN.replace('? for shortcuts', 'esc to cancel · working'),
    )).toBeUndefined();

    // Drafted composer
    expect(detectAntigravityEligibilityFailureScreen(
      ELIGIBILITY_EOF_SCREEN.replace('\n>\n', '\n> user draft text\n'),
    )).toBeUndefined();

    // Indented / prompt-echoed header (spoofing via user prompt or assistant quote)
    expect(detectAntigravityEligibilityFailureScreen(
      ELIGIBILITY_EOF_SCREEN.replace('⚠ Eligibility Check', '  ⚠ Eligibility Check'),
    )).toBeUndefined();
    expect(detectAntigravityEligibilityFailureScreen(
      ELIGIBILITY_EOF_SCREEN.replace('⚠ Eligibility Check', '> ⚠ Eligibility Check'),
    )).toBeUndefined();

    // Stale Eligibility Check banner separated from composer by a newer turn / assistant reply
    const staleScrollback = [
      '⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: Post "https://example.invalid": EOF',
      '> follow-up question',
      '● Assistant answered normally.',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts',
      '',
    ].join('\n');
    expect(detectAntigravityEligibilityFailureScreen(staleScrollback)).toBeUndefined();
  });

  it('deliberately fails closed for overlong wrapped details instead of crossing a notice boundary', () => {
    const longNotice = [
      '────────────────────────',
      '⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: Post',
      ...Array.from({ length: 10 }, (_, i) => `     wrapped-${i}-EOF`),
      '────────────────────────',
      '>',
      '────────────────────────',
      '? for shortcuts',
      '',
    ].join('\n');
    expect(detectAntigravityEligibilityFailureScreen(longNotice)).toBeUndefined();
  });
});

describe('Antigravity Eligibility Check error classifier', () => {
  it.each([
    ['Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF', 'transport_eof'],
    ['unexpected EOF reading response body', 'transport_eof'],
    ['read tcp 127.0.0.1:54321->127.0.0.1:7897: connection reset by peer', 'transport_eof'],
    ['dial tcp 127.0.0.1:7897: connect: connection refused', 'transport_eof'],
    ['Post "https://example.invalid": net/http: TLS handshake timeout', 'network_timeout'],
    ['context deadline exceeded (Client.Timeout exceeded while awaiting headers)', 'network_timeout'],
    ['HTTP 503 Service Unavailable', 'upstream_unavailable'],
    ['HTTP/2 503', 'upstream_unavailable'],
    ['status=502', 'upstream_unavailable'],
    ['rpc error: code = Unavailable desc = upstream reset', 'upstream_unavailable'],
  ] as const)('classifies transient transport/upstream error %s as %s', (detail, expectedCategory) => {
    expect(classifyAntigravityEligibilityError(detail)).toEqual({
      transient: true,
      category: expectedCategory,
    });
  });

  it.each([
    ['HTTP 401 Unauthenticated', 'authentication'],
    ['code = 401: EOF', 'authentication'],
    ['You are not logged into Antigravity. Please sign in again.', 'authentication'],
    ['token expired', 'authentication'],
    ['proxyconnect tcp: dial tcp 127.0.0.1:7897: 407 Proxy Authentication Required', 'authentication'],
    ['oauth token expired; EOF while refreshing', 'authentication'],
    ['HTTP 403 PermissionDenied: account is not eligible for this feature', 'ineligible'],
    ['HTTP/2 403: stream aborted', 'ineligible'],
    ['Antigravity is unavailable for your account', 'ineligible'],
    ['Code Assist is unavailable in your country', 'ineligible'],
    ['unsupported region', 'ineligible'],
    ['HTTP 400 InvalidArgument: bad request', 'invalid_request'],
    ['HTTP 429 ResourceExhausted: Individual quota reached (temporarily unavailable)', 'unknown'],
    ['status=429: connection reset', 'unknown'],
    ['login flow aborted', 'unknown'],
    ['some unrecognized custom provider error', 'unknown'],
    ['   ', 'unknown'],
  ] as const)('fails closed on non-transient / quota / unknown error %s as %s', (detail, expectedCategory) => {
    expect(classifyAntigravityEligibilityError(detail)).toEqual({
      transient: false,
      category: expectedCategory,
    });
  });

  it('classifies hard-wrapped transient tokens after dewrapping without weakening auth precedence', () => {
    expect(classifyAntigravityEligibilityError('unexpected E\nOF')).toEqual({ transient: true, category: 'transport_eof' });
    expect(classifyAntigravityEligibilityError('connection re\nset by peer')).toEqual({ transient: true, category: 'transport_eof' });
    expect(classifyAntigravityEligibilityError('Unauthen\nticated: E\nOF')).toEqual({ transient: false, category: 'authentication' });
  });
});

describe('Antigravity native eligibility log reader', () => {
  it('decodes Go %q escapes including control characters, \\xNN, \\UNNNNNNNN, and octal escapes', () => {
    expect(parseGoQuotedString('"hello\\x07\\a\\v\\U000e0020\\007中文"'))
      .toBe(`hello\x07\x07\v${String.fromCodePoint(0xe0020)}\x07中文`);
    expect(parseGoQuotedString('"unterminated')).toBeUndefined();
  });

  it('correlates HandleUserInput + multi-line Eligibility check failed, ignoring delayed prior-turn latency and foreign conversation dispatches', () => {
    const state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    const refNow = new Date(2026, 3, 18, 11, 15, 0).getTime();

    // Go %q input containing \x07 and CRLF.
    ingestAntigravityEligibilityLogLine(
      state,
      'I0418 11:10:00.000000 238 input_loop.go:104] HandleUserInput called with text: "hello\\x07\\r\\nworld"',
      refNow,
    );
    // A delayed latency completion from an earlier turn (started 5s ago, before HandleUserInput at 11:10:00)
    // MUST NOT falsely mark the new input as sent.
    ingestAntigravityEligibilityLogLine(
      state,
      CASCADE_OK_LINE('5s', 'I0418 11:10:00.050000'),
      refNow,
    );
    expect(state.sentInputSequence).toBe(0);

    // Foreign conversation dispatch MUST NOT mark our conversation as sent.
    ingestAntigravityEligibilityLogLine(
      state,
      SENDING_USER_LINE('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'I0418 11:10:00.080000'),
      refNow,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    expect(state.sentInputSequence).toBe(0);

    // Multi-line Eligibility check failed: first line generic, continuation carries EOF.
    ingestAntigravityEligibilityLogLine(
      state,
      NOT_SENDING_LINE('Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist":'),
      refNow,
    );
    ingestAntigravityEligibilityLogLine(state, '  unexpected EOF', refNow);

    const matched = currentAntigravityNativeEligibilityFailure(state, 'hello\x07\nworld', 0);
    expect(matched?.classification).toEqual({ transient: true, category: 'transport_eof' });
    expect(matched?.inputSequence).toBe(1);

    // Matching cascade dispatch for THIS turn clears the refusal.
    ingestAntigravityEligibilityLogLine(
      state,
      CASCADE_OK_LINE('200ms', 'I0418 11:10:01.000000'),
      refNow,
    );
    expect(currentAntigravityNativeEligibilityFailure(state, 'hello\x07\nworld', 0)).toBeUndefined();
    expect(state.sentInputSequence).toBe(1);

    // SendUserMessage failed line matches; own-conversation Sending user message suppresses later failure lines.
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('second prompt', 'I0418 11:11:00.000000'), refNow);
    ingestAntigravityEligibilityLogLine(state, SEND_FAILED_LINE('i/o timeout', 'E0418 11:11:00.200000'), refNow);
    expect(currentAntigravityNativeEligibilityFailure(state, 'second prompt', 1)?.classification)
      .toEqual({ transient: true, category: 'network_timeout' });

    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('third prompt', 'I0418 11:12:00.000000'), refNow);
    ingestAntigravityEligibilityLogLine(
      state,
      SENDING_USER_LINE('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'I0418 11:12:00.300000'),
      refNow,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF', 'W0418 11:12:01.000000'), refNow);
    expect(currentAntigravityNativeEligibilityFailure(state, 'third prompt', 2)).toBeUndefined();
  });

  it('does not let delayed prior-turn Sending or sub-second latency claim the current input', () => {
    const now = new Date(2026, 3, 18, 11, 10, 5).getTime();
    const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sendingState: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(sendingState, INPUT_LINE('previous', 'I0418 11:10:00.000000'), now, cid);
    ingestAntigravityEligibilityLogLine(sendingState, INPUT_LINE('current', 'I0418 11:10:01.000000'), now, cid);
    // The previous input is still unresolved: this later Sending line cannot
    // prove that the current input was dispatched.
    ingestAntigravityEligibilityLogLine(sendingState, SENDING_USER_LINE(cid, 'I0418 11:10:02.000000'), now, cid);
    ingestAntigravityEligibilityLogLine(sendingState, NOT_SENDING_LINE('EOF', 'W0418 11:10:03.000000'), now, cid);
    expect(sendingState.sentInputSequence).toBe(0);
    expect(currentAntigravityNativeEligibilityFailure(sendingState, 'current', 1)).toBeUndefined();

    const latencyState: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(latencyState, INPUT_LINE('previous', 'I0418 11:10:00.000000'), now, cid);
    // Resolve the previous RPC first so only the strict latency-time fence is
    // under test, not the unresolved-predecessor refusal fence.
    ingestAntigravityEligibilityLogLine(latencyState, CASCADE_OK_LINE('100ms', 'I0418 11:10:00.100000'), now, cid);
    ingestAntigravityEligibilityLogLine(latencyState, INPUT_LINE('current', 'I0418 11:10:01.000000'), now, cid);
    // This prior RPC began 300ms before the current input. A sub-second clock
    // tolerance must not turn its delayed completion into current-turn evidence.
    ingestAntigravityEligibilityLogLine(latencyState, CASCADE_OK_LINE('400ms', 'I0418 11:10:01.100000'), now, cid);
    ingestAntigravityEligibilityLogLine(latencyState, NOT_SENDING_LINE('EOF', 'W0418 11:10:01.200000'), now, cid);
    // The previous RPC's legitimate success remains sequence 1; the delayed
    // completion must not advance that watermark to current sequence 2.
    expect(latencyState.sentInputSequence).toBe(1);
    expect(currentAntigravityNativeEligibilityFailure(latencyState, 'current', 1)?.classification)
      .toEqual({ transient: true, category: 'transport_eof' });
  });

  it('tracks incremental appends, 256 KiB UTF-8 chunk boundaries, truncation, and same-size rewrites', () => {
    const root = makeTempDir();
    const log = new AntigravityNativeEligibilityLog('sess-elig-rot', root);
    mkdirSync(dirname(log.path), { recursive: true });

    const first = `${INPUT_LINE('first message')}\n`;
    writeFileSync(log.path, first);
    expect(log.read().inputSequence).toBe(1);

    const withError = `${first}${NOT_SENDING_LINE('Post "https://example.invalid": EOF')}\n`;
    writeFileSync(log.path, withError);
    expect(currentAntigravityNativeEligibilityFailure(log.read(), 'first message', 0)?.classification.transient)
      .toBe(true);

    // Shrink truncation (O_TRUNC) resets reader state.
    writeFileSync(log.path, `${INPUT_LINE('fresh start')}\n`);
    const afterTrunc = log.read();
    expect(afterTrunc.inputSequence).toBe(1);
    expect(afterTrunc.eligibilityFailure).toBeUndefined();

    // Same-size overwrite with different content resets via frontier mismatch.
    const sameLenA = `${INPUT_LINE('aaaa', 'I0418 11:15:00.000000')}\n`;
    const sameLenB = `${INPUT_LINE('bbbb', 'I0418 11:15:00.000000')}\n`;
    expect(Buffer.byteLength(sameLenA)).toBe(Buffer.byteLength(sameLenB));
    writeFileSync(log.path, sameLenA);
    expect(log.read().latestInput?.text).toBe('aaaa');
    writeFileSync(log.path, sameLenB);
    expect(log.read().latestInput?.text).toBe('bbbb');

    // Multi-byte UTF-8 split across 256 KiB chunk boundary.
    const utf8Log = new AntigravityNativeEligibilityLog('sess-elig-utf8', root);
    const targetInput = '中文任务🙂继续执行';
    const padding = `${'x'.repeat(256 * 1024 - 20)}\n`;
    writeFileSync(utf8Log.path, `${padding}${INPUT_LINE(targetInput)}\n${NOT_SENDING_LINE('EOF')}\n`);
    expect(currentAntigravityNativeEligibilityFailure(utf8Log.read(), targetInput, 0)?.classification.transient)
      .toBe(true);
  });
});

describe('AntigravityEligibilityRecoveryController state machine', () => {
  const baseObs = (overrides: Partial<Parameters<AntigravityEligibilityRecoveryController['evaluate']>[0]> = {}) => ({
    cliSpawnGeneration: 1,
    webSubmitGen: 0,
    rawGen: 0,
    interruptGen: 0,
    submissionInFlight: false,
    cliRestartInProgress: false,
    closeRequested: false,
    fatalWorkerErrorPending: false,
    autoRestartEligible: true,
    hasUnsettledQueuedActivation: false,
    transcriptStarted: false,
    hasFinalSendEvidence: false,
    ...overrides,
  });

  const nativeFailure = (text: string, priorSequences = 0): AntigravityEligibilityLogState => {
    const state: AntigravityEligibilityLogState = {
      inputSequence: priorSequences,
      sentInputSequence: priorSequences,
      resolvedInputSequence: priorSequences,
    };
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE(text));
    ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF'));
    return state;
  };

  it('fences in-flight writeInput submissions and enforces per-turn cap across daemon-minted retry turn IDs via originTurnId', () => {
    const clock = createFakeClock();
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({
      maxRestartsPerTurn: 2,
      maxRestartsPerWindow: 4,
      restartWindowMs: 60_000,
      backoffMs: [2_000, 5_000],
      now: clock.now,
    });

    const item = { id: 'msg-1' };
    const logState1: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    controller.armWrite({
      item,
      turnId: 'om_turn_1',
      originTurnId: 'om_turn_1',
      submittedContent: 'check status',
      cliSpawnGeneration: 1,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    ingestAntigravityEligibilityLogLine(logState1, INPUT_LINE('check status'));
    ingestAntigravityEligibilityLogLine(logState1, NOT_SENDING_LINE('Post "https://example.invalid": EOF'));

    // While writeInput is still in flight (`submissionInFlight: true`), evaluate MUST do nothing
    // and keep armedWrite intact for post-write observation.
    expect(controller.evaluate(baseObs({ submissionInFlight: true, logState: logState1 }))).toEqual({
      action: 'none',
    });
    expect(controller.armedTurnIdentity()?.turnId).toBe('om_turn_1');

    // Once writeInput settles, attempt 1 triggers.
    const d1 = controller.evaluate(baseObs({ logState: logState1 }));
    expect(d1).toMatchObject({
      action: 'request_recovery',
      source: 'native_log',
      category: 'transport_eof',
      attempt: 1,
      delayMs: 2_000,
      replayEligible: true,
      turnId: 'om_turn_1',
      originTurnId: 'om_turn_1',
    });

    // Attempt 2 arrives under a fresh daemon-minted retry turnId (`agy-elig-1`) carrying the same originTurnId.
    // A second positively correlated native refusal keeps the retry eligible; screen-only banners never do.
    const logState2: AntigravityEligibilityLogState = { inputSequence: 1, sentInputSequence: 0, resolvedInputSequence: 1 };
    controller.armWrite({
      item: { id: 'msg-1-retry-1' },
      turnId: 'agy-elig-1',
      originTurnId: 'om_turn_1',
      submittedContent: 'check status',
      cliSpawnGeneration: 2,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 1,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    ingestAntigravityEligibilityLogLine(logState2, INPUT_LINE('check status', 'I0418 11:10:10.000000'));
    ingestAntigravityEligibilityLogLine(logState2, NOT_SENDING_LINE('EOF', 'W0418 11:10:10.120000'));

    const d2 = controller.evaluate(baseObs({
      cliSpawnGeneration: 2,
      logState: logState2,
    }));
    expect(d2).toMatchObject({
      action: 'request_recovery',
      source: 'native_log',
      category: 'transport_eof',
      attempt: 2,
      delayMs: 5_000,
      replayEligible: true,
      turnId: 'agy-elig-1',
      originTurnId: 'om_turn_1',
    });

    // Attempt 3 (`agy-elig-2`, same originTurnId) hits per-turn cap -> budget_exhausted.
    controller.armWrite({
      item: { id: 'msg-1-retry-2' },
      turnId: 'agy-elig-2',
      originTurnId: 'om_turn_1',
      submittedContent: 'check status',
      cliSpawnGeneration: 3,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    const d3 = controller.evaluate(baseObs({
      cliSpawnGeneration: 3,
      logState: nativeFailure('check status'),
    }));
    expect(d3).toMatchObject({
      action: 'terminal_failure',
      reason: 'budget_exhausted',
      attemptsUsed: 2,
      alreadyNotified: false,
    });
  });

  it('rejects a delayed refusal whose own timestamp predates the current input', () => {
    const clock = createFakeClock();
    const state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('previous', 'I0418 11:10:00.000000'), clock.now());
    // Resolve the previous input so this case isolates the timestamp fence
    // instead of being covered by the unresolved-predecessor fence below.
    ingestAntigravityEligibilityLogLine(
      state,
      SENDING_USER_LINE('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'I0418 11:10:00.100000'),
      clock.now(),
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('current', 'I0418 11:10:01.000000'), clock.now());
    expect(state.resolvedInputSequence).toBe(1);
    // The write was observed after the current input, but the refusal timestamp
    // proves that it belongs to the previous input.
    ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF', 'W0418 11:10:00.500000'), clock.now());
    expect(state.eligibilityFailure?.inputSequence).toBe(2);
    expect(currentAntigravityNativeEligibilityFailure(state, 'current', 1)).toBeUndefined();

    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({ now: clock.now });
    controller.armWrite({
      item: { id: 'current' }, turnId: 'om_current', originTurnId: 'om_current',
      submittedContent: 'current', cliSpawnGeneration: 1, webSubmitGen: 0, rawGen: 0,
      interruptGen: 0, preWriteInputSeq: 1, writeStartedAtMs: clock.now(),
      noReplay: false, durable: false, hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseObs({ logState: state }))).toEqual({ action: 'none' });
  });

  it('fails closed on a later refusal while an earlier input remains unresolved', () => {
    const clock = createFakeClock();
    const state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('previous', 'I0418 11:10:00.000000'), clock.now());
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('current', 'I0418 11:10:01.000000'), clock.now());
    expect(state.resolvedInputSequence ?? 0).toBe(0);
    // The async refusal completes after the current input began, but the earlier
    // unresolved input means it cannot be uniquely assigned to the current turn.
    ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF', 'W0418 11:10:02.000000'), clock.now());
    expect(state.eligibilityFailure).toBeUndefined();

    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({ now: clock.now });
    controller.armWrite({
      item: { id: 'current' }, turnId: 'om_current', originTurnId: 'om_current',
      submittedContent: 'current', cliSpawnGeneration: 1, webSubmitGen: 0, rawGen: 0,
      interruptGen: 0, preWriteInputSeq: 1, writeStartedAtMs: clock.now(),
      noReplay: false, durable: false, hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseObs({ logState: state }))).toEqual({ action: 'none' });
  });

  it('does not share a permanent budget between distinct turn-less writes with identical text', () => {
    const clock = createFakeClock();
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({
      maxRestartsPerTurn: 1,
      now: clock.now,
    });
    for (const id of ['first', 'second']) {
      controller.armWrite({
        item: { id }, submittedContent: 'continue', cliSpawnGeneration: 1,
        webSubmitGen: 0, rawGen: 0, interruptGen: 0, preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(), noReplay: true, durable: false,
        hasQueuedActivationToken: false,
      });
      expect(controller.evaluate(baseObs({ logState: nativeFailure('continue') })).action)
        .toBe('request_recovery');
    }
  });

  it('enforces the sliding-window restart cap and separates restart_ineligible from activation_unsettled', () => {
    const clock = createFakeClock();
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({
      maxRestartsPerTurn: 2,
      maxRestartsPerWindow: 2,
      restartWindowMs: 30_000,
      backoffMs: [1_000],
      now: clock.now,
    });

    for (let i = 1; i <= 2; i++) {
      controller.armWrite({
        item: { id: `m${i}` },
        turnId: `om_win_${i}`,
        submittedContent: `msg ${i}`,
        cliSpawnGeneration: i,
        webSubmitGen: 0,
        rawGen: 0,
        interruptGen: 0,
        preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(),
        noReplay: false,
        durable: false,
        hasQueuedActivationToken: false,
      });
      expect(controller.evaluate(baseObs({ cliSpawnGeneration: i, logState: nativeFailure(`msg ${i}`) })).action)
        .toBe('request_recovery');
    }

    // 3rd distinct turn inside window hits budget_exhausted.
    controller.armWrite({
      item: { id: 'm3' },
      turnId: 'om_win_3',
      submittedContent: 'msg 3',
      cliSpawnGeneration: 3,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseObs({ cliSpawnGeneration: 3, logState: nativeFailure('msg 3') })))
      .toMatchObject({ action: 'terminal_failure', reason: 'budget_exhausted' });

    // Window expires -> recovery permitted again.
    clock.advanceBy(31_000);
    controller.armWrite({
      item: { id: 'm4' },
      turnId: 'om_win_4',
      submittedContent: 'msg 4',
      cliSpawnGeneration: 4,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseObs({ cliSpawnGeneration: 4, logState: nativeFailure('msg 4') })).action)
      .toBe('request_recovery');

    // Local session with queued activation gets activation_unsettled (not adopt/shared restart_ineligible).
    controller.armWrite({
      item: { id: 'act' },
      turnId: 'om_act',
      submittedContent: 'hello',
      cliSpawnGeneration: 5,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: true,
    });
    expect(controller.evaluate(baseObs({ cliSpawnGeneration: 5, logState: nativeFailure('hello') })))
      .toMatchObject({ action: 'terminal_failure', reason: 'activation_unsettled' });

    // Adopt/shared session gets restart_ineligible.
    controller.armWrite({
      item: { id: 'adopt' },
      turnId: 'om_adopt',
      submittedContent: 'hello',
      cliSpawnGeneration: 6,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    expect(controller.evaluate(baseObs({
      cliSpawnGeneration: 6,
      autoRestartEligible: false,
      logState: nativeFailure('hello'),
    }))).toMatchObject({ action: 'terminal_failure', reason: 'restart_ineligible' });
  });

  it('requires a current native refusal and fails closed on manual intervention or non-replayable flags', () => {
    const clock = createFakeClock();
    const controller = new AntigravityEligibilityRecoveryController<{ id: string }>({ now: clock.now });

    // No positively correlated native refusal -> no recovery or failure settlement.
    controller.armWrite({
      item: { id: 'stale' },
      turnId: 'om_stale',
      submittedContent: 'hello',
      cliSpawnGeneration: 1,
      webSubmitGen: 0,
      rawGen: 0,
      interruptGen: 0,
      preWriteInputSeq: 0,
      writeStartedAtMs: clock.now(),
      noReplay: false,
      durable: false,
      hasQueuedActivationToken: false,
    });
    const inputOnly: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(inputOnly, INPUT_LINE('hello'));
    // A visible old banner plus proof that this input was seen is still not a
    // current refusal. Keep the legacy field at runtime to prove it is ignored.
    expect(controller.evaluate({
      ...baseObs({ logState: inputOnly }),
      liveViewport: ELIGIBILITY_EOF_SCREEN,
    } as unknown as Parameters<AntigravityEligibilityRecoveryController['evaluate']>[0])).toEqual({ action: 'none' });

    // Manual intervention / transcript start / final send fences clear armedWrite.
    for (const fence of [
      { webSubmitGen: 1 },
      { rawGen: 1 },
      { interruptGen: 1 },
      { transcriptStarted: true },
      { hasFinalSendEvidence: true },
    ]) {
      controller.armWrite({
        item: { id: 'fenced' },
        turnId: 'om_fenced',
        submittedContent: 'hello',
        cliSpawnGeneration: 1,
        webSubmitGen: 0,
        rawGen: 0,
        interruptGen: 0,
        preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(),
        noReplay: false,
        durable: false,
        hasQueuedActivationToken: false,
      });
      expect(controller.evaluate(baseObs({ ...fence, logState: nativeFailure('hello') }))).toEqual({
        action: 'none',
      });
      expect(controller.armedTurnIdentity()).toBeUndefined();
    }

    // Durable and noReplay turns request CLI restart with replayEligible: false.
    for (const flags of [{ durable: true, noReplay: false }, { durable: false, noReplay: true }]) {
      controller.armWrite({
        item: { id: 'nr' },
        turnId: flags.durable ? 'om_dur' : 'om_nr',
        dispatchAttempt: flags.durable ? 1 : undefined,
        submittedContent: 'hello',
        cliSpawnGeneration: 1,
        webSubmitGen: 0,
        rawGen: 0,
        interruptGen: 0,
        preWriteInputSeq: 0,
        writeStartedAtMs: clock.now(),
        hasQueuedActivationToken: false,
        ...flags,
      });
      expect(controller.evaluate(baseObs({ logState: nativeFailure('hello') }))).toMatchObject({
        action: 'request_recovery',
        replayEligible: false,
      });
    }
  });
});

describe('AntigravityEligibilityDaemonRecovery deterministic fake-clock orchestrator', () => {
  it('runs backoff -> restart -> fresh-turn replay and cancels cleanly on mid-backoff or mid-restart intervention', () => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let onRestartSettled: ((status: 'succeeded' | 'failed' | 'timed_out' | 'aborted' | 'in_progress') => void) | undefined;
    const replays: Array<{ payload: { prompt: string }; originTurnId: string }> = [];
    const fallbacks: any[] = [];
    const restartCalls = vi.fn(cb => {
      onRestartSettled = cb;
      return { started: true, attemptId: 'att-1' };
    });

    expect(recovery.schedule(
      {
        turnId: 'om_t1',
        originTurnId: 'om_t1',
        attempt: 1,
        maxAttempts: 2,
        delayMs: 2_000,
        replayEligible: true,
        replayPayload: { prompt: 'hello' },
        startedAtLastMessageAt: 1000,
      },
      {
        isStillOwned: () => true,
        hasManualIntervention: () => false,
        canStartRestart: () => true,
        requestRestart: restartCalls,
        replayTurn: (payload, originTurnId) => {
          replays.push({ payload, originTurnId });
          return { accepted: true };
        },
        notifyFallbackFailure: info => fallbacks.push(info),
      },
    )).toBe(true);

    clock.advanceBy(1_999);
    expect(restartCalls).not.toHaveBeenCalled();
    clock.advanceBy(1);
    expect(restartCalls).toHaveBeenCalledTimes(1);
    onRestartSettled?.('in_progress');
    expect(replays).toHaveLength(0);
    onRestartSettled?.('succeeded');
    expect(replays).toEqual([{ payload: { prompt: 'hello' }, originTurnId: 'om_t1' }]);
    expect(fallbacks).toHaveLength(0);

    // Mid-restart cancellation suppresses replay and fallback notices completely.
    restartCalls.mockClear();
    expect(recovery.schedule(
      {
        turnId: 'agy-elig-1',
        originTurnId: 'om_t1',
        attempt: 2,
        maxAttempts: 2,
        delayMs: 5_000,
        replayEligible: true,
        replayPayload: { prompt: 'hello' },
        startedAtLastMessageAt: 2000,
      },
      {
        isStillOwned: () => true,
        hasManualIntervention: () => false,
        canStartRestart: () => true,
        requestRestart: restartCalls,
        replayTurn: () => {
          replays.push({ payload: { prompt: 'should-not-run' }, originTurnId: 'om_t1' });
          return { accepted: true };
        },
        notifyFallbackFailure: info => fallbacks.push(info),
      },
    )).toBe(true);

    clock.advanceBy(5_000);
    expect(restartCalls).toHaveBeenCalledTimes(1);
    expect(recovery.cancelIfMatchingTurn('om_unrelated')).toBe(false);
    expect(recovery.cancelIfMatchingTurn('om_t1')).toBe(true);
    onRestartSettled?.('succeeded');
    expect(replays).toHaveLength(1);
    expect(fallbacks).toHaveLength(0);

    // Restart failure without manual intervention surfaces exhausted fallback notice.
    restartCalls.mockClear();
    expect(recovery.schedule(
      {
        turnId: 'om_t2',
        originTurnId: 'om_t2',
        attempt: 1,
        maxAttempts: 2,
        delayMs: 2_000,
        replayEligible: true,
        replayPayload: { prompt: 'retry me' },
        startedAtLastMessageAt: 3000,
      },
      {
        isStillOwned: () => true,
        hasManualIntervention: () => false,
        canStartRestart: () => true,
        requestRestart: restartCalls,
        replayTurn: () => ({ accepted: true }),
        notifyFallbackFailure: info => fallbacks.push(info),
      },
    )).toBe(true);
    clock.advanceBy(2_000);
    onRestartSettled?.('failed');
    expect(fallbacks).toEqual([{ turnId: 'om_t2', attempts: 1, reason: 'exhausted' }]);
  });

  it('cancels on authoritative evidence before restart and again before replay', () => {
    const clock = createFakeClock();
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    let evidence = false;
    let settle: ((status: 'succeeded') => void) | undefined;
    let restarts = 0;
    let replays = 0;
    const cancellations: string[] = [];
    const fallbacks: unknown[] = [];
    const request = {
      turnId: 'om_evidence', originTurnId: 'om_evidence', attempt: 1, maxAttempts: 2,
      delayMs: 1_000, replayEligible: true, replayPayload: { prompt: 'hello' }, startedAtLastMessageAt: 1000,
    } as const;
    const callbacks = {
      isStillOwned: () => true,
      hasManualIntervention: () => false,
      hasOriginalTurnEvidence: () => evidence,
      canStartRestart: () => true,
      requestRestart: (onSettled: (status: 'succeeded') => void) => {
        restarts++;
        settle = onSettled;
        return { started: true, attemptId: 'att-evidence' };
      },
      replayTurn: () => { replays++; return { accepted: true }; },
      notifyFallbackFailure: (info: unknown) => fallbacks.push(info),
      onCancelled: (info: { reason: string }) => cancellations.push(info.reason),
    };

    expect(recovery.schedule(request, callbacks)).toBe(true);
    evidence = true;
    clock.advanceBy(1_000);
    expect(restarts).toBe(0);
    expect(replays).toBe(0);
    expect(cancellations).toEqual(['authoritative_evidence']);

    evidence = false;
    expect(recovery.schedule(request, callbacks)).toBe(true);
    clock.advanceBy(1_000);
    expect(restarts).toBe(1);
    evidence = true;
    settle?.('succeeded');
    expect(replays).toBe(0);
    expect(cancellations).toEqual(['authoritative_evidence', 'authoritative_evidence']);
    expect(fallbacks).toEqual([]);
  });

  it('compensates a different unfinished turn, but never one with authoritative evidence, while another recovery is active', () => {
    const clock = createFakeClock();
    let completedTurnId: string | undefined;
    const recovery = new AntigravityEligibilityDaemonRecovery<{ prompt: string }, number>({
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    const fallbacks: unknown[] = [];
    const callbacks = {
      isStillOwned: () => true,
      hasManualIntervention: () => false,
      hasOriginalTurnEvidence: (turnId?: string) => turnId === completedTurnId,
      canStartRestart: () => true,
      requestRestart: () => ({ started: true, attemptId: 'att-active' }),
      replayTurn: () => ({ accepted: true }),
      notifyFallbackFailure: (info: unknown) => fallbacks.push(info),
    };
    const first = {
      turnId: 'om_first', originTurnId: 'om_first', attempt: 1, maxAttempts: 2,
      delayMs: 1_000, replayEligible: true, replayPayload: { prompt: 'first' }, startedAtLastMessageAt: 1,
    } as const;
    expect(recovery.schedule(first, callbacks)).toBe(true);
    clock.advanceBy(1_000);
    expect(recovery.isActive()).toBe(true);

    expect(recovery.schedule({
      ...first, turnId: 'om_second', originTurnId: 'om_second', replayPayload: { prompt: 'second' },
    }, callbacks)).toBe(false);
    expect(fallbacks).toEqual([{ turnId: 'om_second', attempts: 0, reason: 'restart_ineligible' }]);
    // The first recovery remains owned; refusing the second cannot cancel it.
    expect(recovery.activeTurnId()).toBe('om_first');

    completedTurnId = 'om_completed';
    expect(recovery.schedule({
      ...first, turnId: completedTurnId, originTurnId: completedTurnId, replayPayload: { prompt: 'already done' },
    }, callbacks)).toBe(false);
    // Late recovery for completed work is a clean no-op, never compensation.
    expect(fallbacks).toEqual([{ turnId: 'om_second', attempts: 0, reason: 'restart_ineligible' }]);
    expect(recovery.activeTurnId()).toBe('om_first');
  });
});

describe('Antigravity adapter isSessionBusy grace and transcript-open cancellation on Eligibility Check', () => {
  it('releases busy grace on a fresh Eligibility Check banner, ignores unchanged pre-write banner, and stays idle across transcript-open fallback probes', async () => {
    const stateDir = makeTempDir('agy-busy-elig-');
    const historyPath = join(stateDir, 'history.jsonl');
    const cid = '11111111-1111-4111-8111-111111111111';
    writeFileSync(historyPath, '');
    const logsDir = join(stateDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    // Leave an open USER_INPUT step in the transcript to exercise the line-2242 fallback probe.
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'old open step' })}\n`,
    );

    const adapter = createAntigravityAdapter();
    adapter.buildArgs({
      sessionId: 'sess-busy-elig',
      resumeSessionId: cid,
      resume: true,
      cliVersion: '1.6.2',
      antigravityStateDir: stateDir,
    });

    let currentScreen = CLEAN_READY_SCREEN;
    const pty = {
      write: () => true,
      submitBracketedPaste: (data: string) => {
        writeFileSync(historyPath, `${JSON.stringify({ display: data, sessionId: cid })}\n`, { flag: 'a' });
        return true;
      },
      sendSpecialKeys: () => true,
      captureCurrentScreen: () => currentScreen,
    };

    const res1 = await adapter.writeInput(pty as any, 'test eligibility prompt');
    expect(res1?.submitted).toBe(true);

    // Fresh Eligibility Check banner cancels busy grace immediately AND stays idle on subsequent probe
    // even with an open transcript step (covers antigravity.ts:2242).
    currentScreen = ELIGIBILITY_EOF_SCREEN;
    expect(adapter.isSessionBusy?.({
      cliSessionId: cid,
      getCurrentScreen: () => currentScreen,
      isCliProcessAlive: () => true,
    })).toBe(false);
    expect(adapter.isSessionBusy?.({
      cliSessionId: cid,
      getCurrentScreen: () => currentScreen,
      isCliProcessAlive: () => true,
    })).toBe(false);

    // Unchanged pre-write banner MUST NOT prematurely cancel busy grace for the next write.
    const res2 = await adapter.writeInput(pty as any, 'second prompt');
    expect(res2?.submitted).toBe(true);
    expect(adapter.isSessionBusy?.({
      cliSessionId: cid,
      getCurrentScreen: () => currentScreen,
      isCliProcessAlive: () => true,
    })).toBe(true);
  });
});

describe('Worker Eligibility Check recovery wiring and race probes', () => {
  function createWorkerHarness(opts: {
    adoptMode?: boolean;
    screen?: string;
    cliSessionId?: string;
  } = {}) {
    const clock = createFakeClock();
    const root = makeTempDir('agy-worker-elig-');
    const logReader = new AntigravityNativeEligibilityLog('sess-worker-elig', root);
    const controller = new AntigravityEligibilityRecoveryController<any>({
      maxRestartsPerTurn: 2,
      maxRestartsPerWindow: 4,
      restartWindowMs: 60_000,
      backoffMs: [2_000, 5_000],
      now: clock.now,
    });
    const queue = new CodexBridgeQueue();
    const sentMessages: any[] = [];
    const terminals: any[] = [];
    const retired: any[] = [];
    const retiredAttributions: any[] = [];
    const cancelledSubmitChains: any[] = [];
    const releasedQuarantines: any[] = [];
    let redriveCount = 0;
    let currentScreen = opts.screen ?? CLEAN_READY_SCREEN;
    let activeQuarantine: any = null;

    const scope: Record<string, unknown> = {
      cliAdapter: { id: 'antigravity', runnerFramedInput: false },
      effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false,
      lastInitConfig: {
        cliId: 'antigravity',
        cliSessionId: opts.cliSessionId ?? '22222222-2222-4222-8222-222222222222',
        adoptMode: opts.adoptMode === true,
      },
      codexAutoUpgrade: undefined,
      sessionId: 'sess-worker-elig',
      backend: { tag: 'live-backend' },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => currentScreen,
      antigravityNativeEligibilityLog: logReader,
      antigravityEligibilityRecovery: controller,
      antigravityEligibilityInterruptGen: 0,
      antigravityEligibilityWebInputGen: 0,
      antigravityEligibilityHoldFallbackTimer: undefined,
      antigravityEligibilityRecoveryEvalDepth: 0,
      cliSpawnGeneration: 1,
      webTerminalSubmitGeneration: 0,
      rawInputWriteGeneration: 0,
      cliRestartInProgress: false,
      closeRequested: false,
      fatalWorkerErrorPending: false,
      isFlushing: false,
      isPromptReady: false,
      idleDetector: { reset: () => {}, fireIdle: () => {} },
      flushPending: () => {},
      cliSubmissionInFlight: null,
      queuedActivationReceipts: { size: () => 0 },
      submitFailureChains: { cancel: (key: any) => cancelledSubmitChains.push(key) },
      currentInputDeliveryQuarantine: () => activeQuarantine,
      releaseInputDeliveryQuarantine: (q: any, reason: string) => {
        releasedQuarantines.push({ q, reason });
        activeQuarantine = null;
        return true;
      },
      codexBridgeQueue: queue,
      codexBridgeFallbackActive: () => false,
      codexBridgeDrainAndMaybeEmit: () => {},
      checkpointStructuredBridgeRecovery: () => {},
      checkpointCodexAdoptRecovery: () => {},
      retireStructuredTurnAttribution: (turns: any[]) => retiredAttributions.push(...turns),
      structuredTurnHasFinalSendEvidence: () => false,
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      currentTurnHasFinalEvidence: () => false,
      inputDeliveryObservedCliSessionId: opts.cliSessionId ?? '22222222-2222-4222-8222-222222222222',
      lastSpawnEffectiveCliSessionId: opts.cliSessionId ?? '22222222-2222-4222-8222-222222222222',
      inflightInputs: { retire: (item: any) => retired.push(item) },
      emitTurnTerminal: (turnId: string, status: string, code?: string, attempt?: number) => {
        terminals.push({ turnId, status, code, attempt });
      },
      send: (msg: any) => sentMessages.push(msg),
      log: () => {},
      cliName: () => 'Antigravity',
      t: (key: string, params?: Record<string, unknown>) => `${key}:${JSON.stringify(params ?? {})}`,
      holdStructuredStartLeasesWhileCliStarting: () => {},
      holdStructuredStartLeasesWhileCliHoldsInput: () => {},
      holdStructuredStartLeaseWhileDriverAwaitsInput: () => {},
      pruneExpiredPreStartHeadsAndEmit: () => [],
      redriveRejectedStructuredReady: () => { redriveCount += 1; },
      lastWebTerminalInputAtMs: 0,
      webTerminalInputGeneration: 0,
      backendScreenRevision: 0,
      webTerminalInputBackendScreenRevision: 0,
      lastWebTerminalSubmitAtMs: 0,
      activeTransientRateLimit: undefined,
      lastUsageLimitCaptureTurn: undefined,
      usageLimitTracker: { beginTurn: () => {} },
      currentUsageLimitSnapshot: () => '',
      terminalInputSubmits: (data: string) => data.includes('\r'),
    };

    scope.clearAntigravityEligibilityHoldFallbackTimer = loadWorkerFunction('clearAntigravityEligibilityHoldFallbackTimer', scope);
    scope.releaseAntigravityEligibilityRestartHold = loadWorkerFunction('releaseAntigravityEligibilityRestartHold', scope);
    scope.cancelAntigravityEligibilityRecoveryForEvidence = loadWorkerFunction('cancelAntigravityEligibilityRecoveryForEvidence', scope);
    scope.isAntigravityTerminalEligibilitySession = loadWorkerFunction('isAntigravityTerminalEligibilitySession', scope);
    scope.isAntigravityEligibilityAutoRestartEligible = loadWorkerFunction('isAntigravityEligibilityAutoRestartEligible', scope);
    scope.readAntigravityNativeEligibilityLog = loadWorkerFunction('readAntigravityNativeEligibilityLog', scope);
    scope.armAntigravityEligibilityTurn = loadWorkerFunction('armAntigravityEligibilityTurn', scope);
    scope.clearAntigravityEligibilityQuarantineAndSubmitChain = loadWorkerFunction('clearAntigravityEligibilityQuarantineAndSubmitChain', scope);
    scope.retireUnstartedAntigravityEligibilityMark = loadWorkerFunction('retireUnstartedAntigravityEligibilityMark', scope);
    scope.antigravityEligibilityTerminalNotice = loadWorkerFunction('antigravityEligibilityTerminalNotice', scope);
    scope.maybeRecoverAntigravityEligibilityFailure = loadWorkerFunction('maybeRecoverAntigravityEligibilityFailure', scope);
    scope.noteAntigravityEligibilityInterrupt = loadWorkerFunction('noteAntigravityEligibilityInterrupt', scope);
    scope.pruneExpiredStructuredHeadsAndEmit = loadWorkerFunction('pruneExpiredStructuredHeadsAndEmit', scope);
    scope.noteWebTerminalInput = loadWorkerFunction('noteWebTerminalInput', scope);

    return {
      clock,
      scope,
      controller,
      queue,
      logReader,
      sentMessages,
      terminals,
      retired,
      retiredAttributions,
      cancelledSubmitChains,
      releasedQuarantines,
      getRedriveCount: () => redriveCount,
      setQuarantine: (q: any) => { activeQuarantine = q; },
      setScreen: (s: string) => { currentScreen = s; },
      writeLog: (lines: string[]) => {
        mkdirSync(dirname(logReader.path), { recursive: true });
        writeFileSync(logReader.path, `${lines.join('\n')}\n`);
      },
    };
  }

  it('refuses to race an in-flight writeInput during 1s bridge ticks, then emits recovery IPC and clears quarantine once writeInput settles', () => {
    const h = createWorkerHarness();
    const item = { content: 'ping', turnId: 'om_im_1', noReplay: false };
    h.queue.mark('om_im_1', 'ping', h.clock.now());
    h.queue.confirmPendingTurn('om_im_1');
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'ping', 'om_im_1', false);

    // Simulate agy logging EOF while writeInput is STILL awaiting waitForHistoryAppend.
    h.writeLog([
      INPUT_LINE('ping'),
      NOT_SENDING_LINE('Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'),
    ]);
    h.setScreen(ELIGIBILITY_EOF_SCREEN);
    h.scope.cliSubmissionInFlight = { item, generation: 1, structuredTurnId: 'om_im_1' };

    expect((h.scope.pruneExpiredStructuredHeadsAndEmit as any)('structured bridge tick')).toBe(false);
    expect(h.sentMessages).toHaveLength(0);
    expect(h.queue.peek()).toHaveLength(1);

    // Now writeInput finishes (e.g. armed a quarantine) and clears cliSubmissionInFlight.
    h.scope.cliSubmissionInFlight = null;
    h.setQuarantine({ turnId: 'om_im_1', dispatchAttempt: undefined });

    const outcome = (h.scope.maybeRecoverAntigravityEligibilityFailure as any)('prompt_ready');
    expect(outcome).toBe('recovering');
    expect(h.queue.peek()).toHaveLength(0);
    expect(h.releasedQuarantines).toHaveLength(1);
    expect(h.cancelledSubmitChains).toHaveLength(1);
    expect(h.sentMessages).toContainEqual(expect.objectContaining({
      type: 'turn_input_superseded',
      turnId: 'om_im_1',
      reason: 'antigravity_eligibility_recovery',
    }));
    expect(h.sentMessages).toContainEqual(expect.objectContaining({
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_im_1',
      originTurnId: 'om_im_1',
      attempt: 1,
      delayMs: 2_000,
      replayEligible: true,
    }));
    // A crash between these two IPCs must leave the daemon with a recovery
    // owner that can compensate the original turn on worker exit.
    const recoveryIndex = h.sentMessages.findIndex(m => m.type === 'antigravity_eligibility_recovery');
    const supersededIndex = h.sentMessages.findIndex(m => m.type === 'turn_input_superseded');
    expect(recoveryIndex).toBeGreaterThanOrEqual(0);
    expect(recoveryIndex).toBeLessThan(supersededIndex);

    // Non-submit Web terminal Ctrl+C while awaiting daemon restart notifies daemon to cancel backoff.
    (h.scope.noteWebTerminalInput as any)('\x03', false);
    expect(h.sentMessages).toContainEqual(expect.objectContaining({
      type: 'terminal_input',
      submitted: false,
    }));
  });

  it('fails closed when the evidence drain throws and can recover on a later clean read', () => {
    const h = createWorkerHarness();
    const item = { content: 'ping', turnId: 'om_drain_error', noReplay: false };
    h.queue.mark('om_drain_error', 'ping', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'ping', 'om_drain_error', false);
    h.writeLog([INPUT_LINE('ping'), NOT_SENDING_LINE('EOF')]);
    h.scope.codexBridgeFallbackActive = () => true;
    h.scope.codexBridgeDrainAndMaybeEmit = () => { throw new Error('synthetic bridge read failure'); };

    expect((h.scope.maybeRecoverAntigravityEligibilityFailure as any)('pre_start_expiry')).toBe('none');
    expect(h.sentMessages).toEqual([]);
    expect(h.controller.armedTurnIdentity()?.turnId).toBe('om_drain_error');
    expect(h.scope.antigravityEligibilityRecoveryEvalDepth).toBe(0);

    h.scope.codexBridgeDrainAndMaybeEmit = () => {};
    expect((h.scope.maybeRecoverAntigravityEligibilityFailure as any)('pre_start_expiry')).toBe('recovering');
  });

  it('does not recurse when the recovery drain re-enters ingest→prune→recovery', () => {
    // Regression for the stack overflow found in the real worker chain:
    // codexBridgeIngest → pruneExpiredStructuredHeadsAndEmit →
    // maybeRecoverAntigravityEligibilityFailure → codexBridgeDrainAndMaybeEmit →
    // codexBridgeIngest … . The drain here simulates that synchronous re-entry.
    const h = createWorkerHarness();
    const item = { content: 'ping', turnId: 'om_im_reentry', noReplay: false };
    h.queue.mark('om_im_reentry', 'ping', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'ping', 'om_im_reentry', false);

    h.scope.codexBridgeFallbackActive = () => true;
    let drainCalls = 0;
    h.scope.codexBridgeDrainAndMaybeEmit = () => {
      drainCalls += 1;
      // Simulate drain → ingest → prune → maybeRecover on the same stack.
      const nested = (h.scope.maybeRecoverAntigravityEligibilityFailure as any)('pre_start_expiry');
      expect(nested).toBe('none');
    };

    const outcome = (h.scope.maybeRecoverAntigravityEligibilityFailure as any)('pre_start_expiry');
    expect(outcome).toBe('none');
    // Only the outermost frame drains; the re-entrant frame short-circuits.
    expect(drainCalls).toBe(1);
    // Fence is released after the synchronous drain.
    expect(h.scope.antigravityEligibilityRecoveryEvalDepth).toBe(0);
  });

  it('releases the awaiting restart hold and notifies daemon only for exact late evidence', () => {
    const h = createWorkerHarness();
    h.controller.markAwaitingDaemonRestart(2_000, { turnId: 'om_wait', originTurnId: 'om_wait' }, h.clock.now());
    (h.scope.cancelAntigravityEligibilityRecoveryForEvidence as any)('om_other', 'start');
    expect(h.controller.isAwaitingDaemonRestart(h.clock.now())).toBe(true);
    expect(h.sentMessages).toEqual([]);

    (h.scope.cancelAntigravityEligibilityRecoveryForEvidence as any)('om_wait', 'start');
    expect(h.controller.isAwaitingDaemonRestart(h.clock.now())).toBe(false);
    expect(h.sentMessages).toContainEqual({
      type: 'antigravity_eligibility_recovery_cancel',
      turnId: 'om_wait',
      originTurnId: 'om_wait',
      evidence: 'start',
    });
  });

  it('keeps generic pre-start expiry behind the outer eligibility decision during a real nested prune', () => {
    const h = createWorkerHarness({ screen: ELIGIBILITY_EOF_SCREEN });
    const item = { content: 'ping', turnId: 'om_inner_prune', noReplay: false };
    h.queue.mark('om_inner_prune', 'ping', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'ping', 'om_inner_prune', false);
    h.writeLog([INPUT_LINE('ping'), NOT_SENDING_LINE('EOF')]);
    h.clock.advanceBy(21_000);
    Object.assign(h.scope, {
      pruneExpiredPreStartHeadsAndEmit,
      emitReadyCodexTurns: () => {},
      rpcLifecycleFailClosedOwners: new Map(),
      rpcTurnOwnerKey: (identity: unknown) => JSON.stringify(identity),
      clearRpcLifecycleFailClosedOwner: () => false,
      clearAwaitingRpcActivation: () => {},
      deferredFreshRpcTurn: undefined,
      codexRpcEngine: undefined,
      openCodeOpeningPrompt: undefined,
      uncollectedTurnsNeedingNotice: (turns: any[]) => turns,
      structuredTurnsWithSubmitNotice: new Set(),
      inputDeliveryEvidence: { writeStartedAtMs: () => undefined },
      notifyUncollectedStructuredTurns: (turns: any[]) => {
        for (const turn of turns) h.sentMessages.push({ type: 'user_notify', kind: 'generic_uncollected', turnId: turn.turnId });
      },
    });
    h.scope.codexBridgeFallbackActive = () => true;
    h.scope.codexBridgeDrainAndMaybeEmit = () => {
      // Execute the real nested prune, not merely another maybeRecover call.
      (h.scope.pruneExpiredStructuredHeadsAndEmit as any)('structured ingest');
    };

    expect((h.scope.pruneExpiredStructuredHeadsAndEmit as any)('structured bridge tick')).toBe(true);
    expect(h.sentMessages.filter(m => m.reason === 'structured_pre_start_expired' || m.kind === 'generic_uncollected')).toEqual([]);
    expect(h.sentMessages.filter(m => m.type === 'antigravity_eligibility_recovery')).toHaveLength(1);
    expect(h.scope.antigravityEligibilityRecoveryEvalDepth).toBe(0);
  });

  it('redrives rejected structured prompt_ready when pre_start_expiry handles a terminal Eligibility Check failure', () => {
    const h = createWorkerHarness();
    const item = { content: 'hi', turnId: 'om_auth_1' };
    h.queue.mark('om_auth_1', 'hi', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'hi', 'om_auth_1', false);
    h.writeLog([INPUT_LINE('hi'), NOT_SENDING_LINE('HTTP 401 Unauthenticated')]);

    expect((h.scope.pruneExpiredStructuredHeadsAndEmit as any)('structured bridge tick')).toBe(true);
    expect(h.getRedriveCount()).toBe(1);
    expect(h.sentMessages).toContainEqual(expect.objectContaining({
      type: 'user_notify',
      kind: 'structured_turn_not_collected',
      turnId: 'om_auth_1',
      message: expect.stringContaining('worker.antigravity_eligibility_non_transient'),
    }));
  });

  it('ignores stale interrupt_turn for an older turnId without breaking active recovery arming', () => {
    const h = createWorkerHarness();
    const item = { content: 'active', turnId: 'om_active_2' };
    h.scope.currentBotmuxTurnId = 'om_active_2';
    h.queue.mark('om_active_2', 'active', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'active', 'om_active_2', false);

    // Stale interrupt for older turn MUST NOT bump interruptGen or clear armedWrite.
    (h.scope.noteAntigravityEligibilityInterrupt as any)('om_stale_1');
    h.writeLog([INPUT_LINE('active'), NOT_SENDING_LINE('EOF')]);
    expect((h.scope.maybeRecoverAntigravityEligibilityFailure as any)('prompt_ready')).toBe('recovering');
  });

  it('emits durable failure immediately but leaves noReplay restart admission notices to the daemon', () => {
    const hd = createWorkerHarness();
    const durableItem = { content: 'run job', turnId: 'om_dur_1', dispatchAttempt: 2, noReplay: true };
    hd.queue.mark('om_dur_1', 'run job', hd.clock.now(), 2);
    (hd.scope.armAntigravityEligibilityTurn as any)(durableItem, 'run job', 'om_dur_1', true);
    hd.writeLog([INPUT_LINE('run job'), NOT_SENDING_LINE('EOF')]);

    expect((hd.scope.maybeRecoverAntigravityEligibilityFailure as any)('prompt_ready')).toBe('recovering');
    expect(hd.terminals).toEqual([{
      turnId: 'om_dur_1',
      status: 'failed',
      code: 'antigravity_eligibility_failed',
      attempt: 2,
    }]);
    const durableRecovery = hd.sentMessages.find(m => m.type === 'antigravity_eligibility_recovery');
    expect(durableRecovery).toMatchObject({ replayEligible: false, dispatchAttempt: 2 });
    expect(durableRecovery).not.toHaveProperty('announceNoReplayRestart');
    expect(hd.sentMessages.filter(m => m.type === 'user_notify')).toEqual([]);

    const hn = createWorkerHarness();
    const nrItem = { content: 'once', turnId: 'om_nr_1', noReplay: true, dispatchAttempt: 2 };
    hn.queue.mark('om_nr_1', 'once', hn.clock.now(), 2);
    (hn.scope.armAntigravityEligibilityTurn as any)(nrItem, 'once', 'om_nr_1', false);
    hn.writeLog([INPUT_LINE('once'), NOT_SENDING_LINE('EOF')]);

    expect((hn.scope.maybeRecoverAntigravityEligibilityFailure as any)('prompt_ready')).toBe('recovering');
    expect(hn.sentMessages.filter(m => m.type === 'user_notify'
      && typeof m.message === 'string'
      && m.message.includes('worker.antigravity_eligibility_no_replay_restarting'))).toEqual([]);
    expect(hn.sentMessages).toContainEqual(expect.objectContaining({
      type: 'antigravity_eligibility_recovery',
      replayEligible: false,
      announceNoReplayRestart: true,
      dispatchAttempt: 2,
    }));
  });

  it('holds markPromptReady on recovering Eligibility Check failure and lets terminal failure settle prompt ready', () => {
    const called: string[] = [];
    let blocked = true;
    let recoveryOutcome: 'none' | 'recovering' | 'terminal' = 'recovering';
    const controller = new AntigravityEligibilityRecoveryController();
    const scope: Record<string, unknown> = {
      awaitingFirstPrompt: false,
      lastInitConfig: { cliId: 'antigravity' },
      sharedThreadAttachConfirmationPending: undefined,
      cliSpawnGeneration: 1,
      workerSessionEventScope: undefined,
      activeNativeWakeEpisodeId: undefined,
      isPromptReady: false,
      idleDetector: { isStartupPending: () => false, reset: () => {}, adoptPromptReady: () => {} },
      traexNativeStartupInputIsPending: () => false,
      traexFirstPromptViewportRejects: () => false,
      remoteRunnerRecoveredTurnInFlight: false,
      bareShellLaunchBlocked: false,
      currentInputDeliveryQuarantine: () => null,
      currentPostTerminalInputFence: () => null,
      antigravityFoldedBackgroundHold: false,
      stopStructuredStartGraceRecheck: () => {},
      isCodexAppCliId: () => false,
      cliRestartInProgress: false,
      replacementSpawnInProgress: false,
      cliSubmissionInFlight: null,
      probeStartupBlocker: () => false,
      holdForNativeSessionFork: () => false,
      stopBusyPatternIdleProbe: () => {},
      piSubmitReadyGate: { shouldHold: () => false },
      readyGate: { shouldHold: () => false },
      awaitingPostSessionStartPromptEvidence: false,
      isSettlingFirstFlush: false,
      freshnessInputQueue: { onPromptReady: () => 'proceed' },
      spawnArgvTurnStartGateHolds: () => false,
      forceReadyAfterTurnTerminal: false,
      releaseInterruptedStructuredBridgeOnFirstPrompt: () => {},
      antigravityEligibilityRecovery: controller,
      maybeRecoverAntigravityEligibilityFailure: (trigger: string) => {
        called.push(trigger);
        blocked = false;
        return recoveryOutcome;
      },
      hasStructuredLifecycleBlock: () => blocked,
      spawnArgvInitialPromptBusy: false,
      ptyOutputGeneration: { snapshot: () => 1 },
      queuedTurnAdvanceConsumedForPrompt: undefined,
      durableTurnInFlight: false,
      preserveActiveTurnAuthorityForReady: false,
      queuedTypeAheadTurns: [],
      decideQueuedReadyTransition: () => ({ releaseActiveTurnAuthority: false, advanceQueuedTurn: false }),
      backgroundTaskTracker: { pendingTurnAgents: () => 0 },
      pendingMessages: [],
      pendingRawInputs: [],
      pendingSessionRename: null,
      isFlushing: false,
      renderer: null,
      cliAdapter: { id: 'antigravity' },
      retireStartedCarryForConfirmedPrompt: () => {},
      traexNativeContinuation: { notePromptReady: () => {} },
      busyReadyDeferral: { clear: () => {} },
      cancelTurnTerminalReadyRecovery: () => {},
      reattachOpenTurnGate: false,
      promptReadyEdges: 0,
      judgeClaudeBridgeTurn: () => {},
      bridgeQueue: { cliQueueDrained: () => {} },
      settleSessionRenameOnPrompt: () => {},
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      syncQueuedTurnsFromMarkerDisk: () => false,
      releaseRawInputRestartGate: () => {},
      consecutiveInWorkerRestarts: 0,
      inflightInputs: { onTurnComplete: () => {} },
      stuckDetector: null,
      maybeEmitWorkflowTranscriptOutput: () => {},
      firstPromptTimeoutRestartGeneration: undefined,
      sandboxWrapperAwaitingFirstPrompt: undefined,
      kimiActivityObserver: null,
      minimaxCompactQueueSuppressesPromptReady: () => false,
      activeRestartEpisode: 1,
      send: () => {},
      codexAutoUpgrade: undefined,
      codexUpgradeTimer: undefined,
      persistCodexRunnerBuildOnReady: false,
      pendingTopicEffortRestart: undefined,
      refreshBackgroundWait: () => {},
      settleRestartAttemptOnReady: () => {},
      pendingAdoptMessages: [],
      pendingInjections: [],
      shouldFlushInjectionsFirst: () => false,
      backend: null,
      flushPending: () => {},
      flushPendingRawInputs: () => {},
      pendingRawInputsDrain: () => {},
      flushPendingInjections: () => {},
      maybeFlushPendingSessionRename: () => {},
      drainPendingRawInputs: () => {},
      log: () => {},
    };
    const markPromptReady = loadWorkerFunction<(source?: string) => void>('markPromptReady', scope);

    // 1. Recovering decision MUST return early before setting isPromptReady = true.
    markPromptReady('screen');
    expect(called).toEqual(['prompt_ready']);
    expect(blocked).toBe(false);
    expect(scope.isPromptReady).toBe(false);

    // 2. While awaiting daemon restart, later prompt_ready heuristics stay held.
    controller.markAwaitingDaemonRestart(2_000, { turnId: 'om_hold_1', originTurnId: 'om_hold_1' });
    markPromptReady('screen');
    expect(called).toEqual(['prompt_ready']);
    expect(scope.isPromptReady).toBe(false);

    // 3. Once hold clears and outcome is terminal, markPromptReady unlocks the session.
    controller.clearAwaitingDaemonRestart();
    recoveryOutcome = 'terminal';
    markPromptReady('screen');
    expect(called).toEqual(['prompt_ready', 'prompt_ready']);
    expect(scope.isPromptReady).toBe(true);
  });

  it('evaluates Eligibility Check failure during post-settleSubmission redrive (isFlushing=true, cliSubmissionInFlight=null) and skips redrive on recovering', () => {
    const h = createWorkerHarness();
    const item = { content: 'ping', turnId: 'om_redrive_1', noReplay: false };
    h.queue.mark('om_redrive_1', 'ping', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'ping', 'om_redrive_1', false);
    h.writeLog([
      INPUT_LINE('ping'),
      NOT_SENDING_LINE('Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'),
    ]);

    // Inside flushPending right after settleSubmission(): isFlushing is still
    // true while cliSubmissionInFlight is already null. Must NOT be suppressed!
    h.scope.isFlushing = true;
    h.scope.cliSubmissionInFlight = null;
    expect((h.scope.pruneExpiredStructuredHeadsAndEmit as any)('structured pre-start gate')).toBe(true);
    expect(h.getRedriveCount()).toBe(0);
    expect(h.controller.isAwaitingDaemonRestart()).toBe(true);
    expect(h.sentMessages).toContainEqual(expect.objectContaining({
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_redrive_1',
    }));

    // Interrupting the recovering turn during the backoff hold (after armedWrite
    // was cleared) still matches awaitingDaemonRestartTurnIdentity and releases hold.
    (h.scope.noteAntigravityEligibilityInterrupt as any)('om_redrive_1');
    expect(h.controller.isAwaitingDaemonRestart()).toBe(false);
  });

  it('counts non-passive Web terminal input (including attach submit and drafts) while ignoring SGR scroll and focus reports', () => {
    const h = createWorkerHarness();
    const item = { content: 'check', turnId: 'om_web_1' };
    h.queue.mark('om_web_1', 'check', h.clock.now());
    (h.scope.armAntigravityEligibilityTurn as any)(item, 'check', 'om_web_1', false);
    h.writeLog([INPUT_LINE('check'), NOT_SENDING_LINE('EOF')]);

    // Pure SGR mouse wheel and focus-in/out must NOT invalidate armedWrite.
    (h.scope.noteWebTerminalInput as any)('\x1b[<64;10;10M', false);
    (h.scope.noteWebTerminalInput as any)('\x1b[I', false);
    expect(h.scope.antigravityEligibilityWebInputGen).toBe(0);

    // An attach-mode submit (countHuman=false -> submits=false, raw '\r') DOES invalidate ownership.
    (h.scope.noteWebTerminalInput as any)('\r', false);
    expect(h.scope.antigravityEligibilityWebInputGen).toBe(1);
    expect((h.scope.maybeRecoverAntigravityEligibilityFailure as any)('prompt_ready')).toBe('none');
  });

  it('never passes exactResumeSessionId when worker handles eligibility_recovery restart (persists observed cid instead)', async () => {
    const persisted: string[] = [];
    const restartCalls: Array<{ reason: string; opts: Record<string, unknown> }> = [];
    const controller = new AntigravityEligibilityRecoveryController();
    controller.markAwaitingDaemonRestart(2_000, { turnId: 'om_r1', originTurnId: 'om_r1' });
    const initConfig: Record<string, unknown> = {
      cliId: 'antigravity',
      workingDir: '/tmp/work',
      backendType: 'tmux',
    };
    const scope: Record<string, unknown> = {
      inputForcesSerialTurn: () => false,
      activeTurnAuthority: { snapshot: () => undefined },
      lastInitConfig: initConfig,
      isRemoteBackendType: () => false,
      effectiveBackendType: 'tmux',
      codexAutoUpgrade: undefined,
      applyWorkerLaunchModel: () => {},
      pendingStatuslineLaunchGen: undefined,
      applyRespawnConfigPatch: () => ({ traexReconfigure: false, startupCommandsChanged: false }),
      cliRestartInProgress: false,
      tmuxRestartTimer: null,
      pendingLaunchConvergence: undefined,
      activeRestartAttemptId: undefined,
      codexRunnerFreshness: 'fresh',
      settleDurableTurnForRestart: () => {},
      durableTurnInFlight: false,
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      drainReliableTerminalBeforeInterrupt: () => {},
      drainArgvDurableInitialPromptCompletion: () => {},
      emitTurnTerminal: () => {},
      inflightInputs: { onTurnComplete: () => {} },
      clearAntigravityEligibilityHoldFallbackTimer: () => {},
      antigravityEligibilityRecovery: controller,
      inputDeliveryObservedCliSessionId: '33333333-3333-4333-8333-333333333333',
      lastSpawnEffectiveCliSessionId: undefined,
      persistCliSessionId: (cid: string) => {
        persisted.push(cid);
        initConfig.cliSessionId = cid;
        return true;
      },
      restartCliProcess: async (reason: string, opts: Record<string, unknown>) => {
        restartCalls.push({ reason, opts });
      },
      log: () => {},
      send: () => {},
    };
    const handleContractDaemonMessage = loadWorkerFunction<(raw: unknown) => Promise<void>>('handleContractDaemonMessage', scope);
    await handleContractDaemonMessage({
      type: 'restart',
      reason: 'eligibility_recovery',
      attemptId: 'att-elig-1',
    });

    expect(persisted).toEqual(['33333333-3333-4333-8333-333333333333']);
    expect(controller.isAwaitingDaemonRestart()).toBe(false);
    expect(restartCalls).toHaveLength(1);
    expect(restartCalls[0]!.opts).toMatchObject({
      preservePending: true,
      immediate: true,
      skipRestartBudget: true,
      restartCause: 'antigravity-eligibility-recovery',
    });
    expect(restartCalls[0]!.opts.exactResumeSessionId).toBeUndefined();
  });

  it('admits antigravity_eligibility_recovery through SessionContract v2 SessionEventGateway across runtime rebinds and rejects stale workers', () => {
    const data = makeTempDir('agy-elig-gateway-');
    const appId = 'cli_agy_elig_gw';
    const ref = { appId, sessionId: 'sess-agy-gw' };
    const store = new SessionContractStore(data, appId);
    cleanups.push(() => { try { store.close(); } catch { /* ignore */ } });
    const ds: any = {
      larkAppId: appId,
      chatId: 'oc_gw',
      session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' },
      cliReadyGeneration: 0,
    };
    const sessionController = new SessionController(ds, store);
    const worker1 = sessionController.bindWorker(1).worker;
    const rt1 = sessionController.reserveBinding('binding-1', worker1);
    sessionController.bindRuntime('binding-1', worker1, {
      backend: 'tmux',
      physicalId: '101:start1',
      nativeSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      proof: 'process_start',
    });
    const execution = sessionController.admitInput('om_gw_1');

    const scope = new WorkerSessionEventScope(ref, worker1);
    const binding1 = scope.beginRuntime();
    scope.noteAdmission({ ref: execution, runtime: rt1, phase: 'running' });
    scope.assign(binding1.bindingId, rt1);
    const sessionEventMetadata = loadWorkerFunction<(msg: any) => any>('sessionEventMetadata', {
      workerSessionEventScope: scope,
    });

    const wireMsg = scope.run(binding1, () => sessionEventMetadata({
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_gw_1',
      originTurnId: 'om_gw_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    }), execution);

    expect(wireMsg.sessionContract?.scope.execution).toBeUndefined();
    expect(wireMsg.sessionContract?.scope.runtime).toBeUndefined();
    expect(wireMsg.sessionContract?.bindingId).toBeUndefined();

    // Even after runtime rebinds to rt2, worker1's worker-scoped event is admitted cleanly.
    sessionController.reserveBinding('binding-2', worker1);
    sessionController.bindRuntime('binding-2', worker1, {
      backend: 'tmux',
      physicalId: '202:start2',
      nativeSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      proof: 'process_start',
    });
    expect(sessionController.ingest(wireMsg, worker1)).toMatchObject({ kind: 'worker' });

    // A superseded worker generation is still rejected.
    const worker2 = sessionController.bindWorker(2).worker;
    expect(sessionController.ingest(wireMsg, worker2)).toMatchObject({ kind: 'reject' });
  });

  it('handles Go compound durations, extended HTTP/auth error codes, and top-of-screen scrollback esc-to-cancel text', () => {
    expect(parseGoDurationMs('1m5s')).toBe(65_000);
    expect(parseGoDurationMs('1h2m3.5s')).toBe(3_723_500);
    expect(parseGoDurationMs('420ms')).toBe(420);
    expect(parseGoDurationMs('250µs')).toBeCloseTo(0.25, 5);

    // Delayed prior-turn 1m5s latency line MUST NOT mark the newer input as sent!
    const state: AntigravityEligibilityLogState = { inputSequence: 0, sentInputSequence: 0 };
    ingestAntigravityEligibilityLogLine(state, INPUT_LINE('new prompt', 'I0418 11:11:00.000000'));
    ingestAntigravityEligibilityLogLine(state, NOT_SENDING_LINE('EOF', 'W0418 11:11:00.100000'));
    ingestAntigravityEligibilityLogLine(state, CASCADE_OK_LINE('1m5s', 'I0418 11:11:02.000000'));
    expect(state.sentInputSequence).toBe(0);
    expect(currentAntigravityNativeEligibilityFailure(state, 'new prompt', 0)?.classification.transient).toBe(true);

    // Extended non-transient auth/permission/quota phrasings all fail closed.
    for (const detail of [
      'status_code=401: EOF',
      'error_code: 403 unexpected EOF',
      'statusCode=429 connection reset',
      'http_status=400 bad payload: EOF',
      'authentication failed: unexpected EOF',
      'authentication required (broken pipe)',
    ]) {
      expect(classifyAntigravityEligibilityError(detail).transient).toBe(false);
    }

    // Top-of-screen prose starting with "esc to cancel" MUST NOT blind failure banner detection.
    const screenWithScrollbackProse = [
      'esc to cancel was mentioned in the earlier user guide',
      'Earlier assistant reply paragraph...',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      '────────────────────────────────────────────────────────────────────────',
      '⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                                          auto · Gemini 3.8 Pro · high',
    ].join('\n');
    expect(detectAntigravityEligibilityFailureScreen(screenWithScrollbackProse)?.detail).toContain('EOF');
  });

  it('keeps durable noReplay silent and preserves attempt-scoped managed suppression across real worker→pool IPC', async () => {
    vi.useFakeTimers();
    const makeRecovery = (durable: boolean) => {
      const h = createWorkerHarness();
      const item = { content: 'check order status', turnId: 'om_orig_1', dispatchAttempt: 2, noReplay: true };
      h.queue.mark('om_orig_1', 'check order status', h.clock.now(), 2);
      (h.scope.armAntigravityEligibilityTurn as any)(item, 'check order status', 'om_orig_1', durable);
      h.writeLog([INPUT_LINE('check order status'), NOT_SENDING_LINE('EOF')]);
      expect((h.scope.maybeRecoverAntigravityEligibilityFailure as any)('prompt_ready')).toBe('recovering');
      const recovery = h.sentMessages.find(m => m.type === 'antigravity_eligibility_recovery');
      expect(recovery).toMatchObject({ replayEligible: false, dispatchAttempt: 2 });
      return recovery!;
    };

    const durableRecovery = makeRecovery(true);
    const ordinaryRecovery = makeRecovery(false);
    expect(durableRecovery).not.toHaveProperty('announceNoReplayRestart');
    expect(ordinaryRecovery).toMatchObject({ announceNoReplayRestart: true, dispatchAttempt: 2 });

    const deliver = async (recovery: Record<string, any>, opts: { durable: boolean; managed: boolean }) => {
      const h = await setupDaemonEligibilityScenario();
      if (opts.managed) h.ds.suppressedFinalOutputTurns = new Map([['om_orig_1', 2]]);
      if (opts.durable) {
        h.worker.emit('message', {
          type: 'turn_terminal', sessionId: h.ds.session.sessionId, turnId: 'om_orig_1',
          status: 'failed', errorCode: 'antigravity_eligibility_failed', dispatchAttempt: 2,
        });
        await h.flush();
        h.replies.length = 0; // Isolate the later admission notice from durable failure settlement.
      }
      h.worker.emit('message', recovery);
      await h.flush();
      return h.replies.length;
    };

    expect(await deliver(durableRecovery, { durable: true, managed: false })).toBe(0);
    expect(await deliver(durableRecovery, { durable: true, managed: true })).toBe(0);
    expect(await deliver(ordinaryRecovery, { durable: false, managed: true })).toBe(0);
    expect(await deliver(ordinaryRecovery, { durable: false, managed: false })).toBe(1);
  });
});

let poolScenarioSeq = 0;
async function setupDaemonEligibilityScenario() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-agy-elig-daemon-'));
  tempDirs.push(root);
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.SESSION_DATA_DIR;
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  cleanups.push(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousDataDir;
  });

  const app = `agy_elig_test_${++poolScenarioSeq}`;
  const { registerBot } = await import('../src/bot-registry.js');
  const sessionStore = await import('../src/services/session-store.js');
  const {
    initWorkerPool,
    __testOnly_setupWorkerHandlers,
    setActiveSessionsRegistry,
    cancelQueuedWorkerTurn,
    interruptExactWorkerTurn,
  } = await import('../src/core/worker-pool.js');
  const { activeSessionKey } = await import('../src/core/types.js');

  registerBot({
    larkAppId: app,
    larkAppSecret: 'test-secret',
    cliId: 'antigravity',
    allowedUsers: ['ou_owner'],
    disableStreamingCard: true,
  } as never);
  sessionStore.init(app);

  const replies: unknown[][] = [];
  initWorkerPool({
    sessionReply: async (...args: unknown[]) => {
      replies.push(args);
      return 'om_reply';
    },
    getSessionWorkingDir: () => root,
    getActiveCount: () => 1,
    closeSession: () => {},
  } as never);

  const session = sessionStore.createSession('oc_probe', 'om_root', 'elig probe', 'group', 'chat');
  session.ownerOpenId = 'ou_owner';
  session.lastCliInput = 'check order status';
  session.lastUserPrompt = 'check order status';
  session.lastCliInputTurnId = 'om_orig_1';
  sessionStore.updateSession(session);

  const worker = Object.assign(new EventEmitter(), {
    killed: false,
    pid: 4242,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  const sent: Array<Record<string, any>> = [];
  Object.assign(worker, {
    send: (msg: Record<string, any>) => {
      sent.push(msg);
      return true;
    },
    kill: () => {
      worker.killed = true;
      return true;
    },
  });

  const ds: any = {
    session,
    larkAppId: app,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'chat',
    worker,
    workerGeneration: 1,
    workerPort: 9999,
    workerReady: true,
    cliReady: true,
    spawnedAt: Date.now(),
    lastMessageAt: 1000,
    lastCliInput: 'check order status',
    lastUserPrompt: 'check order status',
    lastCliInputTurnId: 'om_orig_1',
    activeInteractiveTurn: {
      turnId: 'om_orig_1',
      caller: { requestUserOpenId: 'ou_owner', requestLarkAppId: app, senderType: 'user', source: 'user_message' },
      userPrompt: 'check order status',
    },
  };
  session.workerGeneration = 1;
  sessionStore.updateSession(session);

  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  // Third arg is the per-worker startup state; generation is the fourth.
  // Passing the generation as the startup state makes the restart reset's
  // failureNotified write throw on the numeric primitive.
  __testOnly_setupWorkerHandlers(ds, worker as never, undefined, 1);

  return {
    ds,
    worker,
    sent,
    replies,
    cancelQueuedWorkerTurn,
    interruptExactWorkerTurn,
    flush: async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    },
  };
}

describe('Daemon worker-pool Eligibility Check recovery + SessionContract v2 replay', () => {
  it('restarts via eligibility_recovery after backoff and replays under a fresh agy-elig-* turnId accepted by WorkerSessionEventScope', async () => {
    vi.useFakeTimers();
    const h = await setupDaemonEligibilityScenario();

    // Real WorkerSessionEventScope already recorded the original om_orig_1 submission on runtime 1.
    const scope = new WorkerSessionEventScope({
      session: { appId: h.ds.larkAppId, sessionId: h.ds.session.sessionId },
      worker: { workerId: 'w-1', generation: 1 },
      runtimeEpoch: 1,
      readinessSequence: 1,
    });
    const rt1 = scope.beginRuntime();
    scope.assign(rt1.bindingId, { runtimeId: 'rt-1', epoch: 1 });
    scope.recordSubmission('om_orig_1');
    expect(scope.canSubmit('om_orig_1')).toBe(false);

    h.worker.emit('message', {
      type: 'turn_input_superseded',
      turnId: 'om_orig_1',
      reason: 'antigravity_eligibility_recovery',
      rememberTerminal: false,
    });
    h.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    await h.flush();

    vi.advanceTimersByTime(1_999);
    await h.flush();
    expect(h.sent).toHaveLength(0);

    vi.advanceTimersByTime(1);
    await h.flush();
    expect(h.sent.map(m => m.type)).toEqual(['restart']);
    expect(h.sent[0]).toMatchObject({ type: 'restart', reason: 'eligibility_recovery' });

    // Replacement CLI starts and reports restart_result: succeeded.
    const rt2 = scope.beginRuntime();
    scope.assign(rt2.bindingId, { runtimeId: 'rt-2', epoch: 2 });
    h.worker.emit('message', {
      type: 'restart_result',
      attemptId: h.sent[0]!.attemptId,
      status: 'succeeded',
      category: 'prompt_ready',
    });
    await h.flush();

    expect(h.sent.map(m => m.type)).toEqual(['restart', 'message']);
    const replayed = h.sent[1]!;
    expect(replayed.turnId).toMatch(/^agy-elig-/);
    expect(replayed.turnId).not.toBe('om_orig_1');
    expect(replayed.eligibilityRecoveryOriginTurnId).toBe('om_orig_1');
    expect(replayed.content).toContain('check order status');
    // Fresh retry turnId passes WorkerSessionEventScope lifetime duplicate fence cleanly!
    expect(scope.canSubmit(replayed.turnId)).toBe(true);
  });

  it('cancels pending daemon backoff cleanly on Web terminal non-submit input, cancelQueuedWorkerTurn, and interruptExactWorkerTurn', async () => {
    vi.useFakeTimers();

    // 1. Web terminal non-submit Ctrl+C cancels backoff.
    const h1 = await setupDaemonEligibilityScenario();
    h1.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    h1.worker.emit('message', { type: 'terminal_input', submitted: false, at: Date.now() });
    vi.advanceTimersByTime(5_000);
    await h1.flush();
    expect(h1.sent).toHaveLength(0);

    // 2. cancelQueuedWorkerTurn cancels backoff and returns queued_removed immediately.
    const h2 = await setupDaemonEligibilityScenario();
    h2.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    await expect(h2.cancelQueuedWorkerTurn(h2.ds, 'om_orig_1')).resolves.toBe('queued_removed');
    vi.advanceTimersByTime(5_000);
    await h2.flush();
    expect(h2.sent.map(m => m.type)).toEqual(['antigravity_eligibility_recovery_cancel']);

    // 3. interruptExactWorkerTurn cancels backoff and returns interrupt_delivered immediately.
    const h3 = await setupDaemonEligibilityScenario();
    h3.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    await expect(h3.interruptExactWorkerTurn(h3.ds, 'om_orig_1')).resolves.toMatchObject({
      ok: true,
      confirmation: 'interrupt_delivered',
    });
    vi.advanceTimersByTime(5_000);
    await h3.flush();
    expect(h3.sent.map(m => m.type)).toEqual(['antigravity_eligibility_recovery_cancel']);
  });

  it('delivers the exhaustion fallback notice when the scheduled recovery restart fails', async () => {
    vi.useFakeTimers();
    const h = await setupDaemonEligibilityScenario();
    h.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    vi.advanceTimersByTime(2_000);
    await h.flush();
    expect(h.sent[0]?.type).toBe('restart');

    h.worker.emit('message', {
      type: 'restart_result',
      attemptId: h.sent[0]!.attemptId,
      status: 'failed',
      category: 'spawn_failed',
    });
    await h.flush();
    expect(h.sent).toHaveLength(1);
    expect(h.replies.length).toBeGreaterThanOrEqual(1);
  });

  it('notifies superseded turn without restarting over newer input, preserves lastAttachments/lastLocalImages on replay, and reports honest unavailable notice when 0 restarts ran', async () => {
    vi.useFakeTimers();

    // 1. Concurrent T2 overwrote lastCliInputTurnId before T1 recovery arrived -> notify T1 superseded, do NOT restart over T2.
    const h1 = await setupDaemonEligibilityScenario();
    h1.ds.lastCliInputTurnId = 'om_newer_2';
    h1.ds.lastCliInput = 'newer request';
    h1.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    vi.advanceTimersByTime(5_000);
    await h1.flush();
    expect(h1.sent.filter(m => m.type === 'restart' || m.type === 'message')).toEqual([]);
    expect(h1.replies.length).toBeGreaterThanOrEqual(1);

    // 2. Replay preserves ds.session.lastAttachments and ds.session.lastLocalImages even without lastFailedTurn.
    const h2 = await setupDaemonEligibilityScenario();
    h2.ds.session.lastAttachments = [{ type: 'image', path: '/tmp/a.png', name: 'a.png' }];
    h2.ds.session.lastLocalImages = ['/tmp/a.png'];
    h2.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    vi.advanceTimersByTime(2_000);
    await h2.flush();
    h2.worker.emit('message', {
      type: 'restart_result',
      attemptId: h2.sent[0]!.attemptId,
      status: 'succeeded',
      category: 'prompt_ready',
    });
    await h2.flush();
    expect(h2.sent[1]?.type).toBe('message');
    expect(h2.ds.session.lastAttachments).toEqual([{ type: 'image', path: '/tmp/a.png', name: 'a.png' }]);
    expect(h2.ds.session.lastLocalImages).toEqual(['/tmp/a.png']);

    // 3. Restart unavailable dynamically (pendingForkSession appears before backoff fires -> 0 restarts ran) must NOT claim "restarted 1 time".
    const h3 = await setupDaemonEligibilityScenario();
    h3.worker.emit('message', {
      type: 'antigravity_eligibility_recovery',
      turnId: 'om_orig_1',
      originTurnId: 'om_orig_1',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 2_000,
      category: 'transport_eof',
      replayEligible: true,
    });
    h3.ds.session.pendingForkSession = { targetDir: '/tmp/fork' };
    vi.advanceTimersByTime(2_000);
    await h3.flush();
    expect(h3.sent).toHaveLength(0);
    expect(h3.replies.length).toBeGreaterThanOrEqual(1);
    expect(h3.ds.session.lastFailedTurn).toMatchObject({
      turnId: 'om_orig_1',
      status: 'failed',
      errorCode: 'antigravity_eligibility_recovery_failed',
    });
  });
});
