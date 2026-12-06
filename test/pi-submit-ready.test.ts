import { afterEach, describe, expect, it, vi } from 'vitest';

import registerBotmuxTurnBoundaryExtension from '../src/adapters/cli/pi-turn-boundary-extension.js';
import {
  PI_SUBMIT_READY_KIND,
  PI_SUBMIT_READY_NONCE_ENV,
  PiSubmitReadyGate,
  isPiSubmitReadyEvent,
  shouldArmPiSubmitReadyGate,
} from '../src/adapters/cli/pi-submit-ready.js';
import { ProgramStatusFramingStream } from '../src/utils/program-status-parser.js';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const NONCE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('pi submit-ready gate (pure state)', () => {
  it('arms only for a fresh, non-adopt, non-reattach Pi spawn on a raw-byte backend', () => {
    const fresh = { cliId: 'pi', adoptMode: false, willReattachPersistent: false, backendType: 'tmux' };
    expect(shouldArmPiSubmitReadyGate(fresh)).toBe(true);
    for (const backendType of ['pty', 'tmux']) {
      expect(shouldArmPiSubmitReadyGate({ ...fresh, backendType })).toBe(true);
    }
    // Snapshot/render-only channels never provably carry the CLI's raw OSC:
    // Herdr rebuilds from read snapshots, Zmx exposes only tail history, and
    // zellij is an attach-client PTY showing rendered output.
    for (const backendType of ['zellij', 'herdr', 'zmx', 'orca', 'mojo', 'remote-runner', undefined]) {
      expect(shouldArmPiSubmitReadyGate({ ...fresh, backendType })).toBe(false);
    }
    expect(shouldArmPiSubmitReadyGate({ ...fresh, cliId: 'oh-my-pi' })).toBe(false);
    expect(shouldArmPiSubmitReadyGate({ ...fresh, cliId: 'claude-code' })).toBe(false);
    expect(shouldArmPiSubmitReadyGate({ ...fresh, adoptMode: true })).toBe(false);
    expect(shouldArmPiSubmitReadyGate({ ...fresh, willReattachPersistent: true })).toBe(false);
  });

  it('holds until the exact nonce arrives, once', () => {
    const gate = new PiSubmitReadyGate();
    expect(gate.shouldHold()).toBe(false);
    gate.arm(NONCE);
    expect(gate.shouldHold()).toBe(true);
    expect(gate.receive('old-process-nonce')).toBe(false);
    expect(gate.shouldHold()).toBe(true);
    expect(gate.receive(undefined)).toBe(false);
    expect(gate.receive(NONCE)).toBe(true);
    expect(gate.shouldHold()).toBe(false);
    expect(gate.receive(NONCE)).toBe(false);
  });

  it('accepts only the marker kind and a parser-legal nonce', () => {
    expect(isPiSubmitReadyEvent({ kind: PI_SUBMIT_READY_KIND })).toBe(true);
    expect(isPiSubmitReadyEvent({ kind: 'permission' })).toBe(false);
    expect(() => new PiSubmitReadyGate().arm(NONCE)).not.toThrow();
    expect(() => new PiSubmitReadyGate().arm('has space')).toThrow();
    expect(() => new PiSubmitReadyGate().arm('x'.repeat(33))).toThrow();
  });

  it('makes shouldWriteNow hold even for a booted type-ahead CLI', () => {
    const base = {
      isPromptReady: false,
      isFlushing: false,
      supportsTypeAhead: true,
      awaitingFirstPrompt: false,
      startupComplete: true,
    };
    expect(shouldWriteNow(base)).toBe(true);
    expect(shouldWriteNow({ ...base, holdForPiSubmitReady: true })).toBe(false);
  });
});

// The .mjs is what the real Pi process loads; the typed twin must not drift.
const implementations = [
  ['typed twin (.ts)', async () => registerBotmuxTurnBoundaryExtension],
  ['runtime source (.mjs)', async (): Promise<typeof registerBotmuxTurnBoundaryExtension> =>
    (await import('../src/adapters/cli/pi-turn-boundary-extension.mjs' as string)).default],
] as const;

