import type React from 'react';
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  WORKBENCH_GROUP_DIMENSIONS,
  attentionSummary,
  flattenWorkbenchGroups,
  groupWorkbenchSessionsForDimension,
  isWorkbenchGroupDimension,
  sessionActivityAt,
  workbenchGroupDimensionLabel,
  workbenchSessionKind,
  workbenchSessionTitle,
  workbenchWorkspaceBucket,
  workbenchWorkspaceDetail,
  type WorkbenchGroupDimension,
  type WorkbenchListItem,
  type WorkbenchSessionGroup,
  type WorkbenchSessionKind,
  type WorkbenchSessionRow,
} from './agent-workbench-model.js';
import {
  WORKBENCH_VIRTUAL_OVERSCAN_PX,
  buildVirtualPositions,
  computeVirtualRange,
  formatWorkbenchRelativeTimeCached,
  virtualRangeEqual,
  type VirtualRange,
} from './agent-workbench-virtual-window.js';
import {
  loadWorkbenchCollapsedGroups,
  saveWorkbenchCollapsedGroups,
  type WorkbenchStorage,
} from './agent-workbench-storage.js';
import { buildChatAppLink } from './agent-workbench-chat.js';
import { botDisplayName, chatDisplayTitle, nameMapsVersion, sessionRuntimeLabel, sessionTitleTooltip, subscribeNameMaps, t } from './ui.js';
import { useDashboardLocale, useStoreSelector, useT } from './react-hooks.js';
import { useClosedHistorySearch } from './closed-history-search.js';
import { normalizeSessionSearchQuery, store } from './store.js';
import { SessionContentSearchNotice } from './session-content-search-notice.js';

/** 行操作按钮用短文字，不用图标——图标要靠猜，两个字直接说清楚做什么。 */

/** 与服务端 locateLimiter 对齐的按钮侧冷却；成功态只是短暂的视觉确认。 */
const LOCATE_COOLDOWN_MS = 30_000;
const LOCATE_SUCCESS_MS = 2_000;

/** 429 会把还需等待的秒数挂在错误对象上（WorkbenchApiError.retryAfterSeconds）。
 *  这里刻意用鸭子类型读取，避免展示组件反向依赖 api 模块。 */
function locateRetryAfterMs(error: unknown): number | null {
  const seconds = Number((error as { retryAfterSeconds?: unknown } | null | undefined)?.retryAfterSeconds);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, LOCATE_COOLDOWN_MS) : null;
}

function locateErrorText(error: unknown, tr: typeof t = t): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.trim() || tr('workbench.common.unknownError');
}

/** 会话类型徽标文案。键与 workbenchSessionKind 的返回值一一对应。 */
function kindCopy(kind: WorkbenchSessionKind, tr: typeof t): { label: string; title: string } {
  switch (kind) {
    case 'thread': return { label: tr('workbench.kind.thread'), title: tr('workbench.kind.threadTitle') };
    case 'group': return { label: tr('workbench.kind.group'), title: tr('workbench.kind.groupTitle') };
    case 'p2p': return { label: tr('workbench.kind.p2p'), title: tr('workbench.kind.p2pTitle') };
  }
}

/** 行前的状态记号。分组名本身由 model 给（动态维度下就是机器人名/会话名），
 *  这里只留图标，避免同一份文案在两处各写一遍、日子久了对不上。 */
const GROUP_ICON: Record<WorkbenchSessionGroup, string> = {
  'needs-you': '!',
  active: '●',
  recent: '↺',
};

/** 没传 unreadIds 或无全文命中时共用空集合，memo 依赖才不会每次渲染都变。 */
const NO_UNREAD: ReadonlySet<string> = new Set<string>();
const EMPTY_CONTENT_IDS: ReadonlySet<string> = new Set<string>();

/** 折叠状态是浏览器本地的一句偏好，列表自己读写（工作台和会话坞共用同一份）。
 *  没有 window（组件测试跑在 node 上）就当没存过，一切照常展开。 */
function browserStorage(): WorkbenchStorage | null {
  if (typeof window === 'undefined') return null;
  try { return window.localStorage; } catch { return null; }
}

/** 分组头的图标：动态维度（机器人/会话/CLI）的组没有语义颜色，用中性圆点。 */
function headerIcon(item: Extract<WorkbenchListItem, { kind: 'header' }>): string {
  if (item.isNeedsYou) return GROUP_ICON['needs-you'];
  if (item.groupKey === 'active') return GROUP_ICON.active;
  if (item.groupKey === 'recent') return GROUP_ICON.recent;
  return '·';
}

/** 只有这三个保留 key 才允许拼进 class 名——bot/chat/cli 的组名是数据里的自由
 *  文本，绝不能直接拼类名。「待你处理」保留红色高亮，其余组走 .wb-session-group 默认色。 */
function headerClassName(item: Extract<WorkbenchListItem, { kind: 'header' }>): string {
  if (item.isNeedsYou) return 'wb-session-group wb-session-group-needs-you';
  if (item.groupKey === 'active') return 'wb-session-group wb-session-group-active';
  if (item.groupKey === 'recent') return 'wb-session-group wb-session-group-recent';
  return 'wb-session-group';
}

