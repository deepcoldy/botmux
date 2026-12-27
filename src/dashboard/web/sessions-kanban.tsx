import { isWecomSource, sessionSupports } from './providers/registry.js';
import { useSessionWaitingNow } from './session-waiting-clock.js';
import { sessionDisplayTitle, sessionEditableTitle, sessionLastActivityAt } from './sessions.js';
import type { SessionTitleMode } from '../../core/session-title-mode.js';
import { ModelPinChip } from './model-pin.js';
import { RuntimeModeBadge } from './session-qoder-metadata.js';
import type React from 'react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  computeDropPosition,
  deriveKanbanColumn,
  effectiveKanbanPosition,
  paginateColumnEntries,
  type SessionKanbanColumn,
} from './kanban-model.js';
import {
  botDisplayName,
  chatAvatarHtml,
  chatDisplayTitle,
  relTime,
  sessionRuntimeLabel,
  sessionTitleTooltip,
  t,
} from './ui.js';
import { deriveSessionBoardColumn, sessionExchangePreview } from './sessions.js';
import { deriveSessionTaskStatus } from '../../core/session-task-status.js';
import { sessionTaskCardLine, sessionTaskStatusText, sessionTaskTone } from './session-task-view.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import { SessionSnapshotBadge } from './session-snapshot-badge.js';
import { SandboxDriftChip } from './session-sandbox-drift-chip.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import type { DashboardLocale } from './i18n.js';
import { store } from './store.js';

export interface SessionsKanbanIcons {
  feishu: string;
  history: string;
  lock: string;
  restart: string;
  close: string;
  terminal: string;
  unlock: string;
}

export interface SessionsKanbanMove {
  row: any;
  column: SessionKanbanColumn;
  position: number;
}

export interface SessionsKanbanState {
  rows: any[];
}

export interface SessionsKanbanCallbacks {
  canRestartSession: (row: any) => boolean;
  icons: SessionsKanbanIcons;
  lockActionLabel: (row: any) => string;
  sessionStatusText: (status: unknown) => string;
  onClose?: (row: any, button?: HTMLButtonElement) => void;
  onInterrupt?: (row: any, button?: HTMLButtonElement) => void;
  onDetails: (row: any) => void;
  onHistory: (row: any) => void;
  onPreloadHistory?: (row: any) => void;
  onMoveRows: (moves: SessionsKanbanMove[]) => void;
  /** 卡片唯一的「终端」入口：页面侧按身份决定开可操作终端还是只读终端。 */
  onOpenTerminal?: (row: any, button: HTMLButtonElement) => void;
  onRename: (row: any, title: string) => void;
  onRestart: (row: any, button: HTMLButtonElement) => void;
  onToggleLock: (row: any, button: HTMLButtonElement) => void;
  onToggleSelect: (row: any) => void;
  selectedSessionIds: ReadonlySet<string>;
  /** 名字表（botDisplayName/chatDisplayTitle 读的模块级 Map）解析完成后自增。
   *  卡片被 memo 且行对象引用不变，没有这个判据名字表回来后卡片会停在 cli_xxx。 */
  namesVersion?: number;
  titleMode?: SessionTitleMode;
}

export type SessionsKanbanProps = SessionsKanbanState & SessionsKanbanCallbacks & {
  host: HTMLElement | null;
};

type ClusterItem =
  | { type: 'card'; row: any }
  | { type: 'cluster'; chatId: string; rows: any[] };

type FlowColumnModel = {
  id: SessionKanbanColumn;
  labelKey: string;
  rows: any[];
  clusters: ClusterItem[];
  hiddenCount: number;
};

type FlowModel = {
  columns: FlowColumnModel[];
  groups: Map<SessionKanbanColumn, any[]>;
  rowById: Map<string, any>;
};

const KANBAN_COLUMNS: Array<{ id: SessionKanbanColumn; labelKey: string }> = [
  { id: 'backlog', labelKey: 'sessions.kanban.backlog' },
  { id: 'todo', labelKey: 'sessions.kanban.todo' },
  { id: 'in_progress', labelKey: 'sessions.kanban.inProgress' },
  { id: 'in_review', labelKey: 'sessions.kanban.inReview' },
  { id: 'done', labelKey: 'sessions.kanban.done' },
];

export const KANBAN_DONE_CAP = 50;
/** 每列首屏最多渲染多少个卡片/群簇，其余点「显示更多」再按同样步长展开。
 *  看板是唯一按会话数量线性长 DOM 的视图，不设上限时几千张卡片会让每次点选都卡顿。 */
export const KANBAN_COLUMN_PAGE = 60;

function cssToken(value: unknown): string {
  return String(value ?? 'unknown').toLowerCase().replace(/[^a-z0-9_-]/g, '-');
}

function repoBasename(workingDir: unknown): string {
  const value = String(workingDir ?? '').trim();
  if (!value) return '-';
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.at(-1) ?? value;
}

/** 看板列 → 状态色点：与卡片左侧状态条同一套语义（需要你/进行中/待办/空闲）。 */
function kanbanColumnDotClass(id: SessionKanbanColumn): string {
  switch (id) {
    case 'backlog': return 'kanban-col-dot-idle';
    case 'todo': return 'kanban-col-dot-todo';
    case 'in_progress': return 'kanban-col-dot-work';
    case 'in_review': return 'kanban-col-dot-need';
    case 'done': return 'kanban-col-dot-done';
    default: return 'kanban-col-dot-idle';
  }
}

function rawHtml(html: string): { __html: string } {
  return { __html: html };
}

function clusterRows(columnRows: any[]): { clusters: ClusterItem[]; flat: any[] } {
  const order: Array<{ chatId: string; rows: any[] }> = [];
  const byChat = new Map<string, { chatId: string; rows: any[] }>();
  for (const row of columnRows) {
    const key = String(row.chatId ?? row.sessionId);
    let group = byChat.get(key);
    if (!group) {
      group = { chatId: key, rows: [] };
      byChat.set(key, group);
      order.push(group);
    }
    group.rows.push(row);
  }
  const flat: any[] = [];
  const clusters = order.map<ClusterItem>(group => {
    flat.push(...group.rows);
    if (group.rows.length < 2) return { type: 'card', row: group.rows[0] };
    return { type: 'cluster', chatId: group.chatId, rows: group.rows };
  });
  return { clusters, flat };
}