describe('pi submit-ready marker emission', () => {
  for (const [name, load] of implementations) {
    it(`${name}: emits the nonce marker once on session_start and only with a valid env`, async () => {
      const register = await load();
      let stdout = '';
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
        stdout += String(chunk);
        return true;
      }) as any);
      const handlers: Record<string, (event?: any, ctx?: any) => any> = {};
      register({
        on: (event: string, handler: any) => { handlers[event] = handler; },
        appendEntry: vi.fn(),
      } as any);

      // No env (oh-my-pi after the worker scrubs it): no marker, ever.
      delete process.env[PI_SUBMIT_READY_NONCE_ENV];
      handlers.session_start({ reason: 'startup' });
      expect(stdout).toBe('');

      process.env[PI_SUBMIT_READY_NONCE_ENV] = 'bad nonce';
      handlers.session_start({ reason: 'startup' });
      expect(stdout).toBe('');

      process.env[PI_SUBMIT_READY_NONCE_ENV] = NONCE;
      handlers.session_start({ reason: 'startup' });
      expect(stdout).toBe(`\x1b]7501;state=idle:kind=${PI_SUBMIT_READY_KIND}:id=${NONCE}\x07`);
      expect(process.env[PI_SUBMIT_READY_NONCE_ENV]).toBeUndefined();

      // A later reload/new session_start must not re-emit.
      handlers.session_start({ reason: 'reload' });
      expect(stdout).toBe(`\x1b]7501;state=idle:kind=${PI_SUBMIT_READY_KIND}:id=${NONCE}\x07`);
    });
  }
});

function ptyScope(opts: { programStatus?: ProgramStatusFramingStream | null } = {}) {
  const gate = new PiSubmitReadyGate();
  gate.arm(NONCE);
  const markPromptReady = vi.fn();
  const flushPending = vi.fn();
  const scope: Record<string, any> = {
    programStatusStream: opts.programStatus === undefined ? null : opts.programStatus,
    piSubmitReadyMarkerStream: opts.programStatus ? null : new ProgramStatusFramingStream(),
    piSubmitReadyGate: gate,
    handlePtyDataChunk: vi.fn(),
    lastPtyActivityAtMs: 0,
    lastPtyProgressAtMs: 0,
    log: vi.fn(),
    markPromptReady,
    flushPending,
    backend: { write: vi.fn() },
    cliSpawnGeneration: 1,
    cliRestartInProgress: false,
    closeRequested: false,
    // The microtask only re-drives flush after markPromptReady admitted the
    // edge and latched isPromptReady; individual tests flip it to simulate.
    isPromptReady: false,
    isPiSubmitReadyEvent,
    noteAntigravityWorkingOwner: vi.fn(),
    holdStructuredStartLeasesWhileProgramStatusBusy: vi.fn(),
    kimiCacheExpiry: undefined,
    cliAdapter: { stuckPageFamily: undefined },
  };
  const onPtyData = loadWorkerFunction('onPtyData', scope);
  const handleMarker = loadWorkerFunction('handlePiSubmitReadyMarker', scope);
  // The real onPtyData resolves the marker handler by name from scope.
  scope.handlePiSubmitReadyMarker = handleMarker;
  return { scope, gate, onPtyData, markPromptReady, flushPending };
}

const marker = (id: string) => `\x1b]7501;state=idle:kind=${PI_SUBMIT_READY_KIND}:id=${id}\x07`;

