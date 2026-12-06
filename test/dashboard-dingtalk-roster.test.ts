import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DingtalkConnectionDto, DingtalkConfigViewDto } from '../src/im/dingtalk/contract/dashboard-dto.js';
import { createDingtalkApi, type DingtalkApi } from '../src/dashboard/web/dingtalk-api.js';
import { createDingtalkStore } from '../src/dashboard/web/dingtalk-store.js';
import { startDingtalkRosterSync } from '../src/dashboard/web/dingtalk-roster-sync.js';
import { useDingtalkConnections } from '../src/dashboard/web/dingtalk-connections-section.js';
import { DashboardRequestError } from '../src/dashboard/web/dashboard-api.js';
import {
  deploymentSupports, deploymentAdditionalProviders, providerRosterSnapshot, publishProviderRoster,
  publishProviderRosters, subscribeProviderRoster, dingtalkConnectionCountFromSnapshot,
} from '../src/dashboard/web/provider-roster.js';
import { providerBotKey, providerOf, providerOfBotKey, sessionSupports } from '../src/dashboard/web/providers/registry.js';
import { SESSION_CAPABILITIES } from '../src/dashboard/web/providers/types.js';
import { botProfileCapabilities, botProfileTabs } from '../src/dashboard/web/providers/profile.js';
import { buildBotDefaultsSectionItems, buildBotDefaultsTabItems } from '../src/dashboard/web/command-palette-sources.js';
import { bootstrap } from '../src/dashboard/web/store.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const connection: DingtalkConnectionDto = {
  id: 'a'.repeat(64), label: 'DingTalk test', clientIdHint: '…abcdef', allowedUserCount: 1, adminCount: 1,
  configuration: 'ready', gateway: 'stopped', connection: 'disconnected', ownership: 'none',
  canStart: true, canStop: false, canRestart: false, restartState: 'none',
};
const config: DingtalkConfigViewDto = {
  id: connection.id, revision: '1'.repeat(64), displayName: 'DingTalk test', cli: 'codex', backend: 'pty', model: '',
  workingDirectory: '/host/work', groupSessionMode: 'per_user', hideLocalAddresses: true, allowedUsers: ['admin'], admins: ['admin'],
  clientIdHint: '…abcdef', corpIdHint: '…corp', robotCodeHint: '…robot', managedCorePort: 9000,
  credentialSource: 'file', availableClis: ['codex'], availableBackends: ['pty', 'tmux'],
  requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
};
function api(overrides: Partial<DingtalkApi> = {}): DingtalkApi {
  return {
    list: vi.fn(async () => ({ connections: [connection] })),
    config: vi.fn(async () => config),
    patch: vi.fn(async () => ({ ...config, restartFieldsChanged: false, restartState: 'required' as const })),
    action: vi.fn(async (_id, action) => ({ connection: { ...connection, operation: { action, startedAt: 10, state: 'running' as const } } })),
    logs: vi.fn(async (id, source, lines) => ({ id, source, lines, sandboxHint: false, streams: {
      out: { status: 'missing' as const, text: '', truncated: false }, err: { status: 'unreadable' as const, text: '', truncated: false },
    } })),
    ...overrides,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let renderer: TestRenderer.ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 0 });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DingTalk provider and compatible deployment roster', () => {
  it('isolates identity and exposes no session defaults or shared profile links', () => {
    const row = { provider: 'dingtalk', providerBotId: connection.id };
    expect(providerOf(row)).toBe('dingtalk');
    expect(providerOfBotKey(providerBotKey(row))).toBe('dingtalk');
    expect(providerBotKey(row)).not.toBe(providerBotKey({ ...row, provider: 'wecom' }));
    expect(SESSION_CAPABILITIES.filter(key => sessionSupports(row, key))).toEqual([]);
    const caps = botProfileCapabilities('dingtalk');
    expect(caps.supportedSections).toEqual([]);
    expect(botProfileTabs(caps)).toEqual([]);
    publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 1 });
    expect(buildBotDefaultsTabItems()).toEqual([]);
    expect(buildBotDefaultsSectionItems()).toEqual([]);
    publishProviderRoster('lark', 1);
    expect(buildBotDefaultsSectionItems().some(item => item.primary.href?.includes('provider=dingtalk'))).toBe(false);
  });

  it('keeps old two-provider snapshot callers compatible and disables Lark-only workflows for both non-Lark mixes', () => {
    expect(deploymentSupports('createSession', { loaded: true, wecomKnown: true, hasLarkBots: false, hasWecomBots: true, onlyWecom: true })).toBe(false);
    for (const wecom of [0, 1]) {
      publishProviderRosters({ lark: 0, wecom, dingtalk: 1 });
      expect(deploymentSupports('groupsNavigation')).toBe(false);
      expect(deploymentSupports('createSession')).toBe(false);
      expect(providerRosterSnapshot().onlyDingtalk).toBe(wecom === 0);
      expect(providerRosterSnapshot().onlyWecom).toBe(false);
    }
    expect(deploymentAdditionalProviders()).toEqual(['dingtalk']);
    publishProviderRoster('lark', 1);
    expect(deploymentSupports('createSession')).toBe(true);
  });

  it('publishes both board counts atomically, with no intermediate WeCom-only notification', async () => {
    publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 0 });
    const seen: ReturnType<typeof providerRosterSnapshot>[] = [];
    const off = subscribeProviderRoster(() => seen.push(providerRosterSnapshot()));
    const sync = startDingtalkRosterSync({ canRead: () => true, onUpdate() {}, client: createDingtalkStore(api(), () => true) });
    try {
      await act(async () => {
        sync.onSessionSnapshot({ wecomConnectionCount: 2, dingtalkConnectionCount: 3 });
        publishProviderRoster('wecom', 2); // legacy sync's subsequent publication
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ hasWecomBots: true, hasDingtalkBots: true, onlyWecom: false });
    } finally { off(); sync.dispose(); }
  });
});

