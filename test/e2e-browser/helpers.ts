import { AGENT_DESTROY_TIMEOUT_MS, SCENARIO_CLEANUP_TIMEOUT_MS, boundedCleanup, registerScenarioResource, scenarioSignal } from './scenario-lifecycle.js';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from 'playwright';
import { PlaywrightAgent } from '@midscene/web/playwright';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import 'dotenv/config';
import { E2E_VIDEO_DIR, e2eVideoRecordingEnabled } from './e2e-video.js';
import { RECALL_FIRST_MARKER_TOKEN } from '../helpers/mock-llm-server/marker-extractor.js';
import { chatLeaseKey, dmLeaseKey, holdLeaseForPage } from './chat-lease.js';
import { attachAgentToReportScope } from './report-scope.js';
import { BoundedSerialQueue } from './load-queue.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');

export const STORAGE_STATE_PATH = path.join(PROJECT_ROOT, 'storageState.json');

export const BROWSER_CONFIG = {
  viewport: { width: 1920, height: 1080 } as const,
  deviceScaleFactor: 1,
  locale: 'zh-CN',
};

/**
 * The test bots, named after their CLI. Claude, Codex and the public CLIs of
 * the core-clis lane run on CI against the mock LLM; ClaudeSandbox is Claude
 * Code with `sandbox: true` (core-sandbox lane); Aiden and CoCo are internal
 * CLIs that only run where they are installed.
 */
export const BOT_NAMES = ['Claude', 'CoCo', 'Codex', 'OpenCode', 'Aiden', 'Pi', 'OhMyPi', 'Kimi', 'Antigravity', 'Grok', 'ClaudeSandbox'] as const;
export type BotName = (typeof BOT_NAMES)[number];

// ---------------------------------------------------------------------------
// Env helpers
// ---------------------------------------------------------------------------

/** `BOTMUX_MOCK_LLM=1`: CLIs talk to the synthetic model in test/helpers/mock-llm-server. */
export function mockLlmEnabled(): boolean {
  return process.env.BOTMUX_MOCK_LLM === '1' || process.env.BOTMUX_MOCK_LLM === 'true';
}

export function getRequiredEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(
      `Missing required env var: ${key}. Copy .env.example to .env and fill in values.`,
    );
  }
  return value;
}

/** Derive messenger base URL from FEISHU_TEST_GROUP_URL. */
export function getMessengerUrl(): string {
  const groupUrl = getRequiredEnv('FEISHU_TEST_GROUP_URL');
  const url = new URL(groupUrl);
  return `${url.origin}/next/messenger`;
}

/** Regular group chat name (普通群). */
export function getGroupChatName(): string {
  return process.env.FEISHU_TEST_GROUP_CHAT_NAME ?? '普通群聊';
}

/** Topic group chat name (话题群). */
export function getTopicGroupChatName(): string {
  return process.env.FEISHU_TEST_TOPIC_GROUP_NAME ?? '话题群聊';
}

// ---------------------------------------------------------------------------
// Prerequisites
// ---------------------------------------------------------------------------

function isFontInstalled(fontPattern: string): boolean {
  try {
    const result = execSync(`fc-list | grep -i "${fontPattern}"`, {
      encoding: 'utf-8',
    });
    return result.trim().length > 0;
  } catch {
    return false;
  }
}

export function checkPrerequisites(): void {
  const requiredVars = [
    'FEISHU_TEST_GROUP_URL',
    'MIDSCENE_MODEL_NAME',
    'MIDSCENE_MODEL_API_KEY',
  ];
  const missing = requiredVars.filter((v) => !process.env[v]);
  if (missing.length > 0) {
    throw new Error(
      `Missing env vars: ${missing.join(', ')}\n` +
      'Copy .env.example to .env and fill in your values.',
    );
  }

  const fontChecks = [
    { pattern: 'noto.*emoji', name: 'fonts-noto-color-emoji', purpose: 'emoji' },
    { pattern: 'noto.*cjk', name: 'fonts-noto-cjk', purpose: 'CJK' },
  ];
  const missingFonts = fontChecks.filter((f) => !isFontInstalled(f.pattern));
  if (missingFonts.length > 0) {
    const installCmd = missingFonts.map((f) => f.name).join(' ');
    console.warn(
      `Warning: missing fonts (${missingFonts.map((f) => f.purpose).join(', ')}):\n` +
      `  apt install ${installCmd}\n` +
      'Tests will run but emoji/CJK may render as squares.',
    );
  }
}

// ---------------------------------------------------------------------------
// Browser / page / agent creation
// ---------------------------------------------------------------------------

/** Bound the localhost connect handshake; Playwright's connect() has no default deadline. */
const BROWSER_CONNECT_TIMEOUT_MS = 30_000;

