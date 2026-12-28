import { afterEach, describe, expect, it, vi } from 'vitest';
import { openThreadForMessage } from './e2e-browser/helpers.js';

const originalGroupUrl = process.env.FEISHU_TEST_GROUP_URL;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalGroupUrl === undefined) delete process.env.FEISHU_TEST_GROUP_URL;
  else process.env.FEISHU_TEST_GROUP_URL = originalGroupUrl;
});

describe('late topic reload confirmation', () => {
  it('accepts a DOM-confirmed open after the reload exhausts the outer deadline', async () => {
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const tag = 'e2e-codex-marker-1798416613487';
    let now = 0;
    let reloaded = false;
    let opened = false;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const topicTitle = {
      box: { x: 220, y: 134, width: 330, height: 20 },
      row: { x: 210, y: 128, width: 380, height: 48 },
    };
    const mainRoot = {
      box: { x: 668, y: 112, width: 1190, height: 20 },
      row: { x: 640, y: 90, width: 1240, height: 60 },
    };
    const header = { x: 680, y: 18, width: 34, height: 20 };
    const locator: any = {
      first: () => locator,
      waitFor: vi.fn(async () => { throw new Error('not visible'); }),
      scrollIntoViewIfNeeded: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
    };
    const page = {
      evaluate: vi.fn(async (fn: unknown) => {
        if (typeof fn === 'function') return true;
        const source = String(fn);
        if (source.includes('data.includes(tag)')) {
          if (!reloaded) return [];
          return opened ? [topicTitle, mainRoot] : [topicTitle];
        }
        if (source.includes('labels.includes(text)')) return opened ? [header] : [];
        return [];
      }),
      waitForFunction: vi.fn(async () => {}),
      goto: vi.fn(async () => {
        reloaded = true;
        now += 120_000;
      }),
      url: () => 'about:blank',
      isClosed: () => false,
      waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
      viewportSize: () => ({ width: 1920, height: 1080 }),
      mouse: {
        move: vi.fn(async () => {}),
        wheel: vi.fn(async () => {}),
        click: vi.fn(async () => { opened = true; }),
      },
      getByText: () => locator,
    } as any;
    const agent = {
      aiWaitFor: vi.fn(async () => {}),
      aiAct: vi.fn(async () => { now += 30_000; }),
    } as any;

    await expect(openThreadForMessage(agent, { page, msgHint: tag, timeoutMs: 120_000 }))
      .resolves.toBeUndefined();
    expect(page.goto).toHaveBeenCalledOnce();
    expect(page.mouse.click).toHaveBeenCalledOnce();
    // The DOM already proved the topic open. A zero-time AI confirmation must
    // not turn that result back into a timeout.
    expect(agent.aiWaitFor).not.toHaveBeenCalled();
    expect(agent.aiAct).not.toHaveBeenCalled();
  });

  it('keeps the timeout when the list proof is missing and the shared deadline is gone', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.FEISHU_TEST_GROUP_URL = 'https://tenant.feishu.cn/next/messenger/oc_test';
    const tag = 'e2e-codex-marker-1798416613487';
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const locator: any = {
      first: () => locator,
      waitFor: vi.fn(async () => {}),
      scrollIntoViewIfNeeded: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
    };
    const page = {
      evaluate: vi.fn(async (fn: unknown) => (typeof fn === 'function' ? true : [])),
      waitForFunction: vi.fn(async () => {}),
      goto: vi.fn(async () => {}),
      url: () => 'about:blank',
      isClosed: () => false,
      waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
      viewportSize: () => ({ width: 1920, height: 1080 }),
      mouse: {
        move: vi.fn(async () => {}),
        wheel: vi.fn(async () => {}),
        click: vi.fn(async () => {}),
      },
      getByText: () => locator,
    } as any;
    const agent = {
      // The Topics-filter vision wait consumes the remaining 28.5s after the
      // list spent its 30s floor; the clamped click settle then reaches 60s.
      aiWaitFor: vi.fn(async () => { now += 28_500; }),
      aiAct: vi.fn(async () => {}),
    } as any;

    await expect(openThreadForMessage(agent, { page, msgHint: tag, timeoutMs: 60_000 }))
      .rejects.toThrow(/did not finish opening/);
    // Only the filter-tab wait ran; the zero-budget topic confirmation must not start.
    expect(agent.aiWaitFor).toHaveBeenCalledTimes(1);
  });
});
