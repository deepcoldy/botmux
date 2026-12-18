import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { MonitoringPage } from '../src/dashboard/web/monitoring-page.js';
import {
  ReplicaPoolPanel,
  type ClusterOverviewApiSnapshot,
  type ReplicaPoolApiSnapshot,
} from '../src/dashboard/web/replica-pool-panel.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function textContent(node: ReactTestInstance): string {
  return node.children.map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    return textContent(child as ReactTestInstance);
  }).join('');
}

function makePrimarySnapshot(): ReplicaPoolApiSnapshot {
  return {
    ok: true,
    coordinationMode: 'primary',
    localReplicaId: 'pod-1',
    observedAt: 10_000,
    recommendedTarget: 'pod-2',
    summary: {
      total: 2,
      online: 2,
      serving: 1,
      draining: 1,
      drained: 0,
      offline: 0,
      totalActiveSessions: 5,
      totalActiveTurns: 2,
      totalMaxSessions: 20,
    },
    replicas: [
      {
        replicaId: 'pod-1',
        liveness: 'online',
        effectiveStatus: 'serving',
        desiredMode: 'serving',
        controlGeneration: 0,
        drainConfirmed: false,
        drained: false,
        claimPausedReasons: [],
        activeSessions: 4,
        activeTurns: 2,
        maxSessions: 10,
        cpuPercent: 35.2,
        memoryUsedBytes: 2 * 1024 ** 3,
        memoryLimitBytes: 8 * 1024 ** 3,
        versionTag: '3.60.0',
        bots: [{
          larkAppId: 'cli_a',
          status: 'serving',
          liveness: 'online',
          claimPausedReason: 'none',
          activeSessions: 4,
          activeTurns: 2,
          maxSessions: 10,
          appliedControlGeneration: 0,
        }],
      },
      {
        replicaId: 'pod-2',
        liveness: 'online',
        effectiveStatus: 'draining',
        desiredMode: 'draining',
        controlGeneration: 1,
        drainConfirmed: true,
        drained: false,
        claimPausedReasons: ['operator_drain'],
        activeSessions: 1,
        activeTurns: 0,
        maxSessions: 10,
        bots: [{
          larkAppId: 'cli_a',
          status: 'draining',
          liveness: 'online',
          claimPausedReason: 'operator_drain',
          activeSessions: 1,
          activeTurns: 0,
          maxSessions: 10,
          appliedControlGeneration: 1,
        }],
      },
    ],
  };
}

