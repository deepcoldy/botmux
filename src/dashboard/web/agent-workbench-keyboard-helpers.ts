import {
  WORKBENCH_RAIL_MAX,
  WORKBENCH_RAIL_MIN,
  clampRailWidth,
  groupWorkbenchSessionsForDimension,
  type WorkbenchGroupDimension,
  type WorkbenchSessionRow,
} from './agent-workbench-model.js';

/** 键盘快速连续切换会话时，延迟重挂终端 iframe 的防抖窗口（毫秒）。 */
export const TERMINAL_FOLLOW_DEBOUNCE_MS = 150;

/** 窄桌面窗口下为主工作区保留的最小宽度（px），防止宽侧栏偏好把主面板挤爆。 */
export const WORKBENCH_MAIN_MIN_WIDTH = 360;

export interface FocusableLike {
  focus(options?: { preventScroll?: boolean }): void;
  blur?(): void;
  isConnected?: boolean;
  tagName?: string;
  closest?(selector: string): unknown;
}

export interface ElementLike {
  id?: string;
  tagName?: string;
  value?: unknown;
  className?: string;
  classList?: { contains?(token: string): boolean };
  isContentEditable?: boolean;
  isConnected?: boolean;
  getAttribute?(name: string): string | null;
  closest?(selector: string): ElementLike | null;
  querySelector?(selector: string): ElementLike | null;
  focus?(options?: { preventScroll?: boolean }): void;
  blur?(): void;
  click?(): void;
}

export interface ParentNodeLike {
  querySelector?(selector: string): ElementLike | null;
  contains?(node: unknown): boolean;
}

export interface KeyboardEventLike {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean } | null;
  target?: unknown;
}

export interface DebouncedTerminalFollow {
  schedule(sessionId: string): void;
  followNow(sessionId: string): void;
  cancel(): void;
  isPending(): boolean;
  pendingSessionId(): string | null;
}

export interface DebouncedTerminalFollowOptions {
  delayMs?: number;
  onFollow(sessionId: string): void;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * 键盘快速切会话时的终端跟随防抖调度器。
 * 连续的键盘导航只保留最后一次落地后的会话；鼠标显式点击、关闭或卸载立即取消挂起定时器。
 */
export function createDebouncedTerminalFollow(
  options: DebouncedTerminalFollowOptions,
): DebouncedTerminalFollow {
  const delayMs = options.delayMs ?? TERMINAL_FOLLOW_DEBOUNCE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingId: string | null = null;

  const clearExisting = () => {
    if (timer === null) return;
    const clear = options.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
    clear(timer);
    timer = null;
  };

  const cancel = () => {
    clearExisting();
    pendingId = null;
  };

  const schedule = (sessionId: string) => {
    clearExisting();
    pendingId = sessionId;
    const start = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
    timer = start(() => {
      timer = null;
      const targetId = pendingId;
      pendingId = null;
      if (targetId !== null) options.onFollow(targetId);
    }, delayMs);
  };

  const followNow = (sessionId: string) => {
    cancel();
    options.onFollow(sessionId);
  };

  return {
    schedule,
    followNow,
    cancel,
    isPending: () => timer !== null,
    pendingSessionId: () => pendingId,
  };
}

/** 计算当前视口下允许的侧栏最大宽度，保证主面板至少留出 WORKBENCH_MAIN_MIN_WIDTH。 */
export function maxRailWidthForViewport(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth)) return WORKBENCH_RAIL_MAX;
  return Math.min(
    WORKBENCH_RAIL_MAX,
    Math.max(WORKBENCH_RAIL_MIN, Math.round(viewportWidth - WORKBENCH_MAIN_MIN_WIDTH)),
  );
}

/**
 * 仅对渲染宽度按视口动态钳制，不修改用户在宽屏持久化到 localStorage 的偏好值。
 */
export function clampRailWidthForViewport(railWidth: number, viewportWidth: number): number {
  return Math.min(clampRailWidth(railWidth), maxRailWidthForViewport(viewportWidth));
}