function abortableConnect<T>(connect: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return connect;
  const sig: AbortSignal = signal;
  if (sig.aborted) return Promise.reject(sig.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(sig.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Browser connect timed out after ${BROWSER_CONNECT_TIMEOUT_MS}ms`));
    }, BROWSER_CONNECT_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      sig.removeEventListener('abort', onAbort);
    }
    sig.addEventListener('abort', onAbort, { once: true });
    connect.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

/**
 * Marker carried by a close rejection after the owned BrowserServer kill
 * succeeded: graceful close failed, but the owned Chromium was reaped, so no
 * process is left behind. A rejection without it means forced recovery failed.
 */
const OWNED_PROCESS_REAPED = Symbol.for('botmux.e2e.owned-process-reaped');

function markOwnedProcessReaped(error: unknown): void {
  if (error && typeof error === 'object') {
    (error as Record<symbol, boolean>)[OWNED_PROCESS_REAPED] = true;
  }
}

export function ownedProcessWasReaped(error: unknown): boolean {
  return !!error && typeof error === 'object'
    && (error as Record<symbol, boolean>)[OWNED_PROCESS_REAPED] === true;
}

export async function createBrowser(headless = true, retainOnSuccess = false): Promise<Browser> {
  scenarioSignal()?.throwIfAborted();
  // launchServer keeps a public handle to the exact Chromium this case owns.
  // Plain launch() exposes no process handle, so a hung close could only be
  // raced (leaking the browser) or swept with an unsafe process-name kill.
  const server = await chromium.launchServer({ headless });
  const closeServer = server.close.bind(server);
  const killServer = server.kill.bind(server);
  const killOwnedBrowser = () => boundedCleanup('Browser forced kill', killServer, 5_000);
  let browser: Browser | undefined;
  let nativeBrowserClose: ((...args: any[]) => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  // One memoized closer owns the server from the instant launchServer resolves,
  // including the connect window where `browser` does not exist yet.
  const closeOwned = (...args: any[]): Promise<void> => closing ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!browser) {
        // Connect never finished (timeout/abort/rejection): only the server exists.
        await killOwnedBrowser();
        return;
      }
      let outcome: 'closed' | 'timeout';
      try {
        outcome = await Promise.race([
          Promise.all([nativeBrowserClose?.(...args), closeServer()]).then(() => 'closed' as const),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), SCENARIO_CLEANUP_TIMEOUT_MS);
          }),
        ]);
      } catch (error) {
        console.warn('[e2e] Browser graceful close failed; killing only its owned Chromium');
        try {
          await killOwnedBrowser();
        } catch (killError) {
          throw new AggregateError([error, killError], 'Browser graceful and forced close both failed');
        }
        // Preserve the existing cleanup-failure result, but never leave the
        // owned process alive merely because graceful close rejected early.
        // Mark it reaped so callers that only need to signal a leaked process
        // can treat the rejected close as recovered.
        markOwnedProcessReaped(error);
        throw error;
      }
      if (outcome === 'closed') return;
      console.warn(`[e2e] Browser close timed out after ${SCENARIO_CLEANUP_TIMEOUT_MS}ms; killing only its owned Chromium`);
      // BrowserServer.kill terminates the process spawned above, never a
      // same-named process belonging to another lane or the host fleet.
      await killOwnedBrowser();
    } finally {
      clearTimeout(timer);
    }
  })();
  registerScenarioResource(() => closeOwned(), retainOnSuccess);

  try {
    browser = await abortableConnect(
      chromium.connect(server.wsEndpoint(), { timeout: BROWSER_CONNECT_TIMEOUT_MS }),
      scenarioSignal(),
    );
  } catch (error) {
    // Bounded reap of the server we own; preserve the original connect error.
    await closeOwned().catch(() => {});
    throw error;
  }
  const abortSignal = scenarioSignal();
  if (abortSignal?.aborted) {
    await closeOwned().catch(() => {});
    abortSignal.throwIfAborted();
  }

  nativeBrowserClose = browser.close.bind(browser);
  browser.close = ((...args: any[]) => closeOwned(...args)) as Browser['close'];
  scenarioSignal()?.throwIfAborted();
  return browser;
}

export async function createContext(browser: Browser, retainOnSuccess = false): Promise<BrowserContext> {
  const contextOpts: BrowserContextOptions = {
    viewport: BROWSER_CONFIG.viewport,
    deviceScaleFactor: BROWSER_CONFIG.deviceScaleFactor,
    locale: BROWSER_CONFIG.locale,
  };
  if (existsSync(STORAGE_STATE_PATH)) {
    contextOpts.storageState = STORAGE_STATE_PATH;
  }
  // Continuous WebM of this context. Enabled only for Midscene runs
  // (`BOTMUX_E2E_RECORD_VIDEO=1`); each page's file is saved when that page closes.
  if (e2eVideoRecordingEnabled()) {
    await mkdir(E2E_VIDEO_DIR, { recursive: true });
    // Half resolution: a full-HD recording ran 40–60 MB per case. Midscene
    // screenshots still come from the full-size page.
    contextOpts.recordVideo = {
      dir: E2E_VIDEO_DIR,
      size: {
        width: BROWSER_CONFIG.viewport.width / 2,
        height: BROWSER_CONFIG.viewport.height / 2,
      },
    };
  }
  const context = await browser.newContext(contextOpts);
  const close = context.close.bind(context);
  let closing: Promise<void> | undefined;
  context.close = (...args) => closing ??= boundedCleanup('Context close', () => close(...args));
  registerScenarioResource(() => context.close(), retainOnSuccess);
  scenarioSignal()?.throwIfAborted();
  return context;
}

export async function createPage(
  browser: Browser,
  existingContext?: BrowserContext,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = existingContext ?? await createContext(browser);
  if (existingContext) registerScenarioResource(() => context.close(), true);
  const page = await context.newPage();
  const close = page.close.bind(page);
  let closing: Promise<void> | undefined;
  page.close = (...args) => closing ??= boundedCleanup('Page close', () => close(...args));
  registerScenarioResource(() => page.close());
  scenarioSignal()?.throwIfAborted();
  return { context, page };
}

export function createAgent(page: Page): PlaywrightAgent {
  // Feishu is a rich web app, not a native-select form. Midscene's optional
  // base-select stylesheet is cosmetic here, and its fire-and-forget injection
  // races Messenger navigation (Execution context was destroyed on every load).
  const agent = new PlaywrightAgent(page, { forceChromeSelectRendering: false });
  attachAgentToReportScope(agent);
  const destroy = agent.destroy.bind(agent);
  let destroying: Promise<void> | undefined;
  agent.destroy = () => destroying ??= boundedCleanup('Agent destroy', () => destroy(), AGENT_DESTROY_TIMEOUT_MS);
  registerScenarioResource(() => agent.destroy());
  scenarioSignal()?.throwIfAborted();
  return agent;
}

// ---------------------------------------------------------------------------
// Navigation helpers
// ---------------------------------------------------------------------------

// Concurrent lanes log in the same account. Keep cold Messenger boots serial,
// but bound both the queue wait and each load so one stalled page cannot hold
// every lane until its 30-minute case timeout. The execution bound must exceed
// loadMessenger's own worst case (generous cold wait + in-context reload +
// final hydration wait + bounded classification/diagnosis, ~155s) so a real
// classified result wins over the queue backstop; the wait bound stays above
// one full execution.
const messengerLoadQueue = new BoundedSerialQueue(200_000, 160_000);

/**
 * A loaded shell has real, uncovered controls or feed rows — never a Bot name
 * that a virtualized list may have scrolled out. Skeleton rows have no usable
 * text and are excluded explicitly. This function is serialized into the page,
 * so keep it self-contained (no imported helpers). Do not assign nested
 * functions: tsx's keepNames adds __name calls that the browser cannot resolve.
 */
export function messengerShellReady({ requireChatList }: { requireChatList: boolean }): boolean {
  const titleReady = /messenger|飞书|lark/i.test(document.title);
  const body = document.body?.innerText ?? '';
  const messengerReady = /messenger|messages|消息/i.test(`${document.title}\n${body}`);
  const viewportWidth = document.documentElement?.clientWidth || 1920;
  const searchReady = [...document.querySelectorAll(
    'input,textarea,[contenteditable="true"],button,[role="button"],[role="search"],[class*="search" i]',
  )].some((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
    const label = [
      el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.textContent,
    ].filter(Boolean).join(' ');
    if (!/search|搜索/i.test(label)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const x = Math.max(0, Math.min(viewportWidth - 1, r.left + r.width / 2));
    const y = Math.max(0, Math.min((document.documentElement?.clientHeight || 1080) - 1, r.top + r.height / 2));
    const hit = document.elementFromPoint(x, y);
    return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  });
  const skeleton = '[class*="skeleton" i],[class*="shimmer" i],[data-loading="true"]';
  const feedReady = [...document.querySelectorAll('body *')].some((el) => {
    if (el.closest(skeleton) || el.querySelector('input,textarea')) return false;
    const r = el.getBoundingClientRect();
    // Feishu conversation rows occupy the left-middle column and are taller
    // than navigation buttons. This structural check survives class renaming.
    if (r.left >= viewportWidth * 0.3 || r.right <= viewportWidth * 0.03) return false;
    if (r.width < 120 || r.height < 40 || r.height > 120) return false;
    const text = ((el as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2 || text.length > 240) return false;
    if (/^(messages?|消息|搜索|search|unread|未读|话题|topics?|@我)$/i.test(text)) return false;
    const x = Math.max(0, Math.min(viewportWidth - 1, r.left + r.width / 2));
    const y = Math.max(0, Math.min((document.documentElement?.clientHeight || 1080) - 1, r.top + r.height / 2));
    const hit = document.elementFromPoint(x, y);
    return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  });
  return titleReady && messengerReady && (searchReady || feedReady) && (!requireChatList || feedReady);
}

/** Close a failed context without making the queue's recovery path unbounded. */
export async function closePageContextBounded(page: Page, timeoutMs = 5_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([page.context().close().catch(() => {}), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Thrown when Messenger cannot become ready within the bounded load budget.
 * `contextDiscarded` says whether the shared lane context is poisoned and was
 * closed (or must be retired). A slow-but-alive cold sync reports false so the
 * warm context — cookies + IndexedDB — survives for the next case instead of
 * forcing every following case into a full cold re-sync (the run 50034833484
 * avalanche: one timeout destroyed the lane context and 7–11 later cases all
 * timed out cold).
 */
export class MessengerNavigationError extends Error {
  readonly contextDiscarded: boolean;
  constructor(
    message: string,
    options: { cause?: unknown; contextDiscarded: boolean },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MessengerNavigationError';
    this.contextDiscarded = options.contextDiscarded;
  }
}

/**
 * Login/passport redirects mean the saved storage state expired; reloading in
 * place can never recover, and rebuilding the context from the same state
 * still lands here, so the lane must be retired with a clear diagnosis.
 */
export function isFeishuLoginUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  let host = '';
  let pathname = '';
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    return /(accounts|passport|sso)[./]|\/login(\/|$)/i.test(url);
  }
  return /(^|\.)(accounts|passport)\./.test(host)
    || /(^|\.)sso\./.test(host)
    || /\/(accounts|passport|login|sso)(\/|$)/.test(pathname);
}

/**
 * Whether `currentUrl` is already the same Messenger document as `targetUrl`
 * (same origin + path). A failed first goto can leave the page on the previous
 * chat URL, where reloading would reload the OLD chat instead of the target.
 * Trailing-slash differences are ignored.
 */
export function isOnMessengerTarget(
  currentUrl: string | undefined | null,
  targetUrl: string,
): boolean {
  if (!currentUrl) return false;
  try {
    const current = new URL(currentUrl);
    const target = new URL(targetUrl);
    const normalize = (pathname: string) => pathname.replace(/\/+$/, '') || '/';
    return current.origin === target.origin && normalize(current.pathname) === normalize(target.pathname);
  } catch {
    return false;
  }
}

/**
 * Hard white/error screen: no visible controls, no text and no loading chrome.
 * A skeleton/shimmer still counts as active loading and must NOT be treated as
 * a dead context — that is the slow cold-sync case the unread cleanup targets.
 * Serialized into the page, so keep it self-contained with inline arrows only.
 */
export function messengerWhiteScreen(): boolean {
  const bodyText = (document.body?.innerText ?? '').replace(/\s+/g, '');
  // Only VISIBLE loading chrome counts as "still syncing". A skeleton node left
  // in the DOM but hidden (display:none / zero box / visibility:hidden) must
  // not keep a genuinely blank page classified as alive. Inline arrows only:
  // this function is serialized into the page and tsx keepNames would inject
  // __name for named nested functions.
  const hasLoadingChrome = [...document.querySelectorAll(
    '[class*="skeleton" i],[class*="shimmer" i],[class*="loading" i],[data-loading="true"]',
  )].some((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
    }
    return true;
  });
  const hasVisibleControl = [...document.querySelectorAll(
    'input,textarea,button,a,[role="button"],[contenteditable="true"]',
  )].some((el) => {
    // Same visibility test as loading chrome: a visibility:hidden / opacity:0
    // control with a non-zero box must not count as a rendered control.
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
    }
    return true;
  });
  return !hasLoadingChrome && !hasVisibleControl && bodyText.length < 8;
}

/** Navigate to Messenger with bounded queueing and context-preserving recovery. */
export async function navigateToMessenger(page: Page, url = getMessengerUrl()): Promise<void> {
  const signal = scenarioSignal();
  signal?.throwIfAborted();
  try {
    await messengerLoadQueue.push(() => { signal?.throwIfAborted(); return loadMessenger(page, url, signal); });
  } catch (error) {
    // A slow-but-alive cold load keeps the warm lane context. The lane layer
    // also keys off MessengerNavigationError.contextDiscarded to retain the lane.
    if (error instanceof MessengerNavigationError && !error.contextDiscarded) {
      throw error;
    }
    // Includes a browser-level hang that ignored Playwright's own timeouts and
    // confirmed-poisoned loads. A fresh queue generation lets the next case
    // proceed even if close hangs.
    await closePageContextBounded(page);
    throw error;
  }
}

// First cold boot gets a deliberately generous window: the tenant account
// accumulates thousands of unread topics and the first sync is the expensive
// one. The second attempt reloads inside the SAME context so its IndexedDB
// cache is retained. Worst case (two bounded navigations + final hydration wait
// + classification and diagnosis) is ~155s, under the queue's 160s execution
// bound above.
const MESSENGER_FIRST_LOAD_WAIT_MS = 45_000;
const MESSENGER_RELOAD_WAIT_MS = 30_000;
const MESSENGER_FINAL_HYDRATION_WAIT_MS = 30_000;
const MESSENGER_GOTO_TIMEOUT_MS = 15_000;
const MESSENGER_RELOAD_TIMEOUT_MS = 15_000;
const MESSENGER_CLASSIFY_TIMEOUT_MS = 5_000;

function isPredicateEvaluationError(error: unknown): boolean {
  // Playwright wraps page exceptions in Error, retaining their JS type in
  // the message. A broken predicate must not masquerade as a loading timeout.
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /\b(?:ReferenceError|TypeError|SyntaxError):/.test(message);
}

async function waitForMessengerShell(
  page: Page,
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<'ready' | 'timeout'> {
  signal?.throwIfAborted();
  try {
    await page.waitForFunction(
      messengerShellReady,
      { requireChatList: url === getMessengerUrl() },
      { timeout: timeoutMs, polling: 1_000 },
    );
    return 'ready';
  } catch (error) {
    signal?.throwIfAborted();
    if (page.isClosed?.()) {
      throw new MessengerNavigationError('Feishu page closed while loading Messenger', {
        cause: error,
        contextDiscarded: true,
      });
    }
    if (isPredicateEvaluationError(error)) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw new MessengerNavigationError(`Feishu Messenger readiness evaluation failed: ${message}`, {
        cause: error,
        contextDiscarded: true,
      });
    }
    return 'timeout';
  }
}

/** Settle one classification stage without letting its timeout start the next. */
async function settleWithin<T>(run: () => Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Invoke the stage before creating the timer so a success already due at the
    // exact deadline wins deterministically over the timeout fallback.
    const task = (async () => run())();
    return await Promise.race([
      task,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Whether the compositor produced any visible contrast at all. A live-looking
 * DOM can still yield a solid frame when the renderer is wedged; the recorded
 * CI failure videos stay completely white for the entire navigation budget.
 * PNG is lossless, so exact RGBA comparison distinguishes a solid frame without
 * rejecting large low-contrast skeleton blocks. Downscaling bounds decode cost.
 */
async function capturedFrameHasContrast(png: Buffer): Promise<boolean> {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(png);
  const scale = Math.min(1, 480 / image.width, 270 / image.height);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height).data;
  let seen = false;
  let minR = 255, minG = 255, minB = 255, minA = 255;
  let maxR = 0, maxG = 0, maxB = 0, maxA = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a === 0) continue;
    seen = true;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    minR = Math.min(minR, r); maxR = Math.max(maxR, r);
    minG = Math.min(minG, g); maxG = Math.max(maxG, g);
    minB = Math.min(minB, b); maxB = Math.max(maxB, b);
    minA = Math.min(minA, a); maxA = Math.max(maxA, a);
  }
  return seen && (maxR !== minR || maxG !== minG || maxB !== minB || maxA !== minA);
}

async function classifyStuckMessenger(page: Page): Promise<{ closed: boolean; whiteScreen: boolean }> {
  if (page.isClosed?.()) return { closed: true, whiteScreen: false };
  try {
    const domWhite = await settleWithin(() => page.evaluate(messengerWhiteScreen), MESSENGER_CLASSIFY_TIMEOUT_MS);
    // A classification failure is not proof the context is dead. Each stage is
    // independent, so a late DOM result cannot start an unrequested screenshot.
    if (domWhite === undefined) return { closed: false, whiteScreen: false };
    if (domWhite) return { closed: false, whiteScreen: true };
    const png = await settleWithin(
      () => page.screenshot({ type: 'png', timeout: MESSENGER_CLASSIFY_TIMEOUT_MS }),
      MESSENGER_CLASSIFY_TIMEOUT_MS,
    );
    if (png === undefined) return { closed: false, whiteScreen: false };
    // Decoding has its own budget: a solid frame returned at the capture
    // deadline must not lose to the capture stage's earlier timeout.
    const contrast = await settleWithin(() => capturedFrameHasContrast(png), MESSENGER_CLASSIFY_TIMEOUT_MS);
    return { closed: false, whiteScreen: contrast === undefined ? false : !contrast };
  } catch {
    // Retain an unknown context and let the next attempt / queue backstop decide.
    return { closed: false, whiteScreen: false };
  }
}

async function loadMessenger(page: Page, url: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (page.isClosed?.()) {
    throw new MessengerNavigationError('Feishu page closed before loading Messenger', { contextDiscarded: true });
  }

  // Attempt 1: full navigation with the generous cold-start window.
  await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: MESSENGER_GOTO_TIMEOUT_MS,
  }).catch((error: Error) => {
    console.warn(`[e2e] Opening Feishu Messenger failed: ${error.message.split('\n')[0]}`);
  });
  if ((await waitForMessengerShell(page, url, signal, MESSENGER_FIRST_LOAD_WAIT_MS)) === 'ready') return;
  console.warn('[e2e] Feishu Messenger chat list not loaded on first cold wait; reloading inside the same context');

  // Attempt 2: in-context reload. Never destroy the context here — that would
  // discard IndexedDB and force every later lane case to cold-sync again.
  signal?.throwIfAborted();
  if (page.isClosed?.()) {
    throw new MessengerNavigationError('Feishu page closed while reloading Messenger', { contextDiscarded: true });
  }
  const currentUrl = page.url?.() ?? '';
  // Reload only when the first navigation actually committed the target
  // Messenger document. If it failed before commit the page is still on the
  // previous chat URL; reloading there would refresh the old chat, so navigate
  // to the requested target instead.
  if (isOnMessengerTarget(currentUrl, url) && !isFeishuLoginUrl(currentUrl)) {
    await page.reload({
      waitUntil: 'domcontentloaded',
      timeout: MESSENGER_RELOAD_TIMEOUT_MS,
    }).catch((error: Error) => {
      console.warn(`[e2e] Reloading Feishu Messenger failed: ${error.message.split('\n')[0]}`);
    });
  } else {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: MESSENGER_GOTO_TIMEOUT_MS,
    }).catch((error: Error) => {
      console.warn(`[e2e] Re-opening Feishu Messenger failed: ${error.message.split('\n')[0]}`);
    });
  }
  if ((await waitForMessengerShell(page, url, signal, MESSENGER_RELOAD_WAIT_MS)) === 'ready') return;

  // Final wait in the same document: CI recordings show the sidebar still
  // hydrating at this point. Let a slow live renderer finish without another
  // navigation resetting it; keep this bounded so the queue can still retry.
  if ((await waitForMessengerShell(page, url, signal, MESSENGER_FINAL_HYDRATION_WAIT_MS)) === 'ready') return;

  // Terminal classification: destroy/rebuild ONLY for a dead page, a login
  // redirect, or a confirmed hard white screen. A skeleton/loading state means
  // the account is still syncing — keep the warm context for the next case.
  const classification = await classifyStuckMessenger(page);
  // Diagnostics must not consume the queue's final headroom: an unbounded title
  // read can turn a classified slow-loading result into a context-closing queue
  // timeout. Preserve the old error fallback while bounding the protocol call.
  const title = await settleWithin(
    () => page.title().catch(() => '(page closed)'),
    MESSENGER_CLASSIFY_TIMEOUT_MS,
  ) ?? '(title unavailable)';
  const finalUrl = page.url?.() ?? '(unknown)';
  const diagnosis = `URL: ${finalUrl}, title: ${title}`;
  if (classification.closed || page.isClosed?.()) {
    throw new MessengerNavigationError(
      `Feishu Messenger page/context was closed after reload (${diagnosis}); the lane context was discarded`,
      { contextDiscarded: true },
    );
  }
  if (isFeishuLoginUrl(finalUrl)) {
    throw new MessengerNavigationError(
      `Feishu Messenger redirected to login after reload (${diagnosis}); the saved storage state likely expired and the lane context was discarded`,
      { contextDiscarded: true },
    );
  }
  if (classification.whiteScreen) {
    throw new MessengerNavigationError(
      `Feishu Messenger stayed on a blank white screen after reload (${diagnosis}); the lane context was closed so the next attempt rebuilds it`,
      { contextDiscarded: true },
    );
  }
  throw new MessengerNavigationError(
    `Feishu Messenger chat list did not load after the cold wait and an in-context reload (${diagnosis}); `
      + 'the lane context is kept warm for the next case instead of being destroyed',
    { contextDiscarded: false },
  );
}

/** Never spend a vision replanning budget on a blank or skeleton-only page. */
export async function ensureMessengerVisionReady(page: Page): Promise<void> {
  const rendered = await page.evaluate(messengerShellReady, { requireChatList: false }).catch(() => false);
  if (rendered) return;
  console.warn('[e2e] Feishu page is blank or still showing skeletons; reopening before any vision action');
  await navigateToMessenger(page);
  const recovered = await page.evaluate(messengerShellReady, { requireChatList: false }).catch(() => false);
  if (!recovered) throw new Error('Feishu Messenger is not renderable; skipping the vision action');
}

/**
 * Open a specific chat by clicking its entry in the left sidebar.
 * Works for both bot private chats ("Claude") and group chats.
 * Falls back to Feishu search (Ctrl+K) if not visible in sidebar.
 */
/**
 * Display names the bot's Feishu app may have, preferred first.
 *
 * The test bots are named after their CLI (`Claude`, `Codex`, …). They used to
 * be `[Botmux]<Name>`, and either may be live while the apps are renamed, so
 * both are accepted. Names compare exactly and case-sensitively: the test
 * tenant also holds unrelated apps such as `codex` and `Nash_Claude` that
 * never answer botmux traffic. The badge does not tell them apart: apps that
 * `botmux setup` creates from the agent template show 智能体, older ones 机器人.
 */
export function botDisplayNames(botName: string): string[] {
  const bare = botName.replace(/^\[Botmux\]/, '');
  return [bare, `[Botmux]${bare}`];
}

/** How the bot is described to the vision agent: either name counts. */
function botNameForVision(botName: string): string {
  const [bare, legacy] = botDisplayNames(botName);
  return `"${bare}" 或 "${legacy}"（两个名字任意一个都算，飞书上可能还是旧名）`;
}

/** A text box of TITLE_BOXES: `onTop` when hit-testing its middle lands on it. */
export interface TitleBox extends ScreenBox {
  onTop: boolean;
}

/**
 * The chat list's entry titled exactly with the bot's name: on top, left of 30%
 * of the width (the main area shows the name too, as its title and as the
 * bot's sender line). Text scrolled out of the list is not on top. A pinned
 * shortcut ahead of the list, if it holds the full name, opens the same chat.
 */
export function pickChatEntry(boxes: readonly TitleBox[], viewport: { width: number; height: number }): TitleBox | null {
  return boxes.find((box) => box.onTop && box.x < viewport.width * 0.3) ?? null;
}

/**
 * The main area's title bar names the chat: the name on top in the top 5%
 * right of the list (CI at 1920×1080: title at y ≈ 30, the bar ends at
 * y ≈ 72). A chat the bot posts in shows it as a sender line below the bar
 * (「普通群聊」, run 40280910196), or scrolled under it, where it is not on
 * top; an open topic's title bar reads 「话题」.
 */
export function chatOpenInMain(boxes: readonly TitleBox[], viewport: { width: number; height: number }): boolean {
  return boxes.some((box) => box.onTop && box.x >= viewport.width * 0.3 && box.y < viewport.height * 0.05);
}

/**
 * Click the bot DM's chat-list entry and confirm its title bar; false when
 * the entry is not listed or the click did not open it. CI: the vision agent
 * opened 「普通群聊」 or a restored topic instead (runs 40170880120,
 * 40217853930, 40280910196), failing a suite's setup.
 */
async function openChatFromList(page: Page, chatName: string): Promise<boolean> {
  const viewport = page.viewportSize() ?? BROWSER_CONFIG.viewport;
  const boxes = async () =>
    ((await page.evaluate(`(${TITLE_BOXES})(${JSON.stringify(chatName)})`).catch(() => [])) ?? []) as TitleBox[];
  const entry = pickChatEntry(await boxes(), viewport);
  if (!entry) return false;
  await page.mouse.click(entry.x + entry.width / 2, entry.y + entry.height / 2);
  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(1_000);
    if (chatOpenInMain(await boxes(), viewport)) return true;
  }
  return false;
}

export async function openChat(
  page: Page,
  agent: PlaywrightAgent,
  botName: string,
): Promise<void> {
  // Concurrent lanes share this bot's DM; a case that switches its DM mode
  // holds the lease exclusively (see chat-lease.ts).
  await holdLeaseForPage(page, dmLeaseKey(botName.replace(/^\[Botmux\]/, '')), 'shared');
  await ensureMessengerVisionReady(page);
  // Match the bot conversation by its exact name, never a similarly named
  // native AI agent (智能体 badge) or another app (see botDisplayNames).
  const names = botDisplayNames(botName);
  for (const chatName of names) {
    if (await openChatFromList(page, chatName)) return;
  }
  const described = botNameForVision(botName);
  let opened = false;
  // The entry is not listed (or did not open): ask the vision agent.
  try {
    await agent.aiAct(
      `在左侧"消息"列表或其置顶会话中，点击私聊会话 ${described}` +
        '（名称大小写完全一致；徽标可能是"机器人"也可能是"智能体"，两者都可以）。' +
        '不要点名称相近的其它会话（例如大小写不同、多了前后缀），也不要点话题里的消息或群聊。',
    );
    await agent.aiWaitFor(
      `右侧聊天区域顶部标题栏的会话名是 ${described}，大小写完全一致`,
      { timeoutMs: 8_000, checkIntervalMs: 2_000 },
    );
    opened = true;
  } catch {
    opened = false;
  }

  if (!opened) {
    // Chat not visible or direct click failed — use search to find it
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(1000);
    await page.keyboard.type(names[0]);
    await page.waitForTimeout(2000);
    await agent.aiAct(
      `在搜索结果中点击会话 ${described}（名称大小写完全一致，徽标是"机器人"或"智能体"都可以），` +
        '不要点名称相近（大小写不同、多了前后缀）的其它会话。',
    );
    // Close search overlay if still open
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    // Wait for chat to load
    await agent.aiWaitFor(
      `右侧聊天区域顶部标题栏的会话名是 ${described}，大小写完全一致`,
      { timeoutMs: 15_000, checkIntervalMs: 3_000 },
    );
  }
}

/**
 * Open a group chat by its exact name. Holds the group exclusively for the
 * case: group modes are per group and no-reply assertions need a quiet group.
 * Pass `lease: false` for a group only this case knows (a fresh session group).
 */
export async function openGroupChat(
  page: Page,
  agent: PlaywrightAgent,
  groupName: string,
  opts?: { lease?: boolean; timeoutMs?: number },
): Promise<void> {
  if (opts?.lease !== false) await holdLeaseForPage(page, chatLeaseKey(groupName), 'exclusive');
  await ensureMessengerVisionReady(page);
  if (groupName === getGroupChatName()) {
    // Name search does not find groups reliably (CI: 暂无相关结果), and the
    // group's direct link never loaded the chat list in CI — three reloads,
    // over two minutes per case before any fallback. The test account pins
    // the group (shortcut 「普通群聊」) above the chat list; click its label.
    if (!(await page.getByText(groupName, { exact: true }).count()) && !(await page.getByText('普通群聊', { exact: true }).count())) {
      await navigateToMessenger(page);
    }
    const opened = '右侧聊天区域打开了一个普通群聊（标题栏显示群名和成员数，不是与机器人的私聊，不是话题群，也不是空白的欢迎页）';
    for (const label of [...new Set([groupName, '普通群聊'])]) {
      const entry = page.getByText(label, { exact: true }).first();
      try {
        if ((await entry.count()) === 0) continue;
        await entry.click({ timeout: 5_000 });
        await agent.aiWaitFor(opened, { timeoutMs: 15_000, checkIntervalMs: 3_000 });
        return;
      } catch {
        // Try the next label, then the vision fallback.
      }
    }
    await agent.aiAct(
      `在左侧"消息"列表（包括顶部置顶的头像快捷入口）中点击名为"${groupName}"的群聊；` +
        '如果没有，点击顶部置顶快捷入口里名为"普通群聊"的群聊（不是"话题群聊"，也不是机器人私聊）。',
    );
    await agent.aiWaitFor(opened, { timeoutMs: opts?.timeoutMs ?? 30_000, checkIntervalMs: 3_000 });
    return;
  }
  const opened = `右侧聊天区域顶部标题栏显示群聊名称"${groupName}"`;
  try {
    await agent.aiAct(
      `在左侧"消息"列表中点击名称为"${groupName}"的群聊（不是机器人私聊，也不是话题）。`,
    );
    await agent.aiWaitFor(opened, { timeoutMs: 8_000, checkIntervalMs: 2_000 });
    return;
  } catch {
    // Not in the visible list (e.g. a group created moments ago): search.
  }
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(1_000);
  await page.keyboard.type(groupName);
  await page.waitForTimeout(2_500);
  await agent.aiAct(`在搜索结果的"群组"部分点击名称为"${groupName}"的群聊`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await agent.aiWaitFor(opened, {
    timeoutMs: opts?.timeoutMs ?? 20_000,
    checkIntervalMs: 3_000,
  });
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

/**
 * Send a plain text message in the currently open chat. Typed with real key
 * presses: the vision agent's typing dropped the leading character in CI
 * (`e2e-…` arrived as `2e-…`), which hides the tag the topic is found by.
 */
export async function sendMessage(
  agent: PlaywrightAgent,
  message: string,
  page: Page,
): Promise<void> {
  await typeChatMessage(agent, page, message);
}

/**
 * Send a message with @mention in a group chat.
 * Types "@", selects the bot from the dropdown, then types the rest.
 */
export async function sendMentionMessage(
  page: Page,
  agent: PlaywrightAgent,
  botName: string,
  message: string,
): Promise<void> {
  const focus = () => focusOrAsk(page, agent, 'chat', '点击底部的消息输入框');
  await focus();
  await page.waitForTimeout(500);
  await warmUpInput(page);
  await typeMention(page, botName, message, focus);
}

/** Text of the rich-text input that currently has focus. */
/**
 * In-page expression for the message editor: the focused rich-text input,
 * else the one holding the caret. A string on purpose — CI loads this file
 * through tsx (esbuild keepNames), which wraps functions declared inside an
 * evaluate callback in `__name(...)`, a helper the page does not have
 * ("ReferenceError: __name is not defined" failed every case once).
 */
const FIND_EDITOR = `(() => {
  for (const node of [document.activeElement, document.getSelection()?.anchorNode]) {
    const element = node instanceof HTMLElement ? node : node?.parentElement;
    const editor = element?.closest('[contenteditable="true"]');
    if (editor) return editor;
  }
  return null;
})()`;

/**
 * Text of the message editor being typed into: the focused rich-text input,
 * else the one holding the caret. Never the page body — CI once compared the
 * whole page's text against a mention because focus had left the editor.
 */
async function focusedInputText(page: Page): Promise<string> {
  return page.evaluate(`(${FIND_EDITOR}?.innerText ?? '')`);
}

export interface ScreenBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the page shows of Feishu's @ member list (see MENTION_LIST). */
export interface MentionListSnapshot {
  editor: ScreenBox;
  /** Visible, uncovered elements led by the bot's display name. */
  options: Array<ScreenBox & { fresh: boolean }>;
  /** 「会话内成员」 section headers. */
  inChat: ScreenBox[];
  /** 「会话外的人（他们不会收到这条消息）」 section headers. */
  outside: ScreenBox[];
}

/**
 * In-page: every element led by `name` that is on top at its own position,
 * and the list's section headers. With `before`, only marks the
 * matches already on the page, so a list that has no headers can still be told
 * apart from the chat's sender labels: its rows are the fresh ones. A string
 * for the same reason as FIND_EDITOR.
 */
const MENTION_LIST = `(({ names, mark, before }) => {
  const editor = ${FIND_EDITOR};
  if (!editor) return null;
  const clean = (text) => (text || '').replace(/[\\u200b-\\u200d\\u2060\\ufeff]/g, '').replace(/\\s+/g, ' ').trim();
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };
  const onTop = (el, r) => {
    if (r.width <= 0 || r.height <= 0) return false;
    const hit = document.elementFromPoint(r.x + Math.min(r.width / 2, 24), r.y + r.height / 2);
    return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  };
  const find = (accept, probes) => {
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const data = walker.currentNode.data;
      if (!probes.some((probe) => data.includes(probe))) continue;
      let el = walker.currentNode.parentElement;
      for (let depth = 0; el && depth < 4; depth += 1, el = el.parentElement) {
        const text = clean(el.textContent);
        if (accept(text)) {
          if (!found.includes(el) && !editor.contains(el)) found.push(el);
          break;
        }
        if (text.length > 80) break;
      }
    }
    return found;
  };
  // A row may hold the badge too (「Claude 机器人 | Claude」), or split the
  // name around the highlighted query; the name must still lead it.
  const leads = (text, name) => text === name || (text.startsWith(name) && !/^[\w-]/.test(text.slice(name.length)));
  const isName = (text) => names.some((name) => leads(text, name));
  const options = find(isName, names);
  if (before) {
    // Per attempt: a node the list reuses across attempts must count as new.
    for (const el of document.querySelectorAll('[' + mark + ']')) el.removeAttribute(mark);
    for (const el of options) el.setAttribute(mark, '');
    return null;
  }
  const shown = (els) => els.map((el) => [el, rect(el)]).filter(([el, r]) => onTop(el, r));
  return {
    editor: rect(editor),
    options: shown(options).map(([el, r]) => ({ ...r, fresh: !el.hasAttribute(mark) })),
    inChat: shown(find((text) => text === '会话内成员', ['会话内成员'])).map(([, r]) => r),
    outside: shown(find((text) => text.startsWith('会话外的人'), ['会话外的人'])).map(([, r]) => r),
  };
})`;

const MENTION_MARK = 'data-e2e-before-mention';

async function mentionList(page: Page, name: string, before = false): Promise<MentionListSnapshot | null> {
  const args = { names: botDisplayNames(name), mark: MENTION_MARK, before };
  return page.evaluate(`(${MENTION_LIST})(${JSON.stringify(args)})`);
}

/** Feishu opens the member list right above the editor, about as wide. */
function aboveEditor(box: ScreenBox, editor: ScreenBox): boolean {
  return (
    box.y + box.height <= editor.y + 8 &&
    box.y >= editor.y - 520 &&
    box.x + box.width > editor.x &&
    box.x < editor.x + editor.width
  );
}

/**
 * The member-list row to click for the bot: the first one under 「会话内成员」.
 * 「会话外的人」 lists a same-named bot from another app ("they will not receive
 * this message"), and the chat behind the list shows the same name on every
 * reply, so a bare name match is not enough. Without section headers the list's
 * rows are the matches that appeared after typing `@`.
 */
export function pickMentionOption(list: MentionListSnapshot): ScreenBox | null {
  const options = list.options.filter((box) => aboveEditor(box, list.editor));
  const inChat = list.inChat.filter((box) => aboveEditor(box, list.editor)).sort((a, b) => a.y - b.y)[0];
  let rows: ScreenBox[];
  if (inChat) {
    const outside = list.outside
      .filter((box) => aboveEditor(box, list.editor) && box.y > inChat.y)
      .sort((a, b) => a.y - b.y)[0];
    rows = options.filter(
      (box) => box.y >= inChat.y + inChat.height - 2 && (!outside || box.y + box.height <= outside.y + 2),
    );
  } else {
    rows = options.filter((box) => box.fresh);
  }
  return rows.sort((a, b) => a.y - b.y)[0] ?? null;
}

const MENTION_LIST_WAIT_MS = 20_000;
/** How long the bot's row must stay put before it is clicked. */
const MENTION_ROW_STILL_MS = 1_200;

/**
 * Wait for the member list to offer the bot, then return its row once it has
 * stopped moving. CI recordings: the list sits on a single skeleton row for
 * up to ~10s while four lanes load the runner, and its sections render one
 * after another — a click while 「会话外的人」 was still loading closed the
 * list without inserting the mention, so the row must hold still a while.
 */
async function waitForMentionOption(page: Page, name: string): Promise<ScreenBox | null> {
  const deadline = Date.now() + MENTION_LIST_WAIT_MS;
  let last: ScreenBox | null = null;
  let stillSince = 0;
  while (Date.now() < deadline) {
    const list = await mentionList(page, name).catch(() => null);
    const option = list ? pickMentionOption(list) : null;
    const same = !!option && !!last && Math.abs(option.x - last.x) < 1 && Math.abs(option.y - last.y) < 1;
    if (!same) stillSince = Date.now();
    else if (Date.now() - stillSince >= MENTION_ROW_STILL_MS) return option;
    last = option;
    await page.waitForTimeout(400);
  }
  return null;
}

/**
 * The topic icon of a hovered message's toolbar: 👍, 💬, ↪, the topic icon,
 * 「⋯」 — the one left of 「⋯」. The toolbar opens at the bubble's top right
 * (CI: icons ~24px apart, level with the message text). `bubble` is the box
 * of the message text; `icons` are
 * small uncovered elements next to the bubble; nested ones (a button and its
 * svg) collapse into one slot. Null unless a run of at least four slots
 * starts right after the bubble. The vision agent tapped empty space 500px
 * off this toolbar until Midscene's replanning limit, in two CI runs.
 */
export function pickTopicIcon(bubble: ScreenBox, icons: readonly ScreenBox[]): ScreenBox | null {
  const right = bubble.x + bubble.width;
  const slots: ScreenBox[] = [];
  const near = icons
    .filter((box) => {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      return (
        box.width >= 10 && box.width <= 40 && box.height >= 10 && box.height <= 40 &&
        cx > right && cy >= bubble.y - 14 && cy <= bubble.y + 26
      );
    })
    .sort((a, b) => a.x + a.width / 2 - (b.x + b.width / 2));
  for (const box of near) {
    const last = slots.at(-1);
    if (last && Math.abs(last.x + last.width / 2 - (box.x + box.width / 2)) < 6) {
      if (box.width * box.height > last.width * last.height) slots[slots.length - 1] = box;
    } else {
      slots.push(box);
    }
  }
  // One contiguous toolbar starting next to the bubble.
  const run: ScreenBox[] = [];
  for (const slot of slots) {
    const prev = run.at(-1);
    const gap = prev ? slot.x - (prev.x + prev.width) : slot.x - right;
    if (gap > 40) break;
    run.push(slot);
  }
  return run.length >= 4 ? run[run.length - 2] : null;
}

/**
 * In-page: small elements hit at points just right of `bubble`, plus up to
 * three of their ancestors — the hover toolbar's icons and buttons. A string
 * for the same reason as FIND_EDITOR.
 */
const TOOLBAR_ICONS = `(({ x, y, width, height }) => {
  const out = [];
  const seen = new Set();
  for (let py = y - 14; py <= y + 26; py += 4) {
    for (let px = x + width + 2; px <= x + width + 220; px += 3) {
      let el = document.elementFromPoint(px, py);
      for (let depth = 0; el && depth < 4; depth += 1, el = el.parentElement) {
        if (seen.has(el)) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        if (r.width <= 40 && r.height <= 40) out.push({ x: r.left, y: r.top, width: r.width, height: r.height });
      }
    }
  }
  return out;
})`;

/** The hovered bubble's topic icon, read from the page; null if not found. */
export async function findTopicIcon(page: Page, bubble: ScreenBox): Promise<ScreenBox | null> {
  const icons = (await page.evaluate(`(${TOOLBAR_ICONS})(${JSON.stringify(bubble)})`).catch(() => [])) as ScreenBox[];
  return pickTopicIcon(bubble, icons);
}

/** What openNativeTopicWith needs from the page; injected so it can be tested. */
export interface NativeTopicDeps {
  /** Hover the message bubble; false when it could not be hovered. */
  hover: () => Promise<boolean>;
  /** The hovered bubble's topic icon (findTopicIcon); null until the full toolbar shows. */
  findIcon: () => Promise<ScreenBox | null>;
  click: (box: ScreenBox) => Promise<void>;
  /** The vision fallback: click the topic icon the prompt describes. */
  askVision: () => Promise<void>;
  /** The click hit 转发 and opened its dialog. */
  forwardDialogOpen: () => Promise<boolean>;
  /** Close whatever the click opened (Escape). */
  dismiss: () => Promise<void>;
  /** The message's topic panel opened. */
  topicPanelOpen: () => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}

/** How long a hovered message may take to offer its full toolbar. */
const TOOLBAR_WAIT_MS = 15_000;

/**
 * The hovered message's topic icon, once its full toolbar shows. A message
 * that is still sending offers only 「⋯」 (CI, run 40207592909: every Claude
 * seed was checked 800ms after the hover, still sending, so the vision agent
 * was asked — and tapped empty space until Midscene's replanning limit). The
 * toolbar is drawn for the state under the pointer, so hover again each poll.
 */
export async function waitForTopicIcon(deps: NativeTopicDeps, budgetMs = TOOLBAR_WAIT_MS): Promise<ScreenBox | null> {
  const deadline = deps.now() + budgetMs;
  for (;;) {
    const icon = await deps.findIcon();
    if (icon) return icon;
    if (deps.now() >= deadline) return null;
    await deps.sleep(1_000);
    await deps.hover();
  }
}

/**
 * Open a message's native topic: hover it, wait for its toolbar and click the
 * topic icon. The vision agent is only the last attempt's fallback, and its
 * failure ends that attempt rather than the case.
 */
export async function openNativeTopicWith(deps: NativeTopicDeps, tag: string, attempts = 3): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (!(await deps.hover())) continue;
    const icon = await waitForTopicIcon(deps);
    if (icon) {
      await deps.click(icon);
    } else if (attempt < attempts) {
      deps.log(`No full toolbar next to ${tag} (attempt ${attempt}); hovering again`);
      continue;
    } else {
      deps.log(`No full toolbar next to ${tag} (attempt ${attempt}); asking the vision agent`);
      try {
        await deps.askVision();
      } catch (error) {
        deps.log(`The vision agent could not click the topic icon of ${tag}: ${(error as Error).message.split('\n')[0]}`);
        continue;
      }
    }
    await deps.sleep(1_000);
    if (await deps.forwardDialogOpen()) {
      deps.log(`Opening the topic of ${tag} hit Forward (attempt ${attempt}); retrying`);
      await deps.dismiss();
      continue;
    }
    if (await deps.topicPanelOpen()) return;
    deps.log(`No topic panel for ${tag} (attempt ${attempt}); retrying`);
    await deps.dismiss();
  }
  throw new Error(`Could not open the native topic of ${tag} after ${attempts} attempts`);
}

/**
 * Open the native topic of a message already visible in the main conversation.
 * Used when a virtualized topic list has not caught up with that same message.
 */
export async function openNativeTopicForMessage(
  agent: PlaywrightAgent,
  page: Page,
  msg: string,
): Promise<void> {
  const tag = messageTag(msg);
  const bubble = page.getByText(tag, { exact: false }).last();
  await openNativeTopicWith(
    {
      hover: async () => {
        try {
          await bubble.hover({ timeout: 15_000 });
          return true;
        } catch (error) {
          console.warn(`[e2e] Hovering ${tag} failed: ${(error as Error).message.split('\n')[0]}`);
          await scrollConversation(page);
          return false;
        }
      },
      findIcon: async () => {
        const box = await bubble.boundingBox().catch(() => null);
        return box ? findTopicIcon(page, box) : null;
      },
      click: (icon) => page.mouse.click(icon.x + icon.width / 2, icon.y + icon.height / 2),
      askVision: async () => {
        await agent.aiAct(
          `鼠标正悬停在我发出的、正文以"${tag}"开头的那条群消息上，它右上方浮出一排小图标：` +
            '点赞、对话气泡（引用回复）、箭头（转发）、方框卡片形状的话题图标、"⋯"。' +
            '点击第 4 个、即"转发"箭头与"⋯"之间的话题图标（悬停提示为"回复话题"或"话题回复"）。' +
            '只点这条消息的图标，不要点机器人卡片上的图标，不要点对话气泡或转发箭头。',
        );
      },
      forwardDialogOpen: () => page.getByText('创建群组并转发').isVisible().catch(() => false),
      dismiss: async () => {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(800);
      },
      topicPanelOpen: () =>
        agent
          .aiWaitFor(
            `页面上打开了正文以"${tag}"开头那条消息的话题面板：面板标题为"话题"，`
              + '底部输入框的提示文字为"回复话题"；不是转发对话框，也不是群聊主输入框上方出现的引用回复条',
            { timeoutMs: 15_000, checkIntervalMs: 2_000 },
          )
          .then(() => true, () => false),
      now: () => Date.now(),
      sleep: (ms) => page.waitForTimeout(ms),
      log: (message) => console.warn(`[e2e] ${message}`),
    },
    tag,
  );
}

/** One line on what the page held when the list never offered the bot. */
async function describeMentionList(page: Page, name: string): Promise<string> {
  const list = await mentionList(page, name).catch(() => null);
  if (!list) return 'no editor has focus';
  const near = list.options.filter((box) => aboveEditor(box, list.editor));
  return (
    `${list.options.length} name match(es) on top, ${near.length} above the input ` +
    `(${near.filter((box) => box.fresh).length} new); 会话内成员 headers ${list.inChat.length}, ` +
    `会话外的人 headers ${list.outside.length}; input ${JSON.stringify(await focusedInputText(page))}`
  );
}
/**
 * The input holds exactly one mention and it is `botName`. `chips` are the
 * texts of the editor's mention chips (MENTION_CHIPS): a selected member
 * becomes a non-editable chip reading `@<display name>`, while the filter
 * query typed after `@` stays plain text, so an unselected query never passes
 * even though it reads the same. `@@` in the input means a stray literal `@`
 * stayed in front of the chip, which breaks command parsing.
 */
export function holdsOnlyMention(chips: readonly string[], text: string, botName: string): boolean {
  const names = botDisplayNames(botName).map((name) => `@${name}`);
  return chips.length === 1 && names.includes(chips[0].trim()) && !text.includes('@@');
}

/**
 * In-page: texts of the mention chips in the message editor. Feishu renders a
 * picked member as `<span contenteditable="false">…<bdi>@Name</bdi>…</span>`;
 * the placeholder is non-editable too but does not start with `@`. A string
 * for the same reason as FIND_EDITOR.
 */
const MENTION_CHIPS = `(() => {
  const editor = ${FIND_EDITOR};
  if (!editor) return [];
  return [...editor.querySelectorAll('[contenteditable="false"]')]
    .filter((el) => !el.parentElement?.closest('[contenteditable="false"]'))
    .map((el) => (el.textContent || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim())
    .filter((text) => text.startsWith('@'));
})()`;

async function inputHoldsOnlyMention(page: Page, botName: string): Promise<boolean> {
  const chips = ((await page.evaluate(MENTION_CHIPS).catch(() => [])) ?? []) as string[];
  return holdsOnlyMention(chips, await focusedInputText(page), botName);
}

/**
 * Compare editor text by content only. Feishu's editor pads paragraphs with
 * zero-width spaces (`"/reply-mode \u200b\n\u200b\n\u200b"`), which `\s`
 * does not match — the first version of this check rejected every input.
 */
export function normalizeInput(text: string): string {
  return text.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Type `text` into the focused input and confirm the input ends with it.
 * CI lost the first keystrokes right after focusing the input: the daemon
 * received "eply-mode new-topic" and "2e-sg2-claude-…". For a command that
 * means a silently skipped step (a mode never restored), so a garbled input
 * is cleared and retyped instead of sent.
 */
async function typeVerified(
  page: Page,
  text: string,
  delay: number,
  lead = '',
): Promise<boolean> {
  await page.keyboard.type(text, { delay });
  await page.waitForTimeout(300);
  return inputHolds(await focusedInputText(page), text, lead);
}

/**
 * The editor holds exactly `lead` (a mention chip, or nothing) followed by what
 * was typed. Lost keystrokes hit the start, so the head must be there in full
 * and nothing else may precede it — leftover text would ride along and stop a
 * slash command from parsing. The tail anchors the end; the middle is not
 * compared character by character, so editor rendering cannot fail a send.
 */
export function inputHolds(editorText: string, typed: string, lead = ''): boolean {
  const have = normalizeInput(editorText);
  const prefix = normalizeInput(lead);
  if (!have.startsWith(prefix)) return false;
  const rest = have.slice(prefix.length).trim();
  const want = normalizeInput(typed);
  return (
    rest.startsWith(want.slice(0, 24)) &&
    rest.endsWith(want.slice(-24)) &&
    Math.abs(rest.length - want.length) <= 2
  );
}

/**
 * Click the message editor without vision: the bottom-most visible editor in
 * the conversation area. `topic` picks the right-most one, which is the reply
 * box of an open topic panel or topic detail; `chat` the left-most, the chat's
 * own input. Returns false when no editor is visible.
 */
export async function focusEditor(page: Page, where: 'chat' | 'topic'): Promise<boolean> {
  const editors = page.locator('[contenteditable="true"]');
  const viewport = page.viewportSize() ?? BROWSER_CONFIG.viewport;
  const boxes: Array<ScreenBox & { index: number }> = [];
  const count = await editors.count();
  for (let index = 0; index < count; index++) {
    const box = await editors.nth(index).boundingBox().catch(() => null);
    if (box) boxes.push({ index, ...box });
  }
  const panelLeft = where === 'topic' ? await sideTopicPanelLeft(page) : null;
  const pick = pickEditorBox(boxes, where, viewport, panelLeft);
  if (!pick) return false;
  await editors.nth(pick.index).click({ timeout: 5_000 });
  return true;
}

/**
 * The editor to type into: right of the chat list and low on the page; for
 * `topic` the right-most (an open topic panel's reply box), for `chat` the
 * left-most (the chat's own input). With a topic panel open beside the chat
 * (`panelLeft`), only an editor inside it counts: CI sent a topic probe to
 * the group because the panel's box had not mounted yet and the chat's input
 * was the right-most editor on the page.
 */
export function pickEditorBox<T extends ScreenBox>(
  boxes: readonly T[],
  where: 'chat' | 'topic',
  viewport: { width: number; height: number },
  panelLeft: number | null = null,
): T | null {
  const usable = boxes.filter(
    (box) =>
      box.width >= 80 &&
      box.height >= 8 &&
      // The conversation sits right of the chat list; inputs sit low.
      box.x >= viewport.width * 0.3 &&
      box.y >= viewport.height * 0.45 &&
      (panelLeft === null || box.x >= panelLeft - 40),
  );
  usable.sort(
    (a, b) => (where === 'topic' ? b.x - a.x : a.x - b.x) || b.y + b.height - (a.y + a.height),
  );
  return usable[0] ?? null;
}

/** Left edge of a topic panel open beside the chat (its 「话题」 title, top right); null without one. */
async function sideTopicPanelLeft(page: Page): Promise<number | null> {
  const viewport = page.viewportSize() ?? BROWSER_CONFIG.viewport;
  const titles = page.getByText(/^\s*(话题|Topic)\s*$/);
  const count = await titles.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const box = await titles.nth(i).boundingBox().catch(() => null);
    if (box && box.width > 0 && box.x > viewport.width * 0.6 && box.y < viewport.height * 0.15) return box.x;
  }
  return null;
}

const TOPIC_REPLY_BOX_PROMPT =
  '点击正在显示的测试话题（右侧话题面板，或占满主内容区的话题）最底部提示为「回复话题」的输入框；' +
  '不要点群聊自己的输入框（提示为「发送给 …」）';

/** The pieces of a focus attempt; injected so the loop can be tested. */
export interface FocusLoop {
  /** Click the candidate input; true when an editor holds the caret. */
  focus: () => Promise<boolean>;
  /** The focused editor is the one wanted (a topic reply box, for `topic`). */
  accepted: () => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** True once a focused editor passes `accepted`; false when `waitMs` runs out. */
export async function focusUntilAccepted(loop: FocusLoop, waitMs: number): Promise<boolean> {
  const deadline = loop.now() + waitMs;
  for (;;) {
    if ((await loop.focus()) && (await loop.accepted())) return true;
    if (loop.now() >= deadline) return false;
    await loop.sleep(500);
  }
}

/**
 * Whether the focused editor is a topic's reply box, from what surrounds it:
 * its own label, or its composer's text. A topic composer reads 「回复话题」 and
 * carries a 「同时发送到群 / 同时发送到会话」 checkbox, which stays while the box
 * holds text; the chat's own input reads 「发送给 …」 and has none.
 */
export function isTopicReplyComposer(evidence: { labels: readonly string[]; texts: readonly string[] }): boolean {
  return (
    evidence.labels.some((label) => /回复话题|Reply to topic/i.test(label)) ||
    evidence.texts.some((text) => /回复话题|同时发送到|Also send to/i.test(text))
  );
}

/**
 * In-page: the focused editor's labels, and the text of each ancestor up to
 * the composer's height. A string for the same reason as FIND_EDITOR.
 */
const FOCUSED_COMPOSER = `(() => {
  const editor = ${FIND_EDITOR};
  if (!editor) return { labels: [], texts: [] };
  const labels = ['placeholder', 'data-placeholder', 'aria-placeholder', 'aria-label']
    .map((name) => editor.getAttribute(name) || '');
  const texts = [];
  let el = editor;
  for (let depth = 0; el && depth < 8; depth += 1, el = el.parentElement) {
    if (el.getBoundingClientRect().height > 260) break;
    texts.push(el.innerText || '');
  }
  return { labels, texts };
})()`;

async function focusedIsTopicReply(page: Page): Promise<boolean> {
  const evidence = (await page.evaluate(FOCUSED_COMPOSER).catch(() => null)) as { labels: string[]; texts: string[] } | null;
  return !!evidence && isTopicReplyComposer(evidence);
}

/** What focusTarget needs from the page; injected so the whole chain can be tested. */
export interface FocusDeps {
  /** Click the candidate input (focusEditor); false when there is none. */
  clickEditor: () => Promise<boolean>;
  /** An editor holds the caret: CI once typed into nothing after a positional click. */
  hasCaret: () => Promise<boolean>;
  /** The focused editor is a topic's reply box (isTopicReplyComposer). */
  isTopicReply: () => Promise<boolean>;
  /** The vision fallback: click the input the prompt describes. */
  askVision: () => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** The focus loop for `where`: `topic` accepts only a topic reply box. */
export function buildFocusLoop(deps: FocusDeps, where: 'chat' | 'topic'): FocusLoop {
  return {
    focus: async () => (await deps.clickEditor()) && (await deps.hasCaret()),
    accepted: () => (where === 'topic' ? deps.isTopicReply() : Promise.resolve(true)),
    now: deps.now,
    sleep: deps.sleep,
  };
}

/**
 * Put the caret in the chat's input or the open topic's reply box. `topic`
 * only accepts a box that is itself a topic reply box: while a topic panel is
 * still mounting, the only editor on the page can be the chat's own — CI sent
 * a topic probe to the group that way. It waits up to `waitMs` for the box,
 * then asks the vision agent, and refuses to go on in another input.
 */
export async function focusTarget(deps: FocusDeps, where: 'chat' | 'topic', waitMs: number): Promise<void> {
  if (await focusUntilAccepted(buildFocusLoop(deps, where), waitMs)) return;
  await deps.askVision();
  if (where === 'topic' && !(await deps.isTopicReply())) {
    throw new Error('Could not put the caret in the topic reply box; not typing into another input');
  }
}

async function focusOrAsk(
  page: Page,
  agent: PlaywrightAgent,
  where: 'chat' | 'topic',
  prompt: string,
  waitMs = 0,
): Promise<void> {
  await focusTarget(
    {
      clickEditor: () => focusEditor(page, where).catch(() => false),
      hasCaret: () => page.evaluate(`!!${FIND_EDITOR}`),
      isTopicReply: () => focusedIsTopicReply(page),
      askVision: async () => {
        await agent.aiAct(prompt);
      },
      now: () => Date.now(),
      sleep: (ms) => page.waitForTimeout(ms),
    },
    where,
    waitMs,
  );
}

/** How long the first focus of one topic send waits for the reply box to mount. */
const TOPIC_REPLY_WAIT_MS = 10_000;
/** Later focuses of the same send: the box was already given its time. */
const TOPIC_REPLY_RETRY_WAIT_MS = 2_000;

/**
 * Wait budgets for the focuses of one send: the first gets the full wait, the
 * retries (sendTyped and typeMention focus again after a failed attempt) only
 * a short one, so a box that never mounts costs 10s, not 10s per retry.
 */
export function focusBudgets(first = TOPIC_REPLY_WAIT_MS, retry = TOPIC_REPLY_RETRY_WAIT_MS): () => number {
  let next = first;
  return () => {
    const budget = next;
    next = retry;
    return budget;
  };
}

/** A focus for one topic send, or for status polling to recover the same composer. */
export function topicReplyFocus(page: Page, agent: PlaywrightAgent): () => Promise<void> {
  const budget = focusBudgets();
  return () => focusOrAsk(page, agent, 'topic', TOPIC_REPLY_BOX_PROMPT, budget());
}

/**
 * Focus an input via `focus`, type `text` and send it. Slash commands get a
 * trailing space so Feishu's suggestion popup cannot take the Enter; the
 * daemon trims it before parsing.
 */
export async function sendTyped(
  page: Page,
  focus: () => Promise<unknown>,
  text: string,
  delay: number,
): Promise<void> {
  const typed = text.startsWith('/') ? `${text} ` : text;
  let seen = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    await focus();
    await page.waitForTimeout(500);
    await warmUpInput(page);
    if (await typeVerified(page, typed, delay)) {
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1_000);
      return;
    }
    seen = await focusedInputText(page);
    console.warn(`[e2e] Typed input garbled (attempt ${attempt}): ${JSON.stringify(seen.slice(0, 80))}; retyping`);
  }
  await clearFocusedInput(page);
  throw new Error(`Could not type ${JSON.stringify(text.slice(0, 60))}: the input read ${JSON.stringify(seen.slice(0, 80))}`);
}

/**
 * Empty the message editor. Feishu's editor ignores Ctrl+A and a DOM
 * selection set from script (CI: retries piled up "eply-mode eply-mode …" and
 * a restore command was appended to an old probe three times), so delete from
 * the end one character at a time and check it reads empty.
 */
async function clearFocusedInput(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const text = normalizeInput(await focusedInputText(page));
    if (text === '') return;
    await page.keyboard.press('Control+End');
    await page.keyboard.press('End');
    for (let i = 0; i < text.length + 4; i++) await page.keyboard.press('Backspace');
    await page.waitForTimeout(300);
  }
}

/**
 * The first keys after focusing the editor are sometimes swallowed ("/r" of
 * "/reply-mode", "e" of "e2e-…"). Spend them on throwaway characters, then
 * clear, so the real text starts on a warmed-up editor.
 */
async function warmUpInput(page: Page): Promise<void> {
  await page.keyboard.type('xxx', { delay: 30 });
  await page.waitForTimeout(200);
  await clearFocusedInput(page);
}

/**
 * Mention `botName` in the focused input, type `message` after it and send.
 * The member list is filtered by typing the name, its row is clicked once it
 * has loaded (waitForMentionOption), and the input is checked before sending:
 * a message @ing the wrong bot is never sent. CI pressed Enter on the list
 * while it still showed a skeleton row — that only added a line break — and
 * the vision fallback then looped until Midscene's replanning limit. Slash
 * commands get a trailing space so Feishu's suggestion popup cannot take the
 * Enter; the daemon trims it. `focus` puts the caret back in the input
 * between attempts: a click that misses the list blurs it, and a clear or a
 * retype into a blurred input does nothing (CI: "@Claude" + "aude").
 */
async function typeMention(
  page: Page,
  botName: string,
  message: string,
  focus: () => Promise<unknown>,
): Promise<void> {
  const name = botName.replace(/^\[Botmux\]/, '');
  let text = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      await focus();
      await page.waitForTimeout(500);
      await clearFocusedInput(page);
      await warmUpInput(page);
    }
    await mentionList(page, name, true).catch(() => null);
    await page.keyboard.type(`@${name}`, { delay: 60 });
    const option = await waitForMentionOption(page, name);
    if (option) {
      await page.mouse.click(option.x + Math.min(option.width / 2, 40), option.y + option.height / 2);
      await page.waitForTimeout(600);
      text = await focusedInputText(page);
      if (
        (await inputHoldsOnlyMention(page, name)) &&
        (await typeVerified(page, ` ${message}${message.startsWith('/') ? ' ' : ''}`, 20, text)) &&
        (await inputHoldsOnlyMention(page, name))
      ) {
        await page.keyboard.press('Enter');
        await page.waitForTimeout(1_000);
        return;
      }
    } else {
      console.warn(
        `[e2e] @${name}: the member list never offered ${botDisplayNames(name).join(' / ')} (attempt ${attempt}): ` +
          (await describeMentionList(page, name)),
      );
    }
    text = await focusedInputText(page);
    console.warn(`[e2e] @${name} selection attempt ${attempt} left the input as ${JSON.stringify(text)}; retrying`);
  }
  throw new Error(`Could not mention ${name}: the input still read ${JSON.stringify(text)}`);
}

/** @mention `botName` from the reply input of the topic open in the main area. */
export async function sendMentionInOpenTopic(
  page: Page,
  agent: PlaywrightAgent,
  botName: string,
  message: string,
): Promise<void> {
  await scrollThreadToBottom(agent);
  const focus = topicReplyFocus(page, agent);
  await focus();
  await page.waitForTimeout(500);
  await warmUpInput(page);
  await typeMention(page, botName, message, focus);
}

/**
 * Type `text` into the chat's bottom message input with real key presses and
 * send it as a top-level message (not inside a topic).
 */
export async function typeChatMessage(
  agent: PlaywrightAgent,
  page: Page,
  text: string,
): Promise<void> {
  await sendTyped(
    page,
    () => focusOrAsk(page, agent, 'chat', '点击聊天区域最底部的消息输入框（不是话题回复框）'),
    text,
    20,
  );
}

// ---------------------------------------------------------------------------
// Verification helpers
// ---------------------------------------------------------------------------

/**
 * Wait for a bot reply to appear. Checks for any new message that isn't
 * the test message itself.
 */
export async function waitForBotReply(
  agent: PlaywrightAgent,
  opts?: { timeoutMs?: number },
): Promise<void> {
  await agent.aiWaitFor(
    '聊天中出现了来自机器人的新回复消息（不是我自己发送的消息）',
    { timeoutMs: opts?.timeoutMs ?? 60_000, checkIntervalMs: 5_000 },
  );
}

/**
 * Wait for the current thread's streaming card to show a specific status.
 * Status values mirror src/im/lark/card-builder.ts.
 */
export async function waitForCardStatus(
  agent: PlaywrightAgent,
  status: '启动中…' | '工作中' | '等待输入' | '正在分析…',
  opts?: { timeoutMs?: number },
): Promise<void> {
  await agent.aiWaitFor(
    `主内容区正在显示的测试话题最底部，当前会话的最新流式卡片标题包含"${status}"字样；` +
      '不要把左侧话题列表预览或历史旧话题当作当前会话结果',
    { timeoutMs: opts?.timeoutMs ?? 60_000, checkIntervalMs: 3_000 },
  );
}

/** What waitForCardButtons needs from the page; injected so it can be tested. */
export interface CardWaitDeps {
  /** The session card's buttons are in the DOM. */
  cardShown: () => Promise<boolean>;
  /** Reveal 「N 条新消息」 and click a late 直接开启会话. */
  nudge: () => Promise<void>;
  /** Load Messenger afresh and open the topic again. */
  reopen: () => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** How long the topic may go without the session card before it is reopened. */
const CARD_STALE_MS = 45_000;

/**
 * Poll for the session card's buttons; once, after 45s without them, reopen
 * the topic. CI (run 40257129089): the topic stayed at the recalled repo card
 * (「此消息已撤回」) while the session had already answered, until the step
 * timed out. Reopening (a Messenger load plus openThreadForMessage) can take
 * longer than what is left of `timeoutMs`, so the card is looked for once
 * more after it; `timeoutMs` still bounds the polling. True when the card
 * showed.
 */
export async function waitForCardButtons(deps: CardWaitDeps, timeoutMs: number): Promise<boolean> {
  const started = deps.now();
  const deadline = started + timeoutMs;
  let reopened = false;
  while (deps.now() < deadline) {
    if (await deps.cardShown()) return true;
    if (!reopened && deps.now() - started >= CARD_STALE_MS) {
      reopened = true;
      await deps.reopen();
      continue;
    }
    await deps.nudge();
    await deps.sleep(2_000);
  }
  return reopened && (await deps.cardShown());
}

/**
 * Full flow after sending a message:
 *  1. Switch to Feishu's 「话题」filter tab so the test topic opens in the
 *     wide main content area (much more reliable than operating in the
 *     narrow right-side thread panel).
 *  2. Find our topic by the test-message tag and open it.
 *  3. Handle repo selection card if present ("直接开启会话").
 *  4. Wait for streaming card to appear.
 *
 * @param msgHint - The test message; we extract its `e2e-*-<ts>` tag and
 *   use that to locate the right topic. REQUIRED — locating "the latest"
 *   topic without a tag is too flaky when historical topics exist.
 */
export async function waitForStreamingCard(
  agent: PlaywrightAgent,
  opts?: { timeoutMs?: number; msgHint?: string; page?: Page },
): Promise<void> {
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  await openThreadForMessage(agent, { timeoutMs, msgHint: opts?.msgHint, page: opts?.page });
  await clickDirectStartIfPresent(agent, opts?.page);

  // Load what the topic holds before looking: a reply that arrived while the
  // topic was open sits behind 「N 条新消息」 (CI: repo card never rendered,
  // the streaming-card wait timed out). Click it, and a late repo card, until
  // the card's buttons are in the DOM.
  const page = opts?.page;
  if (page) {
    const msgHint = opts?.msgHint;
    const tag = msgHint ? messageTag(msgHint) : '';
    await waitForCardButtons(
      {
        // The close button is always rendered on the streaming card (the compact
        // terminal entry is also in the primary row, but 关闭会话 stays a stable
        // signal across statuses).
        cardShown: async () => (await pageTextCount(page, '关闭会话')) > 0,
        nudge: async () => {
          await revealNewMessages(page);
          if (tag) await clickDirectStartAfter(page, tag);
        },
        reopen: async () => {
          if (!msgHint) return;
          console.warn(`[e2e] No session card for "${tag}" after ${CARD_STALE_MS / 1000}s; re-opening the topic`);
          await reopenTopic(agent, page, msgHint)();
        },
        now: () => Date.now(),
        sleep: (ms) => page.waitForTimeout(ms),
      },
      timeoutMs,
    );
  }

  // Step 5: Wait for streaming card. Identify it by the status header and the
  // stable session controls (关闭会话 etc.). The Web terminal button is NOT a
  // universal prerequisite: it is omitted when there is no terminal URL or the
  // terminal button is hidden (hiddenStreamingCardButtons). Its first-position
  // contract is asserted only by the terminal-specific suite / unit tests.
  await agent.aiWaitFor(
    '主内容区正在显示的测试话题里出现当前会话的流式卡片；' +
      '卡片带有"压缩"、"停止"、"重启"或"关闭会话"这类会话操作按钮（"关闭会话"通常稳定存在）；' +
      'Web 终端按钮可能因无终端链接或被配置隐藏而不出现，不能把它当作卡片存在的前提；' +
      '（"显示输出"等低频操作收在下方默认折叠的"更多操作"里，看不到是正常的）；' +
      '卡片标题包含"启动中"、"工作中"、"等待输入"或"正在分析"之一，或正文已经出现 Codex 的 usage/rate limit/model switch 提示；' +
      '"项目仓库管理"和"直接开启会话"的仓库选择卡不能算作流式卡片',
    { timeoutMs, checkIntervalMs: 5_000 },
  );
}

/** Click an entry of the filter column (「消息」, 「话题」, …); false when it is not on screen (see pickFilterLabel). */
export async function clickChatFilter(page: Page, labels: readonly string[]): Promise<boolean> {
  const viewport = page.viewportSize() ?? BROWSER_CONFIG.viewport;
  const boxes = ((await page.evaluate(`(${TEXT_NODE_BOXES})(${JSON.stringify(labels)})`).catch(() => [])) ??
    []) as ScreenBox[];
  const box = pickFilterLabel(boxes, viewport);
  if (!box) {
    const xs = boxes.map((b) => Math.round(b.x)).join(', ') || 'none';
    console.warn(`[e2e] No 「${labels[0]}」 entry in the filter column (text nodes at x: ${xs})`);
    return false;
  }
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(1_000);
  return true;
}

/**
 * In-page: boxes of the elements holding a text node that reads exactly one
 * of `labels`. Matching text nodes, not elements: the filter entry wraps the
 * word with an icon and a count, so no element reads just 「话题」 — CI never
 * once clicked it through `getByText` and fell back to the vision agent, which
 * sometimes looped until the replanning limit. A string for the same reason
 * as FIND_EDITOR.
 */
const TEXT_NODE_BOXES = `((labels) => {
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.data.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim();
    if (!labels.includes(text)) continue;
    const el = walker.currentNode.parentElement;
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) out.push({ x: r.left, y: r.top, width: r.width, height: r.height });
  }
  return out;
})`;

/**
 * In-page: boxes of the elements holding a text node that reads exactly
 * `name`, each with `onTop`. Text clipped by a scroll container or off screen
 * keeps its box but is not on top. A string for the same reason as
 * FIND_EDITOR.
 */
const TITLE_BOXES = `((name) => {
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (walker.currentNode.data.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim() !== name) continue;
    const el = walker.currentNode.parentElement;
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const onTop = !!hit && (hit === el || el.contains(hit) || hit.contains(el));
    out.push({ x: r.left, y: r.top, width: r.width, height: r.height, onTop });
  }
  return out;
})`;

/**
 * The entry of the filter column between the app bar and the chat list. The
 * same words title the app bar's 「消息」 (x ≈ 2%), the chat list (≈ 17%) and an
 * open topic's panel (right half), so only a label inside the column's band
 * (6%–16% of the width) counts.
 */
export function pickFilterLabel(boxes: readonly ScreenBox[], viewport: { width: number; height: number }): ScreenBox | null {
  const inBand = boxes.filter((box) => box.x >= viewport.width * 0.06 && box.x <= viewport.width * 0.16);
  return inBand[0] ?? null;
}

const TOPICS_FILTER = ['话题', 'Topics'] as const;
export const MESSAGES_FILTER = ['消息', 'Messages'] as const;

/** A text node holding a test tag (TAG_TEXTS): its element's box and the row around it. */
export interface TagText {
  box: ScreenBox;
  /** Nearest ancestor at least twice the element's height: the chat-list entry in the list. */
  row: ScreenBox | null;
}

/**
 * In-page: every text node containing `tag`. A string for the same reason as
 * FIND_EDITOR.
 */
const TAG_TEXTS = `((tag) => {
  const box = (r) => ({ x: r.left, y: r.top, width: r.width, height: r.height });
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (!walker.currentNode.data.includes(tag)) continue;
    const el = walker.currentNode.parentElement;
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    let row = null;
    for (let a = el.parentElement, i = 0; a && i < 8; a = a.parentElement, i++) {
      const ar = a.getBoundingClientRect();
      if (ar.height >= r.height * 2) { row = box(ar); break; }
    }
    out.push({ box: box(r), row });
  }
  return out;
})`;

/**
 * The chat-list entry of the topic whose root message carries the tag. The
 * list (left of 30% of the width) shows every topic, in a group or a DM, as
 * an entry titled with its root message; the chat the topic lives in shows
 * the same tag in the preview line under the chat's name, and opening that
 * shows the chat, not the topic. So only a tag in the upper half of its entry
 * counts.
 */
export function pickTopicEntry(texts: readonly TagText[], viewport: { width: number; height: number }): ScreenBox | null {
  const titles = texts.filter(({ box, row }) => {
    const middle = box.y + box.height / 2;
    return (
      row !== null &&
      box.x >= viewport.width * 0.03 &&
      box.x < viewport.width * 0.3 &&
      middle > 0 &&
      middle < viewport.height &&
      middle < row.y + row.height / 2
    );
  });
  return [...titles].sort((a, b) => a.box.y - b.box.y)[0]?.box ?? null;
}

/**
 * The wide main area shows a topic carrying the tag: the topic's 「话题」 header
 * sits at its top left (30%–50% of the width; the narrow side panel's title is
 * further right) and the tag is on the right of the list.
 */
export function topicOpenInMain(
  headers: readonly ScreenBox[],
  texts: readonly TagText[],
  viewport: { width: number; height: number },
): boolean {
  const header = headers.some(
    (box) => box.x >= viewport.width * 0.3 && box.x < viewport.width * 0.5 && box.y < viewport.height * 0.1,
  );
  return header && texts.some(({ box }) => box.x >= viewport.width * 0.3);
}

/**
 * The main area already shows the tag's own topic: the tag sits in the root
 * message right under the topic's 「话题」 header (within 15% of the height).
 * A reply quoting the tag in another topic sits lower, below the root and its
 * 「N 条话题回复」 divider.
 */
export function topicRootInMain(
  headers: readonly ScreenBox[],
  texts: readonly TagText[],
  viewport: { width: number; height: number },
): boolean {
  return headers.some(
    (header) =>
      header.x >= viewport.width * 0.3 &&
      header.x < viewport.width * 0.5 &&
      header.y < viewport.height * 0.1 &&
      texts.some(
        ({ box }) =>
          box.x >= viewport.width * 0.3 && box.y > header.y && box.y - header.y < viewport.height * 0.15,
      ),
  );
}

/** What openTopicFromList needs from the page; injected so it can be tested. */
export interface TopicListDeps {
  tagTexts: () => Promise<TagText[]>;
  /** Text nodes reading 「话题」/"Topic" (TEXT_NODE_BOXES). */
  headers: () => Promise<ScreenBox[]>;
  click: (box: ScreenBox) => Promise<void>;
  /** Load Messenger afresh and wait until its list is renderable again. */
  reload: () => Promise<void>;
  /** Scroll a virtualized chat list back toward its newest entries. */
  scrollToLatest?: () => Promise<void>;
  viewport: { width: number; height: number };
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** How long the list may go without opening the topic before Messenger is reloaded. */
const TOPIC_LIST_STALE_MS = 45_000;

/**
 * Click the topic's chat-list entry until the main area shows the topic;
 * false when that never happened within budgetMs. Waits while the entry is
 * not listed yet: a topic exists only once someone replies in it. After 45s
 * without the topic open, Messenger is reloaded once: CI (run 40130808312)
 * showed a chat list that stayed minutes behind while the open chat already
 * had the topic and its reply. Only once: a reload redraws the list blank
 * again, and while Messenger loads slowly every reload costs most of the
 * budget (runs 40257129089 and 40271295593 reloaded every 30s and never got
 * past the blank list before the step timed out).
 */
export async function openTopicFromList(deps: TopicListDeps, budgetMs: number): Promise<boolean> {
  const started = deps.now();
  const deadline = started + budgetMs;
  let reloaded = false;
  let lastScroll = Number.NEGATIVE_INFINITY;
  while (deps.now() < deadline) {
    if (!reloaded && deps.now() - started >= TOPIC_LIST_STALE_MS) {
      reloaded = true;
      await deps.reload();
      lastScroll = Number.NEGATIVE_INFINITY;
      // navigateToMessenger has its own recovery budget and may finish after
      // this list's deadline. Give that completed reload one final read/click:
      // otherwise its cost is pure downside and the outer filter gets no time.
      // This does not re-arm a polling loop or add another reload.
      if (deps.now() >= deadline) {
        const texts = await deps.tagTexts();
        const entry = pickTopicEntry(texts, deps.viewport);
        if (!entry) return topicRootInMain(await deps.headers(), texts, deps.viewport);
        await deps.click(entry);
        await deps.sleep(1_500);
        return topicOpenInMain(await deps.headers(), await deps.tagTexts(), deps.viewport);
      }
    }
    const texts = await deps.tagTexts();
    const entry = pickTopicEntry(texts, deps.viewport);
    if (!entry) {
      // CI (run 40257129089): the list drew blank rows for over a minute while
      // the main area already showed this topic. Without a listed entry to
      // click, accept the topic only by its root message.
      if (topicRootInMain(await deps.headers(), texts, deps.viewport)) return true;
      // A newly-created second topic can be above the virtualized viewport.
      // Return to the newest rows before deciding that the list is stale.
      if (deps.scrollToLatest && deps.now() - lastScroll >= 10_000) {
        lastScroll = deps.now();
        await deps.scrollToLatest();
      }
      await deps.sleep(2_000);
      continue;
    }
    await deps.click(entry);
    await deps.sleep(1_500);
    if (topicOpenInMain(await deps.headers(), await deps.tagTexts(), deps.viewport)) return true;
  }
  return false;
}

/** Scroll the left-middle chat list, never the main conversation, to its newest rows. */
export async function scrollChatListToLatest(page: Page): Promise<void> {
  const viewport = page.viewportSize() ?? BROWSER_CONFIG.viewport;
  await page.mouse.move(Math.round(viewport.width * 0.2), Math.round(viewport.height * 0.5));
  await page.mouse.wheel(0, -Math.max(viewport.height * 20, 20_000));
}

function topicListDeps(page: Page, tag: string): TopicListDeps {
  return {
    tagTexts: async () =>
      ((await page.evaluate(`(${TAG_TEXTS})(${JSON.stringify(tag)})`).catch(() => [])) ?? []) as TagText[],
    headers: async () =>
      ((await page.evaluate(`(${TEXT_NODE_BOXES})(${JSON.stringify(['话题', 'Topic'])})`).catch(() => [])) ??
        []) as ScreenBox[],
    click: async (box) => {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    },
    // Reload through the same readiness gate as initial navigation. A bare
    // goto returned while the list was still blank and raced later DOM reads.
    reload: () => navigateToMessenger(page),
    scrollToLatest: () => scrollChatListToLatest(page),
    viewport: page.viewportSize() ?? BROWSER_CONFIG.viewport,
    now: () => Date.now(),
    sleep: (ms) => page.waitForTimeout(ms),
  };
}

/**
 * Steps 1–3 of openThreadForMessage the way they ran before the chat-list
 * path: switch to the 「话题」 filter, then click the entry holding the tag.
 * `deadlineMs` is the caller's absolute deadline; every wait is clamped to it so
 * the filter cannot open a fresh budget window after the filter-tab step.
 */
async function openTopicViaFilter(
  agent: PlaywrightAgent,
  page: Page | undefined,
  tag: string,
  deadlineMs: number,
): Promise<void> {
  // Step 1: Switch to the 「话题 / Topics」filter tab on the left-middle
  // column. The saved Feishu account can render either the Chinese UI (tab
  // labelled 「话题」) or the English UI (tab labelled "Topics" / "Topic
  // chats"), so the instruction accepts either label instead of demanding the
  // literal Chinese characters (which made the agent refuse to click when the
  // UI was English). After this, the middle column shows the topic list.
  // The label is clicked through the DOM first: CI once saw the vision click
  // "succeed" while 「消息」 stayed selected.
  for (let round = 1; ; round++) {
    // Every filter-tab wait must stay inside the shared absolute deadline; a
    // fixed 15s wait could overrun it when only a few seconds remain.
    const roundRemaining = deadlineMs - Date.now();
    if (roundRemaining <= 0) {
      throw new Error('openThreadForMessage: 「话题」 filter switch exceeded the shared deadline');
    }
    if (!(round === 1 && page && (await clickChatFilter(page, TOPICS_FILTER)))) {
      await agent.aiAct(
        'Click the "Topics" filter tab at the top of the left-middle column ' +
          '(Chinese UI: the tab labelled 「话题」; English UI: the tab labelled ' +
          '"Topics" or "Topic chats"). Its icon looks like an index-card/contact ' +
          'card (📇/▯). It is NOT "Messages/消息", NOT "@mentions/@我", NOT ' +
          '"Unread/未读", NOT "Labels/标签". After clicking, the middle column ' +
          'switches to the topics list.',
      );
    }
    const waitMs = Math.min(15_000, deadlineMs - Date.now());
    if (waitMs <= 0) {
      throw new Error('openThreadForMessage: 「话题」 filter switch exceeded the shared deadline');
    }
    try {
      await agent.aiWaitFor(
        'The middle column is now a list of topic/thread entries (a topic list, ' +
          'not the ordinary message/chats list). The active filter tab is Topics ' +
          '(「话题」in Chinese).',
        { timeoutMs: waitMs, checkIntervalMs: Math.min(2_000, waitMs) },
      );
      break;
    } catch (error) {
      if (round >= 2 || deadlineMs - Date.now() <= 0) {
        if (deadlineMs - Date.now() <= 0) {
          throw new Error('openThreadForMessage: 「话题」 filter switch exceeded the shared deadline', { cause: error });
        }
        throw error;
      }
      console.warn(`[e2e] The 「话题」 filter did not take (round ${round}); clicking it again`);
    }
  }

  // Step 2 + 3: Find and click the topic. Feishu's topic list visually
  // truncates previews to ~6-10 chars, so the AI can't reliably match the
  // full tag. Playwright's DOM locator sees the full text even when it's
  // clipped by CSS, so we use it when page is available.
  if (page) {
    let clicked = false;
    // Use the caller's absolute deadline (not Date.now()+remaining): the
    // filter-tab step above already consumed part of the shared budget.
    while (Date.now() < deadlineMs) {
      const remaining = deadlineMs - Date.now();
      const loc = page.getByText(tag, { exact: false }).first();
      try {
        await loc.waitFor({ state: 'visible', timeout: Math.min(3_000, remaining) });
        await loc.scrollIntoViewIfNeeded({ timeout: Math.min(2_000, deadlineMs - Date.now()) });
        await loc.click({ timeout: Math.min(3_000, deadlineMs - Date.now()) });
        clicked = true;
        break;
      } catch {
        await page.waitForTimeout(Math.min(2_000, Math.max(0, deadlineMs - Date.now())));
      }
    }
    if (!clicked) {
      throw new Error(
        `openThreadForMessage: couldn't find topic entry containing "${tag}" within the shared deadline`,
      );
    }
    await page.waitForTimeout(Math.min(1_500, Math.max(0, deadlineMs - Date.now())));
  } else {
    // Fallback: AI match on label prefix (label-only, without timestamp —
    // e.g. "e2e-mention-one"). Less reliable because truncation may cut
    // into the label itself.
    const labelMatch = tag.match(/^(e2e-[a-z0-9-]+?)-\d{10,}$/i);
    const labelPrefix = labelMatch ? labelMatch[1] : tag;
    const fallbackRemaining = deadlineMs - Date.now();
    if (fallbackRemaining <= 0) {
      throw new Error('openThreadForMessage: 话题 filter AI fallback exceeded the shared deadline');
    }
    await agent.aiWaitFor(
      `中间"话题"列表里出现了一条条目，其标题或最新消息预览包含"${labelPrefix}"字样`,
      { timeoutMs: fallbackRemaining, checkIntervalMs: Math.min(3_000, fallbackRemaining) },
    );
    await agent.aiAct(
      `在中间"话题"列表里点击那条预览包含"${labelPrefix}"的条目，把对应话题打开到右侧主内容区`,
    );
  }
}

