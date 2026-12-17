import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import {
  cleanupFeishuUnreads,
  collectDialogButtonCandidatesInPage,
  collectMenuCandidatesInPage,
  collectUnreadBadgesInPage,
  findCandidateForLabel,
  messengerUrlFromGroupUrl,
  normalizeLabel,
  pickConfirmLabel,
  pickDismissLabel,
  pickRightClickTarget,
  PlaywrightUnreadDriver,
  runFeishuUnreadCleanup,
  runUnreadCleanup,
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

  it('stops starting later scopes once the abort signal fires mid-run', async () => {
    const ac = new AbortController();
    const driver = fakeDriver({
      before: 9,
      afterByRound: [9],
      dismiss: async (scopeId) => {
        if (scopeId === 'messages') ac.abort();
        return { scope: scopeId as 'messages', dismissed: true };
      },
    });
    const result = await runUnreadCleanup(driver, { signal: ac.signal });
    // Only the first scope ran; topics must not be started after abort.
    expect(driver.dismissScope).toHaveBeenCalledTimes(1);
    expect(result.rounds).toBe(1);
    expect(result.scopes).toHaveLength(1);
  });

  it('does not call load-more after abort', async () => {
    const ac = new AbortController();
    const driver = fakeDriver({ before: 9, afterByRound: [9], loadMore: async () => true });
    ac.abort();
    await runUnreadCleanup(driver, { signal: ac.signal });
    expect(driver.loadMoreIfNeeded).not.toHaveBeenCalled();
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
      viewportSize: () => ({ width: 1920, height: 1080 }),
      goto: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: async () => {},
      evaluate: async (fn: any) => {
        const source = String(fn?.toString?.() ?? '');
        if (source.includes('unreadControlVisible')) return { badges: [1], total: 1, unreadControlVisible: true };
        if (source.includes('collectDialogButtonCandidatesInPage') || source.includes('[role="dialog"]')) {
          return [{ text: '确定', left: 800, top: 500, width: 80, height: 32 }];
        }
        if (source.includes('collectMenuCandidatesInPage') || source.includes('[role="menu"]')) {
          return [{ text: '清除未读', left: 100, top: 100, width: 120, height: 28 }];
        }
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

  it('returns promptly when page/browser close never settles (bounded close)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-cleanup-hang-'));
    const statePath = join(dir, 'storageState.json');
    writeFileSync(statePath, '{}');
    const pending = () => new Promise<void>(() => {});
    const fakePage: any = {
      setDefaultTimeout: () => {},
      viewportSize: () => ({ width: 1920, height: 1080 }),
      goto: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => [],
      mouse: { click: async () => {} },
      keyboard: { press: async () => {} },
      close: pending,
    };
    const fakeContext: any = { newPage: async () => fakePage };
    const fakeBrowser: any = { newContext: async () => fakeContext, close: pending };
    const started = Date.now();
    const report = await cleanupFeishuUnreads({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: statePath,
      timeoutMs: 1_000,
      closeTimeoutMs: 30,
      launch: (async () => fakeBrowser) as any,
    });
    // The hung closes must each be bounded by closeTimeoutMs, not awaited forever.
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(report.ran).toBe(true);
  });

  it('bounds a never-settling browser setup by the overall timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-cleanup-setuphang-'));
    const statePath = join(dir, 'storageState.json');
    writeFileSync(statePath, '{}');
    const fakeBrowser: any = {
      // newContext never settles; the overall deadline must still return.
      newContext: () => new Promise(() => {}),
      close: async () => {},
    };
    const started = Date.now();
    const report = await runFeishuUnreadCleanup({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: statePath,
      timeoutMs: 30,
      closeTimeoutMs: 30,
      launch: (async () => fakeBrowser) as any,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    // The timeout surfaces as a fail-soft skip, never a thrown/hanging promise.
    expect(report.ran).toBe(false);
  });

  it('reaps a browser whose launch resolves only after the deadline and never uses it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-cleanup-latelaunch-'));
    const statePath = join(dir, 'storageState.json');
    writeFileSync(statePath, '{}');
    const events: string[] = [];
    let browserClosed = false;
    let resolveLaunch: (browser: any) => void = () => {};
    const launchPromise = new Promise<any>((resolve) => {
      resolveLaunch = resolve;
    });
    const fakeBrowser: any = {
      newContext: async () => {
        events.push('new-context');
        return {
          newPage: async () => {
            events.push('new-page');
            return {};
          },
        };
      },
      close: async () => {
        events.push('browser-close');
        browserClosed = true;
      },
    };
    const launch = () => {
      events.push('launch');
      return launchPromise;
    };

    const entry = runFeishuUnreadCleanup({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: statePath,
      timeoutMs: 20,
      closeTimeoutMs: 30,
      launch: launch as any,
    });
    const report = await entry;
    expect(report.ran).toBe(false);
    // The deadline won while launch was still pending. Resolve it late; the
    // background work must notice expiry, skip every UI step and close it.
    resolveLaunch(fakeBrowser);
    await vi.waitFor(() => expect(browserClosed).toBe(true), { timeout: 2_000 });
    expect(events).not.toContain('new-context');
    expect(events).not.toContain('new-page');
  });

  it('does not click a later scope after a cleanup-loop timeout even when closes fail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-cleanup-abort-'));
    const statePath = join(dir, 'storageState.json');
    writeFileSync(statePath, '{}');
    const clickLog: Array<{ kind: string; at: number }> = [];
    const t0 = Date.now();
    const realSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 15)));
    const fakePage: any = {
      setDefaultTimeout: () => {},
      viewportSize: () => ({ width: 1920, height: 1080 }),
      goto: async () => {},
      waitForFunction: async () => {},
      waitForTimeout: realSleep,
      keyboard: { press: async () => {} },
      evaluate: async (fn: any) => {
        const source = String(fn?.toString?.() ?? '');
        if (source.includes('unreadControlVisible')) {
          return { badges: [], total: 0, unreadControlVisible: false };
        }
        if (source.includes('collectDialogButtonCandidatesInPage') || source.includes('[role="dialog"]')) {
          return [{ text: '确定', left: 800, top: 500, width: 80, height: 32 }];
        }
        if (source.includes('collectMenuCandidatesInPage') || source.includes('[role="menu"]')) {
          return [{ text: '清除未读', left: 100, top: 100, width: 120, height: 28 }];
        }
        return [{ text: 'Unread', left: 120, top: 120, width: 80, height: 30, exact: true, matchOrder: 1 }];
      },
      mouse: {
        click: async (_x: number, _y: number, opts?: { button?: string }) => {
          clickLog.push({ kind: opts?.button === 'right' ? 'right-click' : 'click', at: Date.now() - t0 });
        },
      },
      // Closes fail, so the deadline cannot rely on resource teardown to stop work.
      close: async () => { throw new Error('page close failed'); },
    };
    const fakeContext: any = { newPage: async () => fakePage };
    const fakeBrowser: any = {
      newContext: async () => fakeContext,
      close: async () => { throw new Error('browser close failed'); },
    };
    const report = await runFeishuUnreadCleanup({
      messengerUrl: 'https://tenant.feishu.cn/next/messenger',
      storageStatePath: statePath,
      timeoutMs: 30,
      closeTimeoutMs: 20,
      launch: (async () => fakeBrowser) as any,
    });
    expect(report.ran).toBe(false);
    // Give any un-cancelled detached work room to start the next scope.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const rightClicks = clickLog.filter((c) => c.kind === 'right-click');
    // Only the first (messages) scope may have been right-clicked; the abort
    // signal must prevent the topics scope from being touched after return.
    expect(rightClicks).toHaveLength(1);
  }, 15_000);
});

