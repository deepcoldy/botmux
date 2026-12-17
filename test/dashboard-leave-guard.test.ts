import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirmMock = vi.fn(async () => true);
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: (...a: any[]) => confirmMock(...a) }));

const { createHashChangeHandler, holdHashNavigation, navigateToHash, pendingLeavePrompt, setLeaveGuard, shouldForceSameRouteRemount } = await import('../src/dashboard/web/leave-guard.js');
const { botDefaultsQueryTransitionSyncable } = await import('../src/dashboard/web/bot-defaults-route.js');
const PROMPT = { title: 'Unsaved', message: 'Leave anyway?' };

describe('leave guard', () => {
  let release: (() => void) | undefined;
  const replaceState = vi.fn();
  const location = { hash: '#/message-listeners' };

  beforeEach(() => {
    confirmMock.mockReset().mockResolvedValue(true);
    replaceState.mockReset();
    vi.stubGlobal('history', { state: null, replaceState });
    vi.stubGlobal('location', location);
  });
  afterEach(() => {
    release?.();
    release = undefined;
    vi.unstubAllGlobals();
  });

  it('lets navigation through when no page holds unsaved edits', () => {
    release = setLeaveGuard(() => null);
    expect(holdHashNavigation('#/message-listeners', '#/roles')).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('puts the URL back and stays when the user keeps editing', async () => {
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValueOnce(false);
    expect(holdHashNavigation('#/message-listeners', '#/roles')).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, '', '#/message-listeners');
    await Promise.resolve();
    expect(location.hash).toBe('#/message-listeners');
  });

  it('navigates on confirmation and lets that one hashchange pass', async () => {
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValueOnce(true);
    expect(holdHashNavigation('#/message-listeners', '#/roles')).toBe(true);
    await Promise.resolve();
    expect(location.hash).toBe('#/roles');
    expect(holdHashNavigation('#/message-listeners', '#/roles')).toBe(false);
    // Only once: a later navigation is held again while edits remain.
    expect(holdHashNavigation('#/message-listeners', '#/roles')).toBe(true);
  });

  it('does not replay a confirmed navigation once the URL has moved on', async () => {
    release = setLeaveGuard(() => PROMPT);
    let answer!: (ok: boolean) => void;
    confirmMock.mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
    expect(holdHashNavigation('#/message-listeners', '#/roles')).toBe(true);
    location.hash = '#/sessions'; // e.g. browser back while the dialog is open
    answer(true);
    await Promise.resolve();
    expect(location.hash).toBe('#/sessions');
  });

  it('drops the guard when its page unregisters', () => {
    const unregister = setLeaveGuard(() => PROMPT);
    expect(pendingLeavePrompt()).toEqual(PROMPT);
    unregister();
    expect(pendingLeavePrompt()).toBeNull();
  });
});

describe('shell hashchange handler', () => {
  let release: (() => void) | undefined;
  const location = { hash: '#/message-listeners' };
  const route = vi.fn();
  let localeRewrite = false;

  beforeEach(() => {
    confirmMock.mockReset();
    route.mockReset();
    localeRewrite = false;
    location.hash = '#/message-listeners';
    vi.stubGlobal('history', { state: null, replaceState: (_state: unknown, _title: string, url: string) => { location.hash = url; } });
    vi.stubGlobal('location', location);
  });
  afterEach(() => {
    release?.();
    release = undefined;
    vi.unstubAllGlobals();
  });

  const handler = () => createHashChangeHandler({ applyLocale: () => localeRewrite, route });

  it('routes every navigation while nothing is unsaved', () => {
    const onHashChange = handler();
    location.hash = '#/roles';
    onHashChange();
    expect(route).toHaveBeenCalledTimes(1);
  });

  it('holds a navigation away from a page with unsaved edits', () => {
    const onHashChange = handler();
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValueOnce(false);
    location.hash = '#/roles';
    onHashChange();
    expect(route).not.toHaveBeenCalled();
    expect(location.hash).toBe('#/message-listeners');
  });

  it('keeps guarding after the desktop shell rewrites the locale in place', () => {
    const onHashChange = handler();
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValue(false);
    // Locale rewrite: re-rendered in place, not routed.
    localeRewrite = true;
    location.hash = '#/message-listeners?locale=en';
    onHashChange();
    expect(route).not.toHaveBeenCalled();
    // Clicking the current page's nav item afterwards would remount it.
    localeRewrite = false;
    location.hash = '#/message-listeners';
    onHashChange();
    expect(route).not.toHaveBeenCalled();
    expect(confirmMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the mounted page as the way back when a locale change also switched page', () => {
    const onHashChange = handler();
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValue(false);
    // Not routed (unchanged shell behavior): the listener page is still mounted.
    localeRewrite = true;
    location.hash = '#/roles?locale=en';
    onHashChange();
    expect(route).not.toHaveBeenCalled();
    localeRewrite = false;
    location.hash = '#/sessions';
    onHashChange();
    expect(location.hash).toBe('#/message-listeners');
  });
});

describe('in-app navigation (⌘K palette)', () => {
  let release: (() => void) | undefined;
  const dispatchEvent = vi.fn();
  const location = { hash: '#/message-listeners' };

  beforeEach(() => {
    confirmMock.mockReset();
    dispatchEvent.mockReset();
    location.hash = '#/message-listeners';
    vi.stubGlobal('location', location);
    vi.stubGlobal('window', { dispatchEvent });
    vi.stubGlobal('HashChangeEvent', class { constructor(readonly type: string) {} });
  });
  afterEach(() => {
    release?.();
    release = undefined;
    vi.unstubAllGlobals();
  });

  it('changes the hash for a different target and leaves guarding to the hashchange handler', () => {
    release = setLeaveGuard(() => PROMPT);
    navigateToHash('#/roles');
    expect(location.hash).toBe('#/roles');
    expect(confirmMock).not.toHaveBeenCalled();
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it('replays the same hash right away when nothing is unsaved', () => {
    release = setLeaveGuard(() => null);
    navigateToHash('#/message-listeners');
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'hashchange' }));
  });

  it('asks before replaying the same hash over unsaved edits (the shell handler does not guard same-hash events)', async () => {
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValueOnce(false);
    navigateToHash('#/message-listeners');
    await Promise.resolve();
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Unsaved', danger: true }));
    expect(dispatchEvent).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    navigateToHash('#/message-listeners');
    await Promise.resolve();
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
  });
});

describe('shouldForceSameRouteRemount', () => {
  const base = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    currentHash: '#/overview',
    href: '#/overview',
    pageErrorActive: true,
  };

  it('forces a remount only for an unmodified left click on the current route while the error panel is up', () => {
    expect(shouldForceSameRouteRemount(base)).toBe(true);
  });

  it('keeps the native same-hash no-op on a healthy page so local drafts are not discarded', () => {
    expect(shouldForceSameRouteRemount({ ...base, pageErrorActive: false })).toBe(false);
  });

  it('does nothing for a different route (the browser handles the hash change)', () => {
    expect(shouldForceSameRouteRemount({ ...base, href: '#/sessions' })).toBe(false);
  });

  it('treats a missing current hash as the default route', () => {
    expect(shouldForceSameRouteRemount({ ...base, currentHash: '', href: '#/' })).toBe(true);
  });

  it.each([
    ['middle button', { button: 1 }],
    ['right button', { button: 2 }],
    ['meta', { metaKey: true }],
    ['ctrl', { ctrlKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['defaultPrevented', { defaultPrevented: true }],
  ])('keeps the browser default for %s click', (_label, patch) => {
    expect(shouldForceSameRouteRemount({ ...base, ...patch })).toBe(false);
  });
});

describe('createHashChangeHandler same-route query sync', () => {
  const route = vi.fn();
  const syncSameRoute = vi.fn();
  const replaceState = vi.fn();
  const location = { hash: '#/bot-defaults?bot=A' };
  let release: (() => void) | undefined;

  beforeEach(() => {
    route.mockReset();
    syncSameRoute.mockReset();
    replaceState.mockReset();
    confirmMock.mockReset().mockResolvedValue(true);
    location.hash = '#/bot-defaults?bot=A';
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', { state: null, replaceState });
  });
  afterEach(() => {
    release?.();
    release = undefined;
    vi.unstubAllGlobals();
  });

  it('keeps the mounted page for a query-only change when the route opts in', () => {
    const canSync = vi.fn(() => true);
    const onHashChange = createHashChangeHandler({
      applyLocale: () => false,
      route,
      canSyncSameRoute: canSync,
      syncSameRoute,
    });
    location.hash = '#/bot-defaults?bot=A&tab=oncall';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?bot=A' } as HashChangeEvent);
    expect(route).not.toHaveBeenCalled();
    expect(canSync).toHaveBeenCalledWith('#/bot-defaults?bot=A', '#/bot-defaults?bot=A&tab=oncall', '#/bot-defaults?bot=A');
    expect(syncSameRoute).toHaveBeenCalledWith('#/bot-defaults?bot=A', '#/bot-defaults?bot=A&tab=oncall');
  });

  it('falls back to a full route when the route does not opt in', () => {
    const canSync = vi.fn(() => false);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route, canSyncSameRoute: canSync });
    location.hash = '#/settings?tab=ai';
    onHashChange({ oldURL: 'http://x/#/settings' } as HashChangeEvent);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it('still remounts for an identical hash replay even when sync is allowed', () => {
    const canSync = vi.fn(() => true);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route, canSyncSameRoute: canSync });
    // Same hash as the tracked one (⌘K same-target replay dispatches hashchange).
    onHashChange();
    expect(route).toHaveBeenCalledTimes(1);
    expect(canSync).not.toHaveBeenCalled();
  });

  it('routes when the path itself changes', () => {
    const canSync = vi.fn(() => true);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route, canSyncSameRoute: canSync });
    location.hash = '#/overview';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?bot=A' } as HashChangeEvent);
    expect(route).toHaveBeenCalledTimes(1);
    expect(canSync).not.toHaveBeenCalled();
  });

  it('treats a synthetic hashchange (oldURL empty) as an explicit remount and never re-guards', () => {
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValue(false);
    const canSync = vi.fn(() => true);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route, canSyncSameRoute: canSync });
    // Routed hash is stale relative to the replaceState-normalized current hash.
    location.hash = '#/bot-defaults?tab=security';
    onHashChange({ oldURL: '' } as HashChangeEvent);
    // Synthetic ⌘K replay: navigateToHash already asked the guard; the shell
    // must remount rather than prompt again or take the in-place shortcut.
    expect(route).toHaveBeenCalledTimes(1);
    expect(canSync).not.toHaveBeenCalled();
    expect(confirmMock).not.toHaveBeenCalled();
    release?.();
  });

  it('uses event.oldURL as the guard source so replaceState-normalized queries revert correctly', () => {
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValue(false);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route });
    // Tracked routedHash is stale (page replaceState'd ?bot=B); oldURL carries the truth.
    location.hash = '#/bot-defaults?bot=B&tab=oncall';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?bot=B' } as HashChangeEvent);
    expect(route).not.toHaveBeenCalled();
    // The guard reverts to the oldURL hash, not the stale tracked hash.
    expect(replaceState.mock.calls[0]?.[2]).toBe('#/bot-defaults?bot=B');
    release?.();
  });

  it('guards a real navigation back to a hash equal to the stale routedHash after replaceState drift', () => {
    // 回归（独立对抗复核 P1）：页面用 replaceState 把当前条目 A 归一化成 B（无 hashchange），
    // routedHash 仍停在 A；随后真实浏览器导航回 A（oldURL=B）。守卫门不能只比 target 与陈旧
    // routedHash（A===A 会跳过守卫直接 route() 销毁带未保存草稿的页面）。
    release = setLeaveGuard(() => PROMPT);
    confirmMock.mockResolvedValue(false);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route });
    // Initial routedHash is ?bot=A (beforeEach). Page replaceState drifts the entry to B.
    location.hash = '#/bot-defaults?bot=B';
    replaceState(null, '', '#/bot-defaults?bot=B');
    // Real Back to A: target equals the stale routedHash, but oldURL is B.
    location.hash = '#/bot-defaults?bot=A';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?bot=B' } as HashChangeEvent);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(route).not.toHaveBeenCalled();
    expect(replaceState.mock.calls[0]?.[2]).toBe('#/bot-defaults?bot=B');
    release?.();
  });

  it('syncs in place (not remount) when navigating back to a hash equal to stale routedHash after drift', () => {
    // 回归（第四轮 P2）：守卫门修好后，samePath/sameHash 仍比陈旧 routedHash 会把
    // replaceState A->B 后再真实导航回 A 误判成 same-hash replay 而整页 route()。
    // 同路径 query 变化应按真实来源 from=B 判定为原地同步。
    const canSync = vi.fn(() => true);
    const onHashChange = createHashChangeHandler({ applyLocale: () => false, route, canSyncSameRoute: canSync, syncSameRoute });
    // routedHash starts at ?bot=A (beforeEach). Dropdown selection replaceStates A -> B.
    location.hash = '#/bot-defaults?bot=B';
    replaceState(null, '', '#/bot-defaults?bot=B');
    // Real navigation to A: oldURL is the drifted entry B, target A equals stale routedHash.
    location.hash = '#/bot-defaults?bot=A';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?bot=B' } as HashChangeEvent);
    expect(route).not.toHaveBeenCalled();
    expect(syncSameRoute).toHaveBeenCalledTimes(1);
    expect(canSync).toHaveBeenCalledWith('#/bot-defaults?bot=B', '#/bot-defaults?bot=A', '#/bot-defaults?bot=A');
  });

  it('remounts (route) after a cross-page locale rewrite left routedHash on the old mounted page', () => {
    // 回归（第五轮 P2）：samePath 不能改比真实来源 from——跨页 locale 重写会把 URL 带到
    // 新路径但按既有逻辑不重挂、routedHash 仍记旧页；随后导航到 bot-defaults 时，from 已是
    // bot-defaults?locale=en，若 samePath 比 from 会误判同路径原地同步，导致 BotDefaultsPage
    // 永不挂载、仍显示旧页面。samePath 必须比实际挂载页 routedHash。
    location.hash = '#/message-listeners';
    const applyLocale = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const canSync = vi.fn(() => true);
    const onHashChange = createHashChangeHandler({ applyLocale, route, canSyncSameRoute: canSync, syncSameRoute });
    // 1) Cross-page locale rewrite: applyLocale handles it, no route; routedHash stays old page.
    location.hash = '#/bot-defaults?locale=en';
    onHashChange({ oldURL: 'http://x/#/message-listeners' } as HashChangeEvent);
    expect(route).not.toHaveBeenCalled();
    // 2) Real navigation into bot-defaults: the mounted page is still message-listeners -> full route.
    location.hash = '#/bot-defaults?bot=A';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?locale=en' } as HashChangeEvent);
    expect(route).toHaveBeenCalledTimes(1);
    expect(syncSameRoute).not.toHaveBeenCalled();
  });

  it('forces route when the mounted hash still hides an unconsumed deep link behind a locale detour', () => {
    // 回归（第六轮 P2）：bot-defaults?section=agent 的旧深链未消费时，跨页 locale 重写到
    // message-listeners?locale=en 被 applyLocale 处理且不 route，routedHash 仍带脏 section；
    // 再导航回 bot-defaults?tab=security，若只检查 from/to（都干净）会原地同步，旧 deepLinkRef
    // 随后覆盖 Security。必须把更新前的 mountedHash 也纳入一次性参数检查。
    location.hash = '#/bot-defaults?bot=cli_project&section=agent';
    const applyLocale = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const canSync = vi.fn((from: string, to: string, mounted?: string) =>
      botDefaultsQueryTransitionSyncable(from, to, mounted));
    const onHashChange = createHashChangeHandler({ applyLocale, route, canSyncSameRoute: canSync, syncSameRoute });
    // Cross-page locale rewrite: handled by applyLocale, no route, routedHash keeps the dirty section hash.
    location.hash = '#/message-listeners?locale=en';
    onHashChange({ oldURL: 'http://x/#/bot-defaults?bot=cli_project&section=agent' } as HashChangeEvent);
    expect(route).not.toHaveBeenCalled();
    // Navigate back to a clean bot-defaults tab.
    location.hash = '#/bot-defaults?bot=cli_project&tab=security';
    onHashChange({ oldURL: 'http://x/#/message-listeners?locale=en' } as HashChangeEvent);
    expect(canSync).toHaveBeenLastCalledWith(
      '#/message-listeners?locale=en',
      '#/bot-defaults?bot=cli_project&tab=security',
      '#/bot-defaults?bot=cli_project&section=agent',
    );
    expect(route).toHaveBeenCalledTimes(1);
    expect(syncSameRoute).not.toHaveBeenCalled();
  });
});