/**
 * Open a test topic by clicking its chat-list entry (the one titled with the
 * test-message tag; see pickTopicEntry). After this call, the topic is shown
 * in the wide main content area (not the narrow right-side thread panel),
 * which is far more reliable for subsequent assertions and button clicks.
 */
export async function openThreadForMessage(
  agent: PlaywrightAgent,
  opts?: { timeoutMs?: number; msgHint?: string; page?: Page },
): Promise<void> {
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  const rawMsg = opts?.msgHint ?? '';
  const tag = rawMsg ? messageTag(rawMsg) : '';

  if (!tag) {
    throw new Error(
      'openThreadForMessage requires msgHint — without a test-message tag we cannot reliably pick the right topic among historical ones',
    );
  }

  // The chat list (「消息」) already shows every topic as an entry titled with
  // its root message: click that entry through the DOM. CI never had a
  // 「话题」 filter to switch to (run 40114756911: the vision agent tapped the
  // 「普通群聊」/「话题群聊」 shortcuts above the list and the topic-list check
  // failed both attempts). The filter steps stay as the fallback.
  const page = opts?.page;
  const readinessStarted = Date.now();
  if (page) await ensureMessengerVisionReady(page);
  // Keep a full minute for the filter fallback: 30s was not enough after a
  // slow second-topic render, while the list path now scrolls and reloads.
  const staticListBudget = Math.max(timeoutMs - 60_000, timeoutMs / 2);
  // Readiness (including its own Messenger reload) already spent real time on
  // the shared deadline; subtract it instead of handing the list a fresh full
  // static budget that would stack on top and overrun the total.
  const listBudget = Math.max(0, staticListBudget - (Date.now() - readinessStarted));
  const openedFromList = page ? await openTopicFromList(topicListDeps(page, tag), listBudget) : false;
  if (!openedFromList) {
    const remainingMs = Math.max(deadline - Date.now(), 0);
    if (page && remainingMs === 0) {
      throw new Error(`openThreadForMessage: couldn't find topic entry containing "${tag}" within ${timeoutMs}ms`);
    }
    if (page) console.warn(`[e2e] No chat-list entry opened the topic of "${tag}" in ${listBudget}ms; trying the 「话题」 filter for ${remainingMs}ms`);
    // Pass the SAME absolute deadline: the filter must not re-arm a fresh
    // window after its filter-tab step already spent time.
    await openTopicViaFilter(agent, page, tag, page ? deadline : Date.now() + timeoutMs);
  }

  // Step 4: Confirm the topic is loaded in the wide main area. This is the
  // anchor point for every subsequent assertion — subsequent prompts refer
  // to "主内容区正在显示的测试话题".
  const confirmationMs = Math.min(35_000, Math.max(deadline - Date.now(), 0));
  if (confirmationMs === 0) {
    // A late reload may have consumed the outer deadline too. The list path's
    // exact DOM checks already proved this topic open, so do not convert that
    // success into a zero-time AI timeout. Without that proof, preserve the
    // original failure instead of accepting an unopened page.
    if (!openedFromList) {
      throw new Error(`openThreadForMessage: topic "${tag}" did not finish opening within ${timeoutMs}ms`);
    }
    // The shared budget is exhausted; do not start a fresh unbounded AI scroll
    // after accepting the DOM-confirmed open either.
    return;
  } else {
    await agent.aiWaitFor(
      `页面右侧主内容区（宽版，占据页面大部分空间，不是那一条窄的侧栏）已经打开包含"${tag}"的测试话题；` +
        '区域内可见该测试消息，以及下方的机器人相关内容（普通文本气泡、"项目仓库管理"卡、"直接开启会话"按钮或流式卡片之一）',
      { timeoutMs: confirmationMs, checkIntervalMs: Math.min(3_000, confirmationMs) },
    );
  }

  await scrollThreadToBottom(agent);
}

