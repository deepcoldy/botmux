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
import { createPiAdapter } from '../src/adapters/cli/pi.js';
import { createOhMyPiAdapter } from '../src/adapters/cli/oh-my-pi.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { IdleDetector, type ProgramStatusEvent } from '../src/utils/idle-detector.js';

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
    'handleBusyProbeSettleAbort', 'probeBusyPatternIdle', 'stopBusyPatternIdleProbe',
    'scheduleBusyPatternIdleProbe', 'maybeForceReadyOnStaleBusyMarker', 'programStatusHoldsBusyProbe',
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
});

describe('OSC 7501 working holds busy-pattern idle probes', () => {
  function programStatusHarness() {
    const h = harness();
    // Keep the real Antigravity OSC/screen capabilities, but isolate the
    // adapter's filesystem-backed session busy probe from this screen test.
    const adapter = Object.assign(createAntigravityAdapter('/bin/agy'), { isSessionBusy: () => false });
    const detector = new IdleDetector(adapter);
    detector.reset({ inputCycle: true });
    Object.assign(h.scope, {
      cliAdapter: adapter,
      idleDetector: detector,
      awaitingFirstPrompt: false,
      screen: '\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n',
    });
    return { ...h, adapter, detector };
  }

  function report(detector: IdleDetector, state: ProgramStatusEvent['state']): void {
    detector.observeProgramStatus({ state, app: 'antigravity' });
  }

  it('antigravity: neither the post-submit probe nor its bounded fallback overrides working', async () => {
    const { scope, detector } = programStatusHarness();
    report(detector, 'working');
    expect(detector.programStatusHeldBusy()).toBe(true);

    scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    // Cross several probe ticks and both compressed bounded-fallback budgets.
    await vi.advanceTimersByTimeAsync(12_000);

    expect(scope.markPromptReady).not.toHaveBeenCalled();
    expect(scope.isPromptReady).toBe(false);
    expect(scope.busyPatternIdleProbeTimer).not.toBeNull();

    // The native terminal remains authoritative and the already-armed retry
    // chain publishes readiness without any additional screen output.
    report(detector, 'done');
    expect(detector.programStatusHeldBusy()).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.isPromptReady).toBe(true);
  });

  it.each(['idle', 'error'] as const)('antigravity: %s releases a held working probe', async state => {
    const { scope, detector } = programStatusHarness();
    report(detector, 'working');
    scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    report(detector, state);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
    expect(scope.isPromptReady).toBe(true);
  });

  it('antigravity: an exact transcript terminal releases a lingering working hold', async () => {
    const { scope, detector } = programStatusHarness();
    report(detector, 'working');
    scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scope.markPromptReady).not.toHaveBeenCalled();

    detector.noteTranscriptTerminal();
    detector.fireIdle();
    expect(detector.programStatusHeldBusy()).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('revalidates working after an async screen settle before publishing ready', async () => {
    const h = harness({ settle: true });
    const adapter = Object.assign(createAntigravityAdapter('/bin/agy'), { isSessionBusy: () => false });
    const detector = new IdleDetector(adapter);
    detector.reset({ inputCycle: true });
    Object.assign(h.scope, {
      cliAdapter: adapter,
      idleDetector: detector,
      awaitingFirstPrompt: false,
      screen: '\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n',
      deferBusyReady: vi.fn(),
    });
    h.scope.deferPromptReadyWhileBusy = loadWorkerFunction('deferPromptReadyWhileBusy', h.scope);
    let finish!: (value: { proceed: boolean }) => void;
    h.scope.settleBackendScreenBeforeIdle.mockImplementationOnce(
      () => new Promise(resolve => { finish = resolve; }),
    );
    h.scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(500);

    // OSC working arrives after the probe's initial screen check but before
    // the async authoritative-screen settle completes.
    report(detector, 'working');
    finish({ proceed: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.scope.markPromptReady).not.toHaveBeenCalled();

    report(detector, 'done');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['pi', () => createPiAdapter('/bin/pi')],
    ['oh-my-pi', () => createOhMyPiAdapter('/bin/omp')],
  ] as const)('%s: retains the existing lost-idle screen recovery contract', async (_cliId, makeAdapter) => {
    const h = harness();
    const adapter = makeAdapter();
    const detector = new IdleDetector(adapter);
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'pi' });
    Object.assign(h.scope, {
      cliAdapter: adapter,
      idleDetector: detector,
      awaitingFirstPrompt: false,
      screen: 'composer without a busy footer',
    });

    h.scope.scheduleBusyPatternIdleProbe('post-submit');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.scope.markPromptReady).toHaveBeenCalledTimes(1);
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
