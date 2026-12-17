import { confirm } from './confirm-modal.js';
import { hashFromFullUrl } from './hash-url.js';

// A page holding unsaved edits registers a guard; the shell asks it before a
// hash navigation tears the page down. With no guard registered (every page
// but the ones that opt in) navigation behaves exactly as before.

export interface LeavePrompt {
  title: string;
  message: string;
  confirmLabel?: string;
}

type LeaveGuard = () => LeavePrompt | null;

let guard: LeaveGuard | null = null;
// The hash the user already agreed to leave for: its own hashchange must pass.
let approvedTarget: string | null = null;

export function setLeaveGuard(next: LeaveGuard): () => void {
  guard = next;
  return () => { if (guard === next) guard = null; };
}

export function pendingLeavePrompt(): LeavePrompt | null {
  return guard?.() ?? null;
}

/**
 * Call from the hashchange handler before routing. Returns true when the
 * navigation was held back: the URL is put back to `from` (replaceState fires
 * no hashchange) and the page stays mounted; on confirmation the shell is sent
 * to `to` again and that second hashchange is let through.
 */
export function holdHashNavigation(from: string, to: string): boolean {
  if (approvedTarget === to) {
    approvedTarget = null;
    return false;
  }
  const prompt = pendingLeavePrompt();
  if (!prompt) return false;
  history.replaceState(history.state, '', from);
  void confirm({ ...prompt, danger: true }).then(ok => {
    // Replay only from the page the prompt was about; if the URL moved on
    // meanwhile (e.g. browser back), that navigation is the one that counts.
    if (!ok || (location.hash || '#/') !== from) return;
    approvedTarget = to;
    location.hash = to;
  });
  return true;
}

/**
 * Decide whether a sidebar anchor click on the *current* route should be turned
 * into an explicit remount. Browsers do not fire `hashchange` when an anchor's
 * hash already equals the location, so the shell would never re-run `route()`
 * and a page left on the error panel could not recover by clicking its own
 * menu item (#5110).
 *
 * This is deliberately gated on `pageErrorActive`: on a healthy page the native
 * same-hash no-op must be preserved, because force-remounting would destroy
 * unsaved local drafts of pages that do not register a leave guard.
 *
 * Only an unmodified primary-button left click qualifies: middle-click and
 * modifier+click must keep the browser's "open in new tab/window" default.
 * Accepts a structural event shape so it stays unit-testable without a DOM.
 */
export function shouldForceSameRouteRemount(input: {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  currentHash: string;
  href: string;
  pageErrorActive: boolean;
}): boolean {
  if (
    input.defaultPrevented
    || input.button !== 0
    || input.metaKey
    || input.ctrlKey
    || input.shiftKey
    || input.altKey
  ) {
    return false;
  }
  if ((input.currentHash || '#/') !== input.href) return false;
  return input.pageErrorActive;
}

/**
 * In-app navigation (e.g. the ⌘K palette). A different target just changes the
 * hash and the shell's handler guards it. The same target is a deliberate
 * remount so the page re-reads its deep-link params; the handler lets same-hash
 * events through unguarded, so ask the guard here before replaying.
 */
export function navigateToHash(href: string): void {
  if ((location.hash || '#/') !== href) {
    location.hash = href;
    return;
  }
  const replay = () => window.dispatchEvent(new HashChangeEvent('hashchange'));
  const prompt = pendingLeavePrompt();
  if (!prompt) {
    replay();
    return;
  }
  void confirm({ ...prompt, danger: true }).then(ok => {
    if (ok && (location.hash || '#/') === href) replay();
  });
}

function pagePath(hash: string): string {
  const query = hash.indexOf('?');
  return query < 0 ? hash : hash.slice(0, query);
}

/**
 * The shell's hashchange handler. `applyLocale` handles the desktop shell's
 * locale rewrite (an in-place re-render, no routing); `route` mounts the page
 * for the new hash.
 *
 * Routes that opt into `syncQueryInPlace` (currently `#/bot-defaults`) keep the
 * mounted page when only the query changed on the same path: the page's own
 * hashchange listener syncs its state, so the shell must not dispose / remount
 * it (that would flash and lose drafts). The leave guard still runs first, so
 * unsaved edits are unaffected.
 */
export function createHashChangeHandler(deps: {
  applyLocale(): boolean;
  route(): void;
  canSyncSameRoute?(fromHash: string, toHash: string, mountedHash: string): boolean;
  syncSameRoute?(fromHash: string, toHash: string): void;
}): (event?: HashChangeEvent) => void {
  // The hash the mounted page belongs to.
  let routedHash = location.hash || '#/';
  return (event?: HashChangeEvent) => {
    const target = location.hash || '#/';
    // A synthetic `new HashChangeEvent('hashchange')` (⌘K same-hash replay) has
    // oldURL === ''; navigateToHash already ran the leave guard before replaying,
    // and it is an explicit request to remount, so skip the guard and the
    // query-only in-place path below. Real browser hashchange events always carry
    // a non-empty oldURL.
    const synthetic = Boolean(event && event.oldURL === '');
    // A locale flag rewritten onto the same page keeps that page mounted, so it
    // now owns this hash too; leaving it later must still go through the guard.
    // A locale change that also switches page is not routed (as before), so the
    // mounted page keeps its old hash.
    if (deps.applyLocale()) {
      if (pagePath(target) === pagePath(routedHash)) routedHash = target;
      return;
    }
    // event.oldURL is the exact previous entry URL and stays accurate when the
    // page replaceState'd its query (which fires no hashchange). Manual dispatches
    // / unit calls without an event fall back to the tracked routed hash.
    const from = hashFromFullUrl(event?.oldURL) ?? routedHash;
    // A real hashchange carries the exact previous entry in oldURL: gate the guard
    // on that transition rather than the possibly stale routedHash. Otherwise a
    // replaceState drift (A->B) followed by a real navigation back to A would see
    // target === routedHash === A and skip the guard, then route() tear down a
    // page that holds unsaved drafts.
    const hasRealOldUrl = typeof event?.oldURL === 'string' && event.oldURL !== '';
    const hashChanged = hasRealOldUrl ? from !== target : target !== routedHash;
    if (!synthetic && hashChanged && holdHashNavigation(from, target)) return;
    // samePath 必须比「实际挂载页」routedHash：跨页 locale 重写可能已把 URL 带到新路径却按
    // 既有逻辑不重挂、routedHash 仍记旧页；若改比真实来源 from，会把随后进入新路径误判成
    // 同路径原地同步，导致目标页永不挂载。sameHash 则比真实上一条 from：replaceState 漂移
    // （下拉选 Bot 对账 ?bot=）会让当前条目偏离 routedHash，此时回导航到 routedHash 也要能
    // 被识别为真实 query 变化而非 identical-hash replay。无 event 时 from 回退 routedHash。
    const samePath = pagePath(target) === pagePath(routedHash);
    const sameHash = target === from;
    // Capture the pre-update mounted hash: the syncability predicate must also see
    // whether the currently mounted entry still hides an unconsumed one-shot link
    // (a locale cross-page detour can leave routedHash dirty while `from` is clean).
    const mountedHash = routedHash;
    routedHash = target;
    // Identical hash (same-hash replay from ⌘K / navigateToHash) deliberately
    // falls through to route(): the page must re-read its deep-link params.
    if (!synthetic && samePath && !sameHash && deps.canSyncSameRoute?.(from, target, mountedHash)) {
      deps.syncSameRoute?.(from, target);
      return;
    }
    deps.route();
  };
}
