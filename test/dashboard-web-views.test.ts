import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canRestartSession,
  filterSessionRows,
  sessionDisplayTitle,
  sessionEditableTitle,
  sessionLastActivityAt,
  sessionLocationText,
  sessionRuntimeCounts,
  sessionSupportReason,
} from '../src/dashboard/web/sessions.js';
import { useSessionCreateEntry } from '../src/dashboard/web/sessions-page.js';
import { consumePendingCreateSession, requestOpenCreateSession } from '../src/dashboard/web/create-session-entry.js';
import { larkConsoleUrl, sessionTitleTooltip, t, ui } from '../src/dashboard/web/ui.js';
import {
  providerNavigationItems,
  providerRosterSnapshot,
  publishProviderRoster,
  useProviderRoster,
} from '../src/dashboard/web/provider-roster.js';
import { isWecomSource, providerBotKey, sessionSupports } from '../src/dashboard/web/providers/registry.js';
import { sessionTerminalHref } from '../src/dashboard/web/session-terminal.js';
import {
  buildActionItems,
  buildBotDefaultsSectionItems,
  buildBotDefaultsTabItems,
} from '../src/dashboard/web/command-palette-sources.js';
import { __setGroupsSnapshotForTest, buildBotCards } from '../src/dashboard/web/overview.js';
import { resolveCustomizationTab } from '../src/dashboard/web/customization-page.js';
import { outcomeMeta } from '../src/dashboard/web/doc-watches.js';
import { dashboardLoginHref } from '../src/dashboard/web/auth-login.js';
import { buildWebhookLogSearchParams, WebhookLogsContent } from '../src/dashboard/web/webhook-logs-page.js';
import { findDashboardRoute } from '../src/dashboard/web/dashboard-routes.js';
import { renderConnectorsLogsPage } from '../src/dashboard/web/connectors-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('dashboard session residency & support list metadata', () => {
  it('separates logical, resident, and dormant sessions without mislabeling queued rows', () => {
    expect(sessionRuntimeCounts([
      { sessionId: 'live-idle', status: 'idle', workerPid: 101 },
      { sessionId: 'live-working', status: 'working', workerPid: 102 },
      { sessionId: 'sleeping', status: 'dormant', workerPid: null },
      { sessionId: 'closed', status: 'closed', workerPid: null },
    ])).toEqual({ logical: 3, resident: 2, dormant: 1 });
    expect(sessionRuntimeCounts([{ sessionId: 'queued', status: 'idle', queued: true }]))
      .toEqual({ logical: 1, resident: 0, dormant: 0 });
  });

  it('derives display titles, latest activity timestamps, and support reasons safely', () => {
    const bootstrap = '你是本群的 oncall 协同助手。入群后先阅读群内可见的最近消息、卡片和转发内容，只做只读总结。首';
    const row = { title: bootstrap, titleSource: 'initial', creationSource: 'other', chatDisplayName: '规则支持群', chatId: 'oc_example', chatType: 'group' };
    expect(sessionDisplayTitle(row)).toBe('规则支持群');
    expect(sessionTitleTooltip(row)).toBe('规则支持群');
    expect(sessionTitleTooltip({ ...row, previewTaskTitle: '排查定时告警' })).toBe('排查定时告警');
    expect(row.title).toBe(bootstrap);
    expect(sessionDisplayTitle({ title: bootstrap, titleSource: 'user', chatDisplayName: 'group' })).toBe(bootstrap);
    expect(sessionDisplayTitle({ title: 'rule 123 failed', chatDisplayName: 'group' })).toBe('rule 123 failed');
    const task = { title: '@助手 手工命名', previewTaskTitle: '排查网关错误' };
    expect(sessionTitleTooltip(task)).toContain(task.title);
    expect(sessionEditableTitle({ ...task, titleSource: 'user' })).toBe(task.title);
    expect(sessionEditableTitle(task)).toBe('手工命名');

    expect(sessionLastActivityAt({ lastActivityAt: 2000, lastMessageAt: 1000 })).toBe(2000);
    expect(sessionLastActivityAt({ lastActivityAt: 'unknown', lastMessageAt: 1000 })).toBe(1000);
    expect(sessionLastActivityAt({ lastActivityAt: null })).toBeUndefined();

    expect(sessionSupportReason({ agentAttention: { reason: '需要补充实例 ID' } })).toBe('需要补充实例 ID');
    expect(sessionSupportReason({ pendingRepo: 'unknown', tuiPromptActive: 'unknown' })).toBe('');
    expect(sessionSupportReason({ agentAttention: { kind: 'help', at: 1 } })).toBe('待人工处理');
    expect(sessionSupportReason({ tuiPromptActive: true })).toBe('待你选择');
  });
});