/**
 * Assert a topic opened by the native message-toolbar fallback is rendered in
 * the wide main content area. `openNativeTopicForMessage` only proves that a
 * 「话题」 panel exists; it can be a narrow sidebar, while the Codex
 * scroll/response waits below operate on the wide area and silently target the
 * background conversation otherwise. Reuse the same geometry clause as
 * `openThreadForMessage`'s postcondition, without requiring bot content that
 * may still be rendering immediately after send.
 */
export async function confirmTopicInMainArea(
  agent: PlaywrightAgent,
  tag: string,
  timeoutMs = 35_000,
): Promise<void> {
  await agent.aiWaitFor(
    `页面右侧主内容区（宽版，占据页面大部分空间，不是中间那一条窄的话题列表或侧栏）已经打开正文以"${tag}"开头的测试话题，` +
      '宽版区域内可见这条我刚发出的消息；如果只有窄侧栏或话题面板，不算已打开',
    { timeoutMs, checkIntervalMs: 2_000 },
  );
}

export async function clickDirectStartIfPresent(
  agent: PlaywrightAgent,
  page?: Page,
  opts?: { expectMs?: number },
): Promise<void> {
  if (page) await revealNewMessages(page);
  if (page && opts?.expectMs) {
    // The bot always posts a repo card first (Codex): wait for it rather than
    // giving up when the topic's replies are still rendering — and load
    // replies held behind 「N 条新消息」, or the card never renders.
    const deadline = Date.now() + opts.expectMs;
    while (Date.now() < deadline && !(await anyVisible(page.getByText(DIRECT_START_LABEL)))) {
      await revealNewMessages(page);
      await page.waitForTimeout(2_000);
    }
  }
  if (page) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // The visible one: hidden cached copies share the label.
        const matches = page.getByText(DIRECT_START_LABEL);
        let directStart = matches.last();
        for (let i = (await matches.count()) - 1; i >= 0; i--) {
          if (await matches.nth(i).isVisible().catch(() => false)) {
            directStart = matches.nth(i);
            break;
          }
        }
        await directStart.scrollIntoViewIfNeeded({ timeout: 3_000 });
        await directStart.click({ timeout: 3_000 });
        await page.waitForTimeout(1000);
        return;
      } catch {
        await scrollConversation(page, 1_200);
        await page.waitForTimeout(500);
      }
    }
  }

  // The "项目仓库管理" card may take a moment to load. Try twice with scrolling.
  for (let attempt = 0; attempt < 2; attempt++) {
    const hasSkipButton = await agent.aiBoolean(
      '主内容区正在显示的测试话题中可以看到"直接开启会话"或"▶️ 直接开启会话"按钮',
    );
    if (hasSkipButton) {
      try {
        await agent.aiAct(
          '点击主内容区正在显示的测试话题中的"直接开启会话"按钮（可能带有▶️图标）',
        );
      } catch {
        // This button is optional and can disappear if the session has already
        // started. Let the later streaming-card wait decide the real outcome.
      }
      break;
    }
    if (attempt === 0) {
      await scrollThreadToBottom(agent);
    }
  }
}