/** The one chat-opening element every Workbench surface shares. It must stay
 *  a plain anchor with exactly these semantics — the Dashboard's session page
 *  proved this shape (a real user click on target=_blank rel=noopener) is the
 *  only unsigned dispatch the Feishu client gives standard treatment; every
 *  scripted variant (window.open, hidden .click(), enterChat) gets demoted. */
function FeishuChatAnchor(props: {
  href: string;
  className: string;
  title?: string;
  ariaLabel: string;
  onActivate?: () => void;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <a
      className={props.className}
      href={props.href}
      target="_blank"
      rel="noopener"
      title={props.title}
      aria-label={props.ariaLabel}
      onClick={event => {
        event.stopPropagation();
        props.onActivate?.();
      }}
    >{props.children}</a>
  );
}

interface WorkbenchGroupHeaderRowProps {
  groupKey: string;
  label: string;
  count: number;
  detail?: string;
  collapsed: boolean;
  icon: string;
  className: string;
  top: number;
  height: number;
  uiLocale: string;
  tr: typeof t;
  onToggleGroup: (groupKey: string) => void;
}

const WorkbenchGroupHeaderRow = memo(function WorkbenchGroupHeaderRow(
  props: WorkbenchGroupHeaderRowProps,
): React.JSX.Element {
  const { groupKey, label, count, detail, collapsed, icon, className, top, height, tr, onToggleGroup } = props;
  const style = useMemo(() => ({ top, height }), [top, height]);
  return (
    <button
      type="button"
      className={`${className} wb-session-group-toggle`}
      style={style}
      aria-expanded={!collapsed}
      title={detail || (collapsed
        ? tr('workbench.list.expandGroup', { label })
        : tr('workbench.list.collapseGroup', { label }))}
      onClick={() => onToggleGroup(groupKey)}
    >
      <span className="wb-session-group-caret" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
      <span aria-hidden="true">{icon}</span>
      <strong>{label}</strong>
      <span>{count}</span>
    </button>
  );
});

export interface WorkbenchSessionItemRowProps {
  session: WorkbenchSessionRow;
  group: WorkbenchSessionGroup;
  top: number;
  height: number;
  selected: boolean;
  unread: boolean;
  stacked: boolean;
  showWorkspace: boolean;
  chatFollowNavigates: boolean;
  hasOpenTerminal: boolean;
  fixedTerminal: boolean;
  terminalBusy: boolean;
  hasLocate: boolean;
  locatePending: boolean;
  locateCoolingSeconds: number;
  locateJustSent: boolean;
  locateFailure: string | undefined;
  timeLocale: string;
  uiLocale: string;
  now: number | undefined;
  tr: typeof t;
  onSelect: (sessionId: string) => void;
  onOpenTerminal: (sessionId: string) => void;
  onSeen: (sessionId: string) => void;
  onStartLocate: (sessionId: string) => void;
}

