// Must be the first import: this file mocks node:fs, so it must run inside the
// data-dir fence (same requirement as midscene-session-leak.test.ts).
import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessengerNavigationError } from './e2e-browser/helpers.js';
import { SCENARIO_CLEANUP_TIMEOUT_MS } from './e2e-browser/scenario-lifecycle.js';

// Fakes node:fs so the storage-state prerequisite passes without a real login state.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const existsSync = (p: import('node:fs').PathLike) =>
    String(p).endsWith('storageState.json') || fs.existsSync(p);
  return { ...fs, existsSync, default: { ...fs, existsSync } };
});

const fake = vi.hoisted(() => ({
  browsers: [] as any[],
  contexts: [] as any[],
  pages: [] as any[],
  // First navigation fails (as after the bounded context-close recovery); the
  // second succeeds so the test can inspect which lane it reused.
  navigate: vi.fn(async () => {}),
  // When true the lane context reports closed even though the mock close event
  // never fires, exercising the isClosed() race conjunct.
  contextClosed: false,
  closeOnListen: false,
  // The first fresh context reports closed via isClosed() without firing its
  // close listener, exercising the acquire-time isClosed() conjunct.
  silentCloseOnAcquire: false,
  contextClose: undefined as undefined | (() => Promise<void>),
}));

vi.mock('./e2e-browser/e2e-video.js', () => ({
  e2eVideoRecordingEnabled: () => false,
  E2E_VIDEO_DIR: '/tmp/x',
  publishLabeledPageVideo: vi.fn(),
  publishPageVideo: vi.fn(),
}));

vi.mock('./e2e-browser/helpers.js', async (importOriginal) => {
  const helpers = await importOriginal<typeof import('./e2e-browser/helpers.js')>();
  const makeContext = () => {
    const context: any = {
      closed: false,
      // Closed state reported by isClosed() without the 'close' event firing.
      silentClosed: false,
      // close() resolves for teardown but deliberately never dispatches the
      // 'close' event, so the lane cannot be retired by the event listener.
      once: (event: string, listener: () => void) => {
        if (event === 'close' && fake.closeOnListen) {
          fake.closeOnListen = false;
          context.closed = true;
          listener();
        }
      },
      close: () => fake.contextClose?.() ?? Promise.resolve(),
      isClosed: () => context.closed || context.silentClosed || fake.contextClosed,
    };
    if (fake.silentCloseOnAcquire) {
      fake.silentCloseOnAcquire = false;
      context.silentClosed = true;
    }
    fake.contexts.push(context);
    return context;
  };
  return {
    ...helpers,
    checkPrerequisites: () => {},
    createBrowser: async () => {
      const browser: any = { once: () => {}, close: vi.fn(async () => {}) };
      fake.browsers.push(browser);
      return browser;
    },
    createContext: async () => makeContext(),
    createPage: async (_b: any, existing?: any) => {
      const context = existing ?? makeContext();
      if (context.isClosed()) {
        throw new Error('browserContext.newPage: browserContext.close: Target page, context or browser has been closed');
      }
      const page: any = { close: async () => {}, once: () => {}, context: () => context };
      fake.pages.push(page);
      return { context, page };
    },
    createAgent: () => ({ destroy: async () => {} }),
    navigateToMessenger: (...args: any[]) => fake.navigate(...args),
  };
});

const { openFeishuSession, closeAllFeishuLanes } = await import('./e2e-browser/feishu-session.js');

afterEach(async () => {
  await closeAllFeishuLanes();
  fake.browsers.length = 0;
  fake.contexts.length = 0;
  fake.pages.length = 0;
  fake.navigate.mockReset();
  fake.contextClosed = false;
  fake.closeOnListen = false;
  fake.silentCloseOnAcquire = false;
  fake.contextClose = undefined;
  vi.useRealTimers();
});

