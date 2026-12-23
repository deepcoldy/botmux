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

  it('resolves an earlier successful read even when a newer request hangs (P2-1)', async () => {
    // 旧的「最新代统一扇出」会让已成功的旧调用被一直挂起的新请求接管；设置页
    // 更新收尾 await refresh() 时会因此卡在 busy、进不了重启确认。
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<Response>(resolve => {
      releaseFirst = () => resolve(jsonResponse(validStatus({ current: '3.59.0' })));
    });
    let releaseSecond: () => void = () => {};
    const secondHeld = new Promise<Response>(resolve => {
      releaseSecond = () => resolve(jsonResponse(validStatus({ current: '3.60.0' })));
    });
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstHeld)
      .mockImplementationOnce(() => secondHeld);
    vi.stubGlobal('fetch', fetchMock);

    const first = dashboardVersionStatus.refresh();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const second = dashboardVersionStatus.refresh();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    releaseFirst(); // 旧请求先成功，但它已不是最新代
    const firstOutcome = await Promise.race([
      first.then(value => ({ kind: 'resolved' as const, value })),
      new Promise<{ kind: 'hung' }>(resolve => setTimeout(() => resolve({ kind: 'hung' }), 1000)),
    ]);
    expect(firstOutcome.kind).toBe('resolved');
    if (firstOutcome.kind === 'resolved') expect(firstOutcome.value).toBe(true);

    // 新请求仍挂起：其调用方自然继续等待自己的结果，不影响已结束的旧调用。
    const secondRace = await Promise.race([
      second.then(v => `resolved:${v}`),
      new Promise<string>(resolve => setTimeout(() => resolve('pending'), 300)),
    ]);
    expect(secondRace).toBe('pending');

    releaseSecond();
    await expect(second).resolves.toBe(true);
  });

  it('keeps the newest snapshot when a stale response is processed late', async () => {
    let releaseFirst: () => void = () => {};
    let firstJsonConsumed: () => void = () => {};
    const firstJson = new Promise<void>(resolve => { firstJsonConsumed = resolve; });
    const firstHeld = new Promise<Response>(resolve => {
      releaseFirst = () => {
        const response = jsonResponse(validStatus({ current: '3.59.0' }));
        const originalJson = response.json.bind(response);
        response.json = async () => {
          const body = await originalJson();
          firstJsonConsumed();
          return body;
        };
        resolve(response);
      };
    });
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstHeld)
      .mockImplementationOnce(async () => jsonResponse(validStatus({ current: '3.60.0' })));
    vi.stubGlobal('fetch', fetchMock);

    const first = dashboardVersionStatus.refresh();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const second = dashboardVersionStatus.refresh();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await expect(second).resolves.toBe(true);
    expect(dashboardVersionStatus.getSnapshot().status?.current).toBe('3.60.0');

    releaseFirst();
    await firstJson; // 等旧响应体被消费
    await expect(first).resolves.toBe(true);
    // 再排空 read() 里 json() 之后到提交守卫之间的微任务，确保旧读真正走到守卫。
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(dashboardVersionStatus.getSnapshot().status?.current).toBe('3.60.0');
  });
});
