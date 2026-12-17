import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import {
  cleanupFeishuUnreads,
  collectUnreadBadgesInPage,
  messengerUrlFromGroupUrl,
  normalizeLabel,
  pickConfirmLabel,
  pickDismissLabel,
  pickRightClickTarget,
  parseBadgeCount,
  runFeishuUnreadCleanup,
  runUnreadCleanup,
  sumBadgeCounts,
  UNREAD_SCOPES,
  type UnreadUiDriver,
} from './e2e-browser/feishu-unread-cleanup.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.FEISHU_TEST_GROUP_URL;
  delete process.env.FEISHU_UNREAD_CLEANUP_TIMEOUT_MS;
});

describe('unread cleanup pure label/count logic', () => {
  it('derives the messenger home URL', () => {
    expect(messengerUrlFromGroupUrl('https://acn.feishu.cn/next/messenger/oc_abc'))
      .toBe('https://acn.feishu.cn/next/messenger');
    expect(messengerUrlFromGroupUrl(undefined)).toBeNull();
    expect(messengerUrlFromGroupUrl('not-a-url')).toBeNull();
  });

  it('normalizes labels', () => {
    expect(normalizeLabel('  Dismiss   Unreads ')).toBe('dismiss unreads');
    expect(normalizeLabel('清除\n未读')).toBe('清除 未读');
  });

  it.each([
    ['清除未读', '清除未读'],
    ['Dismiss Unreads', 'Dismiss Unreads'],
    ['  Dismiss all unreads  ', 'Dismiss all unreads'],
    ['Mark all as read', 'Mark all as read'],
    ['全部已读', '全部已读'],
  ])('picks the dismiss action from menu text %j', (text, expected) => {
    expect(pickDismissLabel(['复制', text, '设置'])).toBe(expected);
  });

  it('prefers an exact dismiss label over a substring match', () => {
    // "清除未读" must win over a broader "清除" style entry.
    expect(pickDismissLabel(['清除未读', '清除全部'])).toBe('清除未读');
  });

  it('returns null when no dismiss entry exists', () => {
    expect(pickDismissLabel(['复制链接', '转发', '删除'])).toBeNull();
    expect(pickDismissLabel([])).toBeNull();
  });

  it.each([
    [['确定', '取消'], '确定'],
    [['OK', 'Cancel'], 'OK'],
    [['确认清除', '取消'], '确认'],
    [['Dismiss', 'Cancel'], 'Dismiss'],
  ])('picks the confirmation button from %j', (buttons, expected) => {
    expect(pickConfirmLabel(buttons)).toBe(expected);
  });

  it('returns null when there is no confirm button', () => {
    expect(pickConfirmLabel(['取消', '关闭'])).toBeNull();
  });

  it.each([
    ['99+', 99],
    ['2,500', 2500],
    ['12', 12],
    ['3', 3],
  ])('parses badge count %s', (text, expected) => {
    expect(parseBadgeCount(text)).toBe(expected);
  });

  it.each(['', 'abc', '12px', '-3', '1.5', '＋'])( 'rejects non-count text %j', (text) => {
    expect(parseBadgeCount(text)).toBeNull();
  });

  it('sums badge counts ignoring nulls', () => {
    expect(sumBadgeCounts([3, null, 12, 99])).toBe(114);
  });

  it('picks the smallest visible control in the filter column', () => {
    const target = pickRightClickTarget([
      { text: '未读', left: 200, top: 120, width: 40, height: 24 },
      { text: '消息', left: 120, top: 90, width: 120, height: 32 },
      { text: 'big container', left: 0, top: 0, width: 500, height: 200 },
    ]);
    expect(target?.text).toBe('未读');
  });

  it('ignores zero-size and oversized candidates', () => {
    expect(pickRightClickTarget([
      { text: 'x', left: 0, top: 0, width: 0, height: 0 },
      { text: 'big', left: 0, top: 0, width: 900, height: 900 },
    ])).toBeNull();
  });

  it('covers both Messages and Topics scopes bilingually', () => {
    expect(UNREAD_SCOPES.map((s) => s.id)).toEqual(['messages', 'topics']);
    for (const scope of UNREAD_SCOPES) {
      expect(scope.labels.length).toBeGreaterThan(0);
      expect(scope.unreadLabels.some((l) => /未读|unread/i.test(l))).toBe(true);
    }
  });
});