/** The card's output toggle as shown; undefined while 「更多操作」 is folded. */
export type OutputToggle = 'show' | 'hide' | undefined;

/** What turnOutputOn needs from the page; injected so it can be tested. */
export interface OutputToggleDeps {
  toggle: () => Promise<OutputToggle>;
  /** Click the card's 「更多操作」 header. */
  unfoldMore: () => Promise<void>;
  /** Click 「📖 显示输出」; false when the click did not go through. */
  clickShow: () => Promise<boolean>;
  /** Load Messenger afresh and open the topic again. Without it the view is never reloaded. */
  reopen?: () => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** How long a landed click may go without the card reading 「隐藏输出」 before the topic is reloaded. */
const OUTPUT_STALE_MS = 25_000;
/** What a reload that outlasted the budget still gets to unfold the panel and read the toggle. */
const OUTPUT_AFTER_RELOAD_MS = 15_000;

/**
 * Turn the streaming card's output on. The toggle sits in the card's
 * 「更多操作」 panel, folded by default, and a card update folds it again —
 * the update this very click causes included. So unfold it whenever the toggle
 * is out of sight or will not take a click (a panel folded by clipping keeps
 * the label readable), and click 「显示输出」 once: a second click turns the
 * output off again. Done when the toggle reads 「隐藏输出」.
 *
 * With `reopen`, a click that landed but left the card unchanged for
 * OUTPUT_STALE_MS reloads the topic once and reads the card again, without a
 * second click. CI: in most such failures the daemon had taken the click,
 * switched the worker to screenshots and updated the card without an error,
 * while the open view kept showing 「显示输出」. A card that still reads
 * 「显示输出」 after the reload was not updated at all, and fails.
 */
export async function turnOutputOn(
  deps: OutputToggleDeps,
  timeoutMs: number,
): Promise<{ on: boolean; clicked: boolean; unfolds: number; reloaded: boolean }> {
  let deadline = deps.now() + timeoutMs;
  let clicked = false;
  let clickedAt = 0;
  let reloaded = false;
  let unfolds = 0;
  while (deps.now() < deadline) {
    const toggle = await deps.toggle();
    if (toggle === 'hide') return { on: true, clicked, unfolds, reloaded };
    if (clicked && !reloaded && deps.reopen && deps.now() - clickedAt >= OUTPUT_STALE_MS) {
      reloaded = true;
      await deps.reopen();
      deadline = Math.max(deadline, deps.now() + OUTPUT_AFTER_RELOAD_MS);
      continue;
    }
    let unfold = toggle === undefined;
    if (!unfold && !clicked) {
      clicked = await deps.clickShow();
      if (clicked) clickedAt = deps.now();
      unfold = !clicked;
    }
    if (unfold) {
      await deps.unfoldMore();
      unfolds += 1;
    }
    await deps.sleep(1_000);
  }
  return { on: false, clicked, unfolds, reloaded };
}

const MORE_ACTIONS_LABEL = '更多操作';
// Button labels only: a stale-card toast also mentions 「显示/隐藏输出」.
const OUTPUT_TOGGLE_LABEL = /^\s*(📖|📕)?\s*(显示|隐藏)输出\s*$/;
const SHOW_OUTPUT_LABEL = /^\s*(📖\s*)?显示输出\s*$/;
const OUTPUT_ON_BUDGET_MS = 45_000;

/** Show the streaming card body in screenshot mode (turnOutputOn). */
export async function showStreamingOutput(
  agent: PlaywrightAgent,
  page: Page,
  opts?: { reopen?: () => Promise<void> },
): Promise<void> {
  const cardClause =
    '主内容区正在显示的测试话题里，当前会话的流式卡片（带"关闭会话"等会话操作按钮的那张，可能在 ACK 文本气泡上方；Web 终端按钮可能因无链接或被隐藏而不存在，不要把它作为识别前提）。' +
    '"显示输出"在下方"更多操作"折叠面板里。' +
    '不要把文本气泡右侧的点赞、复制、转发或更多选项当成卡片按钮。';
  const moreHeader = () => lastVisible(page.getByText(MORE_ACTIONS_LABEL, { exact: true }));
  // The ACK text bubble is the last item after a successful reply, so "the
  // bottom of the thread" is that bubble (thumbs-up / copy / forward), not
  // the streaming card. Bring the card's own controls into view first.
  const header = await moreHeader();
  await header?.scrollIntoViewIfNeeded({ timeout: 15_000 }).catch(() => {});

  let reloadError: string | undefined;
  const result = await turnOutputOn(
    {
      toggle: async () => {
        const button = await lastVisible(page.getByText(OUTPUT_TOGGLE_LABEL));
        if (!button) return undefined;
        return (await button.innerText().catch(() => '')).includes('隐藏输出') ? 'hide' : 'show';
      },
      unfoldMore: async () => {
        try {
          const current = await moreHeader();
          if (!current) throw new Error('no 「更多操作」 header on the page');
          await current.click({ timeout: 5_000 });
        } catch {
          await agent
            .aiAct(`点击${cardClause}按钮下方的"更多操作"（折叠面板的标题，右侧有向下的箭头），把它展开`)
            .catch(() => {});
        }
      },
      clickShow: async () => {
        const button = await lastVisible(page.getByText(SHOW_OUTPUT_LABEL));
        if (!button) return false;
        return button
          .click({ timeout: 5_000 })
          .then(() => true)
          .catch(() => false);
      },
      reopen: opts?.reopen
        ? async () => {
            console.warn('[e2e] The card still reads 「显示输出」 after the click; reloading the topic');
            try {
              await opts.reopen!();
            } catch (error) {
              reloadError = (error as Error).message.split('\n')[0];
              console.warn(`[e2e] Reloading the topic failed: ${reloadError}`);
            }
          }
        : undefined,
      now: () => Date.now(),
      sleep: (ms) => page.waitForTimeout(ms),
    },
    OUTPUT_ON_BUDGET_MS,
  );
  if (result.on && result.reloaded) {
    console.warn('[e2e] The card read 「隐藏输出」 only after a reload: the open view had not rendered the card update');
  }
  if (!result.on) {
    const detail =
      `the card's output toggle never read 「📕 隐藏输出」 within ${OUTPUT_ON_BUDGET_MS / 1000}s ` +
      `(clicked 「显示输出」: ${result.clicked ? 'yes' : 'no'}; unfolded 「更多操作」 ${result.unfolds}×; ` +
      `reloaded the topic: ${!result.reloaded ? 'no' : reloadError ? `failed (${reloadError})` : 'yes'})`;
    await recordFailureState(agent, page, MORE_ACTIONS_LABEL, detail);
    throw new Error(`showStreamingOutput: ${detail}`);
  }

  await (await moreHeader())?.scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => {});
  await agent.aiWaitFor(
    `${cardClause}这张卡片正文显示终端截图、终端区域，或"等待第一张截图"占位`,
    { timeoutMs: 30_000, checkIntervalMs: 2_000 },
  );
}