export const WorkbenchSessionItemRow = memo(function WorkbenchSessionItemRow(
  props: WorkbenchSessionItemRowProps,
): React.JSX.Element {
  const {
    session,
    group,
    top,
    height,
    selected,
    unread,
    stacked,
    showWorkspace,
    chatFollowNavigates,
    hasOpenTerminal,
    fixedTerminal,
    terminalBusy,
    hasLocate,
    locatePending,
    locateCoolingSeconds,
    locateJustSent,
    locateFailure,
    timeLocale,
    now,
    tr,
    onSelect,
    onOpenTerminal,
    onSeen,
    onStartLocate,
  } = props;
  const style = useMemo(() => ({ top, height }), [top, height]);
  const title = workbenchSessionTitle(session);
  const { chat, runtime, agent, details } = sessionSecondary(session);
  const workspace = showWorkspace ? workbenchWorkspaceBucket(session, tr).label : '';
  const identity = (
    <>
      {agent && <span className="wb-session-agent">{agent}</span>}
      {runtime.text && <span className="wb-session-runtime" title={runtime.hint}>{runtime.text}</span>}
    </>
  );
  const unreadReason = tr('workbench.session.unreadReason');
  // attention 理由优先——它说的是「卡住了」，比「有新回复」重要得多。
  const reason = attentionSummary(session, tr) ?? (unread ? unreadReason : null);
  const statusText = group === 'needs-you'
    ? tr('workbench.group.needsYou')
    : group === 'active'
      ? session.status
      : tr('workbench.group.recent');
  const chatHref = session.feishuChatLink
    || (session.chatId ? buildChatAppLink(session.chatId) : null);
  const kind = workbenchSessionKind(session);
  const kindBadge = kind ? kindCopy(kind, tr) : null;
  // 类型徽标保留单聊；话题操作只取决于会话范围，不取决于聊天类型。
  const isThread = session.scope === 'thread';
  const activityAt = sessionActivityAt(session);
  const cooling = locateCoolingSeconds > 0;

  const copy = (
    <>
      <span className="wb-session-title" title={sessionTitleTooltip(session, title)}>{title}</span>
      <span className="wb-session-meta" title={details}>
        {kind && kindBadge ? (
          <span className={`wb-session-kind is-${kind}`} title={kindBadge.title}>
            {kindBadge.label}
          </span>
        ) : null}
        {reason && <span className="wb-session-reason" title={reason}>{reason}</span>}
        {(chat || workspace) && (
          <span className="wb-session-chat" title={workspace ? workbenchWorkspaceDetail(session, tr) : chat}>
            {[workspace, chat].filter(Boolean).join(' · ')}
          </span>
        )}
        {!stacked && identity}
        {!chat && !workspace && !agent && !runtime.text && !reason && <span>{session.sessionId}</span>}
        {unread ? <span className="wb-unread-dot" role="img" aria-label={unreadReason} /> : null}
        <time dateTime={new Date(activityAt).toISOString()}>
          {formatWorkbenchRelativeTimeCached(activityAt, now, timeLocale)}
        </time>
      </span>
      {stacked && <span className="wb-session-meta wb-session-extra" title={details}>{identity}</span>}
    </>
  );

  return (
    <div
      id={sessionOptionId(session.sessionId)}
      className={`wb-session-row wb-session-row-${group}${selected ? ' is-selected' : ''}${unread ? ' is-unread' : ''}`}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-label={`${title}. ${statusText}${reason ? `. ${reason}` : ''}`}
      aria-description={details}
      style={style}
      onClick={() => onSelect(session.sessionId)}
    >
      <span className="wb-session-state-mark" aria-hidden="true">{GROUP_ICON[group]}</span>
      {!chatFollowNavigates || !chatHref ? (
        <span className="wb-session-copy">{copy}</span>
      ) : (
        <FeishuChatAnchor
          className="wb-session-copy wb-session-copy-link"
          href={chatHref}
          ariaLabel={tr('workbench.row.selectAndOpenChatAria', { title })}
          onActivate={() => onSelect(session.sessionId)}
        >{copy}</FeishuChatAnchor>
      )}
      {hasOpenTerminal ? (
        <span className="wb-session-row-actions">
          {/* A real anchor, not a scripted open: handing the AppLink
              to the browser lets the Feishu client claim it and place
              the chat in its own panel, leaving this page untouched.
              This is exactly how the Dashboard's own "open chat"
              control has always worked. */}
          {chatHref ? (
            <FeishuChatAnchor
              className="wb-session-row-action is-chat"
              href={chatHref}
              title={tr('workbench.row.openChatTitle')}
              ariaLabel={tr('workbench.row.openChatAria', { title })}
              // 去飞书看聊天就是看过了；但不动选中态——移动端选中会直接
              // 钻进工作区，一次点击给两个目的地。
              onActivate={() => onSeen(session.sessionId)}
            >{tr('workbench.row.chat')}</FeishuChatAnchor>
          ) : null}
          {/* 原「定位」语义不变：让 bot 在原话题里 @ owner，用户通过
              消息通知回到话题；写能力与 30 秒冷却也继续沿用。 */}
          {isThread && hasLocate ? (() => {
            const label = locatePending ? tr('workbench.row.locatingAria')
              : locateFailure ? (cooling
                ? tr('workbench.row.locateFailedRetry', { error: locateFailure, seconds: locateCoolingSeconds })
                : tr('workbench.row.locateFailed', { error: locateFailure }))
              : cooling ? tr('workbench.row.locateSentCooldown', { seconds: locateCoolingSeconds })
              : tr('workbench.row.locateTitle');
            return (
              <button
                type="button"
                className={`wb-session-row-action is-locate${locateJustSent ? ' is-located' : ''}`}
                title={label}
                aria-label={`${label} — ${title}`}
                disabled={locatePending || cooling}
                onClick={event => {
                  event.stopPropagation();
                  onSeen(session.sessionId);
                  onStartLocate(session.sessionId);
                }}
              >{locatePending ? tr('workbench.row.locating') : locateJustSent ? tr('workbench.row.located') : cooling && locateFailure ? tr('workbench.row.locateRetryLater') : tr('workbench.row.locate')}</button>
            );
          })() : null}
          {/* 「跳转」是新增的只读入口，仅在服务端已经拿到原生 `omt_`
              话题 id 时渲染；不能把 `om_` 路由锚点伪造成原话题链接。 */}
          {isThread && session.feishuThreadLink ? (
            <FeishuChatAnchor
              className="wb-session-row-action is-jump"
              href={session.feishuThreadLink}
              title={tr('workbench.row.jumpTitle')}
              ariaLabel={tr('workbench.row.jumpAria', { title })}
              onActivate={() => onSeen(session.sessionId)}
            >{tr('workbench.row.jump')}</FeishuChatAnchor>
          ) : null}
          {/* 行内只剩「终端」这一个终端入口（产品决策：接管统一走终端
              面板标题栏的「接管输入」，那条链路是唯一知道自己真实模式
              的地方；行内再摆一个接管捷径只是同一件事的第二条路）。 */}
          {(() => {
            // 恒可写身份点开就能输入，这里再写「只读」等于说反话；
            // 普通身份的「终端」确实是只读打开（面板会把攥着的租约
            // 还回去），照旧说清楚。
            const label = fixedTerminal
              ? tr('workbench.row.openWritableTerminalTitle')
              : tr('workbench.row.openReadonlyTerminalTitle');
            return (
              <button
                type="button"
                className="wb-session-row-action is-terminal"
                title={label}
                aria-label={`${label} — ${title}`}
                disabled={terminalBusy}
                onClick={event => {
                  // The row itself selects; without this the click would
                  // also bubble and fire a redundant selection.
                  event.stopPropagation();
                  onOpenTerminal(session.sessionId);
                }}
              >{tr('workbench.row.terminal')}</button>
            );
          })()}
        </span>
      ) : null}
    </div>
  );
});

