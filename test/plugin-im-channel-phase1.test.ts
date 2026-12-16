import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseBotmuxManifest,
  PLUGIN_SERVICE_DECLARED_MAX_BODY_BYTES_LIMIT,
} from '../src/core/plugins/manifest.js';
import { scanPluginContributions } from '../src/core/plugins/convention-scanner.js';
import {
  parsePluginDashboardSummary,
  PLUGIN_DASHBOARD_SUMMARY_ENDPOINT,
  PLUGIN_DASHBOARD_SUMMARY_MAX_RESPONSE_BYTES,
  type PluginDashboardPluginSummary,
} from '../src/core/plugins/dashboard-summary-contract.js';
import { listPluginDashboardSummaries } from '../src/core/plugins/dashboard-summary.js';
import { resolvePluginServiceSpec } from '../src/core/plugins/service-manager.js';
import {
  fetchPluginDashboardSummaries,
  createPluginSummaryPoller,
  startPluginDashboardSummarySync,
  pluginDashboardSummarySnapshot,
  usePluginDashboardSummaries,
  parsePluginDashboardSummaryResponse,
  PluginDashboardSummaryHttpError,
} from '../src/dashboard/web/plugin-dashboard-summaries.js';
import type { InstalledPluginRecord } from '../src/core/plugins/types.js';
import {
  clearPluginProviderRoster,
  deploymentAdditionalProviders,
  deploymentProvider,
  deploymentSupports,
  providerRosterSnapshot,
  publishPluginProviderRoster,
  publishProviderRosters,
} from '../src/dashboard/web/provider-roster.js';
import { providerDescriptor } from '../src/dashboard/web/providers/registry.js';
import { buildBotCards } from '../src/dashboard/web/overview.js';
import { handlePluginDashboardSummaryApi } from '../src/dashboard/plugin-dashboard-summary-api.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

function manifest(service?: unknown, dashboard?: unknown) {
  return parseBotmuxManifest({
    schemaVersion: 1, id: 'channel-demo',
    ...(service !== undefined ? { service } : {}),
    ...(dashboard !== undefined ? { dashboard } : {}),
  });
}