describe('provider-aware capabilities, roster gating, and create-session entry', () => {
  const originalAuthed = ui.authed;
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    consumePendingCreateSession();
    ui.authed = originalAuthed;
    publishProviderRoster('lark', 1);
    publishProviderRoster('wecom', 0);
    vi.unstubAllGlobals();
  });

  it('guards current provider context across global create-session entry events and roster changes', async () => {
    const events = new EventTarget();
    vi.stubGlobal('window', {
      location: { hash: '#/sessions' },
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    });
    ui.authed = true;

    const open = vi.fn(async () => {});
    function BlockedEntry({ blocked }: { blocked: boolean }) { useSessionCreateEntry(open, blocked); return null; }
    await act(async () => { renderer = TestRenderer.create(React.createElement(BlockedEntry, { blocked: true })); });
    await act(async () => requestOpenCreateSession());
    expect(open).not.toHaveBeenCalled();
    await act(async () => renderer!.update(React.createElement(BlockedEntry, { blocked: false })));
    expect(open).not.toHaveBeenCalled();
    await act(async () => requestOpenCreateSession());
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => renderer!.update(React.createElement(BlockedEntry, { blocked: true })));
    await act(async () => requestOpenCreateSession());
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => renderer!.unmount());
    renderer = undefined;

    const open2 = vi.fn(async () => {});
    function RosterEntry() { const { onlyWecom } = useProviderRoster(); useSessionCreateEntry(open2, onlyWecom); return null; }
    publishProviderRoster('lark', 0);
    publishProviderRoster('wecom', 1);
    await act(async () => { renderer = TestRenderer.create(React.createElement(RosterEntry)); });
    await act(async () => requestOpenCreateSession());
    expect(open2).not.toHaveBeenCalled();
    await act(async () => publishProviderRoster('lark', 1));
    await act(async () => requestOpenCreateSession());
    expect(open2).toHaveBeenCalledTimes(1);
    await act(async () => publishProviderRoster('lark', 0));
    await act(async () => requestOpenCreateSession());
    expect(open2).toHaveBeenCalledTimes(1);
  });

  it('enforces server-advertised provider capabilities, source-bound filters, and same-origin terminal links', () => {
    expect(sessionSupports({ sessionId: 'legacy' } as any, 'history')).toBe(true);
    expect(sessionSupports({ provider: 'wecom' }, 'history')).toBe(false);
    expect(sessionSupports({ provider: 'wecom', capabilities: { history: true } }, 'history')).toBe(true);
    expect(sessionSupports({ provider: 'wecom', capabilities: { history: 'true' } }, 'history')).toBe(false);
    expect(canRestartSession({ provider: 'wecom', status: 'working', cliId: 'codex', capabilities: { restart: false } })).toBe(false);
    expect(canRestartSession({ provider: 'wecom', status: 'working', cliId: 'codex', capabilities: { restart: true } })).toBe(true);
    for (const provider of [undefined, 'lark', 'feishu', 'wecom', 'other']) {
      expect(sessionSupports({ provider, capabilities: { history: false } }, 'history')).toBe(false);
      expect(sessionSupports({ provider, capabilities: { history: true } }, 'history')).toBe(true);
    }
    expect(sessionSupports({ provider: 'other' }, 'history')).toBe(false);
    expect(sessionSupports({ provider: 'lark' }, 'history')).toBe(true);

    const wecom = { provider: 'wecom', providerBotId: 'connection', sessionId: 'wecom:source-a:sid', status: 'working', chatType: 'single', chatDisplayName: '私聊' };
    const lark = { sessionId: 'legacy', status: 'working', larkAppId: 'connection' };
    expect(providerBotKey(wecom)).not.toBe(providerBotKey(lark));
    expect(isWecomSource(wecom)).toBe(true);
    expect(filterSessionRows([wecom, lark], { q: '', scope: '', status: '', adopt: '', bot: providerBotKey(wecom), chat: '', cli: '', showUnknownChats: true }, { keepClosed: false })).toEqual([wecom]);
    expect(sessionLocationText(wecom)).toContain(t('provider.wecom'));
    expect(sessionLocationText(wecom)).toContain(t('sessions.wecomDirectChat'));

    const loc = { origin: 'https://dashboard.example', protocol: 'https:', hostname: 'dashboard.example' };
    const row = { provider: 'wecom', sessionId: 'source:sid', webPort: 54321, proxyPort: 7891, terminalUrl: 'http://127.0.0.1:54321', capabilities: { terminal: true } };
    expect(sessionTerminalHref(row, loc)).toBeNull();
    expect(sessionTerminalHref({ ...row, terminalUrl: '//foreign.example/s/sid' }, loc)).toBeNull();
    expect(sessionTerminalHref({ ...row, terminalUrl: '/wecom-terminal/source/', capabilities: {} }, loc)).toBeNull();
    expect(sessionTerminalHref({ ...row, terminalUrl: '/wecom-terminal/source/' }, loc)).toBe('https://dashboard.example/wecom-terminal/source/');
  });

  it('gates navigation items, command-palette sources, and global actions by provider roster', () => {
    const entries = [{ id: 'groups' }, { id: 'monitoring' }, { id: 'sessions' }, { id: 'bot-defaults' }];
    expect(providerNavigationItems(entries, { loaded: false, wecomKnown: true, hasLarkBots: false, hasWecomBots: true, onlyWecom: false })).toEqual(entries);
    publishProviderRoster('lark', 0);
    publishProviderRoster('wecom', 1);
    expect(providerRosterSnapshot()).toMatchObject({ loaded: true, onlyWecom: true });
    expect(providerNavigationItems(entries).map(item => item.id)).toEqual(['monitoring', 'sessions', 'bot-defaults']);

    ui.authed = true;
    expect(buildBotDefaultsTabItems().map(item => item.primary.href)).toEqual([
      '#/bot-defaults?tab=common', '#/bot-defaults?tab=sessions', '#/bot-defaults?tab=security', '#/bot-defaults?tab=cards', '#/bot-defaults?tab=advanced',
    ]);
    const items = buildBotDefaultsSectionItems();
    expect(items.filter(item => !new URL(item.primary.href!, 'http://localhost').hash.includes('field=')).map(item => new URLSearchParams(item.primary.href!.split('?')[1]).get('section')))
      .toEqual(expect.arrayContaining(['agent', 'working-dir', 'role', 'session-mode', 'command-trigger', 'sandbox', 'card-behavior', 'backend', 'runtime-env']));
    expect(items.some(item => item.primary.href?.includes('section=steward'))).toBe(false);
    expect(items.some(item => item.primary.href?.includes('field=botDefaults.agentCli'))).toBe(true);
    expect(items.some(item => item.primary.href?.includes('field=botDefaults.agentModel'))).toBe(true);
    expect(items.some(item => item.primary.href?.includes('field=botDefaults.autoWorktree'))).toBe(true);

    const open = vi.fn();
    const fakeWin = { dispatchEvent: vi.fn(), location: { hash: '#/overview' } };
    vi.stubGlobal('window', fakeWin);
    expect(buildActionItems({ openCreateSession: open, openCreateBot: open, larkCreateSupported: !providerRosterSnapshot().onlyWecom }).filter(item => item.key.startsWith('action:create-')).map(item => item.key))
      .toEqual(['action:create-bot']);
    requestOpenCreateSession();
    expect(fakeWin.dispatchEvent).not.toHaveBeenCalled();
    expect(consumePendingCreateSession()).toBe(false);

    publishProviderRoster('lark', 1);
    expect(providerRosterSnapshot().onlyWecom).toBe(false);
    expect(providerNavigationItems(entries)).toEqual(entries);
    expect(buildActionItems({ openCreateSession: open, openCreateBot: open, larkCreateSupported: true }).filter(item => item.key.startsWith('action:create-'))).toHaveLength(2);
    requestOpenCreateSession();
    expect(fakeWin.dispatchEvent).toHaveBeenCalledTimes(1);
    expect(consumePendingCreateSession()).toBe(true);
  });
});

