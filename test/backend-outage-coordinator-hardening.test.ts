/**
 * Behavioral hardening tests for BackendOutageCoordinator:
 * 1. Cross-episode member migration atomic detachment & same-episode attempt accounting
 * 2. Concurrency state machine (inFlight settling, stale downProbe generation, eligibility on succeeded/prompt)
 * 3. Drift-compensating monotonic clock & backward-jump delay clamping
 * 4. LiveCard retry timer disposal, dormant map reclamation, and silent-session guard
 */
import { describe, expect, it } from 'vitest';
import {
  BackendOutageCoordinator,
  type BackendOutageDeps,
  type BackendOutageTimings,
  type OutageCardView,
  type OutageSummary,
  type RecoveryEligibility,
  type RecoveryRestartStatus,
  type ServerLossReport,
} from '../src/core/backend-outage-coordinator.js';

/**
 * Manual clock separating monotonic timer scheduling (`elapsed`) from wall-clock
 * time (`now`), matching real OS/libuv timer physics when NTP or host sleep
 * jumps wall-clock time backward.
 */
class ManualClock {
  now: number;
  private elapsed = 0;
  private seq = 0;
  private timers = new Map<number, { due: number; fn: () => void }>();
  readonly scheduledDelays: number[] = [];

  constructor(initialNow = 1_700_000_000_000) {
    this.now = initialNow;
  }

