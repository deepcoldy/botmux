/**
 * Worker-wiring regression tests for Claude open-turn lifecycle hold, bounded
 * fallback, Scenario 3B dedup/ground-truth emission, multi-settle tracking,
 * and post-settlement redrive safety (#3702).
 *
 * Exercises the real functions extracted from `src/worker.ts` via
 * `loadWorkerFunction` with deterministic fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeTurnQueue, makeFingerprint, noteHostFinalCarried, liveFoldedReplyUuids } from '../src/services/bridge-turn-queue.js';
import {
  CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS,
  CLAUDE_OPEN_TURN_POLL_MS,
  ClaudeOpenTurnWatchdog,
} from '../src/services/claude-open-turn-watchdog.js';
import {
  attributableBridgeReplyMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  finalBridgeSendMarkerCoversOwnThread,
  hasTrailingBridgeSentinelLine,
  isBridgeNothingToSendFinal,
  isFinalBridgeSendMarker,
  shouldSuppressBridgeEmit,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import {
  drainTranscript,
  isClaudeMemoryToolUse,
  joinAssistantText,
  trailingAssistantText,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';
import { createTranscriptTerminalSettle, type TranscriptTerminalSettle } from '../src/services/transcript-terminal-settle.js';
import { SessionController } from '../src/core/session-controller.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { LocalPassthroughTurnTracker } from '../src/core/local-passthrough-turn.js';
import { isStructuredBridgeLifecycleBlockingCli } from '../src/services/structured-bridge-clis.js';
import { PtyOutputGeneration } from '../src/utils/runtime-screen-status.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { WrittenInputLedger } from '../src/services/prompt-submission-match.js';
import { fingerprintPromptText } from '../src/services/prompt-context-store.js';

const mkUser = (uuid: string, content: string): TranscriptEvent => ({
  type: 'user',
  uuid,
  parentUuid: null,
  timestamp: new Date().toISOString(),
  message: { role: 'user', content },
});

const mkAssistant = (uuid: string, parentUuid: string, text: string, stopReason: string | null = 'end_turn'): TranscriptEvent => ({
  type: 'assistant',
  uuid,
  parentUuid,
  timestamp: new Date().toISOString(),
  message: { role: 'assistant', model: 'claude-test', stop_reason: stopReason, content: [{ type: 'text', text }] },
});

const mkDuration = (uuid: string, parentUuid: string): TranscriptEvent => ({
  type: 'system',
  subtype: 'turn_duration',
  uuid,
  parentUuid,
  timestamp: new Date().toISOString(),
});

function createWatchdogWiring(opts: {
  bareQuietMs?: number;
  inflightQuietMs?: number;
  userStopQuietMs?: number;
  markers?: BridgeSendMarker[];
  cliAlive?: boolean;
  programStatusHeldBusy?: boolean;
  pendingTurnAgents?: number;
  bridgeIngestFn?: () => void;
} = {}) {
  const queue = new BridgeTurnQueue();
  const watchdog = new ClaudeOpenTurnWatchdog({
    bareQuietMs: opts.bareQuietMs ?? 3_000,
    inflightQuietMs: opts.inflightQuietMs ?? 10_000,
    userStopQuietMs: opts.userStopQuietMs ?? 1_500,
  });
  let cliAlive = opts.cliAlive ?? true;
  let programStatusHeldBusy = opts.programStatusHeldBusy ?? false;
  let redrives = 0;
  const released: Array<{ turnId: string; source: string }> = [];
  const releaseActions: string[] = [];
  const emitted: Array<{ opts: unknown }> = [];
  const drainedTurns: any[] = [];
  const backend = { id: 'be-1' };

  const scope: Record<string, unknown> = {
    bridgeJsonlPath: '/tmp/claude-session.jsonl',
    lastInitConfig: { cliId: 'claude-code', chatId: 'oc_chat', rootMessageId: 'om_root', adoptMode: false },
    sessionId: 'sess-1',
    bridgeQueue: queue,
    bridgeTranscriptGeneration: 1,
    cliSpawnGeneration: 1,
    backend,
    isPromptReady: false,
    idleTranscriptSettleInFlight: false,
    claudeOpenTurnWatchdog: watchdog,
    claudeOpenTurnWatchdogTimer: null,
    claudeAwaitingMarkerSafetyTimer: null,
    claudeUserPromptSubmittedTurnId: undefined,
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    CLAUDE_OPEN_TURN_POLL_MS,
    CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS,
    ptyOutputGeneration: { snapshot: () => 1 },
    backendScreenRevision: 1,
    cliAdapter: { readyPattern: /❯/, busyPattern: /esc to interrupt/ },
    backendScreenEvidenceIsAuthoritativeForMutation: () => false,
    captureBackendScreen: () => '',
    backgroundTaskTracker: { pendingTurnAgents: () => opts.pendingTurnAgents ?? 0 },
    idleDetector: {
      reset: vi.fn(),
      fireIdle: vi.fn(() => { redrives++; }),
      isIdleNow: () => false,
      programStatusHeldBusy: () => programStatusHeldBusy,
    },
    busyReadyLogThrottle: { shouldLog: () => true },
    cliProcessAliveFromBackend: () => cliAlive,
    readSendMarkers: () => opts.markers ?? [],
    zeroPromptTerminalSync: () => false,
    attributableExplicitReplyMarkersForTurnWindow: (
      turnId: string,
      gateInput: Parameters<typeof attributableBridgeReplyMarkers>[0],
      nextBoundaryMs: number | undefined,
      markers: readonly BridgeSendMarker[],
    ) => attributableBridgeReplyMarkers({ ...gateInput, turnId }, nextBoundaryMs, markers),
    finalBridgeSendMarkerCoversOwnThread,
    isFinalBridgeSendMarker,
    log: () => {},
    markPromptReady: vi.fn(() => { redrives++; }),
    hasStructuredLifecycleBlock: () => false,
    bridgeIngest: () => {
      if (opts.bridgeIngestFn) opts.bridgeIngestFn();
      (scope.reconcileClaudeOpenTurnWatchdogAfterIngest as () => void)();
    },
    emitReadyTurns: (emitOpts: { explicitTerminalOnly?: boolean; releaseHeldTerminals?: boolean; onlyTurn?: { turnId: string; dispatchAttempt?: number } }) => {
      emitted.push({ opts: emitOpts });
      drainedTurns.push(...queue.drainEmittable(emitOpts?.explicitTerminalOnly
        ? { explicitTerminalOnly: true, releaseHeldTerminals: emitOpts.releaseHeldTerminals, onlyTurn: emitOpts.onlyTurn }
        : { terminalBoundary: true, requireExplicitTerminalForDurable: true, releaseHeldTerminals: emitOpts?.releaseHeldTerminals, onlyTurn: emitOpts?.onlyTurn }));
    },
  };

  for (const name of [
    'clearSubmittedClaudeTurnIf',
    'hasSubmittedUnstartedClaudeHead',
    'openClaudeLifecycleTurn',
    'claudeOpenTurnKey',
    'stopClaudeOpenTurnWatchdogTimers',
    'disarmClaudeOpenTurnWatchdog',
    'noteClaudeOpenTurnUserStop',
    'captureClaudeOpenTurnObservation',
    'openClaudeTurnHasExplicitFinalSend',
    'fireClaudeRedriveEdge',
    'settleDurableClaudeTurnAmbiguous',
    'maybeHoldOpenClaudeTurn',
    'reconcileClaudeOpenTurnWatchdogAfterIngest',
    'bridgeHeadTurnAwaitingTerminal',
  ]) {
    scope[name] = loadWorkerFunction(name, scope);
  }

  return {
    scope,
    queue,
    watchdog,
    backend,
    released,
    releaseActions,
    emitted,
    drainedTurns,
    redrives: () => redrives,
    setCliAlive: (v: boolean) => { cliAlive = v; },
    setProgramStatusHeldBusy: (v: boolean) => { programStatusHeldBusy = v; },
    hold: (source = 'screen') =>
      (scope.maybeHoldOpenClaudeTurn as (s: string, be: unknown, cb: (t: any, src: string, action?: string) => void) => boolean)(
        source,
        backend,
        (t, src, action) => {
          released.push({ turnId: t.turnId, source: src });
          if (action) releaseActions.push(action);
        },
      ),
    reconcile: () => (scope.reconcileClaudeOpenTurnWatchdogAfterIngest as () => void)(),
    disarm: () => (scope.disarmClaudeOpenTurnWatchdog as () => void)(),
  };
}

describe('Claude PTY readiness before native submit evidence', () => {
  const graceMs = 100;
  const busyCapMs = 200;

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function harness() {
    const turnId = 'om_pty';
    const cliGeneration = 1;
    const queue = new BridgeTurnQueue();
    queue.mark(turnId, makeFingerprint('ordinary prompt'), Date.now(), 'ordinary prompt');
    const authority = new ActiveTurnAuthority();
    const caller = { requestUserOpenId: 'ou_first', requestLarkAppId: 'app_test', senderType: 'user' } as const;
    authority.reserve({ turnId, caller });
    authority.markStarted({ turnId, caller });
    const delivery = new InputDeliveryEvidenceTracker();
    delivery.start({ turnId, cliGeneration }, Date.now(), 0, 0);
    const output = new PtyOutputGeneration();
    const localTracker = new LocalPassthroughTurnTracker();
    const localTerminals: unknown[][] = [];
    const rawLocal = { type: 'raw_input', content: '/clear', turnId: 'om_local_clear' } as const;
    const detector = { reset: vi.fn(), fireIdle: vi.fn(), feed: vi.fn(), programStatusHeldBusy: vi.fn(() => false), releasePredecessorHold: vi.fn(), programStatusActive: vi.fn(() => true) };
    const release = vi.fn((_reason: string, exact: { turnId: string; dispatchAttempt?: number }) => authority.releaseExact(exact));
    const scope: Record<string, unknown> = {
      CLAUDE_PTY_START_GRACE_MS: graceMs,
      CLAUDE_PTY_BUSY_START_CAP_MS: busyCapMs,
      deferredClaudePtyReady: undefined,
      lastClaudePtyLocalInputAtMs: -Infinity,
      activeTurnAuthority: authority,
      bridgeQueue: queue,
      bridgeJsonlPath: '/test/claude.jsonl',
      bridgeTranscriptGeneration: 1,
      backend: {}, effectiveBackendType: 'tmux', cliSpawnGeneration: cliGeneration, cliRestartInProgress: false,
      cliAdapter: { busyPattern: /esc to interrupt/ },
      lastInitConfig: { cliId: 'claude-code' },
      idleDetector: detector, currentBotmuxTurnId: turnId, currentBotmuxDispatchAttempt: undefined,
      claudeUserPromptSubmittedTurnId: undefined,
      claudeUserPromptSubmittedDispatchAttempt: undefined,
      turnTerminalEmitted: () => false,
      inputDeliveryEvidence: delivery,
      ptyOutputGeneration: output,
      webTerminalInputGeneration: 0, cliInterruptGeneration: 0, rawInputWriteGeneration: 0,
      isPromptReady: false,
      bridgeIngest: () => {},
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => '❯ ',
      busyProbeRegion: (screen: string) => screen,
      log: vi.fn(),
      releaseActiveTurnAuthority: release,
      localPassthroughTurnTracker: localTracker,
      localPassthroughClaudePreStart: undefined,
      localPassthroughClaudePreStartTimer: null,
      pendingRawInputs: [],
      flushPending: vi.fn(),
      spawnArgvInitialPromptBusy: false,
      codexBridgeQueue: { peek: () => [], hasBlockingTurn: () => false },
      isStructuredBridgeLifecycleBlockingCli,
      disarmProvisionalExitWatch: vi.fn(),
      disarmClaudeOpenTurnWatchdog: vi.fn(),
      clearSubmittedClaudeTurnIf: vi.fn(),
      backgroundAuthorityHold: { resetDurationMarkerObserved: vi.fn() },
      legacyAgentAckPairer: { reset: vi.fn() },
      emitTurnTerminal: (...args: unknown[]) => { localTerminals.push(args); },
    };
    for (const name of ['hasSubmittedUnstartedClaudeHead', 'ownsDeferredClaudePtyReady',
      'currentUnstartedDeferredClaudePtyReady', 'revokeDeferredClaudePtyAuthority',
      'openClaudeLifecycleTurn', 'bridgeHeadTurnAwaitingTerminal', 'hasStructuredLifecycleBlock',
      'currentClaudePtyStartEvidence', 'snapshotClaudePreStartForLocalPassthrough',
      'localPassthroughClaudePreStartBlocksReady', 'clearLocalPassthroughClaudePreStart',
      'armLocalPassthroughClaudePreStartTimer', 'armLocalPassthroughTurn', 'settlePendingLocalPassthroughTurns',
      'beginNewBridgeTranscriptGeneration']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    const takeoverLocal = (evidence: unknown): void => {
      (scope.revokeDeferredClaudePtyAuthority as () => void)();
      scope.currentBotmuxTurnId = rawLocal.turnId;
      authority.inheritOrStartControl(rawLocal.turnId, Date.now());
      (scope.armLocalPassthroughTurn as (
        msg: unknown, generation: number, targetBackend: unknown, preStart?: unknown
      ) => void)(rawLocal, cliGeneration, scope.backend, evidence);
    };
    return {
      scope, turnId, authority, detector, output, release, queue,
      localTracker, localTerminals,
      defer: loadWorkerFunction<(expectedWrite?: unknown) => boolean>('deferClaudePtyReadyWhileStarting', scope),
      supersede: scope.revokeDeferredClaudePtyAuthority as () => void,
      blocksQueuedInput: () => Boolean((scope.currentUnstartedDeferredClaudePtyReady as () => unknown)()),
      snapshotLocal: () => (scope.snapshotClaudePreStartForLocalPassthrough as (msg: unknown) => unknown)(rawLocal),
      takeoverLocal,
      settleLocal: () => (scope.settlePendingLocalPassthroughTurns as () => void)(),
      rotateTranscript: () => (scope.beginNewBridgeTranscriptGeneration as () => void)(),
    };
  }

  it('honors a native start already on disk when a changed done summary arrives without a working report', () => {
    const h = harness();
    const write = (h.scope.currentClaudePtyStartEvidence as () => unknown)();
    expect(write).toBeDefined();
    h.scope.bridgeIngest = () => h.queue.ingest([mkUser('accepted', 'ordinary prompt')]);
    expect(h.defer(write)).toBe(false);
    expect(h.queue.peek()[0]?.started).toBe(true);
    expect(h.detector.reset).not.toHaveBeenCalled();
  });

  it('re-drives a quiet dropped input at the original write deadline even after repeated idle edges', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    vi.advanceTimersByTime(graceMs - 1);
    expect(h.defer()).toBe(true);
    expect(h.release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.authority.identity().turnId).toBeUndefined();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.detector.fireIdle).toHaveBeenCalledTimes(1);
  });

  it('drops the expired owner without replaying an obsolete idle edge after output changes', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    h.output.observe();
    h.scope.backendScreenEvidenceIsAuthoritativeForMutation = () => false;
    vi.advanceTimersByTime(graceMs);
    expect(h.authority.identity().turnId).toBeUndefined();
    expect(h.detector.fireIdle).not.toHaveBeenCalled();
    expect(h.detector.feed).not.toHaveBeenCalled();
  });

  it('reads a late matching transcript start before releasing the lease', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    expect(h.blocksQueuedInput()).toBe(true);
    h.scope.bridgeIngest = () => h.queue.ingest([mkUser('late-start', 'ordinary prompt')]);
    vi.advanceTimersByTime(graceMs);
    expect(h.authority.identity().turnId).toBe(h.turnId);
    expect(h.blocksQueuedInput()).toBe(false);
    expect(h.detector.fireIdle).toHaveBeenCalledTimes(1);
  });

  it('does not revoke on the first deadline with positive native busy evidence, but still bounds an unproven start', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    h.detector.programStatusHeldBusy.mockReturnValue(true);
    vi.advanceTimersByTime(graceMs);
    expect(h.authority.identity().turnId).toBe(h.turnId);
    vi.advanceTimersByTime(busyCapMs - graceMs);
    expect(h.authority.identity().turnId).toBeUndefined();
    expect(h.detector.fireIdle).not.toHaveBeenCalled();
    // R4 P1-b: the cap terminal exit must release the detector's folded hold.
    expect(h.detector.releasePredecessorHold).toHaveBeenCalledTimes(1);
  });

  function makeRealIdleDetector(): { detector: IdleDetector; idle: string[] } {
    const cli: CliAdapter = {
      id: 'test-claude', resolvedBin: '/usr/bin/test', buildArgs: () => [],
      writeInput: async () => {}, readyPattern: /❯/, systemHints: [], altScreen: false,
    };
    const detector = new IdleDetector(cli);
    const idle: string[] = [];
    detector.onIdle((source) => idle.push(source));
    return { detector, idle };
  }

  it('R4 P1-b: cap exit releases the real folded hold so a late child closure publishes', () => {
    const h = harness();
    const { detector: real, idle } = makeRealIdleDetector();
    // Drive the production defer/recheck chain against the real detector.
    h.scope.idleDetector = real;
    const start = (h.scope.currentClaudePtyStartEvidence as () => unknown)();
    expect(start).toBeDefined();
    real.observeProgramStatus({ state: 'working' });
    real.reset({ inputCycle: true });
    real.noteClaudePtyWrite(() => h.defer(start));
    real.observeProgramStatus({ state: 'working', id: 'agent/1' });
    real.observeProgramStatus({ state: 'done', msg: 'A root' });
    expect(idle).toEqual([]);
    // First deadline: positive child busy re-arms the cap wait.
    vi.advanceTimersByTime(graceMs);
    expect(h.authority.identity().turnId).toBe(h.turnId);
    // Cap deadline: timeout authority release + hold release; child still busy.
    vi.advanceTimersByTime(busyCapMs - graceMs);
    expect(h.authority.identity().turnId).toBeUndefined();
    expect(idle).toEqual([]);
    // The surviving child closes afterwards: the hold must no longer block it.
    real.observeProgramStatus({ state: 'done', id: 'agent/1' });
    expect(idle).toEqual(['program-status']);
    real.dispose();
  });

  it('R4 P1-a: stale-output recheck exit takes over the real folded hold via fireIdle', () => {
    const h = harness();
    const { detector: real, idle } = makeRealIdleDetector();
    h.scope.idleDetector = real;
    const start = (h.scope.currentClaudePtyStartEvidence as () => unknown)();
    real.observeProgramStatus({ state: 'working' });
    real.reset({ inputCycle: true });
    real.noteClaudePtyWrite(() => h.defer(start));
    real.observeProgramStatus({ state: 'done', msg: 'A root' });
    expect(idle).toEqual([]);
    // PTY output repainted after the defer armed its generation snapshot.
    h.output.observe();
    vi.advanceTimersByTime(graceMs);
    // The recheck releases timeout authority, feeds the new screen (a no-op
    // for idle in OSC authority mode), and must still settle via fireIdle.
    expect(h.authority.identity().turnId).toBeUndefined();
    expect(idle).toEqual(['external']);
    real.dispose();
  });

  it('revokes on confirmed local intervention before Claude reports the start, and cannot re-arm', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    h.supersede();
    expect(h.authority.identity().turnId).toBeUndefined();
    expect(h.defer()).toBe(false);
    vi.advanceTimersByTime(busyCapMs);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.detector.fireIdle).not.toHaveBeenCalled();
  });

  it('re-drives a held local turn at the bounded grace after raw takeover revokes the old defer timer', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    const evidence = h.snapshotLocal();
    h.takeoverLocal(evidence);
    h.scope.isPromptReady = true;
    expect(h.defer()).toBe(false);

    h.settleLocal();
    expect(h.localTerminals).toEqual([]);
    expect(h.localTracker.peek().map(entry => entry.turnId)).toEqual(['om_local_clear']);
    expect(vi.getTimerCount()).toBe(1);

    // No manual second settle and no extra ready edge: the replacement timer
    // must perform the bounded re-evaluation that the revoked lease used to own.
    vi.advanceTimersByTime(graceMs);
    expect(h.localTerminals).toEqual([
      ['om_local_clear', 'completed', undefined, undefined, 'nothing_to_send'],
    ]);
  });

  it('captures pre-start evidence even before the first heuristic ready creates a deferred lease', () => {
    const h = harness();
    const evidence = h.snapshotLocal();
    expect(evidence).toBeDefined();
    expect(h.scope.deferredClaudePtyReady).toBeUndefined();

    h.takeoverLocal(evidence);
    h.scope.isPromptReady = true;
    h.settleLocal();
    expect(h.localTerminals).toEqual([]);
    expect(h.localTracker.peek().map(entry => entry.turnId)).toEqual(['om_local_clear']);
  });

  it('hands a captured pre-start head back to structured lifecycle blocking once native start arrives', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    const evidence = h.snapshotLocal();
    h.takeoverLocal(evidence);
    h.settleLocal();
    expect(h.localTerminals).toEqual([]);

    h.queue.ingest([mkUser('late-start', 'ordinary prompt')]);

    h.settleLocal();
    expect(h.queue.peek()[0]?.started).toBe(true);
    expect(h.scope.localPassthroughClaudePreStart).toBeUndefined();
    expect(h.localTerminals).toEqual([]);
    expect(h.localTracker.peek().map(entry => entry.turnId)).toEqual(['om_local_clear']);
  });

  it('allows the local clear to settle when a real transcript rotation supersedes the model head', () => {
    const h = harness();
    const evidence = h.snapshotLocal();
    h.takeoverLocal(evidence);
    h.rotateTranscript();
    expect(h.scope.bridgeTranscriptGeneration).toBe(2);

    h.settleLocal();
    expect(h.localTerminals).toEqual([
      ['om_local_clear', 'completed', undefined, undefined, 'nothing_to_send'],
    ]);
  });

  it('ignores the previous lease after a replacement principal takes over', () => {
    const h = harness();
    expect(h.defer()).toBe(true);
    h.authority.clear();
    const successor = { turnId: 'om_successor', caller: {
      requestUserOpenId: 'ou_other', requestLarkAppId: 'app_test', senderType: 'user',
    } as const };
    h.authority.reserve(successor);
    h.authority.markStarted(successor);
    h.scope.currentBotmuxTurnId = 'om_successor';
    h.supersede();
    vi.advanceTimersByTime(busyCapMs);
    expect(h.authority.identity().turnId).toBe('om_successor');
    expect(h.release).not.toHaveBeenCalled();
    expect(h.detector.fireIdle).not.toHaveBeenCalled();
  });
});

describe('worker Claude open-turn wiring regressions (#3702 adversarial fixes)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('Finding 1: does NOT fire redrive when a scheduled, local, or CLI-queued successor turn is active at head', () => {
    const h = createWatchdogWiring();
    h.queue.mark('om_1', makeFingerprint('first im'), 100, 'first im');
    h.queue.ingest([mkUser('u1', 'first im')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);

    // CronCreate scheduled turn opens and closes om_1 via HOL drop/boundary.
    h.queue.ingest([{
      type: 'user', uuid: 'sf1', isMeta: true, turnOrigin: 'scheduled', scheduledFireId: 'fire_1',
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'cron job' },
    }], '/t/s.jsonl');
    h.reconcile();
    expect(h.watchdog.isActive()).toBe(false);
    expect(h.redrives()).toBe(0);
    // Scheduled turn remains untouched at head!
    expect(h.queue.peek()[0]?.turnId).toBe('scheduled-fire_1');
  });

  it('Finding 3: durationMarkerSeen=true + missing turn_duration settles non-durable turn BEFORE redriving, and closes durable as ambiguous rather than waiting forever', () => {
    // Non-durable turn
    {
      const h = createWatchdogWiring();
      h.queue.noteDurationMarkerObserved();
      h.queue.mark('om_nd', makeFingerprint('non durable'), 100, 'non durable');
      h.queue.ingest([mkUser('u1', 'non durable')], '/t/s.jsonl');
      expect(h.hold('screen')).toBe(true);

      // end_turn arrives without turn_duration
      h.queue.ingest([mkAssistant('a1', 'u1', 'Answer text', 'end_turn')], '/t/s.jsonl');
      h.reconcile();
      expect(h.watchdog.getPhase()).toBe('awaiting-marker-redrive');
      expect(h.redrives()).toBe(0);

      // After safety timer expires, emits the held turn FIRST (releaseHeldTerminals:true), then redrives.
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
      expect(h.emitted).toEqual([
        expect.objectContaining({
          opts: expect.objectContaining({
            releaseHeldTerminals: true,
            onlyTurn: { turnId: 'om_nd', dispatchAttempt: undefined },
          }),
        }),
      ]);
      expect(h.queue.peek()).toEqual([]);
      expect(h.watchdog.isActive()).toBe(false);
      expect(h.redrives()).toBe(1);
    }

    // Durable turn: the final text is not emitted as a normal completion when
    // its duration marker is lost. Settle exact attempt ambiguous and redrive.
    {
      const h = createWatchdogWiring();
      h.queue.noteDurationMarkerObserved();
      h.queue.mark('om_dur', makeFingerprint('durable'), 100, 'durable', 1);
      h.queue.ingest([mkUser('u1', 'durable')], '/t/s.jsonl');
      expect(h.hold('screen')).toBe(true);
      h.queue.ingest([mkAssistant('a1', 'u1', 'Durable answer', 'end_turn')], '/t/s.jsonl');
      h.reconcile();
      vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
      expect(h.drainedTurns).toHaveLength(1);
      expect(h.drainedTurns[0]).toMatchObject({
        turnId: 'om_dur',
        dispatchAttempt: 1,
        terminalObserved: true,
        terminalOutcome: { status: 'ambiguous', errorCode: 'duration_marker_missing' },
      });
      expect(h.queue.peek()).toEqual([]);
      expect(h.redrives()).toBe(1);
      h.disarm();
    }
  });

  it('Finding 3b: transient marker-release emit failure retries the same bound turn', () => {
    const h = createWatchdogWiring();
    h.queue.noteDurationMarkerObserved();
    h.queue.mark('om_retry_marker', makeFingerprint('retry marker'), 100, 'retry marker');
    h.queue.ingest([mkUser('u1', 'retry marker')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    h.queue.ingest([mkAssistant('a1', 'u1', 'Answer', 'end_turn')], '/t/s.jsonl');
    h.reconcile();

    const originalEmit = h.scope.emitReadyTurns as (opts: unknown) => void;
    let attempts = 0;
    h.scope.emitReadyTurns = (opts: unknown) => {
      attempts++;
      if (attempts === 1) throw new Error('transient journal failure');
      originalEmit(opts);
    };
    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(attempts).toBe(1);
    expect(h.queue.peek()[0]?.turnId).toBe('om_retry_marker');
    expect(h.watchdog.isActive()).toBe(true);
    expect(h.redrives()).toBe(0);

    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(attempts).toBe(2);
    expect(h.queue.peek()).toEqual([]);
    expect(h.redrives()).toBe(1);
  });

  it('Finding 3c: durable marker-release emit failure re-arms instead of redriving', () => {
    const h = createWatchdogWiring();
    h.queue.noteDurationMarkerObserved();
    h.queue.mark('om_durable_emit_error', makeFingerprint('durable emit error'), 100, 'durable emit error', 1);
    h.queue.ingest([mkUser('u1', 'durable emit error')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    h.queue.ingest([mkAssistant('a1', 'u1', 'Durable answer', 'end_turn')], '/t/s.jsonl');
    h.reconcile();
    const originalEmit = h.scope.emitReadyTurns as (opts: unknown) => void;
    let attempts = 0;
    h.scope.emitReadyTurns = (opts: unknown) => {
      attempts++;
      if (attempts === 1) throw new Error('durable transient emit failure');
      originalEmit(opts);
    };

    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(attempts).toBe(1);
    expect(h.queue.peek()[0]?.turnId).toBe('om_durable_emit_error');
    expect(h.watchdog.isActive()).toBe(true);
    expect(h.redrives()).toBe(0);

    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(attempts).toBe(2);
    expect(h.queue.peek()).toEqual([]);
    expect(h.redrives()).toBe(1);
  });

  it('Finding 3d: marker safety re-arms while busy and fires after busy clears', () => {
    const h = createWatchdogWiring();
    h.queue.noteDurationMarkerObserved();
    h.queue.mark('om_durable_busy', makeFingerprint('durable busy'), 100, 'durable busy', 1);
    h.queue.ingest([mkUser('u1', 'durable busy')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    h.queue.ingest([mkAssistant('a1', 'u1', 'Durable answer', 'end_turn')], '/t/s.jsonl');
    h.reconcile();
    h.setProgramStatusHeldBusy(true);

    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(h.emitted).toEqual([]);
    expect(h.watchdog.isActive()).toBe(true);
    h.setProgramStatusHeldBusy(false);
    h.reconcile();
    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(h.drainedTurns).toHaveLength(1);
    expect(h.drainedTurns[0]).toMatchObject({
      turnId: 'om_durable_busy',
      terminalOutcome: { status: 'ambiguous', errorCode: 'duration_marker_missing' },
    });
    h.disarm();
  });

  it('Durable pre-terminal hold reaches the bounded release action', () => {
    const h = createWatchdogWiring({ bareQuietMs: 1_000 });
    h.queue.mark('om_durable_open', makeFingerprint('open durable'), 100, 'open durable', 3);
    h.queue.ingest([mkUser('u1', 'open durable')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(h.released).toEqual([{ turnId: 'om_durable_open', source: 'screen' }]);
    expect(h.releaseActions).toEqual(['release-timeout']);
    h.disarm();
  });

  it('a pending background agent no longer pauses the open-turn watchdog bounds', () => {
    const h = createWatchdogWiring({ bareQuietMs: 3_000, pendingTurnAgents: 1 });
    h.queue.mark('om_agent_pending', makeFingerprint('agent pending'), 100, 'agent pending');
    h.queue.ingest([mkUser('u1', 'agent pending')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    vi.advanceTimersByTime(61_000);
    expect(h.watchdog.getPhase()).toBe('idle');
    expect(h.released).toEqual([{ turnId: 'om_agent_pending', source: 'screen' }]);
    expect(h.releaseActions).toEqual(['release-timeout']);
    h.disarm();
  });

  it('a stale OSC working report still pauses the open-turn watchdog with a pending background agent', () => {
    const h = createWatchdogWiring({ bareQuietMs: 3_000, pendingTurnAgents: 1, programStatusHeldBusy: true });
    h.queue.mark('om_agent_osc_busy', makeFingerprint('agent osc busy'), 100, 'agent osc busy');
    h.queue.ingest([mkUser('u1', 'agent osc busy')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(h.watchdog.getPhase()).toBe('holding');
    expect(h.released).toEqual([]);
    h.disarm();
  });

  it('Durable bounded settlement is ambiguous and does not anchor late output to the old attempt', () => {
    const h = createWatchdogWiring();
    h.queue.mark('om_durable_timeout', makeFingerprint('durable timeout'), 100, 'durable timeout', 4);
    h.queue.ingest([mkUser('u1', 'durable timeout')], '/t/s.jsonl');
    const turn = h.queue.peek()[0]!;
    const settle = loadWorkerFunction<(turn: any, errorCode: string) => boolean>(
      'settleDurableClaudeTurnAmbiguous', h.scope,
    );

    expect(settle(turn, 'claude_open_turn_timeout')).toBe(true);
    expect(h.drainedTurns).toHaveLength(1);
    expect(h.drainedTurns[0]).toMatchObject({
      turnId: 'om_durable_timeout',
      dispatchAttempt: 4,
      terminalOutcome: { status: 'ambiguous', errorCode: 'claude_open_turn_timeout' },
    });
    expect(h.drainedTurns[0].terminalObserved).not.toBe(true);
    h.queue.ingest([
      mkAssistant('a_late', 'u1', 'late old-attempt output', 'end_turn'),
      mkDuration('d_late', 'a_late'),
    ], '/t/s.jsonl');
    expect(h.queue.drainEmittable({ explicitTerminalOnly: true })[0]?.turnId)
      .toBe('local-headless-a_late');
  });

  it('Durable terminal-loop IPC failure restores the exact head and permits retry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-terminal-retry-'));
    try {
      const jsonl = join(dir, 's.jsonl');
      const rows = [mkUser('u1', 'durable terminal retry')];
      writeFileSync(jsonl, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
      const queue = new BridgeTurnQueue();
      queue.mark('om_terminal_retry', makeFingerprint('durable terminal retry'), 100, 'durable terminal retry', 7);
      queue.ingest(rows, jsonl);
      const head = queue.peek()[0]!;
      expect(queue.markDurableTurnAmbiguous(head, 'claude_open_turn_timeout')).toBe(true);
      const terminalAttempts: unknown[] = [];
      const scope: Record<string, unknown> = {
        bridgeQueue: queue,
        bridgeJsonlPath: jsonl,
        sessionId: 'sess-1',
        lastInitConfig: { cliId: 'claude-code', chatId: 'oc_c', rootMessageId: 'om_r', adoptMode: false },
        workerFinalOutputHandoff: null,
        finalHandoffAdmissionEnabled: false,
        universalOutputHandoff: null,
        journalBridgeTurnClear: () => {},
        bridgeFingerprintScanLastMs: new Map(),
        readSendMarkers: () => [],
        rememberTurnLinkRefMode: () => {},
        zeroPromptTerminalSync: () => false,
        replyDeliveryMode: () => 'send' as const,
        shouldSuppressBridgeEmit,
        attributableExplicitReplyMarkersForTurnWindow: () => [],
        isFinalBridgeSendMarker,
        notifyExplicitRepliesObserved: () => {},
        drainTranscript,
        followUpReplyEnabled: () => false,
        joinAssistantText,
        trailingAssistantText,
        isClaudeMemoryToolUse,
        hasTrailingBridgeSentinelLine,
        bridgeGateInputForTurn,
        usageLimitTracker: { noteTurnCompleted: () => {} },
        isBridgeNothingToSendFinal,
        bridgePostText,
        send: () => {},
        emitTurnTerminal: (...args: unknown[]) => {
          terminalAttempts.push(args);
          if (terminalAttempts.length === 1) throw new Error('terminal IPC unavailable');
        },
        emittedTurnTerminals: new TurnTerminalDeduper(),
        log: () => {},
      };
      const emit = loadWorkerFunction<(opts: { releaseHeldTerminals?: boolean; onlyTurn?: { turnId: string; dispatchAttempt?: number } }) => void>('emitReadyTurns', scope);
      const opts = { releaseHeldTerminals: true, onlyTurn: { turnId: 'om_terminal_retry', dispatchAttempt: 7 } };

      expect(() => emit(opts)).toThrow('terminal IPC unavailable');
      expect(queue.peek()[0]).toBe(head);
      expect(() => emit(opts)).not.toThrow();
      expect(queue.peek()).toEqual([]);
      expect(terminalAttempts).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Late-recovered turn without an active watchdog still gets bounded marker-loss settlement', () => {
    const h = createWatchdogWiring();
    h.queue.noteDurationMarkerObserved();
    h.queue.mark('om_late_marker', makeFingerprint('late marker'), 100, 'late marker');
    h.queue.ingest([
      mkUser('u1', 'late marker'),
      mkAssistant('a_part', 'u1', 'Partial', null),
    ], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);
    h.disarm();
    h.queue.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
    h.queue.ingest([mkAssistant('a_final', 'a_part', 'Late final', 'end_turn')], '/t/s.jsonl');
    h.reconcile();

    vi.advanceTimersByTime(CLAUDE_AWAITING_MARKER_REDRIVE_SAFETY_MS + 100);
    expect(h.drainedTurns).toHaveLength(1);
    expect(h.drainedTurns[0]).toMatchObject({
      turnId: 'late-recovery-a_final',
      terminalOutcome: { status: 'completed' },
    });
    expect(h.queue.peek()).toEqual([]);
    expect(h.redrives()).toBe(1);
    h.disarm();
  });

  it('Finding 9: cliAlive=false preserves savedEvidenceSource and still redrives if closing records land during pre-settlement ingest', () => {
    let injectClosing = false;
    const h = createWatchdogWiring({
      bridgeIngestFn: () => {
        if (injectClosing) {
          h.queue.ingest([mkAssistant('a1', 'u1', 'Final before exit', 'end_turn'), mkDuration('d1', 'a1')], '/t/s.jsonl');
          h.queue.drainEmittable({ explicitTerminalOnly: true });
        }
      },
    });
    h.queue.mark('om_dead', makeFingerprint('exiting turn'), 100, 'exiting turn');
    h.queue.ingest([mkUser('u1', 'exiting turn')], '/t/s.jsonl');
    expect(h.hold('herdr-done')).toBe(true);

    // Sub-case A: closing records arrive on the pre-settlement ingest -> redrive fires!
    injectClosing = true;
    h.setCliAlive(false);
    vi.advanceTimersByTime(CLAUDE_OPEN_TURN_POLL_MS);
    expect(h.redrives()).toBe(1);
    expect(h.released).toEqual([]);

    // Sub-case B: no closing records -> onBoundedRelease receives preserved 'herdr-done' source
    const h2 = createWatchdogWiring();
    h2.queue.mark('om_dead2', makeFingerprint('exiting silent'), 100, 'exiting silent');
    h2.queue.ingest([mkUser('u2', 'exiting silent')], '/t/s.jsonl');
    expect(h2.hold('herdr-done')).toBe(true);
    h2.setCliAlive(false);
    vi.advanceTimersByTime(CLAUDE_OPEN_TURN_POLL_MS);
    expect(h2.released).toEqual([{ turnId: 'om_dead2', source: 'herdr-done' }]);
  });

  it('Finding 13: persistent bridgeIngest failures during release retry twice and still release on the 3rd tick', () => {
    let calls = 0;
    const h = createWatchdogWiring({
      bareQuietMs: 2_000,
      bridgeIngestFn: () => { calls++; throw new Error('ENOENT'); },
    });
    h.queue.mark('om_err', makeFingerprint('missing file'), 100, 'missing file');
    h.queue.ingest([mkUser('u1', 'missing file')], '/t/s.jsonl');
    expect(h.hold('screen')).toBe(true);

    vi.advanceTimersByTime(2_000); // 1st failure (t=2s)
    expect(calls).toBe(1);
    expect(h.released).toEqual([]);
    vi.advanceTimersByTime(1_000); // 2nd failure (t=3s)
    expect(calls).toBe(2);
    expect(h.released).toEqual([]);
    vi.advanceTimersByTime(1_000); // 3rd failure (t=4s) -> bounded release proceeds!
    expect(calls).toBe(3);
    expect(h.released).toEqual([{ turnId: 'om_err', source: 'screen' }]);
  });

  it('Finding 14: UserPromptSubmit pre-start hold protects an unstarted head turn before u1 lands in JSONL', () => {
    const h = createWatchdogWiring({ bareQuietMs: 3_000 });
    h.queue.mark('om_slow_u1', makeFingerprint('slow user row'), 100, 'slow user row');
    // Without UserPromptSubmit, unstarted head does NOT hold (dropped Enter must not block).
    expect((h.scope.openClaudeLifecycleTurn as () => unknown)()).toBeUndefined();
    expect((h.scope.bridgeHeadTurnAwaitingTerminal as (o: { startedOnly: boolean }) => boolean)({ startedOnly: true })).toBe(false);

    // Once UserPromptSubmit confirms delivery, the unstarted head IS held cleanly.
    h.scope.claudeUserPromptSubmittedTurnId = 'om_slow_u1';
    expect((h.scope.openClaudeLifecycleTurn as () => { turnId: string } | undefined)()?.turnId).toBe('om_slow_u1');
    expect((h.scope.bridgeHeadTurnAwaitingTerminal as (o: { startedOnly: boolean }) => boolean)({ startedOnly: true })).toBe(true);
    expect(h.hold('screen')).toBe(true);
    h.disarm();
  });

  it('Finding 14b: durable retry hooks prove only their own dispatchAttempt', async () => {
    const h = createWatchdogWiring({ bareQuietMs: 3_000 });
    const content = 'same durable payload';
    const ledger = new WrittenInputLedger();
    ledger.noteWritten('om_retry', content, 1);
    ledger.noteWritten('om_retry', content, 2);
    h.queue.mark('om_retry', makeFingerprint(content), 100, content, 2);
    const sent: any[] = [];
    Object.assign(h.scope, {
      writtenInputs: ledger,
      send: (msg: unknown) => { sent.push(msg); },
      revokePromptReadiness: vi.fn(),
      publishScreenStatus: vi.fn(),
      inFlightKeepaliveFingerprints: new Map(),
      isPromptReady: false,
    });
    const handler = loadWorkerMessageHandler('prompt_submitted', h.scope);

    await handler({ type: 'prompt_submitted', fingerprint: fingerprintPromptText(content) });
    expect((h.scope.openClaudeLifecycleTurn as () => unknown)()).toBeUndefined();

    await handler({ type: 'prompt_submitted', fingerprint: fingerprintPromptText(content) });
    expect((h.scope.openClaudeLifecycleTurn as () => { turnId: string; dispatchAttempt?: number } | undefined)())
      .toMatchObject({ turnId: 'om_retry', dispatchAttempt: 2 });
    expect(sent.filter(msg => msg.type === 'prompt_submitted_input')).toEqual([
      { type: 'prompt_submitted_input', turnId: 'om_retry', dispatchAttempt: 1 },
      { type: 'prompt_submitted_input', turnId: 'om_retry', dispatchAttempt: 2 },
    ]);
    h.disarm();
  });

  it('Scenario 3 re-attachment starts a fresh bounded open-turn episode', () => {
    for (const resultFirst of [false, true]) {
      const h = createWatchdogWiring();
      h.queue.mark('om_reopen', makeFingerprint('reopen'), 100, 'reopen');
      h.queue.ingest([
        mkUser('u1', 'reopen'),
        mkAssistant('a_nar', 'u1', 'working', null),
        {
          ...mkAssistant('a_tool', 'a_nar', '', 'tool_use'),
          message: {
            role: 'assistant', model: 'claude-test', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }],
          },
        },
      ], '/t/s.jsonl');
      expect(h.hold('screen')).toBe(true);
      h.disarm();
      h.queue.drainEmittable({ terminalBoundary: true, requireExplicitTerminalForDurable: true });
      if (resultFirst) {
        h.queue.ingest([{
          type: 'user', uuid: 'tr1', parentUuid: 'a_tool', timestamp: new Date().toISOString(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
        }], '/t/s.jsonl');
      }
      h.queue.ingest([
        mkAssistant('a_late', resultFirst ? 'tr1' : 'a_tool', 'still working', null),
      ], '/t/s.jsonl');

      expect(h.hold('screen')).toBe(true);
      h.disarm();
    }
  });

  it('Finding 17: openClaudeTurnHasExplicitFinalSend ignores cross-chat detoured_send and terminalIndependent markers', () => {
    const now = Date.now();
    const h = createWatchdogWiring({
      markers: [
        { sentAtMs: now, sessionId: 'sess-1', turnId: 'om_m', deliveryKind: 'detoured_send', targetChatId: 'oc_OTHER', responseKind: 'final' },
        { sentAtMs: now, sessionId: 'sess-1', turnId: 'om_m', deliveryKind: 'current_session_send', responseKind: 'final', terminalIndependent: true },
      ],
    });
    h.queue.mark('om_m', makeFingerprint('my task'), now - 100, 'my task');
    h.queue.ingest([mkUser('u1', 'my task')], '/t/s.jsonl');
    const head = h.queue.peek()[0]!;
    expect((h.scope.openClaudeTurnHasExplicitFinalSend as (t: unknown) => boolean)(head)).toBe(false);
    expect(h.hold('screen')).toBe(true);
    h.disarm();
  });

  it('Finding 12: multi-settle tracking keeps idleTranscriptSettleInFlight true until EVERY active settle finishes/cancels', () => {
    const scope: Record<string, unknown> = {
      activeIdleTranscriptSettles: new Set<TranscriptTerminalSettle>(),
      registeredIdleTranscriptSettles: new Set<TranscriptTerminalSettle>(),
      idleTranscriptSettleInFlight: false,
      disarmProvisionalExitWatch: vi.fn(),
      createTranscriptTerminalSettle,
    };
    const makeSettle = loadWorkerFunction<
      (awaiting: () => boolean, onTimeout?: () => void) => TranscriptTerminalSettle
    >('makeBridgeTranscriptSettle', scope);
    const cancelAll = loadWorkerFunction<() => void>('cancelAllIdleTranscriptSettles', scope);

    const pty = makeSettle(() => true);
    const herdr = makeSettle(() => true);
    const ptyProceed = vi.fn();
    const herdrProceed = vi.fn();

    pty.request(ptyProceed);
    herdr.request(herdrProceed);
    expect(scope.idleTranscriptSettleInFlight).toBe(true);

    // Cancelling only herdr must NOT clear idleTranscriptSettleInFlight while pty is still polling.
    herdr.cancel();
    expect(scope.idleTranscriptSettleInFlight).toBe(true);

    // cancelAll cancels every registered settle cleanly.
    cancelAll();
    expect(scope.idleTranscriptSettleInFlight).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(ptyProceed).not.toHaveBeenCalled();
    expect(herdrProceed).not.toHaveBeenCalled();
  });

  it('Findings 4 & 6: emitReadyTurns deduplicates Scenario 3B late-recovery against originating om_* send markers and reconciles ground-truth emission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-emit-3b-'));
    try {
      const jsonl = join(dir, 's.jsonl');
      const now = Date.now();
      const rows: TranscriptEvent[] = [
        mkUser('u1', 'do task'),
        mkAssistant('a_part', 'u1', 'Partial note', null),
      ];
      writeFileSync(jsonl, rows.map(r => `${JSON.stringify(r)}\n`).join(''));

      const queue = new BridgeTurnQueue();
      queue.mark('om_orig', makeFingerprint('do task'), now - 1_000, 'do task');
      queue.ingest(rows, jsonl);

      const markers: BridgeSendMarker[] = [];
      const notifiedExplicitReplyTurnIds: string[] = [];
      const sent: unknown[] = [];
      const terminals: unknown[] = [];

      const scope: Record<string, unknown> = {
        bridgeQueue: queue,
        bridgeJsonlPath: jsonl,
        sessionId: 'sess-1',
        lastInitConfig: { cliId: 'claude-code', chatId: 'oc_c', rootMessageId: 'om_r', adoptMode: false },
        workerFinalOutputHandoff: null,
        finalHandoffAdmissionEnabled: false,
        universalOutputHandoff: null,
        journalBridgeTurnClear: () => {},
        bridgeFingerprintScanLastMs: new Map(),
        readSendMarkers: () => markers,
        rememberTurnLinkRefMode: () => {},
        zeroPromptTerminalSync: () => false,
        replyDeliveryMode: () => 'send' as const,
        shouldSuppressBridgeEmit,
        attributableExplicitReplyMarkersForTurnWindow: (
          turnId: string,
          gateInput: Parameters<typeof attributableBridgeReplyMarkers>[0],
          nextBoundaryMs: number | undefined,
          ms: readonly BridgeSendMarker[],
        ) => attributableBridgeReplyMarkers({ ...gateInput, turnId }, nextBoundaryMs, ms),
        isFinalBridgeSendMarker,
        notifyExplicitRepliesObserved: (turnId: string, observed: readonly unknown[]) => {
          if (observed.length > 0) notifiedExplicitReplyTurnIds.push(turnId);
        },
        drainTranscript,
        followUpReplyEnabled: () => false,
        joinAssistantText,
        trailingAssistantText,
        isClaudeMemoryToolUse,
        hasTrailingBridgeSentinelLine,
        bridgeGateInputForTurn,
        usageLimitTracker: { noteTurnCompleted: () => {} },
        isBridgeNothingToSendFinal,
        bridgePostText,
        send: (msg: unknown) => { sent.push(msg); },
        emitTurnTerminal: (...args: unknown[]) => { terminals.push(args); },
        log: () => {},
        noteHostFinalCarried,
        liveFoldedReplyUuids,
      };

      const emitReadyTurns = loadWorkerFunction<(opts?: { explicitTerminalOnly?: boolean }) => void>('emitReadyTurns', scope);

      // Pop unobserved: emits Partial note -> hadTrailingVisibleText confirmed true (Sub-case 3B).
      emitReadyTurns({});
      expect(sent).toHaveLength(1);
      expect(terminals).toHaveLength(1);

      // Now model explicitly sent final via `botmux send --response-kind final` under `om_orig`!
      markers.push({
        sentAtMs: now + 500,
        sessionId: 'sess-1',
        turnId: 'om_orig',
        deliveryKind: 'current_session_send',
        responseKind: 'final',
      });

      // Late assistant summary arrives -> mints `late-recovery-a_late` with `replyAnchorTurnId: 'om_orig'`.
      const lateRows: TranscriptEvent[] = [
        mkAssistant('a_late', 'a_part', 'All done, already sent above.', 'end_turn'),
        mkDuration('d_late', 'a_late'),
      ];
      writeFileSync(jsonl, [...rows, ...lateRows].map(r => `${JSON.stringify(r)}\n`).join(''));
      queue.ingest(lateRows, jsonl);

      // emitReadyTurns MUST evaluate send markers against `om_orig` and SUPPRESS duplicate!
      emitReadyTurns({ explicitTerminalOnly: true });
      expect(sent).toHaveLength(1); // zero duplicate post!
      expect(terminals).toHaveLength(1); // zero duplicate terminal!
      expect(notifiedExplicitReplyTurnIds).toEqual(['om_orig']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hasStructuredLifecycleBlock locks markPromptReady / authority whenever a Claude open turn is active', () => {
    const queue = new BridgeTurnQueue();
    queue.mark('om_lock', makeFingerprint('active work'), 100, 'active work');
    queue.ingest([mkUser('u1', 'active work')], '/t/s.jsonl');
    const scope: Record<string, unknown> = {
      traexQuotaPending: undefined,
      bridgeJsonlPath: '/t/s.jsonl',
      lastInitConfig: { cliId: 'claude-code', adoptMode: false },
      bridgeQueue: queue,
      claudeUserPromptSubmittedTurnId: undefined,
      rpcTurnsAwaitingActivation: new Set(),
      rpcLifecycleFailClosedOwners: new Set(),
      rpcTerminalHydrationOwners: new Set(),
      codexBridgeQueue: { peek: () => [], hasBlockingTurn: () => false },
      isStructuredBridgeLifecycleBlockingCli: () => false,
    };
    scope.hasSubmittedUnstartedClaudeHead = loadWorkerFunction('hasSubmittedUnstartedClaudeHead', scope);
    scope.openClaudeLifecycleTurn = loadWorkerFunction('openClaudeLifecycleTurn', scope);
    const hasBlock = loadWorkerFunction<() => boolean>('hasStructuredLifecycleBlock', scope);
    expect(hasBlock()).toBe(true);
    queue.ingest([mkAssistant('a1', 'u1', 'done', 'end_turn'), mkDuration('d1', 'a1')], '/t/s.jsonl');
    expect(hasBlock()).toBe(false);
  });

  it('Finding 16: SessionController attaches Scenario 3B late-recovery final_output to originating om_* execution without minting a dangling contract', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-sc-3b-'));
    const store = new SessionContractStore(dir, 'app_test');
    try {
      const ref = { appId: 'app_test', sessionId: 'sess-sc-3b' };
      const ds = {
        larkAppId: ref.appId,
        chatId: 'oc_1',
        scope: 'chat',
        workerGeneration: 1,
        session: { sessionId: ref.sessionId, larkAppId: ref.appId, status: 'active', workerGeneration: 1, cliId: 'claude-code' },
        initConfig: { cliId: 'claude-code' },
      } as any;
      const controller = new SessionController(ds, store);
      const producer = controller.bindWorker(1).worker;
      const runtime = controller.reserveBinding('b1', producer);
      controller.bindRuntime('b1', producer, { backend: 'tmux', physicalId: '111:start', nativeSessionId: 'native-1', proof: 'process_start' });
      const eventScope = new WorkerSessionEventScope(ref, producer);
      const binding = eventScope.beginRuntime();
      eventScope.assign(binding.bindingId, runtime);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: eventScope });
      controller.admitInput('om_orig_sc');
      const termMsg = eventScope.run(binding, () => metadata({
        type: 'turn_terminal',
        turnId: 'om_orig_sc',
        status: 'completed',
        outputDisposition: 'boundary_unobserved',
      }));
      const term = controller.ingest(termMsg, producer);
      expect(term).toMatchObject({ kind: 'current' });

      const lateMsg = eventScope.run(binding, () => metadata({
        type: 'final_output',
        turnId: 'late-recovery-a_final',
        replyTurnId: 'om_orig_sc',
        content: 'Recovered 3B text',
        lastUuid: 'a_final',
      }));
      const late = controller.ingest(lateMsg, producer);
      expect(late).toMatchObject({ kind: 'current' });
      // Must NOT have minted a dangling execution for 'late-recovery-a_final'!
      expect(store.executions(ref, 'late-recovery-a_final')).toEqual([]);
      expect(store.executions(ref, 'om_orig_sc')).toHaveLength(1);

      const missingOriginMsg = eventScope.run(binding, () => metadata({
        type: 'final_output',
        turnId: 'late-recovery-missing_origin',
        replyTurnId: 'om_missing_sc',
        content: 'Recovered after the original execution was pruned',
        lastUuid: 'a_missing',
      }));
      const missingOrigin = controller.ingest(missingOriginMsg, producer);
      expect(missingOrigin).toMatchObject({ kind: 'current' });
      expect(store.executions(ref, 'late-recovery-missing_origin')).toEqual([]);
      expect(store.executions(ref, 'om_missing_sc')).toHaveLength(1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
