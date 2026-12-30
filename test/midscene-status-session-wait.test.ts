import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForNewStatusSession } from './e2e-browser/feishu-conversation.e2e.js';

const OLD_SESSION = '090939bc-d353-4655-a81d-e8de0f9e2347';
const HISTORICAL_SESSION = '11111111-2222-4333-8444-555555555555';
const NEW_SESSION = '6d126755-23f8-421d-9fd2-0ba26bfe15a7';

function pageWithText(readText: () => string): any {
  return {
    locator: (selector: string) => {
      if (selector !== 'body') throw new Error(`unexpected locator: ${selector}`);
      return { innerText: vi.fn(async () => readText()) };
    },
    viewportSize: () => ({ width: 1920, height: 1080 }),
    mouse: { move: vi.fn(async () => {}), wheel: vi.fn(async () => {}) },
    // No 「N 条新消息」 pill; scrolling still exercises the real nudge path.
    getByText: () => ({ count: vi.fn(async () => 0) }),
    waitForTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    isClosed: () => false,
  };
}

interface MockNode {
  innerText: string | (() => string);
  parentElement: MockNode | null;
  rect: { left: number; right: number; height: number };
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  getBoundingClientRect(): { left: number; right: number; top: number; height: number; width: number };
}

function node(
  innerText: string | (() => string),
  opts: {
    parent?: MockNode | null;
    left?: number;
    right?: number;
    height?: number;
    scrollHeight?: number;
    clientHeight?: number;
    overflowY?: string;
  } = {},
): MockNode {
  const rect = { left: opts.left ?? 0, right: opts.right ?? 1920, height: opts.height ?? 1000 };
  const el: MockNode = {
    parentElement: opts.parent ?? null,
    rect,
    scrollHeight: opts.scrollHeight ?? 0,
    clientHeight: opts.clientHeight ?? 0,
    overflowY: opts.overflowY ?? 'auto',
    getBoundingClientRect: () => ({ top: 0, width: rect.right - rect.left, ...rect }),
  } as MockNode;
  Object.defineProperty(el, 'innerText', {
    get: typeof innerText === 'function' ? innerText : () => innerText,
  });
  return el;
}

/**
 * Build a page whose probe match starts at `root`, attach the chain top to a
 * document.body sentinel, and install the DOM globals the in-page walker uses.
 */
function pageWithTopicRegion(root: MockNode): any {
  const body = node('body', { left: 0, right: 1920, height: 1080 });
  let top: MockNode = root;
  while (top.parentElement) top = top.parentElement;
  top.parentElement = body;
  vi.stubGlobal('document', { body, documentElement: { clientWidth: 1920 } });
  vi.stubGlobal('getComputedStyle', (el: MockNode) => ({ overflowY: el.overflowY }));
  const page = pageWithText(() => 'body');
  page.getByText = vi.fn((text: unknown) => ({
    count: vi.fn(async () => (typeof text === 'string' && text.startsWith('e2e-cmd-') ? 1 : 0)),
    last: () => ({
      evaluate: async (fn: (...args: any[]) => string, ...args: unknown[]) => fn(root, ...args),
    }),
  }));
  return page;
}