/**
 * Wait for a model-generated natural-language text reply in the current
 * thread. This is the ONLY assertion that proves "the model really answered"
 * — a streaming card showing "等待输入" only proves the CLI went idle, and
 * card body screenshots can't be trusted for model-content assertions.
 *
 * Pass `opts.botName` to constrain which bot's reply we're waiting for,
 * and `opts.marker` to require a specific substring from the model.
 */
export async function waitForModelTextReply(
  agent: PlaywrightAgent,
  opts?: { botName?: string; marker?: string; timeoutMs?: number },
): Promise<void> {
  const senderClause = opts?.botName ? `来自 ${opts.botName} 的` : '来自机器人的';
  if (opts?.marker) {
    // Marker match is an unambiguous gold standard — if this exact,
    // timestamped string appears inside a bubble sent by the bot, we know
    // the model really invoked `botmux send` as instructed. Skip the
    // "not a system message" heuristics entirely.
    await agent.aiWaitFor(
      `主内容区正在显示的测试话题里出现一条${senderClause}独立文本气泡（不是流式卡片、不是仓库选择卡），` +
        `气泡正文中包含这一串字符"${opts.marker}"（该字符串是为本次测试生成的、带时间戳的唯一 ACK 标识，` +
        '在 Feishu 客户端里一定会完整渲染出来，不要跟"已收到"这类系统提示混淆）',
      { timeoutMs: opts?.timeoutMs ?? 180_000, checkIntervalMs: 5_000 },
    );
    return;
  }
  await agent.aiWaitFor(
    `主内容区正在显示的测试话题底部出现一条${senderClause}由模型自然生成的普通文本回复消息；` +
      '这条消息必须是独立的文本气泡（不是"启动中…"/"工作中"/"等待输入"/"正在分析…"的流式卡片），' +
      '并且正文至少包含一段完整的自然语言句子（中文或英文都可），' +
      '明显是模型对用户问题的回答或交互，而不是"项目仓库管理"、"继续使用当前仓库"、' +
      '"已直接开启会话"、"会话已关闭"、"🕐 定时任务"、"✅ 定时任务已创建"、"已收到"、' +
      '"没能确认提交"、"可能卡在输入框里"这类 botmux 系统提示或控制消息',
    { timeoutMs: opts?.timeoutMs ?? 180_000, checkIntervalMs: 5_000 },
  );
}