function buildFlowColumns(rows: any[]): { columns: FlowColumnModel[]; groups: Map<SessionKanbanColumn, any[]> } {
  const groups = new Map<SessionKanbanColumn, any[]>(KANBAN_COLUMNS.map(column => [column.id, []]));
  for (const row of rows) groups.get(deriveKanbanColumn(row))!.push(row);
  const columns = KANBAN_COLUMNS.map(column => {
    let columnRows = (groups.get(column.id) ?? [])
      .sort((a, b) => effectiveKanbanPosition(a) - effectiveKanbanPosition(b));
    let hiddenCount = 0;
    if (column.id === 'done' && columnRows.length > KANBAN_DONE_CAP) {
      hiddenCount = columnRows.length - KANBAN_DONE_CAP;
      columnRows = columnRows.slice(0, KANBAN_DONE_CAP);
    }
    const { clusters, flat } = clusterRows(columnRows);
    groups.set(column.id, flat);
    return { id: column.id, labelKey: column.labelKey, rows: columnRows, clusters, hiddenCount };
  });
  return { columns, groups };
}

function buildFlowModel(rows: any[]): FlowModel {
  const { columns, groups } = buildFlowColumns(rows);
  return { columns, groups, rowById: new Map(rows.map(row => [String(row.sessionId), row])) };
}

function captureScrollTops(host: HTMLElement | null, out: Map<string, number>): void {
  if (!host) return;
  host.querySelectorAll<HTMLElement>('.kanban-col-list').forEach(el => {
    const col = el.closest<HTMLElement>('.kanban-column')?.dataset.col;
    if (!col) return;
    if (el.scrollTop > 0) out.set(col, el.scrollTop);
    else out.delete(col);
  });
}

function restoreScrollTops(host: HTMLElement | null, scrollTops: Map<string, number>): void {
  if (!host || !scrollTops.size) return;
  host.querySelectorAll<HTMLElement>('.kanban-col-list').forEach(el => {
    const col = el.closest<HTMLElement>('.kanban-column')?.dataset.col;
    const top = col ? scrollTops.get(col) : undefined;
    if (top !== undefined && el.scrollTop !== top) el.scrollTop = top;
  });
}

