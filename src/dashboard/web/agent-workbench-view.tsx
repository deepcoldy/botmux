import type React from 'react';
import { botDisplayName } from './ui.js';
import { useT } from './react-hooks.js';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  WORKBENCH_RAIL_COLLAPSED,
  WORKBENCH_RAIL_MIN,
  buildWorkbenchHash,
  clampRailWidth,
  clampSplitRatio,
  deriveResponsiveWorkbenchLayout,
  groupWorkbenchSessions,
  sessionActivityAt,
  validWorkbenchSessionId,
  workbenchPreviewHref,
  workbenchSessionTitle,
  type WorkbenchGroupDimension,
  type WorkbenchLayoutState,
  type WorkbenchSessionRow,
  type WorkbenchTerminalLocation,
} from './agent-workbench-model.js';
import {
  TERMINAL_FOLLOW_DEBOUNCE_MS,
  clampRailWidthForViewport,
  classifySearchInputKey,
  computeResizedRailWidth,
  createDebouncedTerminalFollow,
  isFocusableElement,
  isSearchShortcutKey,
  isSessionListNavigationKey,
  maxRailWidthForViewport,
  resolveFirstMatchingSessionId,
  resolveSearchEscapeFocusTarget,
  shouldRestoreStolenTerminalFocus,
  type DebouncedTerminalFollow,
  type ElementLike,
  type FocusableLike,
} from './agent-workbench-keyboard-helpers.js';
import {
  loadWorkbenchGroupDimension,
  loadWorkbenchLayout,
  loadWorkbenchRailPrefs,
  loadWorkbenchSeenLedger,
  pruneWorkbenchSeenLedger,
  saveWorkbenchGroupDimension,
  saveWorkbenchLayout,
  saveWorkbenchRailPrefs,
  saveWorkbenchSeenLedger,
  type WorkbenchSeenLedger,
  type WorkbenchStorage,
} from './agent-workbench-storage.js';
import type { FeishuJsApi, WorkbenchH5Context } from './agent-workbench-chat.js';
import {
  WorkbenchAppearanceMenu,
  WorkbenchAppearanceSheet,
  useWorkbenchAppearanceRoot,
} from './agent-workbench-appearance-menu.js';
import { createWorkbenchApi, type WorkbenchApi } from './agent-workbench-api.js';
import type { WorkbenchCapabilities } from './agent-workbench-capabilities.js';
import { WorkbenchSessionList, useWorkbenchRows } from './agent-workbench-session-list.js';
import { WorkbenchLinkedSessionNotice, type WorkbenchLinkedSession } from './agent-workbench-linked-session.js';
import {
  TerminalPane,
  WebPane,
  WorkbenchInfo,
} from './agent-workbench-panes.js';
// 行内「终端 / 接管」的开关语义住在状态机里（与面板侧共用一套模式词汇）：
// 「选中会话 + 打开指定 surface」必须是一次原子更新，先迁移再判断会把跨会话的
// 「终端」误判成同按钮二次点击，把面板关掉。
import {
  followTerminalIntent,
  openTerminalIntent,
  receiveTerminalIntentMode,
  toggleTerminalIntent,
  type TerminalPaneControlMode,
  type WorkbenchTerminalIntent,
} from './agent-workbench-terminal-control.js';

export interface AgentWorkbenchViewProps {
  sessions: readonly WorkbenchSessionRow[];
  online: boolean;
  authenticated: boolean;
  /** P1-4：服务端投影的最小操作能力集。`authenticated` 只决定观察级形态（同源
   *  终端链路、控制权状态拉取）；三类写操作入口分别看 canLocate（定位按钮）、
   *  canControl（终端接管）、canInteract（Preview 解锁）。话题跳转是数据提供的
   *  原生 AppLink，不是写操作。必填——调用方必须显式
   *  给出投影值（页面从 ui.workbenchCapabilities 取，缺省已是全 false）。 */
  capabilities: WorkbenchCapabilities;
  /** 本机**完整管理身份**（`/api/settings` 的 `authed`，即 Dashboard 既有的
   *  owner 判据）。只用来决定「常驻链接」这一个入口画不画：那条端点只对 legacy
   *  管理 cookie 开放，H5/平台身份点了必然 401。缺省 false = fail closed。
   *  与 `authenticated`（能进工作台）和 `capabilities`（三类会话操作）都不同轴，
   *  所以单独一个字段，不塞进能力集。 */
  manageAuthed?: boolean;
  initialSessionId?: string | null;
  linkedSession?: WorkbenchLinkedSession | null;
  locale?: string;
  now?: number;
  viewportWidth?: number;
  api?: WorkbenchApi;
  storage?: WorkbenchStorage | null;
  location?: WorkbenchTerminalLocation | null;
  h5Context?: WorkbenchH5Context | null;
  sdk?: FeishuJsApi | null;
  demo?: boolean;
  onRouteChange?(hash: string): void;
}

type MobilePage = 'sessions' | 'workspace' | 'preview' | 'info';

/** A drag emits a pointermove per pixel; only the resting value is worth a write. */
const LAYOUT_SAVE_DEBOUNCE_MS = 250;

/** 一波快照往往连着改好几个会话的状态，逐条写 localStorage 没必要。 */
const SEEN_SAVE_DEBOUNCE_MS = 250;

