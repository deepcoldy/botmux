import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerToDaemon } from '../src/types.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createKimiAdapter } from '../src/adapters/cli/kimi.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { BridgeTurnQueue, CLI_QUEUE_HOLD_MAX_MS, makeFingerprint } from '../src/services/bridge-turn-queue.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { createSubmitFailureChainController } from '../src/services/submit-failure-chain.js';
import { combineSubmitCurrentFences, settleDeferredSubmitConfirmation } from '../src/services/submit-confirmation.js';
import { buildSubmitMessagePreview } from '../src/services/submit-notification.js';
import {
  claudeComposerHoldsInput,
  decideSessionStartGatedSubmitWarning,
  diagnoseBackendSubmitFailure,
  shouldWaitThroughBusyTurn,
  SUBMIT_BUSY_TURN_MAX_WAITS,
  SUBMIT_POST_SESSION_START_GRACE_MS,
} from '../src/services/submit-failure-diagnosis.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const chains = new Set<ReturnType<typeof createSubmitFailureChainController>>();

afterEach(() => {
  for (const chain of chains) chain.clear();
  chains.clear();
  vi.useRealTimers();
});

function harness(screen = '', options: { cliId?: 'claude-code' | 'kimi'; priorWorking?: boolean } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const cliId = options.cliId ?? 'claude-code';
  const adapter = cliId === 'kimi' ? createKimiAdapter() : createClaudeCodeAdapter();
  const detector = new IdleDetector(adapter);
  if (options.priorWorking) {
    detector.observeProgramStatus({ state: 'working', id: 'background' });
    detector.reset(); // The next write preserves an earlier background task's working record.
  }
  const chain = createSubmitFailureChainController();
  chains.add(chain);
  const evidence = new InputDeliveryEvidenceTracker();
  evidence.start({ turnId: 'delivery', cliGeneration: 1 }, 0);
  const send = vi.fn((_message: WorkerToDaemon) => {});
  const recheck = vi.fn(() => false);
  const backend = { write: vi.fn(), sendText: vi.fn(), sendSpecialKeys: vi.fn() };
  const scope: Record<string, any> = {
    backend, cliAdapter: adapter, idleDetector: detector,
    lastInitConfig: { cliId }, cliSpawnGeneration: 1,
    cliRestartInProgress: false, effectiveBackendType: 'tmux',
    readyGate: { isArmed: cliId === 'claude-code' }, sessionStartSignalAtMs: 0,
    usageLimitTracker: { currentTurn: () => 1, detectedThisTurn: () => false },
    inputDeliveryEvidence: evidence, codexBridgeQueue: new CodexBridgeQueue(),
    submitFailureChains: chain, combineSubmitCurrentFences, settleDeferredSubmitConfirmation,
    submitActivityEvidenceSince: () => 'pty-output',
    SUBMIT_DEFERRED_RECHECK_MS: 20_000, SUBMIT_DEFERRED_RECHECK_MAX_ATTEMPTS: 2,
    SUBMIT_DIAG_BUSY_SILENCE_MAX_EXTRA: SUBMIT_BUSY_TURN_MAX_WAITS,
    SUBMIT_DIAG_ACTIVE_SILENCE_MAX_EXTRA: 3, unscopedSubmitFailureChainSequence: 0,
    SUBMIT_POST_SESSION_START_GRACE_MS,
    captureBackendScreen: () => screen, lastPtyActivityAtMs: 0,
    backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    diagnoseBackendSubmitFailure, decideSessionStartGatedSubmitWarning, shouldWaitThroughBusyTurn,
    claudeComposerHoldsInput,
    busyProbeRegion: (text: string) => text,
    dropFailedBridgeMark: vi.fn(), redriveRejectedStructuredReady: vi.fn(),
    deferNativeCodexInputCommit: () => false, queuePostSubmitNativeSessionTitle: vi.fn(),
    codexBridgeNoteUnprovenCliSessionId: vi.fn(),
    buildSubmitMessagePreview, cliName: () => 'Claude', currentBotmuxTurnId: 'delivery',
    emitTurnTerminal: vi.fn(), log: vi.fn(), send, t: (key: string) => key,
  };
  scope.submitUnconfirmedNotice = loadWorkerFunction('submitUnconfirmedNotice', scope);
  const schedule = loadWorkerFunction('scheduleSubmitFailureNotify', scope);
  const onConfirmed = vi.fn();
  schedule('status please', recheck, 'transcript', 'delivery', undefined, 1, { turnId: 'delivery' },
    'failed', false, onConfirmed);
  return {
    detector, recheck, chain, scope, backend, onConfirmed,
    warnings: () => send.mock.calls.map(([message]) => message).filter(message => message.type === 'user_notify'),
  };
}

