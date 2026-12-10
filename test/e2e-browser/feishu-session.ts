/**
 * Feishu browser sessions are page-scoped per case and context-scoped per lane.
 * The lane's BrowserContext retains cookies and IndexedDB, so a later case does
 * not cold-sync the account's entire chat history. Its fresh Page still gives
 * each case independent agent/report/video state and releases chat leases on
 * close. Midscene's project teardown calls closeFeishuLane for the final close.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { PlaywrightAgent } from '@midscene/web/playwright';
import { publishLabeledPageVideo } from './e2e-video.js';
import {
  checkPrerequisites,
  closeSession,
  createAgent,
  createBrowser,
  createContext,
  createPage,
  navigateToMessenger,
  STORAGE_STATE_PATH,
} from './helpers.js';
import { buildSession, releaseAll } from './session-setup.js';

export interface FeishuSession {
  laneKey: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  agent: PlaywrightAgent;
}

interface LaneBrowser {
  browser?: Browser;
  context?: BrowserContext;
  ready: Promise<void>;
  closed: boolean;
}

const laneBrowsers = new Map<string, LaneBrowser>();
const laneScope = new AsyncLocalStorage<string>();

export function runWithFeishuLane<T>(laneKey: string, run: () => Promise<T>): Promise<T> {
  return laneScope.run(laneKey, run);
}

function markLaneClosed(laneKey: string, lane: LaneBrowser): void {
  lane.closed = true;
  if (laneBrowsers.get(laneKey) === lane) laneBrowsers.delete(laneKey);
}

async function acquireLaneBrowser(laneKey: string): Promise<LaneBrowser> {
  for (;;) {
    const existing = laneBrowsers.get(laneKey);
    if (existing && !existing.closed) {
      await existing.ready;
      if (!existing.closed) return existing;
      continue;
    }
    const lane: LaneBrowser = { ready: Promise.resolve(), closed: false };
    laneBrowsers.set(laneKey, lane);
    lane.ready = (async () => {
      lane.browser = await createBrowser();
      lane.context = await createContext(lane.browser);
      lane.context.once('close', () => {
        markLaneClosed(laneKey, lane);
        // A white-screen recovery closes the context while its case fails. Do
        // not leave an otherwise unused Chromium running until the lane ends.
        void lane.browser?.close().catch(() => {});
      });
      lane.browser.once('disconnected', () => markLaneClosed(laneKey, lane));
    })();
    try {
      await lane.ready;
      return lane;
    } catch (error) {
      markLaneClosed(laneKey, lane);
      await lane.browser?.close().catch(() => {});
      throw error;
    }
  }
}

/** Close the retained context and browser at the lane's project teardown. */
export async function closeFeishuLane(laneKey: string): Promise<void> {
  const lane = laneBrowsers.get(laneKey);
  if (!lane) return;
  markLaneClosed(laneKey, lane);
  await lane.ready.catch(() => {});
  await releaseAll([
    () => lane.context?.close(),
    () => lane.browser?.close(),
  ]);
}

/** Test/direct-runner cleanup; normal CI uses each project's teardown instead. */
export async function closeAllFeishuLanes(): Promise<void> {
  await Promise.all([...laneBrowsers.keys()].map(closeFeishuLane));
}

/** Chromium Context from the lane, then a fresh page and the case's chat. */
export async function openFeishuSession(
  enter?: (page: Page, agent: PlaywrightAgent) => Promise<void>,
  opts?: { laneKey?: string },
): Promise<FeishuSession> {
  checkPrerequisites();
  if (!existsSync(STORAGE_STATE_PATH)) {
    throw new Error('storageState.json not found. Run: bun run test:e2e-browser:setup');
  }
  const laneKey = opts?.laneKey ?? laneScope.getStore() ?? 'feishu-standalone';
  return buildSession<FeishuSession>(
    { laneKey },
    async (s) => {
      const lane = await acquireLaneBrowser(laneKey);
      s.browser = lane.browser!;
      s.context = lane.context!;
      const { page } = await createPage(s.browser, s.context);
      s.page = page;
      page.once('crash', () => {
        // A crashed page can no longer release its own leases reliably. Close
        // the whole lane context now and let the next case rebuild it.
        void closeFeishuLane(laneKey);
      });
      s.agent = createAgent(page);
      try {
        await navigateToMessenger(page);
      } catch (error) {
        // navigateToMessenger already bounded-close()d this context; if that close
        // hung past its bound the 'close' event may never fire and the lane would
        // stay closed=false, so the next case would reuse a poisoned context.
        // Drop the lane synchronously; the late close event is identity-guarded.
        markLaneClosed(laneKey, lane);
        throw error;
      }
      if (enter) await enter(page, s.agent);
    },
    (s) => releaseFeishuSession(s, { closeBotSession: false, publishVideo: true }),
  );
}

/**
 * Close only this case's page/agent. The lane context remains alive for the
 * next case; a half-built session with no page closes it instead.
 */
export async function releaseFeishuSession(
  session: Partial<FeishuSession>,
  opts: { closeBotSession: boolean; publishVideo: boolean },
): Promise<void> {
  const { agent, page } = session;
  await releaseAll([
    () => (opts.closeBotSession && agent && page ? closeSession(agent, page) : undefined),
    () => agent?.destroy(),
    // Page close releases this case's chat leases and finalizes its own video.
    () => page?.close(),
    () => (opts.publishVideo ? publishLabeledPageVideo(page) : undefined),
    () => (!page && session.laneKey ? closeFeishuLane(session.laneKey) : undefined),
  ]);
}
