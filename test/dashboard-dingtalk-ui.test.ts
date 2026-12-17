import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DingtalkConfigViewDto, DingtalkConnectionDto, DingtalkLogsDto,
} from '../src/im/dingtalk/contract/dashboard-dto.js';
import type { DingtalkApi } from '../src/dashboard/web/dingtalk-api.js';
import { createDingtalkStore, dingtalkStore } from '../src/dashboard/web/dingtalk-store.js';
import { DingtalkBotDefaultsCard, dingtalkConfigPatch, dingtalkConnectionLabel, dingtalkErrorText, dingtalkFailureText, dingtalkRuntimeReasonText } from '../src/dashboard/web/dingtalk-bot-defaults-card.js';
import { useDingtalkConnections } from '../src/dashboard/web/dingtalk-connections-section.js';
import { DashboardRequestError } from '../src/dashboard/web/dashboard-api.js';
import { BotDefaultsCard, BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { BotRosterRow } from '../src/dashboard/web/bot-profile-ui.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { MateCard, OverviewPage } from '../src/dashboard/web/overview-page.js';
import { SessionsPage } from '../src/dashboard/web/sessions-page.js';
import { buildBotCards, __setGroupsSnapshotForTest } from '../src/dashboard/web/overview.js';
import { publishProviderRosters, providerRosterSnapshot } from '../src/dashboard/web/provider-roster.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { messages as englishMessages } from '../src/i18n/en.js';
import { messages as chineseMessages } from '../src/i18n/zh.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const row: DingtalkConnectionDto = {
  id: 'c'.repeat(64), label: 'DingTalk sample', clientIdHint: '…def123', allowedUserCount: 2, adminCount: 1,
  configuration: 'ready', gateway: 'running', connection: 'connected', ownership: 'fleet',
  canStart: false, canStop: true, canRestart: true, restartState: 'unknown',
};
const config: DingtalkConfigViewDto = {
  id: row.id, revision: '2'.repeat(64), displayName: row.label,
  cli: 'codex', backend: 'pty', model: '', workingDirectory: '/host/work',
  groupSessionMode: 'per_user', hideLocalAddresses: true, allowedUsers: ['admin', 'staff'], admins: ['admin'],
  clientIdHint: row.clientIdHint, corpIdHint: '…corpid', robotCodeHint: '…robot', managedCorePort: 9000,
  credentialSource: 'env', secretEnvName: 'DINGTALK_CLIENT_SECRET',
  availableClis: ['codex', 'claude-code'], availableBackends: ['pty', 'tmux'],
  requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
};
const logResponse: DingtalkLogsDto = {
  id: row.id, source: 'gateway', lines: 100, sandboxHint: false,
  streams: { out: { status: 'ok', text: '<img onerror=alert(1)> log', truncated: true }, err: { status: 'missing', text: '', truncated: false } },
};
function transport(overrides: Partial<DingtalkApi> = {}): DingtalkApi {
  return {
    list: vi.fn(async () => ({ connections: [row] })),
    config: vi.fn(async () => config),
    patch: vi.fn(async () => ({ ...config, restartFieldsChanged: false, restartState: 'required' as const })),
    action: vi.fn(async () => ({ connection: row })),
    logs: vi.fn(async () => logResponse),
    ...overrides,
  };
}
let renderer: TestRenderer.ReactTestRenderer | undefined;
const originalAuth = { authed: ui.authed, hostTerminal: ui.hostTerminal };
function fakeWindow(hash = '#/bot-defaults') {
  const events = new EventTarget();
  return {
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash, pathname: '/', search: '' }, history: { replaceState() {} },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
}
async function mount(node: React.ReactElement) {
  await act(async () => { renderer = TestRenderer.create(node); });
  return renderer!;
}
async function mountCard(api = transport(), connection = row) {
  const client = createDingtalkStore(api, () => true);
  client.setAccess(true, 1);
  await client.refresh();
  await mount(React.createElement(DingtalkBotDefaultsCard, { connection, client }));
  return { client, api, page: renderer! };
}
beforeEach(() => {
  vi.stubGlobal('window', fakeWindow());
  vi.stubGlobal('location', window.location);
  vi.stubGlobal('history', window.history);
  vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, querySelector: () => null, addEventListener() {}, removeEventListener() {} });
  publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 0 });
  dingtalkStore.setAccess(false, 0);
  ui.authed = true;
  ui.hostTerminal = true;
});
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  dingtalkStore.setAccess(false, 0);
  publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 0 });
  __setGroupsSnapshotForTest({ bots: [], chats: [] });
  Object.assign(ui, originalAuth);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DingTalk custom profile', () => {
  it('uses only safe editable fields and CAS revision, never echoes read-only metadata in PATCH', async () => {
    const { page, api } = await mountCard();
    const names = page.root.findAll(node => ['input', 'textarea', 'select'].includes(node.type as string)).map(node => node.props.name);
    for (const forbidden of ['clientSecret', 'secretFile', 'secretEnv', 'clientId', 'admins', 'managedCorePort']) expect(names).not.toContain(forbidden);
    expect(page.root.findAllByType('form')).toHaveLength(1);
    await act(async () => {
      page.root.findByProps({ name: 'model' }).props.onChange({ currentTarget: { value: 'optional-model' } });
      page.root.findByProps({ name: 'allowedUsers' }).props.onChange({ currentTarget: { value: 'admin\nstaff\nstaff\nnew' } });
    });
    await act(async () => { page.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    expect(api.patch).toHaveBeenCalledWith(row.id, {
      revision: config.revision, displayName: config.displayName, cli: config.cli, backend: config.backend,
      model: 'optional-model', workingDirectory: config.workingDirectory, groupSessionMode: 'per_user',
      allowedUsers: ['admin', 'staff', 'new'], hideLocalAddresses: true,
    });
    expect(page.root.findByProps({ 'data-dingtalk-restart': 'required' })).toBeDefined();
  });

  it('rejects dropping an admin, shows CAS conflict without retry, and requires explicit reload', async () => {
    const api = transport({ patch: vi.fn(async () => { throw new DashboardRequestError('changed', 409, { error: 'dingtalk_configuration_changed' }); }) });
    const { page } = await mountCard(api);
    await act(async () => { page.root.findByProps({ name: 'allowedUsers' }).props.onChange({ currentTarget: { value: 'staff' } }); });
    await act(async () => { page.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    expect(api.patch).not.toHaveBeenCalled();
    await act(async () => { page.root.findByProps({ name: 'allowedUsers' }).props.onChange({ currentTarget: { value: 'admin\nstaff' } }); });
    await act(async () => { page.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(api.config).toHaveBeenCalledTimes(1);
    expect(page.root.findAllByProps({ role: 'alert' }).length).toBeGreaterThan(0);
    expect(page.root.findByProps({ name: 'allowedUsers' }).props.value).toBe('admin\nstaff');
  });

  it('disables all lifecycle controls while an operation is unconfirmed despite permissive can* flags', async () => {
    const connection: DingtalkConnectionDto = { ...row, canStart: true, operation: { action: 'restart', startedAt: 1, state: 'unconfirmed', timedOutAt: 10 } };
    const { page, api, client } = await mountCard(transport({ list: async () => ({ connections: [connection] }) }), connection);
    expect(page.root.findByProps({ 'data-dingtalk-operation': 'unconfirmed' })).toBeDefined();
    for (const action of ['start', 'stop', 'restart']) {
      const button = page.root.findByProps({ 'data-dingtalk-action': action });
      expect(button.props.disabled).toBe(true);
      await act(async () => { button.props.onClick(); });
    }
    expect(api.action).not.toHaveBeenCalled();
    expect(client.snapshot().connections[0].operation?.state).toBe('unconfirmed');
  });

  it('keeps logs available for invalid configuration; renders log text as text and reports per-stream status', async () => {
    const connection: DingtalkConnectionDto = { ...row, configuration: 'invalid', gateway: 'unknown', connection: 'unknown', canStop: false, canRestart: false };
    const api = transport({ list: async () => ({ connections: [connection] }) });
    const { page } = await mountCard(api, connection);
    expect(api.config).not.toHaveBeenCalled();
    expect(page.root.findAllByType('form')).toHaveLength(0);
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    expect(api.logs).toHaveBeenCalledWith(row.id, 'gateway', 100);
    const logs = page.root.findAllByType('pre');
    expect(logs[0].children).toEqual([logResponse.streams.out.text]);
    expect(logs[0].props.dangerouslySetInnerHTML).toBeUndefined();
    expect(logs).toHaveLength(2);
  });

  it('clears config and log views on access loss and rejects a late log response', async () => {
    let resolve!: (value: DingtalkLogsDto) => void;
    const api = transport({ logs: () => new Promise(done => { resolve = done; }) });
    const { page, client } = await mountCard(api);
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    await act(async () => { client.setAccess(false, 0); });
    expect(page.toJSON()).toBeNull();
    await act(async () => { resolve(logResponse); });
    expect(page.toJSON()).toBeNull();
    await act(async () => { client.setAccess(true, 1); });
    expect(page.root.findAllByType('pre')).toHaveLength(0);
  });

  it('does not let an old log source response replace the newly selected source', async () => {
    let resolve!: (value: DingtalkLogsDto) => void;
    const api = transport({ logs: () => new Promise(done => { resolve = done; }) });
    const { page } = await mountCard(api);
    await act(async () => { page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.onClick(); });
    await act(async () => { page.root.findByProps({ name: 'logSource' }).props.onChange({ currentTarget: { value: 'core' } }); });
    await act(async () => { resolve(logResponse); });
    expect(page.root.findAllByType('pre')).toHaveLength(0);
  });

  it('keeps sandbox configuration read-only, without hiding diagnostic logs', async () => {
    const connection = { ...row, notice: 'sandbox_readonly' as const, canStart: false, canStop: false, canRestart: false };
    const { page } = await mountCard(transport({ list: async () => ({ connections: [connection] }) }), connection);
    expect(page.root.findByType('fieldset').props.disabled).toBe(true);
    expect(page.root.findByProps({ 'data-dingtalk-read-logs': true }).props.disabled).toBe(false);
  });
});

describe('DingTalk overview and page integration', () => {
  function stubFetch(connectionCount = 1, registryFailure = false) {
    const urls: string[] = [];
    const lark = { larkAppId: 'cli_lark', botName: 'Lark sample', cliId: 'codex' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      let body: unknown = {};
      if (url === '/api/dingtalk/connections') {
        return new Response(JSON.stringify(registryFailure ? { error: 'dingtalk_registry_unavailable' } : { connections: [row] }), { status: registryFailure ? 409 : 200 });
      }
      if (url.endsWith(`/dingtalk/connections/${row.id}/config`)) body = config;
      else if (url === '/api/bots') body = { bots: connectionCount ? [] : [lark] };
      else if (url.startsWith('/api/groups')) body = { bots: connectionCount ? [] : [lark], chats: [] };
      else if (url.startsWith('/api/cli-options')) body = { options: [{ id: 'codex', label: 'Codex' }], models: [] };
      else if (url === '/api/agents') body = { agents: [], links: {} };
      return new Response(JSON.stringify(body));
    }));
    return urls;
  }
  it('shows unknown as neutral rather than offline, and never offers a terminal or session link', () => {
    const card = {
      botName: row.label, provider: 'dingtalk' as const, providerBotId: row.id,
      dingtalk: { ...row, gateway: 'unknown' as const, connection: 'unknown' as const },
      cliId: '', online: false, sessions: [], active: [], busy: [], attention: [], lastActiveAt: 0,
    };
    const html = renderToStaticMarkup(React.createElement(MateCard, { card }));
    expect(html).toContain('data-dingtalk-status="unknown"');
    expect(html).not.toContain('mate-off');
    expect(html).not.toContain('orb-dot-off');
    expect(html).not.toContain('tag-ok');
    expect(html).toContain('#/bot-defaults?provider=dingtalk');
    expect(html).not.toContain('#/sessions');
    expect(html).not.toContain('terminal');
  });

  it('hides the actual Sessions page create button for pure DingTalk and WeCom plus DingTalk', () => {
    for (const wecom of [0, 1]) {
      publishProviderRosters({ lark: 0, wecom, dingtalk: 1 });
      expect(renderToStaticMarkup(React.createElement(SessionsPage))).not.toContain('create-session-btn');
    }
    publishProviderRosters({ lark: 1, wecom: 1, dingtalk: 1 });
    expect(renderToStaticMarkup(React.createElement(SessionsPage))).toContain('create-session-btn');
  });

  it('keeps DingTalk out of session aggregation, including unexpected DingTalk session rows', async () => {
    stubFetch();
    __setGroupsSnapshotForTest({ bots: [], chats: [] });
    dingtalkStore.setAccess(true, 1);
    await dingtalkStore.refresh();
    const cards = buildBotCards([{ provider: 'dingtalk', providerBotId: row.id, sessionId: 'unexpected', status: 'working' }]);
    const card = cards.find(value => value.provider === 'dingtalk')!;
    expect(card.online).toBe(true);
    expect(card.sessions).toEqual([]);
    expect(card.larkAppId).toBeUndefined();
  });

  it('renders the custom config card for a pure DingTalk deployment without model or session probes', async () => {
    const urls = stubFetch();
    publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 1 });
    dingtalkStore.setAccess(true, 1);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(1);
    expect(page.root.findAllByType(BotDefaultsCard)).toHaveLength(0);
    const selector = page.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!;
    expect(selector.props.value).toBe(`dingtalk:${row.id}`);
    expect(urls.filter(url => /models|terminal|\/api\/sessions\/|\/api\/wecom\//.test(url))).toEqual([]);
  });

  it('lands DingTalk links on the custom card in a mixed deployment and permits switching back to Lark', async () => {
    stubFetch(0);
    window.location.hash = `#/bot-defaults?provider=dingtalk&bot=${row.id}`;
    publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 1 });
    dingtalkStore.setAccess(true, 1);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(1);
    expect(page.root.findAllByType(BotDefaultsCard)).toHaveLength(0);
    const selector = page.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!;
    await act(async () => selector.props.onChange('lark:cli_lark'));
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(0);
    expect(page.root.findAllByType(BotDefaultsCard)).toHaveLength(1);
  });

  it('clears the DingTalk card when a hashchange navigates back to a Lark bot deep link', async () => {
    stubFetch(0);
    window.location.hash = `#/bot-defaults?provider=dingtalk&bot=${row.id}`;
    publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 1 });
    dingtalkStore.setAccess(true, 1);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(1);
    expect(page.root.findAllByType(BotDefaultsCard)).toHaveLength(0);
    // Browser back/forward or an external deep link fires hashchange to a plain Lark hash.
    await act(async () => {
      window.location.hash = '#/bot-defaults?bot=cli_lark';
      window.dispatchEvent(new Event('hashchange'));
      await Promise.resolve();
    });
    expect(page.root.findAllByType(DingtalkBotDefaultsCard)).toHaveLength(0);
    expect(page.root.findAllByType(BotDefaultsCard)).toHaveLength(1);
    const selector = page.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!;
    expect(selector.props.value).toBe('lark:cli_lark');
  });

  it('preserves a registry warning and known roster rather than showing an empty deployment', async () => {
    stubFetch(1, true);
    publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 1 });
    dingtalkStore.setAccess(true, 1);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(providerRosterSnapshot().hasDingtalkBots).toBe(true);
    expect(page.root.findAllByProps({ role: 'alert' }).length).toBeGreaterThan(0);
    expect(page.root.findAll(node => node.type === 'p' && node.props.className === 'empty')).toEqual([]);
  });

  it('makes zero DingTalk requests on existing Lark pages and during polling without DingTalk', async () => {
    vi.useFakeTimers();
    const urls = stubFetch(0);
    await mount(React.createElement(BotDefaultsPage));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(urls.filter(url => url.startsWith('/api/dingtalk/'))).toEqual([]);
    await act(async () => renderer!.unmount());
    await mount(React.createElement(OverviewPage));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(urls.filter(url => url.startsWith('/api/dingtalk/'))).toEqual([]);
  });

  it('does not poll in a hidden tab, resumes polling to settle running operations', async () => {
    vi.useFakeTimers();
    const api = transport();
    const client = createDingtalkStore(api, () => true);
    client.setAccess(true, 1);
    function Observe() { useDingtalkConnections(client); return null; }
    await mount(React.createElement(Observe));
    (document as any).hidden = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(api.list).toHaveBeenCalledTimes(1);
    (document as any).hidden = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('has translated error handling in both locales, with a safe fallback for unknown server errors', () => {
    for (const locale of ['zh', 'en'] as const) {
      const tr = createDashboardTranslator(locale);
      expect(dingtalkErrorText('dingtalk_registry_unavailable', tr)).not.toContain('dingtalk.error.');
      expect(dingtalkErrorText('unexpected_sensitive_server_text', tr)).not.toContain('unexpected_sensitive_server_text');
      expect(tr('dingtalk.restart.unknown')).not.toBe(tr('dingtalk.restart.none'));
    }
    const patch = dingtalkConfigPatch(config, 'admin');
    expect(Object.keys(patch)).not.toContain('secretEnvName');
  });
  it.each([
    'dingtalk_configuration_write_unconfirmed', 'dingtalk_working_directory_unavailable',
    'dingtalk_invalid_log_query', 'dingtalk_body_too_large', 'dingtalk_invalid_json',
    'dingtalk_not_found', 'dingtalk_operation_failed', 'control_origin_forbidden',
  ])('renders %s in each requested language without falling back to a key, Chinese or a generic retry', code => {
    const key = `dingtalk.error.${code}`;
    expect(englishMessages[key]).not.toBe(chineseMessages[key]);
    for (const [locale, messages] of [['zh', chineseMessages], ['en', englishMessages]] as const) {
      const tr = createDashboardTranslator(locale);
      const text = dingtalkErrorText(code, tr);
      expect(text).toBe(messages[key]);
      expect(text).not.toBe(key);
      expect(text).not.toBe(dingtalkErrorText('unrecognized_server_error', tr));
      if (code === 'dingtalk_configuration_write_unconfirmed') {
        expect(text).toMatch(locale === 'zh' ? /重新加载.*核对/ : /reload.*(check|compare|verify)/i);
        expect(text).toMatch(locale === 'zh' ? /不要.*重试|勿.*重试/ : /do not retry/i);
      }
    }
  });

  it('localizes every lifecycle failure reason and runtime code in both locales', () => {
    const failureReasons = ['not_found', 'unmanaged_instance', 'fleet_down', 'stop_unconfirmed',
      'start_unconfirmed', 'unconfirmed', 'cli_failed', 'cli_output_invalid', 'cli_unavailable'];
    const runtimeReasons = ['configuration_or_state_unavailable', 'runtime_failed', 'drain_unconfirmed',
      'core_stop_unconfirmed'];
    for (const locale of ['zh', 'en'] as const) {
      const tr = createDashboardTranslator(locale);
      for (const reason of failureReasons) {
        const text = dingtalkFailureText(reason, tr);
        expect(text).toBe(tr(`dingtalk.failure.${reason}`));
        expect(text).not.toContain('dingtalk.failure.');
      }
      expect(dingtalkFailureText('future_reason_code', tr)).toBe(tr('dingtalk.failure.unknown'));
      for (const reason of runtimeReasons) {
        expect(dingtalkRuntimeReasonText(reason, tr)).toBe(tr(`dingtalk.runtimeReason.${reason}`));
      }
      expect(dingtalkRuntimeReasonText('some_future_runtime_code', tr)).toBe('some_future_runtime_code');
      if (locale === 'en') {
        for (const reason of failureReasons) {
          expect(/[一-鿿]/.test(dingtalkFailureText(reason, tr))).toBe(false);
        }
        expect(/[一-鿿]/.test(dingtalkRuntimeReasonText('runtime_failed', tr))).toBe(false);
      } else {
        expect(dingtalkFailureText('fleet_down', tr)).toContain('Fleet');
      }
    }
  });

  it('renders the translated failure reason instead of the backend fixed Chinese message', async () => {
    const backendMessage = '生命周期操作未确认，请检查宿主日志。';
    const connection: DingtalkConnectionDto = {
      ...row,
      lastFailure: { action: 'restart', reason: 'fleet_down', message: backendMessage, at: 1 },
      lastRuntimeReason: 'configuration_or_state_unavailable',
    };
    const { page } = await mountCard(
      transport({ list: async () => ({ connections: [connection] }) }), connection,
    );
    const tr = createDashboardTranslator('zh');
    const alertTree = JSON.stringify(page.root.findAllByProps({ role: 'alert' }).map(node => node.children));
    expect(alertTree).toContain(tr('dingtalk.failure.fleet_down'));
    expect(alertTree).not.toContain(backendMessage);
    expect(JSON.stringify(page.toJSON())).toContain(tr('dingtalk.runtimeReason.configuration_or_state_unavailable'));
  });

  it('localizes unreadable configuration labels across card, roster, and overview in both locales', async () => {
    const invalidRow: DingtalkConnectionDto = {
      ...row, configuration: 'invalid', label: 'DingTalk',
      gateway: 'unknown', connection: 'unknown', ownership: 'unknown',
      canStart: false, canStop: false, canRestart: false, restartState: 'unknown',
    };
    const zhTr = createDashboardTranslator('zh');
    const enTr = createDashboardTranslator('en');
    expect(dingtalkConnectionLabel(invalidRow, zhTr)).toBe(zhTr('dingtalk.invalidLabel'));
    expect(dingtalkConnectionLabel(invalidRow, enTr)).toBe(enTr('dingtalk.invalidLabel'));
    expect(/[一-鿿]/.test(dingtalkConnectionLabel(invalidRow, enTr))).toBe(false);
    expect(dingtalkConnectionLabel(row, enTr)).toBe(row.label);

    const prevLocale = ui.locale;
    ui.setLocale('en');
    try {
      const api = transport({ list: async () => ({ connections: [invalidRow] }) });
      const { page: cardPage } = await mountCard(api, invalidRow);
      const cardText = JSON.stringify(cardPage.toJSON());
      expect(cardText).toContain(enTr('dingtalk.invalidLabel'));
      expect(cardText).not.toContain('钉钉配置不可读');

      const rosterHtml = renderToStaticMarkup(React.createElement(BotRosterRow, {
        id: `dingtalk:${invalidRow.id}`,
        name: dingtalkConnectionLabel(invalidRow, enTr),
        subtitle: `${enTr('provider.dingtalk')} · ${enTr('dingtalk.connection.unknown')}`,
        avatar: null,
        selected: true,
        onSelect: () => {},
      }));
      expect(rosterHtml).toContain(enTr('dingtalk.invalidLabel'));
      expect(rosterHtml).not.toContain('钉钉配置不可读');

      // Exercise the real BotDefaultsPage roster + detail card in English.
      vi.stubGlobal('fetch', vi.fn(async (input: string) => {
        if (input === '/api/dingtalk/connections') return { ok: true, status: 200, json: async () => ({ connections: [invalidRow] }) };
        return { ok: true, status: 200, json: async () => ({}) };
      }));
      publishProviderRosters({ lark: 0, wecom: 0, dingtalk: 1 });
      dingtalkStore.setAccess(true, 1);
      await dingtalkStore.refresh();
      const defaultsPage = await mount(React.createElement(BotDefaultsPage));
      const defaultsText = JSON.stringify(defaultsPage.toJSON());
      expect(defaultsText).toContain(enTr('dingtalk.invalidLabel'));
      expect(defaultsText).not.toContain('钉钉配置不可读');

      const overviewHtml = renderToStaticMarkup(React.createElement(MateCard, {
        card: {
          botName: invalidRow.label, provider: 'dingtalk', providerBotId: invalidRow.id, dingtalk: invalidRow,
          cliId: '', online: false, sessions: [], active: [], busy: [], attention: [], lastActiveAt: 0,
        },
      }));
      expect(overviewHtml).toContain(enTr('dingtalk.invalidLabel'));
      expect(overviewHtml).not.toContain('钉钉配置不可读');
    } finally {
      ui.setLocale(prevLocale);
    }
  });
});
