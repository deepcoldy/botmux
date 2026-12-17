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
import { chromium, type Browser, type Page } from 'playwright';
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
/** Browser viewport the driver launches with; used for the left-column bound. */
export const DEFAULT_VIEWPORT_WIDTH = 1920;
/** Fraction of the viewport width occupied by the left filter column. */
export const LEFT_COLUMN_FRACTION = 0.32;
/** Bound for a single page/browser close so a hung close cannot stall the run. */
export const CLOSE_TIMEOUT_MS = 8_000;

export type UnreadScopeId = 'messages' | 'topics';

export interface UnreadScope {
  id: UnreadScopeId;
  /** Labels for the scope filter tab itself (zh + en). */
  labels: string[];
  /** Labels for the unread filter entry within the scope. */
  unreadLabels: string[];
  /**
   * Substrings that identify the OTHER scope's exclusive controls. Candidates
   * containing them are never selected for this scope, so the generic "Unread"
   * label cannot make the Messages pass click "Unread topics" and vice versa.
   */
  excludeSubstrings?: readonly string[];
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
    // "Unread topics" / "未读话题" are the Topics scope's own control and must
    // not be chosen by the Messages pass even though they contain "Unread".
    excludeSubstrings: ['topic', '话题'],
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
 * Resolve a picked label back to a concrete candidate (exact text wins over a
 * substring). Used to click the SAME scoped element the label was selected from.
 */
export function findCandidateForLabel(
  candidates: readonly LabelCandidate[],
  label: string,
): LabelCandidate | null {
  const wanted = normalizeLabel(label);
  let exact: LabelCandidate | null = null;
  let partial: LabelCandidate | null = null;
  for (const candidate of candidates) {
    const text = normalizeLabel(candidate.text);
    if (text === wanted) {
      if (!exact) exact = candidate;
    } else if (!partial && text.includes(wanted)) {
      partial = candidate;
    }
  }
  return exact ?? partial;
}

/**
 * Visible context-menu item candidates, SCOPED to floating menu/dropdown/popover
 * containers. Serialized into the page, so it must stay self-contained with
 * inline arrows only (tsx keepNames + __name hazard).
 */
export function collectMenuCandidatesInPage(): LabelCandidate[] {
  const menus = Array.from(document.querySelectorAll<HTMLElement>(
    '[role="menu"],[class*="menu-container" i],[class*="dropdown-menu" i],[class*="context-menu" i],[class*="popover" i]',
  ));
  const out: LabelCandidate[] = [];
  const seen = new Set<string>();
  for (const menu of menus) {
    const menuRect = menu.getBoundingClientRect();
    if (menuRect.width <= 0 || menuRect.height <= 0) continue;
    const items = Array.from(menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"],[class*="menu-item" i],[class*="item" i],li,button,a',
    ));
    for (const el of items) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 40 || seen.has(text)) continue;
      seen.add(text);
      out.push({ text, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    }
  }
  return out;
}

/**
 * Visible button candidates inside a confirmation DIALOG/modal only. Buttons
 * elsewhere on the page (e.g. a "Clear chat history" control in a side panel)
 * are never returned, so a generic "Clear"/"OK" label cannot be clicked when
 * no confirmation dialog is open. Serialized into the page.
 */
