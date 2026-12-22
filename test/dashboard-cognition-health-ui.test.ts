import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import type { CognitionOverviewApiSnapshot } from '../src/core/cognition/types.js';
import { CognitionHealthPanel } from '../src/dashboard/web/cognition-health-panel.js';
import { MonitoringPage } from '../src/dashboard/web/monitoring-page.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function textContent(node: ReactTestInstance): string {
  return node.children.map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    return textContent(child as ReactTestInstance);
  }).join('');
}

function makeSnapshot(overrides: Partial<CognitionOverviewApiSnapshot> = {}): CognitionOverviewApiSnapshot {
  return {
    ok: true,
    observedAt: 1_734_400_123_000,
    plugins: [
      {
        pluginId: 'cognition-alpha',
        displayName: 'Alpha Cognition',
        health: {
          schemaVersion: 1,
          observedAt: 1_734_400_120_000,
          trustLevel: 'L2',
          openLoops: {
            totalActive: 6,
            byStatus: {
              watching: 2,
              nudged: 1,
              waiting_human: 2,
              escalated: 1,
            },
            overdueCount: 2,
            topItems: [
              {
                loopId: 'loop-42',
                kind: 'commitment',
                title: 'Confirm Q4 launch checklist',
                status: 'escalated',
                dueAt: '2026-12-18T12:00:00Z',
              },
            ],
          },
          wikiHealth: {
            lintStatus: 'pass',
            lintErrorCount: 0,
            indexLines: 148,
            indexBytes: 12_288,
            pendingInboxNotes: 4,
            lastCompiledAt: '2026-12-17T06:00:00Z',
            revision: '7c8d9e0',
          },
          shadowMetrics: {
            windowDays: 14,
            precisionRate: 0.925,
            quietDayFalseNudges: 1,
            dailyBudgetUsed: 3,
            dailyBudgetLimit: 5,
          },
          presence: {
            mode: 'focus',
            deferringNudges: true,
            deferredCount: 3,
            updatedAt: '2026-12-17T06:45:00Z',
          },
          observationStream: {
            eventsIngested: 320,
            eventsDeduplicated: 41,
            droppedReported: 2,
            lastDeliveryAt: '2026-12-17T06:49:00Z',
          },
        },
      },
    ],
    degradedPlugins: [],
    ...overrides,
  };
}

function setLocaleWithoutDom(locale: 'zh' | 'en'): void {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { window: unknown }).window = {
    localStorage: { setItem: () => undefined, getItem: () => null },
  };
  (globalThis as { document: unknown }).document = {
    documentElement: { lang: '' },
  };
  try {
    ui.setLocale(locale);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document: unknown }).document = originalDocument;
    }
  }
}