export interface WorkbenchSessionListProps {
  sessions: readonly WorkbenchSessionRow[];
  selectedSessionId: string | null;
  linkedSessionId?: string | null;
  collapsed?: boolean;
  locale?: string;
  now?: number;
  /** Drives the live/last-snapshot dot in the list heading — the page-level
   *  status bar that used to carry it is gone. */
  online?: boolean;
  onSelect(sessionId: string): void;
  onToggleCollapsed?(): void;
  /** Row-level shortcut: jump straight to the session's terminal instead of
   *  selecting the session and then hunting for the layout control. 行内只有
   *  这一个终端入口（只读打开 / 再点关闭）——接管统一走终端面板标题栏的
   *  「接管输入」，行内不再提供接管捷径。 */
  onOpenTerminal?(sessionId: string): void;
  /** 恒可写身份（平台所有者）：「终端」按钮点开就是可输入的终端，说明文案不能
   *  再写「只读」（P1-4：宁可不提只读，也不留一句与实际能力相反的话）。 */
  fixedTerminal?: boolean;
  /** 这个会话的终端面板有写请求在途：行内「终端」此刻禁用，连点不会在 POST
   *  回执前把面板关掉、留下一条没人管的写租约。 */
  terminalBusySessionId?: string | null;
  /** 话题会话专用：让 bot 在原话题里 @ 会话拥有者，用户点通知即可跳回话题。
   *  不传则不渲染定位按钮（dock 等精简形态就是这么用的）。 */
  onLocate?(sessionId: string): Promise<void>;
  /** Chat-follow renders each row's main surface as a real chat anchor, so the
   *  open is the user's own trusted click. Scripted opens (even a synthesised
   *  anchor.click(), which stays isTrusted=false) are demoted by the Feishu
   *  client; a real click is the only unsigned path with standard treatment. */
  chatFollowNavigates?: boolean;
  /** 未读会话 id（bot 干完活但你还没看）。不传就是全都已读。 */
  unreadIds?: ReadonlySet<string>;
  /** 当前分组维度，不传按「状态」分组（旧行为）。 */
  dimension?: WorkbenchGroupDimension;
  /** 不传就不渲染维度下拉——dock 这类精简形态用不上。 */
  onDimensionChange?(dimension: WorkbenchGroupDimension): void;
  /** 「看过了」的回执：行内那些不改变选中态的操作（打开飞书聊天、定位）也该
   *  清掉未读，但它们不能顺手把选中态挪过去（移动端选中会直接钻进工作区）。 */
  onSeen?(sessionId: string): void;
  /** 手机上列表页就是首屏：顶栏单列一枚 ◐ 直达「外观」面板。桌面不传——那边的
   *  入口在工作区头部的 ⋯ 菜单里，同一个状态源。 */
  onOpenAppearance?(): void;
}

// Both views keep the original store rows untouched, including their searchable titles.
// Reuse wrapped row references for unchanged store sessions so row-level React.memo stays hot.
export function useWorkbenchRows(sessions: readonly WorkbenchSessionRow[]) {
  const titleMode = useStoreSelector(snapshot => snapshot.sessionTitleMode);
  const names = useSyncExternalStore(subscribeNameMaps, nameMapsVersion, nameMapsVersion);
  const cacheRef = useRef<{
    titleMode: typeof titleMode;
    names: number;
    rows: WeakMap<WorkbenchSessionRow, WorkbenchSessionRow>;
  } | null>(null);
  return useMemo(() => {
    if (!cacheRef.current || cacheRef.current.titleMode !== titleMode || cacheRef.current.names !== names) {
      cacheRef.current = { titleMode, names, rows: new WeakMap() };
    }
    const rowCache = cacheRef.current.rows;
    return sessions.map(session => {
      const cached = rowCache.get(session);
      if (cached) return cached;
      const next: WorkbenchSessionRow = {
        ...session,
        titleMode,
        chatDisplayName: chatDisplayTitle(session) || undefined,
      };
      rowCache.set(session, next);
      return next;
    });
  }, [sessions, titleMode, names]);
}

function useListViewport(ref: React.RefObject<HTMLElement | null>, collapsed?: boolean) {
  const [viewport, setViewport] = useState({ height: 560, stacked: false });
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const update = () => {
      const height = Math.max(120, node.clientHeight || 560);
      const stacked = node.clientWidth > 0 && node.clientWidth < 500;
      setViewport(prev => prev.height === height && prev.stacked === stacked ? prev : { height, stacked });
    };
    update();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, collapsed]);
  return viewport;
}