/**
 * 拖拽或键盘调整分隔条时计算新的侧栏宽度。
 * 若在窄屏下已经顶到视口上限且用户尝试继续向右扩大，返回 null，避免覆盖宽屏保存的更宽偏好。
 */
export function computeResizedRailWidth(options: {
  startWidth: number;
  deltaX: number;
  viewportWidth: number;
  currentPreference: number;
}): number | null {
  const maxWidth = maxRailWidthForViewport(options.viewportWidth);
  const candidate = Math.min(
    maxWidth,
    Math.max(WORKBENCH_RAIL_MIN, Math.round(options.startWidth + options.deltaX)),
  );
  if (candidate === options.startWidth && options.currentPreference > maxWidth) {
    return null;
  }
  return candidate;
}

function asElementLike(value: unknown): ElementLike | null {
  return value && typeof value === 'object' ? (value as ElementLike) : null;
}

function tagNameOf(target: unknown): string {
  const el = asElementLike(target);
  return typeof el?.tagName === 'string' ? el.tagName.toUpperCase() : '';
}

function hasClassName(target: unknown, token: string): boolean {
  const el = asElementLike(target);
  if (!el) return false;
  if (typeof el.classList?.contains === 'function') return el.classList.contains(token);
  if (typeof el.className === 'string') return el.className.split(/\s+/).includes(token);
  return false;
}

export function isComposingKeyEvent(event: KeyboardEventLike): boolean {
  return Boolean(
    event.isComposing
    || event.nativeEvent?.isComposing
    || event.key === 'Process'
    || event.keyCode === 229,
  );
}

/** 判断事件目标是否处于可编辑控件（input / textarea / select / contentEditable）。 */
export function isEditableTarget(target: unknown): boolean {
  const el = asElementLike(target);
  if (!el) return false;
  const tag = tagNameOf(el);
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  const attr = el.getAttribute?.('contenteditable');
  if (attr !== null && attr !== undefined) {
    const normalized = attr.toLowerCase();
    if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') return true;
    if (normalized === 'false') return false;
  }
  if (typeof el.closest === 'function') {
    return Boolean(
      el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'),
    );
  }
  return false;
}

/** 判断目标是否是会话侧栏的搜索输入框（.wb-session-search input）。 */
export function isWorkbenchSearchInput(target: unknown): boolean {
  const el = asElementLike(target);
  if (!el || tagNameOf(el) !== 'INPUT') return false;
  return Boolean(el.closest?.('.wb-session-search'));
}

/** 仅在非编辑态、无 Ctrl/Meta/Alt 修饰键、非输入法组合态时响应 `/` 搜索快捷键。 */
export function isSearchShortcutKey(event: KeyboardEventLike): boolean {
  if (event.key !== '/') return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isComposingKeyEvent(event)) return false;
  return !isEditableTarget(event.target);
}

/** 判断按键是否属于会话列表键盘导航（j / k / ArrowDown / ArrowUp）。 */
export function isSessionListNavigationKey(event: KeyboardEventLike): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isComposingKeyEvent(event)) return false;
  if (isWorkbenchSearchInput(event.target)) {
    return event.key === 'ArrowDown';
  }
  if (isEditableTarget(event.target)) return false;
  if (event.key !== 'j' && event.key !== 'k' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
    return false;
  }
  const el = asElementLike(event.target);
  if (el && typeof el.closest === 'function') {
    return Boolean(el.closest('.wb-session-list'));
  }
  return true;
}

/** 分类搜索输入框内由工作台接管的快捷键。 */
export function classifySearchInputKey(event: KeyboardEventLike): 'escape' | 'enter' | null {
  if (isComposingKeyEvent(event)) return null;
  if (!isWorkbenchSearchInput(event.target)) return null;
  if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) return 'escape';
  if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) return 'enter';
  return null;
}