function sameRowList(a: readonly any[], b: readonly any[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function areCardStaticCallbacksEqual(a: SessionsKanbanCallbacks, b: SessionsKanbanCallbacks): boolean {
  if (a === b) return true;
  return a.namesVersion === b.namesVersion
    && a.titleMode === b.titleMode
    && a.icons === b.icons
    && a.canRestartSession === b.canRestartSession
    && a.lockActionLabel === b.lockActionLabel
    && a.sessionStatusText === b.sessionStatusText
    && a.onClose === b.onClose
    && a.onInterrupt === b.onInterrupt
    && a.onDetails === b.onDetails
    && a.onToggleSelect === b.onToggleSelect
    && a.onHistory === b.onHistory
    && a.onPreloadHistory === b.onPreloadHistory
    && a.onOpenTerminal === b.onOpenTerminal
    && a.onRename === b.onRename
    && a.onRestart === b.onRestart
    && a.onToggleLock === b.onToggleLock;
}

function areKanbanViewPropsEqual(prev: SessionsKanbanProps, next: SessionsKanbanProps): boolean {
  if (!sameRowList(prev.rows, next.rows)) return false;
  if (!sameIdSet(prev.selectedSessionIds, next.selectedSessionIds)) return false;
  const prevKeys = Object.keys(prev) as Array<keyof SessionsKanbanProps>;
  const nextKeys = Object.keys(next) as Array<keyof SessionsKanbanProps>;
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (key === 'rows' || key === 'selectedSessionIds') continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

function insertBeforeCard(column: HTMLElement, clientY: number): HTMLElement | null {
  for (const card of column.querySelectorAll<HTMLElement>('.kanban-card:not(.dragging)')) {
    if (card.closest('.kanban-cluster.dragging')) continue;
    const rect = card.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) return card;
  }
  return null;
}

type CardMenuItem = {
  key: string;
  label: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Render as an external link instead of a button. */
  href?: string;
  onSelect?: (button: HTMLButtonElement | HTMLAnchorElement) => void;
};

/**
 * 卡片「⋯」菜单：卡片本身 overflow:hidden（状态条/文本截断依赖它），菜单弹层
 * 只能 portal 到 body 定位，否则会被卡片裁掉。打开时按触发按钮位置算坐标，
 * 视口不够就向上弹；外部 pointerdown / Esc 关闭（与 IdleCleanupBar 同一套模式）。
 */
function CardMenu(props: { items: CardMenuItem[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: 'top' | 'bottom' } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const place = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const width = 190;
    const margin = 8;
    const height = props.items.length * 34 + 10;
    const left = Math.min(Math.max(rect.right - width, margin), window.innerWidth - width - margin);
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const placement = spaceBelow >= height || spaceBelow > spaceAbove ? 'bottom' : 'top';
    const top = placement === 'bottom' ? rect.bottom + 6 : rect.top - height - 6;
    setPos({ top: Math.max(margin, top), left, placement });
  }, [props.items.length]);

  useEffect(() => {
    if (!open) return undefined;
    const frame = window.requestAnimationFrame(place);
    const onReposition = () => place();
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && (btnRef.current?.contains(target) || popRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`kanban-card-more${open ? ' is-open' : ''}`}
        data-action="more"
        data-menu-items={props.items.map(item => item.key).join(',')}
        aria-label={t('sessions.cardMenu')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(value => !value);
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="3.2" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="12.8" r="1.3" fill="currentColor"/></svg>
      </button>
      {open && typeof document !== 'undefined' ? createPortal(
        <div
          ref={popRef}
          className={`card-menu-pop card-menu-${pos?.placement ?? 'bottom'}`}
          role="menu"
          aria-label={t('sessions.cardMenu')}
          style={{ top: `${pos?.top ?? -10000}px`, left: `${pos?.left ?? -10000}px`, visibility: pos ? 'visible' : 'hidden' }}
          onClick={event => event.stopPropagation()}
          onPointerDown={event => event.stopPropagation()}
        >
          {props.items.map(item => (
            item.href ? (
              <a
                key={item.key}
                role="menuitem"
                className={`card-menu-item${item.danger ? ' danger' : ''}`}
                href={item.href}
                target="_blank"
                rel="noopener"
                onClick={() => setOpen(false)}
              >
                {item.icon ? <span className="card-menu-icon" dangerouslySetInnerHTML={rawHtml(item.icon)} /> : null}
                <span className="card-menu-label">{item.label}</span>
              </a>
            ) : (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                className={`card-menu-item${item.danger ? ' danger' : ''}`}
                onClick={(event) => {
                  setOpen(false);
                  item.onSelect?.(event.currentTarget);
                }}
              >
                {item.icon ? <span className="card-menu-icon" dangerouslySetInnerHTML={rawHtml(item.icon)} /> : null}
                <span className="card-menu-label">{item.label}</span>
              </button>
            )
          ))}
        </div>,
        document.body,
      ) : null}
    </>
  );
}

type ExchangePreview = ReturnType<typeof sessionExchangePreview>;

/**
 * 卡片上的最近一轮对话摘要 + 悬停弹层。弹层按 Markdown 渲染完整原文（previewMarkdownHtml
 * 已做链接白名单、图片降级为不发请求的占位），代替原生 title——那只能显示一坨未渲染的
 * Markdown 源码。弹层 portal 到 body，逃出卡片的 overflow:hidden。
 *
 * 传入 onOpenHistory（会话支持 history 且页面提供回调）时，预览框本身是打开「会话历史」
 * 弹窗的热区：渲染成真实 <button>（Enter/Space 原生激活），点击 stopPropagation 并清掉
 * 整卡的 220ms 打开详情定时器；不传时保持只读 <p>，点击照常冒泡给整卡打开详情。
 */
function CardPreview(props: {
  exchange: ExchangePreview;
  hasPreview: boolean;
  onLoadPreview: () => void;
  onOpenHistory?: () => void;
}): React.JSX.Element | null {
  const { exchange, hasPreview, onLoadPreview, onOpenHistory } = props;
  const text = exchange.botText || exchange.userText || (hasPreview ? '…' : '');
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const scheduleOpen = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => setOpen(true), 350);
  }, [clearTimer]);
  const scheduleClose = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      setOpen(false);
      setPos(null);
    }, 150);
  }, [clearTimer]);
  // 点击热区时立即收起悬停弹层（含 150ms 关闭宽限定时器），不等它自己淡出。
  const closeTooltip = useCallback(() => {
    clearTimer();
    setOpen(false);
    setPos(null);
  }, [clearTimer]);

  useEffect(() => () => clearTimer(), [clearTimer]);
  useEffect(() => {
    if (open) onLoadPreview();
  }, [open, onLoadPreview]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const trigger = triggerRef.current;
      const pop = popRef.current;
      if (!trigger || !pop) return;
      const r = trigger.getBoundingClientRect();
      const margin = 12;
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      // 优先放在卡片下方，放不下就放上方；横向贴着卡片左缘，不出视口。
      const below = r.bottom + 8 + h <= window.innerHeight - margin || r.top - 8 - h < margin;
      const top = below ? Math.min(r.bottom + 8, window.innerHeight - h - margin) : r.top - 8 - h;
      const left = Math.min(Math.max(r.left, margin), window.innerWidth - w - margin);
      setPos({ top: Math.max(margin, top), left });
    };
    place();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); setPos(null); }
    };
    // 弹层里内容长了要能滚着看：弹层自身的滚动不算「离开」；外面（看板列、页面）滚动时
    // 跟着卡片重新定位，而不是直接关掉。
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && popRef.current?.contains(event.target)) return;
      place();
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  if (!text) return null;

  const handlePointerEnter = (event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'touch') {
      onLoadPreview();
      scheduleOpen();
    }
  };
  const handlePointerLeave = (event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'touch') scheduleClose();
  };
  const handleActivate = (event: React.MouseEvent<HTMLButtonElement>) => {
    // 不冒泡到 <article> 的单击延迟计时器；父级回调还会 cancelOpen() 清掉可能已排队的
    // 整卡打开详情定时器（例如先点了卡片其它区域又立刻点预览）。
    event.stopPropagation();
    closeTooltip();
    onOpenHistory?.();
  };

  const tooltip = open && (exchange.userFullText || exchange.botFullText) && typeof document !== 'undefined' ? createPortal(
    <div
      ref={popRef}
      className="session-card-exchange-tooltip"
      role="tooltip"
      style={{ top: pos?.top ?? -10_000, left: pos?.left ?? -10_000, visibility: pos ? 'visible' : 'hidden' }}
      onPointerEnter={clearTimer}
      onPointerLeave={scheduleClose}
    >
      <div className="session-card-exchange-tooltip-scroll">
        {exchange.userFullText ? (
          <div className="session-card-exchange-tooltip-line">
            <span>{t('sessions.history.user')}</span>
            <div className="session-card-exchange-md" dangerouslySetInnerHTML={rawHtml(previewMarkdownHtml(exchange.userFullText))} />
          </div>
        ) : null}
        {exchange.botFullText ? (
          <div className="session-card-exchange-tooltip-line bot">
            <span>{t('sessions.history.bot')}</span>
            <div className="session-card-exchange-md" dangerouslySetInnerHTML={rawHtml(previewMarkdownHtml(exchange.botFullText))} />
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  ) : null;

  if (!onOpenHistory) {
    return (
      <>
        <p
          ref={node => { triggerRef.current = node; }}
          className="kanban-card-preview"
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
        >
          {text}
        </p>
        {tooltip}
      </>
    );
  }

  return (
    <>
      <button
        ref={node => { triggerRef.current = node; }}
        type="button"
        className="kanban-card-preview kanban-card-preview-history"
        title={t('sessions.kanban.previewHistoryHint')}
        aria-haspopup="dialog"
        onClick={handleActivate}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={() => { onLoadPreview(); scheduleOpen(); }}
        onBlur={scheduleClose}
      >
        {text}
      </button>
      {tooltip}
    </>
  );
}

function RenameInput(props: {
  row: any;
  onCancel: () => void;
  onCommit: (row: any, title: string) => void;
}): React.JSX.Element {
  const initial = sessionEditableTitle(props.row);
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settledRef = useRef(false);

  useLayoutEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const finish = useCallback((commit: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;
    const next = value.trim();
    if (commit && next && next !== initial) {
      props.onCommit(props.row, next);
    }
    props.onCancel();
  }, [initial, props, value]);

  return (
    <input
      ref={inputRef}
      type="text"
      className="kanban-rename-input"
      maxLength={200}
      value={value}
      onChange={event => setValue(event.currentTarget.value)}
      onClick={event => event.stopPropagation()}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
        }
      }}
    />
  );
}