describe('Feishu lane recovery after a failed navigation', () => {
  it('rebuilds the lane instead of reusing a context whose close event never fires', async () => {
    fake.navigate.mockImplementationOnce(async () => {
      throw new Error('Feishu Messenger chat list did not load');
    });

    await expect(openFeishuSession(undefined, { laneKey: 'lane-recovery' }))
      .rejects.toThrow(/did not load/);

    const second = await openFeishuSession(undefined, { laneKey: 'lane-recovery' });
    // The failed first attempt must have retired its lane; the second open builds
    // a fresh browser/context rather than reusing the poisoned one.
    expect(fake.browsers).toHaveLength(2);
    expect(fake.browsers[0].close).toHaveBeenCalledOnce();
    expect(fake.contexts).toHaveLength(2);
    expect(second.context).not.toBe(fake.contexts[0]);
  });

  it('keeps and reuses the lane when navigation reports a slow-but-alive context', async () => {
    // The avalanche fix: a terminal load failure with contextDiscarded=false
    // (skeleton/slow sync) must NOT retire the lane. The next case reuses the
    // same BrowserContext so its cookies/IndexedDB cache stay warm.
    fake.navigate.mockImplementationOnce(async () => {
      throw new MessengerNavigationError('still syncing', { contextDiscarded: false });
    });

    await expect(openFeishuSession(undefined, { laneKey: 'lane-warm' }))
      .rejects.toMatchObject({ contextDiscarded: false });

    const second = await openFeishuSession(undefined, { laneKey: 'lane-warm' });
    expect(fake.browsers).toHaveLength(1);
    expect(fake.contexts).toHaveLength(1);
    expect(second.context).toBe(fake.contexts[0]);
  });

  it('retires the lane when navigation explicitly discards the context', async () => {
    fake.navigate.mockImplementationOnce(async () => {
      throw new MessengerNavigationError('white screen', { contextDiscarded: true });
    });

    await expect(openFeishuSession(undefined, { laneKey: 'lane-discarded' }))
      .rejects.toMatchObject({ contextDiscarded: true });

    const second = await openFeishuSession(undefined, { laneKey: 'lane-discarded' });
    expect(fake.browsers).toHaveLength(2);
    expect(fake.browsers[0].close).toHaveBeenCalledOnce();
    expect(fake.contexts).toHaveLength(2);
    expect(second.context).not.toBe(fake.contexts[0]);
  });

  it('rebuilds a new lane whose context closes while acquisition is completing', async () => {
    // Live retry 53146006448 reached createPage with a closed fresh context
    // after a white-screen rebuild. Reproduce that close before acquisition
    // returns, so the old guard fails with the same Target closed error.
    fake.closeOnListen = true;

    const session = await openFeishuSession(undefined, { laneKey: 'lane-closed-during-acquire' });

    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[0].closed).toBe(true);
    expect(session.context).toBe(fake.contexts[1]);
    expect(fake.pages).toHaveLength(1);
  });

  it('rebuilds a fresh lane whose context reports closed without a close event', async () => {
    // Event-loss race during acquisition: isClosed() reports the generation
    // closed but the 'close' listener never ran, so lane.closed stays false.
    fake.silentCloseOnAcquire = true;

    const session = await openFeishuSession(undefined, { laneKey: 'lane-silent-close-acquire' });

    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[0].closed).toBe(false);
    expect(fake.contexts[0].isClosed()).toBe(true);
    expect(session.context).toBe(fake.contexts[1]);
    expect(fake.pages).toHaveLength(1);
  });

  it('retires a lane whose context is already closed even on a non-discarded error', async () => {
    // Race: the navigation classified the load as slow-but-alive
    // (contextDiscarded=false), but the context itself reports closed. The
    // isClosed() conjunct must still force retirement/rebuild.
    fake.navigate.mockImplementationOnce(async () => {
      fake.contextClosed = true;
      throw new MessengerNavigationError('still syncing', { contextDiscarded: false });
    });

    await expect(openFeishuSession(undefined, { laneKey: 'lane-closed-race' }))
      .rejects.toMatchObject({ contextDiscarded: false });

    // The closed state belongs to the discarded generation, not its fresh
    // replacement; otherwise every rebuilt context would report closed too.
    fake.contextClosed = false;
    const second = await openFeishuSession(undefined, { laneKey: 'lane-closed-race' });
    expect(fake.browsers).toHaveLength(2);
    expect(fake.browsers[0].close).toHaveBeenCalledOnce();
    expect(fake.contexts).toHaveLength(2);
    expect(second.context).not.toBe(fake.contexts[0]);
  });

  it('still closes the owned browser when the context close wedges', async () => {
    vi.useFakeTimers();
    await openFeishuSession(undefined, { laneKey: 'lane-wedged-teardown' });
    const browser = fake.browsers[0];
    fake.contextClose = () => new Promise<void>(() => {});

    const closing = closeAllFeishuLanes();
    await vi.advanceTimersByTimeAsync(SCENARIO_CLEANUP_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);

    // The context has its own bound; its failure must not prevent the browser's
    // independent graceful-close/forced-kill fallback from running.
    expect(browser.close).toHaveBeenCalledOnce();
    await closing;
  });

  it('rejects lane teardown when browser.close rejects with a falsy reason', async () => {
    await openFeishuSession(undefined, { laneKey: 'lane-falsy-rejection' });
    fake.browsers[0].close.mockRejectedValueOnce(undefined);

    // A rejected promise can carry undefined; failure must be decided by the
    // rejection flag, not the truthiness of the reason.
    await expect(closeAllFeishuLanes()).rejects.toBeUndefined();
  });
});
