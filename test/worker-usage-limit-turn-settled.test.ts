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

function setup(currentTurnId: string) {
  const tracker = createUsageLimitTracker({ isRateKindSuppressed: () => true });
  tracker.beginTurn('');
  const limit: CliUsageLimitState = {
    limited: true, kind: 'rate', retryAtMs: Date.now() + 300_000, retryLabel: '5-10 min', retryReady: false,
  };
  tracker.noteStructuredLimit(limit);
  const scope: Record<string, any> = {
    usageLimitTracker: tracker,
    sessionId: 'sid', currentBotmuxTurnId: currentTurnId, currentBotmuxDispatchAttempt: undefined,
    kimiActivityObserver: undefined, thinkingTurn: undefined,
    traexQuotaPending: undefined, traexModelAccessSwitchNotice: undefined,
    submitFailureChains: new Map(), cliSpawnGeneration: 1,
    cancelSubmitFailureChainForTerminal: vi.fn(),
    emittedTurnTerminals: { claim: () => true },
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
});
