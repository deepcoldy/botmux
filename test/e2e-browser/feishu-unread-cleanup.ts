/**
 * Pre-flight unread cleanup for the Feishu live Midscene tenant.
 *
 * The shared test account accumulates thousands of unread messages/topics.
 * With a giant unread backlog the Messenger web app renders skeleton rows and
 * keeps the main pane on "Loading..." for minutes, which makes
 * `navigateToMessenger` fail and cascades into every lane case (run
 * 50034833484: chat list did not load after 2 attempts). Before each E2E run we
 * dismiss the backlog through the web UI's own right-click
 * 「清除未读 / Dismiss Unreads」 action — pure Playwright DOM interaction, no
 * Midscene vision model and zero model quota.
 *
 * The whole step is bounded, idempotent and fail-soft: `runFeishuUnreadCleanup`
 * never throws, and a selector drift / login expiry only logs a warning so the
 * main suite still starts.
 */
import { chromium, type Page } from 'playwright';
import { existsSync } from 'node:fs';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
export const UNREAD_STORAGE_STATE_PATH = path.join(PROJECT_ROOT, 'storageState.json');

/** Overall budget for the whole cleanup step. */
export const DEFAULT_CLEANUP_TIMEOUT_MS = 180_000;
/** Per-element / per-menu wait inside the cleanup. */
export const DEFAULT_ACTION_TIMEOUT_MS = 8_000;
/** Verification rounds (each round covers Messages + Topics scopes). */
export const DEFAULT_MAX_ROUNDS = 3;

export type UnreadScopeId = 'messages' | 'topics';

export interface UnreadScope {
  id: UnreadScopeId;
  /** Labels for the scope filter tab itself (zh + en). */
  labels: string[];
  /** Labels for the unread filter entry within the scope. */
  unreadLabels: string[];
}

/**
 * The two unread surfaces the task calls out. The saved account can render
 * Chinese or English, so every label is matched bilingually.
 */
export const UNREAD_SCOPES: readonly UnreadScope[] = [
  {
    id: 'messages',
    labels: ['消息', 'Messages', 'All messages', 'Chats'],
    unreadLabels: ['未读', 'Unread', 'Unreads'],
  },
  {
    id: 'topics',
    labels: ['话题', '话题群', 'Topics', 'Topic chats', 'Topic'],
    unreadLabels: ['未读话题', '话题未读', 'Unread topics', 'Unread'],
  },
];

/** Context-menu action that clears the backlog. Ordered by specificity. */
export const DISMISS_UNREAD_LABELS: readonly string[] = [
  '清除未读',
  '清空未读',
  '清除所有未读',
  'Dismiss unreads',
  'Dismiss all unreads',
  'Clear unread',
  'Clear all unread',
  'Mark all as read',
  'Mark all read',
  '全部已读',
  '全部标记已读',
  '标记全部已读',
];

/** Confirmation dialog buttons (zh + en). */
export const CONFIRM_LABELS: readonly string[] = [
  '确定',
  '确认',
  '清除',
  '清空',
  'Dismiss',
  'Confirm',
  'OK',
  'Clear',
  'Mark all read',
];

export interface UnreadBadgeSnapshot {
  /** Every numeric badge value observed, e.g. [3, 12, 99]. */
  badges: number[];
  /** Sum of observed badge numbers (best-effort observability). */
  total: number;
  /** Whether an 「未读 / Unread」 control is present. */
  unreadControlVisible: boolean;
}

export interface ScopeDismissResult {
  scope: UnreadScopeId;
  dismissed: boolean;
  /** The exact menu label that was clicked, when the action ran. */
  menuLabel?: string;
  /** Whether the confirmation dialog was accepted. */
  confirmed?: boolean;
  /** Human-readable reason when nothing was dismissed. */
  reason?: string;
}

export interface UnreadCleanupReport {
  ran: boolean;
  skipped?: string;
  before: UnreadBadgeSnapshot;
  after: UnreadBadgeSnapshot;
  scopes: ScopeDismissResult[];
  rounds: number;
  durationMs: number;
  warnings: string[];
}