describe('worker consumes the marker before the ordinary idle lifecycle', () => {
  it('with Program Status parsing off: recognizes the marker, passes screen bytes through, opens the gate', async () => {
    const h = ptyScope();
    h.onPtyData(`before${marker('stale-nonce')}middle${marker(NONCE)}after`);
    expect(h.scope.handlePtyDataChunk.mock.calls.map((c: any[]) => c[0]).join('')).toBe('beforemiddleafter');
    expect(h.gate.shouldHold()).toBe(false);
    // The ready edge was admitted (the real markPromptReady latches this before
    // its own tail flush); the handler's microtask re-drives one flush.
    h.scope.isPromptReady = true;
    // Redrive is a microtask: one ready edge and one flush, after the chunk.
    expect(h.markPromptReady).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(h.markPromptReady).toHaveBeenCalledTimes(1);
    expect(h.flushPending).toHaveBeenCalledTimes(1);
  });

  it('does not flush when markPromptReady rejects the edge (argv turn-start gate still holds)', async () => {
    const h = ptyScope();
    // scope.isPromptReady stays false and markPromptReady is a no-op mock,
    // simulating the argv-baked first-turn gate rejecting the ready edge.
    h.onPtyData(marker(NONCE));
    await Promise.resolve();
    expect(h.markPromptReady).toHaveBeenCalledTimes(1);
    expect(h.flushPending).not.toHaveBeenCalled();
  });

  it('fences a close requested before the proof: the gate stays armed and nothing is redriven', async () => {
    const h = ptyScope();
    h.scope.closeRequested = true;
    h.onPtyData(marker(NONCE));
    expect(h.gate.shouldHold()).toBe(true);
    await Promise.resolve();
    expect(h.markPromptReady).not.toHaveBeenCalled();
    expect(h.flushPending).not.toHaveBeenCalled();
  });

  it.each(['backend', 'generation', 'gate', 'restart', 'close'])('does not redrive a retired startup proof (%s)', async change => {
    const h = ptyScope();
    h.onPtyData(marker(NONCE));
    if (change === 'backend') h.scope.backend = { write: vi.fn() };
    if (change === 'generation') h.scope.cliSpawnGeneration++;
    if (change === 'gate') h.scope.piSubmitReadyGate = new PiSubmitReadyGate();
    if (change === 'restart') h.scope.cliRestartInProgress = true;
    if (change === 'close') h.scope.closeRequested = true;
    await Promise.resolve();
    expect(h.markPromptReady).not.toHaveBeenCalled();
    expect(h.flushPending).not.toHaveBeenCalled();
  });

  it('with Program Status parsing off: an unmatched kind never opens the gate or becomes data', () => {
    const h = ptyScope();
    h.onPtyData('\x1b]7501;state=idle:kind=permission:id=x\x07hello');
    expect(h.gate.shouldHold()).toBe(true);
    expect(h.scope.handlePtyDataChunk).toHaveBeenCalledWith('hello');
  });

  it('with Program Status active: marker never reaches observeProgramStatus; ordinary status still does', () => {
    const stream = new ProgramStatusFramingStream();
    const h = ptyScope({ programStatus: stream });
    const observeProgramStatus = vi.fn();
    h.scope.idleDetector = { observeProgramStatus, programStatusActive: () => false, isIdleNow: () => false,
      programStatusHeldBusy: () => false, programStatusHeldWorking: () => false,
      programStatusBlock: () => null };
    h.onPtyData(`${marker(NONCE)}\x1b]7501;state=working:id=root\x07`);
    expect(observeProgramStatus).toHaveBeenCalledTimes(1);
    expect(observeProgramStatus.mock.calls[0][0]).toMatchObject({ state: 'working' });
    expect(h.gate.shouldHold()).toBe(false);
  });

  it('with Program Status active: duplicate and stale markers are inert but never become idle', () => {
    const stream = new ProgramStatusFramingStream();
    const h = ptyScope({ programStatus: stream });
    const observeProgramStatus = vi.fn();
    h.scope.idleDetector = { observeProgramStatus, programStatusActive: () => false, isIdleNow: () => false,
      programStatusHeldBusy: () => false, programStatusHeldWorking: () => false,
      programStatusBlock: () => null };
    h.onPtyData(`${marker('stale')}${marker(NONCE)}${marker(NONCE)}`);
    expect(observeProgramStatus).not.toHaveBeenCalled();
    expect(h.gate.shouldHold()).toBe(false);
  });
});