describe('collectUnreadBadgesInPage', () => {
  function fakeEl(overrides: Record<string, unknown>): any {
    return {
      textContent: '',
      innerText: '',
      children: [],
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 200, top: 100, width: 24, height: 20, ...(overrides.rect ?? {}) }),
      ...overrides,
    };
  }

  it('reads numeric badges and the unread control flag from a stub DOM', () => {
    const badge = fakeEl({ textContent: '12', rect: { left: 260, width: 22, height: 18 } });
    const unreadTab = fakeEl({
      textContent: '未读',
      getAttribute: (name: string) => (name === 'aria-label' ? '未读消息 5' : null),
      rect: { left: 120, width: 60, height: 28 },
    });
    const doc = {
      documentElement: { clientWidth: 1920 },
      querySelectorAll: (selector: string) => {
        if (selector.includes('badge') || selector.includes('unread') || selector.includes('count') || selector.includes('aria-label')) {
          return [badge, unreadTab];
        }
        return [];
      },
    };
    vi.stubGlobal('document', doc);
    const snapshot = collectUnreadBadgesInPage();
    expect(snapshot.badges).toContain(12);
    expect(snapshot.total).toBeGreaterThanOrEqual(12);
    expect(snapshot.unreadControlVisible).toBe(true);
  });

  // 源码结构护栏(K3 高危回归绊线)：该函数会被 Playwright 序列化进浏览器执行。
  // tsx 的 keepNames 会给具名嵌套函数注入浏览器里不存在的 __name，导致清理步骤
  // 在真实 CI 浏览器里直接 ReferenceError。这里用 tsx 子进程 + vm 复现序列化。
  it('serializes under tsx without __name or module references', async () => {
    const source = `
      import { runInNewContext } from 'node:vm';
      import { collectUnreadBadgesInPage } from './test/e2e-browser/feishu-unread-cleanup.ts';
      const el = {
        textContent: '12', children: [],
        getAttribute: () => null,
        getBoundingClientRect: () => ({ left: 260, top: 100, width: 22, height: 18 }),
      };
      const document = {
        documentElement: { clientWidth: 1920 },
        querySelectorAll: () => [el],
      };
      const result = runInNewContext('(' + collectUnreadBadgesInPage.toString() + ')()', { document });
      console.log(JSON.stringify(result));
    `;
    const child = spawnNodeTsScript('--input-type=module', ['-e', source], { stdio: 'pipe', timeout: 20_000 });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => { stdout += d; });
    child.stderr!.on('data', (d) => { stderr += d; });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
    expect(JSON.parse(stdout).badges).toContain(12);
  }, 30_000);
});

describe('runUnreadCleanup state machine', () => {
  function fakeDriver(impl: {
    before?: number;
    afterByRound?: number[];
    dismiss?: (scopeId: string) => Promise<any>;
    loadMore?: () => Promise<boolean>;
  } = {}): UnreadUiDriver & { calls: string[] } {
    const calls: string[] = [];
    let snapshotCalls = 0;
    return {
      calls,
      snapshot: vi.fn(async () => {
        calls.push('snapshot');
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return { badges: [impl.before ?? 3], total: impl.before ?? 3, unreadControlVisible: true };
        }
        const values = impl.afterByRound ?? [0];
        // Call #2 is the end of round 1, #3 end of round 2, ...; the trailing
        // final snapshot clamps to the last value.
        const total = values[Math.min(snapshotCalls - 2, values.length - 1)];
        return { badges: total ? [total] : [], total, unreadControlVisible: total > 0 };
      }),
      dismissScope: vi.fn(async (scope) => {
        calls.push(`dismiss:${scope.id}`);
        if (impl.dismiss) return impl.dismiss(scope.id);
        return { scope: scope.id, dismissed: true, menuLabel: '清除未读', confirmed: true };
      }),
      loadMoreIfNeeded: vi.fn(async () => {
        calls.push('loadMore');
        return impl.loadMore?.() ?? false;
      }),
      settle: vi.fn(async () => {}),
    } as any;
  }

  it('dismisses both scopes once and stops when the backlog reaches zero', async () => {
    const driver = fakeDriver({ before: 5, afterByRound: [0] });
    const result = await runUnreadCleanup(driver);
    expect(driver.dismissScope).toHaveBeenCalledTimes(2);
    expect(driver.calls.filter((c) => c.startsWith('dismiss:'))).toEqual(['dismiss:messages', 'dismiss:topics']);
    expect(result.rounds).toBe(1);
    expect(result.after.total).toBe(0);
    expect(result.scopes.every((s) => s.dismissed)).toBe(true);
  });

  it('retries up to maxRounds while badges persist and uses load-more when no shrink', async () => {
    const driver = fakeDriver({ before: 9, afterByRound: [9, 9, 9], loadMore: async () => true });
    const result = await runUnreadCleanup(driver, { maxRounds: 3 });
    expect(result.rounds).toBe(3);
    // 2 scopes per round * 3 rounds
    expect(driver.dismissScope).toHaveBeenCalledTimes(6);
    expect(driver.loadMoreIfNeeded).toHaveBeenCalled();
  });

  it('stops early when a round shrinks the backlog but it is not yet zero', async () => {
    // round1 after=6 (< previous 9): shrink, no load-more; round2 after=0.
    const driver = fakeDriver({ before: 9, afterByRound: [6, 0] });
    const result = await runUnreadCleanup(driver, { maxRounds: 3 });
    expect(result.rounds).toBe(2);
    expect(driver.loadMoreIfNeeded).not.toHaveBeenCalled();
  });

  it('captures a throwing scope without aborting the other scope or the run', async () => {
    const warnings: string[] = [];
    const driver = fakeDriver({
      before: 2,
      afterByRound: [0],
      dismiss: async (scopeId) => {
        if (scopeId === 'topics') throw new Error('menu vanished');
        return { scope: 'messages' as const, dismissed: true };
      },
    });
    const result = await runUnreadCleanup(driver, { warnings });
    const topics = result.scopes.find((s) => s.scope === 'topics');
    expect(topics?.dismissed).toBe(false);
    expect(topics?.reason).toMatch(/menu vanished/);
    expect(warnings.some((w) => w.includes('topics'))).toBe(true);
    // Messages still ran.
    expect(result.scopes.some((s) => s.scope === 'messages' && s.dismissed)).toBe(true);
  });

  it('tolerates a failing before-snapshot', async () => {
    const driver = fakeDriver();
    (driver.snapshot as any).mockRejectedValueOnce(new Error('page closed'));
    const result = await runUnreadCleanup(driver, { warnings: [] });
    expect(result.before.total).toBe(0);
  });
});