describe('cleanup container scoping and target column', () => {
  function stubDom(elements: Record<string, any[]>, globals: Record<string, any> = {}) {
    const doc = {
      documentElement: { clientWidth: 1920 },
      body: { innerText: '' },
      querySelectorAll: (selector: string) => elements[selector] ?? [],
      ...globals,
    };
    vi.stubGlobal('document', doc);
  }

  function fakeEl(overrides: Record<string, unknown>): any {
    return {
      innerText: '',
      textContent: '',
      children: [],
      contains: () => false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30, ...(overrides.rect ?? {}) }),
      ...overrides,
    };
  }

  it('collects confirm buttons only from a visible dialog, not the whole page', () => {
    const dialogBtn = fakeEl({ innerText: '确定', textContent: '确定', rect: { left: 800, top: 500, width: 80, height: 32 } });
    const outsideBtn = fakeEl({ innerText: 'Clear chat history', textContent: 'Clear chat history', rect: { left: 1200, top: 200, width: 160, height: 32 } });
    const dialog = fakeEl({
      rect: { left: 700, top: 400, width: 400, height: 200 },
      querySelectorAll: (sel: string) => (sel.includes('button') ? [dialogBtn] : []),
    });
    stubDom({
      '[role="dialog"],[class*="modal" i],[class*="dialog" i]': [dialog],
    });
    const candidates = collectDialogButtonCandidatesInPage();
    expect(candidates.map((c) => c.text)).toEqual(['确定']);
    // The global-page danger button must not be offered as a confirm target.
    const label = pickConfirmLabel(candidates.map((c) => c.text));
    expect(label).toBe('确定');
    expect(findCandidateForLabel(candidates, 'Clear')).toBeNull();
    void outsideBtn;
  });

  it('returns no confirm candidates when there is no dialog', () => {
    const pageBtn = fakeEl({ innerText: 'Clear chat history', rect: { left: 1200, width: 160, height: 32 } });
    stubDom({
      '[role="dialog"],[class*="modal" i],[class*="dialog" i]': [],
    });
    // A global button existing on the page is irrelevant without a dialog.
    expect(collectDialogButtonCandidatesInPage()).toEqual([]);
    void pageBtn;
  });

  it('collects menu items only from a visible menu container', () => {
    const item = fakeEl({ innerText: '清除未读', textContent: '清除未读', rect: { left: 120, top: 120, width: 140, height: 28 } });
    const menu = fakeEl({
      rect: { left: 100, top: 100, width: 180, height: 160 },
      querySelectorAll: () => [item],
    });
    stubDom({
      '[role="menu"],[class*="menu-container" i],[class*="dropdown-menu" i],[class*="context-menu" i],[class*="popover" i]': [menu],
    });
    const candidates = collectMenuCandidatesInPage();
    expect(candidates.map((c) => c.text)).toContain('清除未读');
  });

  it('prefers a left-column target over a smaller same-label right-pane chip', () => {
    const left = { text: 'Unread', left: 120, top: 120, width: 80, height: 30 };
    const right = { text: 'Unread', left: 1500, top: 200, width: 30, height: 20 };
    const picked = pickRightClickTarget([left, right], 1920);
    expect(picked?.left).toBe(120);
  });

  it('prefers an exact generic Unread over a smaller substring Unread topics', () => {
    // Kimi's cross-scope probe: the Topics chip is smaller, but the Messages
    // pass must choose the exact "Unread" control, not "Unread topics".
    const exactUnread = { text: 'Unread', left: 120, top: 120, width: 80, height: 30, exact: true, matchOrder: 1 };
    const topicsChip = { text: 'Unread topics', left: 320, top: 160, width: 40, height: 20, exact: false, matchOrder: 1 };
    const picked = pickRightClickTarget([exactUnread, topicsChip], 1920);
    expect(picked?.text).toBe('Unread');
  });

  it('prefers the higher-priority exact label for Topics (Unread topics over generic Unread)', () => {
    const topicsSpecific = { text: 'Unread topics', left: 300, top: 160, width: 110, height: 28, exact: true, matchOrder: 2 };
    const genericUnread = { text: 'Unread', left: 120, top: 120, width: 80, height: 30, exact: true, matchOrder: 3 };
    const picked = pickRightClickTarget([genericUnread, topicsSpecific], 1920);
    expect(picked?.text).toBe('Unread topics');
  });

  it('marks the Messages scope to exclude Topics-exclusive markers', () => {
    const messages = UNREAD_SCOPES.find((s) => s.id === 'messages');
    const topics = UNREAD_SCOPES.find((s) => s.id === 'topics');
    expect(messages?.excludeSubstrings).toEqual(expect.arrayContaining(['topic', '话题']));
    expect(topics?.excludeSubstrings ?? []).toHaveLength(0);
  });

  it('falls back to the default viewport width when omitted', () => {
    const left = { text: '未读', left: 120, top: 120, width: 80, height: 30 };
    expect(pickRightClickTarget([left])?.text).toBe('未读');
  });

  it('dedupes a badge node seen by both scans', () => {
    const badge = fakeEl({ textContent: '5', rect: { left: 260, width: 22, height: 18 } });
    const doc: any = {
      documentElement: { clientWidth: 1920 },
      querySelectorAll: (selector: string) => {
        if (selector.includes('badge') || selector.includes('unread') || selector.includes('count') || selector.includes('aria-label')) {
          return [badge];
        }
        if (selector === 'body *') return [badge];
        return [];
      },
    };
    vi.stubGlobal('document', doc);
    const snapshot = collectUnreadBadgesInPage();
    expect(snapshot.badges).toEqual([5]);
    expect(snapshot.total).toBe(5);
  });

  it('counts a parent/child nested badge only once (deepest leaf)', () => {
    const child = fakeEl({ textContent: '5', rect: { left: 260, width: 18, height: 16 } });
    const parent = fakeEl({
      textContent: '5',
      rect: { left: 250, width: 40, height: 24 },
      children: [child],
      contains: (other: unknown) => other === child,
    });
    const doc: any = {
      documentElement: { clientWidth: 1920 },
      querySelectorAll: (selector: string) => {
        if (selector.includes('badge') || selector.includes('unread') || selector.includes('count') || selector.includes('aria-label')) {
          return [parent, child];
        }
        if (selector === 'body *') return [parent, child];
        return [];
      },
    };
    vi.stubGlobal('document', doc);
    const snapshot = collectUnreadBadgesInPage();
    expect(snapshot.badges).toEqual([5]);
    expect(snapshot.total).toBe(5);
  });

  it('parses overflow and thousands separators through the real collector', () => {
    const badge = fakeEl({ textContent: '2,500', rect: { left: 260, width: 44, height: 18 } });
    const doc: any = {
      documentElement: { clientWidth: 1920 },
      querySelectorAll: (selector: string) => {
        if (selector.includes('badge') || selector.includes('unread') || selector.includes('count') || selector.includes('aria-label')) {
          return [badge];
        }
        return [];
      },
    };
    vi.stubGlobal('document', doc);
    expect(collectUnreadBadgesInPage().badges).toEqual([2500]);
  });

  it('clicks nothing when no confirmation dialog is present, even with a dangerous global button', async () => {
    // Regression probe: the page has a "Clear chat history" button but no
    // dialog. The dialog-scoped collector returns []; confirmDialog must not
    // click the global button or report confirmed.
    let clicks = 0;
    const fakePage: any = {
      waitForTimeout: async (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
      evaluate: async () => [],
      mouse: { click: async () => { clicks += 1; } },
    };
    const driver = new PlaywrightUnreadDriver(fakePage, 1_000);
    const started = Date.now();
    const confirmed = await driver.confirmDialog();
    expect(confirmed).toBe(false);
    expect(clicks).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 15_000);
});

