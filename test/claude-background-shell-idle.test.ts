/**
 * A Claude Code turn that ends while background work it launched keeps running.
 *
 * Claude Code keeps reporting OSC 7501 `working` while a background Bash /
 * Monitor / agent runs, so the session never went idle: the daemon kept
 * `lastScreenStatus = 'working'` and the threshold auto-compact never
 * evaluated. The turn itself is over (the transcript closed it) and the CLI is
 * back at its prompt — the model is processing nothing, which is idle.
 *
 * Two halves are covered:
 *  - the worker's stale-OSC recovery (`checkStaleProgramStatus`) must release
 *    the lingering `working` hold once the screen agrees;
 *  - the threshold auto-compact gate must not be held back forever by that
 *    background work, while a human gate (permission / question) still is.
 *
 * Run: bun x vitest run test/claude-background-shell-idle.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { ClaudeTranscriptTurnEnd, staleProgramStatusVerdict } from '../src/utils/stale-program-status.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { isAutoCompactEligible, type AutoCompactEligibilitySnapshot } from '../src/core/auto-compact.js';

const NOW = Date.parse('2026-12-30T02:16:41.000Z');

/** A Claude Code viewport at its prompt with a background shell running: the
 *  footer counts the shell but the model is not working (no "esc to
 *  interrupt"). */
const CLAUDE_IDLE_SCREEN = [
  '> delegate the watcher',
  '',
  '⏵⏵ accept edits on (shift+tab to cycle)',
  '  · 1 shell still running',
  '❯ ',
].join('\n');

/** The same viewport while the model is working again. */
const CLAUDE_BUSY_SCREEN = [
  '> delegate the watcher',
  '',
  '⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt',
  '  · 1 shell still running',
  '❯ ',
].join('\n');

/** A Claude Code session with nothing in the way except the background work. */
function gate(over: Partial<AutoCompactEligibilitySnapshot> = {}): AutoCompactEligibilitySnapshot {
  return {
    sessionActive: true, workerAlive: true, workerReady: true, cliReady: true, idle: true,
    streamCardSettled: true, transferring: false, protectedMutation: false, pendingTurns: false,
    pendingPrompt: false, pendingRawInput: false, pendingFollowUpInput: false, queuedActivationCount: 0,
    cascadeInFlight: false, usageLimited: false, agentAttention: false, finalDeliveriesInFlight: 0,
    backgroundTaskCount: 1, adopted: false, headless: false, vcMeetingReceiver: false, remoteRunner: false,
    supportsCompact: true, ...over,
  };
}