describe('runFeishuUnreadCleanup fail-soft entry', () => {
  it('skips when the group URL is absent', async () => {
    const report = await runFeishuUnreadCleanup({ messengerUrl: undefined });
    expect(report.ran).toBe(false);
    expect(report.skipped).toMatch(/FEISHU_TEST_GROUP_URL/);
  });

  it('skips when the storage state file is absent', async () => {
    const report = await runFeishuUnreadCleanup({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: join(tmpdir(), `definitely-missing-${Date.now()}.json`),
    });
    expect(report.ran).toBe(false);
    expect(report.skipped).toMatch(/storage state/);
  });

  it('never throws when the browser launch fails and reports the failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-cleanup-'));
    const statePath = join(dir, 'storageState.json');
    writeFileSync(statePath, '{}');
    const report = await runFeishuUnreadCleanup({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: statePath,
      launch: (async () => { throw new Error('no chromium'); }) as any,
    });
    expect(report.ran).toBe(false);
    expect(report.skipped).toMatch(/no chromium/);
  });

  it('closes the browser even when the cleanup races the overall timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-cleanup-'));
    const statePath = join(dir, 'storageState.json');
    writeFileSync(statePath, '{}');
    let browserClosed = false;
    let pageClosed = false;
    const fakePage: any = {
      setDefaultTimeout: () => {},
      goto: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: async () => {},
      evaluate: async (fn: any) => {
        const source = String(fn?.toString?.() ?? '');
        if (source.includes('unreadControlVisible')) return { badges: [1], total: 1, unreadControlVisible: true };
        if (source.includes('role="menu"')) return ['清除未读'];
        if (source.includes('role="button"')) return ['确定'];
        return [{ text: '未读', left: 100, top: 100, width: 40, height: 24 }];
      },
      mouse: { click: async () => {} },
      keyboard: { press: async () => {} },
      getByText: () => ({ first: () => ({ click: async () => {} }) }),
      getByRole: () => ({ first: () => ({ click: async () => {} }) }),
      close: async () => { pageClosed = true; },
    };
    const fakeContext: any = { newPage: async () => fakePage };
    const fakeBrowser: any = {
      newContext: async () => fakeContext,
      close: async () => { browserClosed = true; },
    };
    const report = await cleanupFeishuUnreads({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: statePath,
      timeoutMs: 50_000,
      launch: (async () => fakeBrowser) as any,
    });
    expect(report.ran).toBe(true);
    // Browser/page must always be reaped even with an injected fake.
    expect(browserClosed).toBe(true);
    expect(pageClosed).toBe(true);
  });
});