  setTimeout = (fn: () => void, ms: number): number => {
    this.scheduledDelays.push(ms);
    const id = ++this.seq;
    this.timers.set(id, { due: this.elapsed + Math.max(0, ms), fn });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  pending(): number {
    return this.timers.size;
  }

  /** Simulate a backward wall-clock jump (NTP correction / VM resume). */
  jumpBack(ms: number): void {
    this.now -= ms;
  }

  async advance(ms: number): Promise<void> {
    const targetElapsed = this.elapsed + ms;
    for (;;) {
      await settle();
      let next: [number, { due: number; fn: () => void }] | undefined;
      for (const entry of this.timers) {
        if (entry[1].due <= targetElapsed && (!next || entry[1].due < next[1].due)) {
          next = entry;
        }
      }
      if (!next) break;
      this.timers.delete(next[0]);
      const dt = next[1].due - this.elapsed;
      this.elapsed += dt;
      this.now += dt;
      next[1].fn();
    }
    const rem = targetElapsed - this.elapsed;
    this.elapsed += rem;
    this.now += rem;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

interface Session {
  id: string;
  eligibility: RecoveryEligibility;
}

function createHarness(opts: {
  serverUp?: boolean;
  timings?: Partial<BackendOutageTimings>;
  clock?: ManualClock;
  serverUpFn?: (socketName: string | undefined, backend: 'tmux' | 'hc') => Promise<boolean>;
  postFn?: (ref: Session, json: string, uuid: string) => Promise<string | undefined>;
  patchFn?: (ref: Session, messageId: string, json: string) => Promise<void>;
  externalRecoveryInFlight?: (id: string) => boolean;
} = {}) {
  const clock = opts.clock ?? new ManualClock();
  const state = { serverUp: opts.serverUp ?? false };
  const restarts: Array<{ sessionId: string; settle: (status: RecoveryRestartStatus) => void }> = [];
  const posts: Array<{ sessionId: string; view: OutageCardView; uuid: string }> = [];
  const patches: Array<{ sessionId: string; messageId: string; view: OutageCardView }> = [];
  const giveUps: Array<{ sessionId: string; keepTerminal: boolean }> = [];
  const summaries: OutageSummary[] = [];
  const serverProbes: Array<{ socketName: string | undefined; backend: 'tmux' | 'hc'; at: number }> = [];
  const sessions = new Map<string, Session>();
  const lastView = new Map<string, OutageCardView>();
  const faults = { postFailures: 0, patchFailures: 0 };

  const deps: BackendOutageDeps<Session> = {
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    restart: (ref, onSettled) => {
      restarts.push({ sessionId: ref.id, settle: onSettled });
      return true;
    },
    serverUp: async (socketName, backend) => {
      serverProbes.push({ socketName, backend, at: clock.now });
      return opts.serverUpFn ? opts.serverUpFn(socketName, backend) : state.serverUp;
    },
    eligible: ref => ref.eligibility,
    externalRecoveryInFlight: ref => opts.externalRecoveryInFlight?.(ref.id) ?? true,
    giveUp: (ref, o) => {
      giveUps.push({ sessionId: ref.id, keepTerminal: o.keepTerminal });
    },
    render: (ref, view) => {
      lastView.set(ref.id, view);
      return JSON.stringify({ id: ref.id, view });
    },
    post: async (ref, json, uuid) => {
      if (opts.postFn) return opts.postFn(ref, json, uuid);
      if (faults.postFailures > 0) {
        faults.postFailures -= 1;
        throw new Error('transient post failure');
      }
      posts.push({ sessionId: ref.id, view: JSON.parse(json).view, uuid });
      return `om_${ref.id}_${posts.length}`;
    },
    patch: async (ref, messageId, json) => {
      if (opts.patchFn) return opts.patchFn(ref, messageId, json);
      if (faults.patchFailures > 0) {
        faults.patchFailures -= 1;
        throw new Error('transient patch failure');
      }
      patches.push({ sessionId: ref.id, messageId, view: JSON.parse(json).view });
    },
    summarize: summary => {
      summaries.push(summary);
    },
    log: () => {},
  };

  const coordinator = new BackendOutageCoordinator<Session>(deps, { gatherJitterMs: 0, ...opts.timings });

  const session = (id: string): Session => {
    let s = sessions.get(id);
    if (!s) {
      s = { id, eligibility: 'now' };
      sessions.set(id, s);
    }
    return s;
  };

  const lose = (id: string, over: Partial<ServerLossReport> = {}) => {
    coordinator.onServerLost(session(id), id, {
      larkAppId: 'cli_app',
      socketName: 'botmux',
      kind: 'gone',
      cliName: 'Codex',
      title: `topic ${id}`,
      turnInFlight: false,
      canPark: true,
      silent: false,
      ...over,
    });
  };

  const settleRestart = (id: string, status: RecoveryRestartStatus, indexFromEnd = 1) => {
    const matching = restarts.filter(r => r.sessionId === id);
    const target = matching[matching.length - indexFromEnd];
    if (!target) throw new Error(`no restart #${indexFromEnd} from end for ${id}`);
    target.settle(status);
  };

  const view = (id: string) => lastView.get(id);

  return {
    clock,
    state,
    coordinator,
    restarts,
    posts,
    patches,
    giveUps,
    summaries,
    serverProbes,
    faults,
    session,
    lose,
    settleRestart,
    view,
  };
}

function deferredProbes() {
  const queue: Array<{
    socketName: string | undefined;
    backend: 'tmux' | 'hc';
    resolve: (up: boolean) => void;
  }> = [];
  const serverUpFn = (socketName: string | undefined, backend: 'tmux' | 'hc') =>
    new Promise<boolean>(resolve => {
      queue.push({ socketName, backend, resolve });
    });
  return { queue, serverUpFn };
}

describe('BackendOutageCoordinator hardening', () => {
  describe('cross-episode migration and same-episode attempt accounting', () => {
    it('detaches a migrating canary from the old episode so the old episode rotates canary instead of polling forever', async () => {
      const up = { tmux: false, hc: false };
      const h = createHarness({
        timings: { gatherMs: 1_000, canaryServerPollMs: 500, summarySettleMs: 5_000 },
        serverUpFn: async (_socket, backend) => up[backend],
      });

      h.lose('s1', { backend: 'tmux', socketName: 'botmux' });
      h.lose('s2', { backend: 'tmux', socketName: 'botmux' });
      await h.clock.advance(1_000);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1']);
      const staleTmuxRestart = h.restarts[0]!;

      // s1 migrates to hc while it is the active tmux canary.
      h.lose('s1', { backend: 'hc', socketName: '/run/hc/botmux.sock' });
      await h.clock.advance(0);

      // The tmux episode must immediately detach s1 and promote s2 as its canary
      // rather than polling forever for s1's dead callback.
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's2']);

      // Stale tmux callback arriving after migration must be ignored.
      staleTmuxRestart.settle('failed');
      await h.clock.advance(0);

      // Bring both backends back and finish both episodes cleanly.
      up.tmux = true;
      h.settleRestart('s2', 'succeeded');
      await h.clock.advance(1_000);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's2', 's1']);

      up.hc = true;
      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(5_000);

      expect(h.summaries).toHaveLength(2);
      const tmuxSummary = h.summaries.find(s => s.backend === undefined)!;
      const hcSummary = h.summaries.find(s => s.backend === 'hc')!;
      expect(tmuxSummary.members.map(m => [m.sessionId, m.state])).toEqual([
        ['s1', 'stopped'],
        ['s2', 'recovered'],
      ]);
      expect(hcSummary.members.map(m => [m.sessionId, m.state])).toEqual([['s1', 'recovered']]);
      expect(h.clock.pending()).toBe(0);
    });

    it('frees the old episode concurrency slot and settles cleanly when an up-phase recovering member migrates', async () => {
      const h = createHarness({
        serverUp: true,
        timings: { gatherMs: 0, maxConcurrentRestarts: 1, summarySettleMs: 1_000 },
      });

      h.lose('s1', { socketName: 'sock-a' });
      h.lose('s2', { socketName: 'sock-a' });
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1']);
      const staleSockARestart = h.restarts[0]!;

      // s1 migrates to sock-b while holding sock-a's single concurrency slot.
      h.lose('s1', { socketName: 'sock-b' });
      await h.clock.advance(0);

      // sock-a immediately pumps s2, and sock-b restarts s1.
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's2', 's1']);

      // Stale callback from sock-a must not interfere with either episode.
      staleSockARestart.settle('failed');
      h.settleRestart('s2', 'succeeded');
      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(1_000);

      expect(h.summaries).toHaveLength(2);
      const sockA = h.summaries.find(s => s.serverLabel === 'sock-a')!;
      const sockB = h.summaries.find(s => s.serverLabel === 'sock-b')!;
      expect(sockA.members.map(m => [m.sessionId, m.state])).toEqual([
        ['s1', 'stopped'],
        ['s2', 'recovered'],
      ]);
      expect(sockB.members.map(m => [m.sessionId, m.state])).toEqual([['s1', 'recovered']]);
      expect(h.clock.pending()).toBe(0);
    });

