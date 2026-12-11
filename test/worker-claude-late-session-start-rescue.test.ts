import { describe, expect, it, vi } from 'vitest';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { canStartInjectionFlush } from '../src/core/inject-queue-policy.js';
import {
  claudeComposerHoldsInput,
  decideSessionStartGatedSubmitWarning,
  diagnoseBackendSubmitFailure,
  shouldWaitThroughBusyTurn,
  SUBMIT_POST_SESSION_START_GRACE_MS,
} from '../src/services/submit-failure-diagnosis.js';

const RULE = '─'.repeat(60);
const PARKED_SCREEN = ['Claude Code', '', RULE, '❯ payload', RULE, '  ? for shortcuts'].join('\n');
const EMPTY_SCREEN = ['Claude Code', '', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n');
const IDENTITY = { turnId: 'delivery', dispatchAttempt: 1 };

/** The real deferred recheck of a write made before the spawn's first
 *  SessionStart, with the prompt parked in Claude's input box throughout. */
function lateSessionStartHarness(cliId: string) {
  const h = workerSubmitHarness();
  const pressComposerSubmit = vi.fn(() => true);
  Object.assign(h.scope, {
    readyGate: { shouldHold: () => false, isArmed: true },
    lastInitConfig: { cliId },
    cliAdapter: { ...h.scope.cliAdapter, pressComposerSubmit },
    effectiveBackendType: 'tmux',
    captureBackendScreen: () => PARKED_SCREEN,
    lastPtyActivityAtMs: 0,
    sessionStartSignalAtMs: undefined,
    pressBackendEnter: vi.fn(),
    dropFailedBridgeMark: vi.fn(),
    claudeComposerHoldsInput,
    decideSessionStartGatedSubmitWarning,
    diagnoseBackendSubmitFailure,
    shouldWaitThroughBusyTurn,
    SUBMIT_POST_SESSION_START_GRACE_MS,
    SUBMIT_DIAG_BUSY_SILENCE_MAX_EXTRA: 12,
    SUBMIT_DIAG_ACTIVE_SILENCE_MAX_EXTRA: 1,
  });
  return { h, pressComposerSubmit };
}

/** Exact swallowed-input shape: the only managed write in this generation was
 *  made after the ready-gate timeout, startup SessionStart followed that write,
 *  and the composer is empty because the startup selector consumed the paste. */
function primeSwallowedFirstInput(h: ReturnType<typeof workerSubmitHarness>) {
  h.scope.pendingMessages.length = 0;
  h.scope.captureBackendScreen = () => EMPTY_SCREEN;
  Object.assign(h.scope, {
    cliGenerationTurnWrites: 1,
    lateStartupSessionStartAfterFallbackWrite: true,
    sessionStartSignalAtMs: 15_000,
    currentBotmuxTurnId: IDENTITY.turnId,
    currentBotmuxDispatchAttempt: IDENTITY.dispatchAttempt,
  });
  h.inputDeliveryEvidence.start({
    turnId: IDENTITY.turnId,
    dispatchAttempt: IDENTITY.dispatchAttempt,
    cliGeneration: h.scope.cliSpawnGeneration,
  }, 0, h.scope.webTerminalInputGeneration, h.scope.cliInterruptGeneration);
}

describe('late SessionStart re-submit in the deferred submit recheck', () => {
  it('presses the configured submit key once after the grace, then still warns when that press is lost too', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h, pressComposerSubmit } = lateSessionStartHarness('claude-code');
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);
      h.scope.sessionStartSignalAtMs = 15_000;

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
      expect(pressComposerSubmit).toHaveBeenCalledWith(h.scope.backend);
      expect(h.scope.pressBackendEnter).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('does not spend the sole rescue before a pending SessionStart, then presses once after its grace', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h, pressComposerSubmit } = lateSessionStartHarness('claude-code');
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      h.scope.sessionStartSignalAtMs = 30_000;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
      expect(pressComposerSubmit).toHaveBeenCalledWith(h.scope.backend);
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('still rescues immediately without a SessionStart signal when the ready gate is not armed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h, pressComposerSubmit } = lateSessionStartHarness('claude-code');
    h.scope.readyGate.isArmed = false;
    h.scope.submitActivityEvidenceSince = () => undefined;
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('presses once after an earlier SessionStart when the composer holds the input and a background task keeps the program status working', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h, pressComposerSubmit } = lateSessionStartHarness('claude-code');
    h.scope.idleDetector.programStatusHeldWorking = () => true;
    h.scope.sessionStartSignalAtMs = -30_000;
    h.scope.captureBackendScreen = () => [
      '✻ Cogitated for 10m 6s · done 9:26 PM · 1 shell still running',
      `${'─'.repeat(3)} ↑ 18 more ${'─'.repeat(40)}`,
      '  second last line of the payload\\',
      '  last line of the payload',
      RULE,
      '  ⏵⏵ bypass permissions on · 1 shell',
    ].join('\n');
    try {
      h.schedule('head of a long payload that scrolled out\nsecond last line of the payload\nlast line of the payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(pressComposerSubmit).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('leaves the input box of a CLI other than Claude Code alone', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h, pressComposerSubmit } = lateSessionStartHarness('codex');
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);
      h.scope.sessionStartSignalAtMs = 15_000;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(pressComposerSubmit).not.toHaveBeenCalled();
      expect(h.scope.pressBackendEnter).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });
});

