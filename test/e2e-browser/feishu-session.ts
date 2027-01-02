import { LANE_CLEANUP_BUDGET_MS, SCENARIO_CLEANUP_TIMEOUT_MS, boundedCleanup, registerScenarioResource, scenarioSignal } from './scenario-lifecycle.js';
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
  MessengerNavigationError,
  ownedProcessWasReaped,
  STORAGE_STATE_PATH,
} from './helpers.js';
import { buildSession, releaseAll } from './session-setup.js';

export interface FeishuSession {
  laneKey: string;
  releaseLane?: () => Promise<void>;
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

async function acquireLaneBrowser(laneKey: string, own: (lane: LaneBrowser) => void): Promise<LaneBrowser> {
  for (;;) {
    scenarioSignal()?.throwIfAborted();
    const existing = laneBrowsers.get(laneKey);
    if (existing && !existing.closed) {
      own(existing);
      await existing.ready;
      scenarioSignal()?.throwIfAborted();
      if (!existing.closed) return existing;
      continue;
    }
    const lane: LaneBrowser = { ready: Promise.resolve(), closed: false };
    laneBrowsers.set(laneKey, lane);
    own(lane);
    lane.ready = (async () => {
      lane.browser = await createBrowser(true, true);
      if (lane.closed) {
        await lane.browser.close();
        throw new Error('Feishu lane closed during browser launch');
      }
      lane.context = await createContext(lane.browser, true);
      if (lane.closed) {
        await releaseAll([() => lane.context?.close(), () => lane.browser?.close()]);
        throw new Error('Feishu lane closed during context creation');
      }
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
      scenarioSignal()?.throwIfAborted();
      if (!lane.closed && !lane.context?.isClosed?.()) return lane;
      // A fresh context can close while its ready promise is settling. Handing
      // that generation to createPage makes the retry fail immediately with
      // Target closed; detach it and finish cleanup before acquiring another.
      await closeLaneBrowser(laneKey, lane);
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
  await closeLaneBrowser(laneKey, lane);
}

async function closeLaneBrowser(laneKey: string, lane: LaneBrowser): Promise<void> {
  // Detach this exact generation before awaiting protocol calls. A pending
  // launch closes itself when it returns and must not hold the retry hostage.
  markLaneClosed(laneKey, lane);
  // Run every stage even if an earlier one hangs or rejects. A context-only
  // failure is harmless once the owned browser is closed or force-killed; a
  // browser failure that forced kill could not recover leaves a live
  // Chromium behind and must reject so Midscene records a failed teardown
  // instead of reporting a clean lane. Booleans (not truthiness) decide
  // failure because a rejected promise can carry a falsy reason.
  const cleanupErrors: unknown[] = [];
  try {
    await boundedCleanup('Feishu lane context close', async () => { await lane.context?.close(); });
  } catch (error) {
    cleanupErrors.push(error);
    console.error('[e2e] Lane context close failed:', error);
  }
  let browserFailed = false;
  let browserError: unknown;
  try {
    await lane.browser?.close();
  } catch (error) {
    browserFailed = true;
    browserError = error;
    cleanupErrors.push(error);
    console.error('[e2e] Lane browser close failed:', error);
  }
  if (browserFailed && !ownedProcessWasReaped(browserError)) {
    if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, 'Lane browser cleanup failed');
    throw browserError;
  }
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
      const lane = await acquireLaneBrowser(laneKey, owned => {
        s.releaseLane = () => closeLaneBrowser(laneKey, owned);
        registerScenarioResource(s.releaseLane, true);
      });
      s.browser = lane.browser!;
      s.context = lane.context!;
      const { page } = await createPage(s.browser, s.context);
      s.page = page;
      page.once('crash', () => {
        // A crashed page can no longer release its own leases reliably. Close
        // the whole lane context now and let the next case rebuild it.
        void closeLaneBrowser(laneKey, lane).catch((cleanupError) => {
          console.error('[e2e] Lane cleanup after page crash failed:', cleanupError);
        });
      });
      s.agent = createAgent(page);
      try {
        await navigateToMessenger(page);
      } catch (error) {
        // A slow-but-alive cold load keeps the lane context (and its IndexedDB
        // cache) warm for the next case. Only retire the generation when the
        // navigation layer actually discarded the context, or when an unknown
        // error/mock shape cannot prove the context is reusable. The explicit
        // synchronous drop also covers a bounded context.close() whose 'close'
        // event never fired because the close hung past its bound.
        const contextStillAlive =
          error instanceof MessengerNavigationError
          && !error.contextDiscarded
          && !lane.context?.isClosed?.();
        if (!contextStillAlive) {
          // Dropping the map entry is not enough when context.close() hangs or
          // omits its event: the detached Chromium would survive every rebuild.
          // closeLaneBrowser is idempotent and also closes that owned browser.
          // This generation is detached from the map, so the later project
          // teardown no longer sees it; log a cleanup failure here instead of
          // replacing the original navigation error that fails the case.
          await closeLaneBrowser(laneKey, lane).catch((cleanupError) => {
            console.error('[e2e] Lane cleanup after navigation failure failed:', cleanupError);
          });
        }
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
  const steps: Array<{ run: () => unknown; timeoutMs: number }> = [
    { run: () => (opts.closeBotSession && agent && page ? closeSession(agent, page) : undefined), timeoutMs: SCENARIO_CLEANUP_TIMEOUT_MS },
    { run: () => agent?.destroy(), timeoutMs: SCENARIO_CLEANUP_TIMEOUT_MS },
    // Page close releases this case's chat leases and finalizes its own video.
    { run: () => page?.close(), timeoutMs: SCENARIO_CLEANUP_TIMEOUT_MS },
    { run: () => (opts.publishVideo ? publishLabeledPageVideo(page) : undefined), timeoutMs: SCENARIO_CLEANUP_TIMEOUT_MS },
    // A half-built session has no page to keep the lane alive; this releases the
    // whole context+browser chain, whose serial bounds can exceed one 30s step.
    { run: () => (!page ? session.releaseLane?.() : undefined), timeoutMs: LANE_CLEANUP_BUDGET_MS },
  ];
  await releaseAll(steps.map(({ run, timeoutMs }, index) =>
    () => boundedCleanup(`Feishu teardown step ${index + 1}`, async () => run(), timeoutMs)));
}
