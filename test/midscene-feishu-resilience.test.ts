import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoundedSerialQueue } from './e2e-browser/load-queue.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import {
  closePageContextBounded,
  ensureMessengerVisionReady,
  messengerShellReady,
  navigateToMessenger,
  revealNewMessages,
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
  it('retries a rendering timeout and accepts the recovered shell', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const timeout = new Error('page.waitForFunction: Timeout 30000ms exceeded');
    timeout.name = 'TimeoutError';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      waitForFunction: vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce(undefined),
      context: () => ({ close }),
    } as any;
    await expect(navigateToMessenger(page)).resolves.toBeUndefined();
    expect(page.goto).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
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

  it('closes a twice-blank context so the next case cannot inherit it', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const close = vi.fn(async () => {});
    const page = {
      goto: vi.fn(async () => {}),
      waitForFunction: vi.fn(async () => { throw new Error('skeleton'); }),
      title: vi.fn(async () => 'Messenger'),
      context: () => ({ close }),
      url: () => 'https://tenant.feishu.cn/next/messenger',
    } as any;
    await expect(navigateToMessenger(page)).rejects.toThrow(/lane context was closed/);
    expect(page.goto).toHaveBeenCalledTimes(2);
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
