/**
 * Worker wiring of the #4501 root fix: emitTurnTerminal (the real worker
 * function, run through the worker function harness) stops the usage-limit
 * tracker from re-emitting a structured limit once the CURRENT turn completes,
 * silent closes included. A late completed terminal from a type-ahead
 * predecessor, or a non-completed terminal, must leave the replay alone.
 */
import { describe, expect, it, vi } from 'vitest';
import { createUsageLimitTracker } from '../src/utils/usage-limit-tracker.js';
import type { CliUsageLimitState } from '../src/utils/cli-usage-limit.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { DirectSubmitBindingTracker } from '../src/services/direct-submit-binding.js';

function setup(currentTurnId: string, currentDispatchAttempt?: number) {
  const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
  tracker.beginTurn('');
  const limit: CliUsageLimitState = {
    limited: true, kind: 'rate', retryAtMs: Date.now() + 300_000, retryLabel: '5-10 min', retryReady: false,
  };
  tracker.noteStructuredLimit(limit);
  const scope: Record<string, any> = {
    usageLimitTracker: tracker,
    directSubmitBindingTracker: new DirectSubmitBindingTracker(),
    sessionId: 'sid', currentBotmuxTurnId: currentTurnId, currentBotmuxDispatchAttempt: currentDispatchAttempt,
    kimiActivityObserver: undefined, thinkingTurn: undefined,
    traexQuotaPending: undefined, traexModelAccessSwitchNotice: undefined,
    submitFailureChains: new Map(), cliSpawnGeneration: 1,
    cancelSubmitFailureChainForTerminal: vi.fn(),
    emittedTurnTerminals: new TurnTerminalDeduper(),
    lastTurnFailureSurfacedAtMs: undefined, traexAutoModelController: undefined,
    turnExecutionClock: { settle: () => undefined, forget: vi.fn() },
    codexBridgeQueue: { dropPendingTurn: () => false },
    releaseActiveTurnAuthority: () => true,
    scheduleConsumedQueuedTurnAdvance: vi.fn(),
    retireTerminatedQueuedTurn: vi.fn(),
    terminalReleasesDurableTurn: () => false,
    remoteRunnerRecoveredTurnInFlight: false,
    sandboxRelayCapability: null,
    completeManagedTurnOriginRevocation: vi.fn(),
    flushPending: vi.fn(),
    queueMicrotask: (fn: () => void) => fn(),
    send: vi.fn(),
    log: vi.fn(),
  };
  const emitTurnTerminal = loadWorkerFunction('emitTurnTerminal', scope);
  return { tracker, scope, emitTurnTerminal };
}

describe('emitTurnTerminal stops the structured-limit replay (#4501)', () => {
  it('a completed current turn (silent close) stops the replay', () => {
    const { tracker, scope, emitTurnTerminal } = setup('om_B');
    expect(tracker.classify('', 'idle').status).toBe('limited');
    emitTurnTerminal('om_B', 'completed', undefined, undefined, 'nothing_to_send');
    expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_terminal', turnId: 'om_B' }));
    expect(tracker.classify('', 'idle')).toEqual({ status: 'idle' });
  });

  it('a late completed terminal from a type-ahead predecessor keeps the replay', () => {
    const { tracker, emitTurnTerminal } = setup('om_B');
    emitTurnTerminal('om_A', 'completed');
    expect(tracker.classify('', 'idle').status).toBe('limited');
  });

  it('a failed current turn keeps the replay', () => {
    const { tracker, emitTurnTerminal } = setup('om_B');
    emitTurnTerminal('om_B', 'failed', 'rate_limited');
    expect(tracker.classify('', 'idle').status).toBe('limited');
  });

  it.each([
    { current: 2, terminal: 1, name: 'an older explicit attempt' },
    { current: 2, terminal: undefined, name: 'an attempt-less compatibility terminal' },
    { current: undefined, terminal: 2, name: 'an explicit terminal for an unattempted current turn' },
  ])('$name keeps the current turn replay', ({ current, terminal }) => {
    const { tracker, emitTurnTerminal } = setup('om_B', current);
    emitTurnTerminal('om_B', 'completed', undefined, terminal);
    expect(tracker.classify('', 'idle').status).toBe('limited');
  });

  it('the same explicit current attempt stops the replay', () => {
    const { tracker, emitTurnTerminal } = setup('om_B', 2);
    emitTurnTerminal('om_B', 'completed', undefined, 2);
    expect(tracker.classify('', 'idle')).toEqual({ status: 'idle' });
  });

  it('a newer completed terminal never reuses a cached ambiguous payload', () => {
    const { scope, emitTurnTerminal } = setup('om_B');
    scope.send.mockImplementation(() => { throw new Error('terminal IPC failed'); });
    expect(() => emitTurnTerminal('om_B', 'ambiguous', 'commit_unknown')).toThrow('terminal IPC failed');

    scope.send.mockReset();
    emitTurnTerminal('om_B', 'completed');
    expect(scope.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'turn_terminal', turnId: 'om_B', status: 'completed',
    }));
    expect(scope.send.mock.calls[0]![0]).not.toHaveProperty('errorCode');
  });

  it('local binding requires explicit live transcript provenance even at the same timestamp', () => {
    const tracker = new DirectSubmitBindingTracker();
    tracker.noteSubmission('submit-live-same-ms', 100);
    const scope = {
      directSubmitBindingTracker: tracker,
      revokeDeferredClaudePtyAuthority: vi.fn(),
      isSuppressedNonTerminalMonitorWake: () => false,
      zeroPromptTerminalSync: () => false,
      // The wrapper now forwards genuine user-typed local turns to the sender
      // even in default prompt mode (permission turn binding); this fixture
      // only asserts DirectSubmitBindingTracker side effects.
      send: vi.fn(),
    };
    const notify = loadWorkerFunction('notifyTerminalTurnStarted', scope);
    notify({ turnId: 'local-history', isLocal: true, userUuid: 'history', markTimeMs: 100 });
    expect(tracker.takeForTerminal('local-history')).toBeUndefined();
    notify({ turnId: 'local-live', isLocal: true, userUuid: 'live', markTimeMs: 100, directSubmitLive: true });
    expect(tracker.takeForTerminal('local-live')).toBe('submit-live-same-ms');
  });

  it('a synthesized local terminal carries its bound direct submission exactly once', () => {
    const { scope, emitTurnTerminal } = setup('local-1');
    scope.directSubmitBindingTracker.noteSubmission('submit-local-1', 100);
    scope.directSubmitBindingTracker.bindLocalTurn('local-1', 101, true);
    emitTurnTerminal('local-1', 'completed');
    expect(scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'turn_terminal', turnId: 'local-1', directSubmitId: 'submit-local-1',
    }));
  });
});