export function collectDialogButtonCandidatesInPage(): LabelCandidate[] {
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>(
    '[role="dialog"],[class*="modal" i],[class*="dialog" i]',
  ));
  const out: LabelCandidate[] = [];
  const seen = new Set<string>();
  for (const dialog of dialogs) {
    const dialogRect = dialog.getBoundingClientRect();
    if (dialogRect.width <= 0 || dialogRect.height <= 0) continue;
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(dialog);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
    }
    const buttons = Array.from(dialog.querySelectorAll<HTMLElement>('button,[role="button"]'));
    for (const el of buttons) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 30 || seen.has(text)) continue;
      seen.add(text);
      out.push({ text, left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    }
  }
  return out;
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
  // Collect numeric candidates as element/value pairs. The two scans can hit
  // the same node (deduped by element) and nested parent/child badge nodes can
  // both match (pruned by containment below).
  const occurrences: Array<{ el: HTMLElement; value: number }> = [];
  const seenEls = new Set<HTMLElement>();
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
      if (Number.isSafeInteger(value) && value >= 0 && !seenEls.has(el)) {
        seenEls.add(el);
        occurrences.push({ el, value });
      }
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
      if (Number.isSafeInteger(value) && value > 0 && !seenEls.has(el)) {
        seenEls.add(el);
        occurrences.push({ el, value });
      }
    }
  }
  // A parent badge and its numeric descendant are the same badge rendered
  // twice; keep only the deepest candidate. Sibling badges never contain each
  // other and are all retained.
  const leafOccurrences = occurrences.filter((occ) => !occurrences.some(
    (other) => other.el !== occ.el && occ.el.contains(other.el),
  ));
  const badges = leafOccurrences.map((occ) => occ.value);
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
  /**
   * Abort signal for the overall deadline. Once aborted the state machine stops
   * starting new scopes/rounds and skips waits; the driver independently checks
   * the same signal before every UI click so a detached work loop cannot act on
   * the shared account after the high-level entry has returned.
   */
  signal?: AbortSignal;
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
  const aborted = () => options.signal?.aborted === true;
  const before = await driver.snapshot().catch((error: unknown) => {
    warnings.push(`before snapshot failed: ${(error as Error).message.split('\n')[0]}`);
    return EMPTY_SNAPSHOT;
  });
  const scopeResults: ScopeDismissResult[] = [];
  let rounds = 0;
  let previousTotal = before.total;

  for (let round = 1; round <= maxRounds; round += 1) {
    if (aborted()) break;
    rounds = round;
    for (const scope of scopes) {
      if (aborted()) break;
      try {
        const result = await driver.dismissScope(scope);
        scopeResults.push(result);
        if (!result.dismissed && result.reason) warnings.push(`${scope.id}: ${result.reason}`);
      } catch (error) {
        const reason = (error as Error).message.split('\n')[0];
        warnings.push(`${scope.id}: dismiss threw: ${reason}`);
        scopeResults.push({ scope: scope.id, dismissed: false, reason });
      }
      if (!aborted()) await driver.settle(600).catch(() => {});
    }
    if (aborted()) break;
    await driver.settle(1_200).catch(() => {});
    const snapshot = await driver.snapshot().catch((error: unknown) => {
      warnings.push(`round ${round} snapshot failed: ${(error as Error).message.split('\n')[0]}`);
      return EMPTY_SNAPSHOT;
    });
    if (snapshot.total === 0) break;
    // If the backlog did not shrink at all this round, another identical pass
    // cannot help; pagination/load-more is the only remaining lever.
    if (snapshot.total >= previousTotal) {
      const loadedMore = aborted() ? false : await driver.loadMoreIfNeeded().catch(() => false);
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
  /** The element text exactly equals one of the wanted labels. */
  exact?: boolean;
  /** Priority index of the best matching wanted label (lower = preferred). */
  matchOrder?: number;
}

/**
 * Pick the best right-click target from in-page label candidates: the deepest
 * small control in the left filter column. Pure so selection rules are tested.
 *
 * The left navigation/filter column occupies roughly the left third of the
 * 1920px Messenger layout. A same-label element in the right conversation
 * pane (e.g. an "Unread" filter chip inside a chat) must never be chosen:
 * right-clicking it opens the wrong object's menu.
 */
export function pickRightClickTarget(
  candidates: readonly LabelCandidate[],
  viewportWidth: number = DEFAULT_VIEWPORT_WIDTH,
): LabelCandidate | null {
  const columnBound = Math.max(320, Math.round(viewportWidth * LEFT_COLUMN_FRACTION));
  const usable = candidates.filter((c) => {
    if (c.width <= 0 || c.height <= 0 || c.width > 400 || c.height > 80) return false;
    const centerX = c.left + c.width / 2;
    return centerX <= columnBound;
  });
  if (usable.length === 0) return null;
  // Specificity first: an exact label match beats a substring match (so the
  // generic "Unread" exact control beats "Unread topics" matched by substring),
  // then the earlier/higher-priority label, then the smallest element and the
  // highest/leftmost position. Fixture candidates without match metadata keep
  // the historical size-only ordering.
  const specificityRank = (c: LabelCandidate): number => {
    if (c.exact === true) return 0;
    if (c.exact === false) return 2;
    return 1;
  };
  return [...usable].sort((a, b) => {
    const rankDiff = specificityRank(a) - specificityRank(b);
    if (rankDiff !== 0) return rankDiff;
    const orderDiff = (a.matchOrder ?? Number.MAX_SAFE_INTEGER) - (b.matchOrder ?? Number.MAX_SAFE_INTEGER);
    if (orderDiff !== 0) return orderDiff;
    const areaDiff = a.width * a.height - b.width * b.height;
    if (areaDiff !== 0) return areaDiff;
    return a.top - b.top;
  })[0];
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
    private readonly signal?: AbortSignal,
  ) {}

  private aborted(): boolean {
    return this.signal?.aborted === true;
  }

  async snapshot(): Promise<UnreadBadgeSnapshot> {
    return this.page.evaluate(collectUnreadBadgesInPage).catch(() => EMPTY_SNAPSHOT);
  }

  async dismissScope(scope: UnreadScope): Promise<ScopeDismissResult> {
    if (this.aborted()) {
      return { scope: scope.id, dismissed: false, reason: 'aborted before scope' };
    }
    // Try the unread filter first (most specific), then the scope tab itself.
    const targetLabelSets = [scope.unreadLabels, scope.labels];
    let target: LabelCandidate | null = null;
    let targetLabel = '';
    for (const labels of targetLabelSets) {
      if (this.aborted()) break;
      const candidate = await this.findCandidate(labels, scope.excludeSubstrings);
      if (candidate) {
        target = candidate;
        targetLabel = candidate.text;
        break;
      }
    }
    if (!target) {
      return { scope: scope.id, dismissed: false, reason: `no ${scope.id} unread/filter target found` };
    }
    if (this.aborted()) {
      return { scope: scope.id, dismissed: false, reason: 'aborted before right-click' };
    }

    // Right-click opens Feishu's context menu.
    await this.page.mouse.click(
      target.left + target.width / 2,
      target.top + target.height / 2,
      { button: 'right' },
    ).catch((error: Error) => ({ error }));

    // The menu animates in; poll for the dismiss entry instead of one shot.
    // Candidates are scoped to the open menu container, so a same-label item
    // elsewhere in the page can never be selected or clicked.
    let menuCandidates: LabelCandidate[] = [];
    let menuText: string[] = [];
    let dismissLabel: string | null = null;
    const menuDeadline = Date.now() + Math.max(this.actionTimeoutMs, 6_000);
    while (!this.aborted() && Date.now() < menuDeadline) {
      menuCandidates = await this.collectMenuCandidates();
      menuText = menuCandidates.map((c) => c.text);
      dismissLabel = pickDismissLabel(menuText);
      if (dismissLabel) break;
      await this.page.waitForTimeout(400);
    }
    if (this.aborted()) {
      return { scope: scope.id, dismissed: false, reason: 'aborted while waiting for context menu' };
    }
    if (!dismissLabel) {
      await this.page.keyboard.press('Escape').catch(() => {});
      return {
        scope: scope.id,
        dismissed: false,
        reason: `no dismiss menu item for target "${targetLabel}" (menu: ${menuText.slice(0, 6).join('|')})`,
      };
    }

    const menuItem = findCandidateForLabel(menuCandidates, dismissLabel);
    if (!menuItem) {
      await this.page.keyboard.press('Escape').catch(() => {});
      return { scope: scope.id, dismissed: false, reason: `dismiss label "${dismissLabel}" vanished from menu` };
    }
    if (this.aborted()) {
      return { scope: scope.id, dismissed: false, reason: 'aborted before menu click' };
    }
    // Click the resolved menu item at its center (viewport coordinates), the
    // same coordinate path used for the right-click target.
    await this.page.mouse.click(
      menuItem.left + menuItem.width / 2,
      menuItem.top + menuItem.height / 2,
    ).catch((error: Error) => {
      throw new Error(`click dismiss "${dismissLabel}" failed: ${error.message.split('\n')[0]}`);
    });
    await this.page.waitForTimeout(500);

    const confirmed = await this.confirmDialog();
    return { scope: scope.id, dismissed: true, menuLabel: dismissLabel, confirmed };
  }

  async confirmDialog(): Promise<boolean> {
    if (this.aborted()) return false;
    // The confirmation modal can appear a beat after the menu click. Only
    // buttons INSIDE a visible dialog are considered; with no dialog the
    // candidate list is empty and we click nothing. The wait is capped by both
    // the fixed 5s dialog budget and the driver's action timeout.
    let label: string | null = null;
    let dialogCandidates: LabelCandidate[] = [];
    const confirmTimeoutMs = Math.min(5_000, Math.max(1_000, this.actionTimeoutMs));
    const deadline = Date.now() + confirmTimeoutMs;
    while (!this.aborted() && Date.now() < deadline) {
      dialogCandidates = await this.collectDialogButtonCandidates();
      label = pickConfirmLabel(dialogCandidates.map((c) => c.text));
      if (label) break;
      await this.page.waitForTimeout(300);
    }
    if (this.aborted() || !label) return false;
    const button = findCandidateForLabel(dialogCandidates, label);
    if (!button) return false;
    if (this.aborted()) return false;
    let clicked = false;
    try {
      await this.page.mouse.click(
        button.left + button.width / 2,
        button.top + button.height / 2,
      );
      clicked = true;
    } catch {
      // A detached/failed click means the confirmation was not accepted; report
      // false rather than a misleading confirmed=true. The round's badge
      // verification still decides whether the dismiss actually took effect.
      clicked = false;
    }
    if (!clicked) return false;
    await this.page.waitForTimeout(400);
    return true;
  }

  async loadMoreIfNeeded(): Promise<boolean> {
    if (this.aborted()) return false;
    // The dismiss action is account-wide, so pagination normally needs no
    // paging; still scroll the unread list once if a "more" control exists.
    const more = this.page.getByText(/加载更多|查看更多|Load more|Show more/i).first();
    if (await more.isVisible({ timeout: 1_000 }).catch(() => false)) {
      if (this.aborted()) return false;
      await more.click({ timeout: this.actionTimeoutMs }).catch(() => {});
      await this.page.waitForTimeout(800);
      return true;
    }
    return false;
  }

  async settle(ms: number): Promise<void> {
    await this.page.waitForTimeout(ms);
  }

  private async findCandidate(
    labels: readonly string[],
    excludeSubstrings?: readonly string[],
  ): Promise<LabelCandidate | null> {
    const viewportWidth = this.page.viewportSize?.()?.width ?? DEFAULT_VIEWPORT_WIDTH;
    const candidates = await this.page.evaluate((arg: { wanted: string[]; exclude: string[] }) => {
      // No named nested functions here either (tsx keepNames/__name): inline
      // the whitespace/lowercase normalization.
      const wantedNorm = arg.wanted.map((w) => (w ?? '').replace(/\s+/g, ' ').trim().toLowerCase());
      const excludeNorm = arg.exclude.map((m) => (m ?? '').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean);
      const out: Array<LabelCandidate> = [];
      const all = Array.from(document.querySelectorAll<HTMLElement>('body *'));
      for (const el of all) {
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 40) continue;
        const lower = text.toLowerCase();
        // Drop controls that belong to the other scope (e.g. "Unread topics"
        // while selecting Messages), even though they contain a wanted word.
        if (excludeNorm.some((marker) => lower.includes(marker))) continue;
        let exactOrder = -1;
        let subOrder = -1;
        for (let i = 0; i < wantedNorm.length; i += 1) {
          const w = wantedNorm[i];
          if (lower === w) {
            if (exactOrder < 0) exactOrder = i;
          } else if (lower.includes(w) && subOrder < 0) {
            subOrder = i;
          }
        }
        if (exactOrder < 0 && subOrder < 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        // Require the click point to actually land on this element (or a
        // descendant) so an overlay cannot make us right-click the wrong row.
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const hitIsTarget = !!hit && (hit === el || el.contains(hit)
          || (typeof hit.contains === 'function' && hit.contains(el)));
        if (!hitIsTarget) continue;
        out.push({
          text,
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          exact: exactOrder >= 0,
          matchOrder: exactOrder >= 0 ? exactOrder : subOrder,
        });
      }
      return out;
    }, { wanted: [...labels], exclude: [...(excludeSubstrings ?? [])] });
    return pickRightClickTarget(candidates, viewportWidth);
  }

  private async collectMenuCandidates(): Promise<LabelCandidate[]> {
    return this.page.evaluate(collectMenuCandidatesInPage).catch(() => [] as LabelCandidate[]);
  }

  private async collectDialogButtonCandidates(): Promise<LabelCandidate[]> {
    return this.page.evaluate(collectDialogButtonCandidatesInPage).catch(() => [] as LabelCandidate[]);
  }
}