describe('PlaywrightUnreadDriver scope selection wiring', () => {
  function domEl(text: string, rect: { left: number; top: number; width: number; height: number }): any {
    return {
      innerText: text,
      textContent: text,
      children: [],
      getBoundingClientRect: () => rect,
      contains: () => false,
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('findCandidate for Messages excludes the smaller Unread topics control and keeps exact Unread', async () => {
    const unread = domEl('Unread', { left: 120, top: 120, width: 80, height: 30 });
    const topics = domEl('Unread topics', { left: 300, top: 160, width: 40, height: 20 });
    const els = [unread, topics];
    const doc: any = {
      querySelectorAll: (selector: string) => (selector === 'body *' ? els : []),
      elementFromPoint: (x: number, y: number) => els.find((el) => {
        const r = el.getBoundingClientRect();
        return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
      }) ?? null,
    };
    vi.stubGlobal('document', doc);
    const page: any = {
      viewportSize: () => ({ width: 1920, height: 1080 }),
      evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
    };
    const driver = new PlaywrightUnreadDriver(page, 1_000);
    const candidate = await (driver as any).findCandidate(
      ['未读', 'Unread', 'Unreads'],
      ['topic', '话题'],
    );
    expect(candidate?.text).toBe('Unread');
    expect(candidate?.exact).toBe(true);
  });

  it('confirmDialog returns false when the confirm click fails (detached element)', async () => {
    const page: any = {
      waitForTimeout: async () => {},
      evaluate: async () => [{ text: 'OK', left: 800, top: 500, width: 80, height: 32 }],
      mouse: { click: async () => { throw new Error('button detached'); } },
    };
    const driver = new PlaywrightUnreadDriver(page, 1_000);
    await expect(driver.confirmDialog()).resolves.toBe(false);
  });

  it('confirmDialog returns true when the confirm click resolves', async () => {
    let clicked = false;
    const page: any = {
      waitForTimeout: async () => {},
      evaluate: async () => [{ text: '确定', left: 800, top: 500, width: 80, height: 32 }],
      mouse: { click: async () => { clicked = true; } },
    };
    const driver = new PlaywrightUnreadDriver(page, 1_000);
    await expect(driver.confirmDialog()).resolves.toBe(true);
    expect(clicked).toBe(true);
  });

  it('performs no clicks when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const click = vi.fn(async () => {});
    const page: any = { mouse: { click }, evaluate: vi.fn() };
    const driver = new PlaywrightUnreadDriver(page, 1_000, ac.signal);
    const result = await driver.dismissScope(UNREAD_SCOPES[0]);
    expect(result.dismissed).toBe(false);
    expect(result.reason).toMatch(/aborted/);
    expect(click).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it('stops before the menu click when aborted after the right-click', async () => {
    const ac = new AbortController();
    const click = vi.fn(async (..._args: any[]) => {
      // Abort once the right-click has happened, before the menu item click.
      ac.abort();
    });
    const page: any = {
      viewportSize: () => ({ width: 1920, height: 1080 }),
      waitForTimeout: async () => {},
      keyboard: { press: vi.fn() },
      evaluate: vi.fn(async (fn: any) => {
        const source = String(fn?.toString?.() ?? '');
        if (source.includes('collectMenuCandidatesInPage') || source.includes('[role="menu"]')) {
          return [{ text: '清除未读', left: 100, top: 100, width: 120, height: 28 }];
        }
        return [{ text: 'Unread', left: 120, top: 120, width: 80, height: 30, exact: true, matchOrder: 1 }];
      }),
      mouse: { click },
    };
    const driver = new PlaywrightUnreadDriver(page, 1_000, ac.signal);
    const result = await driver.dismissScope(UNREAD_SCOPES[0]);
    expect(result.dismissed).toBe(false);
    // Only the right-click (button 'right') ran; the menu-item click did not.
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0]?.[2]?.button).toBe('right');
  });
});
