import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideSessionRenameSettlement,
  shouldRecoverUnconfirmedSessionRename,
} from '../src/core/session-rename-settlement.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { classifyRestartTeardown } from '../src/adapters/backend/destroy-result.js';
import { isRemoteBackendType } from '../src/core/persistent-backend.js';
import { decideRestartFollowup, restartLaunchSettings } from '../src/core/restart-followup-policy.js';
import { restartSpendsFreshBudget } from '../src/core/restart-fresh-budget.js';
import { WebTerminalInputWireState } from '../src/core/web-terminal-input-controller.js';

afterEach(() => vi.useRealTimers());

describe('unconfirmed rename recovery admission', () => {
  const state = {
    surface: 'settled' as const, elapsedMs: 100, timeoutMs: 100,
    hasQueuedInput: true, alreadyRecovered: false, mayRestart: true,
  };

  it('replaces an idle private CLI only after the wait expires and input is waiting', () => {
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, elapsedMs: 99 })).toBe(false);
    expect(shouldRecoverUnconfirmedSessionRename(state)).toBe(true);
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, hasQueuedInput: false })).toBe(false);
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, alreadyRecovered: true })).toBe(false);
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, mayRestart: false })).toBe(false);
  });

  it.each([undefined, 'unknown', 'occupied', 'unsubmitted', 'blocked'] as const)('does not restart a %s surface by default', surface => {
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, surface, elapsedMs: 10_000 })).toBe(false);
  });

  it('restarts a blocked surface only when the caller marks it as reattach recovery', () => {
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, surface: 'blocked', allowBlocked: true })).toBe(true);
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, surface: 'blocked', allowBlocked: false })).toBe(false);
    expect(shouldRecoverUnconfirmedSessionRename({ ...state, surface: 'blocked', allowBlocked: true, mayRestart: false })).toBe(false);
  });
});

function recoveryHarness(extra: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const followUp = { content: 'follow-up', turnId: 'next', trustedCaller: { requestUserOpenId: 'caller' } };
  const scope: Record<string, any> = {
    backend: {}, lastInitConfig: { cliId: 'traex' }, effectiveBackendType: 'tmux',
    cliRestartInProgress: false, rawInputRestartGate: false, codexAutoUpgrade: undefined,
    closeRequested: false, pendingWebTerminalInput: () => false, commandLineWritesPending: 0,
    isFlushing: false, injectionFlushing: false, pendingMessages: [followUp], pendingRawInputs: [],
    sessionRenameSentAtMs: 0, SESSION_RENAME_RECOVERY_AFTER_MS: 1_000,
    sessionRenameRecoveryUsed: false, abandonedAutomaticRenameCommand: undefined,
    sessionRenameCommand: '/rename expected-title', sessionRenameNativeSessionIdNow: () => 'live-native-thread',
    currentTraexObservedPid: () => 123, findTraexRolloutSetByPid: () => new Set(['live-native-thread']),
    currentBotmuxDispatchAttempt: undefined,
    shouldRecoverUnconfirmedSessionRename, send: vi.fn(), t: (key: string) => key, cliName: () => 'TRAE', log: vi.fn(),
    sessionRenameHistoricalRecorded: undefined, restartCliProcess: vi.fn(), ...extra,
  };
  scope.sessionRenameRecoveryRuntimeAllowed = loadWorkerFunction('sessionRenameRecoveryRuntimeAllowed', scope);
  scope.sessionRenameOwnedRecoverySessionId = loadWorkerFunction('sessionRenameOwnedRecoverySessionId', scope);
  const recover = loadWorkerFunction<(surface: string, opts?: { allowBlocked?: boolean; timeoutMs?: number }) => boolean>('recoverUnconfirmedSessionRename', scope);
  return { scope, followUp, recover };
}