function sessionOptionId(sessionId: string): string {
  let hash = 2166136261;
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `wb-session-${(hash >>> 0).toString(36)}`;
}

function sessionSecondary(session: WorkbenchSessionRow) {
  // Bot 名按 larkAppId 现查（会话行里的 botName 是快照，可能是改名前的旧名）。
  const bot = session.botName || session.larkAppId ? botDisplayName(session) : '';
  const agent = [bot, session.cliId, session.repoName].filter(Boolean).join(' · ');
  const runtime = sessionRuntimeLabel(session);
  const chat = session.chatDisplayName;
  const details = [chat, agent, runtime.text].filter(Boolean).join(' · ') || session.sessionId;
  return { chat, agent, runtime, details };
}

/** Mirrors the 620px breakpoint the stylesheet uses for taller touch rows, so
 *  virtualisation and CSS never disagree about how tall a row is. */
function useTouchRowMetrics(): boolean {
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const query = window.matchMedia('(max-width: 620px)');
    const sync = () => setTouch(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return touch;
}

export function WorkbenchSessionList(props: WorkbenchSessionListProps): React.JSX.Element {
  const tr = useT();
  const dashboardLocale = useDashboardLocale();
  const touchRows = useTouchRowMetrics();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  // 首屏只带最近的已关闭会话：搜索时去服务端补查更早的已关闭会话（合进 store 后按本地规则过滤）。
  useClosedHistorySearch(query, undefined, 'workbench');
  const searchRef = useRef<HTMLInputElement | null>(null);
  // 仅订阅工作台专属的全文搜索切片，屏蔽排程/在线状态/其他视图 SSE 触发整列重绘。
  const workbenchContentSearch = useStoreSelector(snapshot => snapshot.contentSearch.get('workbench'));
  const normalizedQuery = normalizeSessionSearchQuery(query);
  const contentUnavailable = Boolean(
    normalizedQuery
    && workbenchContentSearch?.query === normalizedQuery
    && workbenchContentSearch.status === 'unavailable',
  );
  const normalizedDeferredQuery = normalizeSessionSearchQuery(deferredQuery);
  const deferredMatches = normalizedDeferredQuery && workbenchContentSearch?.query === normalizedDeferredQuery
    ? workbenchContentSearch.matches
    : undefined;
  const contentIds = useMemo(
    () => (deferredMatches && deferredMatches.size > 0 ? new Set(deferredMatches.keys()) : EMPTY_CONTENT_IDS),
    [deferredMatches],
  );
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef(0);
  const lastScrolledSelectionRef = useRef<string | null>(props.linkedSessionId ? null : props.selectedSessionId);
  const { height: viewportHeight, stacked } = useListViewport(scrollerRef, props.collapsed);
  // 冷却状态挂在列表上而不是按钮上：行是虚拟滚动的，按钮滚出视口就卸载，
  // 状态放按钮里会被一次滚动清空，用户就能连点绕过 30s 限流。
  const locatePending = useRef(new Set<string>());
  const [locateAt, setLocateAt] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [locateError, setLocateError] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [, setLocateTick] = useState(0);
  // 折叠的组 key。存的是 model 给的稳定 key（`bot:Builder` 这种带维度前缀的），
  // 全维度唯一，所以一份集合天然按维度隔离，切维度不会互相影响。
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    () => new Set(loadWorkbenchCollapsedGroups(browserStorage()) ?? []),
  );
  const unreadIds = props.unreadIds ?? NO_UNREAD;
  const dimension = props.dimension ?? 'status';
  // 时间维度只认「今天/昨天/本周」这种天级边界。父级的 now 每渲染一次都是新值，
  // 直接进依赖会让 300+ 会话的列表每帧重排一次；量化到分钟就够用了。
  const bucketNow = Math.floor((props.now ?? Date.now()) / 60_000) * 60_000;
  const groups = useMemo(
    () => groupWorkbenchSessionsForDimension(props.sessions, { query: deferredQuery, dimension, unreadIds, now: bucketNow }, contentIds),
    [bucketNow, dimension, props.sessions, deferredQuery, unreadIds, contentIds, dashboardLocale],
  );
  const items = useMemo(() => flattenWorkbenchGroups(groups, collapsedGroups), [collapsedGroups, groups]);
  const virtualLayout = useMemo(
    () => buildVirtualPositions(items, touchRows, stacked),
    [items, touchRows, stacked],
  );
  const [, setWindowRange] = useState<VirtualRange>(() =>
    computeVirtualRange(virtualLayout, 0, viewportHeight, WORKBENCH_VIRTUAL_OVERSCAN_PX),
  );
  const visibleRange = computeVirtualRange(
    virtualLayout,
    scrollTopRef.current,
    viewportHeight,
    WORKBENCH_VIRTUAL_OVERSCAN_PX,
  );
  const committedRangeRef = useRef<VirtualRange>(visibleRange);
  useEffect(() => {
    committedRangeRef.current = visibleRange;
  });

  const syncScrollTop = useCallback((
    nextScrollTop: number,
    layout: typeof virtualLayout,
    height: number,
  ) => {
    scrollTopRef.current = nextScrollTop;
    const nextRange = computeVirtualRange(layout, nextScrollTop, height, WORKBENCH_VIRTUAL_OVERSCAN_PX);
    if (virtualRangeEqual(committedRangeRef.current, nextRange)) return;
    setWindowRange(nextRange);
  }, []);

  // 折叠掉的会话不在 items 里，j/k 于是自动跳过它们——这正是我们要的。
  const sessionItems = useMemo(
    () => items.filter((item): item is Extract<WorkbenchListItem, { kind: 'session' }> => item.kind === 'session'),
    [items],
  );
  // 「有没有匹配的会话」和收起态角标都要看折叠前的真实条数：全组折叠起来只是把行
  // 藏了，不代表搜不到东西，更不代表没有会话在等你。
  const matchedCount = useMemo(
    () => groups.reduce((total, group) => total + group.sessions.length, 0),
    [groups],
  );
  const needsYouCount = useMemo(
    () => groups.find(group => group.kind === 'needs-you')?.sessions.length ?? 0,
    [groups],
  );

  // 稳定行级回调引用，防止父组件每次渲染新建内联回调击穿行级 React.memo。
  const callbacksRef = useRef({
    onSelect: props.onSelect,
    onOpenTerminal: props.onOpenTerminal,
    onSeen: props.onSeen,
    onLocate: props.onLocate,
    tr,
  });
  callbacksRef.current = {
    onSelect: props.onSelect,
    onOpenTerminal: props.onOpenTerminal,
    onSeen: props.onSeen,
    onLocate: props.onLocate,
    tr,
  };
  const handleSelect = useCallback((sessionId: string) => {
    callbacksRef.current.onSelect(sessionId);
  }, []);
  const handleOpenTerminal = useCallback((sessionId: string) => {
    callbacksRef.current.onOpenTerminal?.(sessionId);
  }, []);
  const handleSeen = useCallback((sessionId: string) => {
    callbacksRef.current.onSeen?.(sessionId);
  }, []);

  // 列表滚动只在选中会话变化时发生一次，避免每次重渲染都把 scrollTop 拽回选中行、和用户滚动打架。
  // 默认选中保留列表顶部，深链初次载入和用户切换选中才滚动定位。
  useEffect(() => {
    if (!props.selectedSessionId) {
      lastScrolledSelectionRef.current = null;
      return;
    }
    if (lastScrolledSelectionRef.current === props.selectedSessionId) return;
    const linked = props.linkedSessionId === props.selectedSessionId;
    if (linked) {
      const group = groups.find(candidate => candidate.sessions.some(row => row.sessionId === props.selectedSessionId));
      if (group && collapsedGroups.has(group.key)) {
        const expanded = new Set(collapsedGroups);
        expanded.delete(group.key);
        setCollapsedGroups(expanded);
        return;
      }
    }
    const index = items.findIndex(item => item.kind === 'session' && item.session.sessionId === props.selectedSessionId);
    const node = scrollerRef.current;
    if (index < 0 || !node?.clientHeight) return;
    lastScrolledSelectionRef.current = props.selectedSessionId;
    const top = virtualLayout.positions[index] ?? 0;
    const bottom = virtualLayout.positions[index + 1];
    if (top >= node.scrollTop && bottom <= node.scrollTop + node.clientHeight) return;
    const nextScrollTop = Math.max(0, top - Math.round(node.clientHeight / 3));
    node.scrollTop = nextScrollTop;
    syncScrollTop(nextScrollTop, virtualLayout, viewportHeight);
  }, [collapsedGroups, groups, items, props.collapsed, props.linkedSessionId, props.selectedSessionId, syncScrollTop, touchRows, viewportHeight, virtualLayout]);

  // 冷却和成功态都是时间推导出来的，需要一个心跳把它们重绘掉。心跳只在真的有
  // 冷却时存在：过期条目在这里被剪掉，Map 空了 effect 自然清掉定时器。
  useEffect(() => {
    if (locateAt.size === 0) return undefined;
    const timer = setInterval(() => {
      setLocateAt(previous => {
        const now = Date.now();
        const next = new Map([...previous].filter(([, at]) => now - at < LOCATE_COOLDOWN_MS));
        return next.size === previous.size ? previous : next;
      });
      setLocateTick(value => value + 1);
    }, 500);
    return () => clearInterval(timer);
  }, [locateAt]);

  const startLocate = useCallback((sessionId: string) => {
    const locate = callbacksRef.current.onLocate;
    if (!locate || locatePending.current.has(sessionId)) return;
    locatePending.current.add(sessionId);
    setLocateAt(previous => new Map(previous).set(sessionId, Date.now()));
    setLocateError(previous => {
      if (!previous.has(sessionId)) return previous;
      const next = new Map(previous);
      next.delete(sessionId);
      return next;
    });
    void locate(sessionId).then(
      () => {
        locatePending.current.delete(sessionId);
        setLocateAt(previous => new Map(previous).set(sessionId, Date.now()));
      },
      (error: unknown) => {
        locatePending.current.delete(sessionId);
        setLocateError(previous => new Map(previous).set(sessionId, locateErrorText(error, callbacksRef.current.tr)));
        const retryAfterMs = locateRetryAfterMs(error);
        setLocateAt(previous => {
          const next = new Map(previous);
          if (retryAfterMs === null) next.delete(sessionId);
          else next.set(sessionId, Date.now() - (LOCATE_COOLDOWN_MS - retryAfterMs));
          return next;
        });
      },
    );
  }, []);

  /** 折叠/展开一个组，并立刻落盘——这是用户按一下就该记住的偏好，没必要攒批。 */
  const collapsedGroupsRef = useRef(collapsedGroups);
  collapsedGroupsRef.current = collapsedGroups;
  const toggleGroup = useCallback((groupKey: string) => {
    const next = new Set(collapsedGroupsRef.current);
    // 新折叠的组加在末尾：数组按加入序存，封顶时先丢最早折叠的那些。
    if (!next.delete(groupKey)) next.add(groupKey);
    collapsedGroupsRef.current = next;
    setCollapsedGroups(next);
    // A linked row can temporarily reveal a different group. Only persist the
    // group the user explicitly toggled.
    const storage = browserStorage();
    const saved = new Set(loadWorkbenchCollapsedGroups(storage) ?? []);
    if (next.has(groupKey)) saved.add(groupKey);
    else saved.delete(groupKey);
    saveWorkbenchCollapsedGroups(storage, saved);
  }, []);

  const moveSelection = (delta: -1 | 1) => {
    if (sessionItems.length === 0) return;
    const current = sessionItems.findIndex(item => item.session.sessionId === props.selectedSessionId);
    const next = current < 0
      ? (delta > 0 ? 0 : sessionItems.length - 1)
      : Math.max(0, Math.min(sessionItems.length - 1, current + delta));
    props.onSelect(sessionItems[next].session.sessionId);
  };

  const changeQuery = (value: string) => {
    setQuery(value);
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    syncScrollTop(0, virtualLayout, viewportHeight);
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // Let native links and buttons handle their own activation, including the
    // chat anchor we focus when Enter is first pressed on the list itself.
    const target = event.target as Element | null;
    if ((event.key === 'Enter' || event.key === ' ') && target?.closest?.('a[href], button')) return;
    if (event.key === 'j' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === 'k' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === 'Enter' && props.selectedSessionId) {
      event.preventDefault();
      props.onSelect(props.selectedSessionId);
      // Hand focus to the row's real chat anchor; the user's next Enter is the
      // browser's own activation of a focused link — a trusted event. A script
      // .click() here would be isTrusted=false, the demoted dispatch again.
      if (props.chatFollowNavigates && typeof document !== 'undefined') {
        document.getElementById(sessionOptionId(props.selectedSessionId))
          ?.querySelector<HTMLAnchorElement>('a.wb-session-copy-link')
          ?.focus();
      }
    }
  };

  if (props.collapsed) {
    const collapsedLabel = (
      <>
        <span aria-hidden="true">»</span>
        <span className="wb-rail-vertical-label">{tr('workbench.list.title')}</span>
      </>
    );
    return (
      <aside className="wb-session-rail is-collapsed" aria-label={tr('workbench.list.collapsedAria')}>
        {props.onToggleCollapsed ? (
          <button
            type="button"
            className="wb-rail-expand"
            aria-label={tr('workbench.list.expand')}
            title={tr('workbench.list.expand')}
            onClick={props.onToggleCollapsed}
          >{collapsedLabel}</button>
        ) : <div className="wb-rail-expand" aria-label={tr('workbench.list.collapsedAria')}>{collapsedLabel}</div>}
        <span className="wb-rail-count" aria-label={tr('workbench.list.needsYouCountAria', { count: needsYouCount })}>
          {needsYouCount}
        </span>
      </aside>
    );
  }

  const timeLocale = props.locale ?? (dashboardLocale === 'en' ? 'en' : 'zh-CN');
  const showWorkspace = dimension === 'worktree';
  const hasOpenTerminal = Boolean(props.onOpenTerminal);
  const hasLocate = Boolean(props.onLocate);
  const fixedTerminal = props.fixedTerminal === true;
  const chatFollowNavigates = props.chatFollowNavigates === true;
  const locateNow = locateAt.size > 0 ? Date.now() : 0;

  return (
    <aside className="wb-session-rail" aria-label={tr('workbench.list.aria')}>
      <div className="wb-rail-heading">
        <div>
          <span
            className={props.online ? 'is-online' : 'is-offline'}
            title={props.online ? tr('workbench.list.onlineTitle') : tr('workbench.list.offlineTitle')}
            aria-hidden="true"
          >{props.online ? '●' : '○'}</span>
          <strong>{tr('workbench.list.title')}</strong>
          <span>{props.sessions.length}</span>
        </div>
        {props.onDimensionChange ? (
          <select
            className="wb-group-dim"
            aria-label={tr('workbench.list.groupByAria')}
            value={dimension}
            onChange={event => {
              const value = event.currentTarget.value;
              if (isWorkbenchGroupDimension(value)) props.onDimensionChange?.(value);
            }}
          >
            {WORKBENCH_GROUP_DIMENSIONS.map(option => (
              <option key={option.value} value={option.value}>{workbenchGroupDimensionLabel(option.value, tr)}</option>
            ))}
          </select>
        ) : null}
        {props.onOpenAppearance ? (
          <button
            type="button"
            className="wb-appearance-btn"
            aria-haspopup="dialog"
            aria-label={tr('workbench.appearance.title')}
            title={tr('workbench.appearance.title')}
            onClick={props.onOpenAppearance}
          >◐</button>
        ) : null}
        {props.onToggleCollapsed ? (
          <button type="button" aria-label={tr('workbench.list.collapse')} title={tr('workbench.list.collapse')} onClick={props.onToggleCollapsed}>«</button>
        ) : null}
      </div>
      <div className="wb-session-search-tools">
        {dimension === 'worktree' && <p className="wb-worktree-hint">{tr('workbench.list.worktreeHint')}</p>}
        <label className="wb-session-search">
          <span className="wb-visually-hidden">{tr('workbench.list.searchAria')}</span>
          <span aria-hidden="true">⌕</span>
          <input
            ref={searchRef}
            type="search"
            placeholder={tr('workbench.list.searchPlaceholder')}
            value={query}
            onChange={event => changeQuery(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                scrollerRef.current?.focus();
                moveSelection(1);
              }
            }}
          />
          {query ? <button type="button" aria-label={tr('workbench.list.clearSearch')} onClick={() => changeQuery('')}>×</button> : null}
        </label>
        {contentUnavailable ? <SessionContentSearchNotice onRetry={() => {
          searchRef.current?.focus();
          void store.searchContent(query, 'workbench');
        }} /> : null}
      </div>
      <div
        ref={scrollerRef}
        className="wb-session-list"
        role="listbox"
        tabIndex={0}
        aria-label={tr('workbench.list.listboxAria')}
        aria-activedescendant={props.selectedSessionId ? sessionOptionId(props.selectedSessionId) : undefined}
        onScroll={event => syncScrollTop(event.currentTarget.scrollTop, virtualLayout, viewportHeight)}
        onKeyDown={onListKeyDown}
      >
        <div className="wb-session-list-space" style={{ height: virtualLayout.totalHeight }}>
          {items.slice(visibleRange.start, visibleRange.end).map((item, sliceIndex) => {
            const index = visibleRange.start + sliceIndex;
            const top = virtualLayout.positions[index];
            const height = virtualLayout.positions[index + 1] - top;
            if (item.kind === 'header') {
              return (
                <WorkbenchGroupHeaderRow
                  key={item.key}
                  groupKey={item.groupKey}
                  label={item.label}
                  count={item.count}
                  detail={item.detail}
                  collapsed={item.collapsed === true}
                  icon={headerIcon(item)}
                  className={headerClassName(item)}
                  top={top}
                  height={height}
                  uiLocale={dashboardLocale}
                  tr={tr}
                  onToggleGroup={toggleGroup}
                />
              );
            }
            const session = item.session;
            const at = locateAt.size > 0 ? (locateAt.get(session.sessionId) ?? 0) : 0;
            const elapsed = at > 0 ? locateNow - at : 0;
            const cooling = at > 0 && elapsed < LOCATE_COOLDOWN_MS;
            const locateFailure = locateError.size > 0 ? locateError.get(session.sessionId) : undefined;
            const isLocatePending = locatePending.current.size > 0 && locatePending.current.has(session.sessionId);
            const locateCoolingSeconds = cooling ? Math.ceil((LOCATE_COOLDOWN_MS - elapsed) / 1000) : 0;
            const locateJustSent = !isLocatePending && cooling && !locateFailure && elapsed < LOCATE_SUCCESS_MS;
            return (
              <WorkbenchSessionItemRow
                key={item.key}
                session={session}
                group={item.group}
                top={top}
                height={height}
                selected={session.sessionId === props.selectedSessionId}
                unread={unreadIds.has(session.sessionId)}
                stacked={stacked}
                showWorkspace={showWorkspace}
                chatFollowNavigates={chatFollowNavigates}
                hasOpenTerminal={hasOpenTerminal}
                fixedTerminal={fixedTerminal}
                terminalBusy={props.terminalBusySessionId === session.sessionId}
                hasLocate={hasLocate}
                locatePending={isLocatePending}
                locateCoolingSeconds={locateCoolingSeconds}
                locateJustSent={locateJustSent}
                locateFailure={locateFailure}
                timeLocale={timeLocale}
                uiLocale={dashboardLocale}
                now={props.now}
                tr={tr}
                onSelect={handleSelect}
                onOpenTerminal={handleOpenTerminal}
                onSeen={handleSeen}
                onStartLocate={startLocate}
              />
            );
          })}
        </div>
        {matchedCount === 0 ? <p className="wb-session-empty">{tr('workbench.list.empty')}</p> : null}
      </div>
    </aside>
  );
}