describe('Claude Code idle edge with background work running', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  /** The worker's own stale-OSC recovery, with the real detector, the real
   *  Claude adapter, the real transcript turn-end tracker and the real screen
   * probe. */
  function staleCheck(options: {
    backgroundTasks?: number;
    currentTurnAgents?: number;
    blocked?: boolean;
    screen?: string;
    latestTurnState?: 'open' | 'closed' | 'unknown';
  } = {}) {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const detector = new IdleDetector(adapter);
    const idleEdges: string[] = [];
    detector.onIdle(source => { idleEdges.push(source); });
    // The background shell the turn launched keeps its own working record.
    detector.observeProgramStatus({ state: 'working', id: 'b0kt1fh8x' });
    if (options.blocked) {
      detector.observeProgramStatus({ state: 'blocked', id: 'perm', kind: 'permission', msg: 'Allow this edit?' });
    }

    // The transcript closed the turn (Claude's own turn_duration record).
    const turnEnd = new ClaudeTranscriptTurnEnd();
    turnEnd.observe([{ type: 'system', subtype: 'turn_duration', uuid: 'turn-1' } as any], NOW);

    const scope: Record<string, any> = {
      backend: {},
      cliSpawnGeneration: 1,
      lastInitConfig: { cliId: 'claude-code' },
      cliAdapter: adapter,
      sessionId: 'sid',
      idleDetector: detector,
      claudeTranscriptTurnEnd: turnEnd,
      bridgeJsonlPath: '/tmp/claude-session.jsonl',
      claudeTranscriptLatestTurnState: () => options.latestTurnState ?? 'closed',
      backgroundTaskTracker: {
        pending: () => options.backgroundTasks ?? 1,
        pendingTurnAgents: () => options.currentTurnAgents ?? 0,
      },
      staleProgramStatusVerdict,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => options.screen ?? CLAUDE_IDLE_SCREEN,
      busyProbeRegion,
      scheduleStaleProgramStatusCheck: vi.fn(),
      log: vi.fn(),
    };
    scope.viewportShowsIdlePrompt = loadWorkerFunction('viewportShowsIdlePrompt', scope);
    scope.checkStaleProgramStatus = loadWorkerFunction('checkStaleProgramStatus', scope);
    return { detector, idleEdges, scope };
  }

  it('publishes the idle edge once the turn is over and the screen is at the prompt', () => {
    const { detector, idleEdges, scope } = staleCheck();

    expect(detector.programStatusHeldWorking()).toBe(true);
    scope.checkStaleProgramStatus();

    // The background work no longer keeps the session busy: the model is idle.
    expect(idleEdges).toEqual(['external']);
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(detector.programStatusActive()).toBe(false);
    expect(scope.scheduleStaleProgramStatusCheck).not.toHaveBeenCalled();
  });

  it('releases the hold for a current-turn background agent on an idle-looking screen', () => {
    const { detector, idleEdges, scope } = staleCheck({ currentTurnAgents: 1 });

    scope.checkStaleProgramStatus();

    // A background agent is background work like a shell: the turn closed, the
    // model is idle, and the session must stay compactable while it runs.
    expect(idleEdges).toEqual(['external']);
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(scope.scheduleStaleProgramStatusCheck).not.toHaveBeenCalled();
  });

  it('keeps the hold when the transcript tail shows a new open turn', () => {
    const { detector, idleEdges, scope } = staleCheck({ latestTurnState: 'open' });

    scope.checkStaleProgramStatus();

    // The cached turn-end tracker lags a freshly written prompt on disk: the
    // new open turn owns the screen, so the background-work release waits.
    expect(idleEdges).toEqual([]);
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(scope.scheduleStaleProgramStatusCheck).toHaveBeenCalled();
  });

  it('keeps holding while the screen still shows the model working', () => {
    const { detector, idleEdges, scope } = staleCheck({ screen: CLAUDE_BUSY_SCREEN });

    scope.checkStaleProgramStatus();

    expect(idleEdges).toEqual([]);
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(scope.scheduleStaleProgramStatusCheck).toHaveBeenCalled();
  });

  it('never releases over a blocked permission dialog', () => {
    const { detector, idleEdges, scope } = staleCheck({ blocked: true });

    scope.checkStaleProgramStatus();

    // A human gate is not idle: the session stays busy until it is answered.
    expect(idleEdges).toEqual([]);
    expect(detector.programStatusHeldWorking()).toBe(false);
    expect(detector.programStatusBlock()).toEqual({ kind: 'permission', msg: 'Allow this edit?' });
  });

  it('keeps waiting while the transcript turn is still open', () => {
    const { detector, idleEdges, scope } = staleCheck();
    // The transcript has not closed the turn: the hold may still be the turn's.
    scope.claudeTranscriptTurnEnd = new ClaudeTranscriptTurnEnd();

    scope.checkStaleProgramStatus();

    expect(idleEdges).toEqual([]);
    expect(detector.programStatusHeldWorking()).toBe(true);
    expect(scope.scheduleStaleProgramStatusCheck).not.toHaveBeenCalled();
  });
});

describe('threshold auto-compact with background work running', () => {
  it('is eligible once the session is idle, even with a background task running', () => {
    expect(isAutoCompactEligible(gate())).toBe(true);
  });

  it('still waits for a human gate, and for a session that is not idle', () => {
    expect(isAutoCompactEligible(gate({ pendingAsk: true }))).toBe(false);
    expect(isAutoCompactEligible(gate({ awaitingAuthorization: true }))).toBe(false);
    expect(isAutoCompactEligible(gate({ idle: false }))).toBe(false);
  });
});