describe('worker rename receipt timeout', () => {
  it('replaces a blocked surface inherited from reattach, with a dedicated notice and once', () => {
    const h = recoveryHarness();
    expect(h.recover('blocked', { allowBlocked: true, timeoutMs: 1_000 })).toBe(true);
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
    expect(h.scope.restartCliProcess).toHaveBeenCalledWith('native session rename receipt timeout', {
      immediate: true, preservePending: true, skipRestartBudget: true, exactResumeSessionId: 'live-native-thread',
    });
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      message: 'worker.session_rename_recovering_blocked',
    }));
    expect(h.scope.abandonedAutomaticRenameCommand).toBe('/rename expected-title');
    expect(h.recover('blocked', { allowBlocked: true, timeoutMs: 1_000 })).toBe(false);
    expect(h.scope.restartCliProcess).toHaveBeenCalledOnce();
  });

  it('does not replace a blocked surface without explicit reattach recovery', () => {
    const h = recoveryHarness();
    expect(h.recover('blocked', { timeoutMs: 1_000 })).toBe(false);
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.send).not.toHaveBeenCalled();
  });

  it.each(['pty', 'tmux', 'hc'])('preserves queued input and the exact native thread on %s, once', effectiveBackendType => {
    const h = recoveryHarness({ effectiveBackendType });
    expect(h.recover('settled')).toBe(true);
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
    expect(h.scope.restartCliProcess).toHaveBeenCalledWith(expect.any(String), {
      immediate: true, preservePending: true, skipRestartBudget: true, exactResumeSessionId: 'live-native-thread',
    });
    expect(h.scope.abandonedAutomaticRenameCommand).toBe('/rename expected-title');
    expect(h.recover('settled')).toBe(false);
    expect(h.scope.restartCliProcess).toHaveBeenCalledOnce();
  });

  it.each([
    { lastInitConfig: { cliId: 'codex' } }, { lastInitConfig: { cliId: 'claude-code' } },
    { lastInitConfig: { cliId: 'traex', adoptMode: true } }, { lastInitConfig: { cliId: 'traex', existingAppServerEndpoint: 'http://shared' } },
    { effectiveBackendType: 'riff' }, { effectiveBackendType: 'zmx' }, { backend: null },
    { closeRequested: true }, { cliRestartInProgress: true }, { rawInputRestartGate: true }, { codexAutoUpgrade: {} },
    { pendingWebTerminalInput: () => true }, { commandLineWritesPending: 1 },
    { isFlushing: true }, { injectionFlushing: true }, { sessionRenameNativeSessionIdNow: () => undefined },
    { currentTraexObservedPid: () => undefined }, { findTraexRolloutSetByPid: () => undefined },
    { findTraexRolloutSetByPid: () => new Set(['different-native-thread']) },
    { findTraexRolloutSetByPid: () => new Set(['live-native-thread', 'different-native-thread']) },
  ])('leaves protected or unproved runtimes untouched: %o', extra => {
    const h = recoveryHarness(extra);
    expect(h.recover('settled')).toBe(false);
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.send).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
  });

  it('also recovers a raw command held behind rename without dequeuing it', () => {
    const raw = { content: '/status', turnId: 'raw' };
    const h = recoveryHarness({ pendingMessages: [], pendingRawInputs: [raw] });
    expect(h.recover('settled')).toBe(true);
    expect(h.scope.pendingRawInputs).toEqual([raw]);
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'raw' }));
  });

  it('does not re-arm the failed automatic title after recovery, but allows a new title', () => {
    const h = recoveryHarness({
      lastInitConfig: { cliId: 'traex' },
      supportsPostSubmitRenameSessionTitle: () => true, codexRpcEngine: undefined, remoteWsUrl: undefined,
      isRemoteBackendType: () => false, cliAdapter: { buildSessionRenameCommand: (title: string) => '/rename ' + title },
      nativeSessionTitleRevision: 0, nativeSessionTitleAppliedThreadId: undefined,
      stopNativeSessionTitleSync: vi.fn(), pendingSessionRename: null, flushPending: vi.fn(),
    });
    expect(h.recover('settled')).toBe(true);
    const queue = loadWorkerFunction<(title: string) => boolean>('queuePostSubmitNativeSessionTitle', h.scope);
    expect(queue('expected-title')).toBe(false);
    expect(h.scope.pendingSessionRename).toBe(null);
    expect(queue('new-title')).toBe(true);
    expect(h.scope.pendingSessionRename).toBe('new-title');
  });
});