    it('prevents split-brain dual restarts when an interrupted member migrates, and supports round-trip migration', async () => {
      const h = createHarness({
        serverUp: true,
        timings: { gatherMs: 1_000, summarySettleMs: 5_000 },
      });

      h.lose('s1', { backend: 'tmux', socketName: 'sock-a' });
      // Migrate before sock-a gather fires.
      h.lose('s1', { backend: 'hc', socketName: '/run/hc/botmux.sock' });
      await h.clock.advance(1_000);

      // Only hc should restart s1; tmux must not split-brain restart it.
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1']);
      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(0);

      // Round-trip back to sock-a while sock-a is still within its summary settle window.
      h.lose('s1', { backend: 'tmux', socketName: 'sock-a' });
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's1']);
      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(5_000);

      expect(h.view('s1')?.state).toBe('recovered');
      expect(h.summaries).toHaveLength(2);
      expect(h.clock.pending()).toBe(0);
    });

    it('refunds an interrupted recovering attempt and resets terminal attempts on same-episode re-loss', async () => {
      const h = createHarness({
        serverUp: true,
        timings: { gatherMs: 0, memberMaxAttempts: 2, summarySettleMs: 5_000, maxLossesPerWindow: 10 },
      });

      // Part A: recovering attempt interrupted by another server loss must be refunded.
      h.lose('s1', { kind: 'replaced' });
      await h.clock.advance(0);
      expect(h.restarts).toHaveLength(1);

      // Server lost again while restart #1 is still in flight.
      h.lose('s1', { kind: 'replaced' });
      await h.clock.advance(0);
      expect(h.restarts).toHaveLength(2);

      // First CLI failure after re-loss should still get a 2nd attempt (budget=2).
      h.settleRestart('s1', 'failed');
      await h.clock.advance(0);
      expect(h.restarts).toHaveLength(3);
      expect(h.view('s1')?.state).toBe('recovering');

      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(0);
      expect(h.view('s1')?.state).toBe('recovered');

      // Part B: re-loss while already recovered (during settle window) resets attempts to 0.
      h.lose('s1', { kind: 'replaced' });
      await h.clock.advance(0);
      expect(h.restarts).toHaveLength(4);

      // If attempts had leaked from Part A (was 2), this first failure would immediately cli_failed.
      h.settleRestart('s1', 'failed');
      await h.clock.advance(0);
      expect(h.restarts).toHaveLength(5);
      expect(h.view('s1')?.state).toBe('recovering');

      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(5_000);
      expect(h.view('s1')?.state).toBe('recovered');
      expect(h.giveUps).toEqual([]);
    });
  });

  describe('concurrency state machine and eligibility consistency', () => {
    it('counts settling members as in-flight so deferred pump cannot flip phase to waiting and bypass memberMaxAttempts', async () => {
      const probes = deferredProbes();
      const h = createHarness({
        timings: { gatherMs: 0, memberMaxAttempts: 1, deferRecheckMs: 100, summarySettleMs: 1_000 },
        serverUpFn: probes.serverUpFn,
      });

      h.lose('s1');
      h.lose('s2');
      h.lose('s3');
      h.session('s2').eligibility = 'later';
      await h.clock.advance(0);

      // Server answers up -> s1 and s3 restart; s2 is deferred.
      probes.queue[0]!.resolve(true);
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's3']);

      // s1 fails and enters settling (awaiting probes[1]).
      h.settleRestart('s1', 'failed');
      await h.clock.advance(0);
      expect(probes.queue).toHaveLength(2);

      // s3 completes while s1 is still settling -> triggers progress()/pump() with deferred s2.
      // Because s1 is settling, inFlight must remain > 0 so pump must NOT call schedule(waiting).
      h.coordinator.onPromptReady('s3');
      await h.clock.advance(200);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's3']);

      // s1's settlement probe returns up=true -> must honor memberMaxAttempts=1 and fail cli_failed.
      probes.queue[1]!.resolve(true);
      await h.clock.advance(0);
      expect(h.restarts.filter(r => r.sessionId === 's1')).toHaveLength(1);
      expect(h.view('s1')).toMatchObject({ state: 'failed', failure: 'cli_failed' });
      expect(h.giveUps).toEqual([{ sessionId: 's1', keepTerminal: true }]);

      // Now deferred recheck runs for s2 once s2 becomes eligible.
      h.session('s2').eligibility = 'now';
      await h.clock.advance(100);
      probes.queue[2]!.resolve(true);
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's3', 's2']);
      h.settleRestart('s2', 'succeeded');
      await h.clock.advance(1_000);
      expect(h.summaries).toHaveLength(1);
    });

    it('preserves timed_out terminal state when a deferred member pumps while another member is settling', async () => {
      const probes = deferredProbes();
      const h = createHarness({
        timings: { gatherMs: 0, deferRecheckMs: 100, summarySettleMs: 1_000 },
        serverUpFn: probes.serverUpFn,
      });

      h.lose('s1');
      h.lose('s2');
      h.lose('s3');
      h.session('s2').eligibility = 'later';
      await h.clock.advance(0);

      probes.queue[0]!.resolve(true);
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's3']);

      h.settleRestart('s1', 'timed_out');
      await h.clock.advance(0);
      expect(probes.queue).toHaveLength(2);

      h.coordinator.onPromptReady('s3');
      await h.clock.advance(200);

      probes.queue[1]!.resolve(true);
      await h.clock.advance(0);
      expect(h.restarts.filter(r => r.sessionId === 's1')).toHaveLength(1);
      expect(h.view('s1')).toMatchObject({ state: 'failed', failure: 'timed_out' });
      expect(h.giveUps).toEqual([]);
    });

    it('does not let a stale-generation downProbe swallow a new-generation gone confirmation', async () => {
      const probes = deferredProbes();
      const h = createHarness({
        timings: { gatherMs: 0, serverBackoffMs: [5_000], canaryServerPollMs: 2_000 },
        serverUpFn: probes.serverUpFn,
      });

      h.lose('s1');
      h.lose('s2');
      h.lose('s3');
      await h.clock.advance(0);

      // Initial assess: server is down -> s1 starts as canary (phase='canary', generation=1).
      probes.queue[0]!.resolve(false);
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1']);

      // Late gone report opens downProbe #1 at generation 1.
      h.lose('s2', { kind: 'gone' });
      await h.clock.advance(0);
      expect(probes.queue).toHaveLength(2);

      // Canary recovers -> phase='up', generation advances to 2 while downProbe #1 is still in flight.
      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(0);
      const restartsAfterCanary = h.restarts.length;

      // New gone report arrives in generation 2: must launch downProbe #2 instead of being swallowed.
      h.lose('s4', { kind: 'gone' });
      await h.clock.advance(0);
      expect(probes.queue).toHaveLength(3);

      // Stale downProbe #1 returns false: must not clear downProbe #2 or pump s4 into the dead server.
      probes.queue[1]!.resolve(false);
      await h.clock.advance(0);
      expect(h.restarts.length).toBe(restartsAfterCanary);
      expect(h.view('s4')?.serverRetries).toBe(0);

      // Current downProbe #2 returns false: triggers serverDown backoff instead of pumping.
      probes.queue[2]!.resolve(false);
      await h.clock.advance(0);
      expect(h.view('s4')?.serverRetries).toBe(1);
      expect(h.restarts.length).toBe(restartsAfterCanary);

      // Backoff expires after 5_000ms.
      await h.clock.advance(4_999);
      expect(probes.queue).toHaveLength(3);
      await h.clock.advance(1);
      expect(probes.queue).toHaveLength(4);
    });

    it('drops ineligible members on succeeded restart callbacks and onPromptReady without claiming recovery', async () => {
      const h = createHarness({
        serverUp: false,
        timings: { gatherMs: 0, summarySettleMs: 1_000 },
      });

      // Canary s1 becomes 'never' before its succeeded callback arrives -> must stop s1 AND recover s2.
      h.lose('s1');
      h.lose('s2');
      await h.clock.advance(0);
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1']);

      h.state.serverUp = true;
      h.session('s1').eligibility = 'never';
      h.settleRestart('s1', 'succeeded');
      await h.clock.advance(0);

      expect(h.view('s1')?.state).toBe('stopped');
      expect(h.restarts.map(r => r.sessionId)).toEqual(['s1', 's2']);

      // s2 becomes 'dormant' before its succeeded callback arrives -> must land in dormant, not recovered.
      h.session('s2').eligibility = 'dormant';
      h.settleRestart('s2', 'succeeded');
      await h.clock.advance(0);
      expect(h.view('s2')?.state).toBe('dormant');

      // s3 is interrupted, becomes 'never', then receives onPromptReady -> must land in stopped.
      h.lose('s3');
      h.session('s3').eligibility = 'never';
      h.coordinator.onPromptReady('s3');
      await h.clock.advance(0);
      expect(h.view('s3')?.state).toBe('stopped');
      expect(h.restarts.filter(r => r.sessionId === 's3')).toHaveLength(0);

      // s4 is interrupted, becomes 'dormant', then receives an unauthorized onPromptReady -> silently ignored until pump marks dormant.
      h.lose('s4');
      h.session('s4').eligibility = 'dormant';
      h.coordinator.onPromptReady('s4');
      await h.clock.advance(0);
      expect(h.view('s4')?.state).not.toBe('recovered');

      await h.clock.advance(1_000);
      expect(h.summaries).toHaveLength(1);
      expect(h.summaries[0]!.members.map(m => [m.sessionId, m.state])).toEqual([
        ['s1', 'stopped'],
        ['s2', 'dormant'],
        ['s3', 'stopped'],
        ['s4', 'dormant'],
      ]);
    });
  });

  describe('monotonic clock guards and backward jump resilience', () => {
    it('clamps timedOutGraceMs and preserves non-negative summary duration across a >25 day backward clock jump', async () => {
      const clock = new ManualClock(1_700_000_000_000);
      const h = createHarness({
        clock,
        serverUp: true,
        timings: { gatherMs: 0, summarySettleMs: 60_000, timedOutGraceMs: 120_000 },
      });

      h.lose('s1');
      h.lose('s2');
      await clock.advance(0);

      h.settleRestart('s1', 'timed_out');
      await clock.advance(0);

      // Jump wall clock backward by 30 days (> 2^31-1 ms 32-bit timer overflow limit).
      clock.jumpBack(30 * 24 * 60 * 60_000);
      h.settleRestart('s2', 'succeeded');
      await clock.advance(0);

      // Every scheduled timer delay must be bounded by timedOutGraceMs (120_000ms).
      expect(Math.max(...clock.scheduledDelays)).toBeLessThanOrEqual(120_000);

      // Episode must settle right at timedOutGraceMs, not hang for 30 days.
      await clock.advance(120_000);
      expect(h.summaries).toHaveLength(1);
      expect(h.summaries[0]!.endedAt).toBeGreaterThanOrEqual(h.summaries[0]!.startedAt);
      expect(clock.pending()).toBe(0);
    });

    it('expires externalRecoveryUntil on real elapsed time after a 1-hour backward clock jump', async () => {
      const clock = new ManualClock(1_700_000_000_000);
      const h = createHarness({
        clock,
        serverUp: true,
        timings: { gatherMs: 0, deferRecheckMs: 100, externalRecoveryGraceMs: 1_000 },
      });

      h.lose('s1');
      await clock.advance(0);
      expect(h.restarts).toHaveLength(1);

      h.settleRestart('s1', 'cancelled');
      await clock.advance(0);

      // Jump wall clock backward by 1 hour.
      clock.jumpBack(60 * 60_000);

      // Must still trigger fallback restart after ~1_000ms real elapsed time (not 1 hour).
      await clock.advance(1_200);
      expect(h.restarts).toHaveLength(2);
    });

    it('does not falsely trip the repeated-loss circuit breaker or break cardReuseMs after a backward clock jump', async () => {
      const clock = new ManualClock(1_700_000_000_000);
      const h = createHarness({
        clock,
        serverUp: true,
        timings: {
          gatherMs: 0,
          summarySettleMs: 1_000,
          lossWindowMs: 10 * 60_000,
          maxLossesPerWindow: 2,
          cardReuseMs: 10 * 60_000,
        },
      });

      // Two losses inside the first window, both recover and episode closes.
      for (let i = 0; i < 2; i += 1) {
        h.lose('s1', { kind: 'replaced' });
        await clock.advance(0);
        h.settleRestart('s1', 'succeeded');
        await clock.advance(0);
      }
      await clock.advance(1_000);
      await h.coordinator.cardsSettled();
      expect(h.posts).toHaveLength(1);

      // Jump wall clock backward by 1 hour, touch monotonic anchor via an unrelated episode,
      // then let 11 real minutes elapse (past 10m lossWindowMs and cardReuseMs while raw wall
      // clock is still ~49 minutes behind the initial timestamps).
      clock.jumpBack(60 * 60_000);
      h.lose('anchor', { kind: 'replaced' });
      await clock.advance(0);
      h.settleRestart('anchor', 'succeeded');
      await clock.advance(1_000);

      await clock.advance(11 * 60_000);

      // A 3rd loss for s1 is outside the 10-minute window -> must recover, NOT fail as repeated,
      // and must open a fresh card because cardReuseMs elapsed.
      h.lose('s1', { kind: 'replaced' });
      await clock.advance(0);
      expect(h.view('s1')?.failure).toBeUndefined();
      expect(h.view('s1')?.state).toBe('recovering');
      h.settleRestart('s1', 'succeeded');
      await clock.advance(0);
      await h.coordinator.cardsSettled();
      expect(h.view('s1')?.state).toBe('recovered');
      expect(h.posts.filter(p => p.sessionId === 's1')).toHaveLength(2);
    });

    it('derives LiveCard UUID timestamp from the injected clock instead of global Date.now()', async () => {
      const clock = new ManualClock(123_456);
      const h = createHarness({ clock, serverUp: true, timings: { gatherMs: 0 } });

      h.lose('s1');
      await clock.advance(0);
      await h.coordinator.cardsSettled();

      expect(h.posts).toHaveLength(1);
      expect(h.posts[0]!.uuid).toContain(`-${(123_456).toString(36)}-`);
    });
  });

  describe('LiveCard timer disposal, dormant GC, and silent-session guard', () => {
    it('disposes pending and in-flight LiveCard retry timers on reset() with zero ghost posts', async () => {
      let rejectInFlightPost: ((err: Error) => void) | undefined;
      let postAttempts = 0;
      const h = createHarness({
        serverUp: true,
        timings: { gatherMs: 10_000, cardRetryDelaysMs: [2_000, 5_000] },
        postFn: async (_ref, _json, _uuid) => {
          postAttempts += 1;
          if (postAttempts === 1) throw new Error('network error');
          return new Promise<string | undefined>((_resolve, reject) => {
            rejectInFlightPost = reject;
          });
        },
      });

      // Part A: pending retry timer after failed post is cleared on reset().
      h.lose('s1');
      await h.clock.advance(0);
      await h.coordinator.cardsSettled();
      expect(postAttempts).toBe(1);
      expect(h.clock.pending()).toBeGreaterThan(0);

      h.coordinator.reset();
      expect(h.clock.pending()).toBe(0);

      await h.clock.advance(60_000);
      expect(postAttempts).toBe(1);

      // Part B: in-flight post rejected after reset() must not schedule any retry timer.
      h.lose('s2');
      await h.clock.advance(0);
      expect(postAttempts).toBe(2);
      h.coordinator.reset();
      expect(h.clock.pending()).toBe(0);

      rejectInFlightPost!(new Error('late timeout'));
      await settle();
      expect(h.clock.pending()).toBe(0);
      await h.clock.advance(60_000);
      expect(postAttempts).toBe(2);
    });

    it('cancels stale retry timers on newer update() and disposes expired cards on close() and replacement', async () => {
      // Part A: update() cancels a queued retryTimer so no duplicate retry fires.
      const h1 = createHarness({
        serverUp: true,
        timings: { gatherMs: 1_000, cardRetryDelaysMs: [2_000, 5_000], summarySettleMs: 10_000 },
      });
      h1.faults.postFailures = 1;
      h1.lose('s1');
      await h1.clock.advance(0);
      await h1.coordinator.cardsSettled();
      expect(h1.posts).toHaveLength(0);
      expect(h1.clock.pending()).toBe(2); // gather timer + card retry timer

      // Gather fires at 1_000ms (before the 2_000ms retry timer) -> update() cancels retryTimer and posts immediately.
      await h1.clock.advance(1_000);
      await h1.coordinator.cardsSettled();
      expect(h1.posts).toHaveLength(1);
      expect(h1.clock.pending()).toBe(0); // restart pending (no timer), retryTimer cancelled

      // Part B: expired card with a pending retry timer is disposed when close() evicts it.
      const h2 = createHarness({
        serverUp: true,
        timings: { gatherMs: 0, cardRetryDelaysMs: [10_000], cardReuseMs: 5_000, summarySettleMs: 1_000 },
      });
      h2.lose('s1');
      await h2.clock.advance(0);
      await h2.coordinator.cardsSettled();

      // Cause a patch failure when s1 recovers -> schedules a 10_000ms retry timer.
      h2.faults.patchFailures = 1;
      h2.settleRestart('s1', 'succeeded');
      await h2.clock.advance(0);
      await h2.coordinator.cardsSettled();
      const patchesBefore = h2.patches.length;

      // Episode 1 closes at t=1_000ms (card not yet expired at 1_000ms).
      await h2.clock.advance(1_000);
      expect(h2.summaries).toHaveLength(1);

      // Advance to t=5_000ms (past cardReuseMs=5_000, before the 10_000ms retryTimer fires).
      // Episode 2 opens & closes at t=6_000ms -> close() evicts & disposes s1's expired card!
      await h2.clock.advance(4_000);
      h2.lose('s2');
      await h2.clock.advance(0);
      h2.settleRestart('s2', 'succeeded');
      await h2.clock.advance(1_000);
      expect(h2.clock.pending()).toBe(0);

      // Advance past t=10_000ms -> no ghost patch from s1's disposed card.
      await h2.clock.advance(10_000);
      expect(h2.patches.filter(p => p.sessionId === 's1')).toHaveLength(patchesBefore);
    });

    it('reclaims closed or expired dormant entries on close() while preserving active dormant resumes within cardReuseMs', async () => {
      const h = createHarness({
        serverUp: true,
        timings: { gatherMs: 0, summarySettleMs: 1_000, cardReuseMs: 10_000 },
      });

      // Episode 1: s1 (will become 'never'), s2 (will expire past cardReuseMs), s3 (resumes before expiry).
      h.lose('s1');
      h.lose('s2');
      h.lose('s3');
      h.session('s1').eligibility = 'dormant';
      h.session('s2').eligibility = 'dormant';
      h.session('s3').eligibility = 'dormant';
      await h.clock.advance(0);
      await h.clock.advance(1_000); // Episode 1 closes at t=1_000ms
      await h.coordinator.cardsSettled();
      expect(h.summaries).toHaveLength(1);

      // s3 resumes within cardReuseMs -> updates its existing card to recovered.
      h.session('s3').eligibility = 'now';
      h.coordinator.onPromptReady('s3');
      await h.clock.advance(0);
      await h.coordinator.cardsSettled();
      expect(h.patches.some(p => p.sessionId === 's3' && p.view.state === 'recovered')).toBe(true);

      // s1 becomes 'never'; Episode 2 closes at t=2_000ms -> s1 is evicted from dormant immediately.
      h.session('s1').eligibility = 'never';
      h.lose('other1');
      await h.clock.advance(0);
      h.settleRestart('other1', 'succeeded');
      await h.clock.advance(1_000);
      expect(h.summaries).toHaveLength(2);

      // Even if s1 were later marked 'now' and received a stray prompt, it was already evicted.
      const s1PatchesBefore = h.patches.filter(p => p.sessionId === 's1').length;
      const s1PostsBefore = h.posts.filter(p => p.sessionId === 's1').length;
      h.session('s1').eligibility = 'now';
      h.coordinator.onPromptReady('s1');
      await h.clock.advance(0);
      await h.coordinator.cardsSettled();
      expect(h.patches.filter(p => p.sessionId === 's1')).toHaveLength(s1PatchesBefore);
      expect(h.posts.filter(p => p.sessionId === 's1')).toHaveLength(s1PostsBefore);

      // Advance past cardReuseMs (t > 11_000ms); Episode 3 closes -> s2's expired card & dormant entry are evicted.
      await h.clock.advance(10_000);
      h.lose('other2');
      await h.clock.advance(0);
      h.settleRestart('other2', 'succeeded');
      await h.clock.advance(1_000);
      expect(h.summaries).toHaveLength(3);

      const s2PatchesBefore = h.patches.filter(p => p.sessionId === 's2').length;
      const s2PostsBefore = h.posts.filter(p => p.sessionId === 's2').length;
      h.session('s2').eligibility = 'now';
      h.coordinator.onPromptReady('s2');
      await h.clock.advance(0);
      await h.coordinator.cardsSettled();
      expect(h.patches.filter(p => p.sessionId === 's2')).toHaveLength(s2PatchesBefore);
      expect(h.posts.filter(p => p.sessionId === 's2')).toHaveLength(s2PostsBefore);
    });

    it('never posts or patches a card when a silent dormant session wakes up after episode close', async () => {
      const h = createHarness({
        serverUp: true,
        timings: { gatherMs: 0, summarySettleMs: 1_000 },
      });

      h.lose('s1', { silent: true });
      h.session('s1').eligibility = 'dormant';
      await h.clock.advance(0);
      await h.clock.advance(1_000);
      await h.coordinator.cardsSettled();

      expect(h.summaries).toHaveLength(1);
      expect(h.summaries[0]!.members).toEqual([
        expect.objectContaining({ sessionId: 's1', state: 'dormant' }),
      ]);
      expect(h.posts).toEqual([]);
      expect(h.patches).toEqual([]);

      // User resumes the silent dormant session after episode close.
      h.session('s1').eligibility = 'now';
      h.coordinator.onPromptReady('s1');
      await h.clock.advance(0);
      await h.coordinator.cardsSettled();

      expect(h.posts).toEqual([]);
      expect(h.patches).toEqual([]);
    });
  });
});
