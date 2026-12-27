import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { CognitionOverviewApiSnapshot } from '../src/core/cognition/types.js';
import { createDashboardTranslator, ensureDashboardLocales } from '../src/dashboard/web/i18n.js';
import type { ResourceCurrent, ResourceHistory } from '../src/dashboard/web/monitoring-diagnostics.js';
import { MonitoringPage } from '../src/dashboard/web/monitoring-page.js';
import {
  ReplicaPoolPanel,
  type ClusterOverviewApiSnapshot,
  type ReplicaPoolApiSnapshot,
} from '../src/dashboard/web/replica-pool-panel.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function textContent(node: ReactTestInstance): string {
  return node.children
    .map(child => {
      if (typeof child === 'string' || typeof child === 'number') return String(child);
      return textContent(child as ReactTestInstance);
    })
    .join('');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCurrent(overrides: Partial<ResourceCurrent> = {}): ResourceCurrent {
  return {
    supported: true,
    cpuReady: true,
    sampledAt: 1_760_000_000_000,
    host: { cpuPct: 42.5, memUsedPct: 68.3, load1: 2.34 },
    botmux: { cpuPct: 18.2, rssBytes: 512 * 1024 * 1024 },
    bots: [
      {
        larkAppId: 'cli_a1b2c3d4e5f6',
        botName: 'OpsAlpha',
        daemonStatus: 'online',
        runtime: { daemonStatus: 'online', sessions: { total: 1, working: 1, starting: 0, waiting: 0 } },
        total: { cpuPct: 12.1, rssBytes: 220 * 1024 * 1024 },
      },
    ],
    sessions: [
      {
        sessionId: 'sess-alpha',
        larkAppId: 'cli_a1b2c3d4e5f6',
        botName: 'OpsAlpha',
        title: 'Build Check',
        status: 'working',
        tracked: true,
        rankReasons: ['cpu'],
        confidence: 'marker',
        current: {
          cpuPct: 35.4,
          cpu1mPct: 35.4,
          rssBytes: 256 * 1024 * 1024,
          rssGrowth5mBytes: 16 * 1024 * 1024,
        },
      },
    ],
    runtime: {
      sampleHealth: { status: 'fresh', sampledAt: 1_760_000_000_000, ageMs: 3_000 },
      daemons: { total: 1, online: 1, offline: 0 },
      sessions: { total: 1, working: 1, starting: 0, waiting: 0, idle: 0, unknown: 0, unattributed: 0 },
    },
    rankings: { tracked: ['sess-alpha'] },
    ...overrides,
  };
}

function makeHistory(overrides: Partial<ResourceHistory> = {}): ResourceHistory {
  return {
    supported: true,
    host: {
      timestamps: [1_759_996_400_000, 1_760_000_000_000],
      cpuPct: [20.0, 42.5],
      memUsedPct: [60.0, 68.3],
    },
    botmux: {
      timestamps: [1_759_996_400_000, 1_760_000_000_000],
      cpuPct: [10.0, 18.2],
      rssBytes: [256 * 1024 * 1024, 512 * 1024 * 1024],
    },
    bots: [],
    sessions: [],
    ...overrides,
  };
}

function makeReplicas(overrides: Partial<ReplicaPoolApiSnapshot> = {}): ReplicaPoolApiSnapshot {
  return {
    ok: true,
    coordinationMode: 'primary',
    localReplicaId: 'pod-1',
    observedAt: 10_000,
    recommendedTarget: 'pod-2',
    summary: {
      total: 2,
      online: 2,
      serving: 2,
      draining: 0,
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
        activeSessions: 3,
        activeTurns: 1,
        maxSessions: 10,
        bots: [],
      },
    ],
    ...overrides,
  };
}