function KanbanCardBase(props: {
  row: any;
  /** 不在群簇里的单张卡片自己带群头像；簇内成员由簇头统一显示。 */
  chatAvatar?: boolean;
  dragId: string | null;
  dropBeforeId: string | null;
  editingId: string | null;
  callbacks: SessionsKanbanCallbacks;
  cancelOpen: () => void;
  onBeginEdit: (row: any) => void;
  onCardClick: (row: any, event: MouseEvent<HTMLElement>) => void;
  onCardKeyDown: (row: any, event: KeyboardEvent<HTMLElement>) => void;
  onDragStartCard: (row: any, event: DragEvent<HTMLElement>) => void;
  onEditDone: () => void;
}): React.JSX.Element {
  // 卡片被 memo 且比较器不看 locale，必须自己订阅，否则切语言时文案停在旧语言。
  useT();
  const { callbacks, row } = props;
  const title = sessionDisplayTitle(row);
  const botName = botDisplayName(row);
  const chatTitle = chatDisplayTitle(row);
  const repo = repoBasename(row.workingDir);
  const taskStatus = deriveSessionTaskStatus(row);
  const waitingNow = useSessionWaitingNow(taskStatus.kind !== 'closed' && row.waiting != null);
  const taskLine = row.restoreFailed && row.status !== 'closed'
    ? { tone: 'need', label: t('sessions.restoreFailed'), detail: undefined }
    : sessionTaskCardLine(taskStatus, waitingNow ?? Date.now(), row.executionActivity, row.waiting);
  // 状态色条：需要你 / 进行中 / 没做完 / 已交付 / 空闲（deriveSessionBoardColumn）；已关闭单独一色。
  const signalKind = deriveSessionBoardColumn(row) ?? 'closed';
  const exchange = sessionExchangePreview(row);
  const hasPreview = Boolean(exchange.userText || exchange.botText || row.previewUserAt || row.previewBotAt
    || row.previewUserAvailable || row.previewBotAvailable);
  const loadPreview = useCallback(() => {
    void store.ensureSessionPreview(String(row.sessionId)).catch(() => undefined);
  }, [row.sessionId]);
  // 预览热区仅在会话支持 history 且页面提供 onHistory 时可点；否则 CardPreview 退回只读
  // <p>，点击照常冒泡给整卡打开详情。激活时先 cancelOpen() 撤掉整卡单击的 220ms 延迟
  // 定时器——覆盖「先点卡片其它区域排了详情、紧接着点预览」的交叠，避免历史弹窗打开后
  // 详情弹窗又被定时器弹出来。
  const openHistoryFromPreview = sessionSupports(row, 'history') && callbacks.onHistory
    ? () => {
      props.cancelOpen();
      callbacks.onHistory(row);
    }
    : undefined;
  const meta = [botName, chatTitle].filter(Boolean).join(' · ');
  const runtime = sessionRuntimeLabel(row);
  const status = String(row.status ?? 'unknown');
  const isEditing = props.editingId === row.sessionId;
  const selected = callbacks.selectedSessionIds.has(String(row.sessionId));
  const className = [
    'kanban-card',
    selected ? 'selected' : '',
    row.locked ? 'locked' : '',
    props.dragId === row.sessionId ? 'dragging' : '',
    props.dropBeforeId === row.sessionId ? 'drop-before' : '',
  ].filter(Boolean).join(' ');

  const menuItems: CardMenuItem[] = [];
  // 「详情」不放菜单里：单击卡片就是打开详情。
  if (sessionSupports(row, 'history')) menuItems.push({
    key: 'history',
    label: t('sessions.history.title'),
    icon: callbacks.icons.history,
    onSelect: () => callbacks.onHistory(row),
  });
  if (!isWecomSource(row) && row.feishuChatLink) {
    menuItems.push({
      key: 'feishu',
      label: t('sessions.kanban.openFeishu'),
      icon: callbacks.icons.feishu,
      href: row.feishuChatLink,
    });
  }
  if (callbacks.canRestartSession(row)) {
    menuItems.push({
      key: 'restart',
      label: t('sessions.restart'),
      icon: callbacks.icons.restart,
      onSelect: button => callbacks.onRestart(row, button as HTMLButtonElement),
    });
  }
  if (sessionSupports(row, 'lock')) menuItems.push({
    key: 'lock',
    label: callbacks.lockActionLabel(row),
    icon: row.locked ? callbacks.icons.unlock : callbacks.icons.lock,
    onSelect: button => callbacks.onToggleLock(row, button as HTMLButtonElement),
  });
  if (sessionSupports(row, 'interrupt') && callbacks.onInterrupt) {
    menuItems.push({
      key: 'interrupt',
      label: t('sessions.interruptTask'),
      icon: callbacks.icons.close,
      onSelect: button => callbacks.onInterrupt?.(row, button as HTMLButtonElement),
    });
  }
  if (sessionSupports(row, 'close') && row.status !== 'closed' && callbacks.onClose) {
    menuItems.push({
      key: 'close',
      label: t('sessions.close'),
      icon: callbacks.icons.close,
      danger: true,
      onSelect: button => callbacks.onClose?.(row, button as HTMLButtonElement),
    });
  }

  return (
    <article
      className={className}
      data-id={row.sessionId}
      data-signal={signalKind}
      data-restore-failed={row.restoreFailed === true && row.status !== 'closed' ? 'true' : undefined}
      tabIndex={0}
      role="button"
      aria-label={String(title)}
      draggable={sessionSupports(row, 'board')}
      onClick={event => props.onCardClick(row, event)}
      onKeyDown={event => props.onCardKeyDown(row, event)}
      onMouseEnter={() => callbacks.onPreloadHistory?.(row)}
      onFocus={() => callbacks.onPreloadHistory?.(row)}
      onPointerDown={() => callbacks.onPreloadHistory?.(row)}
      onDragStart={event => props.onDragStartCard(row, event)}
    >
      <div className="kanban-card-head">
        <input
          type="checkbox"
          className="kanban-card-check"
          checked={selected}
          disabled={row.status === 'closed' || !(sessionSupports(row, 'close') || sessionSupports(row, 'lock') || sessionSupports(row, 'monitorRoom'))}
          aria-label={t('sessions.selectSession')}
          onClick={event => event.stopPropagation()}
          onChange={() => callbacks.onToggleSelect(row)}
        />
        {props.chatAvatar && row.chatId ? (
          <span
            className="kanban-card-avatar"
            title={chatTitle ?? String(row.chatId)}
            dangerouslySetInnerHTML={rawHtml(chatAvatarHtml({ chatId: row.chatId, name: chatTitle ?? String(row.chatId), size: 'sm' }))}
          />
        ) : null}
        <span className={`badge cli-${cssToken(row.cliId)}`}>{row.cliId ?? 'unknown'}</span>
        <SessionSnapshotBadge stale={row.snapshotStale} />
        {row.adopt ?<span className="badge">adopt</span> : null}
        {row.locked ? <span className="session-lock-badge" title={t('sessions.locked')}>{t('sessions.locked')}</span> : null}
        <RuntimeModeBadge row={row} /><SandboxDriftChip row={row} />{sessionSupports(row, 'modelPin') ? <ModelPinChip row={row} /> : null}
        {menuItems.length ? <CardMenu items={menuItems} /> : null}
      </div>
      <div className="kanban-card-title-row">
        {isEditing ? (
          <RenameInput row={row} onCancel={props.onEditDone} onCommit={callbacks.onRename} />
        ) : (
          <p
            className="kanban-card-title"
            title={sessionTitleTooltip(row, title)}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (!sessionSupports(row, 'rename')) return;
              props.cancelOpen();
              props.onBeginEdit(row);
            }}
          >
            {String(title).slice(0, 140)}
          </p>
        )}
      </div>
      {/* 任务状态单独一行、允许换行：塞在卡片头里和 CLI 徽标抢宽度时只剩几个字。 */}
      {taskLine ? (
        <p
          className={`${taskLine.tone === 'need' ? 'session-signal ' : ''}kanban-card-reason kanban-card-task`}
          data-tone={taskLine.tone}
          title={taskLine.detail ? `${taskLine.label} · ${taskLine.detail}` : taskLine.label}
        >
          <span className="kanban-card-task-label">{taskLine.label}</span>
          {taskLine.detail ? <span className="kanban-card-task-detail">{taskLine.detail}</span> : null}
        </p>
      ) : null}
      {meta ? (
        <p className="kanban-card-meta" title={repo !== '-' ? `${meta} · ${repo}` : meta}>
          {meta}
        </p>
      ) : null}
      {runtime.text && <p className="kanban-card-meta" title={runtime.hint}>{runtime.text}</p>}
      <CardPreview exchange={exchange} hasPreview={hasPreview} onLoadPreview={loadPreview} onOpenHistory={openHistoryFromPreview} />
      <div className="kanban-card-foot">
        <span className="kanban-card-updated">
          {t('sessions.kanban.updated', { time: relTime(sessionLastActivityAt(row) ?? 0) })}
          <span
            className="kanban-card-dot"
            data-status={cssToken(status)}
            data-task={sessionTaskTone(row)}
            title={sessionTaskStatusText(row, waitingNow)}
          />
        </span>
        {sessionSupports(row, 'terminal') && (row.webPort || row.terminalUrl || row.nativeSessionWeb) && callbacks.onOpenTerminal ? (
          <button
            type="button"
            className="kanban-card-term"
            data-action="terminal"
            onClick={(event) => {
              event.stopPropagation();
              callbacks.onOpenTerminal?.(row, event.currentTarget);
            }}
          >
            <span dangerouslySetInnerHTML={rawHtml(callbacks.icons.terminal)} />
            {t('sessions.terminal')}
          </button>
        ) : null}
      </div>
    </article>
  );
}