export interface FeishuUnreadCleanupOptions {
  /** Override the messenger URL (defaults to FEISHU_TEST_GROUP_URL). */
  messengerUrl?: string;
  /** Override storage state path. */
  storageStatePath?: string;
  /** Overall bounded timeout. */
  timeoutMs?: number;
  /** Bound for each page/browser close; a hung close must not stall the run. */
  closeTimeoutMs?: number;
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
  const closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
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
  let browser: Browser | undefined;
  let page: Page | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  // Abort signal shared by the state machine and driver so the detached `work`
  // loop stops issuing UI clicks the moment the overall deadline fires, even if
  // the outer close fails or is slow.
  const abortController = new AbortController();
  // Set when the overall deadline fires. The background `work` checks this
  // after every setup await so a launch that resolves AFTER the timeout stops
  // before any UI operation and its late browser is reaped by its own finally.
  let expired = false;
  const timeoutError = () => new Error(`unread cleanup exceeded ${timeoutMs}ms`);
  // The overall deadline starts BEFORE launch/setup: a never-settling
  // launch/newContext/newPage must not leave the high-level entry pending and
  // block run-e2e before the daemon fleet starts.
  const deadline = new Promise<never>((_, reject) => {
    overallTimer = setTimeout(() => {
      expired = true;
      abortController.abort();
      reject(timeoutError());
    }, timeoutMs);
  });
  const closeResources = async (): Promise<void> => {
    // A hung page/browser close must not extend the bounded wait. Bound each
    // close and detach the pending promise (with a rejection handler) so a
    // stuck close cannot block run-e2e before the daemon fleet starts.
    await boundedClose(() => page?.close(), closeTimeoutMs);
    await boundedClose(() => browser?.close(), closeTimeoutMs);
  };
  const work = (async () => {
    try {
      browser = await launch.call(chromium, { headless: true });
      // Launch may have resolved after the deadline; never touch the account
      // with a late browser and still close it in this finally.
      if (expired) throw timeoutError();
      const context = await browser.newContext({
        storageState: storageStatePath,
        viewport: { width: DEFAULT_VIEWPORT_WIDTH, height: 1080 },
        locale: 'zh-CN',
      });
      if (expired) throw timeoutError();
      page = await context.newPage();
      if (expired) throw timeoutError();
      page.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS);

      await page.goto(messengerUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((error: Error) => {
        warnings.push(`messenger goto failed: ${error.message.split('\n')[0]}`);
      });
      if (expired) throw timeoutError();
      // Give the shell a bounded window to boot; the driver tolerates a slow
      // shell because its snapshots/right-click simply find no target.
      await page.waitForFunction(
        () => /messenger|飞书|lark/i.test(`${document.title}\n${document.body?.innerText ?? ''}`),
        undefined,
        { timeout: 30_000, polling: 1_000 },
      ).catch(() => warnings.push('messenger shell did not become ready within 30s'));
      if (expired) throw timeoutError();

      const driver = new PlaywrightUnreadDriver(page, DEFAULT_ACTION_TIMEOUT_MS, abortController.signal);
      const result = await runUnreadCleanup(driver, { warnings, signal: abortController.signal });
      return {
        ran: true as const,
        ...result,
        durationMs: Date.now() - startedAt,
        warnings,
      };
    } finally {
      // Work owns reaping its resources: this also closes a browser whose
      // launch resolved after the outer deadline already ran its cleanup with
      // browser === undefined. Double close is safe (boundedClose swallows).
      await closeResources();
    }
  })();
  // If the deadline wins, the orphaned setup/cleanup promise must not become an
  // unhandled rejection once it later settles.
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (overallTimer) clearTimeout(overallTimer);
    // Promptly reap resources that already exist at settlement (e.g. timeout
    // while stuck in newContext). The work's own finally covers late launches.
    await closeResources();
  }
}

/** Race a close operation against a deadline; never throw or hang. */
async function boundedClose(close: () => Promise<unknown> | undefined, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([
      Promise.resolve(close()).then(() => undefined, () => undefined),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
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