function makeOverview(active = 9, total = 42): ClusterOverviewApiSnapshot {
  return {
    ok: true,
    coordinationMode: 'primary',
    localReplicaId: 'pod-1',
    observedAt: 10_000,
    sessions: { supported: true, total, active, closed: total - active, quarantined: 0, truncated: false },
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
}

function makeCognition(): CognitionOverviewApiSnapshot {
  return {
    ok: true,
    observedAt: 1_760_000_000_000,
    plugins: [
      {
        pluginId: 'cognition-alpha',
        displayName: 'Alpha Cognition',
        health: {
          schemaVersion: 1,
          observedAt: 1_760_000_000_000,
          trustLevel: 'L2',
          openLoops: {
            totalActive: 2,
            byStatus: { watching: 1, nudged: 1, waiting_human: 0, escalated: 0 },
            overdueCount: 0,
            topItems: [],
          },
          wikiHealth: {
            lintStatus: 'pass',
            lintErrorCount: 0,
            indexLines: 40,
            indexBytes: 4096,
            pendingInboxNotes: 0,
          },
          shadowMetrics: {
            windowDays: 7,
            precisionRate: 0.9,
            dailyBudgetUsed: 1,
            dailyBudgetLimit: 5,
          },
        },
      },
    ],
    degradedPlugins: [],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

beforeAll(async () => {
  await ensureDashboardLocales(['zh', 'en']);
});

describe('MonitoringPage polling lifecycle, auth clearing, and display hardening', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.useRealTimers();
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = originalDocument;
    }
    if (originalFetch === undefined) {
      delete (globalThis as Record<string, unknown>).fetch;
    } else {
      (globalThis as Record<string, unknown>).fetch = originalFetch;
    }
    (ui as { locale: string; translate: ReturnType<typeof createDashboardTranslator> }).locale = 'zh';
    (ui as { locale: string; translate: ReturnType<typeof createDashboardTranslator> }).translate = createDashboardTranslator('zh');
  });

  function installBrowserEnv() {
    const storageMap = new Map<string, string>();
    const intervalCallbacks = new Set<() => void>();
    let nextId = 1;
    const idToCb = new Map<number, () => void>();

    const fakeWindow = {
      localStorage: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storageMap.set(key, value);
        },
      },
      setInterval: (cb: () => void, ms?: number) => {
        if (vi.isFakeTimers()) {
          return globalThis.setInterval(cb, ms) as unknown as number;
        }
        const id = nextId++;
        intervalCallbacks.add(cb);
        idToCb.set(id, cb);
        return id;
      },
      clearInterval: (id: number) => {
        if (vi.isFakeTimers()) {
          globalThis.clearInterval(id as unknown as ReturnType<typeof setInterval>);
          return;
        }
        const cb = idToCb.get(id);
        if (cb) {
          intervalCallbacks.delete(cb);
          idToCb.delete(id);
        }
      },
    };

    const fakeDocument = {
      visibilityState: 'visible',
      documentElement: { lang: 'zh-CN' },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    (globalThis as Record<string, unknown>).window = fakeWindow;
    (globalThis as Record<string, unknown>).document = fakeDocument;

    return {
      tickInterval() {
        for (const cb of [...intervalCallbacks]) cb();
      },
    };
  }

  it.each([401, 403] as const)(
    'clears all sensitive snapshots and closes open detail modal when primary poll returns HTTP %i',
    async deniedStatus => {
      const env = installBrowserEnv();
      let phase: 'ok' | 'denied' = 'ok';

      globalThis.fetch = (async (url: string) => {
        const target = String(url);
        if (target.includes('/api/resources/current')) {
          return phase === 'ok'
            ? jsonResponse(makeCurrent(), 200)
            : jsonResponse({ error: 'unauthorized' }, deniedStatus);
        }
        if (target.includes('/api/resources/history')) {
          return phase === 'ok'
            ? jsonResponse(makeHistory(), 200)
            : jsonResponse({ error: 'unauthorized' }, deniedStatus);
        }
        if (target.includes('/api/replicas')) {
          return phase === 'ok'
            ? jsonResponse(makeReplicas(), 200)
            : jsonResponse({ error: 'unauthorized' }, deniedStatus);
        }
        if (target.includes('/api/cluster/overview')) {
          return phase === 'ok'
            ? jsonResponse(makeOverview(9, 42), 200)
            : jsonResponse({ error: 'unauthorized' }, deniedStatus);
        }
        if (target.includes('/api/cognition/overview')) {
          return phase === 'ok'
            ? jsonResponse(makeCognition(), 200)
            : jsonResponse({ error: 'unauthorized' }, deniedStatus);
        }
        return jsonResponse({}, 404);
      }) as typeof fetch;

      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
        await flushMicrotasks();
      });

      const beforeText = textContent(renderer.root);
      expect(beforeText).toContain('OpsAlpha');
      expect(beforeText).toContain('pod-1');
      expect(beforeText).toContain('9/42');
      expect(beforeText).toContain('Alpha Cognition');

      // Open the Host CPU detail modal before auth revocation.
      const hostCpuCard = renderer.root
        .findByProps({ className: 'panel resource-pressure' })
        .findAllByProps({ className: 'metric-card' })[0]!;
      act(() => {
        hostCpuCard.props.onClick({ target: null });
      });
      expect(renderer.root.findAllByProps({ className: 'resource-detail-modal-card' })).toHaveLength(1);

      // Next poll fails with 401/403 JSON error body.
      phase = 'denied';
      await act(async () => {
        env.tickInterval();
        await flushMicrotasks();
      });

      const afterText = textContent(renderer.root);
      expect(afterText).not.toContain('OpsAlpha');
      expect(afterText).not.toContain('pod-1');
      expect(afterText).not.toContain('9/42');
      expect(afterText).not.toContain('Alpha Cognition');
      expect(renderer.root.findAllByProps({ className: 'resource-detail-modal-card' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ className: 'panel resource-pressure' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ className: 'panel resource-unavailable' })).toHaveLength(0);

      act(() => renderer.unmount());
    },
  );

  it('clears replicas and cluster overview when replica/overview endpoints return 401/403 while primary stays 200', async () => {
    const env = installBrowserEnv();
    let pollRound = 0;

    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/resources/current')) {
        pollRound += 1;
        return jsonResponse(makeCurrent(), 200);
      }
      if (target.includes('/api/resources/history')) {
        return jsonResponse(makeHistory(), 200);
      }
      if (target.includes('/api/replicas')) {
        if (pollRound <= 2) return jsonResponse(makeReplicas(), 200);
        return jsonResponse({ error: 'unauthorized' }, 401);
      }
      if (target.includes('/api/cluster/overview')) {
        if (pollRound === 1) return jsonResponse(makeOverview(9, 42), 200);
        return jsonResponse({ error: 'forbidden' }, 403);
      }
      if (target.includes('/api/cognition/overview')) {
        return jsonResponse({ ok: false }, 404);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('pod-1');
    expect(textContent(renderer.root)).toContain('9/42');

    // Round 2: cluster overview returns 403 -> stale overview must be cleared immediately.
    await act(async () => {
      env.tickInterval();
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('pod-1');
    expect(textContent(renderer.root)).not.toContain('9/42');

    // Round 3: replicas returns 401 -> replica pool panel must be cleared.
    await act(async () => {
      env.tickInterval();
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).not.toContain('pod-1');
    expect(textContent(renderer.root)).toContain('OpsAlpha');

    act(() => renderer.unmount());
  });

  it('preserves last-good snapshot on transient 500 JSON and 502 HTML errors instead of showing unsupported', async () => {
    const env = installBrowserEnv();
    let round = 0;

    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/resources/current')) {
        round += 1;
        if (round === 1) return jsonResponse(makeCurrent(), 200);
        if (round === 2) return jsonResponse({ error: 'internal_error' }, 500);
        return {
          ok: false,
          status: 502,
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        } as unknown as Response;
      }
      if (target.includes('/api/resources/history')) {
        if (round === 1) return jsonResponse(makeHistory(), 200);
        return jsonResponse({ error: 'bad_gateway' }, 502);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('OpsAlpha');
    expect(textContent(renderer.root)).toContain('42.5%');

    // Round 2: HTTP 500 JSON error must neither inject error JSON nor flip to unsupported.
    await act(async () => {
      env.tickInterval();
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('OpsAlpha');
    expect(textContent(renderer.root)).toContain('42.5%');
    expect(renderer.root.findAllByProps({ className: 'panel resource-unavailable' })).toHaveLength(0);

    // Round 3: HTTP 502 non-JSON HTML error preserves last-good snapshot.
    await act(async () => {
      env.tickInterval();
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('OpsAlpha');
    expect(textContent(renderer.root)).toContain('42.5%');
    expect(renderer.root.findAllByProps({ className: 'panel resource-unavailable' })).toHaveLength(0);

    act(() => renderer.unmount());
  });

  it('falls back to unavailable placeholder when initial load fails with HTTP 502 error', async () => {
    installBrowserEnv();

    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/resources/current') || target.includes('/api/resources/history')) {
        return {
          ok: false,
          status: 502,
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        } as unknown as Response;
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
      await flushMicrotasks();
    });
    expect(renderer.root.findAllByProps({ className: 'panel resource-unavailable' })).toHaveLength(1);

    act(() => renderer.unmount());
  });

  it('closes an open ResourceDetailModal when a subsequent poll reports supported: false', async () => {
    const env = installBrowserEnv();
    let round = 0;

    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/resources/current')) {
        round += 1;
        return jsonResponse(
          round === 1 ? makeCurrent() : { supported: false, reason: 'procfs_unavailable', bots: [], sessions: [] },
          200,
        );
      }
      if (target.includes('/api/resources/history')) {
        return jsonResponse(round === 1 ? makeHistory() : { supported: false, bots: [], sessions: [] }, 200);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
      await flushMicrotasks();
    });

    const hostCpuCard = renderer.root
      .findByProps({ className: 'panel resource-pressure' })
      .findAllByProps({ className: 'metric-card' })[0]!;
    act(() => {
      hostCpuCard.props.onClick({ target: null });
    });
    expect(renderer.root.findAllByProps({ className: 'resource-detail-modal-card' })).toHaveLength(1);

    await act(async () => {
      env.tickInterval();
      await flushMicrotasks();
    });
    expect(renderer.root.findAllByProps({ className: 'resource-detail-modal-card' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: 'panel resource-unavailable' })).toHaveLength(1);

    act(() => renderer.unmount());
  });

  it('aborts all in-flight poll, cognition, and onMutated fetches on unmount without post-unmount state updates', async () => {
    installBrowserEnv();
    const pendingCurrent = deferred<Response>();
    const pendingHistory = deferred<Response>();
    const pendingPollReplicas = deferred<Response>();
    const pendingCognition = deferred<Response>();
    const pendingMutationReplicas = deferred<Response>();

    const capturedSignals: Record<string, AbortSignal | undefined> = {};
    let replicaCalls = 0;

    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/resources/current')) {
        capturedSignals.current = init?.signal ?? undefined;
        return pendingCurrent.promise;
      }
      if (target.includes('/api/resources/history')) {
        capturedSignals.history = init?.signal ?? undefined;
        return pendingHistory.promise;
      }
      if (target.includes('/api/cognition/overview')) {
        capturedSignals.cognition = init?.signal ?? undefined;
        return pendingCognition.promise;
      }
      if (target.includes('/api/replicas')) {
        replicaCalls += 1;
        if (replicaCalls === 1) {
          capturedSignals.pollReplicas = init?.signal ?? undefined;
          return pendingPollReplicas.promise;
        }
        capturedSignals.mutationReplicas = init?.signal ?? undefined;
        return pendingMutationReplicas.promise;
      }
      return Promise.resolve(jsonResponse({}, 404));
    }) as typeof fetch;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(MonitoringPage, {
            initialCurrent: makeCurrent(),
            initialHistory: makeHistory(),
            initialReplicas: makeReplicas(),
            poll: true,
          }),
        );
        await flushMicrotasks(2);
      });

      // Also start an in-flight onMutated refresh before unmounting.
      const panel = renderer.root.findByType(ReplicaPoolPanel);
      let mutationPromise!: Promise<void>;
      act(() => {
        mutationPromise = (panel.props.onMutated as () => Promise<void>)();
      });

      expect(capturedSignals.current?.aborted).toBe(false);
      expect(capturedSignals.history?.aborted).toBe(false);
      expect(capturedSignals.pollReplicas?.aborted).toBe(false);
      expect(capturedSignals.cognition?.aborted).toBe(false);
      expect(capturedSignals.mutationReplicas?.aborted).toBe(false);

      act(() => {
        renderer.unmount();
      });

      // Every in-flight fetch across all three domains must be aborted immediately on unmount.
      expect(capturedSignals.current?.aborted).toBe(true);
      expect(capturedSignals.history?.aborted).toBe(true);
      expect(capturedSignals.pollReplicas?.aborted).toBe(true);
      expect(capturedSignals.cognition?.aborted).toBe(true);
      expect(capturedSignals.mutationReplicas?.aborted).toBe(true);

      // Resolving the underlying deferred promises after unmount must not warn or throw.
      await act(async () => {
        pendingCurrent.resolve(jsonResponse(makeCurrent(), 200));
        pendingHistory.resolve(jsonResponse(makeHistory(), 200));
        pendingPollReplicas.resolve(jsonResponse(makeReplicas(), 200));
        pendingCognition.resolve(jsonResponse(makeCognition(), 200));
        pendingMutationReplicas.resolve(jsonResponse(makeReplicas(), 200));
        await mutationPromise;
        await flushMicrotasks();
      });

      const unmountErrors = errorSpy.mock.calls
        .map(args => args.map(String).join(' '))
        .filter(msg => !msg.includes('react-test-renderer is deprecated'));
      expect(unmountErrors).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('aborts hanging poll and cognition requests on timeout, releases in-flight locks, and self-heals next tick', async () => {
    vi.useFakeTimers();
    installBrowserEnv();

    let currentCalls = 0;
    let cognitionCalls = 0;
    let firstCurrentSignal: AbortSignal | undefined;
    let firstCognitionSignal: AbortSignal | undefined;

    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/resources/current')) {
        currentCalls += 1;
        if (currentCalls === 1) {
          firstCurrentSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(
          jsonResponse(
            makeCurrent({
              bots: [{ larkAppId: 'cli_recovered', botName: 'RecoveredBot', daemonStatus: 'online' }],
            }),
            200,
          ),
        );
      }
      if (target.includes('/api/resources/history')) {
        return Promise.resolve(jsonResponse(makeHistory(), 200));
      }
      if (target.includes('/api/replicas')) {
        return Promise.resolve(jsonResponse({ coordinationMode: 'disabled', replicas: [] }, 200));
      }
      if (target.includes('/api/cognition/overview')) {
        cognitionCalls += 1;
        if (cognitionCalls === 1) {
          firstCognitionSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(jsonResponse(makeCognition(), 200));
      }
      return Promise.resolve(jsonResponse({}, 404));
    }) as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(MonitoringPage, {
          initialCurrent: makeCurrent(),
          initialHistory: makeHistory(),
          poll: true,
        }),
      );
      await flushMicrotasks();
    });

    expect(currentCalls).toBe(1);
    expect(cognitionCalls).toBe(1);
    expect(firstCurrentSignal?.aborted).toBe(false);
    expect(firstCognitionSignal?.aborted).toBe(false);
    expect(renderer.root.findByProps({ className: 'ui-refresh-button is-loading' }).props.disabled).toBe(true);

    // Advance past the 15s request timeout: hanging fetches abort and locks release.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
    });
    expect(firstCurrentSignal?.aborted).toBe(true);
    expect(firstCognitionSignal?.aborted).toBe(true);
    expect(renderer.root.findByProps({ className: 'ui-refresh-button' }).props.disabled).toBe(false);
    // Last-good initial snapshot is still intact after timeout error.
    expect(textContent(renderer.root)).toContain('OpsAlpha');

    // Next 15s poll tick succeeds and updates both main monitoring and cognition panels.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
    });
    expect(currentCalls).toBe(2);
    expect(cognitionCalls).toBe(2);
    expect(textContent(renderer.root)).toContain('RecoveredBot');
    expect(textContent(renderer.root)).toContain('Alpha Cognition');

    act(() => renderer.unmount());
  });

  it('aborts prior in-flight onMutated requests and clears overview on 401/403 or mode switch', async () => {
    installBrowserEnv();
    const slowFirstMutation = deferred<Response>();
    let firstMutationSignal: AbortSignal | undefined;
    let mutationReplicaCalls = 0;
    let overviewMode: 'ok' | 'forbidden' | 'recovered' = 'ok';

    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/replicas')) {
        mutationReplicaCalls += 1;
        if (mutationReplicaCalls === 1) {
          firstMutationSignal = init?.signal ?? undefined;
          return slowFirstMutation.promise;
        }
        if (mutationReplicaCalls === 2) {
          return Promise.resolve(jsonResponse(makeReplicas({ recommendedTarget: 'FRESH-TARGET' }), 200));
        }
        if (mutationReplicaCalls === 3) {
          return Promise.resolve(jsonResponse(makeReplicas({ recommendedTarget: 'AUTH-LOST-OVERVIEW' }), 200));
        }
        return Promise.resolve(
          jsonResponse(makeReplicas({ coordinationMode: 'disabled', replicas: [] }), 200),
        );
      }
      if (target.includes('/api/cluster/overview')) {
        if (overviewMode === 'forbidden') return Promise.resolve(jsonResponse({ error: 'forbidden' }, 403));
        if (overviewMode === 'recovered') return Promise.resolve(jsonResponse(makeOverview(12, 50), 200));
        return Promise.resolve(jsonResponse(makeOverview(9, 42), 200));
      }
      return Promise.resolve(jsonResponse({}, 404));
    }) as typeof fetch;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(MonitoringPage, {
          initialCurrent: makeCurrent(),
          initialHistory: makeHistory(),
          initialReplicas: makeReplicas({ recommendedTarget: 'INITIAL-TARGET' }),
          initialClusterOverview: makeOverview(9, 42),
          poll: false,
        }),
      );
    });

    const panel = () => renderer.root.findByType(ReplicaPoolPanel);

    // Fire two rapid onMutated refreshes: #2 must abort #1 and win.
    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    await act(async () => {
      firstPromise = (panel().props.onMutated as () => Promise<void>)();
      secondPromise = (panel().props.onMutated as () => Promise<void>)();
      await secondPromise;
      await flushMicrotasks();
    });
    expect(firstMutationSignal?.aborted).toBe(true);
    expect(textContent(renderer.root)).toContain('FRESH-TARGET');

    // Even if #1 resolves later, its stale payload cannot overwrite #2.
    await act(async () => {
      slowFirstMutation.resolve(jsonResponse(makeReplicas({ recommendedTarget: 'STALE-TARGET' }), 200));
      await firstPromise;
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('FRESH-TARGET');
    expect(textContent(renderer.root)).not.toContain('STALE-TARGET');

    // Primary replicas + 403 cluster overview clears stale clusterOverview (9/42).
    overviewMode = 'forbidden';
    await act(async () => {
      await (panel().props.onMutated as () => Promise<void>)();
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).toContain('AUTH-LOST-OVERVIEW');
    expect(textContent(renderer.root)).not.toContain('9/42');

    // Leaving primary mode hides replica panel and clears overview.
    await act(async () => {
      await (panel().props.onMutated as () => Promise<void>)();
      await flushMicrotasks();
    });
    expect(textContent(renderer.root)).not.toContain('AUTH-LOST-OVERVIEW');

    act(() => renderer.unmount());
  });

  it('safely formats invalid Lark timestamps and masks raw larkAppId when botName is empty or whitespace', () => {
    installBrowserEnv();
    const current = makeCurrent({
      larkConnections: [
        {
          larkAppId: 'cli_a1b2c3d4e5f6',
          botName: '',
          larkConnection: {
            state: 'reconnecting',
            since: Number.NaN,
            attempts: 3,
            lastInboundAt: Number.POSITIVE_INFINITY,
          },
        },
        {
          larkAppId: 'cli_1234',
          botName: '   ',
          larkConnection: {
            state: 'failed',
            since: 9e15,
            attempts: 5,
            lastInboundAt: -9e15,
          },
        },
        {
          larkAppId: 'cli_998877665544',
          botName: 'NamedBot',
          larkConnection: {
            state: 'connected',
            since: 1_760_000_000_000,
            attempts: 1,
            lastInboundAt: 1_760_000_005_000,
          },
        },
      ],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(MonitoringPage, {
          initialCurrent: current,
          initialHistory: makeHistory(),
          poll: false,
        }),
      );
    });

    const rows = renderer.root.findByType('tbody').findAllByType('tr');
    expect(rows).toHaveLength(3);

    // Row 0: empty botName -> masked long appId, NaN/Infinity timestamps -> '—'.
    const row0Header = textContent(rows[0]!.findByType('th'));
    const row0Cells = rows[0]!.findAllByType('td').map(textContent);
    expect(row0Header).toBe('cli_…e5f6');
    expect(row0Header).not.toContain('cli_a1b2c3d4e5f6');
    expect(row0Cells).toEqual(['reconnecting', '—', '3', '—']);

    // Row 1: whitespace botName -> short appId fully masked, out-of-range timestamps -> '—'.
    const row1Header = textContent(rows[1]!.findByType('th'));
    const row1Cells = rows[1]!.findAllByType('td').map(textContent);
    expect(row1Header).toBe('***');
    expect(row1Header).not.toContain('cli_1234');
    expect(row1Cells).toEqual(['failed', '—', '5', '—']);

    // Row 2: named bot keeps botName verbatim and formats valid timestamps.
    const row2Header = textContent(rows[2]!.findByType('th'));
    const row2Cells = rows[2]!.findAllByType('td').map(textContent);
    expect(row2Header).toBe('NamedBot');
    expect(row2Cells[1]).not.toBe('—');
    expect(row2Cells[3]).not.toBe('—');

    act(() => renderer.unmount());
  });

  it('handles partial botmuxBreakdown, NaN load1, NaN session metrics, and 100k-point Sparkline without throwing', () => {
    installBrowserEnv();
    const pointCount = 100_000;
    const largeCpu = new Array<number>(pointCount);
    const largeTs = new Array<number>(pointCount);
    for (let i = 0; i < pointCount; i += 1) {
      largeCpu[i] = (i % 100) + 0.5;
      largeTs[i] = 1_759_900_000_000 + i * 1_000;
    }

    const current = makeCurrent({
      host: { cpuPct: 12.5, memUsedPct: 40, load1: Number.NaN },
      botmuxBreakdown: {
        daemon: { rssBytes: 128 * 1024 * 1024 },
      } as unknown as ResourceCurrent['botmuxBreakdown'],
      sessions: [
        {
          sessionId: 'sess-nan-b',
          larkAppId: 'cli_a',
          botName: 'OpsAlpha',
          title: 'NaN Session B',
          status: 'idle',
          current: { cpu1mPct: Number.NaN, cpuPct: Number.NaN, rssBytes: Number.NaN, rssGrowth5mBytes: Number.NaN },
        },
        {
          sessionId: 'sess-valid',
          larkAppId: 'cli_a',
          botName: 'OpsAlpha',
          title: 'Valid Session',
          status: 'working',
          current: { cpu1mPct: 15.2, rssBytes: 64 * 1024 * 1024, rssGrowth5mBytes: 0 },
        },
        {
          sessionId: 'sess-nan-a',
          larkAppId: 'cli_a',
          botName: 'OpsAlpha',
          title: 'NaN Session A',
          status: 'idle',
          current: { cpu1mPct: Number.NaN, rssBytes: Number.NaN },
        },
      ],
    });

    const history = makeHistory({
      host: {
        timestamps: largeTs,
        cpuPct: largeCpu,
        memUsedPct: [40, 42],
      },
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(MonitoringPage, {
          initialCurrent: current,
          initialHistory: history,
          poll: false,
        }),
      );
    });

    const fullText = textContent(renderer.root);
    expect(fullText).toContain('load -');
    expect(fullText).not.toContain('load NaN');
    expect(fullText).toContain('128 MiB');

    // Open Botmux RSS detail modal with partial botmuxBreakdown -> must not throw TypeError.
    const botmuxCard = renderer.root
      .findByProps({ className: 'panel resource-pressure' })
      .findAllByProps({ className: 'metric-card' })[2]!;
    act(() => {
      botmuxCard.props.onClick({ target: null });
    });
    expect(renderer.root.findAllByProps({ className: 'resource-detail-modal-card' })).toHaveLength(1);

    // Valid numeric session sorts first; NaN sessions sort deterministically by sessionId.
    const sessionRows = renderer.root.findAll(
      node =>
        node.type === 'li'
        && typeof node.props.className === 'string'
        && node.props.className.includes('resource-session-item'),
    );
    expect(sessionRows.map(row => textContent(row.findByType('strong')))).toEqual([
      'Valid Session',
      'NaN Session A',
      'NaN Session B',
    ]);

    // 100k-point Sparkline rendered cleanly with polyline & dot.
    const trendGrid = renderer.root.findAllByProps({ className: 'resource-trend-grid' })[0]!;
    const firstChart = trendGrid.findAllByProps({ className: 'resource-chart' })[0]!;
    expect(firstChart.findAllByType('polyline')).toHaveLength(1);
    expect(firstChart.findAllByProps({ className: 'resource-spark-dot' })).toHaveLength(1);

    act(() => renderer.unmount());
  });
});
