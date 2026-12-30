import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { BoundedSerialQueue } from './e2e-browser/load-queue.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import {
  closePageContextBounded,
  DIRECT_START_LABEL,
  ensureMessengerVisionReady,
  isFeishuLoginUrl,
  isOnMessengerTarget,
  messengerShellReady,
  messengerWhiteScreen,
  MessengerNavigationError,
  navigateToMessenger,
  openThreadForMessage,
  revealNewMessages,
  scrollChatListToLatest,
  waitForReplyLine,
} from './e2e-browser/helpers.js';

const originalGroupUrl = process.env.FEISHU_TEST_GROUP_URL;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalGroupUrl === undefined) delete process.env.FEISHU_TEST_GROUP_URL;
  else process.env.FEISHU_TEST_GROUP_URL = originalGroupUrl;
});

function element(opts: {
  text?: string;
  rect?: { left: number; right: number; width: number; height: number; top?: number };
  attributes?: Record<string, string>;
  skeleton?: boolean;
}): any {
  const attributes = opts.attributes ?? {};
  const el: any = {
    textContent: opts.text ?? '',
    innerText: opts.text ?? '',
    getBoundingClientRect: () => opts.rect ?? { left: 180, right: 480, width: 300, height: 64, top: 100 },
    getAttribute: (name: string) => attributes[name] ?? null,
    hasAttribute: (name: string) => name in attributes,
    closest: () => opts.skeleton ? {} : null,
    querySelector: () => null,
    contains: (other: any) => other === el,
  };
  return el;
}

function installDocument(opts: { search?: any[]; rows?: any[]; title?: string; body?: string }): void {
  const search = opts.search ?? [];
  const rows = opts.rows ?? [];
  vi.stubGlobal('document', {
    title: opts.title ?? 'Messenger - Feishu',
    body: { innerText: opts.body ?? 'Messages' },
    documentElement: { clientWidth: 1920, clientHeight: 1080 },
    querySelectorAll: (selector: string) => selector === 'body *' ? [...search, ...rows] : search,
    elementFromPoint: (x: number, y: number) => {
      void x; void y;
      return [...search, ...rows][0] ?? null;
    },
  });
}

describe('Feishu Messenger shell readiness', () => {
  it('runs the Node+tsx predicate in an isolated browser global', async () => {
    // CI imports via tsx, then Playwright serializes the function into a page.
    // Calling it directly would retain transpiler helpers from the Node module.
    const source = `
      import { runInNewContext } from 'node:vm';
      import { messengerShellReady } from './test/e2e-browser/helpers.ts';
      const results = [];
      for (const scenario of ['feed', 'skeleton', 'search', 'covered', 'blank']) {
        const el = {
          textContent: scenario === 'search' ? 'Search' : 'Project chat',
          innerText: scenario === 'search' ? 'Search' : 'Project chat',
          getBoundingClientRect: () => ({left: 180, right: 480, top: 100, width: 300, height: 64}),
          getAttribute: () => null,
          hasAttribute: () => false,
          closest: () => scenario === 'skeleton' ? {} : null,
          querySelector: () => null,
          contains: other => other === el,
        };
        const document = {
          title: 'Messenger - Feishu', body: {innerText: 'Messages'},
          documentElement: {clientWidth: 1920, clientHeight: 1080},
          querySelectorAll: selector => scenario === 'blank' ? [] :
            selector === 'body *' || scenario === 'search' ? [el] : [],
          elementFromPoint: () => scenario === 'covered' ? null : el,
        };
        for (const requireChatList of [false, true]) {
          results.push(runInNewContext('(' + messengerShellReady.toString() + ')(args)', {
            document, args: {requireChatList},
          }));
        }
      }
      console.log(JSON.stringify(results));
    `;
    const child = spawnNodeTsScript('--input-type=module', ['-e', source], { stdio: 'pipe', timeout: 15_000 });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (data) => { stdout += data; });
    child.stderr!.on('data', (data) => { stderr += data; });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual([true, true, false, false, true, false, false, false, false, false]);
  }, 20_000);

  it('accepts a real feed row without requiring a Bot name in the virtual list', () => {
    installDocument({ rows: [element({ text: 'Unrelated project chat' })] });
    expect(messengerShellReady({ requireChatList: true })).toBe(true);
  });

  it('rejects Bot-looking skeleton text and non-interactive Search copy', () => {
    installDocument({
      body: 'Messages Search Claude',
      rows: [element({ text: 'Claude', skeleton: true })],
    });
    expect(messengerShellReady({ requireChatList: true })).toBe(false);
  });

  it('allows an interactive search shell on a deep link but still requires a feed at home', () => {
    installDocument({ search: [element({ attributes: { placeholder: 'Search' } })] });
    expect(messengerShellReady({ requireChatList: false })).toBe(true);
    expect(messengerShellReady({ requireChatList: true })).toBe(false);
  });
});