describe('swallowed first input after timeout fallback and late startup SessionStart', () => {
  it('rewrites the first input once and settles through the original receipt chain', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h, pressComposerSubmit } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    const writeInput = h.scope.cliAdapter.writeInput;
    h.recheck.mockImplementation(async () => writeInput.mock.calls.length > 0);
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(writeInput).toHaveBeenCalledWith(h.scope.backend, 'payload', IDENTITY);
      expect(pressComposerSubmit).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20_000);
      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('does not rewrite when the deterministic store receipt already exists', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    h.recheck.mockResolvedValue(true);
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('warns normally without a second rewrite when the replay still has no receipt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledTimes(1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('does not rewrite when the receipt lands between the verdict and the final pre-write probe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    h.recheck
      .mockResolvedValueOnce(false) // 20s: still waiting through the grace period
      .mockResolvedValueOnce(false) // 40s settlement: verdict becomes record-missing
      .mockResolvedValueOnce(true)  // final pre-write probe: a manual/slow submit landed
      .mockResolvedValue(true);
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  const interventions: {
    name: string;
    interfere: (h: ReturnType<typeof workerSubmitHarness>) => void;
  }[] = [
    {
      name: 'a normal SessionStart that did not follow the timeout-fallback write',
      interfere: h => { h.scope.lateStartupSessionStartAfterFallbackWrite = false; },
    },
    {
      name: 'a queued successor input',
      interfere: h => { h.scope.pendingMessages.push({ turnId: 'next', dispatchAttempt: 1, content: 'next' }); },
    },
    {
      name: 'Web terminal input since the original write',
      interfere: h => { h.scope.webTerminalInputGeneration += 1; },
    },
    {
      name: 'an interrupt since the original write',
      interfere: h => { h.scope.cliInterruptGeneration += 1; },
    },
    {
      name: 'a closed session',
      interfere: h => { h.scope.closeRequested = true; },
    },
    {
      name: 'a later managed write',
      interfere: h => { h.scope.cliGenerationTurnWrites = 2; },
    },
  ];
  it.each(interventions)('does not rewrite after $name', async ({ interfere }) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    interfere(h);
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('does not rewrite when the screen capture fails or returns blank (cannot prove an empty composer)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    h.scope.captureBackendScreen = () => '';
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('does not rewrite on a non-authoritative snapshot backend such as ZMX', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    h.scope.backendScreenEvidenceIsAuthoritativeForMutation = () => false;
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it.each([
    ['SGR-only escapes', '\x1b[31m\x1b[1m\x1b[0m'],
    ['alt-buffer clear prefix', '\x1b[?1049h\x1b[H\x1b[2J'],
  ])('does not rewrite when the screen is %s with no visible glyph', async (_name, ansiOnly) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    h.scope.captureBackendScreen = () => ansiOnly;
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('blocks a queued successor from flushing while the one replay write is in flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    let finishReplay!: () => void;
    const writeInput = vi.fn(() => new Promise<{ submitted: boolean; recheck: typeof h.recheck }>(resolve => {
      finishReplay = () => resolve({ submitted: false, recheck: h.recheck });
    }));
    h.scope.cliAdapter.writeInput = writeInput;
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(writeInput).toHaveBeenCalledTimes(1);

      h.scope.pendingMessages.push({ turnId: 'next', dispatchAttempt: 1, content: 'next' });
      await h.flush();
      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.pendingMessages.map((item: { turnId?: string }) => item.turnId)).toEqual(['next']);

      finishReplay();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(writeInput).toHaveBeenCalledTimes(1);
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });

  it('re-drives the queue once the one replay write settles, so a held successor is not stranded', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { h } = lateSessionStartHarness('claude-code');
    primeSwallowedFirstInput(h);
    let finishReplay!: () => void;
    const writeInput = vi.fn(() => new Promise<{ submitted: boolean; recheck: typeof h.recheck }>(resolve => {
      finishReplay = () => resolve({ submitted: false, recheck: h.recheck });
    }));
    h.scope.cliAdapter.writeInput = writeInput;
    const flushSpy = vi.fn(h.flush);
    h.scope.flushPending = flushSpy;
    try {
      h.schedule('payload', h.recheck, 'history', undefined, undefined, 1, IDENTITY);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(writeInput).toHaveBeenCalledTimes(1);

      h.scope.pendingMessages.push({ turnId: 'next', dispatchAttempt: 2, content: 'next' });
      await h.flush();
      expect(writeInput).toHaveBeenCalledTimes(1);

      finishReplay();
      await vi.advanceTimersByTimeAsync(20_000);
      // The fence dropped the enqueue-time flush; the settled replay must re-kick.
      expect(flushSpy).toHaveBeenCalled();
    } finally {
      h.submitFailureChains.clear();
      vi.useRealTimers();
    }
  });
});

describe('late-startup replay fence covers all PTY writers', () => {
  it('holds pending injections while the one replay write is in flight', async () => {
    const { h } = lateSessionStartHarness('claude-code');
    h.scope.pendingMessages.length = 0;
    h.scope.pendingInjections.push({ command: '/compact', barrier: false });
    h.scope.webTerminalInputWireDirty = () => false;
    h.scope.recoverSessionRenameAfterPersistentReattach = () => false;
    h.scope.canStartInjectionFlush = canStartInjectionFlush;
    h.scope.idleDetector.reset = vi.fn();
    const rawWriter = vi.fn(async (_target: unknown, _command: string, beforeWrite?: () => void) => {
      beforeWrite?.();
    });
    h.scope.sendRawCommandLineWithRecoveryFence = rawWriter;
    h.scope.lateStartupFirstInputReplay = {
      generation: h.scope.cliSpawnGeneration,
      backend: h.scope.backend,
      inFlight: true,
    };
    const flushInjections = loadWorkerFunction<() => Promise<void>>('flushPendingInjections', h.scope);

    await flushInjections();

    expect(rawWriter).not.toHaveBeenCalled();
    expect(h.scope.pendingInjections).toHaveLength(1);
  });
});