const ROOT_MESSAGE = 'e2e-cmd-1798578993948 RECALL_FIRST_MARKER probe';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('status session reply recovery', () => {
  it('reopens a stale topic and returns only the newly rendered session id', async () => {
    vi.useFakeTimers();
    let text = `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`;
    const page = pageWithText(() => text);
    const seen = new Set([OLD_SESSION]);
    const reopen = vi.fn(async () => {
      // Reopening may hydrate an older reply that was not in the initial DOM.
      // Only the answer after the latest /status echo belongs to this wait.
      text = `/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中\n`
        + `/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    });
    const waiting = waitForNewStatusSession(page, seen, 60_000, reopen);
    const assertion = expect(waiting).resolves.toBe(NEW_SESSION);
    await vi.advanceTimersByTimeAsync(60_001);
    await assertion;
    expect(reopen).toHaveBeenCalledOnce();
    expect(seen).toEqual(new Set([OLD_SESSION, NEW_SESSION]));
  });

  it('uses the exact-id matcher during hydration grace after a late reopen', async () => {
    vi.useFakeTimers();
    let text = `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`;
    const page = pageWithText(() => text);
    const reopen = vi.fn(async () => {
      // Finish after the original 60s deadline so the first successful read
      // happens in the bounded hydration-grace path, not the main loop.
      await page.waitForTimeout(30_000);
      text = `/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    });
    const waiting = waitForNewStatusSession(page, new Set([OLD_SESSION]), 60_000, reopen);
    const assertion = expect(waiting).resolves.toBe(NEW_SESSION);
    await vi.advanceTimersByTimeAsync(90_001);
    await assertion;
    expect(reopen).toHaveBeenCalledOnce();
  });

  it('still rejects when reopening only exposes an already-seen session id', async () => {
    vi.useFakeTimers();
    const page = pageWithText(() => `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`);
    const reopen = vi.fn(async () => {});
    const waiting = waitForNewStatusSession(page, new Set([OLD_SESSION]), 60_000, reopen);
    const assertion = expect(waiting).rejects.toThrow(/No \/status reply with a new session id/);
    await vi.advanceTimersByTimeAsync(80_001);
    await assertion;
    expect(reopen).toHaveBeenCalledOnce();
  });

  const MAIN = { left: 610, right: 1920, height: 900 };
  const SCROLLER = { ...MAIN, scrollHeight: 2_000, clientHeight: 900, overflowY: 'auto' as const };

  it('reads the main-area scroller and ignores a shared wrapper with other topics', async () => {
    const topic = `${ROOT_MESSAGE}\n/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    const sharedText = `${topic}\n/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`;
    const shared = node(sharedText, { left: 0, right: 1920, height: 1080 });
    const scroller = node(topic, { ...SCROLLER, parent: shared });
    const batch = node(topic, { left: 610, right: 1920, height: 400, parent: scroller });
    const root = node(`${ROOT_MESSAGE}\n`, { parent: batch });
    const page = pageWithTopicRegion(root);

    await expect(waitForNewStatusSession(page, new Set(), 60_000, undefined, ROOT_MESSAGE))
      .resolves.toBe(NEW_SESSION);
  });

  it('does not accept a historical unseen reply after the current empty echo', async () => {
    vi.useFakeTimers();
    const topic = `${ROOT_MESSAGE}\n/status\n`;
    const sharedText = `${topic}\n/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`;
    const shared = node(sharedText, { left: 0, right: 1920, height: 1080 });
    const scroller = node(topic, { ...SCROLLER, parent: shared });
    const root = node(`${ROOT_MESSAGE}\n`, { parent: scroller });
    const page = pageWithTopicRegion(root);
    const reopen = vi.fn(async () => {});

    const waiting = waitForNewStatusSession(page, new Set(), 60_000, reopen, ROOT_MESSAGE);
    const assertion = expect(waiting).rejects.toThrow(/No \/status reply with a new session id/);
    await vi.advanceTimersByTimeAsync(80_001);
    await assertion;
  });

  it('fails closed when the probe is only under body-level wrappers', async () => {
    vi.useFakeTimers();
    const root = node(`${ROOT_MESSAGE}\n`);
    const page = pageWithTopicRegion(root);
    const waiting = waitForNewStatusSession(page, new Set(), 60_000, undefined, ROOT_MESSAGE);
    const assertion = expect(waiting).rejects.toThrow(/No \/status reply with a new session id/);
    await vi.advanceTimersByTimeAsync(80_001);
    await assertion;
  });

  it('keeps waiting when the current echo is not mounted yet and the shared wrapper holds history', async () => {
    vi.useFakeTimers();
    const early = `${ROOT_MESSAGE}\nACK-${ROOT_MESSAGE.slice(0, 20)}`;
    const ready = `${ROOT_MESSAGE}\n/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    let reads = 0;
    const scrollerText = () => {
      reads += 1;
      return reads <= 2 ? early : ready;
    };
    const sharedText = `${early}\n/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`;
    const shared = node(sharedText, { left: 0, right: 1920, height: 1080 });
    const scroller = node(scrollerText, { ...SCROLLER, parent: shared });
    const root = node(`${ROOT_MESSAGE}\n`, { parent: scroller });
    const page = pageWithTopicRegion(root);

    const waiting = waitForNewStatusSession(page, new Set(), 60_000, vi.fn(), ROOT_MESSAGE);
    const assertion = expect(waiting).resolves.toBe(NEW_SESSION);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it('reads a reply mounted in a later virtualized batch than the root', async () => {
    const oldBatch = `${ROOT_MESSAGE}\n/status\nSession: ${OLD_SESSION}\nStatus: 等待中`;
    const scrollerText = `${oldBatch}\n/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    const shared = node(scrollerText, { left: 0, right: 1920, height: 1080 });
    const scroller = node(scrollerText, { ...SCROLLER, parent: shared });
    const batchA = node(oldBatch, { left: 610, right: 1920, height: 400, parent: scroller });
    const root = node(`${ROOT_MESSAGE}\n`, { parent: batchA });
    const page = pageWithTopicRegion(root);

    await expect(
      waitForNewStatusSession(page, new Set([OLD_SESSION]), 60_000, undefined, ROOT_MESSAGE),
    ).resolves.toBe(NEW_SESSION);
  });

  it('uses the main-area column when the topic does not scroll', async () => {
    const topic = `${ROOT_MESSAGE}\n/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    const shared = node(topic, { left: 0, right: 1920, height: 1080 });
    const column = node(topic, { left: 610, right: 1920, height: 600, parent: shared });
    const root = node(`${ROOT_MESSAGE}\n`, { parent: column });
    const page = pageWithTopicRegion(root);

    await expect(waitForNewStatusSession(page, new Set(), 60_000, undefined, ROOT_MESSAGE))
      .resolves.toBe(NEW_SESSION);
  });
});