describe('bounded Messenger loading', () => {
  it('relaxes the cold wait then reloads in the same context and accepts the recovered shell', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const timeout = new Error('page.waitForFunction: Timeout 45000ms exceeded');
    timeout.name = 'TimeoutError';
    const close = vi.fn(async () => {});
    const reload = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      reload,
      url: () => 'https://tenant.feishu.cn/next/messenger',
      isClosed: () => false,
      waitForFunction: vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce(undefined),
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).resolves.toBeUndefined();
    // First attempt is a goto; recovery reloads inside the SAME context rather
    // than issuing a second goto and never destroys the lane context.
    expect(page.goto).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('allows a bounded final hydration wait before classifying a slow-but-alive page', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const timeout = new Error('page.waitForFunction: Timeout 45000ms exceeded');
    timeout.name = 'TimeoutError';
    const close = vi.fn(async () => {});
    const reload = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      reload,
      url: () => 'https://tenant.feishu.cn/next/messenger',
      isClosed: () => false,
      title: vi.fn(async () => 'Messenger'),
      waitForFunction: vi.fn()
        .mockRejectedValueOnce(timeout)
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(undefined),
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).resolves.toBeUndefined();
    // The first two waits time out, but the page hydrates during the final
    // bounded stage. Keep the same context and avoid another full navigation.
    expect(page.waitForFunction).toHaveBeenCalledTimes(3);
    expect(page.goto).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('classifies a slow-but-alive context before the queue backstop when title diagnostics stall', async () => {
    vi.useFakeTimers();
    try {
      process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
      const timeout = new Error('bounded browser operation timed out');
      timeout.name = 'TimeoutError';
      const close = vi.fn(async () => {});
      const canvas = createCanvas(64, 64);
      const context2d = canvas.getContext('2d');
      context2d.fillStyle = '#f7f8fa';
      context2d.fillRect(0, 0, 64, 64);
      context2d.fillStyle = '#f3f4f6';
      context2d.fillRect(8, 8, 48, 24);
      const png = canvas.toBuffer('image/png');
      const delayedRejection = (delayMs: number) => new Promise<never>((_, reject) => {
        setTimeout(() => reject(timeout), delayMs);
      });
      const page = {
        goto: vi.fn(() => delayedRejection(15_000)),
        reload: vi.fn(() => delayedRejection(15_000)),
        waitForFunction: vi.fn((_fn: unknown, _arg: unknown, opts: { timeout: number }) =>
          delayedRejection(opts.timeout)),
        evaluate: vi.fn(() => new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 5_000);
        })),
        screenshot: vi.fn(async () => png),
        title: vi.fn(() => new Promise<string>((resolve) => {
          setTimeout(() => resolve('Messenger'), 20_001);
        })),
        url: () => 'https://tenant.feishu.cn/next/messenger',
        isClosed: () => false,
        context: () => ({ close }),
      } as any;
      const navigation = navigateToMessenger(page).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(160_001);
      const error = await navigation;
      // At 160.001s an unbounded title read loses to the queue backstop. The
      // classified slow-loading error must win instead, retaining the warm lane.
      expect(error).toBeInstanceOf(MessengerNavigationError);
      expect(error).toMatchObject({ contextDiscarded: false });
      expect(close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    new ReferenceError('__name is not defined'),
    new Error('page.waitForFunction: ReferenceError: __name is not defined'),
    new Error('page.waitForFunction: TypeError: el.contains is not a function'),
    new Error('page.waitForFunction: SyntaxError: Unexpected token'),
  ])('surfaces predicate exceptions and closes the context without retrying: %s', async (error) => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      waitForFunction: vi.fn(async () => { throw error; }),
      title: vi.fn(async () => 'Messenger'),
      url: () => 'https://tenant.feishu.cn/next/messenger',
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).rejects.toMatchObject({ cause: error });
    expect(page.goto).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('times out a waiter behind a stuck head and never runs its expired task', async () => {
    const queue = new BoundedSerialQueue(30);
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let unblock!: () => void;
    const head = queue.push(() => new Promise<void>((resolve) => { unblock = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const expiredTask = vi.fn(async () => 'expired');
    await expect(queue.push(expiredTask)).rejects.toThrow(/Queue wait exceeded 30ms/);
    // Simulate a clock read that has not advanced as far as the timer: the
    // rejection latch, rather than another wall-clock comparison, must win.
    now = 100_005;
    unblock();
    await head;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(expiredTask).not.toHaveBeenCalled();
    await expect(queue.push(async () => 'fresh')).resolves.toBe('fresh');
  });

  it('does not apply the queue-wait timeout after the task has started', async () => {
    const queue = new BoundedSerialQueue(5);
    await expect(queue.push(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 'finished';
    })).resolves.toBe('finished');
  });

  it('bounds a started task and lets the next generation run even if it never settles', async () => {
    const queue = new BoundedSerialQueue(25, 10);
    await expect(queue.push(() => new Promise<void>(() => {})))
      .rejects.toThrow(/task execution exceeded 10ms/);
    await expect(queue.push(async () => 'fresh')).resolves.toBe('fresh');
  });

  it('bounds the context close used by queue recovery', async () => {
    const close = vi.fn(() => new Promise<void>(() => {}));
    const page = { context: () => ({ close }) } as any;
    await expect(closePageContextBounded(page, 10)).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps the lane context warm when the page is still loading after reload (slow cold sync)', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      // Classification sees skeleton/loading chrome, not a hard white screen.
      evaluate: vi.fn(async () => false),
      screenshot: vi.fn(async () => {
        const canvas = createCanvas(64, 64);
        const context = canvas.getContext('2d');
        context.fillStyle = '#f7f8fa';
        context.fillRect(0, 0, 64, 64);
        context.fillStyle = '#f3f4f6';
        context.fillRect(8, 8, 48, 24);
        return canvas.toBuffer('image/png');
      }),
      waitForFunction: vi.fn(async () => { throw new Error('skeleton still showing'); }),
      title: vi.fn(async () => 'Messenger'),
      url: () => 'https://tenant.feishu.cn/next/messenger',
      isClosed: () => false,
      context: () => ({ close }),
    } as any;
    const error = await navigateToMessenger(page).then(
      () => { throw new Error('expected navigateToMessenger to reject'); },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MessengerNavigationError);
    expect((error as MessengerNavigationError).contextDiscarded).toBe(false);
    expect((error as Error).message).toMatch(/kept warm/);
    expect(page.goto).toHaveBeenCalledOnce();
    expect(page.reload).toHaveBeenCalledOnce();
    // The avalanche fix: a slow-but-alive load must not destroy the shared
    // context / IndexedDB cache.
    expect(close).not.toHaveBeenCalled();
  });

  it('closes the context only after a confirmed hard white screen', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      evaluate: vi.fn(async () => true),
      waitForFunction: vi.fn(async () => { throw new Error('timeout'); }),
      title: vi.fn(async () => 'Messenger'),
      url: () => 'https://tenant.feishu.cn/next/messenger',
      isClosed: () => false,
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).rejects.toMatchObject({
      name: 'MessengerNavigationError',
      contextDiscarded: true,
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(['#ffffff', '#f7f8fa'])('discards a live-looking DOM whose captured frame is a solid color: %s', async (color) => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      // Geometric DOM checks see loading chrome, but the recorded CI video stays
      // on one solid frame for the whole cold wait and in-context reload.
      evaluate: vi.fn(async () => false),
      screenshot: vi.fn(async () => {
        const canvas = createCanvas(64, 64);
        const context = canvas.getContext('2d');
        context.fillStyle = color;
        context.fillRect(0, 0, 64, 64);
        return canvas.toBuffer('image/png');
      }),
      waitForFunction: vi.fn(async () => { throw new Error('timeout'); }),
      title: vi.fn(async () => 'Messenger'),
      url: () => 'https://tenant.feishu.cn/next/messenger',
      isClosed: () => false,
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).rejects.toMatchObject({
      name: 'MessengerNavigationError',
      contextDiscarded: true,
    });
    expect(page.screenshot).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([4_999, 5_000])('finishes decoding a white frame returned at the budget edge: %sms', async (delayMs) => {
    vi.useFakeTimers();
    try {
      process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
      const close = vi.fn(async () => {});
      const canvas = createCanvas(64, 64);
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 64, 64);
      const png = canvas.toBuffer('image/png');
      const page = {
        goto: vi.fn(async () => {}),
        reload: vi.fn(async () => {}),
        evaluate: vi.fn(async () => false),
        screenshot: vi.fn(() => new Promise<Buffer>((resolve) => {
          setTimeout(() => resolve(png), delayMs);
        })),
        waitForFunction: vi.fn(async () => { throw new Error('timeout'); }),
        title: vi.fn(async () => 'Messenger'),
        url: () => 'https://tenant.feishu.cn/next/messenger',
        isClosed: () => false,
        context: () => ({ close }),
      } as any;
      const navigation = navigateToMessenger(page).then(
        () => { throw new Error('expected navigation to reject'); },
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(delayMs);
      await vi.advanceTimersByTimeAsync(1);
      expect(await navigation).toMatchObject({ contextDiscarded: true });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start a screenshot after the DOM classification has already timed out', async () => {
    vi.useFakeTimers();
    try {
      process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
      const close = vi.fn(async () => {});
      let finishEvaluate!: () => void;
      const page = {
        goto: vi.fn(async () => {}),
        reload: vi.fn(async () => {}),
        evaluate: vi.fn(() => new Promise<boolean>((resolve) => {
          finishEvaluate = () => resolve(false);
        })),
        screenshot: vi.fn(),
        waitForFunction: vi.fn(async () => { throw new Error('timeout'); }),
        title: vi.fn(async () => 'Messenger'),
        url: () => 'https://tenant.feishu.cn/next/messenger',
        isClosed: () => false,
        context: () => ({ close }),
      } as any;
      const navigation = navigateToMessenger(page).then(
        () => { throw new Error('expected navigation to reject'); },
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await navigation).toMatchObject({ contextDiscarded: false });
      finishEvaluate();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(page.screenshot).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards the context on a login redirect and labels the storage-state cause', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      evaluate: vi.fn(async () => false),
      waitForFunction: vi.fn(async () => { throw new Error('timeout'); }),
      title: vi.fn(async () => 'Login'),
      url: () => 'https://accounts.feishu.cn/accounts/page/login',
      isClosed: () => false,
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).rejects.toThrow(/login/);
    expect(close).toHaveBeenCalledOnce();
    expect(isFeishuLoginUrl('https://accounts.feishu.cn/accounts/page/login')).toBe(true);
    expect(isFeishuLoginUrl('https://tenant.feishu.cn/next/messenger')).toBe(false);
  });

  it('throws immediately when the page is already closed before loading', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      isClosed: () => true,
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).rejects.toMatchObject({ contextDiscarded: true });
    expect(page.goto).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns before any navigation or VLM setup when the current DOM is renderable', async () => {
    const evaluate = vi.fn(async (fn: (arg: any) => boolean, arg: any) => {
      installDocument({ rows: [element({ text: 'Existing conversation' })] });
      return fn(arg);
    });
    const page = { evaluate } as any;
    await expect(ensureMessengerVisionReady(page)).resolves.toBeUndefined();
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it('navigates to the target again instead of reloading the old chat when the first goto did not commit', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const timeout = new Error('page.waitForFunction: Timeout 45000ms exceeded');
    const goto = vi.fn(async () => {});
    const reload = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const page = {
      goto,
      reload,
      // The page is still on a previously open chat because the first goto
      // failed before committing the Messenger document.
      url: () => 'https://tenant.feishu.cn/next/messenger/oc_old',
      isClosed: () => false,
      waitForFunction: vi.fn(async () => { throw timeout; }),
      evaluate: vi.fn(async () => false),
      title: vi.fn(async () => 'Messenger'),
      context: () => ({ close }),
    } as any;
    const error = await navigateToMessenger(page).then(
      () => { throw new Error('expected navigateToMessenger to reject'); },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MessengerNavigationError);
    // First attempt goto + recovery goto(target): no reload of the old chat.
    expect(goto).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('reloads when the current URL is already the target Messenger document', () => {
    expect(isOnMessengerTarget('https://tenant.feishu.cn/next/messenger', 'https://tenant.feishu.cn/next/messenger')).toBe(true);
    expect(isOnMessengerTarget('https://tenant.feishu.cn/next/messenger/', 'https://tenant.feishu.cn/next/messenger')).toBe(true);
    expect(isOnMessengerTarget('https://tenant.feishu.cn/next/messenger/oc_old', 'https://tenant.feishu.cn/next/messenger')).toBe(false);
    expect(isOnMessengerTarget('https://accounts.feishu.cn/login', 'https://tenant.feishu.cn/next/messenger')).toBe(false);
    expect(isOnMessengerTarget(undefined, 'https://tenant.feishu.cn/next/messenger')).toBe(false);
  });
});

describe('messengerWhiteScreen visibility', () => {
  function stubWhiteScreenDom(loadingEl: any) {
    const doc: any = {
      body: { innerText: '' },
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector.includes('skeleton') || selector.includes('loading') ? [loadingEl] : [],
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('getComputedStyle', () => ({ display: loadingEl?._display ?? 'block', visibility: 'visible', opacity: '1' }));
  }

  it('treats a hidden loading node as no loading chrome (blank page is white)', () => {
    // Non-zero box but display:none: the geometry check alone would still see
    // it, so the computed-style visibility check must reject it.
    const hiddenLoading = {
      getBoundingClientRect: () => ({ width: 200, height: 40 }),
      _display: 'none',
    };
    stubWhiteScreenDom(hiddenLoading);
    expect(messengerWhiteScreen()).toBe(true);
  });

  it('treats a visible skeleton as active loading (not a white screen)', () => {
    const visibleSkeleton = { getBoundingClientRect: () => ({ width: 200, height: 40 }) };
    stubWhiteScreenDom(visibleSkeleton);
    expect(messengerWhiteScreen()).toBe(false);
  });

  it('treats a visibility:hidden control with non-zero box as not rendered', () => {
    const hiddenControl = { getBoundingClientRect: () => ({ width: 80, height: 32 }) };
    const doc: any = {
      body: { innerText: '' },
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (selector.includes('skeleton') || selector.includes('loading')) return [];
        if (selector.includes('button')) return [hiddenControl];
        return [];
      },
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'hidden', opacity: '1' }));
    // Geometry alone would see the button; computed visibility must hide it so
    // the blank page is classified white and the lane can be discarded.
    expect(messengerWhiteScreen()).toBe(true);
  });
});

describe('closed view recovery', () => {
  it('preserves the navigation error instead of continuing on a closed page', async () => {
    let closed = false;
    const navigationError = new Error('Feishu Messenger chat list did not load');
    const page = {
      isClosed: () => closed,
      locator: () => ({ innerText: async () => {
        if (closed) throw new Error('Target page, context or browser has been closed');
        return '';
      } }),
      getByText: () => ({ count: async () => 0, nth: () => ({ isVisible: async () => false }) }),
    } as any;
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const current = now;
      now = 100_001;
      return current;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(waitForReplyLine(page, 'ACK-e2e-test-1 reply', {
      timeoutMs: 200_000,
      reopen: async () => {
        closed = true;
        throw navigationError;
      },
    })).rejects.toBe(navigationError);
  });
});

describe('reply wait vision budget', () => {
  it('aborts a vision-only repo-card click at the shared reply deadline', async () => {
    const anchor = 'e2e-vision-deadline-1234567890123';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const button = {
      boundingBox: async () => null,
      scrollIntoViewIfNeeded: async () => {},
      click: async () => {},
    };
    const locator = (onVisible: () => boolean, count: number): any => ({
      count: async () => count,
      nth: () => ({ ...button, isVisible: async () => onVisible() }),
      last: () => ({ scrollIntoViewIfNeeded: async () => {} }),
    });
    const page = {
      locator: (selector: string) => {
        if (selector !== 'body') throw new Error(`unexpected locator: ${selector}`);
        return { innerText: async () => anchor };
      },
      getByText: (selector: unknown) => {
        const directStart = selector === DIRECT_START_LABEL;
        return locator(() => {
          if (!directStart) return false;
          // Once the vision fallback is reached, no reply budget remains. The
          // abort timer must therefore fire immediately instead of letting the
          // action's own planning cycle outlive the wait.
          if (now > 45_000) now = 90_000;
          return true;
        }, directStart || typeof selector === 'string' ? 1 : 0);
      },
      viewportSize: () => ({ width: 1920, height: 1080 }),
      mouse: { move: async () => {}, wheel: async () => {}, click: async () => {} },
      waitForTimeout: async (ms: number) => { now += ms; },
      isClosed: () => false,
    } as any;
    let signal: AbortSignal | undefined;
    const agent = {
      aiAct: vi.fn((_prompt: string, options?: { abortSignal?: AbortSignal }) => {
        signal = options?.abortSignal;
        return new Promise<never>((_, reject) => {
          const fallback = setTimeout(() => reject(new Error('planning cycle limit')), 20);
          signal?.addEventListener('abort', () => {
            clearTimeout(fallback);
            reject(signal.reason);
          }, { once: true });
        });
      }),
      recordToReport: vi.fn(async () => {}),
    } as any;
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await waitForReplyLine(page, `ACK-${anchor} reply`, {
      timeoutMs: 90_000,
      agent,
    }).then(() => 'resolved' as const, (error: unknown) => error);

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('within 90000ms');
    expect(agent.aiAct).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
  });
});

describe('topic navigation budgets', () => {
  const tag = 'e2e-dmthread-codex-2-1234567890123';

  function budgetPage(now: () => number, advance: (ms: number) => void, opts: { readinessMs?: number; filterStepMs?: number } = {}) {
    const locator: any = {
      first: () => locator,
      waitFor: async () => { throw new Error('not visible'); },
      scrollIntoViewIfNeeded: async () => {},
      click: async () => {},
    };
    return {
      locator,
      page: {
        evaluate: async (fn: unknown) => {
          if (typeof fn === 'function') {
            if (opts.readinessMs) advance(opts.readinessMs);
            return true;
          }
          return [];
        },
        waitForFunction: async () => {},
        goto: async () => {},
        waitForTimeout: async (ms: number) => { advance(ms); },
        viewportSize: () => ({ width: 1920, height: 1080 }),
        mouse: {
          move: async () => {}, wheel: async () => {}, click: async () => {},
        },
        getByText: () => locator,
      } as any,
      agent: {
        aiAct: vi.fn(async () => {}),
        aiWaitFor: vi.fn(async () => { if (opts.filterStepMs) advance(opts.filterStepMs); }),
      } as any,
    };
  }

  it('does not stack a fresh full list budget after readiness already overran the deadline', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advance = (ms: number) => { now += ms; };
    const { page, agent } = budgetPage(() => now, advance, { readinessMs: 200_000 });

    const error = await openThreadForMessage(agent, { page, msgHint: tag, timeoutMs: 180_000 })
      .catch((cause: unknown) => cause as Error);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/within 180000ms/);
    // Readiness alone consumed 200s; the old static 120s list budget stacked
    // to 320s. The fix must not add another full list window.
    expect(now).toBeLessThan(250_000);
  });

  it('does not re-arm the filter item window after the filter-tab step spent budget', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advance = (ms: number) => { now += ms; };
    // List consumes its 30s floor; filter-tab readiness consumes another 20s.
    const { page, agent } = budgetPage(() => now, advance, { filterStepMs: 20_000 });

    const error = await openThreadForMessage(agent, { page, msgHint: tag, timeoutMs: 60_000 })
      .catch((cause: unknown) => cause as Error);

    expect(error).toBeInstanceOf(Error);
    // The filter item loop must stop at the shared 60s deadline, not open a
    // fresh 30s window that reaches ~80s.
    expect(now).toBeLessThanOrEqual(60_000 + 2_000);
  });

  it('clamps each filter-tab wait to the shared deadline across two rounds', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const advance = (ms: number) => { now += ms; };
    const { page, agent } = budgetPage(() => now, advance);
    const waitTimeouts: number[] = [];
    agent.aiWaitFor = vi.fn(async (_prompt: string, opts?: { timeoutMs?: number }) => {
      const ms = opts?.timeoutMs ?? 0;
      waitTimeouts.push(ms);
      if (waitTimeouts.length === 1) {
        // First round rejects early after 6s while its clamped budget was 10s.
        advance(6_000);
        throw new Error('filter not ready round 1');
      }
      advance(ms);
      throw new Error('filter not ready round 2');
    });

    await expect(openThreadForMessage(agent, { page, msgHint: tag, timeoutMs: 20_000 }))
      .rejects.toBeInstanceOf(Error);

    // List consumed ~10s. Round 1 was clamped to the remaining 10s; after its
    // early rejection only ~4s remain, so round 2 must request 4s, not 15s.
    expect(waitTimeouts[0]).toBe(10_000);
    expect(waitTimeouts[1]).toBe(4_000);
    expect(now).toBeLessThanOrEqual(20_000 + 100);
  });

  it('clamps the topic confirmation poll interval below a sub-three-second remaining budget', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const advance = (ms: number) => { now += ms; };
    const { page, agent } = budgetPage(() => now, advance);
    let reloaded = false;
    let opened = false;
    const topicTitle = {
      box: { x: 220, y: 134, width: 330, height: 20 },
      row: { x: 210, y: 128, width: 380, height: 48 },
    };
    const mainRoot = {
      box: { x: 668, y: 112, width: 1190, height: 20 },
      row: { x: 640, y: 90, width: 1240, height: 60 },
    };
    const header = { x: 680, y: 18, width: 34, height: 20 };
    page.evaluate = vi.fn(async (fn: unknown) => {
      if (typeof fn === 'function') return true;
      const source = String(fn);
      if (source.includes('data.includes(tag)')) {
        if (!reloaded) return [];
        return opened ? [topicTitle, mainRoot] : [topicTitle];
      }
      if (source.includes('labels.includes(text)')) return opened ? [header] : [];
      return [];
    });
    page.goto = vi.fn(async () => {
      reloaded = true;
      // The late reload leaves 1.5s for click settle and 1.375s for the outer
      // confirmation, exercising the real final-read path.
      now = 117_125;
    });
    page.url = () => 'about:blank';
    page.isClosed = () => false;
    page.mouse.click = vi.fn(async () => { opened = true; });
    agent.aiWaitFor = vi.fn(async (_prompt: string, opts?: { timeoutMs: number; checkIntervalMs: number }) => {
      if (opts && opts.checkIntervalMs > opts.timeoutMs) {
        throw new Error(`wrong config for waitFor: checkIntervalMs=${opts.checkIntervalMs}, timeoutMs=${opts.timeoutMs}`);
      }
    });

    await expect(openThreadForMessage(agent, { page, msgHint: tag, timeoutMs: 120_000 }))
      .resolves.toBeUndefined();
    const options = agent.aiWaitFor.mock.calls[0][1];
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(options.timeoutMs).toBeLessThan(3_000);
    expect(options.checkIntervalMs).toBeLessThanOrEqual(options.timeoutMs);
  });
});