/** Drives the real `settleSessionRename('timer')` composition seam: the
 *  provenance flag inherited from persistent reattach must be the only thing
 *  that authorizes `allowBlocked` on the blocked recovery call. The direct
 *  `recoverUnconfirmedSessionRename` cases above prove the admission gate;
 *  these prove the call-site wiring that decides whether an ordinary blocked
 *  dialog/draft is ever replaced. */
function settleBlockedWiringHarness(reattachProvenance: boolean, elapsedMs = 100_000) {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const followUp = { content: 'follow-up', turnId: 'next', trustedCaller: { requestUserOpenId: 'caller' } };
  const scope: Record<string, any> = {
    backend: {}, lastInitConfig: { cliId: 'traex' }, effectiveBackendType: 'tmux',
    cliRestartInProgress: false, rawInputRestartGate: false, codexAutoUpgrade: undefined,
    closeRequested: false, pendingWebTerminalInput: () => false, commandLineWritesPending: 0,
    isFlushing: false, injectionFlushing: false, pendingMessages: [followUp], pendingRawInputs: [], pendingAdoptMessages: [],
    webTerminalInputGeneration: 0,
    sessionRenamePhase: 'sent',
    sessionRenamePreserveReattachReadiness: reattachProvenance,
    sessionRenameBlockedReattachRecovery: reattachProvenance ? {
      webInputGeneration: 0, surfaceFingerprint: 'inherited-blocked', cancelNoticeSent: false,
    } : undefined,
    sessionRenameSentAtMs: 100_000 - elapsedMs,
    SESSION_RENAME_IDLE_TIMEOUT_MS: 5_000,
    SESSION_RENAME_RECHECK_MS: 2_000,
    SESSION_RENAME_SLOW_RECHECK_MS: 10_000,
    SESSION_RENAME_FAST_RECHECK_WINDOW_MS: 30_000,
    SESSION_RENAME_HOLD_TIMEOUT_MS: 45_000,
    SESSION_RENAME_RECOVERY_AFTER_MS: 60_000,
    sessionRenameRecoveryUsed: false, abandonedAutomaticRenameCommand: undefined,
    sessionRenameCommand: '/rename expected-title',
    sessionRenameSurfaceSnapshotNow: () => ({
      surface: scope.currentSurface ?? 'blocked', fingerprint: scope.currentFingerprint ?? 'inherited-blocked',
    }),
    sessionRenameRecorded: () => false,
    sessionRenameHistoricalRecorded: undefined,
    sessionRenameResubmitted: false,
    sessionRenameHoldLogged: false, sessionRenameHoldTimeoutLogged: false,
    sessionRenameNativeSessionIdNow: () => 'live-native-thread',
    currentTraexObservedPid: () => 123, findTraexRolloutSetByPid: () => new Set(['live-native-thread']),
    currentBotmuxDispatchAttempt: undefined,
    shouldRecoverUnconfirmedSessionRename, decideSessionRenameSettlement,
    send: vi.fn(), t: (key: string) => key, cliName: () => 'TRAE', log: vi.fn(),
    restartCliProcess: vi.fn(), resubmitSessionRename: vi.fn(() => true),
    notifySessionRenameInputHeld: vi.fn(), notifySessionRenameInputTimeout: vi.fn(),
    armSessionRenameIdleTimeout: vi.fn(), forceClearSessionRenameInFlight: vi.fn(),
    restoreSessionRenameReadiness: vi.fn(), flushPending: vi.fn(),
    idleDetector: { programStatusHeldBusy: () => false, adoptPromptReady: vi.fn() },
    programStatusBlockedHoldsTypeAhead: () => false,
    isPromptReady: false, reattachOpenTurnGate: true,
  };
  scope.sessionRenameRecoveryRuntimeAllowed = loadWorkerFunction('sessionRenameRecoveryRuntimeAllowed', scope);
  scope.sessionRenameOwnedRecoverySessionId = loadWorkerFunction('sessionRenameOwnedRecoverySessionId', scope);
  scope.sessionRenameRecoveryPermanentlyUnavailable = loadWorkerFunction('sessionRenameRecoveryPermanentlyUnavailable', scope);
  scope.sessionRenameBlockedReattachRecoveryAllowed = loadWorkerFunction('sessionRenameBlockedReattachRecoveryAllowed', scope);
  scope.notifySessionRenameBlockedRecoveryCancelled = loadWorkerFunction('notifySessionRenameBlockedRecoveryCancelled', scope);
  scope.recoverUnconfirmedSessionRename = loadWorkerFunction<
    (surface: string, opts?: { allowBlocked?: boolean; timeoutMs?: number }) => boolean
  >('recoverUnconfirmedSessionRename', scope);
  const settle = loadWorkerFunction<(source: 'prompt' | 'timer') => void>('settleSessionRename', scope);
  return { scope, settle, followUp };
}