const EMPTY_SNAPSHOT: UnreadBadgeSnapshot = { badges: [], total: 0, unreadControlVisible: false };

/**
 * Derive the Messenger home URL from FEISHU_TEST_GROUP_URL, mirroring
 * helpers.getMessengerUrl without importing the heavy Midscene helper module.
 */
export function messengerUrlFromGroupUrl(groupUrl: string | undefined): string | null {
  if (!groupUrl) return null;
  try {
    const url = new URL(groupUrl);
    return `${url.origin}/next/messenger`;
  } catch {
    return null;
  }
}

/** Normalize a label for comparison: collapse whitespace, trim, lowercase. */
export function normalizeLabel(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** True when `text` equals or contains one of the candidate labels. */
export function labelMatchesAny(text: string | null | undefined, labels: readonly string[]): boolean {
  const normalized = normalizeLabel(text);
  if (!normalized) return false;
  return labels.some((label) => {
    const candidate = normalizeLabel(label);
    return normalized === candidate || normalized.includes(candidate);
  });
}

/**
 * Pick the dismiss menu item from the visible menu labels. Exact matches win
 * over substring matches, and the first label in {@link DISMISS_UNREAD_LABELS}
 * order wins ties (most specific action first).
 */
export function pickDismissLabel(menuTexts: readonly string[]): string | null {
  let best: { label: string; exact: boolean; order: number } | null = null;
  menuTexts.forEach((raw, index) => {
    const text = normalizeLabel(raw);
    if (!text) return;
    for (let order = 0; order < DISMISS_UNREAD_LABELS.length; order += 1) {
      const candidate = normalizeLabel(DISMISS_UNREAD_LABELS[order]);
      const exact = text === candidate;
      if (exact || text.includes(candidate)) {
        const rank = { label: raw.trim(), exact, order };
        if (!best
          || (rank.exact && !best.exact)
          || (rank.exact === best.exact && rank.order < best.order)) {
          best = rank;
        }
        break;
      }
    }
    void index;
  });
  return best ? (best as { label: string }).label : null;
}

/** Pick the confirmation button label from dialog button texts. */
export function pickConfirmLabel(buttonTexts: readonly string[]): string | null {
  const normalizedButtons = buttonTexts.map(normalizeLabel).filter(Boolean);
  for (const wanted of CONFIRM_LABELS) {
    const candidate = normalizeLabel(wanted);
    // Prefer an exact button match; a substring match is the fallback for
    // buttons like 「确定清除」 / "Dismiss all".
    const exact = normalizedButtons.find((text) => text === candidate);
    if (exact) return wanted;
  }
  for (const wanted of CONFIRM_LABELS) {
    const candidate = normalizeLabel(wanted);
    if (normalizedButtons.some((text) => text.includes(candidate))) return wanted;
  }
  return null;
}

/**
 * Parse a badge count. Feishu renders overflow as `99+` and large counts with
 * thousands separators (`2,500`). Returns null for non-count text.
 */
export function parseBadgeCount(text: string | null | undefined): number | null {
  if (text === null || text === undefined) return null;
  const trimmed = text.replace(/\s+/g, '').replace(/[＋+]$/, '');
  if (!/^\d{1,9}(?:,\d{3})*$/.test(trimmed) && !/^\d{1,9}$/.test(trimmed)) return null;
  const value = Number(trimmed.replace(/,/g, ''));
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Sum badge numbers, ignoring unparseable entries. */
export function sumBadgeCounts(badges: readonly (number | null)[]): number {
  return badges.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

/**
 * The in-page badge collector. Self-contained and serialized into the page;
 * uses structural/class hints that survive Feishu class renames. It must not
 * call module helpers: Playwright only serializes this function's own source.
 */
export function collectUnreadBadgesInPage(): UnreadBadgeSnapshot {
  // NOTE: keep this function free of named nested functions — tsx keepNames
  // injects __name(...) into them and Playwright serializes only this source
  // into the browser, where __name is undefined. Inline the parse below.
  const viewportWidth = document.documentElement?.clientWidth || 1920;
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(
    '[class*="badge" i],[class*="unread" i],[class*="count" i],[aria-label*="未读"],[aria-label*="unread" i]',
  ));
  const badges: number[] = [];
  let unreadControlVisible = false;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const aria = el.getAttribute('aria-label') ?? '';
    if (/未读|unread/i.test(aria)) unreadControlVisible = true;
    // A badge is a small chip; ignore wide containers that merely carry the
    // class hint and hold the whole list.
    if (rect.width > 80 || rect.height > 40) {
      if (/未读|unread/i.test(el.textContent ?? '')) unreadControlVisible = true;
      continue;
    }
    const trimmed = (el.textContent ?? '').replace(/\s+/g, '').replace(/[＋+]$/, '');
    if (/^\d{1,9}(?:,\d{3})*$/.test(trimmed)) {
      const value = Number(trimmed.replace(/,/g, ''));
      if (Number.isSafeInteger(value) && value >= 0) badges.push(value);
    }
  }
  // Also catch bare numeric chips in the left column even without class hints.
  const leftChips = Array.from(document.querySelectorAll<HTMLElement>('body *'));
  for (const el of leftChips) {
    const rect = el.getBoundingClientRect();
    if (rect.left >= viewportWidth * 0.32 || rect.width <= 0 || rect.height <= 0) continue;
    if (rect.width > 48 || rect.height > 28) continue;
    if (el.children.length > 0) continue;
    const trimmed = (el.textContent ?? '').replace(/\s+/g, '').replace(/[＋+]$/, '');
    if (/^\d{1,9}(?:,\d{3})*$/.test(trimmed)) {
      const value = Number(trimmed.replace(/,/g, ''));
      if (Number.isSafeInteger(value) && value > 0) badges.push(value);
    }
  }
  const total = badges.reduce<number>((sum, value) => sum + value, 0);
  return { badges, total, unreadControlVisible };
}

/**
 * UI driver seam. The real Playwright driver is {@link PlaywrightUnreadDriver};
 * unit tests supply a fake to exercise the round/scope state machine.
 */
export interface UnreadUiDriver {
  snapshot(): Promise<UnreadBadgeSnapshot>;
  dismissScope(scope: UnreadScope): Promise<ScopeDismissResult>;
  /** Load one more page of the unread list when pagination exists. */
  loadMoreIfNeeded(): Promise<boolean>;
  settle(ms: number): Promise<void>;
}

export interface RunCleanupOptions {
  maxRounds?: number;
  scopes?: readonly UnreadScope[];
  now?: () => number;
  warnings?: string[];
}

/**
 * Run the bounded scope/round state machine against a driver. Never throws:
 * per-scope failures become {@link ScopeDismissResult}s and warnings.
 */
export async function runUnreadCleanup(
  driver: UnreadUiDriver,
  options: RunCleanupOptions = {},
): Promise<Omit<UnreadCleanupReport, 'ran' | 'skipped' | 'durationMs'>> {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const scopes = options.scopes ?? UNREAD_SCOPES;
  const warnings = options.warnings ?? [];
  const before = await driver.snapshot().catch((error: unknown) => {
    warnings.push(`before snapshot failed: ${(error as Error).message.split('\n')[0]}`);
    return EMPTY_SNAPSHOT;
  });
  const scopeResults: ScopeDismissResult[] = [];
  let rounds = 0;
  let previousTotal = before.total;

  for (let round = 1; round <= maxRounds; round += 1) {
    rounds = round;
    for (const scope of scopes) {
      try {
        const result = await driver.dismissScope(scope);
        scopeResults.push(result);
        if (!result.dismissed && result.reason) warnings.push(`${scope.id}: ${result.reason}`);
      } catch (error) {
        const reason = (error as Error).message.split('\n')[0];
        warnings.push(`${scope.id}: dismiss threw: ${reason}`);
        scopeResults.push({ scope: scope.id, dismissed: false, reason });
      }
      await driver.settle(600).catch(() => {});
    }
    await driver.settle(1_200).catch(() => {});
    const snapshot = await driver.snapshot().catch((error: unknown) => {
      warnings.push(`round ${round} snapshot failed: ${(error as Error).message.split('\n')[0]}`);
      return EMPTY_SNAPSHOT;
    });
    if (snapshot.total === 0) break;
    // If the backlog did not shrink at all this round, another identical pass
    // cannot help; pagination/load-more is the only remaining lever.
    if (snapshot.total >= previousTotal) {
      const loadedMore = await driver.loadMoreIfNeeded().catch(() => false);
      if (!loadedMore) break;
    }
    previousTotal = snapshot.total;
  }

  const after = await driver.snapshot().catch((error: unknown) => {
    warnings.push(`after snapshot failed: ${(error as Error).message.split('\n')[0]}`);
    return EMPTY_SNAPSHOT;
  });
  return { before, after, scopes: scopeResults, rounds, warnings };
}

/** Visible element candidates for a set of labels, used by the Playwright driver. */
interface LabelCandidate {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Pick the best right-click target from in-page label candidates: the deepest
 * small control in the left filter column. Pure so selection rules are tested.
 */
export function pickRightClickTarget(candidates: readonly LabelCandidate[]): LabelCandidate | null {
  const usable = candidates.filter((c) => c.width > 0 && c.height > 0 && c.width <= 400 && c.height <= 80);
  if (usable.length === 0) return null;
  // Prefer the smallest (most specific) element, then the one highest/leftmost
  // in the filter column.
  return [...usable].sort((a, b) => (a.width * a.height - b.width * b.height) || (a.top - b.top))[0];
}

/**
 * Real Playwright driver for the Feishu Messenger page. All interactions are
 * best-effort with explicit timeouts; the surrounding state machine is
 * fail-soft.
 */
export class PlaywrightUnreadDriver implements UnreadUiDriver {
  constructor(
    private readonly page: Page,
    private readonly actionTimeoutMs: number = DEFAULT_ACTION_TIMEOUT_MS,
  ) {}

  async snapshot(): Promise<UnreadBadgeSnapshot> {
    return this.page.evaluate(collectUnreadBadgesInPage).catch(() => EMPTY_SNAPSHOT);
  }

  async dismissScope(scope: UnreadScope): Promise<ScopeDismissResult> {
    // Try the unread filter first (most specific), then the scope tab itself.
    const targetLabelSets = [scope.unreadLabels, scope.labels];
    let target: LabelCandidate | null = null;
    let targetLabel = '';
    for (const labels of targetLabelSets) {
      const candidate = await this.findCandidate(labels);
      if (candidate) {
        target = candidate;
        targetLabel = candidate.text;
        break;
      }
    }
    if (!target) {
      return { scope: scope.id, dismissed: false, reason: `no ${scope.id} unread/filter target found` };
    }

    // Right-click opens Feishu's context menu.
    await this.page.mouse.click(
      target.left + target.width / 2,
      target.top + target.height / 2,
      { button: 'right' },
    ).catch((error: Error) => ({ error }));

    // The menu animates in; poll for the dismiss entry instead of one shot.
    let menuText: string[] = [];
    let dismissLabel: string | null = null;
    const menuDeadline = Date.now() + Math.max(this.actionTimeoutMs, 6_000);
    while (Date.now() < menuDeadline) {
      menuText = await this.collectVisibleMenuText();
      dismissLabel = pickDismissLabel(menuText);
      if (dismissLabel) break;
      await this.page.waitForTimeout(400);
    }
    if (!dismissLabel) {
      await this.page.keyboard.press('Escape').catch(() => {});
      return {
        scope: scope.id,
        dismissed: false,
        reason: `no dismiss menu item for target "${targetLabel}" (menu: ${menuText.slice(0, 6).join('|')})`,
      };
    }

    const item = this.page.getByText(dismissLabel, { exact: false }).first();
    await item.click({ timeout: this.actionTimeoutMs }).catch((error: Error) => {
      throw new Error(`click dismiss "${dismissLabel}" failed: ${error.message.split('\n')[0]}`);
    });
    await this.page.waitForTimeout(500);

    const confirmed = await this.confirmDialog();
    return { scope: scope.id, dismissed: true, menuLabel: dismissLabel, confirmed };
  }

  async confirmDialog(): Promise<boolean> {
    // The confirmation modal can appear a beat after the menu click.
    let label: string | null = null;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      label = pickConfirmLabel(await this.collectVisibleButtonTexts());
      if (label) break;
      await this.page.waitForTimeout(300);
    }
    if (!label) return false;
    const button = this.page.getByRole('button', { name: new RegExp(escapeRegExp(label), 'i') }).first();
    await button.click({ timeout: this.actionTimeoutMs }).catch(async () => {
      // Some dialogs render a non-ARIA button; fall back to text match.
      await this.page.getByText(label!, { exact: false }).first().click({ timeout: this.actionTimeoutMs }).catch(() => {});
    });
    await this.page.waitForTimeout(400);
    return true;
  }

  async loadMoreIfNeeded(): Promise<boolean> {
    // The dismiss action is account-wide, so pagination normally needs no
    // paging; still scroll the unread list once if a "more" control exists.
    const more = this.page.getByText(/加载更多|查看更多|Load more|Show more/i).first();
    if (await more.isVisible({ timeout: 1_000 }).catch(() => false)) {
      await more.click({ timeout: this.actionTimeoutMs }).catch(() => {});
      await this.page.waitForTimeout(800);
      return true;
    }
    return false;
  }

  async settle(ms: number): Promise<void> {
    await this.page.waitForTimeout(ms);
  }

  private async findCandidate(labels: readonly string[]): Promise<LabelCandidate | null> {
    const candidates = await this.page.evaluate((wanted: string[]) => {
      // No named nested functions here either (tsx keepNames/__name).
      const wantedNorm = wanted.map((w) => (w ?? '').replace(/\s+/g, ' ').trim().toLowerCase());
      const out: Array<{ text: string; left: number; top: number; width: number; height: number }> = [];
      const all = Array.from(document.querySelectorAll<HTMLElement>('body *'));
      for (const el of all) {
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 40) continue;
        const lower = text.toLowerCase();
        let matched = false;
        for (const w of wantedNorm) {
          if (lower === w || lower.includes(w)) { matched = true; break; }
        }
        if (!matched) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        out.push({ text, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
      }
      return out;
    }, [...labels]);
    return pickRightClickTarget(candidates);
  }

  private async collectVisibleMenuText(): Promise<string[]> {
    return this.page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll<HTMLElement>(
        '[role="menu"] [role="menuitem"],[class*="menu" i] [class*="item" i],[class*="dropdown" i] *',
      ));
      const texts: string[] = [];
      for (const el of nodes) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const text = (el.innerText || el.textContent || '').trim();
        if (text && text.length <= 40) texts.push(text);
      }
      return [...new Set(texts)];
    }).catch(() => [] as string[]);
  }

  private async collectVisibleButtonTexts(): Promise<string[]> {
    return this.page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>('button,[role="button"]'));
      return buttons
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .map((el) => (el.innerText || el.textContent || '').trim())
        .filter((text) => text && text.length <= 30);
    }).catch(() => [] as string[]);
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface FeishuUnreadCleanupOptions {
  /** Override the messenger URL (defaults to FEISHU_TEST_GROUP_URL). */
  messengerUrl?: string;
  /** Override storage state path. */
  storageStatePath?: string;
  /** Overall bounded timeout. */
  timeoutMs?: number;
  /** Inject a browser launcher (tests). */
  launch?: typeof chromium.launch;
}