describe('worker submit confirmation with native program status', () => {
  const rule = '─'.repeat(60);
  const composerScreen = (body: string) => ['Claude Code', rule, `❯ ${body}`, rule, '  ? for shortcuts'].join('\n');

  it('forwards an unproven candidate separately from the confirmed native session id', async () => {
    const h = harness();
    h.recheck.mockReturnValue({ submitted: true, unprovenCliSessionId: 'candidate-new-thread' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.onConfirmed).toHaveBeenCalledExactlyOnceWith(undefined, 'candidate-new-thread');
  });

  it.each([
    { kind: 'unpainted prompt', screen: '' },
    { kind: 'empty composer', screen: composerScreen('') },
    { kind: 'historical paste box', screen: [composerScreen('[Pasted text #2 +3 lines]'), 'Earlier example', composerScreen('')].join('\n') },
  ])('waits for a delayed Claude receipt with $kind while hooks report working without a busy footer', async ({ screen }) => {
    const h = harness(screen);
    h.detector.observeProgramStatus({ state: 'working' });
    h.detector.resetReadyEvidence(); // SessionStart can arrive after the working report.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toEqual([]);
    expect(h.scope.dropFailedBridgeMark).not.toHaveBeenCalled();
    h.recheck.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.warnings()).toEqual([]);
    expect(h.chain.size()).toBe(0);
    expect(h.backend.write).not.toHaveBeenCalled();
    expect(h.backend.sendText).not.toHaveBeenCalled();
    expect(h.backend.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('still warns for an unsubmitted draft with only weak PTY activity', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
  });

  it('also keeps native working evidence for another CLI using the same confirmation path', async () => {
    const h = harness('', { cliId: 'kimi' });
    h.detector.observeProgramStatus({ state: 'working' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toEqual([]);
    h.recheck.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.chain.size()).toBe(0);
  });

  it.each([
    { kind: 'collapsed paste', screen: composerScreen('[Pasted text #2 +3 lines]') },
    { kind: 'plain input', screen: composerScreen('status please') },
  ])('warns for a parked $kind even when an earlier background task still reports working', async ({ screen }) => {
    const h = harness(screen, { priorWorking: true });
    expect(h.detector.programStatusHeldWorking()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
    expect(h.backend.write).not.toHaveBeenCalled();
    expect(h.backend.sendText).not.toHaveBeenCalled();
    expect(h.backend.sendSpecialKeys).toHaveBeenCalledTimes(1);
  });

  it('lets the generic parked-draft screen gate override held working for another CLI', async () => {
    // The claude-only composer guard cannot see this CLI's input box; the
    // draft_parked screen verdict is the only thing that keeps a stale
    // background working record from muting the parked-draft warning.
    const parkedScreen = '❯\n[Pasted Content 3882 chars]\n⏎ to submit';
    const h = harness(parkedScreen, { cliId: 'kimi', priorWorking: true });
    expect(h.detector.programStatusHeldWorking()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
  });

  it('preserves the one-shot late SessionStart submit rescue while an older working record remains', async () => {
    const h = harness(composerScreen('status please'), { priorWorking: true });
    const pressComposerSubmit = vi.fn(() => true);
    h.scope.cliAdapter = { ...h.scope.cliAdapter, pressComposerSubmit };
    h.scope.sessionStartSignalAtMs = 15_000;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pressComposerSubmit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
    expect(h.warnings()).toEqual([]);
    h.recheck.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
    expect(h.warnings()).toEqual([]);
    expect(h.chain.size()).toBe(0);
  });

  it('rescues the parked draft before busy-waiting when the busy footer and the draft coexist', async () => {
    // A background turn keeps the real adapter busyPattern positive while the
    // unsubmitted draft is still in the composer. The rescue must run first:
    // busy-waiting here would mute the one-shot submit indefinitely.
    const busyComposerScreen = [
      'Claude Code', rule, '❯ status please', rule,
      '  ⏵⏵ bypass permissions on · esc to interrupt',
    ].join('\n');
    const h = harness(busyComposerScreen, { priorWorking: true });
    expect(h.scope.cliAdapter.busyPattern.test(busyComposerScreen)).toBe(true);
    const pressComposerSubmit = vi.fn(() => true);
    h.scope.cliAdapter = { ...h.scope.cliAdapter, pressComposerSubmit };
    h.scope.sessionStartSignalAtMs = 15_000;
    await vi.advanceTimersByTimeAsync(20_000);
    // The 10s post-SessionStart grace has not elapsed yet at t=20s.
    expect(pressComposerSubmit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    // At t=40s the busy footer is still positive; the rescue wins over busy waiting.
    expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
    expect(h.warnings()).toEqual([]);
  });

  it.each(['Please run /login', 'hooks need review'])('keeps a visible blocking page actionable: %s', async screen => {
    const h = harness(screen);
    h.detector.observeProgramStatus({ state: 'working' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toHaveLength(1);
  });

  it('does not treat a native blocked status as working evidence', async () => {
    const h = harness();
    h.detector.observeProgramStatus({ state: 'working' });
    h.detector.observeProgramStatus({ state: 'blocked', kind: 'permission' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toHaveLength(1);
  });

  it('returns to normal diagnosis when native working ends without a receipt', async () => {
    const h = harness();
    h.detector.observeProgramStatus({ state: 'working' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.warnings()).toEqual([]);
    h.detector.observeProgramStatus({ state: 'idle' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.warnings()).toHaveLength(1);
  });

  it('keeps the existing ceiling even when native working never ends', async () => {
    const h = harness();
    h.detector.observeProgramStatus({ state: 'working' });
    await vi.advanceTimersByTimeAsync(20_000 * (SUBMIT_BUSY_TURN_MAX_WAITS + 3));
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
  });

  it('discards a deferred check after the CLI generation changes', async () => {
    const h = harness();
    h.detector.observeProgramStatus({ state: 'working' });
    h.scope.cliSpawnGeneration++;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.warnings()).toEqual([]);
    expect(h.recheck).not.toHaveBeenCalled();
    expect(h.chain.size()).toBe(0);
  });
});

describe('Claude submit warning keeps type-ahead attribution', () => {
  const prior = 'Run the first slow request';
  const pending = 'status please';
  const nativeUser = (uuid: string, content: string): TranscriptEvent => ({
    type: 'user', uuid, timestamp: new Date(Date.now()).toISOString(), message: { role: 'user', content },
  });
  const nativeFinal = (uuid: string, text: string): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
  });
  const duration = (uuid: string): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid });

  function retainedInput() {
    const h = harness();
    const q = new BridgeTurnQueue();
    q.mark('predecessor', makeFingerprint(prior), 0, prior);
    q.ingest([nativeUser('prior-user', prior)]);
    q.mark('delivery', makeFingerprint(pending), 0, pending);
    Object.assign(h.scope, {
      bridgeQueue: q,
      structuredTurnsWithSubmitNotice: new Set(),
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: vi.fn(),
    });
    h.scope.dropFailedBridgeMark = vi.fn(loadWorkerFunction('dropFailedBridgeMark', h.scope));
    h.detector.observeProgramStatus({ state: 'working' });
    return { ...h, q };
  }

  it('warns once after the busy window, then attributes a late exact native reply to the original input', async () => {
    const h = retainedInput();
    await vi.advanceTimersByTimeAsync(20_000 * (SUBMIT_BUSY_TURN_MAX_WAITS + 3));
    expect(h.warnings()).toHaveLength(1);
    expect(h.chain.size()).toBe(0);
    expect(h.q.peek().find(t => t.turnId === 'delivery')).toMatchObject({ started: false });
    expect(h.scope.journalBridgeTurnClear).not.toHaveBeenCalled();
    expect(h.scope.send.mock.calls.some(([message]: [WorkerToDaemon]) => message.type === 'turn_input_superseded')).toBe(false);
    expect(h.q.pruneExpired(120_000, Date.now())).toEqual([]);
    h.q.ingest([nativeFinal('prior-answer', 'first done'), duration('prior-duration')]);
    expect(h.q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['predecessor']);
    h.q.ingest([nativeUser('late-user', pending), nativeFinal('late-answer', 'second done'), duration('late-duration')]);
    expect(h.q.drainEmittable({ explicitTerminalOnly: true }).map(t => ({ id: t.turnId, uuids: t.assistantUuids })))
      .toEqual([{ id: 'delivery', uuids: ['late-answer'] }]);
    expect(h.q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    expect(h.backend.write).not.toHaveBeenCalled();
    expect(h.backend.sendText).not.toHaveBeenCalled();
    expect(h.backend.sendSpecialKeys).not.toHaveBeenCalled();
  });

  it('retains the existing bounded expiry after the busy predecessor, without extending the hold forever', async () => {
    const h = retainedInput();
    await vi.advanceTimersByTimeAsync(20_000 * (SUBMIT_BUSY_TURN_MAX_WAITS + 3));
    expect(h.q.peek().some(t => t.turnId === 'delivery')).toBe(true);
    expect(h.q.pruneExpired(120_000, Date.now())).toEqual([]);
    h.q.ingest([nativeFinal('prior-answer', 'done'), duration('prior-duration')]);
    expect(h.q.pruneExpired(120_000, Date.now() + 120_000)).toEqual([]);
    expect(h.q.pruneExpired(120_000, Date.now() + CLI_QUEUE_HOLD_MAX_MS + 1).map(t => t.turnId)).toEqual(['delivery']);
    expect(h.warnings()).toHaveLength(1);
  });

  it('preserves the grace period after the predecessor ends just before the warning', async () => {
    const h = retainedInput();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(h.q.pruneExpired(120_000, Date.now())).toEqual([]);
    h.q.ingest([nativeFinal('prior-answer', 'done'), duration('prior-duration')]);
    h.detector.observeProgramStatus({ state: 'idle' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.warnings()).toHaveLength(1);
    expect(h.q.peek().some(t => t.turnId === 'delivery')).toBe(true);
    expect(h.q.pruneExpired(120_000, Date.now())).toEqual([]);
  });
});