function armPersistentBlockedReattach(
  h: ReturnType<typeof settleBlockedWiringHarness>, ready: boolean,
): void {
  Object.assign(h.scope, {
    sessionRenamePhase: 'idle', sessionRenameSentAtMs: 0,
    sessionRenameCommand: undefined, sessionRenameRecorded: undefined, sessionRenameHistoricalRecorded: undefined,
    sessionRenamePreserveReattachReadiness: false, sessionRenameBlockedReattachRecovery: undefined,
    sessionRenameReattachRecoveryGeneration: -1, cliSpawnGeneration: 7,
    lastSpawnPersistentReattach: true,
    lastInitConfig: { cliId: 'traex', nativeSessionTitle: 'expected-title' },
    cliAdapter: {
      buildSessionRenameCommand: (title: string) => `/rename ${title}`,
      sessionRenameSurface: () => 'blocked', watchSessionRename: () => () => false,
    },
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    traexPersistentReattachBusyComposerFence: () => false,
    cliSubmissionInFlight: false, sessionRenameReattachRetryTimer: null,
    armSessionRenameReattachRecoveryRetry: vi.fn(),
    sessionRenameHoldLogged: false, sessionRenameHoldNoticeSent: false,
    sessionRenameHoldTimeoutLogged: false, sessionRenameHoldTimeoutNoticeSent: false,
    isPromptReady: ready, reattachOpenTurnGate: !ready,
  });
  const recover = loadWorkerFunction<() => boolean>('recoverSessionRenameAfterPersistentReattach', h.scope);
  expect(recover()).toBe(true);
  expect(h.scope.sessionRenamePhase).toBe('sent');
}

