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

function pageWithScopedText(rootMessage: string, scoped: string, body: string, bodyScope = false): any {
  const page = pageWithText(() => body);
  const scopeParent = { innerText: scoped, parentElement: null };
  const root = {
    innerText: `${rootMessage}\n`,
    parentElement: bodyScope ? globalThis.document.body : scopeParent,
  };
  page.getByText = vi.fn(() => ({
    count: vi.fn(async () => 0),
    last: () => ({
      evaluate: async (fn: (root: any, command: string) => string, command: string) => fn(root, command),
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

  it('ignores a historical unseen echo outside the current probe topic', async () => {
    const scoped = `${ROOT_MESSAGE}\n/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    const body = `${scoped}\n/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`;
    const page = pageWithScopedText(ROOT_MESSAGE, scoped, body);
    const reopen = vi.fn(async () => {});

    await expect(waitForNewStatusSession(page, new Set(), 60_000, reopen, ROOT_MESSAGE))
      .resolves.toBe(NEW_SESSION);
    expect(reopen).not.toHaveBeenCalled();
  });

  it('does not accept a historical unseen reply after the current empty echo', async () => {
    vi.useFakeTimers();
    const scoped = `${ROOT_MESSAGE}\n/status\n`;
    const body = `${scoped}\n/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`;
    const page = pageWithScopedText(ROOT_MESSAGE, scoped, body);
    const reopen = vi.fn(async () => {});
    const waiting = waitForNewStatusSession(page, new Set(), 60_000, reopen, ROOT_MESSAGE);
    const assertion = expect(waiting).rejects.toThrow(/No \/status reply with a new session id/);
    await vi.advanceTimersByTimeAsync(80_001);
    await assertion;
  });

  it('fails closed when only a body-wide match could prove the reply', async () => {
    vi.useFakeTimers();
    const scoped = `${ROOT_MESSAGE}\n/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    const body = `${scoped}\n/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`;
    vi.stubGlobal('document', { body: { innerText: body, parentElement: null }, documentElement: {} });
    const page = pageWithScopedText(ROOT_MESSAGE, scoped, body, true);
    const waiting = waitForNewStatusSession(page, new Set(), 60_000, undefined, ROOT_MESSAGE);
    const assertion = expect(waiting).rejects.toThrow(/No \/status reply with a new session id/);
    await vi.advanceTimersByTimeAsync(80_001);
    await assertion;
  });
});
