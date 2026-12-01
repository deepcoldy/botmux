import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWebhookLogSearchParams, WebhookLogsContent } from '../src/dashboard/web/webhook-logs-page.js';
import { findDashboardRoute } from '../src/dashboard/web/dashboard-routes.js';
import { renderConnectorsLogsPage } from '../src/dashboard/web/connectors-page.js';

describe('webhook invocation log dashboard', () => {
  it('builds server-side filters and paging parameters', () => {
    const params = buildWebhookLogSearchParams({
      connectorId: 'conn_alerts',
      status: 'error',
      timeWindow: '24h',
      query: 'oc_target',
    }, 50);
    expect(params.get('connectorId')).toBe('conn_alerts');
    expect(params.get('status')).toBe('error');
    expect(params.get('q')).toBe('oc_target');
    expect(params.get('limit')).toBe('50');
    expect(params.get('offset')).toBe('50');
    expect(Date.parse(params.get('since') || '')).not.toBeNaN();
  });

  it('routes both the connectors logs tab and the legacy webhook-logs hash to the logs page', async () => {
    // `#/connectors` is a prefix of `#/connectors/logs`; the logs tab must not
    // be swallowed by the connectors list route.
    const tab = findDashboardRoute('#/connectors/logs');
    const legacy = findDashboardRoute('#/webhook-logs');
    expect(tab?.id).toBe('connectors-logs');
    expect(legacy?.id).toBe('webhook-logs');
    expect(findDashboardRoute('#/connectors')?.id).toBe('connectors');
    expect(await tab!.load()).toBe(renderConnectorsLogsPage);
    expect(await legacy!.load()).toBe(renderConnectorsLogsPage);
  });
});

describe('webhook log list and details use the same filter', () => {
  let renderer: TestRenderer.ReactTestRenderer;
  afterEach(() => {
    if (renderer) act(() => { renderer.unmount(); });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['rows', 'error', 'page'] as const)('ignores a previous filter’s late %s', async late => {
    vi.useFakeTimers();
    const requests: { url: URL; complete: (response: Response) => void }[] = [];
    vi.stubGlobal('fetch', (path: string) => {
      const url = new URL(path, 'http://fixture.local');
      if (url.pathname === '/api/connectors') return Promise.resolve(Response.json({ connectors: [] }));
      if (url.pathname.endsWith('/summary')) {
        const count = url.searchParams.get('q') === 'current' ? 23 : 77;
        return Promise.resolve(Response.json({ summary: { total: count, ok: count, error: 0, successRate: 100 } }));
      }
      return new Promise<Response>(complete => requests.push({ url, complete }));
    });
    const rows = (id: string, hasMore = false) => Response.json({
      logs: [{ triggerId: id, connectorId: id, action: 'deliver', status: 'ok', createdAt: '2026-06-18T12:00:00Z',
        request: { method: 'POST', path: '/hook/' + id } }],
      total: hasMore ? 2 : 1, hasMore,
    });
    await act(async () => { renderer = TestRenderer.create(React.createElement(WebhookLogsContent)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    if (late === 'page') {
      await act(async () => { requests[0].complete(rows('earlier-first-page', true)); });
      await act(async () => { renderer.root.findByProps({ className: 'ghost webhook-log-more' }).props.onClick(); });
      expect(requests[1].url.searchParams.get('offset')).toBe('1');
    }
    const previous = requests.at(-1)!;
    await act(async () => { renderer.root.findByProps({ type: 'search' }).props.onChange({ currentTarget: { value: 'current' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(260); });
    const latest = requests.at(-1)!;
    expect(latest.url.searchParams.get('q')).toBe('current');
    await act(async () => { latest.complete(rows('current-request')); });
    await act(async () => { previous.complete(late === 'error' ? Response.json({ error: 'obsolete-failure' }, { status: 502 }) : rows('obsolete-request')); });
    const visible = JSON.stringify(renderer.toJSON());
    expect(visible).toContain('/hook/current-request');
    expect(visible).not.toContain('obsolete-');
    expect(renderer.root.findAllByProps({ className: 'webhook-log-row active' })).toHaveLength(1);
  });
  it('keeps an older selected request visible across polls and restarts polling on explicit refresh', async () => {
    vi.useFakeTimers();
    const reads: string[] = [];
    let completePage!: (response: Response) => void;
    const rows = (id: string, more: boolean) => Response.json({
      logs: [{ triggerId: id, connectorId: id, action: 'run', status: 'ok', createdAt: '2026-06-18T12:00:00Z',
        request: { method: 'POST', path: '/hook/' + id } }], total: 2, hasMore: more,
    });
    vi.stubGlobal('fetch', (path: string) => {
      const url = new URL(path, 'http://fixture.local');
      if (url.pathname === '/api/connectors') return Promise.resolve(Response.json({ connectors: [] }));
      if (url.pathname.endsWith('/summary')) return Promise.resolve(Response.json({ summary: { total: 2, ok: 2, error: 0, successRate: 100 } }));
      const offset = url.searchParams.get('offset')!;
      reads.push(offset);
      if (offset === '0') return Promise.resolve(rows('recent', true));
      return new Promise<Response>(resolve => { completePage = resolve; });
    });
    await act(async () => { renderer = TestRenderer.create(React.createElement(WebhookLogsContent)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { renderer.root.findByProps({ className: 'ghost webhook-log-more' }).props.onClick(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(reads).toEqual(['0', '1']);
    await act(async () => { completePage(rows('older', false)); });
    await act(async () => { renderer.root.findByProps({ className: 'webhook-log-row' }).props.onClick(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(reads).toEqual(['0', '1']);
    expect(JSON.stringify(renderer.toJSON())).toContain('/hook/older');
    await act(async () => { renderer.root.findByProps({ className: 'ghost webhook-log-refresh' }).props.onClick(); });
    expect(JSON.stringify(renderer.toJSON())).toContain('/hook/recent');
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(reads).toEqual(['0', '1', '0', '0']);
  });

});