/**
 * @deprecated 使用 waitForModelTextReply 代替，命名更准确
 */
export async function assertActualBotTextReply(
  agent: PlaywrightAgent,
  botName: BotName,
): Promise<void> {
  await waitForModelTextReply(agent, { botName, timeoutMs: 180_000 });
}

export async function waitForCodexSideResponse(
  agent: PlaywrightAgent,
  opts?: { marker?: string; timeoutMs?: number },
): Promise<void> {
  if (opts?.marker) {
    await agent.aiWaitFor(
      `主内容区正在显示的测试话题里出现一条来自 Codex 或机器人的独立文本气泡（不是流式卡片、不是仓库选择卡、绝对不是用户自己发出的提问消息），` +
        `气泡正文中必须同时包含"【MOCK-REPLY】"和"${opts.marker}"（"【MOCK-REPLY】"是模型回复专用的固定前缀，用户提问中绝无此标记），` +
        '不要把流式卡片标题或用户提问误认为回复',
      { timeoutMs: opts?.timeoutMs ?? 180_000, checkIntervalMs: 5_000 },
    );
    return;
  }
  await agent.aiWaitFor(
    '主内容区正在显示的测试话题中，当前测试话题已经收到 Codex 侧响应：' +
      '要么来自 Codex 的独立文本气泡回复，' +
      '要么来自 Codex 的回复或流式卡片正文明确包含 usage limit、rate limit、Approaching rate limits、Switch to gpt-5.4-mini 或 lower credit usage 这类额度/限流/模型切换提示；' +
      '同时当前测试话题中没有出现"没能确认提交"或"可能卡在输入框里"的 botmux 提交失败警告',
    { timeoutMs: opts?.timeoutMs ?? 180_000, checkIntervalMs: 5_000 },
  );
}

/**
 * Wait until `text` occurs at least `min` times in the rendered page text,
 * including parts scrolled out of view. Use it for replies above the fold that a
 * screenshot cannot see. An ACK marker also appears inside the prompt that asked
 * for it, so a reply needs `min: 2`. That holds only while the topic-list
 * preview cannot show this marker, so check the newest marker visually instead.
 */
export async function waitForPageTextCount(
  page: Page,
  text: string,
  min: number,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < deadline) {
    count = await pageTextCount(page, text);
    if (count >= min) return;
    await page.waitForTimeout(2_000);
  }
  throw new Error(`"${text}" appeared ${count} time(s), expected at least ${min}`);
}

/**
 * Scroll the conversation on the right (chat, topic detail or session group),
 * not whatever sits under the mouse. After a click in the 「话题」 list the
 * mouse rests on that list, and a bare wheel scrolled it instead of the topic:
 * replies below the fold — the repo card included — never rendered, so
 * 「直接开启会话」 was never clicked and the session never started.
 */
export async function scrollConversation(page: Page, deltaY = 2_000): Promise<void> {
  const viewport = page.viewportSize() ?? BROWSER_CONFIG.viewport;
  await page.mouse.move(Math.round(viewport.width * 0.68), Math.round(viewport.height * 0.5));
  await page.mouse.wheel(0, deltaY);
  await revealNewMessages(page);
}

// 「⌄ 1 条新消息」: the chevron may render as text or as an icon.
const NEW_MESSAGES_PILL = /^[^\d]{0,3}\d+\s*条新消息\s*$/;

/** Force every scrollable conversation region in the main area to its tail. */
const SCROLL_OPEN_CONVERSATION_TO_BOTTOM = `(() => {
  const width = document.documentElement?.clientWidth || 1920;
  const regions = [...document.querySelectorAll('body *')].filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.right < width * 0.3 || r.height < 80) return false;
    if (el.scrollHeight <= el.clientHeight + 4) return false;
    const overflow = getComputedStyle(el).overflowY;
    return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
  });
  for (const el of regions) el.scrollTop = el.scrollHeight;
  return regions.length;
})()`;

const newMessageRecovery = new WeakMap<Page, { since: number; lastReload: number }>();

/**
 * Click Feishu's 「⌄ N 条新消息」 pill. If the click misses or the pill stays,
 * force the conversation's DOM scroll container to its tail; the next polling
 * round re-reads the reply text. A pill that survives across polls for 10s gets
 * one controlled reload per minute, rather than an unbounded click loop.
 */
export async function revealNewMessages(page: Page): Promise<boolean> {
  const pills = page.getByText(NEW_MESSAGES_PILL);
  const count = await pills.count().catch(() => 0);
  let seen = false;
  for (let i = 0; i < count; i++) {
    const pill = pills.nth(i);
    if (!(await pill.isVisible().catch(() => false))) continue;
    seen = true;
    let clickFailed = false;
    // Click by coordinates: locator.click() waits for the pill to be "stable",
    // and CI never got past that — the pill stayed up with the card unloaded.
    const box = await pill.boundingBox().catch(() => null);
    try {
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      else await pill.click({ force: true, timeout: 2_000 });
    } catch (error) {
      clickFailed = true;
      console.warn(`[e2e] Clicking 「新消息」 failed: ${(error as Error).message.split('\n')[0]}`);
    }
    if (clickFailed) await page.evaluate(SCROLL_OPEN_CONVERSATION_TO_BOTTOM).catch(() => 0);
    await page.waitForTimeout(800);
    if (await pill.isVisible().catch(() => false)) {
      await page.evaluate(SCROLL_OPEN_CONVERSATION_TO_BOTTOM).catch(() => 0);
    }
  }
  if (!seen) {
    newMessageRecovery.delete(page);
    return false;
  }
  const stillVisible = await anyVisible(page.getByText(NEW_MESSAGES_PILL));
  if (!stillVisible) {
    newMessageRecovery.delete(page);
    return true;
  }
  const now = Date.now();
  const recovery = newMessageRecovery.get(page) ?? { since: now, lastReload: 0 };
  newMessageRecovery.set(page, recovery);
  if (now - recovery.since >= 10_000 && now - recovery.lastReload >= 60_000) {
    recovery.lastReload = now;
    console.warn('[e2e] 「新消息」 stayed visible after clicking and DOM scrolling; reloading the open view once');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch((error: Error) => {
      console.warn(`[e2e] Controlled new-message reload failed: ${error.message.split('\n')[0]}`);
    });
  }
  return true;
}

/** Occurrences of `text` in the rendered page text, including off-screen parts. */
/**
 * Text nodes on the page that hold `marker` outside the prompt asking for it.
 * The prompt quotes the same ACK inside its instruction (「请立刻调用 botmux
 * send …」), and the chat list previews it; the reply bubble only carries the
 * marker, possibly after an @mention in its own element.
 */
export async function replyMarkerCount(page: Page, marker: string): Promise<number> {
  return page.evaluate((wanted) => {
    let count = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = (walker.currentNode as Text).data;
      if (text.includes(wanted) && !text.includes('请立刻调用') && !text.includes('请在最终回复中')) count += 1;
    }
    return count;
  }, marker);
}

/** Wait until the bot's reply carrying `marker` is on the page (replyMarkerCount). */
export async function waitForReplyMarker(page: Page, marker: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await replyMarkerCount(page, marker).catch(() => 0)) > 0) return;
    await scrollConversation(page);
    await page.waitForTimeout(3_000);
  }
  throw new Error(`No reply carrying "${marker}" outside the prompt appeared within ${timeoutMs}ms`);
}

export async function pageTextCount(page: Page, text: string): Promise<number> {
  return (await page.locator('body').innerText()).split(text).length - 1;
}

/**
 * Click the 「直接开启会话」 button of the repo card that follows `anchor` (the
 * probe's tag). Only the button label counts — the bot's status message
 * 「▶️ 已直接开启会话（工作目录：.）」 also contains the words, and CI "clicked"
 * that while the topic's real card kept waiting for repo selection. Among
 * visible buttons, the nearest one below the visible anchor wins, so an
 * earlier conversation's card is never restarted.
 */
export const DIRECT_START_LABEL = /^\s*(▶️\s*)?直接开启会话\s*$/;