/**
 * 「正在干活」的状态集合（daemon 侧 IdleDetector 驱动这些流转）。
 * 从其中任意一个跌到 'idle'，就是这一轮活干完了 —— 这是未读的**主信号**：
 * 它直接对应「bot 回复完了」，而且靠实时快照推过来，页面开着时最准。
 */
const BUSY_STATUSES = new Set(['starting', 'working', 'analyzing']);

function browserLocation(): WorkbenchTerminalLocation | null {
  return typeof window === 'undefined' ? null : window.location;
}

function browserStorage(): WorkbenchStorage | null {
  if (typeof window === 'undefined') return null;
  try { return window.localStorage; } catch { return null; }
}

function useViewportWidth(override?: number): number {
  const [width, setWidth] = useState(override ?? (typeof window === 'undefined' ? 1440 : window.innerWidth));
  useEffect(() => {
    if (override !== undefined) { setWidth(override); return undefined; }
    const update = () => setWidth(window.innerWidth);
    update();
    window.addEventListener('resize', update, { passive: true });
    return () => window.removeEventListener('resize', update);
  }, [override]);
  return width;
}

function preferredSessionId(sessions: readonly WorkbenchSessionRow[]): string | null {
  const groups = groupWorkbenchSessions(sessions);
  return groups['needs-you'][0]?.sessionId ?? groups.active[0]?.sessionId ?? groups.recent[0]?.sessionId ?? null;
}

function nextLayout(
  current: WorkbenchLayoutState,
  patch: Partial<WorkbenchLayoutState>,
): WorkbenchLayoutState {
  return {
    ...current,
    ...patch,
    version: 1,
    railWidth: clampRailWidth(Number(patch.railWidth ?? current.railWidth)),
    splitRatio: clampSplitRatio(Number(patch.splitRatio ?? current.splitRatio)),
  };
}

/** Coalesce repeated changes while the view is active, then commit the current
 * record before leaving this page or switching the session-specific key. */
function usePendingWorkbenchSave(
  save: () => void, delay: number, storage: WorkbenchStorage | null, scope?: string | null,
): void {
  const pending = useRef<(() => void) | null>(null);
  const flush = useCallback(() => {
    const current = pending.current;
    pending.current = null;
    current?.();
  }, []);

  useEffect(() => {
    const win = typeof window === 'undefined' ? null : window;
    win?.addEventListener?.('pagehide', flush);
    return () => {
      win?.removeEventListener?.('pagehide', flush);
      flush();
    };
  }, [storage, scope, flush]);

  useEffect(() => {
    pending.current = save;
    const timer = setTimeout(flush, delay);
    return () => clearTimeout(timer);
  }, [save, delay, flush]);
}