describe('DingTalk discovery, auth epochs and transport', () => {
  it('sends zero DingTalk requests without a positive board count and verified host admin', async () => {
    vi.useFakeTimers();
    const transport = api();
    let host = false;
    const client = createDingtalkStore(transport, () => host);
    const sync = startDingtalkRosterSync({ canRead: () => host, onUpdate() {}, client });
    function Observe() { useDingtalkConnections(client); return null; }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Observe)); });
    try {
      for (const body of [null, {}, { dingtalkConnectionCount: 0 }, { dingtalkConnectionCount: 4 }]) sync.onSessionSnapshot(body);
      host = true;
      sync.onAuthStateLoaded(); // old authorized count must NOT be reused
      sync.onSessionSnapshot({ wecomConnectionCount: 2 });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(transport.list).not.toHaveBeenCalled();
      await act(async () => { sync.onSessionSnapshot({ dingtalkConnectionCount: 1 }); });
      expect(transport.list).toHaveBeenCalledTimes(1);
    } finally { await act(async () => sync.dispose()); }
  });

  it('treats malformed or missing optional snapshot counts as zero', () => {
    for (const value of [undefined, -1, 0, 1.5, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(dingtalkConnectionCountFromSnapshot({ dingtalkConnectionCount: value })).toBe(0);
    }
    expect(dingtalkConnectionCountFromSnapshot({ dingtalkConnectionCount: 2 })).toBe(2);
  });

  it('does not mistake a WeCom-only session refresh for a board announcing zero DingTalk connections', async () => {
    vi.useFakeTimers();
    let source!: FakeSource;
    class FakeSource {
      readyState = 0;
      onerror = null;
      onopen = null;
      listeners = new Map<string, (event: { data: string }) => void>();
      constructor() { source = this; }
      addEventListener(type: string, listener: (event: { data: string }) => void) { this.listeners.set(type, listener); }
      close() { this.readyState = 2; }
    }
    vi.stubGlobal('EventSource', FakeSource);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
      url === '/api/sessions?view=board'
        ? { sessions: [], wecomConnectionCount: 1, dingtalkConnectionCount: 1 }
        : { sessions: [], wecomSessionIds: [], wecomConnectionCount: 1 },
    ))));
    const client = createDingtalkStore(api(), () => true);
    const sync = startDingtalkRosterSync({ canRead: () => true, onUpdate() {}, client });
    const board = vi.fn(sync.onSessionSnapshot);
    const legacy = vi.fn();
    try {
      await bootstrap({
        canReadSchedules: () => false, canReadProviderSessions: () => true,
        onBoardSnapshot: board, onSessionSnapshot: legacy,
      });
      await client.refresh();
      source.listeners.get('wecom.sessions.changed')!({ data: '{}' });
      await vi.advanceTimersByTimeAsync(0);
      expect(board).toHaveBeenCalledTimes(1);
      expect(legacy).toHaveBeenCalledTimes(2);
      expect(client.snapshot()).toMatchObject({ enabled: true, connections: [connection] });
      expect(providerRosterSnapshot().hasDingtalkBots).toBe(true);
    } finally { sync.dispose(); vi.clearAllTimers(); }
  });

  it.each(['logout', 'count-zero'] as const)('rejects late list/config/log/action results after %s, even after re-entry', async mode => {
    const list = deferred<{ connections: DingtalkConnectionDto[] }>();
    const configRead = deferred<DingtalkConfigViewDto>();
    const actionRead = deferred<{ connection: DingtalkConnectionDto }>();
    const logsRead = deferred<Awaited<ReturnType<DingtalkApi['logs']>>>();
    let host = true;
    const transport = api();
    const client = createDingtalkStore(transport, () => host);
    const sync = startDingtalkRosterSync({ canRead: () => host, onUpdate() {}, client });
    sync.onSessionSnapshot({ dingtalkConnectionCount: 1 });
    await client.refresh();
    transport.list = () => list.promise;
    transport.config = () => configRead.promise;
    transport.action = () => actionRead.promise;
    transport.logs = () => logsRead.promise;
    const oldList = client.refresh();
    const oldConfig = client.config(connection.id).catch(error => error.message);
    const oldLogs = client.logs(connection.id, 'gateway', 100).catch(error => error.message);
    const oldAction = client.action(connection.id, 'start');
    if (mode === 'logout') { host = false; sync.onAuthStateLoaded(); }
    else sync.onSessionSnapshot({});
    expect(client.snapshot()).toMatchObject({ enabled: false, connections: [] });
    host = true;
    client.setAccess(true, 1); // same identity comes back, but a new epoch
    list.resolve({ connections: [connection] });
    configRead.resolve(config);
    actionRead.resolve({ connection });
    logsRead.resolve({ id: connection.id, source: 'gateway', lines: 100, sandboxHint: false, streams: {
      out: { status: 'ok', text: 'old privileged text', truncated: false }, err: { status: 'missing', text: '', truncated: false },
    } });
    await Promise.all([oldList, oldAction]);
    expect(await oldConfig).toBe('dingtalk_access_changed');
    expect(await oldLogs).toBe('dingtalk_access_changed');
    expect(client.snapshot().connections).toEqual([]);
    sync.dispose();
  });

  it('keeps the known roster and last connections on registry failure, never publishes count zero', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    const sync = startDingtalkRosterSync({ canRead: () => true, onUpdate() {}, client });
    sync.onSessionSnapshot({ dingtalkConnectionCount: 1 });
    await client.refresh();
    transport.list = async () => { throw new DashboardRequestError('unavailable', 409, { error: 'dingtalk_registry_unavailable' }); };
    await client.refresh();
    expect(client.snapshot()).toMatchObject({ connections: [connection], error: 'dingtalk_registry_unavailable', enabled: true });
    expect(providerRosterSnapshot().hasDingtalkBots).toBe(true);
    sync.dispose();
  });

  it('clears authorized caches on a server-side 403', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    transport.config = async () => { throw new DashboardRequestError('forbidden', 403, { error: 'dingtalk_host_admin_required' }); };
    await expect(client.config(connection.id)).rejects.toMatchObject({ status: 403 });
    expect(client.snapshot()).toMatchObject({ enabled: false, connections: [] });
  });

  it('does not publish a late PATCH into a new authorization epoch', async () => {
    const response = deferred<Awaited<ReturnType<DingtalkApi['patch']>>>();
    const client = createDingtalkStore(api({ patch: () => response.promise }), () => true);
    client.setAccess(true, 1);
    await client.refresh();
    const patch = client.patch(connection.id, { revision: config.revision, model: 'old' }).catch(error => error.message);
    client.setAccess(false, 0);
    client.setAccess(true, 1);
    await client.refresh();
    response.resolve({ ...config, displayName: 'old privileged result', restartFieldsChanged: true, restartState: 'required' });
    expect(await patch).toBe('dingtalk_access_changed');
    expect(client.snapshot().connections).toEqual([connection]);
  });

  it('keeps lifecycle single-flight through an unconfirmed operation, including polling', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    await Promise.all([client.action(connection.id, 'start'), client.action(connection.id, 'start')]);
    expect(transport.action).toHaveBeenCalledTimes(1);
    const unconfirmed = { ...connection, operation: { action: 'start' as const, startedAt: 1, state: 'unconfirmed' as const, timedOutAt: 100 } };
    transport.list = async () => ({ connections: [unconfirmed] });
    await client.refresh();
    await client.action(connection.id, 'start');
    expect(transport.action).toHaveBeenCalledTimes(1);
    expect(client.snapshot().connections[0].operation?.state).toBe('unconfirmed');
    transport.list = async () => ({ connections: [connection] });
    await client.refresh();
    await client.action(connection.id, 'start');
    expect(transport.action).toHaveBeenCalledTimes(2);
  });

  it('honors backend can* flags and preserves restartState returned by a hot-field patch', async () => {
    const transport = api();
    const client = createDingtalkStore(transport, () => true);
    client.setAccess(true, 1);
    await client.refresh();
    await client.action(connection.id, 'stop');
    expect(transport.action).not.toHaveBeenCalled();
    for (const restartState of ['required', 'unknown', 'none'] as const) {
      transport.patch = async () => ({ ...config, restartFieldsChanged: false, restartState });
      await client.patch(connection.id, { revision: config.revision, displayName: 'new' });
      expect(client.snapshot().connections[0].restartState).toBe(restartState);
    }
  });

  it('uses the dashboard JSON transport, no-store, exact routes and control CSRF on both writes', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const request = (async (url: string, init: RequestInit = {}) => { calls.push([url, init]); return {}; }) as typeof import('../src/dashboard/web/dashboard-api.js').requestJson;
    const client = createDingtalkApi(request, () => ({ 'x-botmux-csrf': 'ticket' }));
    await client.list();
    await client.config(connection.id);
    await client.patch(connection.id, { revision: config.revision, model: '' });
    await client.action(connection.id, 'restart');
    await client.logs(connection.id, 'core', 100);
    expect(calls.map(([url]) => url)).toEqual([
      '/api/dingtalk/connections', `/api/dingtalk/connections/${connection.id}/config`,
      `/api/dingtalk/connections/${connection.id}/config`, `/api/dingtalk/connections/${connection.id}/restart`,
      `/api/dingtalk/connections/${connection.id}/logs?source=core&lines=100`,
    ]);
    expect(calls.every(([, init]) => init.cache === 'no-store')).toBe(true);
    expect(calls[2][1]).toMatchObject({ method: 'PATCH', headers: { 'x-botmux-csrf': 'ticket' } });
    expect(JSON.parse(calls[2][1].body as string)).toEqual({ revision: config.revision, model: '' });
    expect(calls[3][1]).toMatchObject({ method: 'POST', headers: { 'x-botmux-csrf': 'ticket' } });
  });
});