describe('settleSessionRename blocked recovery wiring', () => {
  it('restarts the owned CLI through the timer when blocked carries reattach provenance', () => {
    const h = settleBlockedWiringHarness(true);
    h.settle('timer');
    expect(h.scope.restartCliProcess).toHaveBeenCalledOnce();
    expect(h.scope.restartCliProcess).toHaveBeenCalledWith('native session rename receipt timeout', {
      immediate: true, preservePending: true, skipRestartBudget: true, exactResumeSessionId: 'live-native-thread',
    });
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      message: 'worker.session_rename_recovering_blocked',
    }));
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
    // Recovery owns the tick: the generic hold-timeout notice and re-arm must not run.
    expect(h.scope.notifySessionRenameInputTimeout).not.toHaveBeenCalled();
    expect(h.scope.armSessionRenameIdleTimeout).not.toHaveBeenCalled();
  });

  it('preserves a draft over an already recorded rename, then drains when the composer clears', () => {
    const h = settleBlockedWiringHarness(true);
    armPersistentBlockedReattach(h, false);
    h.scope.sessionRenameHistoricalRecorded = () => true;
    vi.advanceTimersByTime(45_000);
    h.settle('timer');
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.forceClearSessionRenameInFlight).not.toHaveBeenCalled();
    expect(h.scope.flushPending).not.toHaveBeenCalled();

    h.scope.currentSurface = 'settled';
    h.settle('timer');
    expect(h.scope.forceClearSessionRenameInFlight).toHaveBeenCalledOnce();
    expect(h.scope.restoreSessionRenameReadiness).toHaveBeenCalledWith('settled', { preserveReattachGate: true });
    expect(h.scope.flushPending).toHaveBeenCalledOnce();
    expect(h.scope.send).not.toHaveBeenCalled();
  });

  it('accepts a confirmed empty prompt after Web input without resubmitting or restarting', () => {
    const h = settleBlockedWiringHarness(true);
    h.scope.webTerminalInputGeneration++;
    h.settle('timer');
    h.scope.sessionRenameHistoricalRecorded = () => true;
    h.scope.currentSurface = 'settled';
    h.settle('prompt');
    expect(h.scope.forceClearSessionRenameInFlight).toHaveBeenCalledOnce();
    expect(h.scope.resubmitSessionRename).not.toHaveBeenCalled();
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.flushPending).not.toHaveBeenCalled();
  });

  it('never restarts an ordinary blocked surface whose rename is not reattach-inherited', () => {
    const h = settleBlockedWiringHarness(false);
    h.settle('timer');
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.send).not.toHaveBeenCalledWith(expect.objectContaining({
      message: 'worker.session_rename_recovering_blocked',
    }));
    // The blocked surface stays on the bounded hold path with the cap notice and re-check.
    expect(h.scope.notifySessionRenameInputTimeout).toHaveBeenCalledWith('held');
    expect(h.scope.armSessionRenameIdleTimeout).toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
  });

  it('keeps the blocked reattach recovery behind the 45s cap', () => {
    const h = settleBlockedWiringHarness(true, 1_000);
    h.settle('timer');
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.notifySessionRenameInputHeld).toHaveBeenCalled();
  });

  it.each([false, true])('recovers an inherited blocked surface after a ready=%s persistent reattach', ready => {
    const h = settleBlockedWiringHarness(false);
    armPersistentBlockedReattach(h, ready);
    expect(h.scope.sessionRenamePreserveReattachReadiness).toBe(!ready);
    expect(h.scope.sessionRenameBlockedReattachRecovery).toMatchObject({
      webInputGeneration: 0, surfaceFingerprint: 'inherited-blocked',
    });

    vi.setSystemTime(145_000);
    h.settle('timer');

    expect(h.scope.restartCliProcess).toHaveBeenCalledOnce();
    expect(h.scope.restartCliProcess).toHaveBeenCalledWith('native session rename receipt timeout', {
      immediate: true, preservePending: true, skipRestartBudget: true, exactResumeSessionId: 'live-native-thread',
    });
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
  });

  it('permanently cancels blocked recovery after tmux-attach input, even if the viewport becomes identical', async () => {
    const h = settleBlockedWiringHarness(true);
    const ws = { readyState: 1, once: vi.fn(), close: vi.fn() };
    const wire = new WebTerminalInputWireState();
    Object.assign(h.scope, {
      cliSpawnGeneration: 7, cliLifetimeNonce: 11,
      lastWebTerminalInputAtMs: 0, webTerminalInputBackendScreenRevision: 0, backendScreenRevision: 0,
      webTerminalSubmitGeneration: 0,
      traexNativeViewportEvidence: { clear: vi.fn() },
      webTerminalInputControllers: new Set(), webTerminalAttachInputs: new Set(), webTerminalDirtyTarget: undefined,
      WebSocket: { OPEN: 1 }, authedClients: new Set([ws]), workerSessionEventScope: undefined,
      nativeSessionForkPending: () => false, webTerminalInputTargetCurrent: () => true,
      webTerminalInputWireState: () => wire,
      cancelDeploymentForTerminalInput: async () => true,
      noteTerminalEffortInput: vi.fn(), revokeDeferredClaudePtyAuthority: vi.fn(),
      supersedeBackgroundAuthorityHold: vi.fn(), auditTerminalInput: vi.fn(), recheckAfterWebInput: vi.fn(),
    });
    h.scope.noteWebTerminalInput = loadWorkerFunction('noteWebTerminalInput', h.scope);
    h.scope.webTerminalInputWireDirty = loadWorkerFunction('webTerminalInputWireDirty', h.scope);
    h.scope.pendingWebTerminalInput = loadWorkerFunction('pendingWebTerminalInput', h.scope);
    const makeController = loadWorkerFunction<(...args: any[]) => { accept(data: string): Promise<string> }>(
      'makeWebTerminalInputController', h.scope,
    );
    const write = vi.fn(() => true);
    // Omitting countHuman matches the production tmux-attach route exactly.
    const controller = makeController(ws, undefined, write);

    expect(await controller.accept('x')).toBe('forwarded');
    expect(await controller.accept('\x7f')).toBe('forwarded');
    expect(write).toHaveBeenCalledTimes(2);
    expect(h.scope.webTerminalInputGeneration).toBe(2);
    expect(h.scope.webTerminalSubmitGeneration).toBe(0);
    expect(h.scope.pendingWebTerminalInput()).toBe(false);
    h.settle('timer');
    h.settle('timer');

    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.sessionRenameBlockedReattachRecovery.cancelReason).toBe('web-input');
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
    expect(h.scope.notifySessionRenameInputTimeout).not.toHaveBeenCalled();
    expect(h.scope.send).toHaveBeenCalledOnce();
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      message: 'worker.session_rename_recovery_cancelled', turnId: 'next',
    }));

    // Cancellation owns the whole operation, not only the current blocked tick.
    h.scope.currentSurface = 'settled';
    h.scope.currentFingerprint = 'settled';
    vi.setSystemTime(160_000);
    h.settle('timer');
    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.flushPending).not.toHaveBeenCalled();
    expect(h.scope.send).toHaveBeenCalledOnce();
  });

  it('keeps recovery cancelled when an inherited blocked surface changes and later becomes textually identical', () => {
    const h = settleBlockedWiringHarness(true);
    h.scope.currentFingerprint = 'a draft edited outside Web input';
    h.settle('timer');
    h.scope.currentFingerprint = 'inherited-blocked';
    h.settle('timer');

    expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
    expect(h.scope.sessionRenameBlockedReattachRecovery.cancelReason).toBe('surface-changed');
    expect(h.scope.pendingMessages).toEqual([h.followUp]);
    expect(h.scope.notifySessionRenameInputTimeout).not.toHaveBeenCalled();
    expect(h.scope.send).toHaveBeenCalledOnce();
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      message: 'worker.session_rename_recovery_cancelled', turnId: 'next',
    }));
  });

  it.each(['settled', 'unknown', 'occupied', 'unsubmitted'] as const)(
    'does not restart, release, or resubmit after cancellation when the surface becomes %s', surface => {
      const h = settleBlockedWiringHarness(true);
      h.scope.currentSurface = surface;
      h.scope.currentFingerprint = `changed:${surface}`;
      h.settle('timer');
      h.settle('timer');

      expect(h.scope.restartCliProcess).not.toHaveBeenCalled();
      expect(h.scope.flushPending).not.toHaveBeenCalled();
      expect(h.scope.resubmitSessionRename).not.toHaveBeenCalled();
      expect(h.scope.sessionRenamePhase).toBe('sent');
      expect(h.scope.sessionRenameBlockedReattachRecovery.cancelReason).toBe('surface-changed');
      expect(h.scope.pendingMessages).toEqual([h.followUp]);
      expect(h.scope.notifySessionRenameInputTimeout).not.toHaveBeenCalled();
      expect(h.scope.notifySessionRenameInputHeld).not.toHaveBeenCalled();
      expect(h.scope.send).toHaveBeenCalledOnce();
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        message: 'worker.session_rename_recovery_cancelled', turnId: 'next',
      }));
      expect(h.scope.armSessionRenameIdleTimeout).toHaveBeenCalledWith(10_000);
    },
  );
});