describe('overview cards, console URLs, customization tabs, doc-watches, login href, and webhook logs', () => {
  it('buildBotCards uses /api/groups cliId for a sessionless online bot', () => {
    __setGroupsSnapshotForTest({
      chats: [],
      bots: [{ larkAppId: 'cli_traex', botName: 'TraeX', botAvatarUrl: 'https://example.test/avatar.png', cliId: 'traex' }],
    });
    expect(buildBotCards([])).toEqual([expect.objectContaining({
      larkAppId: 'cli_traex', botName: 'TraeX', cliId: 'traex', online: true,
    })]);
  });

  it('larkConsoleUrl derives brand-aware Feishu/Lark console deep links and rejects non-cli IDs', () => {
    expect(larkConsoleUrl('cli_abc123', 'feishu')).toBe('https://open.feishu.cn/app/cli_abc123');
    expect(larkConsoleUrl('cli_abc123', 'lark')).toBe('https://open.larksuite.com/app/cli_abc123');
    expect(larkConsoleUrl('cli_abc123')).toBe('https://open.feishu.cn/app/cli_abc123');
    expect(larkConsoleUrl('cli_abc123', undefined)).toBe('https://open.feishu.cn/app/cli_abc123');
    expect(larkConsoleUrl('cli_abc123', 'bogus')).toBe('https://open.feishu.cn/app/cli_abc123');
    expect(larkConsoleUrl('local_headless', 'feishu')).toBeNull();
    expect(larkConsoleUrl('SomeBotName', 'lark')).toBeNull();
    expect(larkConsoleUrl(undefined, 'lark')).toBeNull();
    expect(larkConsoleUrl('', 'feishu')).toBeNull();
    expect(larkConsoleUrl('cli_a b', 'lark')).toBe('https://open.larksuite.com/app/cli_a%20b');
  });

  it('resolveCustomizationTab filters skills/unlisted stages for WeCom and preserves all Feishu tabs', () => {
    const feishuStages = ['new', 'followup', 'send'] as const;
    const wecomStages = ['new', 'followup'] as const;
    expect(resolveCustomizationTab('skills', 'wecom', wecomStages)).toBe('new');
    expect(resolveCustomizationTab('send', 'wecom', wecomStages)).toBe('new');
    expect(resolveCustomizationTab('followup', 'wecom', ['followup'])).toBe('followup');
    for (const tab of [...feishuStages, 'skills'] as const) expect(resolveCustomizationTab(tab, 'feishu', feishuStages)).toBe(tab);
    expect(resolveCustomizationTab('followup', 'wecom', wecomStages)).toBe('followup');
  });

  it('outcomeMeta classifies poll-circuit-open and poll-failed as error states', () => {
    const circuit = outcomeMeta('poll-circuit-open');
    expect(circuit.kind).toBe('error');
    expect(circuit.label).toContain('熔断');
    expect(outcomeMeta('poll-failed').kind).toBe('error');
  });

  it('dashboardLoginHref preserves valid workflow hashes and rejects unsafe/malformed URLs', () => {
    const base = 'https://platform.example/open/m-1?next=%2F%23%2F';
    expect(dashboardLoginHref(base, '#/workflows/run-1')).toBe('https://platform.example/open/m-1?next=%2F%23%2Fworkflows%2Frun-1');
    expect(dashboardLoginHref(base, '')).toBe(base);
    expect(dashboardLoginHref(base, '#evil')).toBe(base);
    expect(dashboardLoginHref(undefined, '#/workflows/run-1')).toBeUndefined();
    expect(dashboardLoginHref('javascript:alert(1)', '#/workflows/run-1')).toBeUndefined();
    expect(dashboardLoginHref('not a url', '#/workflows/run-1')).toBeUndefined();
  });

  it('webhook logs dashboard builds query params and routes both #/connectors/logs and #/webhook-logs', async () => {
    const params = buildWebhookLogSearchParams({ connectorId: 'conn_alerts', status: 'error', timeWindow: '24h', query: 'oc_target' }, 50);
    expect(params.get('connectorId')).toBe('conn_alerts');
    expect(params.get('status')).toBe('error');
    expect(params.get('q')).toBe('oc_target');
    expect(params.get('limit')).toBe('50');
    expect(params.get('offset')).toBe('50');
    expect(Date.parse(params.get('since') || '')).not.toBeNaN();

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