/**
 * 卡片是看板里唯一按会话数量线性增长的东西（bot 分组下实测 1406 张），而每张卡片
 * 渲染一次要跑 rowTitle/botDisplayName/chatDisplayTitle/sessionExchangePreview/
 * deriveSessionBoardColumn + 一串 t()。选中一张卡片只改一个 id，却会让所有卡片
 * 重算一遍——实测单次点选主线程阻塞约 2s。
 *
 * 这里按「这张卡片会不会长得不一样」做等价判断：只有它自己的 row、它自己的选中
 * 态、以及真正作用到它身上的拖拽/重命名标记变化时才重渲染。dragId/dropBeforeId/
 * editingId 都先折叠成布尔再比，于是拖动或改名时只有相关的那一两张卡片重渲染，
 * 而不是整列。
 */
type CardSharedProps = Omit<Parameters<typeof KanbanCardBase>[0], 'row' | 'chatAvatar'>;

function areCardHandlersEqual(prev: CardSharedProps, next: CardSharedProps): boolean {
  return prev.cancelOpen === next.cancelOpen
    && prev.onBeginEdit === next.onBeginEdit
    && prev.onCardClick === next.onCardClick
    && prev.onCardKeyDown === next.onCardKeyDown
    && prev.onDragStartCard === next.onDragStartCard
    && prev.onEditDone === next.onEditDone;
}

function isRowCardStateEqual(row: any, prev: CardSharedProps, next: CardSharedProps): boolean {
  const id = row.sessionId;
  if ((prev.dragId === id) !== (next.dragId === id)) return false;
  if ((prev.dropBeforeId === id) !== (next.dropBeforeId === id)) return false;
  if ((prev.editingId === id) !== (next.editingId === id)) return false;
  const idStr = String(id);
  return prev.callbacks.selectedSessionIds.has(idStr) === next.callbacks.selectedSessionIds.has(idStr);
}

const KanbanCard = memo(KanbanCardBase, (prev, next) => {
  if (prev.row !== next.row || !!prev.chatAvatar !== !!next.chatAvatar) return false;
  // callbacks 是整个 props 对象：selectedSessionIds 每次选中都是新 Set，onXxx 现在已在
  // 页面侧固定。所以不能拿它的引用当判据（那等于 memo 永不命中），要逐个比卡片真正
  // 渲染时读到的字段。
  if (!areCardStaticCallbacksEqual(prev.callbacks, next.callbacks)) return false;
  if (!isRowCardStateEqual(next.row, prev, next)) return false;
  return areCardHandlersEqual(prev, next);
});