/** 与 WorkbenchSessionList 保持一致的 FNV-1a 32-bit option DOM id。 */
export function sessionOptionDomId(sessionId: string): string {
  let hash = 2166136261;
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `wb-session-${(hash >>> 0).toString(36)}`;
}

/** 解析当前搜索结果中的首条匹配会话 ID：优先取可见列表首行，其次回退到同口径分组模型。 */
export function resolveFirstMatchingSessionId(options: {
  root?: ParentNodeLike | null;
  sessions: readonly WorkbenchSessionRow[];
  query: string;
  dimension: WorkbenchGroupDimension;
  unreadIds: ReadonlySet<string>;
  now: number;
}): string | null {
  const bucketNow = Math.floor(options.now / 60_000) * 60_000;
  const groups = groupWorkbenchSessionsForDimension(
    options.sessions,
    { query: options.query, dimension: options.dimension, unreadIds: options.unreadIds, now: bucketNow },
  );
  const firstRow = options.root?.querySelector?.('.wb-session-list .wb-session-row[role="option"]') ?? null;
  if (firstRow && typeof firstRow.id === 'string' && firstRow.id.length > 0) {
    const matched = options.sessions.filter(row => sessionOptionDomId(row.sessionId) === firstRow.id);
    if (matched.length === 1) return matched[0].sessionId;
    if (matched.length > 1) {
      const matchedIds = new Set(matched.map(row => row.sessionId));
      for (const group of groups) {
        const hit = group.sessions.find(row => matchedIds.has(row.sessionId));
        if (hit) return hit.sessionId;
      }
      return matched[0].sessionId;
    }
  }
  return groups.find(group => group.sessions.length > 0)?.sessions[0]?.sessionId ?? null;
}

export function isFocusableElement(value: unknown): value is FocusableLike {
  return Boolean(value && typeof value === 'object' && typeof (value as FocusableLike).focus === 'function');
}

/** 搜索框按 Esc 清空后的安全归焦目标：优先回到触发搜索前的有效焦点，其次回落到会话列表。 */
export function resolveSearchEscapeFocusTarget(options: {
  previousFocus: FocusableLike | null;
  searchInput: unknown;
  root?: ParentNodeLike | null;
}): FocusableLike | null {
  const prev = options.previousFocus;
  if (prev && prev !== options.searchInput && isFocusableElement(prev) && prev.isConnected !== false) {
    const tag = tagNameOf(prev);
    const inSearch = Boolean(prev.closest?.('.wb-session-search'));
    const inRoot = !options.root?.contains || options.root.contains(prev);
    if (tag !== 'BODY' && tag !== 'HTML' && !inSearch && inRoot) {
      return prev;
    }
  }
  const listbox = options.root?.querySelector?.('.wb-session-list');
  return isFocusableElement(listbox) ? listbox : null;
}

/**
 * 防止 TerminalControlUnknown 挂载时在用户未聚焦终端区域的情况下把焦点从搜索框/列表抢走。
 * 仅当事件目标为 `.wb-control-unknown`、并非指针点击触发、且此前焦点位于终端区域之外的有效控件时，
 * 返回应当立即归还焦点的原控件；若此前焦点已在终端内（含 iframe 卸载后跌落到 body），返回 null 保留兜底聚焦。
 */
export function shouldRestoreStolenTerminalFocus(options: {
  target: unknown;
  relatedTarget: unknown;
  pointerDownInTerminal: boolean;
  terminalContainer?: ParentNodeLike | null;
}): FocusableLike | null {
  if (options.pointerDownInTerminal) return null;
  if (!hasClassName(options.target, 'wb-control-unknown')) return null;
  if (!isFocusableElement(options.relatedTarget)) return null;
  if (options.relatedTarget.isConnected === false) return null;
  const tag = tagNameOf(options.relatedTarget);
  if (tag === 'BODY' || tag === 'HTML') return null;
  if (options.terminalContainer?.contains?.(options.relatedTarget)) return null;
  if (options.relatedTarget.closest?.('.wb-terminal-pane')) return null;
  return options.relatedTarget;
}