describe('worker first-prompt gate blocks every automatic startup write', () => {
  function readyHarness() {
    const scope: Record<string, any> = {
      isPromptReady: false,
      isFlushing: false,
      durableTurnInFlight: false,
      lastInitConfig: { cliId: 'pi' },
      effectiveBackendType: 'pty',
      pendingMessages: [{ content: 'first' }], pendingRawInputs: [], pendingAdoptMessages: [], pendingSessionRename: null,
      pendingInjections: [], queuedTypeAheadTurns: [], ptyOutputGeneration: { snapshot: () => 1 },
      piSubmitReadyGate: new PiSubmitReadyGate(),
      readyGate: { shouldHold: () => false },
      idleDetector: { isStartupPending: () => false, adoptPromptReady: vi.fn(), reset: vi.fn(),
        programStatusActive: () => false, programStatusHeldWorking: () => false,
        programStatusHeldBusy: () => false, programStatusBlock: () => null },
      freshnessInputQueue: { onPromptReady: () => 'ok' },
      structuredBridgeIs: () => false,
      backgroundTaskTracker: { pendingTurnAgents: () => 0 },
      renderer: { markNewTurn: vi.fn(), snapshot: () => ({ content: '' }) },
      send: vi.fn(), log: vi.fn(), publishScreenStatus: vi.fn(), flushPending: vi.fn(),
      currentInputDeliveryQuarantine: () => null,
      bareShellLaunchBlocked: false,
      antigravityFoldedBackgroundHold: false,
      isCodexAppCliId: () => false,
      releaseActiveTurnAuthority: vi.fn(() => false), syncQueuedTurnsFromMarkerDisk: vi.fn(),
      decideQueuedReadyTransition: () => ({ releaseActiveTurnAuthority: false, advanceQueuedTurn: false }),
      bridgeQueue: { cliQueueDrained: vi.fn(), peek: () => [], preStartLeaseRemainingMs: () => undefined },
      backgroundAuthorityHold: { onPromptReady: () => undefined, holds: () => false },
      activeTurnAuthority: { snapshot: () => undefined },
      inflightInputs: { onTurnComplete: vi.fn(), takeStartedCarryOver: () => [] },
      stuckDetector: { disarm: vi.fn() },
      codexBridgeQueue: { peek: () => [] },
      minimaxCompactQueueSuppressesPromptReady: () => false,
      usageLimitTracker: { beginTurn: vi.fn() },
      classifyUsageLimitWithNativeEvidence: () => ({}),
      projectedRuntimeScreenStatus: () => 'idle',
      refreshBackgroundWait: vi.fn(),
      backgroundWaitPayload: () => ({}),
      modelRequestPayload: () => ({}),
      modelRequestClock: { notePromptReady: vi.fn(), snapshot: () => ({}) },
      refreshHookReviewInputHold: vi.fn(),
      settleRestartAttemptOnReady: vi.fn(),
      advanceQueuedTypeAheadTurn: vi.fn(),
      settleSessionRenameOnPrompt: vi.fn(),
      settlePendingLocalPassthroughTurns: vi.fn(),
    };
    for (const name of ['traexFirstPromptViewportRejects', 'currentPostTerminalInputFence',
      'spawnArgvTurnStartGateHolds', 'shouldFlushInjectionsFirst', 'holdForNativeSessionFork',
      'probeStartupBlocker', 'hasStructuredLifecycleBlock', 'releaseInterruptedStructuredBridgeOnFirstPrompt',
      'judgeClaudeBridgeTurn', 'settleSessionRenameOnPrompt', 'releaseRawInputRestartGate',
      'maybeEmitWorkflowTranscriptOutput', 'stopStructuredStartGraceRecheck', 'stopBusyPatternIdleProbe']) {
      scope[name] = () => false;
    }
    return scope;
  }

  it('an early screen idle publishes nothing and writes nothing', () => {
    const h = readyHarness();
    h.piSubmitReadyGate.arm(NONCE);
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.flushPending).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt_ready' }));
  });

  it('the same edge proceeds after the native marker opens the gate', () => {
    const h = readyHarness();
    h.piSubmitReadyGate.arm(NONCE);
    expect(h.piSubmitReadyGate.receive(NONCE)).toBe(true);
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(true);
    expect(h.flushPending).toHaveBeenCalled();
  });

  it('the first-prompt hard-timeout path also holds (no blind write after awaitingFirstPrompt is cleared)', () => {
    const h = readyHarness();
    h.piSubmitReadyGate.arm(NONCE);
    h.awaitingFirstPrompt = false;
    loadWorkerFunction('markPromptReady', h)();
    expect(h.isPromptReady).toBe(false);
    expect(h.flushPending).not.toHaveBeenCalled();
  });
});