export async function clickDirectStartAfter(page: Page, anchor: string): Promise<boolean> {
  try {
    const anchors = page.getByText(anchor, { exact: false });
    const anchorBoxes = [];
    for (let i = 0; i < (await anchors.count()); i++) {
      const box = await anchors.nth(i).boundingBox().catch(() => null);
      if (box && box.width > 0) anchorBoxes.push(box);
    }
    if (anchorBoxes.length === 0) return false;
    const buttons = page.getByText(DIRECT_START_LABEL);
    const candidates: { index: number; distance: number }[] = [];
    for (let i = 0; i < (await buttons.count()); i++) {
      const box = await buttons.nth(i).boundingBox().catch(() => null);
      if (!box || box.width === 0) continue;
      let nearest = Infinity;
      for (const anchorBox of anchorBoxes) {
        const distance = box.y - anchorBox.y;
        // Below this anchor, in the same column (topic panel vs chat).
        const sameColumn = box.x + box.width > anchorBox.x && box.x < anchorBox.x + anchorBox.width + 400;
        if (distance > 0 && sameColumn) nearest = Math.min(nearest, distance);
      }
      if (nearest < Infinity) candidates.push({ index: i, distance: nearest });
    }
    // Nearest first, but a hidden copy (group topic views keep cached ones)
    // must not block the visible card: CI never clicked the real button.
    candidates.sort((a, b) => a.distance - b.distance);
    for (const { index } of candidates) {
      const button = buttons.nth(index);
      if (!(await button.isVisible().catch(() => false))) continue;
      try {
        await button.scrollIntoViewIfNeeded({ timeout: 3_000 });
        await button.click({ timeout: 3_000 });
        return true;
      } catch {
        // Try the next candidate.
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Wait until `line` occurs at least `min` times in the page (a recall line
 * exists only in the reply: `min` 1; an ACK marker also sits in its prompt:
 * `min` 2). On the way, clicks the repo card the bot may post first — both
 * Claude and Codex do when the session has no pinned working directory.
 */
/**
 * Why the watched view looks stale, or '' when it does not: a 「新消息」 pill
 * that stays up, the probe itself missing from the page, or — once, before any
 * re-open — nothing at all after 100s: no reply and no repo card to click.
 * CI saw a group view keep the probe on screen while the bot's repo card and
 * reply, both sent within seconds, never rendered.
 */
export function staleViewReason(state: {
  now: number;
  started: number;
  pillSince: number | null;
  anchorGoneSince: number | null;
  cardVisible: boolean;
  reopened: number;
  anchor: string;
}): string {
  if (state.pillSince !== null && state.now - state.pillSince > 25_000) return '「新消息」 pill stayed up';
  if (state.anchorGoneSince !== null && state.now - state.anchorGoneSince > 45_000) {
    return `"${state.anchor}" is not on the page`;
  }
  if (state.reopened === 0 && !state.cardVisible && state.now - state.started > 100_000) {
    return 'no reply or repo card after 100s';
  }
  return '';
}

export async function waitForReplyLine(
  page: Page,
  line: string,
  opts?: {
    min?: number;
    timeoutMs?: number;
    anchor?: string;
    agent?: PlaywrightAgent;
    /**
     * Re-open the view being watched, when it stopped updating: a 「新消息」
     * pill stays up after being clicked, or the probe itself is not on the
     * page. CI saw a group view stuck on 「正在加载…」 below an older message
     * for four minutes while the bot's reply sat in the chat-list preview; a
     * view opened after the reply arrived renders it.
     */
    reopen?: () => Promise<void>;
  },
): Promise<void> {
  const min = opts?.min ?? 1;
  const timeoutMs = opts?.timeoutMs ?? 240_000;
  // `ACK-<tag> …` → the probe's tag, which its prompt contains. Other reply
  // shapes pass the prompt text the repo card follows.
  const anchor = opts?.anchor ?? line.split(/\s+/)[0].replace(/^ACK-/, '');
  const started = Date.now();
  const deadline = started + timeoutMs;
  let clicks = 0;
  let lastClick = 0;
  let visionClicked = false;
  let pillSince: number | null = null;
  let anchorGoneSince: number | null = null;
  let reopened = 0;
  let count = 0;
  while (Date.now() < deadline) {
    count = await pageTextCount(page, line);
    if (count >= min) return;
    const pillUp = await anyVisible(page.getByText(NEW_MESSAGES_PILL));
    pillSince = pillUp ? pillSince ?? Date.now() : null;
    const anchorShown = (await pageTextCount(page, anchor)) > 0;
    anchorGoneSince = anchorShown ? null : anchorGoneSince ?? Date.now();
    const stale = staleViewReason({
      now: Date.now(),
      started,
      pillSince,
      anchorGoneSince,
      cardVisible: await anyVisible(page.getByText(DIRECT_START_LABEL)),
      reopened,
      anchor,
    });
    if (stale && opts?.reopen && reopened < 2) {
      reopened += 1;
      pillSince = null;
      anchorGoneSince = null;
      console.warn(`[e2e] ${stale}; re-opening the view (${reopened}/2)`);
      try {
        await opts.reopen();
      } catch (error) {
        console.warn(`[e2e] Re-opening the view failed: ${(error as Error).message.split('\n')[0]}`);
        // navigateToMessenger closes a poisoned context. Continuing the loop
        // would replace its actionable navigation error with Target closed.
        if (page.isClosed?.()) throw error;
      }
      continue;
    }
    // Last resort when a visible repo card still waits after the DOM tries.
    if (
      opts?.agent &&
      !visionClicked &&
      Date.now() - started > 45_000 &&
      (await anyVisible(page.getByText(DIRECT_START_LABEL)))
    ) {
      visionClicked = true;
      const visionAbort = new AbortController();
      const visionTimer = setTimeout(() => {
        visionAbort.abort(new Error('Vision click reached the shared reply deadline'));
      }, Math.max(0, deadline - Date.now()));
      try {
        await opts.agent.aiAct(
          '点击当前打开的话题（或会话）里「项目仓库管理」卡片上的"▶️ 直接开启会话"按钮；只点这一张卡片上的按钮',
          { abortSignal: visionAbort.signal },
        );
        clicks += 1;
        lastClick = Date.now();
      } catch (error) {
        // The DOM loop keeps trying. Midscene's planning fallback otherwise has
        // no deadline of its own and can outlive this wait by several minutes.
        console.warn(`[e2e] Vision click on 直接开启会话 failed: ${(error as Error).message.split('\n')[0]}`);
      } finally {
        clearTimeout(visionTimer);
      }
    }
    // A click that did not register leaves the button in place; a started
    // session replaces it, so the exact-label match finds nothing more.
    if (clicks < 3 && Date.now() - lastClick > 20_000 && (await clickDirectStartAfter(page, anchor))) {
      clicks += 1;
      lastClick = Date.now();
    }
    await scrollConversation(page);
    await page.waitForTimeout(3_000);
  }
  const diagnosis = await repoCardDiagnosis(page, anchor);
  const message =
    `Reply "${line}" appeared ${count} time(s) within ${timeoutMs}ms, expected ${min}` +
    ` (clicked 直接开启会话 ${clicks}×; re-opened ${reopened}×; ${diagnosis})`;
  if (opts?.agent) await recordFailureState(opts.agent, page, anchor, message);
  throw new Error(message);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The bot's answer to `command` in the page text `text`: text matching
 * `pattern` that appears after the last echo of `command` (the user's bubble,
 * or the quote in the bot's reply). DOM order instead of counts, because older
 * messages drop out of Feishu's partial rendering.
 */
export function replyAfterCommand(text: string, command: string, pattern: RegExp): RegExpMatchArray | null {
  const echo = new RegExp(`${escapeRegExp(command.trim())}[ \\t]*\\n`, 'g');
  const last = [...text.matchAll(echo)].at(-1);
  if (!last) return null;
  return text.slice(last.index! + last[0].length).match(pattern);
}

/**
 * Playwright errors that mean the page/context/browser the wait loop reads
 * from is gone. A reopen() whose navigation closed the lane context fails with
 * one of these; swallowing it and continuing only makes the next read throw
 * the same "Target ... has been closed", masking the original navigation cause.
 */
export function isClosedTargetError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Target page, context or browser has been closed|Target closed|Browser (?:has been )?closed|Page (?:has been )?closed|page crashed|context or browser has been closed/i.test(message);
}

/** What awaitCommandReply needs from the page; injected so it can be tested. */
export interface CommandReplyDeps {
  /** The rendered page text. */
  read: () => Promise<string>;
  /** Scroll toward the newest messages and click 「N 条新消息」. */
  nudge: () => Promise<void>;
  /** Load Messenger afresh and open the chat again. Without it the view is never reopened. */
  reopen?: () => Promise<void>;
  /** Whether the underlying page/context is already gone; lets a failed reopen stop immediately. */
  isPageClosed?: () => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}

/**
 * Wait for the answer to an already sent `command` (replyAfterCommand). With
 * `reopen`, a view that shows nothing by half time is opened again once. If
 * that successful reload leaves less than the hydration window of the original
 * budget, the reopened view gets a bounded window from reload completion; a
 * quick reload already has enough time in the main loop, and a failed reload
 * keeps the original deadline and one final nudge/read. CI saw a mode restore
 * fail while the bot had answered within a second because the view had stopped
 * rendering new messages — the answers were all there after a reload. The
 * default matcher is replyAfterCommand; exact-id waits can inject a matcher
 * without forking the reopen, hydration and closed-page protections.
 */
export async function awaitCommandReply(
  deps: CommandReplyDeps,
  command: string,
  pattern: RegExp,
  timeoutMs: number,
  matchReply: (text: string) => RegExpMatchArray | null =
    (text) => replyAfterCommand(text, command, pattern),
): Promise<RegExpMatchArray | null> {
  const started = deps.now();
  const deadline = started + timeoutMs;
  const hydrationGraceMs = Math.min(15_000, timeoutMs);
  let reopened = false;
  let reopenCompletedAt: number | null = null;
  while (deps.now() < deadline) {
    const match = matchReply(await deps.read());
    if (match) return match;
    if (deps.reopen && !reopened && deps.now() - started > timeoutMs / 2) {
      reopened = true;
      deps.log(`No reply to "${command}" yet; re-opening the view`);
      try {
        await deps.reopen();
        reopenCompletedAt = deps.now();
      } catch (error) {
        deps.log(`Re-opening the view failed: ${(error as Error).message.split('\n')[0]}`);
        // reopen() -> navigateToMessenger() may have destroyed the whole lane
        // context. Continuing would only make the next read fail with a
        // confusing closed-target error (or return stale text and yield null),
        // masking the navigation root cause. A discarded-context navigation error
        // is definitive even if page.isClosed() has not flipped yet (the bounded
        // close may still be racing), so surface it immediately.
        if (
          deps.isPageClosed?.()
          || isClosedTargetError(error)
          || (error instanceof MessengerNavigationError && error.contextDiscarded)
        ) {
          throw error;
        }
      }
      continue;
    }
    await deps.nudge();
    await deps.sleep(2_000);
  }
  if (!reopened) return null;
  // The reopen may have consumed the whole budget; check the closed state
  // before the final read so a destroyed context reports the real condition.
  const assertPageOpen = () => {
    if (deps.isPageClosed?.()) {
      throw new Error(`Feishu page or context was closed while waiting for "${command}"`);
    }
  };
  assertPageOpen();
  if (
    reopenCompletedAt === null
    || deadline - reopenCompletedAt > hydrationGraceMs
  ) {
    await deps.nudge();
    const text = await deps.read();
    assertPageOpen();
    return matchReply(text);
  }
  // Reopening only mounts the chat shell; the conversation may hydrate a few
  // seconds later. Keep polling for a short, separate grace period instead of
  // assuming one final read is enough after a late reopen (CI: 90s mode reply
  // missed while the chat-list preview already showed the daemon's answer).
  const graceDeadline = reopenCompletedAt + hydrationGraceMs;
  for (;;) {
    assertPageOpen();
    await deps.nudge();
    assertPageOpen();
    const text = await deps.read();
    // Check before parsing and before either return path: a matching reply read
    // from a page that just closed is stale evidence, not a successful answer.
    assertPageOpen();
    const match = matchReply(text);
    if (match) return match;
    if (deps.now() >= graceDeadline) return null;
    await deps.sleep(2_000);
  }
}

/** Send a command and wait for the bot's answer to it (awaitCommandReply). Returns the match. */
export async function sendAndAwaitReply(
  page: Page,
  send: () => Promise<void>,
  command: string,
  pattern: RegExp,
  timeoutMs = 60_000,
  reopen?: () => Promise<void>,
): Promise<RegExpMatchArray> {
  await send();
  const match = await awaitCommandReply(
    {
      read: () => page.locator('body').innerText(),
      nudge: () => scrollConversation(page),
      reopen,
      isPageClosed: () => page.isClosed(),
      now: () => Date.now(),
      sleep: (ms) => page.waitForTimeout(ms),
      log: (message) => console.warn(`[e2e] ${message}`),
    },
    command,
    pattern,
    timeoutMs,
  );
  if (match) return match;
  throw new Error(`No reply matching ${pattern} after "${command}" within ${timeoutMs}ms`);
}

/**
 * Scroll the newest occurrence of `text` into view and record a screenshot in
 * the Midscene report. For checks already decided by an exact DOM match: the
 * report should show the reply, but a vision assertion on top only adds
 * failures for replies that sit outside the viewport.
 */
export async function recordTextEvidence(
  agent: PlaywrightAgent,
  page: Page,
  text: string,
  title: string,
): Promise<void> {
  try {
    await page.getByText(text, { exact: false }).last().scrollIntoViewIfNeeded({ timeout: 5_000 });
    await page.waitForTimeout(800);
  } catch {
    // Evidence only; the DOM check already passed.
  }
  await agent.recordToReport(title, { content: text });
}

async function anyVisible(locator: ReturnType<Page['getByText']>): Promise<boolean> {
  const count = await locator.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    if (await locator.nth(i).isVisible().catch(() => false)) return true;
  }
  return false;
}

/** The last visible match: hidden cached copies of a chat share the same text. */
async function lastVisible(
  locator: ReturnType<Page['getByText']>,
): Promise<ReturnType<Page['getByText']> | undefined> {
  const count = await locator.count().catch(() => 0);
  for (let i = count - 1; i >= 0; i--) {
    if (await locator.nth(i).isVisible().catch(() => false)) return locator.nth(i);
  }
  return undefined;
}

/** What the page held when a reply never came: tells "no card" from "not clicked". */
async function repoCardDiagnosis(page: Page, anchor: string): Promise<string> {
  const buttons = page.getByText(DIRECT_START_LABEL);
  const total = await buttons.count().catch(() => 0);
  let visible = 0;
  for (let i = 0; i < total; i++) if (await buttons.nth(i).isVisible().catch(() => false)) visible += 1;
  const anchors = await page.getByText(anchor, { exact: false }).count().catch(() => 0);
  const pills = await page.getByText(NEW_MESSAGES_PILL).count().catch(() => 0);
  return `repo card buttons ${visible} visible / ${total} total, anchor matches ${anchors}, new-message pills ${pills}`;
}

/**
 * Screenshot the page at the moment a check fails, named so the report picks
 * it as the case preview — later clean-up steps would otherwise supply it.
 */
export async function recordFailureState(
  agent: PlaywrightAgent,
  page: Page,
  anchor: string,
  detail: string,
): Promise<void> {
  try {
    await page.getByText(anchor, { exact: false }).last().scrollIntoViewIfNeeded({ timeout: 3_000 });
  } catch {
    // Keep whatever is on screen.
  }
  await agent.recordToReport('失败现场', { content: detail }).catch(() => {});
}

/** A `reopen` for waitForReplyLine: reload Messenger and open the topic of `msg` again. */
export function reopenTopic(agent: PlaywrightAgent, page: Page, msg: string): () => Promise<void> {
  return async () => {
    await navigateToMessenger(page);
    await openThreadForMessage(agent, { msgHint: msg, page, timeoutMs: 90_000 });
  };
}

/** Assert no reply carrying `line` appears for `waitMs`. */
export async function expectNoReplyLine(page: Page, line: string, waitMs = 45_000): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if ((await pageTextCount(page, line)) > 0) {
      throw new Error(`Unexpected reply "${line}" appeared`);
    }
    await page.waitForTimeout(3_000);
  }
}

/**
 * Scroll the thread panel to the bottom to reveal the latest replies.
 * Call this before asserting on bot replies in the thread, because
 * the panel doesn't always auto-scroll to show new messages.
 */
export async function scrollThreadToBottom(
  agent: PlaywrightAgent,
): Promise<void> {
  await agent.aiAct(
    '滚动主内容区（页面右侧大块、宽版非窄侧栏）当前正在显示的测试话题到底部，显示最新回复和回复输入框',
  );
}

/**
 * Close the current session by clicking the "❌ 关闭会话" button
 * in the thread panel. Call this in afterAll/afterEach to clean up.
 * Silently ignores failures (session might already be closed).
 */
export async function closeSession(
  agent: PlaywrightAgent,
  page: Page,
): Promise<void> {
  try {
    // Use Playwright for teardown so a slow Midscene locate call cannot hold
    // the whole suite open after the test body has already finished.
    await scrollConversation(page);
    await page.waitForTimeout(500);
    const closeButton = page.getByText('关闭会话').last();
    await closeButton.click({ timeout: 5_000 });
    await page.getByText('会话已关闭').last().waitFor({ timeout: 15_000 });
  } catch {
    // Session already closed or button not visible — ignore
  }
}

/**
 * Send a reply within the currently open thread panel.
 * Used for commands like /close, /schedule, /repo within a thread.
 */
export async function sendThreadReply(
  agent: PlaywrightAgent,
  page: Page,
  message: string,
): Promise<void> {
  // Scroll to bottom first to ensure the reply input is visible
  await scrollThreadToBottom(agent);
  await agent.aiAct(
    `在主内容区正在显示的测试话题最底部的回复输入框中输入 "${message}" 然后按 Enter 发送`,
  );
}

/**
 * Type a reply into the open topic with real key presses. Slash commands go
 * through this instead of `sendThreadReply`: the daemon parses the literal
 * text, so a visual agent that retypes, quotes or translates it would test the
 * wrong input.
 */
export async function typeThreadReply(
  agent: PlaywrightAgent,
  page: Page,
  text: string,
): Promise<void> {
  await scrollThreadToBottom(agent);
  await sendTyped(
    page,
    topicReplyFocus(page, agent),
    text,
    30,
  );
}

/**
 * Generate a unique test message. We tell the bot to emit a unique,
 * timestamped ACK marker via `botmux send`, which guarantees that (a)
 * there IS a standalone text bubble from the model and (b) we can match
 * on an unambiguous string instead of heuristically distinguishing "real
 * reply" from "已收到 system toast".
 *
 * Callers that supply their own natural-language instructions (collab,
 * codex-marker) or expect NO reply (no-mention) should pass
 * `{ plain: true }` to get just the tag.
 */
export function testMessage(label?: string, opts?: { plain?: boolean }): string {
  const ts = Date.now();
  const tag = label ? `e2e-${label}-${ts}` : `e2e-test-${ts}`;
  if (opts?.plain) return tag;
  const marker = `ACK-${tag}`;
  return (
    `${tag} ` +
    `请立刻调用 botmux send 在本话题里回复一行内容："${marker}"（原样复制这一串 ASCII 字符，不要翻译、不要改动、不要加引号或额外文字）。` +
    '做完这一步就结束本轮工作，不要再做别的操作。'
  );
}

/**
 * A follow-up for the same topic that asks the model to repeat the ACK marker
 * of the topic's first message. Only a session that still holds the earlier
 * turn can answer, so the reply proves context continuity. The token lets the
 * mock LLM recognise the request; a real model follows the instruction text.
 */
export function followUpMessage(label: string): string {
  const tag = `e2e-${label}-${Date.now()}`;
  const marker = `ACK-${tag}`;
  return (
    `${tag} ${RECALL_FIRST_MARKER_TOKEN} ` +
    `请立刻调用 botmux send 在本话题里回复一行内容："${marker} RECALL <本话题第一条消息要求你回复的那串 ACK- 开头的标记>"` +
    '（尖括号部分替换成那串标记原文，其余原样保留，不要加引号或额外文字）。做完这一步就结束本轮工作。'
  );
}

/** The reply line `followUpMessage()` expects after `firstMsg` opened the topic. */
export function expectedRecallMarker(followUp: string, firstMsg: string): string {
  return `${expectedReplyMarker(followUp)} RECALL ${expectedReplyMarker(firstMsg)}`;
}

/** The bare `e2e-<label>-<ts>` tag portion of a `testMessage()` value — useful for UI/locator matching. */
export function messageTag(msg: string): string {
  const m = msg.match(/^(e2e-[^\s]+)/);
  return m ? m[1] : msg;
}

/**
 * The unique ACK string the bot is instructed to emit in reply to
 * `testMessage(label)`. Pass this as `marker` to `waitForModelTextReply`
 * so the gate matches an unambiguous, timestamped string instead of
 * heuristically classifying natural-language text.
 */
export function expectedReplyMarker(msg: string): string {
  return `ACK-${messageTag(msg)}`;
}