describe('dashboard replica pool panel', () => {
  it('stays hidden in single-instance disabled mode', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: {
          ...makePrimarySnapshot(),
          coordinationMode: 'disabled',
        },
      }));
    });
    expect(renderer.toJSON()).toBeNull();
  });

  it('renders cluster summary and triggers drain/resume mutations with error handling', async () => {
    const calls: Array<{ replicaId: string; action: 'drain' | 'resume' }> = [];
    let mutatedCount = 0;
    let failNext = false;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: makePrimarySnapshot(),
        onMutated: () => { mutatedCount += 1; },
        mutateReplica: async (replicaId, action) => {
          calls.push({ replicaId, action });
          if (failNext) return { ok: false, error: 'replica_pool_admin_required' };
          return { ok: true };
        },
      }));
    });

    const fullText = textContent(renderer.root);
    expect(fullText).toContain('pod-1');
    expect(fullText).toContain('pod-2');
    expect(fullText).toContain('2/2');
    expect(fullText).toContain('5/20');

    const buttons = renderer.root.findAll(n => n.type === 'button');
    expect(buttons).toHaveLength(2);

    // pod-1 is serving -> button triggers drain.
    await act(async () => {
      await buttons[0]!.props.onClick();
    });
    expect(calls[0]).toEqual({ replicaId: 'pod-1', action: 'drain' });
    expect(mutatedCount).toBe(1);

    // pod-2 is draining -> button triggers resume; simulate 403 error surface.
    failNext = true;
    await act(async () => {
      await buttons[1]!.props.onClick();
    });
    expect(calls[1]).toEqual({ replicaId: 'pod-2', action: 'resume' });
    expect(mutatedCount).toBe(1);
    const alert = renderer.root.findByProps({ role: 'alert' });
    expect(textContent(alert)).toContain('replica_pool_admin_required');
  });

  it('renders inside MonitoringPage when primary replica snapshot is present', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MonitoringPage, {
        initialCurrent: { supported: true, bots: [], sessions: [] },
        initialHistory: { supported: true, bots: [], sessions: [] },
        initialReplicas: makePrimarySnapshot(),
        poll: false,
      }));
    });
    const replicaBlocks = renderer.root.findAll(n =>
      n.type === 'section'
      && typeof n.props.className === 'string'
      && n.props.className.includes('replica-pool-block'));
    expect(replicaBlocks).toHaveLength(1);
  });

  it('tracks in-flight actions per row so concurrent operations keep both buttons disabled', async () => {
    let resolveFirst!: (value: { ok: boolean }) => void;
    let resolveSecond!: (value: { ok: boolean }) => void;
    const firstPending = new Promise<{ ok: boolean }>(resolve => { resolveFirst = resolve; });
    const secondPending = new Promise<{ ok: boolean }>(resolve => { resolveSecond = resolve; });
    const calls: Array<{ replicaId: string; action: string }> = [];

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: makePrimarySnapshot(),
        onMutated: () => undefined,
        mutateReplica: async (replicaId: string, action: 'drain' | 'resume') => {
          calls.push({ replicaId, action });
          return replicaId === 'pod-1' ? firstPending : secondPending;
        },
      }));
    });

    const buttons = () => renderer.root.findAll(n => n.type === 'button');
    expect(buttons()).toHaveLength(2);
    expect(buttons()[0]!.props.disabled).toBe(false);
    expect(buttons()[1]!.props.disabled).toBe(false);

    await act(async () => {
      buttons()[0]!.props.onClick();
    });
    expect(calls).toEqual([{ replicaId: 'pod-1', action: 'drain' }]);
    expect(buttons()[0]!.props.disabled).toBe(true);
    expect(buttons()[1]!.props.disabled).toBe(false);

    await act(async () => {
      buttons()[1]!.props.onClick();
    });
    expect(calls).toHaveLength(2);
    // Starting row B must not clear row A's in-flight state.
    expect(buttons()[0]!.props.disabled).toBe(true);
    expect(buttons()[1]!.props.disabled).toBe(true);

    await act(async () => {
      resolveFirst({ ok: true });
      await firstPending;
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    // Row A settled and re-enabled; row B is still in flight.
    expect(buttons()[0]!.props.disabled).toBe(false);
    expect(buttons()[1]!.props.disabled).toBe(true);

    await act(async () => {
      resolveSecond({ ok: true });
      await secondPending;
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(buttons()[0]!.props.disabled).toBe(false);
    expect(buttons()[1]!.props.disabled).toBe(false);
  });

  it('does not let a stale poll response overwrite a newer post-action snapshot', async () => {
    const fresh = makePrimarySnapshot();
    const stale: ReplicaPoolApiSnapshot = {
      ...makePrimarySnapshot(),
      recommendedTarget: 'STALE-OLD-TARGET',
    };
    let resolveStale!: (value: unknown) => void;
    const staleParked = new Promise<unknown>(resolve => { resolveStale = resolve; });
    let replicaFetchCalls = 0;
    const originalFetch = globalThis.fetch;
    // The unit project runs in Node without a DOM; the poll effect only needs
    // the interval handle/cleanup, so shim the timer surface for this test.
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = {
      setInterval: () => 0,
      clearInterval: () => undefined,
    };
    const fetchMock = async (url: string) => {
      const target = String(url);
      if (target.includes('/api/replicas')) {
        replicaFetchCalls += 1;
        if (replicaFetchCalls === 1) {
          // The mount poll's replica request stays in flight until the refresh
          // has applied the fresh snapshot.
          await staleParked;
          return { ok: true, json: async () => stale };
        }
        return { ok: true, json: async () => fresh };
      }
      if (target.includes('/api/resources/current')) {
        return { ok: true, json: async () => ({ supported: true, bots: [], sessions: [] }) };
      }
      if (target.includes('/api/resources/history')) {
        return { ok: true, json: async () => ({ supported: true, bots: [], sessions: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    };
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(MonitoringPage, {
          initialCurrent: { supported: true, bots: [], sessions: [] },
          initialHistory: { supported: true, bots: [], sessions: [] },
          poll: true,
        }));
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const panel = renderer.root.findAllByType(ReplicaPoolPanel)[0]!;
      // The post-action refresh seam (the same callback the panel invokes after
      // a successful drain/resume POST) issues the second replica fetch.
      await act(async () => {
        await (panel.props.onMutated as () => Promise<void>)();
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      const afterRefresh = textContent(renderer.root);
      expect(afterRefresh).toContain('pod-1');
      expect(afterRefresh).toContain('pod-2');
      expect(afterRefresh).not.toContain('STALE-OLD-TARGET');

      // Release the older mount-poll response; its sequence token is stale and
      // it must not overwrite the fresher snapshot.
      await act(async () => {
        resolveStale({});
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      const afterStale = textContent(renderer.root);
      expect(afterStale).toContain('pod-1');
      expect(afterStale).not.toContain('STALE-OLD-TARGET');

      act(() => {
        renderer.unmount();
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = originalWindow;
      }
    }
  });

  it('renders cluster observability overview, degraded sections banner, and recent schedule claims', () => {
    const overview: ClusterOverviewApiSnapshot = {
      ok: true,
      coordinationMode: 'primary',
      localReplicaId: 'pod-1',
      observedAt: 10_000,
      resources: {
        onlineReplicas: 2,
        reportingCpuReplicas: 2,
        avgCpuPercent: 28.4,
        maxCpuPercent: 45.9,
        reportingMemoryReplicas: 2,
        totalMemoryUsedBytes: 4 * 1024 ** 3,
        totalMemoryLimitBytes: 16 * 1024 ** 3,
      },
      sessions: {
        supported: true,
        total: 42,
        active: 9,
        closed: 33,
        quarantined: 1,
        truncated: true,
      },
      schedules: {
        supported: true,
        liveFenceClaims: 3,
        settledRetainedClaims: 12,
        reclaimableClaims: 1,
        gcEligibleClaims: 4,
        quarantined: 2,
        truncated: false,
        recentClaims: [
          {
            larkAppId: 'cli_a',
            taskId: 'daily-brief',
            occurrenceKey: '2026-12-08T09:00',
            ownerReplicaId: 'pod-1',
            runId: 'run-1',
            claimedAt: 9_000,
            expiresAt: 19_000,
            state: 'live_fence',
            gcEligible: false,
          },
          {
            larkAppId: 'cli_a',
            taskId: 'nightly-audit',
            occurrenceKey: '2026-12-08T01:00',
            ownerReplicaId: 'pod-2',
            runId: 'run-2',
            claimedAt: 5_000,
            expiresAt: 8_000,
            state: 'reclaimable',
            gcEligible: false,
          },
        ],
      },
      // Wire shape from collectClusterOverview: `error` carries the sanitized
      // detail code while `reason` is only the failed|truncated classification.
      degradedSections: [{ section: 'schedules', error: 'pagination_truncated', reason: 'truncated' }],
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        // Replica-pool quarantine count is a third aggregation source (4),
        // alongside sessions.quarantined (1) and schedules.quarantined (2).
        snapshot: { ...makePrimarySnapshot(), quarantinedCount: 4 },
        overview,
      }));
    });

    const obsRow = renderer.root.findAllByProps({ 'data-cluster-observability': '' });
    expect(obsRow).toHaveLength(1);
    const obsText = textContent(obsRow[0]!);
    expect(obsText).toContain('9/42+');
    const gcEligiblePill = renderer.root.findAllByProps({ 'data-cluster-schedule-gc-eligible': '' });
    expect(gcEligiblePill).toHaveLength(1);
    expect(textContent(gcEligiblePill[0]!)).toContain('4');
    expect(obsText).toContain('28.4% / 45.9%');
    expect(obsText).toContain('4.0 GiB / 16.0 GiB');
    // Quarantined total = 4 (replicas) + 1 (sessions) + 2 (schedules) = 7.
    const quarantinePill = renderer.root.findAllByProps({ 'data-cluster-quarantined': '' });
    expect(quarantinePill).toHaveLength(1);
    expect(textContent(quarantinePill[0]!)).toContain('7');

    const degraded = renderer.root.findAllByProps({ 'data-cluster-degraded': '' });
    expect(degraded).toHaveLength(1);
    expect(textContent(degraded[0]!)).toContain('schedules (pagination_truncated)');

    const claims = renderer.root.findAllByProps({ 'data-cluster-schedule-claims': '' });
    expect(claims).toHaveLength(1);
    expect(textContent(claims[0]!)).toContain('daily-brief');
    expect(textContent(claims[0]!)).toContain('nightly-audit');

    const hint = renderer.root.findAllByProps({ 'data-cluster-metrics-hint': '' });
    expect(hint).toHaveLength(1);
    expect(textContent(hint[0]!)).toContain('/api/cluster/metrics?format=prometheus');
  });

  it('never fetches /api/cluster/overview in single-host disabled mode', async () => {
    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = {
      setInterval: () => 0,
      clearInterval: () => undefined,
    };
    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.includes('/api/replicas')) {
        return {
          ok: true,
          json: async () => ({ ...makePrimarySnapshot(), coordinationMode: 'disabled', replicas: [] }),
        };
      }
      if (target.includes('/api/resources/current') || target.includes('/api/resources/history')) {
        return { ok: true, json: async () => ({ supported: true, bots: [], sessions: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(requestedUrls.some(u => u.includes('/api/replicas'))).toBe(true);
      expect(requestedUrls.some(u => u.includes('/api/cluster/overview'))).toBe(false);
      act(() => {
        renderer.unmount();
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = originalWindow;
      }
    }
  });

  it('keeps the last-good overview when a post-action overview refresh fails', async () => {
    const overviewOk: ClusterOverviewApiSnapshot = {
      ok: true,
      coordinationMode: 'primary',
      sessions: { supported: true, total: 42, active: 9, closed: 33, quarantined: 0, truncated: false },
      schedules: {
        supported: true,
        liveFenceClaims: 1,
        settledRetainedClaims: 0,
        reclaimableClaims: 0,
        gcEligibleClaims: 0,
        quarantined: 0,
        recentClaims: [],
        truncated: false,
      },
    };
    const overviewCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = {
      setInterval: () => 0,
      clearInterval: () => undefined,
    };
    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/replicas')) {
        return { ok: true, json: async () => makePrimarySnapshot() };
      }
      if (target.includes('/api/cluster/overview')) {
        overviewCalls.push(target);
        // The mount poll gets a good overview; the post-mutation refresh fails.
        if (overviewCalls.length === 1) {
          return { ok: true, json: async () => overviewOk };
        }
        return { ok: false, status: 503, json: async () => ({ ok: false, error: 'cluster_observability_unavailable' }) };
      }
      if (target.includes('/api/resources/current') || target.includes('/api/resources/history')) {
        return { ok: true, json: async () => ({ supported: true, bots: [], sessions: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(MonitoringPage, {
          initialCurrent: { supported: true, bots: [], sessions: [] },
          initialHistory: { supported: true, bots: [], sessions: [] },
          poll: true,
        }));
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      // Mount poll applied the good overview (durable sessions 9/42).
      expect(textContent(renderer.root)).toContain('9/42');
      // gcEligibleClaims=0 must not render the GC-eligible pill (negative control
      // for the >0-only guard; the positive case is asserted in the overview test).
      expect(renderer.root.findAllByProps({ 'data-cluster-schedule-gc-eligible': '' })).toHaveLength(0);

      const panel = renderer.root.findAllByType(ReplicaPoolPanel)[0]!;
      await act(async () => {
        await (panel.props.onMutated as () => Promise<void>)();
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      // The refresh overview fetch failed: the last-good snapshot stays on screen.
      expect(overviewCalls).toHaveLength(2);
      expect(textContent(renderer.root)).toContain('9/42');

      act(() => {
        renderer.unmount();
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = originalWindow;
      }
    }
  });

  it('keeps the in-flight poll commit when the next interval tick overlaps a slow overview', async () => {
    // R2 P2 regression: the cluster overview scan can take up to its 10s
    // timeout, equal to the 10s poll interval. Without poll re-entrancy
    // protection, the next tick bumps replicaLoadSeq and the slow round's
    // bundled replica+overview commit is discarded; under sustained slow
    // responses every round is invalidated and the panel never updates.
    const originalFetch = globalThis.fetch;
    const originalWindow = (globalThis as { window?: unknown }).window;
    let intervalCb: (() => void) | null = null;
    (globalThis as { window: unknown }).window = {
      setInterval: (cb: () => void) => {
        intervalCb = cb;
        return 1;
      },
      clearInterval: () => undefined,
    };

    function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>(resolveFn => { resolve = resolveFn; });
      return { promise, resolve };
    }
    const overviewA = deferred<ClusterOverviewApiSnapshot>();
    const overviewB = deferred<ClusterOverviewApiSnapshot>();
    const replicaA: ReplicaPoolApiSnapshot = { ...makePrimarySnapshot(), recommendedTarget: 'RECOMMEND-A' };
    const replicaB: ReplicaPoolApiSnapshot = { ...makePrimarySnapshot(), recommendedTarget: 'RECOMMEND-B' };
    let replicaCalls = 0;
    let overviewCalls = 0;

    const goodOverview: ClusterOverviewApiSnapshot = {
      ok: true,
      coordinationMode: 'primary',
      sessions: { supported: true, total: 42, active: 9, closed: 33, quarantined: 0, truncated: false },
      schedules: {
        supported: true,
        liveFenceClaims: 1,
        settledRetainedClaims: 0,
        reclaimableClaims: 0,
        gcEligibleClaims: 0,
        quarantined: 0,
        recentClaims: [],
        truncated: false,
      },
    };

    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/replicas')) {
        replicaCalls += 1;
        return { ok: true, json: async () => (replicaCalls === 1 ? replicaA : replicaB) };
      }
      if (target.includes('/api/cluster/overview')) {
        overviewCalls += 1;
        return {
          ok: true,
          json: async () => (overviewCalls === 1 ? await overviewA.promise : await overviewB.promise),
        };
      }
      if (target.includes('/api/resources/current') || target.includes('/api/resources/history')) {
        return { ok: true, json: async () => ({ supported: true, bots: [], sessions: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(MonitoringPage, {
          initialCurrent: { supported: true, bots: [], sessions: [] },
          initialHistory: { supported: true, bots: [], sessions: [] },
          poll: true,
        }));
        // Let the mount poll fetch replicas and enter the slow overview wait.
        await new Promise(resolve => setTimeout(resolve, 20));
      });
      expect(replicaCalls).toBe(1);
      expect(overviewCalls).toBe(1);
      expect(intervalCb).not.toBeNull();

      // The 10s interval fires while round A's overview is still pending.
      await act(async () => {
        intervalCb?.();
        await new Promise(resolve => setTimeout(resolve, 20));
      });

      // Resolve round A's slow overview successfully.
      await act(async () => {
        overviewA.resolve(goodOverview);
        await new Promise(resolve => setTimeout(resolve, 20));
      });

      const text = textContent(renderer.root);
      // Round A's replica snapshot and overview must survive the overlapping tick.
      expect(text).toContain('RECOMMEND-A');
      expect(text).toContain('9/42');
      // The re-entrancy guard must skip the overlapping tick entirely.
      expect(replicaCalls).toBe(1);
      expect(overviewCalls).toBe(1);

      // Release the second deferred (only awaited on the unguarded path).
      overviewB.resolve(goodOverview);
      await act(async () => {
        renderer.unmount();
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = originalWindow;
      }
    }
  });

  it('renders durable coordination queue backlog, ambiguous ops, and expired claim pills when supported', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: makePrimarySnapshot(),
        overview: {
          ok: true,
          coordinationMode: 'primary',
          sessions: { supported: true, total: 5, active: 2, closed: 3, quarantined: 0, truncated: false },
          schedules: {
            supported: true,
            liveFenceClaims: 1,
            settledRetainedClaims: 0,
            reclaimableClaims: 0,
            gcEligibleClaims: 0,
            quarantined: 0,
            recentClaims: [],
            truncated: false,
          },
          queues: {
            supported: true,
            alertLevel: 'warning',
            inbox: { queued: 3, claimed: 2, expiredClaims: 1, completed: 40, oldestQueuedAgeMs: 12_000 },
            outbox: { pending: 2, reserved: 1, attempting: 1, ambiguous: 2, delivered: 50 },
            controlOperations: { pending: 0, attempting: 0, ambiguous: 1, completed: 9 },
          },
        },
        canMutate: false,
      }));
    });
    const backlogPill = renderer.root.findByProps({ 'data-cluster-queues-backlog': '' });
    expect(textContent(backlogPill)).toContain('5 / 4');
    const ambiguousPill = renderer.root.findByProps({ 'data-cluster-queues-ambiguous': '' });
    expect(textContent(ambiguousPill)).toContain('3');
    const expiredPill = renderer.root.findByProps({ 'data-cluster-queues-expired-claims': '' });
    expect(textContent(expiredPill)).toContain('1');
    act(() => {
      renderer.unmount();
    });
  });

  it('includes lease-expired outbox attempts/reservations in the ambiguous and expired pills', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ReplicaPoolPanel, {
        snapshot: makePrimarySnapshot(),
        overview: {
          ok: true,
          coordinationMode: 'primary',
          sessions: { supported: true, total: 5, active: 2, closed: 3, quarantined: 0, truncated: false },
          schedules: {
            supported: true,
            liveFenceClaims: 1,
            settledRetainedClaims: 0,
            reclaimableClaims: 0,
            gcEligibleClaims: 0,
            quarantined: 0,
            recentClaims: [],
            truncated: false,
          },
          queues: {
            supported: true,
            alertLevel: 'critical',
            inbox: { queued: 1, claimed: 0, expiredClaims: 2, completed: 4 },
            outbox: {
              pending: 0, reserved: 0, attempting: 0, ambiguous: 1, delivered: 9,
              expiredReserved: 3, expiredAttempting: 4,
            },
            controlOperations: { pending: 0, attempting: 0, ambiguous: 0, completed: 1 },
          },
        },
        canMutate: false,
      }));
    });
    // ambiguous = outbox.ambiguous(1) + expiredAttempting(4) + control.ambiguous(0) = 5
    const ambiguousPill = renderer.root.findByProps({ 'data-cluster-queues-ambiguous': '' });
    expect(textContent(ambiguousPill)).toContain('5');
    // expired claims = inbox.expiredClaims(2) + outbox.expiredReserved(3) = 5
    const expiredPill = renderer.root.findByProps({ 'data-cluster-queues-expired-claims': '' });
    expect(textContent(expiredPill)).toContain('5');
    act(() => {
      renderer.unmount();
    });
  });
});