/**
 * Launch a lightweight browser, run the cleanup and always close the browser.
 * Throws only when the browser/session itself cannot start; the high-level
 * {@link runFeishuUnreadCleanup} turns that into a fail-soft report.
 */
export async function cleanupFeishuUnreads(
  options: FeishuUnreadCleanupOptions = {},
): Promise<UnreadCleanupReport> {
  const startedAt = Date.now();
  const messengerUrl = options.messengerUrl ?? messengerUrlFromGroupUrl(process.env.FEISHU_TEST_GROUP_URL) ?? undefined;
  const storageStatePath = options.storageStatePath ?? UNREAD_STORAGE_STATE_PATH;
  const timeoutMs = options.timeoutMs
    ?? (Number(process.env.FEISHU_UNREAD_CLEANUP_TIMEOUT_MS) || DEFAULT_CLEANUP_TIMEOUT_MS);
  const warnings: string[] = [];
  if (!messengerUrl) {
    return {
      ran: false,
      skipped: 'FEISHU_TEST_GROUP_URL is not set',
      before: EMPTY_SNAPSHOT,
      after: EMPTY_SNAPSHOT,
      scopes: [],
      rounds: 0,
      durationMs: Date.now() - startedAt,
      warnings,
    };
  }
  if (!existsSync(storageStatePath)) {
    return {
      ran: false,
      skipped: `storage state not found: ${storageStatePath}`,
      before: EMPTY_SNAPSHOT,
      after: EMPTY_SNAPSHOT,
      scopes: [],
      rounds: 0,
      durationMs: Date.now() - startedAt,
      warnings,
    };
  }

  const launch = options.launch ?? chromium.launch;
  const browser = await launch.call(chromium, { headless: true });
  let page: Page | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const context = await browser.newContext({
      storageState: storageStatePath,
      viewport: { width: 1920, height: 1080 },
      locale: 'zh-CN',
    });
    page = await context.newPage();
    page.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS);

    await page.goto(messengerUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((error: Error) => {
      warnings.push(`messenger goto failed: ${error.message.split('\n')[0]}`);
    });
    // Give the shell a bounded window to boot; the driver tolerates a slow
    // shell because its snapshots/right-click simply find no target.
    await page.waitForFunction(
      () => /messenger|飞书|lark/i.test(`${document.title}\n${document.body?.innerText ?? ''}`),
      undefined,
      { timeout: 30_000, polling: 1_000 },
    ).catch(() => warnings.push('messenger shell did not become ready within 30s'));

    const driver = new PlaywrightUnreadDriver(page);
    const result = await Promise.race([
      runUnreadCleanup(driver, { warnings }),
      new Promise<never>((_, reject) => {
        overallTimer = setTimeout(() => reject(new Error(`unread cleanup exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return {
      ran: true,
      ...result,
      durationMs: Date.now() - startedAt,
      warnings,
    };
  } finally {
    if (overallTimer) clearTimeout(overallTimer);
    await page?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

/**
 * Fail-soft entry point used by scripts/run-e2e.ts. Never throws: cleanup is a
 * best-effort preflight and must not block the Midscene suite.
 */
export async function runFeishuUnreadCleanup(
  options: FeishuUnreadCleanupOptions = {},
): Promise<UnreadCleanupReport> {
  try {
    const report = await cleanupFeishuUnreads(options);
    if (!report.ran) {
      console.warn(`[unread-cleanup] skipped: ${report.skipped}`);
      return report;
    }
    const beforeTotal = report.before.total;
    const afterTotal = report.after.total;
    console.log(
      `[unread-cleanup] before: ${beforeTotal} unread badge count `
      + `(badges=${report.before.badges.slice(0, 12).join(',') || 'none'}) → `
      + `after: ${afterTotal} (rounds=${report.rounds}, ${report.durationMs}ms)`,
    );
    for (const scope of report.scopes) {
      if (scope.dismissed) {
        console.log(
          `[unread-cleanup] ${scope.scope}: dismissed via "${scope.menuLabel}"`
          + `${scope.confirmed === false ? ' (no confirm dialog)' : scope.confirmed ? ' (confirmed)' : ''}`,
        );
      } else {
        console.warn(`[unread-cleanup] ${scope.scope}: not dismissed — ${scope.reason ?? 'unknown'}`);
      }
    }
    if (report.warnings.length > 0) {
      console.warn(`[unread-cleanup] warnings: ${report.warnings.slice(0, 5).join(' | ')}`);
    }
    return report;
  } catch (error) {
    console.warn(`[unread-cleanup] failed (fail-soft, continuing): ${(error as Error).message.split('\n')[0]}`);
    return {
      ran: false,
      skipped: (error as Error).message,
      before: EMPTY_SNAPSHOT,
      after: EMPTY_SNAPSHOT,
      scopes: [],
      rounds: 0,
      durationMs: 0,
      warnings: [(error as Error).message],
    };
  }
}