describe('closing a session during rename recovery', () => {
  function restartHarness(destroySession?: () => Promise<void>, cliId = 'traex') {
    vi.useFakeTimers();
    const scope: Record<string, any> = {
      closeRequested: false, lastInitConfig: { cliId, workingDir: '/fixture' },
      backend: { destroySession }, effectiveBackendType: 'pty',
      cliSpawnGeneration: 1, cliRestartEpoch: 0, consecutiveInWorkerRestarts: 0,
      intentionallyRetiredBackends: new WeakSet(), submitFailureChains: new Map(),
      inputDeliveryEvidence: new Map(), queuedActivationReceipts: new Map(),
      classifyRestartTeardown, isRemoteBackendType, decideRestartFollowup,
      restartLaunchSettings, restartSpendsFreshBudget,
      revokeManagedTurnOriginForRestart: vi.fn(), stopOwnedSessionScope: vi.fn(),
      startScreenUpdates: vi.fn(), startStuckDetector: vi.fn(), adoptPendingLaunchConvergence: vi.fn(),
      codexRpcEligible: () => false, sandboxEnabled: () => false, traexAutoModelRuntimeEligible: () => false,
      prepareCodexNativeTitleGeneration: async () => {}, log: vi.fn(),
      sendFatalWorkerErrorAndExit: vi.fn(), CliSpawnSupersededError: class extends Error {},
    };
    scope.killCli = vi.fn(() => { scope.backend = null; });
    scope.spawnCli = vi.fn(async () => { scope.backend = {}; });
    const restart = loadWorkerFunction<(reason: string, opts: object) => Promise<void>>('restartCliProcess', scope);
    return { scope, restart };
  }

  it.each(['traex', 'codex', 'claude-code'])('does not spawn %s when close begins during the replacement delay', async cliId => {
    const h = restartHarness(undefined, cliId);
    const settled = vi.fn();
    await h.restart('rename recovery', { immediate: true, preservePending: true, skipRestartBudget: true, onRespawnSettled: settled });
    expect(h.scope.killCli).toHaveBeenCalledOnce();
    h.scope.closeRequested = true;
    await vi.advanceTimersToNextTimerAsync();
    expect(h.scope.spawnCli).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledWith('superseded');
  });

  it('lets close take over while the old CLI teardown is still pending', async () => {
    let finish!: () => void;
    const h = restartHarness(() => new Promise<void>(resolve => { finish = resolve; }));
    const settled = vi.fn();
    const restarting = h.restart('rename recovery', { immediate: true, preservePending: true, skipRestartBudget: true, onRespawnSettled: settled });
    h.scope.closeRequested = true;
    finish();
    await restarting;
    await vi.advanceTimersToNextTimerAsync();
    expect(h.scope.killCli).not.toHaveBeenCalled();
    expect(h.scope.spawnCli).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledWith('superseded');
  });

  it.each(['traex', 'codex', 'claude-code'])('refuses a legacy %s spawn after close without a runtime reservation scope', async cliId => {
    class Superseded extends Error {}
    const body = vi.fn();
    const spawn = loadWorkerFunction<(cfg: object) => Promise<void>>('spawnCli', {
      closeRequested: true, CliSpawnSupersededError: Superseded,
      workerSessionEventScope: undefined, spawnCliBody: body,
    });
    await expect(spawn({ cliId })).rejects.toBeInstanceOf(Superseded);
    expect(body).not.toHaveBeenCalled();
  });
});
