/**
 * 会话管理页快捷键与搜索框交互纯逻辑模块。
 *
 * 保持零框架依赖，便于单测直接覆盖所有边界条件，并避免把事件判定逻辑
 * 埋在页面组件闭包里。
 */

export interface SessionsShortcutEventTarget {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export interface SessionsShortcutKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  target?: EventTarget | SessionsShortcutEventTarget | null;
}

export interface SessionsSearchShortcutOptions {
  /** 会话页自身的模态框/抽屉（详情抽屉、历史弹窗、终端弹窗、创建会话弹窗等）是否打开。 */
  hasBlockingOverlay?: boolean;
  /** DOM 中是否存在其他打开的对话框/弹层（如命令面板、确认框、空闲清理弹层等）。 */
  hasDomOverlay?: boolean;
}

export type SessionsSearchEscapeAction = 'clear' | 'blur';

const EDITABLE_TAG_NAMES = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_ANCESTOR_SELECTOR = '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .xterm';
const BLOCKING_OVERLAY_SELECTOR = 'dialog[open], [role="dialog"], [aria-modal="true"]';

/**
 * 判断键盘事件目标是否处于可输入控件或嵌入式终端中，避免 `/` 快捷键抢占正常输入。
 */
export function isEditableShortcutTarget(
  target: EventTarget | SessionsShortcutEventTarget | null | undefined,
): boolean {
  if (!target || typeof target !== 'object') return false;
  const candidate = target as SessionsShortcutEventTarget;
  if (typeof candidate.tagName === 'string' && EDITABLE_TAG_NAMES.has(candidate.tagName.toUpperCase())) {
    return true;
  }
  if (candidate.isContentEditable === true) return true;
  if (typeof candidate.closest === 'function') {
    try {
      if (candidate.closest(EDITABLE_ANCESTOR_SELECTOR)) return true;
    } catch {
      // 忽略异常选择器实现，按非编辑态回退
    }
  }
  return false;
}

/**
 * 检查当前文档是否存在可见的阻塞型对话框/弹层，避免在弹层打开时误聚焦背景搜索框。
 */
export function hasOpenBlockingDomOverlay(
  doc: Pick<Document, 'querySelectorAll'> | null | undefined = typeof document === 'undefined' ? null : document,
): boolean {
  if (!doc || typeof doc.querySelectorAll !== 'function') return false;
  let nodes: Iterable<unknown>;
  try {
    nodes = doc.querySelectorAll(BLOCKING_OVERLAY_SELECTOR);
  } catch {
    return false;
  }
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const candidate = node as {
      hidden?: boolean;
      getClientRects?: () => { length: number };
    };
    if (candidate.hidden) continue;
    if (
      typeof window !== 'undefined'
      && typeof window.getComputedStyle === 'function'
      && typeof HTMLElement !== 'undefined'
      && node instanceof HTMLElement
    ) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
    }
    if (typeof candidate.getClientRects === 'function' && candidate.getClientRects().length === 0) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 判断全局 `keydown` 事件是否应当将焦点切到会话搜索框并选中已有文本。
 *
 * 触发条件：
 * 1. 按下 `/` 且未携带 Ctrl / Meta / Alt 修饰键；
 * 2. 事件未被 `preventDefault()` 且非输入法组合态（`isComposing`）；
 * 3. 当前焦点不在输入框、文本域、下拉选择框、`contentEditable` 或 `.xterm` 终端内；
 * 4. 当前无模态框、抽屉或其他阻塞型弹层打开。
 */
export function shouldFocusSessionsSearchOnKeyDown(
  event: SessionsShortcutKeyEvent,
  opts?: SessionsSearchShortcutOptions,
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.key !== '/') return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (opts?.hasBlockingOverlay || opts?.hasDomOverlay) return false;
  if (isEditableShortcutTarget(event.target)) return false;
  return true;
}

/**
 * 决定在会话搜索框内按下 `Escape` 时的动作：
 * - 当前存在搜索词时立即清空（保留焦点方便继续输入）；
 * - 当前已为空时失焦退出搜索框。
 */
export function decideSessionsSearchEscapeAction(currentQuery: string): SessionsSearchEscapeAction {
  return currentQuery.length > 0 ? 'clear' : 'blur';
}

/**
 * 结合 React `useDeferredValue` 计算真正用于大列表过滤的查询词：
 * - 清空搜索时立刻返回空串，保证全量列表零延迟恢复；
 * - 连续输入非空查询词时采用延迟值，避免高优输入被千行过滤阻塞。
 */
export function resolveDeferredSessionSearchQuery(
  immediateQuery: string,
  deferredQuery: string,
): string {
  return immediateQuery === '' ? '' : deferredQuery;
}