interface ClusterViewProps {
  item: ClusterItem;
  columnId?: SessionKanbanColumn;
  locale: DashboardLocale;
  dragCluster: { chatId: string; col: SessionKanbanColumn } | null;
  cardProps: CardSharedProps;
  expandKey: string;
  expanded: boolean;
  /** 展开态下该簇最多渲染的成员卡数（列分页预算截断）；折叠态忽略。 */
  memberCap: number;
  onToggleExpanded: (key: string) => void;
  onDragStartCluster: (chatId: string, col: SessionKanbanColumn, event: DragEvent<HTMLElement>) => void;
}

function ClusterViewBase(props: ClusterViewProps): React.JSX.Element {
  const item = props.item;
  if (item.type === 'card') return <KanbanCard {...props.cardProps} row={item.row} chatAvatar />;
  const title = chatDisplayTitle(item.rows[0]) ?? item.chatId;
  const dragging = props.dragCluster?.chatId === item.chatId && props.dragCluster.col === props.columnId;
  const visibleRows = props.expanded
    ? (props.memberCap >= 0 ? item.rows.slice(0, props.memberCap) : item.rows)
    : [];
  return (
    <div className={`kanban-cluster${props.expanded ? ' expanded' : ' collapsed'}${dragging ? ' dragging' : ''}`} data-chat={item.chatId}>
      <header
        draggable
        title={`${title} · ${t('sessions.kanban.clusterDragHint')}`}
        onDragStart={event => {
          if (props.columnId) props.onDragStartCluster(item.chatId, props.columnId, event);
        }}
      >
        <span className="kanban-cluster-avatar" dangerouslySetInnerHTML={rawHtml(chatAvatarHtml({ chatId: item.chatId, name: title, size: 'sm' }))} />
        <span className="kanban-cluster-name">{title}</span>
        <span className="kanban-cluster-count">{item.rows.length}</span>
        <button
          type="button"
          className="kanban-cluster-toggle"
          aria-expanded={props.expanded}
          title={t(props.expanded ? 'sessions.kanban.clusterCollapse' : 'sessions.kanban.clusterExpand')}
          aria-label={t(props.expanded ? 'sessions.kanban.clusterCollapse' : 'sessions.kanban.clusterExpand')}
          onClick={(event) => {
            event.stopPropagation();
            props.onToggleExpanded(props.expandKey);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5.5 6.5 2.5 2.5 2.5-2.5" /></svg>
        </button>
      </header>
      {visibleRows.map(row => <KanbanCard key={row.sessionId} {...props.cardProps} row={row} />)}
    </div>
  );
}

/**
 * 群簇/单卡包装器使用精准比较器，避免仅因 `cardProps` 或 `buildFlowModel` 生成了新包装对象
 * 就让整板所有未受影响的列与群簇穿透 memo 重渲染：
 * - 单卡分支与 KanbanCard 共用单卡等价判据（语言切换由 KanbanCard 内部的 useT() 订阅）；
 * - 折叠群簇仅依赖簇头元数据、成员引用、本簇拖拽态、namesVersion 与 locale；
 * - 展开群簇再额外比较 memberCap 及每个可见成员的交互/选中状态。
 */
const ClusterView = memo(ClusterViewBase, (prev, next) => {
  const prevItem = prev.item;
  const nextItem = next.item;
  if (prevItem.type !== nextItem.type) return false;

  if (prevItem.type === 'card' && nextItem.type === 'card') {
    if (prevItem.row !== nextItem.row) return false;
    if (!areCardStaticCallbacksEqual(prev.cardProps.callbacks, next.cardProps.callbacks)) return false;
    if (!isRowCardStateEqual(nextItem.row, prev.cardProps, next.cardProps)) return false;
    return areCardHandlersEqual(prev.cardProps, next.cardProps);
  }

  if (prevItem.type !== 'cluster' || nextItem.type !== 'cluster') return false;
  if (prev.locale !== next.locale) return false;
  if (prevItem.chatId !== nextItem.chatId) return false;
  if (prev.columnId !== next.columnId) return false;
  if (prev.expandKey !== next.expandKey) return false;
  if (prev.expanded !== next.expanded) return false;
  if (prev.onToggleExpanded !== next.onToggleExpanded) return false;
  if (prev.onDragStartCluster !== next.onDragStartCluster) return false;

  const prevDragging = prev.dragCluster?.chatId === prevItem.chatId && prev.dragCluster.col === prev.columnId;
  const nextDragging = next.dragCluster?.chatId === nextItem.chatId && next.dragCluster.col === next.columnId;
  if (prevDragging !== nextDragging) return false;

  if (prev.cardProps.callbacks.namesVersion !== next.cardProps.callbacks.namesVersion) return false;
  if (!sameRowList(prevItem.rows, nextItem.rows)) return false;

  if (!next.expanded) return true;

  if (prev.memberCap !== next.memberCap) return false;
  if (!areCardStaticCallbacksEqual(prev.cardProps.callbacks, next.cardProps.callbacks)) return false;
  if (!areCardHandlersEqual(prev.cardProps, next.cardProps)) return false;
  const visibleLen = next.memberCap >= 0 ? Math.min(nextItem.rows.length, next.memberCap) : nextItem.rows.length;
  for (let i = 0; i < visibleLen; i++) {
    if (!isRowCardStateEqual(nextItem.rows[i], prev.cardProps, next.cardProps)) return false;
  }
  return true;
});

function SessionsKanbanViewBase(props: SessionsKanbanProps): React.JSX.Element {
  // 看板自身被 React.memo 包裹，必须主动订阅 locale，否则切语言时列头/空列/分页按钮停在旧语言。
  const locale = useDashboardLocale();
  const [frozenProps, setFrozenProps] = useState<SessionsKanbanProps | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ kind: 'card'; id: string } | { kind: 'cluster'; chatId: string; col: SessionKanbanColumn } | null>(null);
  const [dragOverCol, setDragOverCol] = useState<SessionKanbanColumn | string | null>(null);
  const [dropBeforeId, setDropBeforeId] = useState<string | null>(null);
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(() => new Set());
  // 每列已展开到第几页（缺省 1 页 = KANBAN_COLUMN_PAGE 个卡片/群簇）。
  const [columnPages, setColumnPages] = useState<Partial<Record<SessionKanbanColumn, number>>>({});
  const frozen = !!editingId || !!drag;
  // 非冻结态直接消费最新 props，消除原先每轮 props->state 同步带来的双重整树渲染；
  // 仅在拖拽/行内重命名等冻结期间锁定进入冻结前的快照，解除冻结后立即平滑切回最新 props。
  const display = frozen ? (frozenProps ?? props) : props;

  const hostRef = useRef<HTMLElement | null>(props.host);
  const committedDisplayRef = useRef<SessionsKanbanProps>(display);
  const scrollTopsRef = useRef<Map<string, number>>(new Map());
  const prevCommittedModelRef = useRef<FlowModel | null>(null);
  const modelCacheRef = useRef<{ rows: any[]; model: FlowModel } | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const groupsRef = useRef<Map<SessionKanbanColumn, any[]>>(new Map());
  const rowByIdRef = useRef<Map<string, any>>(new Map());
  const dragRef = useRef<typeof drag>(drag);
  const editingIdRef = useRef<string | null>(editingId);

  const cancelOpen = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const freezeSnapshot = useCallback(() => {
    if (!dragRef.current && !editingIdRef.current) {
      captureScrollTops(hostRef.current, scrollTopsRef.current);
    }
    setFrozenProps(prev => prev ?? committedDisplayRef.current);
  }, []);

  const model = useMemo(() => {
    const cached = modelCacheRef.current;
    if (cached && sameRowList(cached.rows, display.rows)) return cached.model;
    const next = buildFlowModel(display.rows);
    modelCacheRef.current = { rows: display.rows, model: next };
    return next;
  }, [display.rows]);

  useLayoutEffect(() => {
    hostRef.current = props.host;
  }, [props.host]);

  useLayoutEffect(() => {
    committedDisplayRef.current = display;
  }, [display]);

  useLayoutEffect(() => {
    dragRef.current = drag;
    editingIdRef.current = editingId;
  }, [drag, editingId]);

  useLayoutEffect(() => {
    groupsRef.current = model.groups;
    rowByIdRef.current = model.rowById;
    const prevModel = prevCommittedModelRef.current;
    prevCommittedModelRef.current = model;
    // 仅在有效显示数据（model）实际发生变更时才恢复列滚动位置，
    // 跳过首次挂载以及无数据变更的重渲染（如勾选、SSE 心跳），避免无意义的强制回流。
    if (prevModel === null || prevModel === model) return;
    for (const col of model.columns) {
      if (col.rows.length === 0) scrollTopsRef.current.delete(col.id);
    }
    restoreScrollTops(props.host, scrollTopsRef.current);
  }, [model, props.host]);

  useEffect(() => () => cancelOpen(), [cancelOpen]);

  const onColumnScroll = useCallback((columnId: SessionKanbanColumn, el: HTMLDivElement) => {
    if (el.scrollTop > 0) scrollTopsRef.current.set(columnId, el.scrollTop);
    else scrollTopsRef.current.delete(columnId);
  }, []);

  const clearDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
    setDragOverCol(null);
    setDropBeforeId(null);
    if (!editingIdRef.current) setFrozenProps(null);
  }, []);

  const toggleExpandedCluster = useCallback((key: string) => {
    setExpandedClusters(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const onBeginEdit = useCallback((row: any) => {
    cancelOpen();
    freezeSnapshot();
    editingIdRef.current = row.sessionId;
    setEditingId(row.sessionId);
  }, [cancelOpen, freezeSnapshot]);

  // 只依赖 onToggleSelect / onDetails / onMoveRows，不依赖整个 display：display 每次更新都是新对象，
  // 挂在它上面会让这些回调（进而每张卡片的 props）跟着换引用。
  const onToggleSelect = display.onToggleSelect;
  const onDetails = display.onDetails;
  const onMoveRows = display.onMoveRows;
  // 单击打开详情；Shift / ⌘ / Ctrl + 单击（或卡片左上角的勾选框）才是选中。
  // 打开详情延后 220ms，好让双击改名能把它取消掉。
  const onCardClick = useCallback((row: any, event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest('a, button, input, label')) return;
    cancelOpen();
    if (event.shiftKey || event.metaKey || event.ctrlKey) {
      onToggleSelect(row);
      return;
    }
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      onDetails(row);
    }, 220);
  }, [cancelOpen, onDetails, onToggleSelect]);

  // 键盘：Enter 打开详情，空格切换选中。
  const onCardKeyDown = useCallback((row: any, event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    if (event.key === 'Enter') onDetails(row);
    else onToggleSelect(row);
  }, [onDetails, onToggleSelect]);

  const onDragStartCard = useCallback((row: any, event: DragEvent<HTMLElement>) => {
    cancelOpen();
    freezeSnapshot();
    const nextDrag = { kind: 'card' as const, id: String(row.sessionId) };
    dragRef.current = nextDrag;
    setDrag(nextDrag);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(row.sessionId));
    }
  }, [cancelOpen, freezeSnapshot]);

  const onDragStartCluster = useCallback((chatId: string, col: SessionKanbanColumn, event: DragEvent<HTMLElement>) => {
    cancelOpen();
    freezeSnapshot();
    const nextDrag = { kind: 'cluster' as const, chatId, col };
    dragRef.current = nextDrag;
    setDrag(nextDrag);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', `cluster:${chatId}`);
    }
  }, [cancelOpen, freezeSnapshot]);

  const onColumnDragOver = useCallback((columnId: SessionKanbanColumn | string, event: DragEvent<HTMLElement>) => {
    if (!dragRef.current) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDragOverCol(columnId);
    setDropBeforeId(insertBeforeCard(event.currentTarget, event.clientY)?.dataset.id ?? null);
  }, []);

  const onColumnDrop = useCallback((columnId: SessionKanbanColumn, event: DragEvent<HTMLElement>) => {
    const currentDrag = dragRef.current;
    if (!currentDrag) return;
    event.preventDefault();
    const beforeCard = insertBeforeCard(event.currentTarget, event.clientY);
    clearDrag();
    const groups = groupsRef.current;
    const targetCol = columnId;
    if (currentDrag.kind === 'cluster') {
      const members = (groups.get(currentDrag.col) ?? [])
        .filter((row: any) => String(row.chatId) === currentDrag.chatId)
        .filter((row: any) => !(row.status === 'closed' && targetCol !== 'done'));
      if (!members.length) return;
      const memberIds = new Set(members.map((row: any) => row.sessionId));
      const colRows = (groups.get(targetCol) ?? []).filter((row: any) => !memberIds.has(row.sessionId));
      let index = beforeCard ? colRows.findIndex((row: any) => row.sessionId === beforeCard.dataset.id) : colRows.length;
      if (index < 0) index = colRows.length;
      const prevRow = index > 0 ? colRows[index - 1] : null;
      const nextRow = index < colRows.length ? colRows[index] : null;
      const base = computeDropPosition(
        prevRow ? effectiveKanbanPosition(prevRow) : null,
        nextRow ? effectiveKanbanPosition(nextRow) : null,
      );
      onMoveRows(members.map((row: any, i: number) => ({ row, column: targetCol, position: base + i * 0.001 })));
      return;
    }

    const row = rowByIdRef.current.get(currentDrag.id);
    if (!row) return;
    if (row.status === 'closed' && targetCol !== 'done') return;
    const colRows = (groups.get(targetCol) ?? []).filter((candidate: any) => candidate.sessionId !== currentDrag.id);
    let index = beforeCard ? colRows.findIndex((candidate: any) => candidate.sessionId === beforeCard.dataset.id) : colRows.length;
    if (index < 0) index = colRows.length;
    const prevRow = index > 0 ? colRows[index - 1] : null;
    const nextRow = index < colRows.length ? colRows[index] : null;
    const position = computeDropPosition(
      prevRow ? effectiveKanbanPosition(prevRow) : null,
      nextRow ? effectiveKanbanPosition(nextRow) : null,
    );
    onMoveRows([{ row, column: targetCol, position }]);
  }, [clearDrag, onMoveRows]);

  // 卡片 memo 只在 props 引用不变时才生效，所以这里必须是稳定引用：以前它是渲染
  // 体里的字面量 + 内联箭头函数（onEditDone），每次渲染都全新，等于 memo 永远命不中。
  const onEditDone = useCallback(() => {
    editingIdRef.current = null;
    setEditingId(null);
    if (!dragRef.current) setFrozenProps(null);
  }, []);
  const cardProps = useMemo(() => ({
    dragId: drag?.kind === 'card' ? drag.id : null,
    dropBeforeId,
    editingId,
    callbacks: display,
    cancelOpen,
    onBeginEdit,
    onCardClick,
    onCardKeyDown,
    onDragStartCard,
    onEditDone,
  }), [
    cancelOpen, display, dropBeforeId, drag, editingId,
    onBeginEdit, onCardClick, onCardKeyDown, onDragStartCard, onEditDone,
  ]);

  // 分页按「成员卡」计数而不是按群簇：群簇只是折叠 UI，一个热闹群可能有几百个成员，
  // 按簇切页会出现「按钮说还有 5 张、点开只有一个折叠标题」与「展开即渲染全部成员」
  // 两种绕过渲染上限的形态。预算、成员截断与剩余数统一由 paginateColumnEntries 给出。
  const columnPaging = (column: FlowColumnModel) => {
    const budget = (columnPages[column.id] ?? 1) * KANBAN_COLUMN_PAGE;
    return paginateColumnEntries(
      column.clusters.map(item => ({
        size: item.type === 'card' ? 1 : item.rows.length,
        expanded: item.type === 'cluster' && expandedClusters.has(`${column.id}:${item.chatId}`),
      })),
      budget,
    );
  };

  return (
    <>
      {model.columns.map(column => {
        const paging = columnPaging(column);
        const visibleItems = column.clusters.slice(0, paging.visibleCount);
        return (
        <section
          key={column.id}
          className={`kanban-column kanban-${column.id}${dragOverCol === column.id ? ' drag-over' : ''}`}
          data-col={column.id}
          onDragOver={event => onColumnDragOver(column.id, event)}
          onDrop={event => onColumnDrop(column.id, event)}
          onDragEnd={clearDrag}
        >
          <header>
            <span className={`kanban-col-dot ${kanbanColumnDotClass(column.id)}`} aria-hidden="true" />
            <h2>{t(column.labelKey)}</h2>
            <span className="kanban-col-count">{column.rows.length + column.hiddenCount}</span>
          </header>
          <div
            className="kanban-col-list"
            onScroll={event => onColumnScroll(column.id, event.currentTarget)}
          >
            {column.rows.length ? (
              visibleItems.map((item, index) => {
                const expandKey = item.type === 'cluster' ? `${column.id}:${item.chatId}` : '';
                return (
                  <ClusterView
                    key={item.type === 'card' ? item.row.sessionId : item.chatId}
                    item={item}
                    columnId={column.id}
                    locale={locale}
                    dragCluster={drag?.kind === 'cluster' ? drag : null}
                    cardProps={cardProps}
                    expandKey={expandKey}
                    expanded={!!expandKey && expandedClusters.has(expandKey)}
                    memberCap={paging.memberCaps[index] ?? -1}
                    onToggleExpanded={toggleExpandedCluster}
                    onDragStartCluster={onDragStartCluster}
                  />
                );
              })
            ) : (
              <div className="kanban-col-empty">{t('sessions.board.emptyColumn')}</div>
            )}
            {paging.hiddenUnits > 0 ? (
              <button
                type="button"
                className="kanban-col-more kanban-col-show-more"
                onClick={() => setColumnPages(prev => ({ ...prev, [column.id]: (prev[column.id] ?? 1) + 1 }))}
              >
                {t('sessions.kanban.showMore', { count: paging.hiddenUnits })}
              </button>
            ) : null}
            {column.hiddenCount ? (
              <div className="kanban-col-more">{t('sessions.kanban.moreHidden', { count: column.hiddenCount })}</div>
            ) : null}
          </div>
        </section>
        );
      })}
    </>
  );
}

export const SessionsKanbanView = memo(SessionsKanbanViewBase, areKanbanViewPropsEqual);
SessionsKanbanView.displayName = 'SessionsKanbanView';
