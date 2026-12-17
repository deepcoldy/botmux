import React, { type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AutostartCard,
  currentBrowserOrigin,
  GroupNamePrefixRow,
  HostOverloadAlertSettingsEditor,
  HttpProxyRow,
  isValidHttpProxy,
  isValidOAuthRedirectBase,
  OAuthRedirectBaseRow,
  parseSettings,
  parseSettingsPlatforms,
  SettingsBody,
  SettingsNav,
  SettingsPage,
  SessionTmpIdleMaxDaysRow,
  SessionTmpRootRow,
  TimeZoneRow,
  UpdateBadge,
  UpdateCard,
  WorktreeRootRow,
} from '../src/dashboard/web/settings-page.js';
import { SETTINGS_SECTIONS } from '../src/dashboard/web/settings-sections.js';
import { DropdownMenu, FieldTitle, type DropdownOption } from '../src/dashboard/web/dashboard-components.js';
import { confirmLocalForceUpdate, localForceUpdateError } from '../src/dashboard/web/update-action.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { ui } from '../src/dashboard/web/ui.js';
import { normalizeHttpProxy } from '../src/dashboard/settings-write-applier.js';
import { TASK_ROUTING_CHANGED_EVENT } from '../src/dashboard/web/task-routing-model.js';
import { cachedCardBrandLabelEnabled } from '../src/dashboard/web/settings-snapshot.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
function mount(element: React.ReactElement): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(element); });
  activeRenderers.push(renderer);
  return renderer;
}

