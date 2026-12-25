import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { BusyReadyDeferralTracker, shouldRearmBusyProbeAfterSettleAbort } from '../src/utils/busy-ready-deferral.js';
import { BusyReadyFallbackGate, FrozenCliEscalationTracker } from '../src/utils/busy-ready-fallback.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { decideAutoRestart } from '../src/core/restart-policy.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { SessionEventGateway } from '../src/core/session-event-gateway.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { CURSOR_FOLLOW_UPS_PANEL, createCursorAdapter } from '../src/adapters/cli/cursor.js';
import { createAntigravityAdapter, parseAntigravityFooterCounts } from '../src/adapters/cli/antigravity.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createPiAdapter } from '../src/adapters/cli/pi.js';
import { finalizeRawCommandDelivery } from '../src/core/raw-command-writer.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { STALE_PROGRAM_STATUS_QUIET_MS } from '../src/utils/stale-program-status.js';

/** Real recovery, probe loop, async settle continuation and bounded fallback.
 * Only screen/backend I/O and the final publication are injected. */
function harness(options: { settle?: boolean; dbOnly?: boolean } = {}) {
  const be = options.settle ? { settleCurrentScreen() {} } : {};
  const scope: Record<string, any> = {
    backend: be, cliSpawnGeneration: 1, backendScreenRevision: 1,
    currentBotmuxTurnId: 'turn-1', currentBotmuxDispatchAttempt: 1,
    isPromptReady: false, awaitingFirstPrompt: true,
    busyReadyDeferral: new BusyReadyDeferralTracker(),
    busyReadyFallbackGate: new BusyReadyFallbackGate(() => ({ fallbackMs: 2_000, stableScreenMs: 1_000 })),
    busyPatternIdleProbeTimer: null, cursorIdleProbeConfirmTimer: null,
    reattachIdleProbeTimer: null, turnTerminalReadyRecovery: null,
    forceReadyAfterTurnTerminal: false, IDLE_PROBE_INTERVAL_MS: 500,
    webTerminalInputGeneration: 0, lastWebTerminalInputAtMs: 0,
    pendingWebTerminalInput: () => false,
    sessionId: 'sid', lastInitConfig: {},
    cliAdapter: { busyPattern: options.dbOnly ? undefined : /BUSY/, readyPattern: /COMPOSER/, isSessionBusy: () => scope.dbBusy },
    dbBusy: false, screen: 'COMPOSER BUSY',
    cliProcessAliveProbe: () => () => true, cliProcessAliveFromBackend: () => true,
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    canCaptureBusyPatternScreen: () => true,
    captureBackendScreen: () => scope.screen,
    busyProbeRegion, stripAnsiScreenText: (text: string) => text,
    CURSOR_FOLLOW_UPS_PANEL,
    traexQuestionHoldsIdle: () => false, reattachedTurnStillOpen: () => false,
    hasLiveAntigravityPendingTasks: () => false,
    hasStructuredLifecycleBlock: () => false,
    codexBridgeFallbackActive: () => false,
    codexBridgeQueue: { hasBlockingTurn: () => false },
    lastStructuredBridgeActivityAtMs: 0,
    settleBackendScreenBeforeIdle: vi.fn(async () => ({ proceed: true })),
    shouldRearmBusyProbeAfterSettleAbort,
    warnPromptReadySkipped: vi.fn(), log: vi.fn(), cliName: () => 'test-cli',
    flushPending: vi.fn(),
    markPromptReady: vi.fn(() => {
      scope.isPromptReady = true;
      scope.busyReadyDeferral.clear('prompt-ready');
      scope.cancelTurnTerminalReadyRecovery();
      scope.stopBusyPatternIdleProbe();
    }),
  };
  scope.busyReadyDeferral.defer({ reason: 'busy-marker', source: 'initial', turnId: 'turn-1', dispatchAttempt: 1 });
  for (const name of ['cancelTurnTerminalReadyRecovery', 'markPromptReadyFromBusyProbe',
    'deferBusyReady', 'handleBusyProbeSettleAbort', 'probeBusyPatternIdle', 'stopBusyPatternIdleProbe',
    'scheduleBusyPatternIdleProbe', 'maybeForceReadyOnStaleBusyMarker',
    'recoverDeferredPromptReadyAtTurnTerminal', 'stopReattachIdleProbe']) scope[name] = loadWorkerFunction(name, scope);
  scope.scheduleReattachIdleProbe = loadWorkerFunction('scheduleReattachIdleProbe', scope);
  const recover = () => scope.recoverDeferredPromptReadyAtTurnTerminal({ turnId: 'turn-1', dispatchAttempt: 1 });
  return { scope, recover };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('terminal prompt-ready recovery', () => {
  it('keeps Pi busy above empty tmux rows after a turn terminal until the status clears', async () => {
    const { scope, recover } = harness();
    scope.cliAdapter = createPiAdapter('/bin/pi');
    scope.screen = 'Working...' + '\r\n'.repeat(50);
    recover();
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.screen = '── ⠴ Working ──' + '\r\n'.repeat(50);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // 历史状态已滚出检测窗口，正文里引用的 Working... 也不应阻塞输入。
    scope.screen = 'Working...\r\n' + 'output\r\n'.repeat(20)
      + 'The log said Working... and exited.\r\n>' + '\r\n'.repeat(28);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('holds an Antigravity idle probe until its background task inventory drains', async () => {
    const { scope } = harness();
    let pending = true;
    scope.cliAdapter = {
      id: 'antigravity', busyPattern: /BUSY/, readyPattern: /COMPOSER/,
      isSessionBusy: () => false,
    };
    scope.awaitingFirstPrompt = false;
    scope.screen = 'COMPOSER';
    scope.hasLiveAntigravityPendingTasks = () => pending;
    scope.scheduleBusyPatternIdleProbe('Antigravity queued-message');

    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();

    pending = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('does not treat a Cursor tool view or visible follow-ups as an idle composer', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.screen = 'Output from a foreground tool';
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.screen = '┌─ follow-ups ────┐\n│ Queued message │\n└────────────────┘\n> Add a follow-up';
    await vi.advanceTimersByTimeAsync(2_500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.screen = '> Add a follow-up';
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('does not publish Cursor post-submit ready while PTY output is still active', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.lastPtyOutputAtMs = Date.now();
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');

    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    scope.lastPtyOutputAtMs = Date.now();
    scope.backendScreenRevision += 1;

    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Once PTY output has stayed quiet past the 1s quiet gate, the next tick
    // enters the 300ms confirm window and then publishes prompt-ready.
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('aborts Cursor post-submit confirm window on a torn frame or busy marker return and re-arms the probe', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');

    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Simulate Ink completing the composer row (`ctrl+c to stop` arrives mid-confirm).
    await vi.advanceTimersByTimeAsync(100);
    scope.backendScreenRevision += 1;
    scope.screen = '→ Add a follow-up   ctrl+c to stop';

    await vi.advanceTimersByTimeAsync(200);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Probe must stay re-armed even when busyReadyDeferral is inactive.
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.screen = '→ Add a follow-up';
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending Cursor confirm window on turn change or explicit stop', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');

    await vi.advanceTimersByTimeAsync(500);
    scope.currentBotmuxDispatchAttempt = 2;
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');
    await vi.advanceTimersByTimeAsync(500);
    scope.stopBusyPatternIdleProbe();
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
  });

  it('invalidates a Cursor confirm window when a web terminal submit lands mid-window', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');

    await vi.advanceTimersByTimeAsync(500); // tick enters the confirm window
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // A direct Web Terminal submit is recorded (generation + activity time)
    // before its PTY echo moves the screen revision.
    scope.webTerminalInputGeneration = 1;
    scope.lastWebTerminalInputAtMs = Date.now();
    await vi.advanceTimersByTimeAsync(300); // confirm expires -> web fence aborts
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();

    // The aborted episode re-arms; the fresh web activity holds the next tick
    // through its quiet window, then a stable confirm publishes.
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('defers a Cursor confirm when a web terminal write is still pending', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.pendingWebTerminalInput = () => true;
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');

    await vi.advanceTimersByTimeAsync(500); // confirm armed
    await vi.advanceTimersByTimeAsync(300); // pending web write -> abort
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();
  });

  it('hands a Cursor quiet defer from the reattach probe to the persistent retry chain', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = true;
    scope.screen = '→ Add a follow-up';
    scope.lastPtyOutputAtMs = Date.now();
    scope.backend.captureCurrentScreen = () => scope.screen;
    scope.scheduleReattachIdleProbe('pipe reattach', scope.backend);

    await vi.advanceTimersByTimeAsync(500); // first reattach tick hits the quiet gate
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    // The quiet defer reports takeover and arms the persistent busy chain; the
    // one-shot reattach timer has fired and is not re-armed.
    expect(scope.reattachIdleProbeTimer).toBeNull();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();

    await vi.advanceTimersByTimeAsync(500); // quiet elapsed -> confirm window
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300); // confirm publishes
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('keeps Cursor fences across a reattach confirm abort into the first-prompt busy retry', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    // A pipe reattach is a live session whose first ready edge this worker has
    // not published yet, so awaitingFirstPrompt stays true through the handoff.
    scope.awaitingFirstPrompt = true;
    scope.screen = '→ Add a follow-up';
    scope.backend.captureCurrentScreen = () => scope.screen;
    let webWritePending = false;
    scope.pendingWebTerminalInput = () => webWritePending;
    scope.scheduleReattachIdleProbe('pipe reattach', scope.backend);

    await vi.advanceTimersByTimeAsync(500); // reattach tick -> confirm window
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // A Web submit lands inside the confirm window; the write stays pending.
    scope.webTerminalInputGeneration = 1;
    scope.lastWebTerminalInputAtMs = Date.now();
    webWritePending = true;
    await vi.advanceTimersByTimeAsync(300); // confirm aborts -> busy chain armed
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();

    // The next busy tick passes requireReadyPattern=true; the Cursor quiet /
    // Web / confirm fences must still apply instead of the direct publish.
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();

    // Pending clears and web activity ages past the quiet window; the retry
    // must go through quiet + a fresh confirm before publishing exactly once.
    webWritePending = false;
    await vi.advanceTimersByTimeAsync(500); // next busy tick -> confirm armed
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300); // confirm expires -> ready
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('makes a fresh-activity quiet defer take over the first-prompt timeout instead of flushing', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    // releaseFirstPromptTimeout clears awaitingFirstPrompt before consulting
    // the probe; the explicit requireReadyPattern:true argument is what the
    // timeout call site passes.
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.lastPtyOutputAtMs = Date.now(); // output still inside the quiet window
    scope.deferPromptReadyWhileBusy = () => false;

    // Mirror the timeout's guard block: `deferPromptReadyWhileBusy(...) ||
    // probeBusyPatternIdle(..., { requireReadyPattern: true,
    // quietDeferTakeover: true })`; the timeout only reaches flushPending when
    // this expression is falsy.
    const timeoutGuardTookOver = scope.deferPromptReadyWhileBusy('cursor first-prompt-timeout', scope.backend)
      || scope.probeBusyPatternIdle('cursor first-prompt-timeout', scope.backend, {
        requireReadyPattern: true,
        quietDeferTakeover: true,
      });

    expect(timeoutGuardTookOver).toBe(true); // quiet defer must be a takeover, not a fall-through
    expect(scope.flushPending).not.toHaveBeenCalled(); // the modeled timeout returns before its flush branch
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull(); // retry chain armed by the quiet defer

    // Activity ages past the quiet window; the chain then runs quiet + confirm
    // and publishes exactly once, without any timeout flush.
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.flushPending).not.toHaveBeenCalled();
  });

  it('does not reset the bounded fallback episode when a periodic tick quiet-defers', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.lastPtyOutputAtMs = Date.now(); // fresh activity -> quiet gate on the first tick
    const resetSpy = vi.spyOn(scope.busyReadyFallbackGate, 'reset');
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit'); // the initial fresh schedule resets once
    resetSpy.mockClear();

    await vi.advanceTimersByTimeAsync(500); // periodic tick -> quiet defer -> false -> tick self-rearm
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    // R5 regression: the quiet handoff re-entered schedule() and reset the
    // fallback episode via handle-inferred "continuing=false". The periodic
    // tick's own re-arm must preserve episode continuity.
    expect(resetSpy).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();
  });

  it('resets the bounded fallback episode when a one-shot caller opts into quiet takeover', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.lastPtyOutputAtMs = Date.now();
    const resetSpy = vi.spyOn(scope.busyReadyFallbackGate, 'reset');

    const tookOver = scope.probeBusyPatternIdle('cursor first-prompt-timeout', scope.backend, {
      requireReadyPattern: true,
      quietDeferTakeover: true,
    });

    expect(tookOver).toBe(true);
    // The takeover starts a genuinely fresh persistent chain; its schedule
    // resets the bounded episode (the complementary fresh-episode semantics).
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();
  });

  it('Web-fresh-only: the fallback force is vetoed while Web activity is fresh, then fires after quiet', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    // The busy marker stays on screen for the whole veto phase, so the
    // busy-present precondition in maybeForce passes: only the activity veto
    // can block the force (this pins the Web/PTY freshness clause).
    const busyRow = '→ Add a follow-up   ctrl+c to stop';
    scope.screen = busyRow;
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');
    await vi.advanceTimersByTimeAsync(1_500); // ticks @500/1000/1500 establish the episode
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Fresh Web timestamp only; pending stays false and the busy row remains.
    scope.lastWebTerminalInputAtMs = Date.now();
    await vi.advanceTimersByTimeAsync(500); // tick @2000
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Refresh the Web activity so the @2500 tick is still inside the quiet window;
    // without the activity veto the accumulated episode crosses fallback here.
    scope.lastWebTerminalInputAtMs = Date.now();
    await vi.advanceTimersByTimeAsync(500); // tick @2500
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Activity settles; the frozen busy marker + accumulated episode let the
    // bounded stale-marker fallback fire exactly once.
    scope.lastWebTerminalInputAtMs = 0;
    await vi.advanceTimersByTimeAsync(500); // tick @3000 -> force
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('pending-only: the fallback force is vetoed while a Web write is pending, then fires after clear', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    // No fresh timestamps; the busy row stays on screen so only the pending
    // veto can block the force.
    scope.screen = '→ Add a follow-up   ctrl+c to stop';
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');
    await vi.advanceTimersByTimeAsync(1_500); // establish the episode
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.pendingWebTerminalInput = () => true;
    await vi.advanceTimersByTimeAsync(500); // tick @2000
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500); // tick @2500: pending veto blocks the threshold force
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    // Pending clears; the bounded fallback releases the frozen busy marker once.
    scope.pendingWebTerminalInput = () => false;
    await vi.advanceTimersByTimeAsync(500); // tick @3000 -> force
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('contains a publication throw inside the Cursor confirm timer and re-arms', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.awaitingFirstPrompt = false;
    scope.busyReadyDeferral.clear('post-submit');
    scope.screen = '→ Add a follow-up';
    scope.markPromptReady = vi.fn(() => { throw new Error('ipc failed'); });
    scope.scheduleBusyPatternIdleProbe('Cursor post-submit');

    await vi.advanceTimersByTimeAsync(500); // confirm armed
    let escaped: unknown = null;
    try {
      await vi.advanceTimersByTimeAsync(300); // publication throws inside the timer
    } catch (err) {
      escaped = err;
    }
    expect(escaped).toBeNull(); // the throw is contained, not escaped to the timer loop
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.log).toHaveBeenCalledWith(expect.stringContaining('Cursor confirm completion failed'));
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull(); // retry chain armed
  });

  it('vetoes screen-driven Cursor idle while a follow-up is visible without a busy hint', () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.screen = '┌─ follow-ups ────┐\n│ Queued message │\n└────────────────┘\n> Add a follow-up';
    scope.idleDetector = { reset: vi.fn() };
    scope.deferBusyReady = vi.fn();
    const defer = loadWorkerFunction<(source: string, backend: object) => boolean>('deferPromptReadyWhileBusy', scope);
    expect(defer('Cursor screen-idle', scope.backend)).toBe(true);
    expect(scope.idleDetector.reset).toHaveBeenCalledOnce();
  });

  it('re-samples Cursor instead of replaying the rejected pre-submit idle edge at expiry', async () => {
    const { scope } = harness();
    scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
    scope.structuredRejectedReadyEvidenceGeneration = 1;
    scope.ptyOutputGeneration = { isCurrent: () => true };
    scope.stopStructuredStartGraceRecheck = vi.fn();
    scope.pruneExpiredStructuredHeadsAndEmit = vi.fn();
    scope.hasStructuredLifecycleBlock = () => false;
    scope.idleDetector = { programStatusHeldBusy: () => false, fireIdle: vi.fn() };
    scope.screen = '┌─ follow-ups ────┐\n│ Queued message │\n└────────────────┘\n> Add a follow-up';

    loadWorkerFunction('redriveRejectedStructuredReady', scope)();
    expect(scope.idleDetector.fireIdle).not.toHaveBeenCalled();
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    scope.screen = '> Add a follow-up';
    // The busy tick fires at 500ms; first-prompt Cursor ticks now also pass the
    // quiet + 300ms confirm window, so advance through the confirm expiry.
    await vi.advanceTimersByTimeAsync(800);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('requires the first composer even after an exact terminal with no prior busy episode', async () => {
    const h = harness({ settle: true }); h.scope.busyReadyDeferral.reset();
    h.scope.screen = 'Booting model...'; h.recover();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    h.scope.screen = 'COMPOSER';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('releases a frozen busy marker only through the bounded positive-composer probe', async () => {
    const h = harness(); h.recover();
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(h.scope.isPromptReady).toBe(true);
    expect(h.scope.busyReadyDeferral.active).toBe(false);
  });

  it.each(['test-cli', 'cursor'])('reports cli_frozen instead of releasing repeated unresponsive %s input', async cli => {
    const { scope, recover } = harness();
    scope.frozenCliEscalation = new FrozenCliEscalationTracker(() => ({ cooldownMs: 120_000 }));
    scope.codexBridgeFallbackActive = () => cli === 'cursor';
    scope.send = vi.fn();
    if (cli === 'cursor') {
      scope.cliAdapter = createCursorAdapter('/bin/cursor-agent');
      scope.screen = '→ Add a follow-up   ctrl+c to stop';
    }
    recover();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.send).not.toHaveBeenCalled();

    scope.isPromptReady = false;
    scope.awaitingFirstPrompt = false;
    scope.currentBotmuxTurnId = 'turn-2';
    scope.currentBotmuxDispatchAttempt = 2;
    scope.frozenCliEscalation.recordInputWrite(scope.backendScreenRevision);
    scope.scheduleBusyPatternIdleProbe('post-submit');
    await vi.advanceTimersByTimeAsync(3_000);

    expect(scope.send).toHaveBeenCalledExactlyOnceWith({
      type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 1,
      autoRestartEligible: true,
      turnId: 'turn-2', dispatchAttempt: 2,
    });
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.isPromptReady).toBe(false);
    expect(scope.busyPatternIdleProbeTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(scope.send).toHaveBeenCalledTimes(1);
  });

  it.each(['no write', 'screen refreshed'])('keeps the original readiness fallback when there is %s', async kind => {
    const { scope, recover } = harness();
    scope.frozenCliEscalation = new FrozenCliEscalationTracker();
    scope.send = vi.fn();
    recover();
    await vi.advanceTimersByTimeAsync(3_000);
    scope.isPromptReady = false;
    if (kind === 'screen refreshed') {
      scope.frozenCliEscalation.recordInputWrite(scope.backendScreenRevision);
      scope.backendScreenRevision += 1;
    }
    scope.scheduleBusyPatternIdleProbe('post-submit');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(2);
    expect(scope.send).not.toHaveBeenCalled();
  });

  it.each(['DB busy', 'open transcript'])('does not escalate unanswered input while %s vetoes the fallback', async kind => {
    const { scope, recover } = harness();
    scope.frozenCliEscalation = new FrozenCliEscalationTracker();
    scope.send = vi.fn();
    recover();
    await vi.advanceTimersByTimeAsync(3_000);
    scope.isPromptReady = false;
    scope.frozenCliEscalation.recordInputWrite(scope.backendScreenRevision);
    if (kind === 'DB busy') scope.dbBusy = true;
    else {
      scope.bridgeJsonlPath = 'inert';
      scope.claudeTranscriptLatestTurnState = () => 'open';
    }
    scope.scheduleBusyPatternIdleProbe('post-submit');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.send).not.toHaveBeenCalled();
  });

  it('keeps an escalation safe in an extracted scope without send', async () => {
    const { scope, recover } = harness();
    scope.frozenCliEscalation = new FrozenCliEscalationTracker();
    scope.frozenCliEscalation.recordForcedReady(scope.backendScreenRevision);
    scope.frozenCliEscalation.recordInputWrite(scope.backendScreenRevision);
    recover();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.busyPatternIdleProbeTimer).toBeNull();
  });

  it.each(['DB busy', 'no composer', 'changing screen', 'open transcript'])('does not override %s after a terminal', async kind => {
    const h = harness();
    if (kind === 'DB busy') h.scope.dbBusy = true;
    if (kind === 'no composer') h.scope.screen = 'BUSY';
    if (kind === 'open transcript') {
      h.scope.bridgeJsonlPath = 'inert'; h.scope.claudeTranscriptLatestTurnState = () => 'open';
    }
    h.recover();
    for (let i = 0; i < 30; i++) {
      if (kind === 'changing screen') h.scope.backendScreenRevision++;
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(h.scope.isPromptReady).toBe(false);
  });

  it.each(['turn', 'attempt', 'backend', 'generation'])('stops the old recovery when its %s changes', async identity => {
    const h = harness(); h.recover();
    if (identity === 'turn') h.scope.currentBotmuxTurnId = 'turn-2';
    if (identity === 'attempt') h.scope.currentBotmuxDispatchAttempt = 2;
    if (identity === 'backend') h.scope.backend = {};
    if (identity === 'generation') h.scope.cliSpawnGeneration++;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(h.scope.busyPatternIdleProbeTimer).toBeNull();
  });

  it.each([false, true])('retries repeated declined async settles (DB-only=%s) until an actual ready edge', async dbOnly => {
    const h = harness({ settle: true, dbOnly }); h.scope.screen = 'COMPOSER';
    for (let i = 0; i < 5; i++) h.scope.settleBackendScreenBeforeIdle.mockResolvedValueOnce({ proceed: false });
    h.recover();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(6);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(h.scope.busyReadyDeferral.active).toBe(false);
  });

  it('retries when the authoritative screen revision changes during settle', async () => {
    const h = harness({ settle: true }); h.scope.screen = 'COMPOSER';
    h.scope.settleBackendScreenBeforeIdle.mockImplementationOnce(async () => {
      h.scope.backendScreenRevision++; return { proceed: true };
    });
    h.recover(); await vi.advanceTimersByTimeAsync(2_000);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(2);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('rechecks Antigravity activity appended during an unchanged screen settle', async () => {
    const h = harness({ settle: true });
    h.scope.cliAdapter.id = 'antigravity';
    h.scope.screen = 'COMPOSER';
    h.scope.deferBusyReady = () => {};
    h.scope.deferPromptReadyWhileBusy = loadWorkerFunction('deferPromptReadyWhileBusy', h.scope);
    h.scope.settleBackendScreenBeforeIdle.mockImplementationOnce(async () => {
      h.scope.dbBusy = true;
      return { proceed: true };
    });
    h.recover();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    h.scope.dbBusy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('a late async settle cannot publish ready for a newer attempt', async () => {
    const h = harness({ settle: true }); h.scope.screen = 'COMPOSER';
    let finish!: (value: { proceed: boolean }) => void;
    h.scope.settleBackendScreenBeforeIdle.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    h.recover(); h.scope.currentBotmuxDispatchAttempt = 2;
    finish({ proceed: true }); await vi.advanceTimersByTimeAsync(2_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
  });

  it('retries a stable probe whose ready publication was blocked by an input-safety gate', async () => {
    const h = harness({ settle: true }); h.scope.screen = 'COMPOSER';
    h.scope.markPromptReady.mockImplementationOnce(() => {});
    h.recover(); await vi.advanceTimersByTimeAsync(2_000);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(2);
    expect(h.scope.isPromptReady).toBe(true);
  });

  it('does not bypass the structured-lifecycle gate even with exact terminal recovery', () => {
    const h = harness();
    Object.assign(h.scope, {
      idleDetector: { isStartupPending: () => false, reset: vi.fn() },
      traexFirstPromptViewportRejects: () => false,
      currentInputDeliveryQuarantine: () => false, currentPostTerminalInputFence: () => false,
      probeStartupBlocker: () => false, holdForNativeSessionFork: () => false,
      stopStructuredStartGraceRecheck: vi.fn(), isCodexAppCliId: () => false,
      readyGate: { shouldHold: () => false }, freshnessInputQueue: { onPromptReady: () => undefined },
      spawnArgvTurnStartGateHolds: () => true, hasStructuredLifecycleBlock: () => true,
      releaseInterruptedStructuredBridgeOnFirstPrompt: vi.fn(),
      codexBridgeQueue: { preStartLeaseRemainingMs: () => undefined, peek: () => [] }, ptyOutputGeneration: { snapshot: () => 1 },
      flushQueuedInputAfterTurnStartEvidence: vi.fn(),
    });
    h.scope.markPromptReady = loadWorkerFunction('markPromptReady', h.scope);
    h.scope.turnTerminalReadyRecovery = { turnId: 'turn-1', dispatchAttempt: 1, backend: h.scope.backend, generation: 1 };
    h.scope.markPromptReadyFromBusyProbe(h.scope.backend);
    expect(h.scope.idleDetector.reset).toHaveBeenCalled();
    expect(h.scope.isPromptReady).toBe(false);
    expect(h.scope.forceReadyAfterTurnTerminal).toBe(false);
  });

  it('holds Antigravity post-submit probe and stale-busy fallback while OSC 7501 working is active, then releases on done/idle', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    const idleEdges: string[] = [];
    detector.onIdle((source) => {
      idleEdges.push(source);
      h.scope.markPromptReady();
    });
    // Start a real input cycle and accept native OSC 7501 `working`.
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });
    expect(detector.programStatusActive()).toBe(true);
    expect(detector.programStatusHeldWorking()).toBe(true);

    h.scope.cliAdapter = {
      ...agyAdapter,
      isSessionBusy: () => false,
    };
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    // Static idle composer with NO `esc to cancel` busy marker — mimics /clear
    // first turn where transcript and busy footer lag behind OSC `working`.
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    // Advance well past BOTH IDLE_PROBE_INTERVAL_MS (500ms) and
    // BUSY_READY_FALLBACK_MS (2_000ms) while staying below staleQuietMs (60s).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(h.scope.log).toHaveBeenCalledWith(
      'Antigravity post-submit idle probe skipped: program status authoritatively reports working',
    );

    // Same-turn OSC `done` ends the turn normally and publishes readiness.
    detector.observeProgramStatus({ state: 'done', app: 'antigravity' });
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(idleEdges).toEqual(['program-status']);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(h.scope.busyPatternIdleProbeTimer).toBeNull();
  });

  it('re-arms Antigravity ZMX settle continuation when OSC 7501 working arrives during async screen settle', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness({ settle: true });
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.reset({ inputCycle: true });

    h.scope.cliAdapter = {
      ...agyAdapter,
      isSessionBusy: () => false,
    };
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.deferBusyReady = () => {};
    h.scope.deferPromptReadyWhileBusy = loadWorkerFunction('deferPromptReadyWhileBusy', h.scope);
    let resolveSettle!: (value: { proceed: boolean }) => void;
    h.scope.settleBackendScreenBeforeIdle.mockImplementationOnce(
      () => new Promise(resolve => { resolveSettle = resolve; }),
    );

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(1);

    // Native `working` arrives while async settle is in flight.
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });
    resolveSettle({ proceed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();
  });

  it('releases lost Antigravity OSC idle via bounded stale-working backstop without overriding provisionalFinal, background work, or blocked', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    const idleEdges: string[] = [];
    detector.onIdle((source) => {
      idleEdges.push(source);
      h.scope.markPromptReady();
    });
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    let provisionalFinal: Record<string, unknown> | undefined = { uuid: 'cand-1' };
    let pendingBg = false;
    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal });
    h.scope.hasLiveAntigravityPendingTasks = () => pendingBg;

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');

    // Past 60s, a provisionalFinal MUST stay held so the quiet-final flusher owns it.
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS + 1_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);

    // Clearing provisionalFinal while background work is pending MUST still stay held.
    provisionalFinal = undefined;
    pendingBg = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);

    // Clearing background work while OSC + PTY are both >= 60s quiet releases cleanly
    // through releaseStaleProgramStatus() -> onIdle('external').
    pendingBg = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(detector.programStatusActive()).toBe(false);
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(idleEdges).toEqual(['external']);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('re-emits the skip log verbatim after a confirmed stale-working release and re-entry', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.onIdle(() => {});
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.isPromptReady = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal: undefined });
    h.scope.hasLiveAntigravityPendingTasks = () => false;

    const skipMessage = 'Antigravity post-submit idle probe skipped: program status authoritatively reports working';
    const verbatimLogs = () => h.scope.log.mock.calls
      .map(call => call[0]).filter(line => line === skipMessage);

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');

    // Advance exactly to the stale-quiet boundary: the tick at 60s confirms the
    // release and returns before the skip-log branch, so the throttle still
    // carries the first episode's state.
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS);
    expect(detector.programStatusActive()).toBe(false);
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(verbatimLogs()).toHaveLength(1);

    // Re-enter the same working reason for the same turn; the next tick is
    // still inside the original 60s emit window but belongs to a new episode.
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });
    await vi.advanceTimersByTimeAsync(500);
    expect(verbatimLogs()).toHaveLength(2);
  });

  it('never forces stale-busy fallback over an active OSC 7501 blocked dialog', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'blocked', kind: 'permission', msg: 'Approve Bash', app: 'antigravity' });

    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = 'Tool confirmation\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS + 10_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusBlock()).toEqual({ kind: 'permission', msg: 'Approve Bash' });
  });

  it('keeps Pi post-submit probe releasing on OSC 7501 working when busy marker clears (cross-CLI guard)', async () => {
    const h = harness();
    const piAdapter = createPiAdapter('/bin/pi');
    h.scope.cliAdapter = piAdapter;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.idleDetector = {
      programStatusActive: () => true,
      programStatusBlock: () => null,
      programStatusHeldWorking: () => true,
    };
    h.scope.screen = 'done\r\n>\r\n';
    h.scope.scheduleBusyPatternIdleProbe('Pi post-submit');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('settles ZMX screen before 60s stale-working release and re-arms on settle abort or inner resync (never deadlocks)', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness({ settle: true });
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    let innerSettleDropped = true;
    detector.onIdle(() => {
      // Simulate ZMX onIdle('external') losing its inner settle barrier to a
      // backend screen resync (leaves isPromptReady=false).
      if (!innerSettleDropped) h.scope.markPromptReady();
    });
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    const resolves: Array<(v: { proceed: boolean }) => void> = [];
    h.scope.settleBackendScreenBeforeIdle = vi.fn(() => new Promise<{ proceed: boolean }>((resolve) => {
      resolves.push(resolve);
    }));
    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal: undefined });
    h.scope.hasLiveAntigravityPendingTasks = () => false;

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    // Reach 60s quiet: must settle BEFORE calling releaseStaleProgramStatus().
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS + 500);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(1);
    expect(detector.programStatusHeldWorking()).toBe(true);

    // First settle aborts -> OSC stays held AND probe timer is re-armed.
    resolves.shift()!({ proceed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();

    // Next tick settles cleanly -> releaseStaleProgramStatus() runs, inner
    // ZMX settle drops (isPromptReady still false), yet probe stays re-armed.
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(2);
    resolves.shift()!({ proceed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(detector.programStatusActive()).toBe(false);
    expect(h.scope.isPromptReady).toBe(false);
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();

    // Subsequent tick recovers via the normal screen probe after settle.
    innerSettleDropped = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(3);
    resolves.shift()!({ proceed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(h.scope.isPromptReady).toBe(true);
  });

  it('re-arms sync probe loop if 60s stale-working release hits a synchronous markPromptReady veto', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    let vetoActive = true;
    h.scope.markPromptReady = vi.fn(() => {
      if (vetoActive) return;
      h.scope.isPromptReady = true;
      h.scope.stopBusyPatternIdleProbe();
    });
    detector.onIdle(() => h.scope.markPromptReady());
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal: undefined });
    h.scope.hasLiveAntigravityPendingTasks = () => false;

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS);
    expect(detector.programStatusActive()).toBe(false);
    expect(h.scope.isPromptReady).toBe(false);
    // Probe loop stayed armed despite the veto.
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();

    vetoActive = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.isPromptReady).toBe(true);
  });

  it('enforces footer-preserving capture, strict Antigravity idle composer, isSessionBusy, and PTY quiet before 60s stale release', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.onIdle(() => h.scope.markPromptReady());
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    let sessionBusy = false;
    let footerScreen = '────────\r\n>\r\n────────\r\n? for shortcuts · 1 subagent(s)\r\n';
    // Raw capture stripped horizontal rules (simulating PtyBackend rawSnapshot)
    h.scope.screen = '\r\n>\r\n\r\n? for shortcuts · 1 subagent(s)\r\n';
    h.scope.captureAntigravityFooterScreen = () => footerScreen;
    h.scope.hasLiveAntigravityPendingTasks = (screen: string) => {
      const counts = parseAntigravityFooterCounts(screen);
      return !!counts && (counts.tasks > 0 || counts.subagents > 0);
    };
    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => sessionBusy };
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal: undefined });

    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');

    // 1. Preserved footer reports 1 subagent -> MUST stay held past 60s.
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS + 1_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);

    // 2. False-idle screens MUST stay held: feedback survey, tall pane with
    //    live `esc to cancel` + quoted `? for shortcuts`, and user draft.
    const falseIdleScreens = [
      'How is Antigravity doing?\r\n1: Bad  2: Good\r\n? for shortcuts\r\n',
      'Working... esc to cancel\r\nquoted: ? for shortcuts\r\n' + '\r\n'.repeat(40),
      '────────\r\n> half typed user draft\r\n────────\r\n? for shortcuts\r\n',
    ];
    for (const candidate of falseIdleScreens) {
      footerScreen = candidate;
      await vi.advanceTimersByTimeAsync(500);
      expect(h.scope.markPromptReady).not.toHaveBeenCalled();
      expect(detector.programStatusHeldWorking()).toBe(true);
    }

    // 3. Clean idle composer + cliAdapter.isSessionBusy() === true -> MUST stay held.
    footerScreen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    sessionBusy = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);

    // 4. Active started turn in codexBridgeQueue without finalText -> MUST stay
    //    held past 60s even when isSessionBusy() is false and composer is clean.
    sessionBusy = false;
    let activeQueueTurns: Array<{ started: boolean; finalText?: string }> = [{ started: true, finalText: undefined }];
    h.scope.codexBridgeQueue = {
      hasBlockingTurn: () => false,
      peek: () => activeQueueTurns,
    };
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);

    // 5. Recent PTY/Web activity (ptyQuietMs < 60s) -> MUST stay held even when OSC quiet > 60s.
    activeQueueTurns = [{ started: true, finalText: 'done' }];
    h.scope.lastWebTerminalInputAtMs = Date.now();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(detector.programStatusHeldWorking()).toBe(true);

    // 6. Once PTY/Web activity also goes quiet for 60s on clean idle composer -> releases cleanly.
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS);
    expect(detector.programStatusActive()).toBe(false);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('takes over the persistent busy probe on quietDeferTakeover when OSC holds working or blocked', () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();

    // Mirrors releaseFirstPromptTimeout calling probeBusyPatternIdle(..., { requireReadyPattern: true, quietDeferTakeover: true }).
    const takenOver = h.scope.probeBusyPatternIdle('Antigravity first-prompt-timeout', h.scope.backend, {
      requireReadyPattern: true,
      quietDeferTakeover: true,
    });
    expect(takenOver).toBe(true);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();
  });

  it('re-arms Antigravity busy probe after deliverRawInput (/clear) switches turnId while OSC working remains held', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.onIdle(() => h.scope.markPromptReady());
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.deferPromptReadyWhileBusy = () => false;
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now();
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal: undefined });
    h.scope.hasLiveAntigravityPendingTasks = () => false;

    // Minimal raw-input wiring to execute real `deliverRawInput` for `/clear`.
    Object.assign(h.scope, {
      cliName: () => 'Antigravity',
      cliRestartInProgress: false,
      structuredBridgeIs: () => false,
      rawInputWriteGeneration: 0,
      renderer: { markNewTurn: vi.fn() },
      usageLimitTracker: { beginTurn: vi.fn() },
      currentUsageLimitSnapshot: () => ({}),
      tmuxScrolledHalfPages: 0,
      markTurnRetired: vi.fn(),
      traexAutoModelController: null,
      setCaptureIdentity: (turnId?: string) => { h.scope.currentBotmuxTurnId = turnId; },
      currentVcMeetingImTurnOrigin: undefined,
      activeTurnAuthority: { revoke: vi.fn(), inheritOrStartControl: vi.fn(() => true), snapshot: () => undefined },
      revokeBackgroundHeldAuthorityForControl: vi.fn(),
      pendingRawInputs: [],
      pendingMessages: [],
      isFlushing: false,
      revokePromptReadiness: vi.fn(() => { h.scope.isPromptReady = false; }),
      beginCliWriteCycle: vi.fn(),
      markTurnExecutionStart: vi.fn(),
      stampMojoTurnMark: vi.fn(),
      writeCliPidMarker: vi.fn(),
      publishSandboxRelayCapability: vi.fn(),
      claudeSwitchKindForCommand: () => undefined,
      armSwitchConfirm: vi.fn(),
      disarmSwitchConfirm: vi.fn(),
      claudeBtwQuestion: () => undefined,
      armBtwCapture: vi.fn(),
      disarmBtwCapture: vi.fn(),
      classifyRawDispatchFailure: () => 'ordinary',
      finalizeRawCommandDelivery,
      isBtwCommand: () => false,
      armBtwOverlayCapture: vi.fn(),
      isCompactCommand: () => false,
      rememberAutoCompactCommand: vi.fn(),
      noteRawInputSubmitted: vi.fn(),
      scheduleRawInputCommitAck: vi.fn(),
      acknowledgeRawInputCommitted: vi.fn(),
      cliSubmissionInFlight: null,
      runExclusiveBackendWrite: async (_be: unknown, fn: () => Promise<void>) => fn(),
      webTerminalInputWireDirty: () => false,
      sendRawCommandLineWithRecoveryFence: async (_be: unknown, _content: string, beforeWrite: () => void) => {
        beforeWrite();
      },
      applyMojoLivePatch: vi.fn(),
      SubmissionWriteError: class extends Error {},
      adoptWriteLock: Promise.resolve(),
      executeSubmissionTransaction: async (_be: unknown, _opts: unknown, fn: (hooks: any) => Promise<void>) => {
        await fn({ beforeWrite: () => {}, afterWrite: () => {} });
      },
      armLocalPassthroughTurn: vi.fn(),
      noteAntigravityConversationChange: vi.fn(),
      isWorkflowWorker: () => false,
      t: (k: string) => k,
      send: vi.fn(),
      emitTurnTerminal: vi.fn(),
      flushPending: vi.fn(),
      activeRestartEpisode: 0,
      effectiveBackendType: 'pty',
    });

    // Turn 1 arms a probe bound to 'turn-1'.
    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    const deliverRawInput = loadWorkerFunction<(msg: any) => Promise<void>>('deliverRawInput', h.scope);
    await deliverRawInput({ type: 'raw_input', content: '/clear', turnId: 'turn-clear-2' });

    // `deliverRawInput` switched turnId while Antigravity kept OSC working held;
    // the re-armed probe bound to 'turn-clear-2' MUST still recover after 60s.
    expect(h.scope.revokePromptReadiness).toHaveBeenCalledTimes(1);
    expect(h.scope.currentBotmuxTurnId).toBe('turn-clear-2');
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();
    // The accepted raw write anchors the new cycle's quiet window.
    expect(typeof h.scope.lastRawInputWriteAtMs).toBe('number');

    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS + 1_000);
    expect(detector.programStatusActive()).toBe(false);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('does not release on the first raw-cycle tick when the inherited OSC/PTY silence is already past 60s', async () => {
    // P2 regression: an old working report + old PTY output can be >60s stale
    // when `/clear` is accepted, but the new cycle's own write must restart the
    // dual-quiet lower bound so the first 500ms tick cannot clear the hold.
    vi.setSystemTime(1_000_000);
    const h = harness();
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.onIdle(() => h.scope.markPromptReady());
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    h.scope.cliAdapter = { ...agyAdapter, isSessionBusy: () => false };
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
    h.scope.lastPtyOutputAtMs = Date.now() - (STALE_PROGRAM_STATUS_QUIET_MS + 1_000);
    h.scope.STALE_PROGRAM_STATUS_QUIET_MS = STALE_PROGRAM_STATUS_QUIET_MS;
    h.scope.antigravityBridgeState = () => ({ provisionalFinal: undefined });
    h.scope.hasLiveAntigravityPendingTasks = () => false;

    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS + 1_000);
    expect(detector.programStatusHeldWorking()).toBe(true);

    // Raw `/clear` accepted: reset + turn switch + write anchor + re-arm.
    detector.reset({ inputCycle: true });
    h.scope.currentBotmuxTurnId = 'turn-clear-2';
    h.scope.lastRawInputWriteAtMs = Date.now();
    h.scope.scheduleBusyPatternIdleProbe('Antigravity raw-input');
    await vi.advanceTimersByTimeAsync(500);

    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();

    // Once the new cycle itself ages past the bound with no output, recovery runs.
    await vi.advanceTimersByTimeAsync(STALE_PROGRAM_STATUS_QUIET_MS);
    expect(detector.programStatusActive()).toBe(false);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('resets BusyReadyFallbackGate while OSC blocked holds so post-unblock does not force ready immediately', async () => {
    vi.setSystemTime(1_000_000);
    const h = harness();
    const claudeAdapter = createClaudeCodeAdapter('/bin/claude');
    const detector = new IdleDetector(claudeAdapter);
    detector.reset({ inputCycle: true });

    h.scope.cliAdapter = { ...claudeAdapter, isSessionBusy: () => false };
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');
    h.scope.screen = '❯\r\n⏵⏵ accept edits on · esc to interrupt\r\n';
    h.scope.backendScreenRevision = 10;

    // 1. Observe one pre-OSC stale-busy tick (starts fallback episode at t=0.5s, fallbackMs=2s).
    h.scope.scheduleBusyPatternIdleProbe('Claude post-submit');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();

    // 2. OSC blocked arrives and holds past fallbackMs (5s > 2s).
    detector.observeProgramStatus({ state: 'blocked', kind: 'permission', msg: 'Approve', app: 'claude' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();

    // 3. Human approves -> transitions to working; the VERY FIRST tick 500ms
    //    later MUST NOT inherit the pre-blocked episode and force ready immediately.
    detector.observeProgramStatus({ state: 'working', app: 'claude' });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
  });

  it('re-arms db-only (isSessionBusy) ZMX settle continuation when OSC blocked arrives mid-settle', async () => {
    const h = harness({ settle: true, dbOnly: true });
    let resolveSettle!: (v: { proceed: boolean }) => void;
    h.scope.settleBackendScreenBeforeIdle = vi.fn(() => new Promise<{ proceed: boolean }>((resolve) => {
      resolveSettle = resolve;
    }));
    const detector = new IdleDetector(createAntigravityAdapter('/bin/agy'));
    detector.reset({ inputCycle: true });
    h.scope.idleDetector = detector;
    h.scope.awaitingFirstPrompt = false;
    h.scope.busyReadyDeferral.clear('post-submit');

    h.scope.scheduleBusyPatternIdleProbe('db-only post-submit');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.settleBackendScreenBeforeIdle).toHaveBeenCalledTimes(1);

    // OSC blocked arrives while the db-only async settle is in flight.
    detector.observeProgramStatus({ state: 'blocked', kind: 'permission', msg: 'Approve', app: 'antigravity' });
    resolveSettle({ proceed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();
    expect(h.scope.busyPatternIdleProbeTimer).not.toBeNull();
  });
});

describe('frozen CLI IPC runtime scope', () => {
  it('uses the assigned same-process runtime without claiming that an unanswered input was accepted', () => {
    const ref = { appId: 'app', sessionId: 'sid' };
    const worker = { workerId: 'worker', generation: 1 };
    const eventScope = new WorkerSessionEventScope(ref, worker);
    const old = eventScope.beginRuntime(undefined, 'physical-cli');
    eventScope.assign(old.bindingId, { runtimeId: 'old-runtime', epoch: 1 });
    const execution = { executionId: 'queued-input', turnId: 'turn-2', dispatchAttempt: 2 };
    eventScope.rememberExecution(execution, old);
    const stamp = loadWorkerFunction('sessionEventMetadata', { workerSessionEventScope: eventScope });
    let report!: () => any;
    eventScope.run(old, () => {
      report = eventScope.bind(() => stamp({
        type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 1,
        turnId: execution.turnId, dispatchAttempt: execution.dispatchAttempt,
      }));
    }, execution);
    const current = eventScope.beginRuntime(undefined, 'physical-cli');
    const runtime = { runtimeId: 'current-runtime', epoch: 2 };
    eventScope.assign(current.bindingId, runtime);
    const message = report();
    expect(message.sessionContract.scope.runtime).toEqual(runtime);
    expect(message.sessionContract.scope.execution).toBeUndefined();
    const gateway = new SessionEventGateway({
      read: () => ({ worker, activeRuntime: runtime, lifecycle: 'active' }),
      authorizedProducer: () => true,
    } as any, ref);
    expect(gateway.admit(message.type, message.sessionContract, worker).kind).toBe('current');
  });

  it('does not let a replaced physical process report a freeze for its successor', () => {
    const ref = { appId: 'app', sessionId: 'sid' };
    const worker = { workerId: 'worker', generation: 1 };
    const eventScope = new WorkerSessionEventScope(ref, worker);
    const old = eventScope.beginRuntime(undefined, 'old-process');
    const oldRuntime = { runtimeId: 'old-runtime', epoch: 1 };
    eventScope.assign(old.bindingId, oldRuntime);
    const stamp = loadWorkerFunction('sessionEventMetadata', { workerSessionEventScope: eventScope });
    let report!: () => any;
    eventScope.run(old, () => {
      report = eventScope.bind(() => stamp({ type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 1 }));
    });
    const current = eventScope.beginRuntime(undefined, 'new-process');
    const runtime = { runtimeId: 'new-runtime', epoch: 2 };
    eventScope.assign(current.bindingId, runtime);
    const message = report();
    expect(message.sessionContract.scope.runtime).toEqual(oldRuntime);
    const gateway = new SessionEventGateway({
      read: () => ({ worker, activeRuntime: runtime, lifecycle: 'active' }),
      authorizedProducer: () => true,
      continuedExecution: () => false,
    } as any, ref);
    expect(gateway.admit(message.type, message.sessionContract, worker).kind).toBe('reject');
  });
});

describe('worker pool frozen CLI recovery', () => {
  function poolHarness() {
    const worker = {};
    const ds: any = { session: { sessionId: 'sid', status: 'active' }, worker, workerGeneration: 1, initConfig: {} };
    const scope: Record<string, any> = {
      ds, worker, workerGeneration: 1, t: 'sid', botCfg: {},
      sessionCliDisplayName: () => 'test-cli',
      logger: { warn: vi.fn(), info: vi.fn() },
      isSharedAdoptSession: () => false,
      isRemoteBackendSession: () => false,
      isSessionTransferring: () => false,
      hasProtectedSessionMutationOwnership: () => false,
      isSessionRestartInFlight: () => false,
      requestSessionRestart: vi.fn(() => ({ attemptId: 'restart-1' })),
      scopedReply: vi.fn(async () => 'notice'),
      // The extracted cli_frozen clause calls the real restart budget and the
      // i18n translator; the sliced clause cannot see worker-pool module scope.
      decideAutoRestart,
      restartCounts: new Map<string, unknown>(),
      tr: (key: string) => key,
      loc: 'zh',
    };
    const handle = loadWorkerPoolMessageHandlers(['cli_frozen'], scope, true);
    const report = (overrides: Record<string, unknown> = {}) => handle({
      type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 7,
      autoRestartEligible: true,
      turnId: 'turn-2', dispatchAttempt: 2,
      ...overrides,
    });
    return { ds, scope, report };
  }

  it('requests a coordinated in-place crash restart for an active local session', async () => {
    const { ds, scope, report } = poolHarness();
    await report();
    expect(scope.requestSessionRestart).toHaveBeenCalledExactlyOnceWith(ds, {
      source: 'cli_crash', notify: expect.any(Function),
    });
    expect(scope.scopedReply).not.toHaveBeenCalled();
    const observer = scope.requestSessionRestart.mock.calls[0][1];
    scope.logger.warn.mockClear();
    observer.notify('succeeded');
    expect(scope.logger.warn).not.toHaveBeenCalled();
    observer.notify('failed');
    observer.notify('timed_out');
    expect(scope.logger.warn).toHaveBeenCalledTimes(2);
  });

  it.each(['suspended', 'closed'])('does not restart or notify a %s session', async status => {
    const { ds, scope, report } = poolHarness();
    ds.session.status = status;
    await report();
    expect(scope.requestSessionRestart).not.toHaveBeenCalled();
    expect(scope.scopedReply).not.toHaveBeenCalled();
  });

  it.each(['worker', 'generation'])('ignores reports from a stale %s', async stale => {
    const { ds, scope, report } = poolHarness();
    if (stale === 'worker') ds.worker = {};
    else ds.workerGeneration += 1;
    await report();
    expect(scope.requestSessionRestart).not.toHaveBeenCalled();
    expect(scope.scopedReply).not.toHaveBeenCalled();
  });

  it.each(['shared adopt', 'adoptedFrom', 'adoptMode', 'remote', 'transferring', 'protected'])(
    'notifies without automatically restarting a %s session', async guard => {
      const { ds, scope, report } = poolHarness();
      if (guard === 'shared adopt') scope.isSharedAdoptSession = () => true;
      if (guard === 'adoptedFrom') ds.adoptedFrom = 'external-session';
      if (guard === 'adoptMode') ds.initConfig.adoptMode = true;
      if (guard === 'remote') scope.isRemoteBackendSession = () => true;
      if (guard === 'transferring') scope.isSessionTransferring = () => true;
      if (guard === 'protected') scope.hasProtectedSessionMutationOwnership = () => true;
      await report();
      expect(scope.requestSessionRestart).not.toHaveBeenCalled();
      const expectedKey = guard === 'remote' ? 'worker.cli_frozen_remote_notice'
        : guard === 'transferring' ? 'worker.cli_frozen_transfer_notice'
          : guard === 'protected' ? 'worker.cli_frozen_protected_notice'
            : 'worker.cli_frozen_adopt_notice';
      expect(scope.scopedReply).toHaveBeenCalledExactlyOnceWith(expectedKey, 'text', 'turn-2');
    },
  );

  it('ignores a frozen report while a restart is already in flight', async () => {
    const { scope, report } = poolHarness();
    scope.isSessionRestartInFlight = () => true;
    await report();
    expect(scope.requestSessionRestart).not.toHaveBeenCalled();
    expect(scope.scopedReply).not.toHaveBeenCalled();
  });

  it('contains a failed protected-session notice without bypassing the restart guard', async () => {
    const { scope, report } = poolHarness();
    scope.hasProtectedSessionMutationOwnership = () => true;
    scope.scopedReply.mockRejectedValueOnce(new Error('offline'));
    await expect(report()).resolves.toBeUndefined();
    expect(scope.requestSessionRestart).not.toHaveBeenCalled();
    expect(scope.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('routes repeated frozen reports through the shared restart budget and stops at the cap', async () => {
    const { scope, report } = poolHarness();
    // Four frozen generations within the 10-minute frozen budget window:
    // the policy allows max 3 restarts (count 1..3), the 4th is denied.
    for (let i = 0; i < 3; i += 1) await report();
    expect(scope.requestSessionRestart).toHaveBeenCalledTimes(3);
    await report();
    expect(scope.requestSessionRestart).toHaveBeenCalledTimes(3);
    expect(scope.scopedReply).toHaveBeenLastCalledWith(
      'worker.cli_frozen_restart_budget_stopped', 'text', 'turn-2',
    );
    expect(scope.logger.warn).toHaveBeenCalledWith(expect.stringContaining('budget exhausted'));
  });

  it('uses the i18n key for the protected-session notice', async () => {
    const { scope, report } = poolHarness();
    scope.isRemoteBackendSession = () => true;
    await report();
    expect(scope.scopedReply).toHaveBeenCalledExactlyOnceWith(
      'worker.cli_frozen_remote_notice', 'text', 'turn-2',
    );
    expect(scope.requestSessionRestart).not.toHaveBeenCalled();
  });

  it.each([undefined, false])('fails safe to manual recovery when auto-restart eligibility is %s', async eligible => {
    const { scope, report } = poolHarness();
    await report({ autoRestartEligible: eligible });
    expect(scope.requestSessionRestart).not.toHaveBeenCalled();
    expect(scope.scopedReply).toHaveBeenCalledExactlyOnceWith(
      'worker.cli_frozen_unconfirmed_notice', 'text', 'turn-2',
    );
    expect(scope.restartCounts.size).toBe(0);
  });
});