describe('dashboard cognition health panel UI', () => {
  afterEach(() => {
    act(() => {
      setLocaleWithoutDom('zh');
    });
  });

  it('stays hidden when snapshot is null or contains zero plugins and zero degraded plugins', () => {
    let rNull!: TestRenderer.ReactTestRenderer;
    act(() => {
      rNull = TestRenderer.create(React.createElement(CognitionHealthPanel, { snapshot: null }));
    });
    expect(rNull.toJSON()).toBeNull();
    act(() => {
      rNull.unmount();
    });

    let rEmpty!: TestRenderer.ReactTestRenderer;
    act(() => {
      rEmpty = TestRenderer.create(React.createElement(CognitionHealthPanel, {
        snapshot: { ok: true, observedAt: 1_000, plugins: [], degradedPlugins: [] },
      }));
    });
    expect(rEmpty.toJSON()).toBeNull();
    act(() => {
      rEmpty.unmount();
    });
  });

  it('renders read-only trust level, open loops, wiki health, shadow/budget, presence, and observation metrics without write controls', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CognitionHealthPanel, {
        snapshot: makeSnapshot(),
      }));
    });

    const text = textContent(renderer.root);
    expect(text).toContain('Alpha Cognition');
    expect(text).toContain('cognition-alpha');
    expect(text).toContain('L2');
    expect(text).toContain('Confirm Q4 launch checklist');
    expect(text).toContain('loop-42');
    expect(text).toContain('148');
    expect(text).toContain('12.0 KiB');
    expect(text).toContain('7c8d9e0');
    expect(text).toContain('92.5%');
    expect(text).toContain('3/5');
    expect(text).toContain('320');
    expect(text).toContain('41');
    expect(text).toContain('/api/cognition/overview');
    // No untranslated i18n keys leaked.
    expect(text).not.toContain('monitoring.cognition.');

    // Strict read-only invariant: zero mutation buttons or forms.
    expect(renderer.root.findAll(n => n.type === 'button')).toHaveLength(0);
    expect(renderer.root.findAll(n => n.type === 'form')).toHaveLength(0);

    // Data hooks exist for trust, presence, deferring, open loops, wiki, shadow, and observation stream.
    expect(renderer.root.findAllByProps({ 'data-cognition-trust': 'L2' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-presence': 'focus' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-deferring': '' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-open-loops': '' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-wiki-health': '' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-shadow-metrics': '' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-observation-stream': '' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-cognition-top-loops': '' })).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('renders degraded plugin warning banner and switches cleanly between Chinese and English locales', () => {
    const degradedSnapshot = makeSnapshot({
      degradedPlugins: [
        { pluginId: 'cognition-beta', displayName: 'Beta Brain', error: 'cognition_telemetry_timeout' },
      ],
    });

    setLocaleWithoutDom('zh');
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CognitionHealthPanel, {
        snapshot: degradedSnapshot,
      }));
    });
    const zhText = textContent(renderer.root);
    const banner = renderer.root.findByProps({ 'data-cognition-degraded': '' });
    expect(textContent(banner)).toContain('Beta Brain (cognition_telemetry_timeout)');
    expect(zhText).not.toContain('monitoring.cognition.');

    act(() => {
      setLocaleWithoutDom('en');
    });
    const enText = textContent(renderer.root);
    expect(enText).not.toBe(zhText);
    expect(enText).toContain('Beta Brain (cognition_telemetry_timeout)');
    expect(enText).not.toContain('monitoring.cognition.');

    act(() => {
      renderer.unmount();
    });
  });

  it('renders degraded-only snapshots with 0/N summary and handles optional/zero fields cleanly', () => {
    let degradedOnly!: TestRenderer.ReactTestRenderer;
    act(() => {
      degradedOnly = TestRenderer.create(React.createElement(CognitionHealthPanel, {
        snapshot: {
          ok: true,
          observedAt: 1_734_400_500_000,
          plugins: [],
          degradedPlugins: [
            { pluginId: 'cognition-offline', displayName: 'Offline Brain', error: 'cognition_telemetry_service_unavailable' },
          ],
        },
      }));
    });
    expect(degradedOnly.toJSON()).not.toBeNull();
    const degradedText = textContent(degradedOnly.root);
    expect(degradedText).toContain('0/1');
    expect(degradedText).toContain('Offline Brain (cognition_telemetry_service_unavailable)');
    expect(degradedOnly.root.findAll(n => n.props?.['data-cognition-plugin'] !== undefined)).toHaveLength(0);
    expect(degradedOnly.root.findAllByProps({ 'data-cognition-degraded': '' })).toHaveLength(1);
    act(() => {
      degradedOnly.unmount();
    });

    // Optional presence / observationStream / precisionRate omitted vs zero-valued boundaries.
    let minimalRenderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      minimalRenderer = TestRenderer.create(React.createElement(CognitionHealthPanel, {
        snapshot: {
          ok: true,
          observedAt: 1_734_400_600_000,
          plugins: [
            {
              pluginId: 'cognition-minimal',
              health: {
                schemaVersion: 1,
                observedAt: 1_734_400_600_000,
                trustLevel: 'L0',
                openLoops: {
                  totalActive: 0,
                  byStatus: { watching: 0, nudged: 0, waiting_human: 0, escalated: 0 },
                  overdueCount: 0,
                  topItems: [],
                },
                wikiHealth: {
                  lintStatus: 'unknown',
                  lintErrorCount: 0,
                  indexLines: 0,
                  indexBytes: 0,
                  pendingInboxNotes: 0,
                },
                shadowMetrics: {
                  windowDays: 7,
                  dailyBudgetUsed: 0,
                  dailyBudgetLimit: 5,
                },
              },
            },
            {
              pluginId: 'cognition-zero-precision',
              health: {
                schemaVersion: 1,
                observedAt: 1_734_400_600_000,
                trustLevel: 'L1',
                openLoops: {
                  totalActive: 1,
                  byStatus: { watching: 1, nudged: 0, waiting_human: 0, escalated: 0 },
                  overdueCount: 0,
                  topItems: [],
                },
                wikiHealth: {
                  lintStatus: 'fail',
                  lintErrorCount: 2,
                  indexLines: 10,
                  indexBytes: 512,
                  pendingInboxNotes: 1,
                },
                shadowMetrics: {
                  windowDays: 7,
                  precisionRate: 0,
                  dailyBudgetUsed: 5,
                  dailyBudgetLimit: 5,
                },
              },
            },
          ],
          degradedPlugins: [],
        },
      }));
    });
    const minText = textContent(minimalRenderer.root);
    expect(minText).toContain('cognition-minimal');
    expect(minText).toContain('—');
    expect(minText).toContain('0 B');
    expect(minText).toContain('0.0%');
    expect(minText).toContain('512 B');
    expect(minimalRenderer.root.findAllByProps({ 'data-cognition-observation-stream': '' })).toHaveLength(0);
    expect(minimalRenderer.root.findAllByProps({ 'data-cognition-top-loops': '' })).toHaveLength(0);
    expect(minimalRenderer.root.findAllByProps({ 'data-cognition-wiki-failed': '' })).toHaveLength(1);
    act(() => {
      minimalRenderer.unmount();
    });
  });

  it('decouples cognition fetch from MonitoringPage initial render, aborts on unmount, and clears snapshot on 401/403', async () => {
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

    try {
      // (a) A never-resolving /api/cognition/overview must NOT block MonitoringPage from rendering host/bot data,
      // and (b) unmounting MonitoringPage must abort the AbortSignal passed to fetch().
      let capturedSignal: AbortSignal | undefined;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('/api/cognition/overview')) {
          capturedSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        if (target.includes('/api/replicas')) {
          return { ok: true, status: 200, json: async () => ({ coordinationMode: 'disabled', replicas: [] }) } as unknown as Response;
        }
        if (target.includes('/api/resources/current')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              supported: true,
              host: { cpuPct: 12.3, memUsedPct: 45.6, load1: 0.5 },
              bots: [{ larkAppId: 'cli_host_bot', botName: 'HostReadyBot', daemonStatus: 'online' }],
              sessions: [],
            }),
          } as unknown as Response;
        }
        if (target.includes('/api/resources/history')) {
          return { ok: true, status: 200, json: async () => ({ supported: true, bots: [], sessions: [] }) } as unknown as Response;
        }
        return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
      }) as typeof fetch;

      let hungRenderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        hungRenderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
        await new Promise(resolve => setTimeout(resolve, 20));
      });
      // Main monitoring content rendered immediately while cognition fetch is still pending.
      expect(textContent(hungRenderer.root)).toContain('HostReadyBot');
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      // Unmounting immediately aborts the in-flight cognition AbortSignal.
      act(() => {
        hungRenderer.unmount();
      });
      expect(capturedSignal?.aborted).toBe(true);

      // (c) Both 401 and 403 clear a previously loaded cognition snapshot back to null (hidden).
      for (const deniedStatus of [401, 403] as const) {
        let callCount = 0;
        globalThis.fetch = (async (url: string) => {
          const target = String(url);
          if (target.includes('/api/cognition/overview')) {
            callCount += 1;
            if (callCount === 1) {
              return { ok: true, status: 200, json: async () => makeSnapshot() } as unknown as Response;
            }
            return { ok: false, status: deniedStatus, json: async () => ({ ok: false, error: 'cognition_observability_auth_required' }) } as unknown as Response;
          }
          if (target.includes('/api/replicas')) {
            return { ok: true, status: 200, json: async () => ({ coordinationMode: 'disabled', replicas: [] }) } as unknown as Response;
          }
          if (target.includes('/api/resources/current') || target.includes('/api/resources/history')) {
            return { ok: true, status: 200, json: async () => ({ supported: true, bots: [], sessions: [] }) } as unknown as Response;
          }
          return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
        }) as typeof fetch;

        let authRenderer!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          authRenderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
          await new Promise(resolve => setTimeout(resolve, 20));
        });
        expect(authRenderer.root.findAllByProps({ 'data-cognition-health': '' })).toHaveLength(1);
        expect(textContent(authRenderer.root)).toContain('Alpha Cognition');

        await act(async () => {
          intervalCb?.();
          await new Promise(resolve => setTimeout(resolve, 20));
        });
        expect(callCount).toBe(2);
        expect(authRenderer.root.findAllByProps({ 'data-cognition-health': '' })).toHaveLength(0);
        expect(textContent(authRenderer.root)).not.toContain('Alpha Cognition');

        act(() => {
          authRenderer.unmount();
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window: unknown }).window = originalWindow;
      }
    }
  });

  it('mounts inside MonitoringPage, polls /api/cognition/overview, and degrades softly when cognition fetch fails', async () => {
    // 1. Static render via initialCognitionOverview.
    let staticRenderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      staticRenderer = TestRenderer.create(React.createElement(MonitoringPage, {
        initialCurrent: { supported: true, bots: [], sessions: [] },
        initialHistory: { supported: true, bots: [], sessions: [] },
        initialCognitionOverview: makeSnapshot(),
        poll: false,
      }));
    });
    expect(staticRenderer.root.findAllByProps({ 'data-cognition-health': '' })).toHaveLength(1);
    act(() => {
      staticRenderer.unmount();
    });

    // 2. Live poll loads snapshot on mount and keeps rendering MonitoringPage when cognition endpoint fails later.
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
    let cognitionCalls = 0;
    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      if (target.includes('/api/cognition/overview')) {
        cognitionCalls += 1;
        if (cognitionCalls === 1) {
          return { ok: true, json: async () => makeSnapshot() };
        }
        throw new Error('network_failure');
      }
      if (target.includes('/api/replicas')) {
        return { ok: true, json: async () => ({ coordinationMode: 'disabled', replicas: [] }) };
      }
      if (target.includes('/api/resources/current') || target.includes('/api/resources/history')) {
        return { ok: true, json: async () => ({ supported: true, bots: [], sessions: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    let liveRenderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        liveRenderer = TestRenderer.create(React.createElement(MonitoringPage, { poll: true }));
        await new Promise(resolve => setTimeout(resolve, 15));
      });
      expect(cognitionCalls).toBe(1);
      expect(textContent(liveRenderer.root)).toContain('Alpha Cognition');

      // Second tick fails cognition fetch: MonitoringPage stays healthy and preserves last-good snapshot.
      await act(async () => {
        intervalCb?.();
        await new Promise(resolve => setTimeout(resolve, 15));
      });
      expect(cognitionCalls).toBe(2);
      expect(textContent(liveRenderer.root)).toContain('Alpha Cognition');

      act(() => {
        liveRenderer.unmount();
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
});