afterEach(() => {
  for (const r of activeRenderers.splice(0)) act(() => r.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('UpdateCard & UpdateBadge controls', () => {
  function renderUpdateCard(status: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
    const onInstallRelease = vi.fn();
    const onForceUpdate = vi.fn();
    const renderer = mount(React.createElement(UpdateCard, {
      canWrite: true, statusError: null, changelog: null, changelogOpen: false,
      changelogOk: true, changelogRateLimited: false, releasesUrl: '', busy: false, message: null,
      onCheck: vi.fn(), onToggleChangelog: vi.fn(), onUpdate: vi.fn(), onForceUpdate,
      onRestart: vi.fn(), onInstallRelease,
      status: {
        current: '3.59.27', latest: '3.59.27', behind: false, cliBehind: false, cliUpdates: [],
        localDevInstall: true, localDevUpdatable: false, sourceReleaseAvailable: true,
        updateSupported: false, updateManager: 'unknown', updateCommand: null,
        node: { ok: true, version: '22.20.0', required: '22' }, installs: { entries: [], multiple: false },
        ...status,
      } as any,
      ...overrides,
    }));
    return { renderer, onInstallRelease, onForceUpdate };
  }

  it('source release recovery control handles actionable, disabled, hidden, and pending states', () => {
    const { renderer, onInstallRelease } = renderUpdateCard();
    expect(renderer.root.findByProps({ 'data-up': 'update' }).props.disabled).toBe(true);
    const button = renderer.root.findByProps({ 'data-up': 'install-release' });
    expect(button.props.disabled).toBe(false);
    act(() => { button.props.onClick(); });
    expect(onInstallRelease).toHaveBeenCalledTimes(1);

    expect(renderUpdateCard({ latest: null }).renderer.root.findByProps({ 'data-up': 'install-release' }).props.disabled).toBe(true);
    expect(renderUpdateCard({}, { busy: true }).renderer.root.findByProps({ 'data-up': 'install-release' }).props.disabled).toBe(true);
    for (const fixture of [renderUpdateCard({ sourceReleaseAvailable: false }), renderUpdateCard({}, { canWrite: false })]) {
      expect(fixture.renderer.root.findAllByProps({ 'data-up': 'install-release' })).toHaveLength(0);
    }
    const pending = renderUpdateCard({ sourceReleaseAvailable: false, sourceReleasePending: true }).renderer;
    expect(pending.root.findAllByProps({ 'data-source-release-pending': true })).toHaveLength(1);
    expect(pending.root.findByProps({ 'data-up': 'restart' }).props.disabled).toBe(false);

    // 真实待重启载荷中后端策略被特判为 self-replace：updateSupported 仍为 true、
    // localDevInstall 为 false。更新按钮必须仅凭 sourceReleasePending 禁用，
    // 检查更新 / 更新日志 / 重启入口保持可用。
    const pendingReal = renderUpdateCard({
      sourceReleaseAvailable: false, sourceReleasePending: true,
      localDevInstall: false, updateSupported: true,
    }).renderer;
    expect(pendingReal.root.findByProps({ 'data-up': 'update' }).props.disabled).toBe(true);
    expect(pendingReal.root.findByProps({ 'data-up': 'check' }).props.disabled).toBe(false);
    expect(pendingReal.root.findByProps({ 'data-up': 'changelog' }).props.disabled).toBe(false);
    expect(pendingReal.root.findByProps({ 'data-up': 'restart' }).props.disabled).toBe(false);
  });

  it('UpdateBadge distinguishes mirror fallback from authoritative public latest in zh and en', () => {
    const renderBadge = (status: Record<string, unknown>, locale: 'zh' | 'en' = 'zh'): string => {
      vi.spyOn(ui, 't').mockImplementation(createDashboardTranslator(locale));
      return renderToStaticMarkup(React.createElement(UpdateBadge, {
        status: { current: '3.47.0', latest: '3.47.0', latestSource: 'public', behind: false, ...status } as any,
      }));
    };
    expect(renderBadge({ latestSource: 'configured-fallback' })).toContain('已是当前镜像源最新版（公共源暂不可用）');
    expect(renderBadge({ latestSource: 'configured-fallback' })).not.toContain('已是最新版本');
    expect(renderBadge({ latest: '3.48.0', latestSource: 'configured-fallback', behind: true })).toContain('镜像源可更新至 v3.48.0（公共源暂不可用）');
    expect(renderBadge({})).toContain('已是最新版本');
    expect(renderBadge({ latest: '3.48.0', behind: true })).toContain('发现新版本 v3.48.0');
    expect(renderBadge({ latestSource: 'configured-fallback' }, 'en')).toContain('Up to date on the configured mirror');
  });

  it('force update confirmation translates error codes, gates single-use tokens, and renders only for operable local installs', async () => {
    const tr = createDashboardTranslator('en');
    const preview = {
      ok: true, token: 'confirmation', dir: '/source', target: 'refs/remotes/origin/master',
      targetHead: '0123456789abcdef', status: ' M feature.txt\n?? draft.txt', localCommits: '1234567 custom feature',
    };

    for (const code of ['local_update_shared_deps', 'local_update_untracked_directory'] as const) {
      for (const locale of ['zh', 'en'] as const) {
        const translate = createDashboardTranslator(locale);
        const expected = translate(`update.${code}`);
        expect(expected).not.toBe(`update.${code}`);
        expect(localForceUpdateError({ error: code, detail: 'raw filesystem error' }, translate)).toBe(expected);
        const confirmImpl = vi.fn();
        await expect(confirmLocalForceUpdate(
          vi.fn().mockResolvedValue(Response.json({ error: code, detail: 'raw filesystem error' }, { status: 409 })),
          confirmImpl, translate,
        )).rejects.toThrow(expected);
        expect(confirmImpl).not.toHaveBeenCalled();
      }
    }

    for (const accepted of [false, true]) {
      const fetchImpl = vi.fn().mockResolvedValue(Response.json(preview));
      const confirmImpl = vi.fn().mockResolvedValue(accepted);
      await expect(confirmLocalForceUpdate(fetchImpl, confirmImpl, tr)).resolves.toBe(accepted ? preview.token : null);
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('/api/update/local-dev/preview', { method: 'POST' });
      expect(confirmImpl).toHaveBeenCalledWith(expect.objectContaining({ danger: true, message: expect.stringContaining('draft.txt') }));
      expect(confirmImpl.mock.calls[0][0].message).toContain('custom feature');
      expect(confirmImpl.mock.calls[0][0].message).toContain('/source');
    }

    const confirmFail = vi.fn();
    await expect(confirmLocalForceUpdate(
      vi.fn().mockResolvedValue(Response.json({ error: 'local_update_preview_stale' }, { status: 409 })),
      confirmFail, tr,
    )).rejects.toThrow();
    expect(confirmFail).not.toHaveBeenCalled();

    for (const mode of ['local', 'global', 'readonly', 'busy'] as const) {
      const { renderer, onForceUpdate } = renderUpdateCard(
        { current: '3.56.0', latest: '3.56.0', localDevInstall: mode !== 'global', localDevUpdatable: true, updateSupported: true, updateCommand: 'update' },
        { canWrite: mode !== 'readonly', busy: mode === 'busy' },
      );
      const buttons = renderer.root.findAll(node => node.type === 'button' && node.props['data-up'] === 'force-update');
      if (mode === 'global' || mode === 'readonly') expect(buttons).toHaveLength(0);
      else {
        expect(buttons).toHaveLength(1);
        expect(buttons[0].props.disabled).toBe(mode === 'busy');
        if (mode === 'local') { await act(async () => buttons[0].props.onClick()); expect(onForceUpdate).toHaveBeenCalledOnce(); }
      }
    }
  });
});

describe('GroupNamePrefixRow & WorktreeRootRow', () => {
  it('GroupNamePrefixRow edits, previews, clears, rejects whitespace-only, respects disabled, and syncs server value', () => {
    const onSave = vi.fn();
    const r = mount(React.createElement(GroupNamePrefixRow, { value: '', disabled: false, onSave }));
    const input = () => r.root.findByType('input');
    const saveBtn = () => r.root.findByProps({ className: 'page-primary-action' });
    const preview = () => r.root.findByProps({ 'data-group-name-prefix-preview': true }).children.join('');

    act(() => input().props.onChange({ currentTarget: { value: '[AI] ' } }));
    expect(preview()).toContain('[AI] ');
    expect(saveBtn().props.disabled).toBe(false);
    act(() => saveBtn().props.onClick());
    expect(onSave).toHaveBeenCalledWith('[AI] ');

    onSave.mockClear();
    act(() => input().props.onChange({ currentTarget: { value: '   ' } }));
    expect(saveBtn().props.disabled).toBe(true);
    act(() => saveBtn().props.onClick());
    expect(onSave).not.toHaveBeenCalled();

    act(() => input().props.onChange({ currentTarget: { value: 'unsaved' } }));
    act(() => r.update(React.createElement(GroupNamePrefixRow, { value: 'AI讨论·', disabled: false, onSave })));
    expect(input().props.value).toBe('AI讨论·');
    expect(saveBtn().props.disabled).toBe(true);

    act(() => input().props.onChange({ currentTarget: { value: '' } }));
    act(() => saveBtn().props.onClick());
    expect(onSave).toHaveBeenCalledWith('');

    const ro = mount(React.createElement(GroupNamePrefixRow, { value: 'AI讨论·', disabled: true, onSave: vi.fn() }));
    expect(ro.root.findByType('input').props.disabled).toBe(true);
    expect(ro.root.findByProps({ className: 'page-primary-action' }).props.disabled).toBe(true);
  });

  it('WorktreeRootRow trims on button/Enter, clears, displays saved directory only, and disables unchanged/readonly', () => {
    const onSave = vi.fn();
    const r = mount(React.createElement(WorktreeRootRow, { value: '', disabled: false, onSave }));
    const input = () => r.root.findByType('input');
    const saveBtn = () => r.root.findByProps({ className: 'page-primary-action' });
    const hint = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findByProps({ 'data-worktree-root-hint': true }).children.join('');

    act(() => input().props.onChange({ currentTarget: { value: ' /data00/worktrees ' } }));
    act(() => saveBtn().props.onClick());
    act(() => input().props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() }));
    expect(onSave.mock.calls).toEqual([['/data00/worktrees'], ['/data00/worktrees']]);

    const saved = mount(React.createElement(WorktreeRootRow, { value: '/data00/worktrees', disabled: false, onSave }));
    expect(saved.root.findByProps({ className: 'page-primary-action' }).props.disabled).toBe(true);
    act(() => saved.root.findByType('input').props.onChange({ currentTarget: { value: ' /data00/worktrees ' } }));
    expect(saved.root.findByProps({ className: 'page-primary-action' }).props.disabled).toBe(true);
    act(() => saved.root.findByType('input').props.onChange({ currentTarget: { value: '/elsewhere' } }));
    expect(hint(saved)).toContain('/data00/worktrees');
    expect(hint(saved)).not.toContain('/elsewhere');
    expect(hint(r)).not.toContain('/data00/worktrees');
    act(() => saved.root.findByType('input').props.onChange({ currentTarget: { value: '' } }));
    act(() => saved.root.findByProps({ className: 'page-primary-action' }).props.onClick());
    expect(onSave).toHaveBeenLastCalledWith('');

    const ro = mount(React.createElement(WorktreeRootRow, { value: '', disabled: true, onSave: vi.fn() }));
    expect(ro.root.findByType('input').props.disabled).toBe(true);
    expect(ro.root.findByProps({ className: 'page-primary-action' }).props.disabled).toBe(true);
  });
});

describe('Multi-topic default in settings parse', () => {
  it('resolves an absent/non-boolean multiTopic.enabled to off and preserves explicit true', () => {
    expect(parseSettings({}).multiTopic?.enabled).toBe(false);
    expect(parseSettings({ multiTopic: {} }).multiTopic?.enabled).toBe(false);
    expect(parseSettings({ multiTopic: { enabled: 'yes' } }).multiTopic?.enabled).toBe(false);
    expect(parseSettings({ multiTopic: { enabled: false } }).multiTopic?.enabled).toBe(false);
    expect(parseSettings({ multiTopic: { enabled: true } }).multiTopic?.enabled).toBe(true);
  });
});

describe('Session temporary directory settings', () => {
  it('parses safe defaults and persisted values', () => {
    expect(parseSettings({}).sessionTmpRoot).toBe('');
    expect(parseSettings({}).sessionTmpIdleMaxDays).toBe(0);
    expect(parseSettings({ sessionTmpRoot: '/data00/session-tmp', sessionTmpIdleMaxDays: 7 })).toMatchObject({
      sessionTmpRoot: '/data00/session-tmp', sessionTmpIdleMaxDays: 7,
    });
    expect(parseSettings({ sessionTmpRoot: 42, sessionTmpIdleMaxDays: -1 })).toMatchObject({
      sessionTmpRoot: '', sessionTmpIdleMaxDays: 0,
    });
  });

  it('edits and clears the backing root while showing only the saved value', () => {
    const onSave = vi.fn();
    const r = mount(React.createElement(SessionTmpRootRow, { value: '', disabled: false, onSave }));
    const input = () => r.root.findByProps({ 'data-input': 'sessionTmpRoot' });
    const save = () => r.root.findByProps({ 'data-action': 'session-tmp-root-save' });
    expect(save().props.disabled).toBe(true);
    act(() => input().props.onChange({ currentTarget: { value: ' /data00/session-tmp ' } }));
    act(() => save().props.onClick());
    expect(onSave).toHaveBeenCalledWith('/data00/session-tmp');
    act(() => r.update(React.createElement(SessionTmpRootRow, { value: '/data00/session-tmp', disabled: false, onSave })));
    expect(r.root.findByProps({ 'data-session-tmp-root-hint': true }).children.join('')).toContain('/data00/session-tmp');
    act(() => input().props.onChange({ currentTarget: { value: '' } }));
    act(() => input().props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() }));
    expect(onSave).toHaveBeenLastCalledWith('');
  });

  it('accepts non-negative integer days, saves zero as off, and rejects invalid drafts', () => {
    const onSave = vi.fn();
    const r = mount(React.createElement(SessionTmpIdleMaxDaysRow, { value: 0, disabled: false, onSave }));
    const input = () => r.root.findByProps({ 'data-input': 'sessionTmpIdleMaxDays' });
    const save = () => r.root.findByProps({ 'data-action': 'session-tmp-idle-save' });
    expect(save().props.disabled).toBe(true);
    for (const invalid of ['', '-1', '1.5']) {
      act(() => input().props.onChange({ currentTarget: { value: invalid } }));
      expect(save().props.disabled).toBe(true);
      act(() => save().props.onClick());
    }
    expect(onSave).not.toHaveBeenCalled();
    act(() => input().props.onChange({ currentTarget: { value: '7' } }));
    act(() => save().props.onClick());
    expect(onSave).toHaveBeenCalledWith(7);
    act(() => r.update(React.createElement(SessionTmpIdleMaxDaysRow, { value: 7, disabled: false, onSave })));
    act(() => input().props.onChange({ currentTarget: { value: '0' } }));
    act(() => save().props.onClick());
    expect(onSave).toHaveBeenLastCalledWith(0);
  });
});