export function AgentWorkbenchView(props: AgentWorkbenchViewProps): React.JSX.Element {
  const tr = useT();
  const api = useMemo(() => props.api ?? createWorkbenchApi(), [props.api]);
  const storage = props.storage === undefined ? browserStorage() : props.storage;
  const location = props.location === undefined ? browserLocation() : props.location;
  const now = props.now ?? Date.now();
  const viewportWidth = useViewportWidth(props.viewportWidth);
  const appearanceTermStyle = useWorkbenchAppearanceRoot().appearance.termStyle;
  const rows = useWorkbenchRows(props.sessions);
  const initial = props.initialSessionId ?? preferredSessionId(props.sessions);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initial);
  const [layoutEnvelope, setLayoutEnvelope] = useState(() => {
    const loaded = initial ? loadWorkbenchLayout(initial, storage) : loadWorkbenchLayout('', null);
    // The global rail record wins; the per-session copy only survives as the
    // migration fallback for anyone whose width predates that record.
    const rail = loadWorkbenchRailPrefs(storage);
    return {
      sessionId: initial,
      layout: rail
        ? { ...loaded, railWidth: rail.railWidth, railCollapsed: rail.railCollapsed }
        : loaded,
    };
  });
  // Session management is the home surface — narrow layouts open on the list,
  // and only an explicit surface button moves to the workspace.
  const [mobilePage, setMobilePage] = useState<MobilePage>('sessions');
  const rootRef = useRef<HTMLElement | null>(null);
  const paneStackRef = useRef<HTMLDivElement | null>(null);
  const keyboardSelectionRef = useRef(false);
  const pendingSearchFocusRef = useRef(false);
  const previousFocusBeforeSearchRef = useRef<FocusableLike | null>(null);
  const pointerDownInTerminalRef = useRef(false);
  const pointerDownResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousInitialSessionId = useRef(props.initialSessionId);
  // effect 里要用「这一帧的 now」，但把 now 放进依赖会让 effect 每次渲染都跑
  // （props.now 缺省时它每次都是新的 Date.now()）。用 ref 顺手带过去。
  const nowRef = useRef(now);
  nowRef.current = now;
  // 从没点开过的会话，用挂载时刻当已读基线：页面打开之前就躺在那儿的旧会话不该
  // 报未读，打开之后才有新动静的才算。
  const baselineRef = useRef(now);

  const [dimension, setDimension] = useState<WorkbenchGroupDimension>(
    () => loadWorkbenchGroupDimension(storage) ?? 'status',
  );
  const [seenLedger, setSeenLedger] = useState<WorkbenchSeenLedger>(() => {
    const loaded = loadWorkbenchSeenLedger(storage);
    if (loaded) return loaded;
    // 首次没有账本：把当前快照全部记成已读。否则第一次打开工作台，满屏历史会话
    // 会因为「活动时间 > 空的已读时间」被一股脑判成未读。
    const seen: Record<string, number> = {};
    for (const session of props.sessions) {
      if (validWorkbenchSessionId(session.sessionId)) seen[session.sessionId] = now;
    }
    return pruneWorkbenchSeenLedger({ seen, unread: {} });
  });
  const previousStatusRef = useRef<Map<string, string>>(new Map());

  // Keeps the native chat pointed at whatever row is selected — always on, no
  // toggle. The follow itself is the row's own real anchor, not a scripted
  // open: the client gives a trusted click the standard chat panel, while an
  // open the page initiates (even a synthesised anchor click) is demoted to the
  // narrow attached container — that demotion was the "chat opens narrow" bug.

  // One terminal fills the workspace at a time; the row button toggles it.
  // Stacking panes in-page was the wrong model — Feishu owns multi-column
  // layout, and chat opens through it rather than inside this document.
  const [terminal, setTerminal] = useState<WorkbenchTerminalIntent | null>(null);
  const terminalSessionId = terminal?.sessionId ?? null;
  /** 这个身份是不是**恒可写**（平台所有者：没有租约可接管，也就没有只读模式）。
   *  它是身份级的事实，不随会话变，所以一旦从任意一块面板的回执里学到，就对整张
   *  列表生效：行内「终端」的说明不再写「只读」（P1-4：不改服务端，但也不要留一句
   *  与实际能力相反的文案）。 */
  const [fixedTerminalIdentity, setFixedTerminalIdentity] = useState(false);

  /** 行内「终端」按钮：只读打开 / 再点关闭。这条路**不产生接管意图**——接管统一
   *  走终端面板标题栏的「接管输入」（产品决策：行内不再提供接管捷径）。 */
  const toggleTerminal = (sessionId: string) => {
    setTerminal(current => toggleTerminalIntent(current, sessionId));
  };

  /** 面板回执：把它真实的模式记回意图里。只改回执那几个字段，不动 sessionId /
   *  generation —— 那两个决定面板的 key，被回执带着走就会无谓重挂，终端连接跟着断。 */
  const noteTerminalControlMode = useCallback((mode: TerminalPaneControlMode) => {
    if (mode.fixed) setFixedTerminalIdentity(true);
    setTerminal(current => receiveTerminalIntentMode(current, mode));
  }, []);

  const onFollowTerminal = useCallback((sessionId: string) => {
    setTerminal(current => followTerminalIntent(current, sessionId));
  }, []);

  const terminalFollowRef = useRef<DebouncedTerminalFollow | null>(null);
  if (!terminalFollowRef.current) {
    terminalFollowRef.current = createDebouncedTerminalFollow({
      delayMs: TERMINAL_FOLLOW_DEBOUNCE_MS,
      onFollow: onFollowTerminal,
    });
  }

  useEffect(() => () => {
    terminalFollowRef.current?.cancel();
    if (pointerDownResetTimerRef.current !== null) {
      clearTimeout(pointerDownResetTimerRef.current);
      pointerDownResetTimerRef.current = null;
    }
  }, []);

  // Drop the pane if its session vanished during snapshot reconciliation.
  const terminalSession = useMemo(
    () => rows.find(row => row.sessionId === terminalSessionId) ?? null,
    [rows, terminalSessionId],
  );

  const selected = useMemo(
    () => rows.find(session => session.sessionId === selectedSessionId) ?? null,
    [rows, selectedSessionId],
  );
  const selectedTitle = selected ? workbenchSessionTitle(selected) : '';
  const selectedHasPreview = !!selected && workbenchPreviewHref(selected) !== null;
  // Web only appears once the session has registered a dev-server port; an
  // always-present tab that opens an empty pane is worse than no tab.
  const mobileSurfaces = useMemo(() => (
    selectedHasPreview
      ? (['workspace', 'preview', 'info'] as const)
      : (['workspace', 'info'] as const)
  ), [selectedHasPreview]);

  const layout = layoutEnvelope.layout;
  // 外观（配色 / 明暗 / 终端渲染）挂载期间落到文档根上，离开工作台原样还回全站机制。
  const [appearanceSheetOpen, setAppearanceSheetOpen] = useState(false);
  const responsive = deriveResponsiveWorkbenchLayout(viewportWidth, layout);
  const forcedRailCollapsed = responsive.railCollapsed;
  const maxRailWidth = maxRailWidthForViewport(viewportWidth);
  const effectiveRailWidth = clampRailWidthForViewport(layout.railWidth, viewportWidth);
  const railWidth = forcedRailCollapsed ? WORKBENCH_RAIL_COLLAPSED : effectiveRailWidth;

  useEffect(() => {
    const changed = previousInitialSessionId.current !== props.initialSessionId;
    previousInitialSessionId.current = props.initialSessionId;
    if (!changed || props.initialSessionId === undefined) return;
    // 自身选择已经同步更新选中态，并通过 history.replaceState 写了 hash；外层
    // store 重渲染再把同一个 initialSessionId 传回来时，不能把正在等待的终端跟随
    // 当外部跳转取消。只有选中态还停在别处（真正的深链/外部路由变化）才取消。
    if (props.initialSessionId !== selectedSessionId) {
      terminalFollowRef.current?.cancel();
    }
    setSelectedSessionId(props.initialSessionId);
  }, [props.initialSessionId, selectedSessionId]);

  useEffect(() => {
    if (layoutEnvelope.sessionId === selectedSessionId) return;
    setLayoutEnvelope(current => {
      const loaded = selectedSessionId
        ? loadWorkbenchLayout(selectedSessionId, storage)
        : loadWorkbenchLayout('', null);
      return {
        sessionId: selectedSessionId,
        // Everything else comes from the session's own record, but the rail keeps
        // the width and collapsed state it had a moment ago — loading the next
        // session's copy is exactly what made the sidebar jump on every switch.
        layout: {
          ...loaded,
          railWidth: current.layout.railWidth,
          railCollapsed: current.layout.railCollapsed,
        },
      };
    });
  }, [layoutEnvelope.sessionId, selectedSessionId, storage]);

  // Switching to a session without a preview must not strand the user on an
  // empty Web page — fall back to the terminal surface.
  useEffect(() => {
    if (mobilePage === 'preview' && !selectedHasPreview) setMobilePage('workspace');
  }, [mobilePage, selectedHasPreview]);

  const saveLayout = useCallback(() => {
    if (layoutEnvelope.sessionId) saveWorkbenchLayout(layoutEnvelope.sessionId, layoutEnvelope.layout, storage);
  }, [layoutEnvelope, storage]);
  usePendingWorkbenchSave(saveLayout, LAYOUT_SAVE_DEBOUNCE_MS, storage, layoutEnvelope.sessionId);

  const saveRail = useCallback(() => {
    saveWorkbenchRailPrefs(storage, { railWidth: layout.railWidth, railCollapsed: layout.railCollapsed });
  }, [layout.railWidth, layout.railCollapsed, storage]);
  usePendingWorkbenchSave(saveRail, LAYOUT_SAVE_DEBOUNCE_MS, storage);

  // 未读主信号：实时侦测 starting/working/analyzing → idle 的跃迁。
  // 上一帧的状态只存在内存里，所以它只覆盖「页面开着」的这段时间；页面关着时
  // 发生的事由下面 unreadIds 里的活动时间兜底。当前选中的会话不标——你正看着它。
  useEffect(() => {
    const previous = previousStatusRef.current;
    const next = new Map<string, string>();
    const finished: string[] = [];
    for (const session of props.sessions) {
      const sessionId = session.sessionId;
      if (!validWorkbenchSessionId(sessionId)) continue;
      const status = String(session.status ?? '');
      next.set(sessionId, status);
      const before = previous.get(sessionId);
      if (before && BUSY_STATUSES.has(before) && status === 'idle' && sessionId !== selectedSessionId) {
        finished.push(sessionId);
      }
    }
    previousStatusRef.current = next;
    if (finished.length === 0) return;
    const at = nowRef.current;
    setSeenLedger(current => {
      const unread = { ...current.unread };
      for (const sessionId of finished) unread[sessionId] = at;
      return pruneWorkbenchSeenLedger({ seen: current.seen, unread });
    });
  }, [props.sessions, selectedSessionId]);

  const saveSeen = useCallback(() => { saveWorkbenchSeenLedger(storage, seenLedger); }, [seenLedger, storage]);
  usePendingWorkbenchSave(saveSeen, SEEN_SAVE_DEBOUNCE_MS, storage);

  /**
   * 两个信号合成最终的未读集合：
   * 1) 状态跃迁（主）：本次会话内侦测到 bot 干完活，unread 比 seen 新。
   * 2) 活动时间（兜底）：`lastMessageAt` 只在**入站**消息（用户/定时/触发器发进来的）
   *    时更新，bot 出站回复不会动它 —— 所以这条抓不到「bot 回复了」，它抓的是
   *    「页面关着的时候这个会话有过新动静」。两条职责不同，缺一不可。
   */
  const unreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const session of props.sessions) {
      const sessionId = session.sessionId;
      if (!validWorkbenchSessionId(sessionId) || sessionId === selectedSessionId) continue;
      // 已关闭的会话不会再有新回复，和 attentionSummary 的口径保持一致：
      // 否则它会顶着蓝点却待在「最近」组里，点和分组自相矛盾。
      if (session.status === 'closed') continue;
      const seenAt = seenLedger.seen[sessionId];
      const markedAt = seenLedger.unread[sessionId];
      // >= 而不是 >：点开会话时 unread 那条是被删掉的，不会留下陈旧标记，所以同
      // 一毫秒内「刚标未读」和「已读时间」撞上时，按未读算才不会漏提示。
      if (markedAt !== undefined && markedAt >= (seenAt ?? 0)) {
        ids.add(sessionId);
        continue;
      }
      if (sessionActivityAt(session) > (seenAt ?? baselineRef.current)) ids.add(sessionId);
    }
    return ids;
  }, [props.sessions, seenLedger, selectedSessionId]);

  /** 点开即已读。已读时间取 max(本地此刻, 该会话活动时间)：daemon 的钟可能比
   *  浏览器快，直接写本地 now 会让这一行刚点完就又被兜底规则判回未读。 */
  const markSessionSeen = (sessionId: string) => {
    if (!validWorkbenchSessionId(sessionId)) return;
    const session = props.sessions.find(row => row.sessionId === sessionId);
    const at = Math.max(nowRef.current, session ? sessionActivityAt(session) : 0);
    setSeenLedger(current => {
      if (current.seen[sessionId] === at && current.unread[sessionId] === undefined) return current;
      const unread = { ...current.unread };
      delete unread[sessionId];
      return pruneWorkbenchSeenLedger({ seen: { ...current.seen, [sessionId]: at }, unread });
    });
  };

  const changeDimension = (next: WorkbenchGroupDimension) => {
    setDimension(next);
    // 维度是一次显式选择，不像拖拽会连发，直接落盘即可。
    saveWorkbenchGroupDimension(storage, next);
  };

  const updateLayout = (patch: Partial<WorkbenchLayoutState>) => {
    setLayoutEnvelope(current => ({ ...current, layout: nextLayout(current.layout, patch) }));
  };

  /** 选中这件事本身：未读、选中态、路由。**不碰终端面板** —— 面板怎么动由调用方
   *  在同一次交互里一次性决定。
   *
   *  拆开是 P1-1 的修法：以前行内「终端」先调 selectSession（把面板迁到新会话并
   *  压成只读）、再调 toggleTerminal 判断开关，于是「A 的终端开着 → 点 B 行的
   *  终端」在第二步看到的已经是「B 且只读」，与这次点击的意图刚好相等，被判成同
   *  按钮二次点击 → 面板被关掉。选中与面板意图必须一次落定，中间不留可被误读的
   *  中间态。 */
  const commitSelection = (sessionId: string) => {
    markSessionSeen(sessionId);
    setSelectedSessionId(sessionId);
    const hash = buildWorkbenchHash('main', sessionId);
    if (props.onRouteChange) props.onRouteChange(hash);
    else if (typeof window !== 'undefined') window.history.replaceState(window.history.state, '', hash);
  };

  /** 普通选中（行点击 / j-k 键盘选择 / 路由选中）。
   *  键盘快速切换对终端 iframe 重挂引入 150ms 防抖；鼠标行点击即时跟随。 */
  const selectSession = (sessionId: string, options?: { debounceTerminal?: boolean }) => {
    commitSelection(sessionId);
    // The session list is the primary surface — picking a row must not navigate
    // away from it on narrow layouts. Only an explicit surface button moves to
    // the workspace.
    // An already-open terminal follows the selection instead of staying pinned
    // to the previous session —— 但只跟到**只读**。接管意图属于「你在那一行按下
    // 接管」的那个会话，普通选中不是要写权限的表示；让它跟着漂到新会话，就等于替
    // 用户对一个他只是点开看看的会话发起接管。
    if (options?.debounceTerminal) {
      terminalFollowRef.current?.schedule(sessionId);
    } else {
      terminalFollowRef.current?.followNow(sessionId);
    }
  };

  /** 行内「终端」：选中 + 只读打开终端面板，一次原子更新（零延迟并取消键盘防抖）。 */
  const openSessionTerminal = (sessionId: string) => {
    terminalFollowRef.current?.cancel();
    commitSelection(sessionId);
    toggleTerminal(sessionId);
    setMobilePage('workspace');
  };

  /** 搜索框回车：选中首条匹配会话并立即打开其终端（已打开同一会话时保持开启不误关）。 */
  const openSessionTerminalFromSearch = (sessionId: string) => {
    terminalFollowRef.current?.cancel();
    commitSelection(sessionId);
    setTerminal(current => (current && current.sessionId === sessionId
      ? current
      : openTerminalIntent(sessionId)));
    setMobilePage('workspace');
  };

  const closeTerminal = () => {
    terminalFollowRef.current?.cancel();
    setTerminal(null);
  };

  const resizeRail = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    // React nulls currentTarget once the handler returns, so grab the separator now.
    const separator = event.currentTarget;
    // Without capture the pointer slides into the terminal iframe and the moves
    // are delivered to that document instead — the drag simply stops following.
    separator.setPointerCapture?.(event.pointerId);
    const root = rootRef.current;
    root?.classList.add('is-rail-dragging');
    const startX = event.clientX;
    const startWidth = effectiveRailWidth;
    const savedPreference = layout.railWidth;
    // Coalesce to one state update per frame: a setState per pointermove re-rendered
    // the whole page and, with the old effect, wrote localStorage on every pixel.
    let pendingX = startX;
    let appliedX = startX;
    let frame = 0;
    const apply = () => {
      frame = 0;
      appliedX = pendingX;
      const nextWidth = computeResizedRailWidth({
        startWidth,
        deltaX: appliedX - startX,
        viewportWidth,
        currentPreference: savedPreference,
      });
      if (nextWidth !== null) updateLayout({ railWidth: nextWidth });
    };
    const move = (next: PointerEvent) => {
      pendingX = next.clientX;
      if (frame === 0) frame = window.requestAnimationFrame(apply);
    };
    const stop = () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      // Land on the last sample even when the pointer came to rest between frames.
      if (pendingX !== appliedX) apply();
      root?.classList.remove('is-rail-dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      separator.removeEventListener('lostpointercapture', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    // Losing capture (element detached, browser-cancelled gesture) never reaches
    // pointerup, and the dragging class must come off there too.
    separator.addEventListener('lostpointercapture', stop);
  };

  const railKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextWidth = computeResizedRailWidth({
      startWidth: effectiveRailWidth,
      deltaX: event.key === 'ArrowLeft' ? -8 : 8,
      viewportWidth,
      currentPreference: layout.railWidth,
    });
    if (nextWidth !== null) updateLayout({ railWidth: nextWidth });
  };

  // P1-18：收起态和它的恢复入口必须同生共死。
  // 折叠开关以前只在 full step（≥1280）渲染，可 620–1279 这两档照样沿用持久化的
  // railCollapsed——在宽屏收起、再到中等视口重开页面，剩下的就只有一条点不动的窄条：
  // 选不了会话，也没有任何办法把列表叫回来。开关改成整个桌面档位都给（收不收起本来
  // 就是「用户在任何尺寸下自己的选择」，见 deriveResponsiveWorkbenchLayout 的注释），
  // 收起态再从「有没有开关」推导：没有恢复入口就不许收起，这条死路在结构上就拼不出来。
  const railToggle = responsive.mode === 'desktop'
    ? () => updateLayout({ railCollapsed: !layout.railCollapsed })
    : undefined;
  const railCollapsed = Boolean(railToggle) && forcedRailCollapsed;

  useEffect(() => {
    if (railCollapsed || !pendingSearchFocusRef.current) return undefined;
    pendingSearchFocusRef.current = false;
    let cancelled = false;
    const focusSearch = () => {
      if (cancelled) return;
      rootRef.current?.querySelector<HTMLInputElement>('.wb-session-search input')?.focus();
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(focusSearch);
      return () => {
        cancelled = true;
        window.cancelAnimationFrame(frame);
      };
    }
    const timer = setTimeout(focusSearch, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [railCollapsed]);

  const handleRootKeyDownCapture = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!isSessionListNavigationKey(event)) return;
    keyboardSelectionRef.current = true;
    queueMicrotask(() => {
      keyboardSelectionRef.current = false;
    });
  };

  const rootKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    keyboardSelectionRef.current = false;
    const searchAction = classifySearchInputKey(event);
    if (searchAction === 'escape') {
      event.preventDefault();
      const target = event.target as ElementLike | null;
      const searchLabel = target?.closest?.('.wb-session-search')
        ?? (rootRef.current?.querySelector?.('.wb-session-search') as ElementLike | null);
      const clearButton = searchLabel?.querySelector?.('button') ?? null;
      clearButton?.click?.();
      const restoreTarget = resolveSearchEscapeFocusTarget({
        previousFocus: previousFocusBeforeSearchRef.current,
        searchInput: target,
        root: rootRef.current,
      });
      previousFocusBeforeSearchRef.current = null;
      if (restoreTarget) {
        restoreTarget.focus();
      } else {
        target?.blur?.();
      }
      return;
    }
    if (searchAction === 'enter') {
      event.preventDefault();
      const target = event.target as ElementLike | null;
      const query = typeof target?.value === 'string' ? target.value : '';
      const firstSessionId = resolveFirstMatchingSessionId({
        root: rootRef.current,
        sessions: rows,
        query,
        dimension,
        unreadIds,
        now: nowRef.current,
      });
      if (firstSessionId) {
        previousFocusBeforeSearchRef.current = null;
        openSessionTerminalFromSearch(firstSessionId);
      }
      return;
    }
    if (isSearchShortcutKey(event)) {
      event.preventDefault();
      const active: unknown = typeof document !== 'undefined' ? document.activeElement : null;
      const candidate = isFocusableElement(active)
        ? active
        : (isFocusableElement(event.target) ? event.target : null);
      previousFocusBeforeSearchRef.current = candidate;
      if (railCollapsed && railToggle) {
        pendingSearchFocusRef.current = true;
        updateLayout({ railCollapsed: false });
        return;
      }
      rootRef.current?.querySelector<HTMLInputElement>('.wb-session-search input')?.focus();
    }
  };

  const rootKeyDownRef = useRef(rootKeyDown);
  rootKeyDownRef.current = rootKeyDown;

  // 侧栏折叠/首次进入时焦点可能在 body 上，事件目标不在 <main> 内，React 的根级
  // onKeyDown 收不到。只补这种「页面级焦点」事件；焦点已在工作台内时仍由上面的
  // React 处理器负责，避免同一次按键处理两遍。
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const root = rootRef.current;
      if (root && typeof root.contains === 'function' && root.contains(target as Node | null)) return;
      if (target !== document.body && target !== document.documentElement && target !== document) return;
      rootKeyDownRef.current(event as unknown as ReactKeyboardEvent<HTMLElement>);
    };
    document.addEventListener('keydown', onDocumentKeyDown);
    return () => document.removeEventListener('keydown', onDocumentKeyDown);
  }, []);

  const markTerminalPointerDown = () => {
    pointerDownInTerminalRef.current = true;
    if (pointerDownResetTimerRef.current !== null) {
      clearTimeout(pointerDownResetTimerRef.current);
    }
    pointerDownResetTimerRef.current = setTimeout(() => {
      pointerDownResetTimerRef.current = null;
      pointerDownInTerminalRef.current = false;
    }, 0);
  };

  const handlePaneStackFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
    const restore = shouldRestoreStolenTerminalFocus({
      target: event.target,
      relatedTarget: event.relatedTarget,
      pointerDownInTerminal: pointerDownInTerminalRef.current,
      terminalContainer: paneStackRef.current,
    });
    if (!restore) return;
    try {
      restore.focus({ preventScroll: true });
    } catch {
      try { restore.focus(); } catch { /* ignore non-DOM host */ }
    }
  };

  const rootStyle = {
    '--wb-rail-width': `${railWidth}px`,
  } as CSSProperties;
  const linkStatus = props.linkedSession && props.linkedSession.id === selectedSessionId && props.linkedSession.phase !== 'found'
    ? props.linkedSession : null;

  const sessionList = (
    <WorkbenchSessionList
      sessions={rows}
      selectedSessionId={selectedSessionId}
      linkedSessionId={props.linkedSession?.id}
      collapsed={railCollapsed}
      locale={props.locale}
      now={now}
      online={props.online}
      chatFollowNavigates={responsive.mode !== 'mobile'}
      // 桌面和移动两条渲染路径共用这一个 sessionList 常量，未读和维度天然同步。
      unreadIds={unreadIds}
      dimension={dimension}
      onDimensionChange={changeDimension}
      onSeen={markSessionSeen}
      // P1-4：定位是 POST /locate 的入口，只有 canLocate 的身份才渲染（H5/平台
      // 身份的 capability 表没有 /locate，点了只会 401）。不传即整体不渲染按钮。
      onLocate={props.capabilities.canLocate ? sessionId => api.locateSession(sessionId) : undefined}
      // 行内按钮的文案要跟这个身份真实的能力一致：恒可写身份点开就是可输入的终端，
      // 再写「打开只读终端」就是明着说反话。
      fixedTerminal={fixedTerminalIdentity}
      // 有写在途时禁用这一行的终端按钮：标题栏的 takeover/release 还没回执时把
      // 面板关掉，第一条的租约反而没有任何面板在管。
      terminalBusySessionId={terminal?.busy ? terminal.sessionId : null}
      // 手机上列表页就是首屏，外观入口在它的顶栏（桌面走工作区头部的 ⋯ 菜单）。
      onOpenAppearance={responsive.mode === 'mobile' ? () => setAppearanceSheetOpen(true) : undefined}
      onSelect={sessionId => {
        const fromKeyboard = keyboardSelectionRef.current;
        keyboardSelectionRef.current = false;
        // Touch layouts drill in on tap; pointer layouts keep selection and
        // workspace independent so the list stays usable while reading a pane.
        if (responsive.mode === 'mobile') {
          terminalFollowRef.current?.cancel();
          commitSelection(sessionId);
          // 钻进工作区是「打开看看」，不是要写权限：手机端一律只读打开。
          // 已经开在这个会话上就原样留着——重新开一次只会白白重挂 iframe、断掉
          // 终端连接。
          setTerminal(current => (current && current.sessionId === sessionId
            ? current
            : openTerminalIntent(sessionId)));
          setMobilePage('workspace');
          // Chat is a full-screen page on a phone. Following the selection here
          // would hand the user to Feishu at the same moment they asked to open
          // the workspace — two destinations for one tap. Chat stays an explicit
          // action from the row's own button.
          return;
        }
        selectSession(sessionId, { debounceTerminal: fromKeyboard });
        // Chat-follow rides the row's own anchor (a trusted click the client
        // honours with the standard panel); nothing to script from here.
      }}
      onOpenTerminal={openSessionTerminal}
      onToggleCollapsed={railToggle}
    />
  );

  const workspace = selected ? (
    <section className="wb-workspace" aria-label={tr('workbench.workspace.aria', { title: selectedTitle })}>
      <header className="wb-workspace-header">
        <div className="wb-workspace-title">
          <span>
            <strong title={selectedTitle}>{selectedTitle}</strong>
            <small>{selected.botName || selected.larkAppId ? botDisplayName(selected) : 'Bot'} · {selected.cliId || tr('workbench.common.unknown')} · {selected.repoName || tr('workbench.workspace.noRepo')}</small>
          </span>
        </div>
        <div className="wb-workspace-controls">
          {terminalSession ? (
            <button
              type="button"
              className="wb-layout-level wb-terminal-toggle"
              aria-pressed="true"
              title={tr('workbench.workspace.closeTerminalTitle')}
              onClick={closeTerminal}
            >{tr('workbench.workspace.closeTerminal')}</button>
          ) : null}
          {/* 手机上不重复给入口：列表页顶栏的 ◐ 已经直达同一块面板（底部 sheet）。 */}
          {responsive.mode !== 'mobile'
            ? <WorkbenchAppearanceMenu standingLink={props.manageAuthed === true} api={api} />
            : null}
        </div>
      </header>
      <div
        ref={paneStackRef}
        className="wb-pane-stack"
        onPointerDownCapture={markTerminalPointerDown}
        onFocus={handlePaneStackFocus}
      >
        {terminalSession ? (
          <TerminalPane
            // generation 进 key：行内「终端」把一块已接管的面板降回只读时必须真的
            // 重挂，面板里那个一次性的开场意图才会重新兑现（只读意图靠它把还攥着的
            // 租约还回去）。回执刷新 controlled / fixed 时 key 不变，面板不重挂，
            // 终端连接也就不会被一次徽标更新打断。
            key={`${terminalSession.sessionId}:${terminal?.generation ?? 0}`}
            session={terminalSession}
            api={api}
            authenticated={props.authenticated}
            capabilities={props.capabilities}
            now={now}
            location={location}
            // 行内打开一律是只读意图：面板挂上来时把上一轮标题栏接管留下的租约
            // 还回去。接管只由标题栏的「接管输入」发起。
            autoTakeControl={false}
            onControlModeChange={noteTerminalControlMode}
          />
        ) : (
          <div className="wb-pane-placeholder" role="status">
            <span aria-hidden="true">›_</span>
            <p>{tr('workbench.workspace.terminalPlaceholder')}</p>
          </div>
        )}
      </div>
    </section>
  ) : (
    <section className="wb-workspace wb-no-selection" aria-live="polite">
      <span aria-hidden="true">⌁</span>
      <h2>{selectedSessionId ? tr('workbench.workspace.sessionNotFound') : tr('workbench.workspace.selectSession')}</h2>
      <p>{selectedSessionId ? tr('workbench.workspace.sessionNotFoundDesc') : tr('workbench.workspace.selectSessionDesc')}</p>
    </section>
  );

  return (
    <main
      ref={rootRef}
      className={`agent-workbench-page${linkStatus ? ' has-link-status' : ''}`}
      data-surface="appCenter"
      // 终端容器自己带 wb-term-reader / wb-term-classic；根上再挂一份，是给它的祖先
      // （面板外留白、移动端下钻容器）留的选择器钩子，省掉一层 :has()。
      data-term-style={appearanceTermStyle}
      data-responsive-step={responsive.step}
      data-demo={props.demo ? 'true' : undefined}
      style={rootStyle}
      onKeyDownCapture={handleRootKeyDownCapture}
      onKeyDown={rootKeyDown}
    >
      {linkStatus ? <div className="wb-linked-session-status"><WorkbenchLinkedSessionNotice link={linkStatus} /></div> : null}
      {responsive.mode === 'mobile' ? (
        // Drill-down, not tabs. When this page is pinned into Feishu's own
        // mobile tab bar, a second in-page bar would stack two navigations and
        // eat terminal height. The list is the home level; a session pushes a
        // workspace with an explicit back control.
        <div className="wb-mobile-stack">
          {mobilePage === 'sessions' ? sessionList : (
            <div className="wb-mobile-detail">
              <div className="wb-mobile-detail-bar">
                <button type="button" className="wb-mobile-back" onClick={() => setMobilePage('sessions')}>{tr('workbench.mobile.backToSessions')}</button>
                {selected ? (
                  <span className="wb-mobile-detail-title" title={selectedTitle}>
                    {selectedTitle}
                  </span>
                ) : null}
                <span className="wb-mobile-detail-seg">
                  {mobileSurfaces.map(page => (
                    <button
                      key={page}
                      type="button"
                      aria-current={mobilePage === page ? 'page' : undefined}
                      onClick={() => setMobilePage(page)}
                    >{page === 'workspace' ? tr('workbench.mobile.tab.terminal') : page === 'preview' ? tr('workbench.mobile.tab.web') : tr('workbench.mobile.tab.info')}</button>
                  ))}
                </span>
              </div>
              {mobilePage === 'info' && selected
                ? <main className="wb-mobile-info"><WorkbenchInfo session={selected} /></main>
                : mobilePage === 'preview' && selected
                  ? (
                    <main className="wb-mobile-preview">
                      <WebPane session={selected} api={api} authenticated={props.authenticated} capabilities={props.capabilities} now={now} />
                    </main>
                  )
                  : workspace}
            </div>
          )}
          <WorkbenchAppearanceSheet
            open={appearanceSheetOpen}
            onClose={() => setAppearanceSheetOpen(false)}
            // owner 在手机浏览器里同样能自取常驻链接（入口挂在这块 sheet 里）。
            standingLink={props.manageAuthed === true}
            api={api}
          />
        </div>
      ) : (
        <div className={`wb-desktop-layout${railCollapsed ? ' is-rail-collapsed' : ''}${terminalSession ? '' : ' is-terminal-closed'}`}>
          {sessionList}
          {!railCollapsed ? (
            <button
              type="button"
              className="wb-rail-separator"
              role="separator"
              aria-label={tr('workbench.rail.resizeAria')}
              aria-orientation="vertical"
              aria-valuemin={WORKBENCH_RAIL_MIN}
              aria-valuemax={maxRailWidth}
              aria-valuenow={effectiveRailWidth}
              onPointerDown={resizeRail}
              onKeyDown={railKeyDown}
            ><span aria-hidden="true">⋮</span></button>
          ) : null}
          {workspace}
        </div>
      )}
    </main>
  );
}
