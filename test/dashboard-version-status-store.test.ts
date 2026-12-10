import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardVersionStatus } from '../src/dashboard/web/version-status.js';

function validStatus(overrides: Record<string, unknown> = {}) {
  return {
    current: '3.60.0', latest: '3.60.0', behind: false,
    localDevInstall: false, updateSupported: true, updateCommand: 'botmux update',
    node: { ok: true, version: '22', required: 22 },
    installs: { multiple: false, entries: [] },
    ...overrides,
  };
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dashboard version status store', () => {
  it('commits a validated snapshot and resolves refresh with versionLookupOk', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(validStatus({ versionLookupOk: false })));
    vi.stubGlobal('fetch', fetchMock);
    const listener = vi.fn();
    const unsubscribe = dashboardVersionStatus.subscribe(listener);

    const ok = await dashboardVersionStatus.refresh();

    expect(ok).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    const snapshot = dashboardVersionStatus.getSnapshot();
    expect(snapshot.status?.current).toBe('3.60.0');
    expect(snapshot.status?.readFailed).toBe(false);
    expect(snapshot.error).toBeNull();
    unsubscribe();
  });

  it('still settles refresh and notifies other listeners when a listener throws', async () => {
    // 回归护栏：顶部渲染监听器 renderVersionStatus → renderShell 抛错时，
    // 旧实现（模块级 waiters）在 try/catch 之后仍结算等待者；共享 store 重构
    // 后曾把结算放在监听派发之后，导致 refresh() 永久挂起、刷新按钮转圈不停。
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(validStatus())));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = () => { throw new Error('renderShell boom'); };
    const healthy = vi.fn();
    const offThrowing = dashboardVersionStatus.subscribe(throwing);
    const offHealthy = dashboardVersionStatus.subscribe(healthy);
    try {
      const ok = await Promise.race([
        dashboardVersionStatus.refresh().then(value => ({ kind: 'resolved' as const, value })),
        new Promise<{ kind: 'hung' }>(resolve => setTimeout(() => resolve({ kind: 'hung' }), 1000)),
      ]);

      expect(ok.kind).toBe('resolved');
      if (ok.kind === 'resolved') expect(ok.value).toBe(true);
      // 一个监听器抛错不能饿死其它消费者（设置页的 useSyncExternalStore）。
      expect(healthy).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalled();
    } finally {
      offThrowing();
      offHealthy();
    }
  });

  it('retains the last good status marked readFailed and resolves false on HTTP failure', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(validStatus({ latest: '3.61.0', behind: true })))
      .mockResolvedValueOnce(jsonResponse({ error: 'bad gateway' }, { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await dashboardVersionStatus.refresh()).toBe(true);
    const first = dashboardVersionStatus.getSnapshot();
    expect(first.status?.latest).toBe('3.61.0');

    expect(await dashboardVersionStatus.refresh()).toBe(false);
    const second = dashboardVersionStatus.getSnapshot();
    expect(second.status?.current).toBe('3.60.0');
    expect(second.status?.readFailed).toBe(true);
    expect(second.status?.updateSupported).toBe(false);
    expect(second.status?.rollbackSupported).toBe(false);
    expect(second.error).toBe('bad gateway');
  });

  it('lets the newest request own the snapshot and settles every overlapping waiter', async () => {
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<Response>(resolve => { releaseFirst = () => resolve(jsonResponse(validStatus({ current: '3.59.0' }))); });
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstHeld)
      .mockImplementationOnce(async () => jsonResponse(validStatus({ current: '3.60.0' })));
    vi.stubGlobal('fetch', fetchMock);

    const firstWaiter = dashboardVersionStatus.refresh();
    // 确保第一个请求已发出后再发第二个。
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const secondWaiter = dashboardVersionStatus.refresh();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const results = await Promise.all([
      Promise.race([firstWaiter.then(v => v), new Promise<null>(r => setTimeout(() => r(null), 1000))]),
      Promise.race([secondWaiter.then(v => v), new Promise<null>(r => setTimeout(() => r(null), 1000))]),
    ]);
    // 最新代结算时统一扇出：两个等待者都拿到最新代的结果。
    expect(results).toEqual([true, true]);
    expect(dashboardVersionStatus.getSnapshot().status?.current).toBe('3.60.0');

    releaseFirst();
    // 过期响应晚到不得回写。
    await vi.waitFor(() => {
      expect(dashboardVersionStatus.getSnapshot().status?.current).toBe('3.60.0');
    });
  });
});