describe('HttpProxyRow & OAuthRedirectBaseRow', () => {
  it('HttpProxyRow matches server-side normalizeHttpProxy and saves/validates/clears', () => {
    for (const value of [
      'http://127.0.0.1:7890', 'http://[::1]:3128', 'http://user:p%40ss@[2001:db8::1]:3128/',
      'https://proxy.example.com:8443/', 'http://user:p%40ss@proxy.example.com:8080',
      '127.0.0.1:7890', 'socks5://127.0.0.1:1080', 'http://127.0.0.1:7890/proxy',
      'http://127.0.0.1:7890?x=1', 'http://',
    ]) {
      expect(isValidHttpProxy(value), value).toBe(normalizeHttpProxy(value) !== null);
    }

    const onSave = vi.fn();
    const r = mount(React.createElement(HttpProxyRow, { value: '', disabled: false, onSave }));
    const input = () => r.root.findByProps({ 'data-input': 'httpProxy' });
    const saveBtn = () => r.root.findByProps({ 'data-action': 'http-proxy-save' });
    const hint = () => r.root.findByProps({ 'data-http-proxy-hint': true }).children.join('');

    expect(hint()).toContain('HTTPS_PROXY');
    expect(saveBtn().props.disabled).toBe(true);
    act(() => input().props.onChange({ currentTarget: { value: ' http://127.0.0.1:7890/ ' } }));
    expect(saveBtn().props.disabled).toBe(false);
    act(() => saveBtn().props.onClick());
    expect(onSave).toHaveBeenCalledWith('http://127.0.0.1:7890');

    onSave.mockClear();
    act(() => input().props.onChange({ currentTarget: { value: 'socks5://127.0.0.1:1080' } }));
    expect(saveBtn().props.disabled).toBe(true);
    expect(hint()).toContain('http://');
    act(() => saveBtn().props.onClick());
    expect(onSave).not.toHaveBeenCalled();

    const clear = mount(React.createElement(HttpProxyRow, { value: 'http://127.0.0.1:7890', disabled: false, onSave }));
    act(() => clear.root.findByProps({ 'data-input': 'httpProxy' }).props.onChange({ currentTarget: { value: '' } }));
    act(() => clear.root.findByProps({ 'data-action': 'http-proxy-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledWith('');
  });

  it('OAuthRedirectBaseRow validates bare origins, reads browser origin, saves/clears, and respects disabled', () => {
    for (const valid of ['https://botmux.example.com', 'https://botmux.example.com/', 'http://10.1.2.3:7891', 'HTTPS://Botmux.Example.COM']) {
      expect(isValidOAuthRedirectBase(valid), valid).toBe(true);
    }
    for (const bad of ['botmux.example.com', 'ftp://botmux.example.com', 'https://botmux.example.com/x', 'https://botmux.example.com?a=1', 'https://botmux.example.com#a', 'https://user:pw@botmux.example.com', 'http://', '']) {
      expect(isValidOAuthRedirectBase(bad), bad).toBe(false);
    }

    vi.stubGlobal('location', { href: 'https://m-abc.platform.example/settings?tab=access#x' });
    expect(currentBrowserOrigin()).toBe('https://m-abc.platform.example');
    vi.stubGlobal('location', undefined);
    expect(currentBrowserOrigin()).toBe('');
    vi.stubGlobal('location', { href: 'file:///home/me/dashboard.html' });
    expect(currentBrowserOrigin()).toBe('');
    vi.stubGlobal('location', { href: 'about:blank' });
    expect(currentBrowserOrigin()).toBe('');

    const onSave = vi.fn();
    vi.stubGlobal('location', { href: 'https://m-abc.platform.example/settings' });
    const r = mount(React.createElement(OAuthRedirectBaseRow, {
      value: '', effectiveOAuthRedirectBase: null, oauthRedirectBaseSource: 'loopback', disabled: false, onSave,
    }));
    const input = () => r.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    const saveBtn = () => r.root.findByProps({ 'data-action': 'oauth-redirect-base-save' });
    const useCur = () => r.root.findByProps({ 'data-action': 'oauth-redirect-base-use-current' });
    const hint = () => r.root.findByProps({ 'data-oauth-redirect-base-preview': true }).children.join('');

    act(() => input().props.onChange({ currentTarget: { value: '  https://botmux.example.com/  ' } }));
    expect(hint()).toContain('https://botmux.example.com/oauth/callback');
    act(() => saveBtn().props.onClick());
    expect(onSave).toHaveBeenCalledWith('https://botmux.example.com');

    onSave.mockClear();
    act(() => input().props.onChange({ currentTarget: { value: 'https://botmux.example.com/sub/path' } }));
    expect(saveBtn().props.disabled).toBe(true);
    expect(hint()).toContain('路径');
    act(() => saveBtn().props.onClick());
    expect(onSave).not.toHaveBeenCalled();

    act(() => useCur().props.onClick());
    expect(input().props.value).toBe('https://m-abc.platform.example');
    act(() => saveBtn().props.onClick());
    expect(onSave).toHaveBeenCalledWith('https://m-abc.platform.example');

    const clear = mount(React.createElement(OAuthRedirectBaseRow, {
      value: 'https://botmux.example.com', effectiveOAuthRedirectBase: 'https://botmux.example.com',
      oauthRedirectBaseSource: 'manual', disabled: false, onSave,
    }));
    act(() => clear.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.onChange({ currentTarget: { value: '' } }));
    expect(clear.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.disabled).toBe(false);
    act(() => clear.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());
    expect(onSave).toHaveBeenLastCalledWith('');

    const ro = mount(React.createElement(OAuthRedirectBaseRow, {
      value: 'https://botmux.example.com', effectiveOAuthRedirectBase: 'https://botmux.example.com',
      oauthRedirectBaseSource: 'manual', disabled: true, onSave: vi.fn(),
    }));
    expect(ro.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.disabled).toBe(true);
    expect(ro.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.disabled).toBe(true);
    expect(ro.root.findByProps({ 'data-action': 'oauth-redirect-base-use-current' }).props.disabled).toBe(true);
  });

  it('OAuthRedirectBaseRow fills any bound platform URL without saving until submit', () => {
    const platforms = parseSettingsPlatforms([
      { platformUrl: 'https://primary.example.com', machineId: 'machine-a', running: true, primary: true },
      { platformUrl: 'https://secondary.example.com:8443', machineId: 'machine-b', running: false, primary: false },
      { platformUrl: 'not-a-url', machineId: 'invalid', running: false, primary: false },
    ]);
    expect(platforms.map(platform => platform.machineBaseUrl)).toEqual([
      'https://m-machine-a.primary.example.com',
      'https://m-machine-b.secondary.example.com:8443',
    ]);
    expect(parseSettingsPlatforms(undefined)).toEqual([]);
    const onSave = vi.fn();
    const r = mount(React.createElement(OAuthRedirectBaseRow, {
      value: '', effectiveOAuthRedirectBase: null, oauthRedirectBaseSource: 'loopback',
      platforms, disabled: false, onSave,
    }));
    const menu = r.root.findByType(DropdownMenu);
    expect(menu.props.options.map((option: DropdownOption<string>) => option.value)).toEqual([
      '', ...platforms.map(platform => platform.machineBaseUrl),
    ]);
    expect(menu.props.options[2].hint).toContain('https://m-machine-b.secondary.example.com:8443');

    act(() => menu.props.onChange(platforms[1]!.machineBaseUrl));

    expect(r.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.value)
      .toBe('https://m-machine-b.secondary.example.com:8443');
    expect(onSave).not.toHaveBeenCalled();
    act(() => r.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledExactlyOnceWith('https://m-machine-b.secondary.example.com:8443');

    act(() => r.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.onChange({
      currentTarget: { value: 'https://custom.example.com' },
    }));
    expect(r.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.value).toBe('https://custom.example.com');
  });

  it('OAuthRedirectBaseRow displays the derived platform address without turning it into a manual value', () => {
    const parsed = parseSettings({
      oauthRedirectBase: null,
      effectiveOAuthRedirectBase: 'https://m-machine.platform.example',
      oauthRedirectBaseSource: 'platform_auto',
    });
    expect(parsed).toMatchObject({
      oauthRedirectBase: '',
      effectiveOAuthRedirectBase: 'https://m-machine.platform.example',
      oauthRedirectBaseSource: 'platform_auto',
    });
    // A response from an older daemon still keeps the existing manual editor behavior.
    expect(parseSettings({ oauthRedirectBase: 'https://legacy-manual.example.com' })).toMatchObject({
      oauthRedirectBase: 'https://legacy-manual.example.com',
      effectiveOAuthRedirectBase: null,
      oauthRedirectBaseSource: 'manual',
    });

    const r = mount(React.createElement(OAuthRedirectBaseRow, {
      value: parsed.oauthRedirectBase,
      effectiveOAuthRedirectBase: parsed.effectiveOAuthRedirectBase,
      oauthRedirectBaseSource: parsed.oauthRedirectBaseSource,
      disabled: false,
      onSave: vi.fn(),
    }));
    expect(r.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.value)
      .toBe('https://m-machine.platform.example');
    expect(r.root.findByProps({ 'data-oauth-redirect-base-preview': true }).children.join(''))
      .toContain('已由平台绑定自动启用');
    expect(r.root.findByProps({ 'data-oauth-redirect-base-preview': true }).children.join(''))
      .toContain('https://m-machine.platform.example/oauth/callback');
    expect(r.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.disabled).toBe(true);
  });

  it('OAuthRedirectBaseRow switches an automatic callback to loopback by saving an empty string', () => {
    const onSave = vi.fn();
    const r = mount(React.createElement(OAuthRedirectBaseRow, {
      value: '',
      effectiveOAuthRedirectBase: 'https://m-machine.platform.example',
      oauthRedirectBaseSource: 'platform_auto',
      disabled: false,
      onSave,
    }));
    const useLoopback = r.root.findByProps({ 'data-action': 'oauth-redirect-base-use-loopback' });
    expect(useLoopback.children.join('')).toContain('切回本机回环');
    act(() => useLoopback.props.onClick());
    expect(onSave).toHaveBeenCalledExactlyOnceWith('');

    const loopback = mount(React.createElement(OAuthRedirectBaseRow, {
      value: '', effectiveOAuthRedirectBase: null, oauthRedirectBaseSource: 'loopback', disabled: false, onSave,
    }));
    expect(loopback.root.findByProps({ 'data-oauth-redirect-base-preview': true }).children.join(''))
      .toContain('当前使用本机回环');
    expect(loopback.root.findAllByProps({ 'data-action': 'oauth-redirect-base-use-loopback' })).toHaveLength(0);
  });

  it('OAuthRedirectBaseRow keeps the persisted manual value authoritative over the effective field', () => {
    const r = mount(React.createElement(OAuthRedirectBaseRow, {
      value: 'https://manual.example.com',
      effectiveOAuthRedirectBase: 'https://m-machine.platform.example',
      oauthRedirectBaseSource: 'manual',
      disabled: false,
      onSave: vi.fn(),
    }));
    expect(r.root.findByProps({ 'data-input': 'oauthRedirectBase' }).props.value)
      .toBe('https://manual.example.com');
    expect(r.root.findByProps({ 'data-oauth-redirect-base-preview': true }).children.join(''))
      .toContain('https://manual.example.com/oauth/callback');
    expect(r.root.findByProps({ 'data-oauth-redirect-base-preview': true }).children.join(''))
      .not.toContain('m-machine.platform.example');
    expect(r.root.findAllByProps({ 'data-action': 'oauth-redirect-base-use-loopback' })).toHaveLength(0);
  });
});

describe('TimeZoneRow & HostOverloadAlertSettingsEditor', () => {
  it('TimeZoneRow displays configured/host/effective zones, commits selections and null clears, and respects disabled', () => {
    const onSave = vi.fn();
    const renderRow = (over: Partial<ComponentProps<typeof TimeZoneRow>> = {}) =>
      mount(React.createElement(TimeZoneRow, {
        value: 'Asia/Shanghai', host: 'America/Los_Angeles', effective: 'Asia/Shanghai',
        disabled: false, onSave, ...over,
      }));
    const menuOf = (r: TestRenderer.ReactTestRenderer) => r.root.findByType(DropdownMenu);
    const optLabel = (r: TestRenderer.ReactTestRenderer, val: string) =>
      String((menuOf(r).props.options as DropdownOption<string>[]).find(o => o.value === val)?.label ?? '');
    const hintOf = (r: TestRenderer.ReactTestRenderer) => String(r.root.findByType(FieldTitle).props.help);

    const r1 = renderRow();
    expect(menuOf(r1).props.label).toBe('Asia/Shanghai');
    expect(menuOf(r1).props.value).toBe('Asia/Shanghai');
    expect(menuOf(r1).props.notifyOnReselect).toBeFalsy();
    expect(optLabel(r1, '')).toContain('America/Los_Angeles');
    expect(hintOf(r1)).toContain('America/Los_Angeles');
    expect(hintOf(r1)).toContain('Asia/Shanghai');

    expect(optLabel(r1, 'Asia/Tokyo')).toBe('Asia/Tokyo');
    act(() => menuOf(r1).props.onChange('Asia/Tokyo'));
    expect(onSave).toHaveBeenCalledWith('Asia/Tokyo');
    act(() => menuOf(r1).props.onChange(''));
    expect(onSave).toHaveBeenCalledWith(null);

    const empty = renderRow({ value: '', effective: 'America/Los_Angeles' });
    expect(String(menuOf(empty).props.label)).toContain('America/Los_Angeles');
    expect(menuOf(empty).props.value).toBe('');
    expect(hintOf(empty)).toContain('America/Los_Angeles');

    const envOverride = renderRow({ value: '', effective: 'Asia/Tokyo' });
    expect(hintOf(envOverride)).toContain('Asia/Tokyo');

    expect(menuOf(renderRow({ disabled: true })).props.disabled).toBe(true);
  });

  it('HostOverloadAlertSettingsEditor avoids fresh-install deadlock and shows online/offline/missing-recipient warnings', () => {
    type EditorValue = ComponentProps<typeof HostOverloadAlertSettingsEditor>['value'];
    const freshValue = (overrides: Partial<EditorValue> = {}): EditorValue => ({
      enabled: false, targetBotAppId: null, enterLoadRatio: 1.5, enterMemUsedFrac: 0.92,
      botOptions: [
        { larkAppId: 'cli_a', botName: 'Claude', cliId: 'claude-code', apiOnly: false, recipientConfigured: true, recipientVerified: true, recipientHint: 'ou_a…1' },
        { larkAppId: 'cli_b', botName: 'Codex', cliId: 'codex', apiOnly: false, recipientConfigured: true, recipientVerified: true, recipientHint: 'ou_b…2' },
      ],
      targetDaemonOnline: false,
      ...overrides,
    });
    const renderEditor = (value: EditorValue, onSave = vi.fn(async () => undefined)) => ({
      renderer: mount(React.createElement(HostOverloadAlertSettingsEditor, { value, disabled: false, saving: false, onSave })),
      onSave,
    });
    const targetMenu = (r: TestRenderer.ReactTestRenderer) => r.root.findAllByType(DropdownMenu).find(m => m.props.ariaLabel === '通知 Bot');
    const toggleOf = (r: TestRenderer.ReactTestRenderer) => r.root.findAllByType('input').find(i => i.props.type === 'checkbox')!;

    const fresh = renderEditor(freshValue());
    const menu = targetMenu(fresh.renderer)!;
    expect(menu).toBeTruthy();
    expect(JSON.stringify(fresh.renderer.toJSON())).toContain('负载进入阈值');
    expect(JSON.stringify(fresh.renderer.toJSON())).toContain('内存进入阈值');
    expect(toggleOf(fresh.renderer).props.checked).toBe(false);
    expect(toggleOf(fresh.renderer).props.disabled).toBe(true);

    const pick = (menu.props.options as DropdownOption<string>[]).find(o => JSON.stringify(o.label ?? '').includes('Claude'));
    expect(pick).toBeTruthy();
    act(() => menu.props.onChange(pick!.value));
    expect(fresh.onSave).toHaveBeenCalledWith({ targetBotAppId: 'cli_a' });

    const withTarget = renderEditor(freshValue({ targetBotAppId: 'cli_a' }));
    expect(toggleOf(withTarget.renderer).props.disabled).toBe(false);
    act(() => toggleOf(withTarget.renderer).props.onChange({ currentTarget: { checked: true } }));
    expect(withTarget.onSave).toHaveBeenCalledWith({ enabled: true });

    const ok = renderEditor(freshValue({ enabled: true, targetBotAppId: 'cli_a', targetDaemonOnline: true }));
    const okJson = JSON.stringify(ok.renderer.toJSON());
    expect(okJson).not.toContain('请先选择一个通知 Bot');
    expect(okJson).not.toContain('当前不在线');
    expect(okJson).not.toContain('未配置管理员');
    expect(okJson).toContain('接收人');

    const offline = renderEditor(freshValue({ enabled: true, targetBotAppId: 'cli_a', targetDaemonOnline: false }));
    expect(JSON.stringify(offline.renderer.toJSON())).toContain('当前不在线');

    const noAdmin = renderEditor(freshValue({
      enabled: true, targetBotAppId: 'cli_a', targetDaemonOnline: true,
      botOptions: [{ larkAppId: 'cli_a', botName: 'Claude', cliId: 'claude-code', apiOnly: false, recipientConfigured: false, recipientVerified: false, recipientHint: null }],
    }));
    expect(JSON.stringify(noAdmin.renderer.toJSON())).toContain('未配置管理员');
  });
});

describe('SettingsBody switches, nav order, and SettingsPage task-routing reconciliation', () => {
  function renderBody(raw: Record<string, unknown>, canWrite = true, savingKey: string | null = null) {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: 'daemon_offline' }) }) as Response));
    const settings = parseSettings(raw);
    const onSave = vi.fn(async (_key: string, _payload: unknown, _update: (s: typeof settings) => typeof settings) => {});
    const renderer = mount(React.createElement(SettingsBody, {
      settings, canWrite, savingKey, bound: false, message: null,
      autostartBlock: null, updateBlock: null, feishuLoginQr: null,
      onCloseFeishuLoginQr: vi.fn(), onFeishuLoginQr: vi.fn(), onSave,
    }));
    return { settings, onSave, renderer };
  }

  it('saves only the shared title preference, keeping read-only and pending controls disabled', () => {
    const menu = (view: ReturnType<typeof renderBody>) =>
      view.renderer.root.findByProps({ id: 'settings-sessions' }).findByType(DropdownMenu);
    const view = renderBody({ sessionTitleMode: 'summary' });
    expect(menu(view).props.value).toBe('summary');
    act(() => menu(view).props.onChange('original'));
    expect(view.onSave).toHaveBeenCalledWith('sessionTitleMode', { sessionTitleMode: 'original' }, expect.any(Function));
    expect(menu(renderBody({}, false)).props.disabled).toBe(true);
    expect(menu(renderBody({}, true, 'sessionTitleMode')).props.disabled).toBe(true);
    expect(parseSettings({ sessionTitleMode: 'invalid' }).sessionTitleMode).toBe('task');
  });

  function renderOverloadThresholds(enterMemUsedFrac: number) {
    const view = renderBody({ hostOverloadAlert: { enterMemUsedFrac, enterLoadRatio: 1.55 } });
    const [loadInput, memInput] = view.renderer.root.findByProps({ id: 'settings-overload' })
      .findAllByType('input').filter(input => input.props.type === 'number');
    return { loadInput, memInput, onSave: view.onSave };
  }

  it('shows saved memory thresholds as percentages without rounding or float noise', () => {
    expect(renderOverloadThresholds(0.925).memInput.props.value).toBe('92.5');
    expect(renderOverloadThresholds(0.923).memInput.props.value).toBe('92.3');
    expect(renderOverloadThresholds(0.92).memInput.props.value).toBe('92');
    expect(renderOverloadThresholds(0.9229999999999999).memInput.props.value).toBe('92.3');
  });

  it('does not save unedited overload thresholds on blur', () => {
    const { loadInput, memInput, onSave } = renderOverloadThresholds(0.925);
    act(() => loadInput.props.onBlur());
    expect(onSave).not.toHaveBeenCalled();
    act(() => memInput.props.onBlur());
    expect(onSave).not.toHaveBeenCalled();
    const noisy = renderOverloadThresholds(0.9229999999999999);
    act(() => noisy.memInput.props.onBlur());
    expect(noisy.onSave).not.toHaveBeenCalled();
  });

  it('saves a decimal memory percentage as a fraction on blur', () => {
    const { memInput, onSave } = renderOverloadThresholds(0.92);
    act(() => memInput.props.onChange({ currentTarget: { value: '92.3' } }));
    expect(onSave).not.toHaveBeenCalled();
    act(() => memInput.props.onBlur());
    expect(onSave).toHaveBeenCalledWith('hostOverloadAlert', { hostOverloadAlert: { enterMemUsedFrac: 0.923 } }, expect.any(Function));
  });

  it('keeps extra memory threshold decimals instead of rounding them away', () => {
    const { memInput, onSave } = renderOverloadThresholds(0.925);
    act(() => memInput.props.onChange({ currentTarget: { value: '92.50001' } }));
    act(() => memInput.props.onBlur());
    expect(onSave).toHaveBeenCalledWith('hostOverloadAlert', { hostOverloadAlert: { enterMemUsedFrac: 0.9250001 } }, expect.any(Function));
    expect(renderOverloadThresholds(0.9250001).memInput.props.value).toBe('92.50001');
  });

  it('does not truncate genuinely precise memory thresholds near 100%', () => {
    // A fixed toPrecision cap rounded 99.9999999999999 down to 100, silently
    // turning a just-below-100% line into exactly 100% on save.
    expect(renderOverloadThresholds(0.999999999999999).memInput.props.value).toBe('99.9999999999999');
    const { memInput, onSave } = renderOverloadThresholds(0.92);
    act(() => memInput.props.onChange({ currentTarget: { value: '99.9999999999999' } }));
    act(() => memInput.props.onBlur());
    expect(onSave).toHaveBeenCalledWith('hostOverloadAlert', { hostOverloadAlert: { enterMemUsedFrac: 0.999999999999999 } }, expect.any(Function));
  });

  it('does not rewrite a precise memory threshold on an unedited blur', () => {
    const { memInput, onSave } = renderOverloadThresholds(0.999999999999999);
    act(() => memInput.props.onBlur());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('reads brand-scoped OpenAPI origins, clears them, and blocks invalid input', () => {
    const view = renderBody({ larkOpenApiBaseUrls: {
      feishu: 'https://open-api.example.com', lark: 'https://open-api.example.com:8443',
    } });
    expect(view.renderer.root.findByProps({ 'data-input': 'feishuOpenApiBaseUrl' }).props.value).toBe('https://open-api.example.com');
    expect(view.renderer.root.findByProps({ 'data-input': 'larkOpenApiBaseUrl' }).props.value).toBe('https://open-api.example.com:8443');
    const input = view.renderer.root.findByProps({ 'data-input': 'feishuOpenApiBaseUrl' });
    const save = () => view.renderer.root.findByProps({ 'data-action': 'feishu-open-api-save' });
    act(() => input.props.onChange({ currentTarget: { value: '' } }));
    expect(save().props.disabled).toBe(false);
    act(() => save().props.onClick());
    expect(view.onSave).toHaveBeenCalledWith('larkOpenApiBaseUrls', { larkOpenApiBaseUrls: { feishu: '' } }, expect.any(Function));
    act(() => input.props.onChange({ currentTarget: { value: 'https://open-api.example.com/path' } }));
    expect(save().props.disabled).toBe(true);
  });

  it('groupOwnerNotice, modelQueueNotify, and notifyOnNewVersion switches toggle, update optimistically, and respect readonly/saving', () => {
    // groupOwnerNotice (default ON)
    const g1 = renderBody({});
    const gToggle = g1.renderer.root.findByProps({ id: 'settings-group-creation' }).findByProps({ 'data-action': 'toggle-group-owner-notice' });
    expect(gToggle.props.checked).toBe(true);
    act(() => gToggle.props.onChange({ currentTarget: { checked: false } }));
    expect(g1.onSave).toHaveBeenCalledWith('groupOwnerNotice', { groupOwnerNotice: false }, expect.any(Function));
    expect((g1.onSave.mock.calls[0][2] as any)(g1.settings)).toEqual({ ...g1.settings, groupOwnerNotice: false });
    const g2 = renderBody({ groupOwnerNotice: false });
    const gToggle2 = g2.renderer.root.findByProps({ id: 'settings-group-creation' }).findByProps({ 'data-action': 'toggle-group-owner-notice' });
    expect(gToggle2.props.checked).toBe(false);
    act(() => gToggle2.props.onChange({ currentTarget: { checked: true } }));
    expect(g2.onSave).toHaveBeenCalledWith('groupOwnerNotice', { groupOwnerNotice: true }, expect.any(Function));
    expect(renderBody({}, false, null).renderer.root.findByProps({ 'data-action': 'toggle-group-owner-notice' }).props.disabled).toBe(true);
    expect(renderBody({}, true, 'groupOwnerNotice').renderer.root.findByProps({ 'data-action': 'toggle-group-owner-notice' }).props.disabled).toBe(true);

    // modelQueueNotify (default OFF)
    const m1 = renderBody({ publicReadOnly: true });
    const mToggle = m1.renderer.root.findByProps({ 'data-action': 'toggle-model-queue-notify' });
    expect(mToggle.props.checked).toBe(false);
    expect(mToggle.props.disabled).toBe(false);
    act(() => mToggle.props.onChange({ currentTarget: { checked: true } }));
    expect(m1.onSave).toHaveBeenCalledWith('modelQueueNotify', { modelQueueNotify: true }, expect.any(Function));
    expect((m1.onSave.mock.calls[0][2] as any)(m1.settings)).toEqual({ ...m1.settings, modelQueueNotify: true });
    const m2 = renderBody({ modelQueueNotify: true, publicReadOnly: true });
    act(() => m2.renderer.root.findByProps({ 'data-action': 'toggle-model-queue-notify' }).props.onChange({ currentTarget: { checked: false } }));
    expect(m2.onSave).toHaveBeenCalledWith('modelQueueNotify', { modelQueueNotify: false }, expect.any(Function));
    expect(renderBody({ modelQueueNotify: false }, false, null).renderer.root.findByProps({ 'data-action': 'toggle-model-queue-notify' }).props.disabled).toBe(true);
    expect(renderBody({ modelQueueNotify: false }, true, 'modelQueueNotify').renderer.root.findByProps({ 'data-action': 'toggle-model-queue-notify' }).props.disabled).toBe(true);

    // notifyOnNewVersion (default OFF on source installs)
    const n1 = renderBody({ maintenance: { notifyOnNewVersion: undefined }, localDevInstall: true, autoUpdateSupported: false });
    const nToggle = n1.renderer.root.findByProps({ 'data-action': 'toggle-new-version-notify' });
    expect(nToggle.props.checked).toBe(false);
    act(() => nToggle.props.onChange({ currentTarget: { checked: true } }));
    expect(n1.onSave).toHaveBeenCalledWith('notifyOnNewVersion', { maintenance: { notifyOnNewVersion: true } }, expect.any(Function));
    expect((n1.onSave.mock.calls[0][2] as any)(n1.settings)).toEqual({ ...n1.settings, maintenance: { notifyOnNewVersion: true } });
    const n2 = renderBody({ maintenance: { notifyOnNewVersion: true }, localDevInstall: true, autoUpdateSupported: false });
    act(() => n2.renderer.root.findByProps({ 'data-action': 'toggle-new-version-notify' }).props.onChange({ currentTarget: { checked: false } }));
    expect(n2.onSave).toHaveBeenCalledWith('notifyOnNewVersion', { maintenance: { notifyOnNewVersion: false } }, expect.any(Function));
    expect(renderBody({ maintenance: { notifyOnNewVersion: false }, localDevInstall: true, autoUpdateSupported: false }, false, null).renderer.root.findByProps({ 'data-action': 'toggle-new-version-notify' }).props.disabled).toBe(true);
    expect(renderBody({ maintenance: { notifyOnNewVersion: false }, localDevInstall: true, autoUpdateSupported: false }, true, 'notifyOnNewVersion').renderer.root.findByProps({ 'data-action': 'toggle-new-version-notify' }).props.disabled).toBe(true);
  });

  it('trustLocalPeer toggle defaults off, saves the key with optimistic update, and respects readonly/saving', () => {
    const toggleOf = (r: TestRenderer.ReactTestRenderer) =>
      r.root.findByProps({ 'data-action': 'toggle-trust-local-peer' });

    const off = renderBody({});
    expect(toggleOf(off.renderer).props.checked).toBe(false);
    expect(toggleOf(off.renderer).props.disabled).toBe(false);

    act(() => toggleOf(off.renderer).props.onChange({ currentTarget: { checked: true } }));
    expect(off.onSave).toHaveBeenCalledWith('trustLocalPeer', { trustLocalPeer: true }, expect.any(Function));
    expect(off.onSave.mock.calls[0][2](off.settings).trustLocalPeer).toBe(true);

    const on = renderBody({ trustLocalPeer: true });
    expect(toggleOf(on.renderer).props.checked).toBe(true);

    expect(toggleOf(renderBody({}, false).renderer).props.disabled).toBe(true);
    expect(toggleOf(renderBody({}, true, 'trustLocalPeer').renderer).props.disabled).toBe(true);
  });

  describe('built-in Codex update source', () => {
    const sourceInstall = { localDevInstall: true, autoUpdateSupported: false };

    function sourceMenu(renderer: TestRenderer.ReactTestRenderer) {
      return renderer.root.findAllByType(DropdownMenu).find(menu =>
        (menu.props.options as DropdownOption<string>[]).some(option => option.value === 'internal'),
      )!;
    }

    it('defaults to official releases and saves the source without changing Botmux reminders', () => {
      const { settings, onSave, renderer } = renderBody({
        ...sourceInstall,
        maintenance: { notifyOnNewVersion: true },
      });
      const menu = sourceMenu(renderer);

      expect(menu.props.value).toBe('internal');
      expect(menu.props.disabled).toBe(false);
      act(() => menu.props.onChange('none'));

      expect(onSave).toHaveBeenCalledWith(
        'builtinCodexUpdateSource',
        { maintenance: { builtinCodexUpdateSource: 'none' } },
        expect.any(Function),
      );
      expect(onSave.mock.calls[0][2](settings).maintenance).toEqual({
        notifyOnNewVersion: true,
        builtinCodexUpdateSource: 'none',
      });
    });

    it.each([[false, null], [true, 'builtinCodexUpdateSource']] as const)(
      'shows the saved choice and disables writes (canWrite=%s, savingKey=%s)',
      (canWrite, savingKey) => {
        const { renderer } = renderBody({
          ...sourceInstall,
          maintenance: { notifyOnNewVersion: false, builtinCodexUpdateSource: 'none' },
        }, canWrite, savingKey);
        const menu = sourceMenu(renderer);

        expect(menu.props.value).toBe('none');
        expect(menu.props.disabled).toBe(true);
      },
    );
  });

  it('SettingsNav mirrors SettingsBody modules/blocks/order, and stuckCardInitiatorKeys / taskRouting / scheduleChildOneShot save cleanly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: 'daemon_offline' }) }) as Response));
    const settings = parseSettings({ stuckCardInitiatorKeys: true, workflow: { enabled: true }, hostTimeZone: 'UTC', effectiveScheduleTimeZone: 'UTC' });
    const onSave = vi.fn(async () => {});
    const noop = () => {};
    let body!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      body = TestRenderer.create(React.createElement(SettingsBody, {
        settings, canWrite: true, bound: true, savingKey: null, message: null,
        autostartBlock: React.createElement(AutostartCard, {
          canWrite: false, state: null, loading: false, error: false, busy: false, message: null, onChange: noop, onRetry: noop,
        }),
        updateBlock: React.createElement(UpdateCard, {
          canWrite: false, status: null, statusError: null, changelog: null, changelogOpen: false, changelogOk: false,
          changelogRateLimited: false, releasesUrl: '', busy: false, message: null,
          onCheck: noop, onToggleChangelog: noop, onUpdate: noop, onRestart: noop,
        }),
        feishuLoginQr: null, onCloseFeishuLoginQr: noop, onFeishuLoginQr: noop, onSave,
      }));
    });
    activeRenderers.push(body);

    const isBlock = (node: TestRenderer.ReactTestInstance) =>
      node.type === 'section' && String(node.props.className ?? '').split(' ').includes('settings-block') && !!node.props.id;
    const text = (node: TestRenderer.ReactTestInstance): string =>
      node.children.map(child => typeof child === 'string' ? child : text(child)).join('');

    const pageModules = body.root.findAll(node => node.type === 'section' && String(node.props.className ?? '').split(' ').includes('settings-module'))
      .map(module => ({ label: text(module.find(node => node.type === 'header').find(node => node.type === 'h2')), ids: module.findAll(isBlock).map(node => node.props.id as string) }));
    const pageOrder = body.root.findAll(isBlock).map(node => node.props.id as string);

    const tr = createDashboardTranslator('zh');
    const nav = mount(React.createElement(SettingsNav, { tr }));
    const navGroups = nav.root.findAll(node => node.type === 'div' && node.props.className === 'settings-nav-group').map(group => ({
      label: text(group.find(node => node.type === 'p')),
      ids: group.findAll(node => node.type === 'button').map(node => node.props['data-section'] as string),
    }));
    const labels = nav.root.findAll(node => node.type === 'button').map(text);
    expect(pageOrder.length).toBeGreaterThan(10);
    expect(pageModules.flatMap(module => module.ids)).toEqual(pageOrder);
    expect(navGroups).toEqual(pageModules);
    expect(SETTINGS_SECTIONS.map(section => section.id)).toEqual(pageOrder);
    expect(labels.filter(label => /^[a-z]+\.[A-Za-z]/.test(label))).toEqual([]);

    // stuckCardInitiatorKeys
    const stuckTitles = new Set(['zh', 'en'].map(locale => createDashboardTranslator(locale as 'zh' | 'en')('settings.stuckCardInitiatorKeys')));
    const [stuckRow] = body.root.find(n => isBlock(n) && n.props.id === 'settings-cards')
      .findAll(n => stuckTitles.has(n.props.title) && typeof n.props.onChange === 'function');
    expect(stuckRow.props.checked).toBe(true);
    act(() => stuckRow.props.onChange(false));
    expect(onSave.mock.calls.at(-1)?.[0]).toBe('stuckCardInitiatorKeys');
    expect(onSave.mock.calls.at(-1)?.[1]).toEqual({ stuckCardInitiatorKeys: false });
    expect((onSave.mock.calls.at(-1)?.[2] as any)(settings).stuckCardInitiatorKeys).toBe(false);

    // taskRouting global switch
    const taskToggle = body.root.find(n => isBlock(n) && n.props.id === 'settings-task-routing')
      .findByProps({ 'data-action': 'toggle-task-routing' });
    expect(taskToggle.props.checked).toBe(false);
    await act(async () => { taskToggle.props.onChange({ currentTarget: { checked: true } }); });
    expect(onSave.mock.calls.at(-1)?.[0]).toBe('taskRouting');
    expect(onSave.mock.calls.at(-1)?.[1]).toEqual({ taskRouting: { enabled: true } });
    const advanced = { ...settings, taskRouting: { enabled: false, policy: '保留原则', matcher: { mode: 'bot' as const, botAppId: 'cli_judge' } } };
    expect((onSave.mock.calls.at(-1)?.[2] as any)(advanced).taskRouting).toEqual({ ...advanced.taskRouting, enabled: true });

    // scheduleChildOneShot
    const childTitles = new Set(['zh', 'en'].map(locale => createDashboardTranslator(locale as 'zh' | 'en')('settings.scheduleChildOneShot')));
    const [childRow] = body.root.find(n => isBlock(n) && n.props.id === 'settings-experimental')
      .findAll(n => childTitles.has(n.props.title) && typeof n.props.onChange === 'function');
    expect(childRow.props.checked).toBe(false);
    await act(async () => { childRow.props.onChange(true); });
    expect(onSave.mock.calls.at(-1)?.[0]).toBe('scheduleBotGrants');
    expect(onSave.mock.calls.at(-1)?.[1]).toEqual({ scheduleBotGrants: { childOneShotEnabled: true } });
    expect((onSave.mock.calls.at(-1)?.[2] as any)(settings).scheduleBotGrants.childOneShotEnabled).toBe(true);
  });

  it('SettingsPage reconciles task-routing nav state after a committed PUT loses its response', async () => {
    let serverSettings: Record<string, unknown> = { taskRouting: { enabled: true, botOptions: [] } };
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method?.toUpperCase() ?? 'GET';
      if (url === '/api/settings' && method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ settings: serverSettings, authed: true, bound: true }) } as Response;
      }
      if (url === '/api/settings' && method === 'PUT') {
        serverSettings = { ...serverSettings, taskRouting: { enabled: false, botOptions: [] } };
        throw new TypeError('response lost after commit');
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    });
    vi.stubGlobal('fetch', fetcher);
    const dispatchEvent = vi.fn(() => true);
    vi.stubGlobal('window', {
      dispatchEvent,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    const toggle = view.root.findByProps({ 'data-action': 'toggle-task-routing' });
    expect(toggle.props.checked).toBe(true);
    dispatchEvent.mockClear();

    await act(async () => { toggle.props.onChange({ currentTarget: { checked: false } }); });
    await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });

    expect(serverSettings).toMatchObject({ taskRouting: { enabled: false } });
    expect(fetcher).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT' }));
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
    const navEvents = dispatchEvent.mock.calls
      .map(([event]) => event as unknown as { type?: string; detail?: unknown })
      .filter(event => event.type === TASK_ROUTING_CHANGED_EVENT);
    expect(navEvents).toEqual([expect.objectContaining({ detail: { enabled: false } })]);
  });

  it('SettingsPage follows a pending lark-cli probe without a remount', async () => {
    vi.useFakeTimers();
    let pending = true;
    let settingsReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') {
        settingsReads++;
        return {
          ok: true, status: 200,
          json: async () => ({
            settings: { vcMeetingAgent: {
              larkCliVersion: pending ? null : '1.2.3',
              larkCliMeetsRequirement: !pending,
              larkCliProbePending: pending,
            } },
            authed: true, bound: true,
          }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    }));
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'pending' }).findAllByType('code')).toHaveLength(0);
    expect(settingsReads).toBe(1);

    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(2);
    const ready = view.root.findByProps({ 'data-lark-cli-state': 'ready' });
    expect(ready.findByType('strong').children.join('')).toContain('1.2.3');
    expect(ready.findAllByType('code')).toHaveLength(0);
    expect(view.root.findAllByProps({ 'data-lark-cli-state': 'pending' })).toHaveLength(0);

    // pending=true → false 后还有一次最终确认读；它不依赖 remount，也不重启轮询。
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(3);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'ready' })).toBeDefined();
  });

  it('SettingsPage keeps the last good document and retries after a transient pending-read failure', async () => {
    vi.useFakeTimers();
    let pending = true;
    let settingsReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') {
        settingsReads++;
        if (settingsReads === 2) {
          return { ok: false, status: 503, json: async () => ({ error: 'temporary outage' }) } as Response;
        }
        return {
          ok: true, status: 200,
          json: async () => ({
            settings: {
              taskRouting: { enabled: true, botOptions: [] },
              vcMeetingAgent: {
                larkCliVersion: pending ? null : '1.2.3',
                larkCliMeetsRequirement: !pending,
                larkCliProbePending: pending,
              },
            },
            authed: true, bound: true,
          }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    }));
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(2);
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(true);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'pending' })).toBeDefined();

    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(3);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'ready' }).findByType('strong').children.join('')).toContain('1.2.3');
  });

  it('SettingsPage continues pending reads beyond the former eight-second deadline', async () => {
    vi.useFakeTimers();
    let pending = true;
    let settingsReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') {
        settingsReads++;
        return {
          ok: true, status: 200,
          json: async () => ({
            settings: { vcMeetingAgent: {
              larkCliVersion: pending ? null : '1.2.3',
              larkCliMeetsRequirement: !pending,
              larkCliProbePending: pending,
            } },
            authed: true, bound: true,
          }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    }));
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(view.root.findByProps({ 'data-lark-cli-state': 'pending' })).toBeDefined();
    const beforeReady = settingsReads;

    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(settingsReads).toBeGreaterThan(beforeReady);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'ready' }).findByType('strong').children.join('')).toContain('1.2.3');
  });

  it('SettingsPage does not let an older GET undo a confirmed PUT or its pending state', async () => {
    vi.useFakeTimers();
    let serverSettings: Record<string, unknown> = {
      taskRouting: { enabled: true, botOptions: [] },
      cardBrandLabel: true,
      vcMeetingAgent: { larkCliVersion: null, larkCliMeetsRequirement: false, larkCliProbePending: true },
    };
    const document = () => ({ settings: serverSettings, authed: true, bound: true });
    const response = (body: unknown) => ({ ok: true, status: 200, json: async () => body } as Response);
    let settingsReads = 0;
    let resolveStale!: () => void;
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method?.toUpperCase() ?? 'GET';
      if (url === '/api/settings' && method === 'GET') {
        settingsReads++;
        if (settingsReads === 2) {
          const stale = JSON.parse(JSON.stringify(document()));
          return new Promise<Response>(resolve => { resolveStale = () => resolve(response(stale)); });
        }
        return Promise.resolve(response(document()));
      }
      if (url === '/api/settings' && method === 'PUT') {
        serverSettings = {
          ...serverSettings,
          taskRouting: { enabled: false, botOptions: [] },
          cardBrandLabel: false,
          vcMeetingAgent: { larkCliVersion: '1.2.3', larkCliMeetsRequirement: true, larkCliProbePending: false },
        };
        return Promise.resolve(response(document()));
      }
      return Promise.resolve({ ok: false, status: 503, json: async () => ({}) } as Response);
    });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(2);

    await act(async () => {
      view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.onChange({ currentTarget: { checked: false } });
    });
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
    expect(cachedCardBrandLabelEnabled()).toBe(false);

    await act(async () => { resolveStale(); await Promise.resolve(); });
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
    expect(cachedCardBrandLabelEnabled()).toBe(false);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'ready' }).findByType('strong').children.join('')).toContain('1.2.3');
  });

  it('SettingsPage does not roll back a newer read when an uncertain-PUT confirmation is superseded', async () => {
    vi.useFakeTimers();
    let serverSettings: Record<string, unknown> = {
      taskRouting: { enabled: true, botOptions: [] },
      vcMeetingAgent: { larkCliVersion: null, larkCliMeetsRequirement: false, larkCliProbePending: true },
    };
    const response = () => ({
      ok: true, status: 200,
      json: async () => ({ settings: serverSettings, authed: true, bound: true }),
    } as Response);
    let settingsReads = 0;
    let resolveConfirmation!: () => void;
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method?.toUpperCase() ?? 'GET';
      if (url === '/api/settings' && method === 'GET') {
        settingsReads++;
        if (settingsReads === 2) {
          return new Promise<Response>(resolve => { resolveConfirmation = () => resolve(response()); });
        }
        return Promise.resolve(response());
      }
      if (url === '/api/settings' && method === 'PUT') {
        serverSettings = {
          ...serverSettings,
          taskRouting: { enabled: false, botOptions: [] },
          vcMeetingAgent: { larkCliVersion: '1.2.3', larkCliMeetsRequirement: true, larkCliProbePending: false },
        };
        return Promise.reject(new TypeError('response lost after commit'));
      }
      return Promise.resolve({ ok: false, status: 503, json: async () => ({}) } as Response);
    });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    act(() => {
      view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.onChange({ currentTarget: { checked: false } });
    });
    await act(async () => { await Promise.resolve(); });
    expect(settingsReads).toBe(2);

    // 较新的 pending GET 先完成并提交 false；较旧的确认 GET 后完成时不得回滚。
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(3);
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
    await act(async () => { resolveConfirmation(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
  });

  it('SettingsPage preserves the trailing read across an intervening successful PUT', async () => {
    vi.useFakeTimers();
    let pending = true;
    let settingsReads = 0;
    let taskRoutingEnabled = true;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method?.toUpperCase() ?? 'GET';
      if (url === '/api/settings') {
        if (method === 'PUT') taskRoutingEnabled = false;
        else {
          settingsReads++;
          if (settingsReads === 3) {
            return { ok: false, status: 503, json: async () => ({ error: 'temporary trailing outage' }) } as Response;
          }
        }
        return {
          ok: true, status: 200,
          json: async () => ({
            settings: {
              taskRouting: { enabled: taskRoutingEnabled, botOptions: [] },
              vcMeetingAgent: {
                larkCliVersion: pending ? null : '1.2.3',
                larkCliMeetsRequirement: !pending,
                larkCliProbePending: pending,
              },
            },
            authed: true, bound: true,
          }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(2);

    await act(async () => {
      view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.onChange({ currentTarget: { checked: false } });
    });
    expect(settingsReads).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(3);
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
    // trailing 自身 503 也必须补排；下一次成功读取后才结束 trailing 生命周期。
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(4);
    expect(view.root.findByProps({ 'data-action': 'toggle-task-routing' }).props.checked).toBe(false);
  });

  it('retries a trailing read whose network request rejects, like an HTTP error', async () => {
    vi.useFakeTimers();
    let pending = true;
    let settingsReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') {
        settingsReads++;
        if (settingsReads === 3) throw new TypeError('network down');
        return {
          ok: true, status: 200,
          json: async () => ({
            settings: { vcMeetingAgent: {
              larkCliVersion: pending ? null : '1.2.3',
              larkCliMeetsRequirement: !pending,
              larkCliProbePending: pending,
            } },
            authed: true, bound: true,
          }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    }));
    vi.stubGlobal('window', {
      dispatchEvent: vi.fn(() => true),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {}, removeEventListener: () => {},
      location: { hash: '#/settings' },
    });

    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => { view = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(view);
    expect(settingsReads).toBe(1);

    pending = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(2); // pending=false poll schedules the trailing read

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(3); // trailing read rejects on the network

    // The rejection must restore trailingDue and schedule one more read.
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(settingsReads).toBe(4);
    expect(view.root.findByProps({ 'data-lark-cli-state': 'ready' }).findByType('strong').children.join('')).toContain('1.2.3');
  });
});