function summaryRecord(): InstalledPluginRecord {
  return {
    id: 'channel-demo',
    packageName: '@botmux-ai/plugin-channel-demo',
    version: '1.0.0',
    source: { type: 'local', spec: '/tmp/channel-demo' },
    manifest: {
      schemaVersion: 1,
      id: 'channel-demo',
      displayName: 'Demo Channel',
      dashboard: { summary: 1 },
      service: { mode: 'auto', hostAdminOnly: true, maxBodyBytes: 64 * 1024, nativeGateway: 1 },
    },
    contributions: {
      service: { entry: 'service/index.js', mode: 'auto' },
      dashboard: [{
        id: 'channel-demo',
        route: '#/plugins/channel-demo',
        entry: 'dashboard/index.js',
        summary: { schemaVersion: 1, endpoint: PLUGIN_DASHBOARD_SUMMARY_ENDPOINT },
      }],
    },
    installedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const validSummary: PluginDashboardPluginSummary = {
  pluginId: 'channel-demo', entryId: 'channel-demo', route: '#/plugins/channel-demo',
  displayName: 'Demo Channel', status: 'ok',
  items: [{ id: 'connection-1', label: 'Primary', status: 'online', detail: 'connected', count: 2 }],
};

const hostAdmin: DashboardRequestIdentity = {
  kind: 'legacy-dashboard', authSessionId: 'legacy:admin', canManageHost: true,
  legacyAuthed: true, allowOwnerActor: true, workbenchOnly: false, previewCapability: 'operate',
};
const coManager: DashboardRequestIdentity = {
  kind: 'platform-dashboard', authSessionId: 'platform:manager', canManageHost: true,
  legacyAuthed: false, allowOwnerActor: false, workbenchOnly: false, previewCapability: 'operate',
};

async function invokeSummaryApi(identity: DashboardRequestIdentity | null, method = 'GET', pathname = '/api/plugins/dashboard-summaries') {
  const headers: Record<string, string> = {};
  let status: number | undefined;
  let body = '';
  const res = {
    setHeader: (key: string, value: string) => { headers[key.toLowerCase()] = value; },
    writeHead: (next: number) => { status = next; },
    end: (value: string) => { body = value; },
  } as unknown as ServerResponse;
  const load = vi.fn(async () => [validSummary]);
  const handled = await handlePluginDashboardSummaryApi(
    { method } as IncomingMessage,
    res,
    new URL(pathname, 'http://127.0.0.1'),
    identity,
    { load },
  );
  return { handled, status, headers, body: body ? JSON.parse(body) : undefined, load };
}

describe('IM channel plugin manifest and Dashboard summary boundary', () => {
  it('keeps legacy service defaults and validates explicit channel policies', () => {
    expect(manifest().service).toBeUndefined();
    expect(manifest({}).service).toEqual({ mode: 'manual' });
    expect(manifest({ mode: 'auto' }).service).toEqual({ mode: 'auto' });
    expect(manifest({ mode: 'auto', hostAdminOnly: true, maxBodyBytes: 65_536, nativeGateway: 1 }).service).toEqual({
      mode: 'auto', hostAdminOnly: true, maxBodyBytes: 65_536, nativeGateway: 1,
    });
    for (const service of [
      { hostAdminOnly: false },
      { nativeGateway: 2 },
      { maxBodyBytes: 0 },
      { maxBodyBytes: 1.5 },
      { maxBodyBytes: PLUGIN_SERVICE_DECLARED_MAX_BODY_BYTES_LIMIT + 1 },
    ]) expect(() => manifest(service)).toThrow();
    // displayName predates summaries: only an explicit summary declaration adds
    // the new UI bounds; unrelated legacy plugins keep their install contract.
    for (const displayName of ['bad\nname', 'x'.repeat(257)]) {
      expect(parseBotmuxManifest({ schemaVersion: 1, id: 'channel-demo', displayName }).displayName).toBe(displayName);
      expect(() => parseBotmuxManifest({
        schemaVersion: 1, id: 'channel-demo', displayName, dashboard: { summary: 1 },
      })).toThrow('invalid_plugin_display_name');
    }
    expect(manifest(undefined, { summary: 1 }).dashboard).toEqual({ summary: 1 });
    expect(manifest(undefined, [{ entry: './dashboard/index.js' }]).dashboard).toBeUndefined();
    for (const dashboard of [{}, { summary: false }, { summary: 2 }]) {
      expect(() => manifest(undefined, dashboard)).toThrow('invalid_plugin_dashboard_summary_declaration');
    }
  });

  it('scans a fixed host-only summary declaration and requires Dashboard plus Service', () => {
    const root = mkdtempSync(join(tmpdir(), 'plugin-summary-scan-'));
    try {
      mkdirSync(join(root, 'dashboard'), { recursive: true });
      mkdirSync(join(root, 'service'), { recursive: true });
      writeFileSync(join(root, 'dashboard', 'index.js'), 'export default function Page() {}\n');
      writeFileSync(join(root, 'service', 'index.js'), 'export default { pm2: { script: "./service/run.js" } };\n');
      writeFileSync(join(root, 'dashboard', 'summary.json'), JSON.stringify({ schemaVersion: 1 }));
      const parsed = manifest({ mode: 'auto', hostAdminOnly: true, maxBodyBytes: 65_536, nativeGateway: 1 }, { summary: 1 });
      // The same filename remains an ordinary static asset without manifest opt-in.
      expect(scanPluginContributions(root, manifest({ mode: 'auto' }))?.dashboard?.[0]?.summary).toBeUndefined();
      writeFileSync(join(root, 'dashboard', 'summary.json'), JSON.stringify({ title: 'Existing static asset', connections: ['a'] }));
      expect(() => scanPluginContributions(root, manifest({ mode: 'auto' }))).not.toThrow();
      writeFileSync(join(root, 'dashboard', 'summary.json'), JSON.stringify({ schemaVersion: 1 }));
      expect(scanPluginContributions(root, parsed)?.dashboard?.[0]?.summary).toEqual({
        schemaVersion: 1, endpoint: PLUGIN_DASHBOARD_SUMMARY_ENDPOINT,
      });
      rmSync(join(root, 'dashboard', 'summary.json'));
      expect(() => scanPluginContributions(root, parsed)).toThrow('plugin_dashboard_summary_file_required');
      writeFileSync(join(root, 'dashboard', 'summary.json'), JSON.stringify({ schemaVersion: 1 }));
      writeFileSync(join(root, 'dashboard', 'summary.json'), JSON.stringify({ schemaVersion: 1, endpoint: 'https://example.invalid' }));
      expect(() => scanPluginContributions(root, parsed)).toThrow('invalid_plugin_dashboard_summary_endpoint');
      writeFileSync(join(root, 'dashboard', 'summary.json'), JSON.stringify({ schemaVersion: 1 }));
      rmSync(join(root, 'service', 'index.js'));
      expect(() => scanPluginContributions(root, manifest(undefined, { summary: 1 }))).toThrow('plugin_dashboard_summary_service_required');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('requires a fixed loopback port before a summary Service can run', () => {
    expect(() => resolvePluginServiceSpec(summaryRecord(), {
      mode: 'auto', pm2: { script: './service/runner.js' },
    })).toThrow('plugin_dashboard_summary_fixed_port_required:channel-demo');
    expect(() => resolvePluginServiceSpec(summaryRecord(), {
      mode: 'auto', port: 43123, pm2: { script: './service/runner.js' },
    })).not.toThrow();
  });

  it('validates every summary item and rejects duplicate identities', () => {
    expect(parsePluginDashboardSummary({ schemaVersion: 1, items: validSummary.items })).toEqual({
      schemaVersion: 1, items: validSummary.items,
    });
    expect(() => parsePluginDashboardSummary({ schemaVersion: 1, items: [
      validSummary.items[0], validSummary.items[0],
    ] })).toThrow('duplicate_plugin_dashboard_summary_item');
    expect(() => parsePluginDashboardSummary({ schemaVersion: 1, items: [
      { ...validSummary.items[0], status: 'root' },
    ] })).toThrow('invalid_plugin_dashboard_summary_item_status');
    expect(() => parsePluginDashboardSummary({ schemaVersion: 1, items: [
      { ...validSummary.items[0], count: -1 },
    ] })).toThrow('invalid_plugin_dashboard_summary_item_count');
  });

  it('fetches summaries with only the verified plugin loopback token and fails closed per plugin', async () => {
    const request = vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify({
      schemaVersion: 1,
      items: validSummary.items,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const rows = await listPluginDashboardSummaries({
      records: [summaryRecord()],
      resolveTarget: () => ({
        ok: true, host: '127.0.0.1', port: 43123, token: 'P'.repeat(43), pid: 123, processStart: 'birth-1',
      }),
      request: request as never,
    });
    expect(rows).toEqual([validSummary]);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(`http://127.0.0.1:43123${PLUGIN_DASHBOARD_SUMMARY_ENDPOINT}`);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${'P'.repeat(43)}`);
    expect(headers.get('x-botmux-plugin-id')).toBe('channel-demo');
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('x-botmux-csrf')).toBeNull();
    expect(headers.get('x-botmux-expected-core-boot')).toBeNull();

    const oldTarget = { ok: true as const, host: '127.0.0.1' as const, port: 43123, token: 'P'.repeat(43), pid: 123, processStart: 'birth-1' };
    let resolveCalls = 0;
    const stale = await listPluginDashboardSummaries({
      records: [summaryRecord()],
      resolveTarget: () => (++resolveCalls === 1 ? oldTarget : { ...oldTarget, pid: 456, processStart: 'birth-2' }),
      request: async () => new Response(JSON.stringify({ schemaVersion: 1, items: validSummary.items }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }),
    });
    expect(stale).toEqual([{ ...validSummary, status: 'unavailable', items: [] }]);
    expect(resolveCalls).toBe(2);

    const malformedName = summaryRecord();
    malformedName.manifest.displayName = 'bad\nname';
    const fallback = await listPluginDashboardSummaries({
      records: [malformedName],
      resolveTarget: () => oldTarget,
      request: async () => new Response(JSON.stringify({ schemaVersion: 1, items: validSummary.items }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }),
    });
    expect(fallback[0]).toMatchObject({ pluginId: 'channel-demo', status: 'ok' });
    expect(fallback[0]?.displayName).toBeUndefined();

    for (const response of [
      new Response('not json', { headers: { 'content-type': 'application/json' } }),
      new Response('<html>', { headers: { 'content-type': 'text/html' } }),
      new Response(JSON.stringify({ schemaVersion: 1, items: [], padding: 'x'.repeat(PLUGIN_DASHBOARD_SUMMARY_MAX_RESPONSE_BYTES) }), {
        headers: { 'content-type': 'application/json' },
      }),
    ]) {
      const unavailable = await listPluginDashboardSummaries({
        records: [summaryRecord()],
        resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 43123, token: 'P'.repeat(43), pid: 123, processStart: 'birth-1' }),
        request: async () => response,
      });
      expect(unavailable).toEqual([{ ...validSummary, status: 'unavailable', items: [] }]);
    }
    const offline = await listPluginDashboardSummaries({
      records: [summaryRecord()],
      resolveTarget: () => ({ ok: false, status: 503, error: 'plugin_service_unavailable' }),
    });
    expect(offline[0]?.status).toBe('unavailable');
  });

  it('normalizes host navigation and validates the aggregate again in the browser', async () => {
    const parsed = parsePluginDashboardSummaryResponse({ plugins: [{ ...validSummary, route: 'https://evil.example' }] });
    expect(parsed[0]?.route).toBe('#/plugins/channel-demo');
    const healthyOther = { ...validSummary, pluginId: 'other-channel', entryId: 'other-channel', route: '#/plugins/other-channel' };
    const degraded = parsePluginDashboardSummaryResponse({ plugins: [
      { ...validSummary, displayName: 'bad\nname' },
      { ...validSummary, pluginId: 'bad-channel', entryId: 'bad-channel', items: [{ ...validSummary.items[0], id: '../escape' }] },
      healthyOther,
    ] });
    expect(degraded).toHaveLength(3);
    expect(degraded[0]).toMatchObject({ pluginId: 'channel-demo', status: 'ok' });
    expect(degraded[0]?.displayName).toBeUndefined();
    expect(degraded[1]).toMatchObject({ status: 'unavailable', items: [] });
    expect(degraded[2]).toEqual(healthyOther);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ plugins: [validSummary] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    expect(await fetchPluginDashboardSummaries(fetchImpl as never)).toEqual([validSummary]);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', credentials: 'same-origin', redirect: 'error' });
  });

  it('keeps polling after empty results, clears on 401/403 and suppresses late writes after stop', async () => {
    vi.useFakeTimers();
    try {
      const load = vi.fn()
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new PluginDashboardSummaryHttpError(401))
        .mockResolvedValueOnce([validSummary]);
      const onRows = vi.fn();
      const onClear = vi.fn();
      const poller = createPluginSummaryPoller({ load, onRows, onClear, intervalMs: 5_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(1);
      expect(onRows).toHaveBeenLastCalledWith([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(load).toHaveBeenCalledTimes(2);
      expect(onClear).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(load).toHaveBeenCalledTimes(3);
      expect(onRows).toHaveBeenLastCalledWith([validSummary]);
      poller.stop();

      let release!: (rows: PluginDashboardPluginSummary[]) => void;
      const stoppedRows = vi.fn();
      const stoppedClear = vi.fn();
      const stopped = createPluginSummaryPoller({
        load: () => new Promise<PluginDashboardPluginSummary[]>(resolve => { release = resolve; }),
        onRows: stoppedRows,
        onClear: stoppedClear,
      });
      stopped.stop();
      release([validSummary]);
      await vi.advanceTimersByTimeAsync(0);
      expect(stoppedRows).not.toHaveBeenCalled();
      expect(stoppedClear).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the SPA plugin roster across page unmount and clears it on authority loss', async () => {
    let canRead = true;
    const load = vi.fn(async () => [validSummary]);
    const sync = startPluginDashboardSummarySync({ canRead: () => canRead, load, hidden: () => true });
    let renderer: ReactTestRenderer | undefined;
    try {
      // A deep link has no Overview mounted: the SPA synchronizer still loads.
      await sync.refresh();
      publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 0 });
      expect(pluginDashboardSummarySnapshot()).toEqual([validSummary]);
      expect(deploymentProvider()).toBe('channel-demo');
      expect(deploymentSupports('createSession')).toBe(false);

      function Harness() {
        usePluginDashboardSummaries();
        return null;
      }
      await act(async () => { renderer = TestRenderer.create(createElement(Harness)); });
      await act(async () => { renderer?.unmount(); });
      renderer = undefined;
      expect(pluginDashboardSummarySnapshot()).toEqual([validSummary]);
      expect(deploymentProvider()).toBe('channel-demo');
      expect(deploymentSupports('createSession')).toBe(false);

      load.mockRejectedValueOnce(new PluginDashboardSummaryHttpError(401));
      await sync.refresh();
      expect(pluginDashboardSummarySnapshot()).toEqual([]);
      expect(providerRosterSnapshot().pluginsKnown).toBe(false);

      canRead = true;
      await sync.refresh();
      expect(pluginDashboardSummarySnapshot()).toEqual([validSummary]);
      canRead = false;
      sync.onAuthStateLoaded();
      expect(pluginDashboardSummarySnapshot()).toEqual([]);
      expect(providerRosterSnapshot().pluginsKnown).toBe(false);
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      renderer?.unmount();
      sync.dispose();
      clearPluginProviderRoster();
    }
  });

  it('gates the real summary route to legacy host-admin and GET only', async () => {
    const allowed = await invokeSummaryApi(hostAdmin);
    expect(allowed).toMatchObject({ handled: true, status: 200 });
    expect(allowed.body).toEqual({ plugins: [validSummary] });
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect(allowed.load).toHaveBeenCalledOnce();

    for (const identity of [null, coManager]) {
      const denied = await invokeSummaryApi(identity);
      expect(denied).toMatchObject({ handled: true, status: 403 });
      expect(denied.body).toEqual({ ok: false, error: 'plugin_host_admin_required' });
      expect(denied.load).not.toHaveBeenCalled();
    }
    const write = await invokeSummaryApi(hostAdmin, 'POST');
    expect(write).toMatchObject({ handled: true, status: 405 });
    expect(write.load).not.toHaveBeenCalled();
    expect((await invokeSummaryApi(hostAdmin, 'GET', '/api/plugins/other')).handled).toBe(false);
  });

  it('adds generic overview cards without granting Lark capabilities', () => {
    clearPluginProviderRoster();
    publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 0 });
    publishPluginProviderRoster([validSummary]);
    expect(providerRosterSnapshot().hasPluginBots).toBe(true);
    expect(deploymentProvider()).toBe('channel-demo');
    expect(deploymentAdditionalProviders()).toEqual([]);
    expect(deploymentSupports('createSession')).toBe(false);
    expect(providerDescriptor('channel-demo').session.controlledWrites).toBe(false);
    expect(providerDescriptor('channel-demo').deployment.groupsNavigation).toBe(false);

    const cards = buildBotCards([], [validSummary]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      botName: 'Primary', provider: 'channel-demo', providerBotId: 'connection-1', online: true,
    });
    expect(cards[0]?.larkAppId).toBeUndefined();
    expect(cards[0]?.pluginSummary?.route).toBe('#/plugins/channel-demo');
    clearPluginProviderRoster();
  });
});