describe('virtualized chat-list scrolling', () => {
  it('scrolls the list column, not the open conversation, back toward the newest topics', async () => {
    const move = vi.fn(async () => {});
    const wheel = vi.fn(async () => {});
    const page = {
      viewportSize: () => ({ width: 1920, height: 1080 }),
      mouse: { move, wheel },
    } as any;
    await scrollChatListToLatest(page);
    expect(move).toHaveBeenCalledWith(384, 540);
    expect(wheel).toHaveBeenCalledOnce();
    expect(wheel.mock.calls[0][0]).toBe(0);
    expect(wheel.mock.calls[0][1]).toBeLessThan(-10_000);
  });
});

function newMessagePage() {
  let visible = true;
  const scroll = vi.fn(async () => 1);
  const reload = vi.fn(async () => {});
  const pill = {
    isVisible: async () => visible,
    boundingBox: async () => null,
    click: async () => { throw new Error('Timeout 2000ms'); },
  };
  const pills = { count: async () => 1, nth: () => pill };
  const page = {
    getByText: () => pills,
    mouse: { click: vi.fn(async () => {}) },
    waitForTimeout: vi.fn(async () => {}),
    evaluate: scroll,
    reload,
  } as any;
  return {
    page,
    scroll,
    reload,
    hide: () => { visible = false; },
  };
}

describe('new-message pill recovery', () => {
  it('forces the conversation to its tail after a click timeout', async () => {
    const { page, scroll, reload, hide } = newMessagePage();
    // The DOM scroll succeeds in hiding the pill.
    scroll.mockImplementationOnce(async () => { hide(); return 1; });
    await expect(revealNewMessages(page)).resolves.toBe(true);
    expect(scroll).toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads a persistent pill once, not on every polling pass', async () => {
    const { page, reload } = newMessagePage();
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await revealNewMessages(page);
    now = 112_000;
    await revealNewMessages(page);
    now = 113_000;
    await revealNewMessages(page);
    expect(reload).toHaveBeenCalledOnce();
  });
});
