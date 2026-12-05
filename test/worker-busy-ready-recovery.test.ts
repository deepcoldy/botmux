import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { BusyReadyDeferralTracker, shouldRearmBusyProbeAfterSettleAbort } from '../src/utils/busy-ready-deferral.js';
import { BusyReadyFallbackGate } from '../src/utils/busy-ready-fallback.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { CURSOR_FOLLOW_UPS_PANEL, createCursorAdapter } from '../src/adapters/cli/cursor.js';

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
    'scheduleBusyPatternIdleProbe', 'maybeForceReadyOnStaleBusyMarker',
    'recoverDeferredPromptReadyAtTurnTerminal', 'stopReattachIdleProbe']) scope[name] = loadWorkerFunction(name, scope);
  scope.scheduleReattachIdleProbe = loadWorkerFunction('scheduleReattachIdleProbe', scope);
  const recover = () => scope.recoverDeferredPromptReadyAtTurnTerminal({ turnId: 'turn-1', dispatchAttempt: 1 });
  return { scope, recover };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('terminal prompt-ready recovery', () => {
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
