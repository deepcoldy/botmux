import { CREATE_IMAGE_TYPES, CREATE_IMAGE_MAX_COUNT, CREATE_IMAGE_MAX_BYTES, CREATE_IMAGE_MAX_TOTAL_BYTES, imageFileDataUrl } from './image-upload.js';
import { deploymentSupports, useProviderRoster } from './provider-roster.js';
import { useSessionWaitingNow } from './session-waiting-clock.js';
import { isWecomSource, providerBotKey, providerOfBotKey, sessionSupports, sessionMutationPayload, sessionWriteHeaders, sessionWritesControlled } from './providers/registry.js';
import { sessionDisplayTitle, sessionEditableTitle, sessionLastActivityAt, sessionSupportReason } from './sessions.js';
import { ModelPinChip } from './model-pin.js';
import type React from 'react';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import { closeResidualIsLocal, describeCloseResidual, parseCloseResidual } from '../../core/close-residual.js';
import { daemonVersionDiffersFromDisk, stripBotmuxVersionPrefix } from '../../utils/daemon-version-display.js';
import {
  IDLE_CLEANUP_HOUR_OPTIONS,
  idleCleanupHoursLabel,
  parseIdleCleanupHours,
  selectCleanupCandidates,
  type IdleCleanupHours,
} from '../session-cleanup.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { DocCommentFailures } from './doc-comment-failures.js';
import { useStoreSelector, useT } from './react-hooks.js';
import { copyText } from './clipboard.js';
import { FeedGroupPicker } from './feed-group-picker.js';
import { ModalDialog } from './modal-dialog.js';
import { FeedGroupAuthOverlay, FeedGroupAuthPrompt, useFeedGroups } from './feed-groups.js';
import { BotMultiSelect } from './bot-multi-select.js';
import {
  normalizeSessionsViewMode,
  readStoredCreateKeepOpen,
  readStoredHiddenTableColumns,
  readStoredSessionsShowUnknownChats,
  readStoredSessionsViewMode,
  type SessionsViewMode,
  writeStoredCreateKeepOpen,
  writeStoredHiddenTableColumns,
  writeStoredSessionsShowUnknownChats,
  writeStoredSessionsViewMode,
} from './preferences.js';
import { OPEN_CREATE_SESSION_EVENT, consumePendingCreateSession } from './create-session-entry.js';
import { clearHashQueryParam, hashQueryParam } from './dashboard-routes.js';
import { dashboardLoginHref } from './auth-login.js';
import { useClosedHistorySearch } from './closed-history-search.js';
import {
  CLI_FILTER_OPTIONS,
  ICON,
  SESSION_STATUS_OPTIONS,
  canRestartSession,
  drawerFootActions,
  clearSessionFilters,
  cssToken,
  filterSessionRows,
  hasActiveSessionFilters,
  SESSION_SCOPE_ANY,
  SESSION_SCOPE_OPEN,
  SESSION_SCOPE_RESIDENT,
  resolveSessionScope,
  type SessionRowFilters,
  fetchPickerBots,
  formatSessionTime,
  formatSessionRowUsage,
  isUnknownChatSession,
  lockActionLabel,
  openWriteLink,
  copySpawnCommand,
  repoBasename,
  restartConfirmMessage,
  restartErrorMessage,
  resumeErrorMessage,
  sessionLocationText,
  preferChatFilterLabel,
  sessionLocationTitle,
  sessionRuntimeCounts,
  sessionStatusText,
  shouldOpenWritableTerminal,
  terminalHref,
  tokenCount,
  type PickerBot,
  type SessionRowContextUsage,
  type SessionRowTokenUsage,
} from './sessions.js';
import { addMonitorRoomSessionIds, monitorRoomUrl } from './monitor-room-store.js';
import { dashboardShellAllowsWebTerminal } from './client-shell.js';
import { FeishuHistoryView } from './session-history/FeishuHistoryView.js';
import type { HistoryMessageItem, HistoryReaction, HistoryState } from './session-history/types.js';
import { CreateActionButton, DropdownMenu, IconTip, LoadingState } from './dashboard-components.js';
import { LoadFailureNotice, type LoadFailure } from './load-failure.js';
import {
  filterMentionBots,
  findMentionTrigger,
  insertBotMention,
  insertImageMarkers,
  mapRangeThroughEdit,
  recoverTextEdit,
  removeOwnedImageMarkers,
  type MentionTrigger,
  type TextEdit,
  type TextRange,
} from './create-session-composer.js';
import { store } from './store.js';
import {
  botAvatarHtml,
  botDisplayName,
  chatDisplayTitle,
  loadNameMaps,
  relTime,
  sessionRuntimeLabel,
  sessionTitleTooltip,
  t,
  ui,
} from './ui.js';
import { isOffBoardKanbanRow, type SessionKanbanColumn } from './kanban-model.js';
import { sessionTaskStatusText, statusFilterLabel, sessionTaskTone } from './session-task-view.js';
import {
  SessionsKanbanView,
  type SessionsKanbanIcons,
  type SessionsKanbanMove,
} from './sessions-kanban.js';
import { SessionSnapshotBadge } from './session-snapshot-badge.js';
import { SandboxDriftChip } from './session-sandbox-drift-chip.js';
import {
  QoderAvailableCommandsPanel,
  QoderRuntimeModeControl,
  RuntimeModeBadge,
  type DashboardQoderAvailableCommand,
} from './session-qoder-metadata.js';
import { toast } from './toast.js';
import { confirm } from './confirm-modal.js';
import { SessionEnvLiveModal } from './session-env-editor.js';
import { controlCsrfHeaders } from './control-csrf.js';
import {
  appendOptimisticHistoryMessage,
  mergeOptimisticHistoryMessages,
  UserBridgeComposer,
  type UserBridgeInfo,
  type UserBridgeOptimisticMessage,
  type UserBridgeReplyTarget,
} from './session-history/UserBridgeComposer.js';

import { supportsPrivateGuidance } from '../../utils/duty-turn.js';
import { useAssistantNotes, usePrivateHistory } from './session-history/AssistantComposer.js';

type SessionRow = Record<string, any> & {
  sessionId: string;
  status: string;
  cliId?: string;
  chatType?: string;
  chatId?: string;
  backendType?: string;
  privateGuidanceAllowed?: boolean;
  tokenUsage?: SessionRowTokenUsage | null;
  credits?: number | null;
  contextUsage?: SessionRowContextUsage | null;
  runtimeMode?: string | null;
  qoderModeBypassBlocked?: boolean;
  qoderAvailableCommands?: DashboardQoderAvailableCommand[] | null;
};

type FiltersState = SessionRowFilters;

type ChatFilterOption = { value: string; label: string };
type SessionLinkState = { id: string; state: 'loading' | 'unavailable' | 'failed' };

function initialFilters(q: string, showUnknownChats: boolean): FiltersState {
  return { q, scope: '', status: '', adopt: '', bot: '', chat: '', cli: '', showUnknownChats };
}

/**
 * Shared state controller for `HistoryModal`. A single monotonic generation ref
 * guards initial loads, earlier-page pagination, reaction hydration, post-send
 * background refreshes, and modal close so an older slow response can never
 * overwrite newer messages or a reopened modal.
 */
export function useSessionHistoryState() {
  const [historyState, setHistoryState] = useState<HistoryState | null>(null);
  const historyStateRef = useRef<HistoryState | null>(null);
  historyStateRef.current = historyState;
  const requestGenRef = useRef(0);
  const loadedOlderRef = useRef(false);

  const hydrateHistoryReactions = useCallback((sessionId: string, messages: readonly HistoryMessageItem[], seq: number): void => {
    const ids = messages
      .filter(m => !m.deleted && m.reactions === undefined && typeof m.messageId === 'string' && m.messageId.startsWith('om_'))
      .map(m => m.messageId!);
    if (ids.length === 0) return;
    void (async () => {
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/history/reactions?messageIds=${encodeURIComponent(ids.join(','))}`,
        );
        if (!res.ok || requestGenRef.current !== seq) return;
        const body = await res.json().catch(() => ({}));
        if (requestGenRef.current !== seq) return;
        const byId = body?.reactionsByMessageId as Record<string, HistoryReaction[]> | undefined;
        if (!byId || typeof byId !== 'object') return;
        setHistoryState(prev => {
          if (!prev || prev.sessionId !== sessionId || requestGenRef.current !== seq) return prev;
          return {
            ...prev,
            messages: prev.messages.map(m => (
              m.messageId && Array.isArray(byId[m.messageId])
                ? { ...m, reactions: byId[m.messageId] }
                : m
            )),
          };
        });
      } catch { /* graceful degradation */ }
    })();
  }, []);

  const closeHistoryModal = useCallback((): void => {
    requestGenRef.current += 1;
    loadedOlderRef.current = false;
    setHistoryState(null);
  }, []);

  const openHistoryModal = useCallback((row: any): void => {
    if (!sessionSupports(row, 'history')) return;
    const seq = ++requestGenRef.current;
    loadedOlderRef.current = false;
    setHistoryState({ sessionId: row.sessionId, loading: true, messages: [] });
    void (async () => {
      try {
        const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/history?limit=80`);
        if (requestGenRef.current !== seq) return;
        if (r.status === 401 || r.status === 403) {
          const accessError: HistoryState['accessError'] = r.status === 403 || r.headers.get('x-botmux-auth-scope') === 'workbench'
            ? { kind: 'forbidden' }
            : {
              kind: 'sign-in',
              loginUrl: dashboardLoginHref(r.headers.get('x-botmux-login-url') ?? undefined,
                `#/sessions?history=${encodeURIComponent(row.sessionId)}`),
            };
          setHistoryState({ sessionId: row.sessionId, loading: false, messages: [], accessError });
          return;
        }
        const body = await r.json().catch(() => ({}));
        if (requestGenRef.current !== seq) return;
        if (!r.ok || body?.ok === false) {
          const errCode = String(body?.error ?? r.status);
          let staleHint: HistoryState['staleHint'];
          if ((errCode === 'not_found_yet' || errCode === 'not_found') && row.larkAppId) {
            try {
              // `diskVersion` is absent when the server cannot tell what is on
              // disk (compiled binary): then no stale hint, never an inverted one.
              const status = await fetch('/api/update/status', { cache: 'no-store' }).then(res => res.json()) as {
                diskVersion?: string;
                runningDaemons?: Array<{ larkAppId: string; version?: string }>;
              };
              const running = status.runningDaemons?.find(d => d.larkAppId === row.larkAppId)?.version;
              if (daemonVersionDiffersFromDisk(running, status.diskVersion)) {
                staleHint = {
                  running: stripBotmuxVersionPrefix(running!),
                  disk: stripBotmuxVersionPrefix(status.diskVersion!),
                };
              }
            } catch { /* raw not_found only */ }
          }
          if (requestGenRef.current !== seq) return;
          setHistoryState(prev => prev && prev.sessionId === row.sessionId ? {
            ...prev,
            sessionId: row.sessionId,
            loading: false,
            messages: prev.messages,
            error: errCode,
            staleHint,
          } : prev);
          return;
        }
        if (!isHistoryPage(body)) {
          setHistoryState(prev => prev && prev.sessionId === row.sessionId ? {
            ...prev, loading: false, error: t('sessions.history.invalidPage'),
          } : prev);
          return;
        }
        const messages: HistoryMessageItem[] = body.messages;
        const scope = body.scope === 'chat' ? 'chat' : 'thread';
        setHistoryState(prev => prev && prev.sessionId === row.sessionId ? {
          sessionId: row.sessionId,
          loading: false,
          messages: mergeOptimisticHistoryMessages(messages, prev.messages),
          ownerOpenId: body.ownerOpenId,
          scope,
          hasMore: Boolean(body.hasMore && body.pageToken),
          pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
        } : prev);
        hydrateHistoryReactions(row.sessionId, messages, seq);
      } catch (e) {
        if (requestGenRef.current !== seq) return;
        setHistoryState(prev => prev && prev.sessionId === row.sessionId ? {
          ...prev,
          sessionId: row.sessionId,
          loading: false,
          messages: prev.messages,
          error: String(e),
        } : prev);
      }
    })();
  }, [hydrateHistoryReactions]);

  const loadMoreSessionHistory = useCallback((): void => {
    const current = historyStateRef.current;
    if (!current || current.loading || current.loadingMore || !current.hasMore || !current.pageToken) return;
    const { sessionId, pageToken } = current;
    const seq = requestGenRef.current;
    setHistoryState(prev => prev && prev.sessionId === sessionId ? { ...prev, loadingMore: true, loadMoreFailed: false } : prev);
    void (async () => {
      try {
        const r = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/history?limit=50&pageToken=${encodeURIComponent(pageToken)}`,
        );
        if (requestGenRef.current !== seq) return;
        const body = await r.json().catch(() => ({}));
        if (requestGenRef.current !== seq) return;
        if (!r.ok || body?.ok === false || !isHistoryPage(body, pageToken)) throw new Error('history_page_unavailable');
        const older: HistoryMessageItem[] = body.messages;
        loadedOlderRef.current = true;
        setHistoryState(curr => {
          if (!curr || curr.sessionId !== sessionId || requestGenRef.current !== seq) return curr;
          const seen = new Set(curr.messages.map(m => m.messageId).filter(Boolean));
          const uniqueOlder = older.filter(m => !m.messageId || !seen.has(m.messageId));
          return {
            ...curr,
            loadingMore: false,
            messages: [...uniqueOlder, ...curr.messages],
            hasMore: Boolean(body.hasMore && body.pageToken),
            pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
          };
        });
        hydrateHistoryReactions(sessionId, older, seq);
      } catch {
        if (requestGenRef.current !== seq) return;
        setHistoryState(curr => curr?.sessionId === sessionId ? { ...curr, loadingMore: false, loadMoreFailed: true } : curr);
      }
    })();
  }, [hydrateHistoryReactions]);

  const appendHistoryOptimisticMessage = useCallback((sessionId: string, message: UserBridgeOptimisticMessage): void => {
    setHistoryState(prev => {
      if (!prev || prev.sessionId !== sessionId) return prev;
      return {
        ...prev,
        loading: false,
        error: undefined,
        messages: appendOptimisticHistoryMessage(prev.messages, message),
      };
    });
  }, []);

  const updateHistoryReactions = useCallback((
    sessionId: string,
    messageId: string,
    reactions: HistoryReaction[],
  ): void => {
    setHistoryState(prev => {
      if (!prev || prev.sessionId !== sessionId) return prev;
      return {
        ...prev,
        messages: prev.messages.map(message => message.messageId === messageId
          ? { ...message, reactions }
          : message),
      };
    });
  }, []);

  const refreshHistoryModal = useCallback(async (sessionId: string): Promise<void> => {
    const seq = ++requestGenRef.current;
    // Bumping `requestGenRef` supersedes any in-flight `loadMoreSessionHistory`
    // from an earlier generation (which will early-return without resetting
    // `loadingMore`). Clear any stale `loadingMore` flag immediately so a
    // failed refresh can never leave pagination stuck disabled.
    setHistoryState(prev => (
      prev && prev.sessionId === sessionId && prev.loadingMore
        ? { ...prev, loadingMore: false }
        : prev
    ));
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/history?limit=80`, { cache: 'no-store' });
      if (requestGenRef.current !== seq) return;
      const body = await r.json().catch(() => ({}));
      if (requestGenRef.current !== seq) return;
      if (!r.ok || body?.ok === false || !Array.isArray(body.messages)) return;
      const latest: HistoryMessageItem[] = body.messages;
      setHistoryState(prev => {
        if (!prev || prev.sessionId !== sessionId || requestGenRef.current !== seq) return prev;
        const latestIds = new Set(latest.map(m => m.messageId).filter(Boolean));
        const earliestLatestTime = latest[0]?.createTime;
        const seenOlderIds = new Set<string>();
        const preservedOlder = loadedOlderRef.current && typeof earliestLatestTime === 'number'
          ? prev.messages.filter(m => {
            if ((m as { _optimistic?: boolean })._optimistic) return false;
            if (typeof m.createTime !== 'number' || m.createTime > earliestLatestTime) return false;
            if (m.messageId) {
              if (latestIds.has(m.messageId) || seenOlderIds.has(m.messageId)) return false;
              seenOlderIds.add(m.messageId);
            }
            return true;
          })
          : [];
        const mergedLatest = mergeOptimisticHistoryMessages(latest, prev.messages);
        return {
          ...prev,
          loading: false,
          loadingMore: false,
          error: undefined,
          ownerOpenId: body.ownerOpenId ?? prev.ownerOpenId,
          scope: body.scope === 'chat' ? 'chat' : body.scope === 'thread' ? 'thread' : prev.scope,
          messages: preservedOlder.length > 0 ? [...preservedOlder, ...mergedLatest] : mergedLatest,
          ...(loadedOlderRef.current
            ? {}
            : {
                hasMore: Boolean(body.hasMore && body.pageToken),
                pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
              }),
        };
      });
      hydrateHistoryReactions(sessionId, latest, seq);
    } catch { /* silent background refresh */ }
  }, [hydrateHistoryReactions]);

  return {
    historyState,
    openHistoryModal,
    closeHistoryModal,
    loadMoreSessionHistory,
    appendHistoryOptimisticMessage,
    updateHistoryReactions,
    refreshHistoryModal,
  };
}
type TerminalState = {
  sessionId: string;
  url: string | null;
  loading: boolean;
};

type CreateSessionState = {
  bots: PickerBot[];
  loading?: boolean;
  /** 机器人列表读取失败：画成失败 + 重试，不画成「没有在线的机器人」。 */
  loadFailure?: LoadFailure;
  success?: any;
};

type CreateSessionImage = {
  id: string;
  marker: string;
  /** Range of this image's generated marker occurrence inside draft.content. */
  markerRange: TextRange;
  /** Separator spaces inserted for this marker, rather than pre-existing text. */
  ownedSeparators: TextRange[];
  name: string;
  mimeType: string;
  size: number;
  data: { dataBase64: string; previewUrl: string } | null;
};
type CreateSessionDraft = { content: string; images: CreateSessionImage[] };

function createSessionImageMarker(ordinal: number): string {
  return `[${t('sessions.create.imageMarker', { n: String(ordinal) })}]`;
}

function mapCreateSessionImagesThroughEdit(
  images: readonly CreateSessionImage[],
  edit: TextEdit,
): CreateSessionImage[] {
  return images.map(image => ({
    ...image,
    markerRange: mapRangeThroughEdit(image.markerRange, edit),
    ownedSeparators: image.ownedSeparators.map(range => mapRangeThroughEdit(range, edit)),
  }));
}

function mapCreateSessionImagesThroughChange(
  images: readonly CreateSessionImage[],
  oldText: string,
  newText: string,
  caret?: number,
): CreateSessionImage[] {
  return mapCreateSessionImagesThroughEdit(images, recoverTextEdit(oldText, newText, caret));
}

function removeCreateSessionImage(
  draft: CreateSessionDraft,
  id: string,
): { draft: CreateSessionDraft; mapOffset: (offset: number) => number } {
  const removed = draft.images.find(image => image.id === id);
  if (!removed) return { draft, mapOffset: offset => offset };
  const remaining = draft.images.filter(image => image.id !== id);
  const reconciled = removeOwnedImageMarkers({
    text: draft.content,
    removedRange: removed.markerRange,
    removedMarker: removed.marker,
    removedSeparators: removed.ownedSeparators,
    remaining: remaining.map(image => ({
      marker: image.marker,
      range: image.markerRange,
      separators: image.ownedSeparators,
    })),
    markerForIndex: index => createSessionImageMarker(index + 1),
  });
  return {
    draft: {
      content: reconciled.text,
      images: remaining.map((image, index) => ({
        ...image,
        marker: reconciled.markers[index]!.marker,
        markerRange: reconciled.markers[index]!.range,
        ownedSeparators: reconciled.markers[index]!.separators,
      })),
    },
    mapOffset: reconciled.mapOffset,
  };
}

type IdleCleanupCounts = { idle: number; dormant: number };

type IdleCleanupBarProps = {
  busy: boolean;
  hours: IdleCleanupHours;
  status: string;
  countForHours: (hours: IdleCleanupHours) => IdleCleanupCounts;
  onRun: (hours: IdleCleanupHours) => Promise<void>;
};

type IdleCleanupHoursValue = `${IdleCleanupHours}`;

const idleCleanupThresholdOptions = IDLE_CLEANUP_HOUR_OPTIONS.map(hours => ({
  hours,
  value: String(hours) as IdleCleanupHoursValue,
  label: idleCleanupHoursLabel(hours),
}));

function rawHtml(html: string): { __html: string } {
  return { __html: html };
}

function windowStorage(): Storage | undefined {
  return typeof window === 'undefined' ? undefined : window.localStorage;
}

function StatusBadge(props: { row: any }): React.JSX.Element {
  const { row } = props;
  const waitingNow = useSessionWaitingNow(row.status !== 'closed' && row.waiting != null);
  const tone = sessionTaskTone(row);
  return (
    <>
      <span
        className={`status status-task-${tone}`}
        data-restore-failed={row.restoreFailed === true && row.status !== 'closed' ? 'true' : undefined}
      >
        {sessionTaskStatusText(row, waitingNow)}
      </span>
      <SessionSnapshotBadge stale={row.snapshotStale} />
    </>
  );
}

/** 任务态徽标：机器可能空闲，但 transcript 里还有未完成的 TODO。挂在卡片上让人
 *  一眼看出「为什么这张卡在待办列」——运行态（空闲）与任务态（未完成 TODO）正交，
 *  单看运行态徽标解释不了列归属。openTodos 缺失或已全部完成时不渲染。 */
function TodoBadge(props: { row: any }): React.JSX.Element | null {
  const todos = props.row?.openTodos;
  // 两种打开态：hover=悬浮预览（移开即关）；pinned=点击固定（不自动消失，可选中复制）。
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [pinned, setPinned] = useState(false);
  const [copied, setCopied] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  // 固定态下：点浮层与徽标之外关闭；Esc 关闭。
  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: globalThis.MouseEvent) => {
      const tgt = e.target as Node;
      if (popRef.current?.contains(tgt) || anchorRef.current?.contains(tgt)) return;
      setPinned(false);
      setPos(null);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { setPinned(false); setPos(null); }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [pinned]);

  if (!todos || typeof todos.remaining !== 'number' || todos.remaining <= 0) return null;
  const total = Number(todos.total ?? 0);
  const done = Number(todos.done ?? 0);
  const label = t('sessions.board.todoBadge', { done, total });
  const title = t('sessions.board.todoBadgeTitle', { remaining: todos.remaining, total, done });
  const items: Array<{ status: string; text: string }> = Array.isArray(todos.items) ? todos.items : [];
  const glyph = (s: string) => (s === 'completed' ? '✓' : s === 'in_progress' ? '▶' : '○');
  // 卡片/列都是 overflow:hidden，纯 CSS 绝对定位浮层会被裁。改用 fixed + 打开时按
  // 徽标位置定位，再 portal 到 body 逃出裁剪。
  const locate = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setPos({ x: r.left, y: r.bottom + 6 });
  };
  // 复制用纯文本清单：每行「[状态] 文字」，含顶部摘要，方便贴到别处。
  const plainText = (): string => {
    const mark = (s: string) => (s === 'completed' ? '[x]' : s === 'in_progress' ? '[>]' : '[ ]');
    const lines = items.map((it, i) => `${mark(it.status)} ${it.text || `#${i + 1}`}`);
    return `${title}\n${lines.join('\n')}`;
  };
  const doCopy = async () => {
    const text = plainText();
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 复制失败静默：用户仍可手动选中浮层文字。
    }
  };
  const showPop = pinned || pos;
  return (
    <span
      ref={anchorRef}
      className={`session-todo-badge${todos.hasInProgress ? ' active' : ''}${pinned ? ' pinned' : ''}`}
      tabIndex={0}
      onMouseEnter={e => { if (!pinned) locate(e.currentTarget); }}
      onFocus={e => { if (!pinned) locate(e.currentTarget); }}
      onMouseLeave={() => { if (!pinned) setPos(null); }}
      onBlur={() => { if (!pinned) setPos(null); }}
      onClick={e => {
        e.stopPropagation();
        if (pinned) { setPinned(false); setPos(null); }
        else { locate(e.currentTarget); setPinned(true); }
      }}
    >
      {todos.hasInProgress ? <span className="session-todo-dot" aria-hidden="true" /> : null}
      {label}
      {showPop && items.length
        ? createPortal(
            <div
              ref={popRef}
              className={`session-todo-pop${pinned ? ' pinned' : ''}`}
              role={pinned ? 'dialog' : 'tooltip'}
              style={{ left: `${pos?.x ?? 0}px`, top: `${pos?.y ?? 0}px` }}
              onMouseDown={e => e.stopPropagation()}
            >
              <div className="session-todo-pop-head">
                <span className="session-todo-pop-title">{title}</span>
                {pinned ? (
                  <button
                    type="button"
                    className="session-todo-pop-copy"
                    onClick={e => { e.stopPropagation(); void doCopy(); }}
                  >
                    {copied ? t('sessions.board.todoCopied') : t('sessions.board.todoCopy')}
                  </button>
                ) : (
                  <span className="session-todo-pop-hint">{t('sessions.board.todoClickHint')}</span>
                )}
              </div>
              <div className="session-todo-pop-list">
                {items.map((it, i) => (
                  <div key={i} className={`session-todo-pop-item st-${cssToken(it.status)}`}>
                    <span className="session-todo-pop-glyph" aria-hidden="true">{glyph(it.status)}</span>
                    <span className="session-todo-pop-text">{it.text || `#${i + 1}`}</span>
                  </div>
                ))}
              </div>
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}

function LockChip(props: { row: any }): React.JSX.Element | null {
  if (!props.row.locked) return null;
  return <span className="session-lock-badge" title={t('sessions.locked')}>{t('sessions.locked')}</span>;
}

function IconActionButton(props: {
  action?: string;
  className?: string;
  id?: string;
  label: string;
  icon: string;
  kind?: string;
  disabled?: boolean;
  onClick: (button: HTMLButtonElement) => void;
}): React.JSX.Element {
  const className = props.className ?? `card-act${props.kind ? ` ${props.kind}` : ''}`;
  return (
    <IconTip label={props.label}>
      <button
        type="button"
        id={props.id}
        className={className}
        data-action={props.action}
        aria-label={props.label}
        disabled={props.disabled}
        onClick={(event) => {
          event.stopPropagation();
          props.onClick(event.currentTarget);
        }}
        dangerouslySetInnerHTML={rawHtml(props.icon)}
      />
    </IconTip>
  );
}

function SortHeader(props: {
  sort: string;
  label: string;
  sortKey: string;
  sortDir: 'asc' | 'desc';
  onSort: (key: string) => void;
}): React.JSX.Element {
  const active = props.sortKey === props.sort;
  return (
    <th
      data-sort={props.sort}
      data-label={props.label}
      className={active ? 'sorted' : undefined}
      aria-sort={active ? (props.sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => props.onSort(props.sort)}
    >
      {active ? `${props.label} ${props.sortDir === 'asc' ? '▲' : '▼'}` : props.label}
    </th>
  );
}

function sortValue(s: any, key: string): string | number | boolean {
  if (key === 'spawnedAt' || key === 'lastMessageAt') return Number(s[key] ?? 0);
  if (key === 'spawnedAtLocal') {
    const numeric = Number(s.spawnedAt ?? 0);
    return Number.isFinite(numeric) ? numeric : Date.parse(s.spawnedAt) || 0;
  }
  if (key === 'lastActivityAtLocal') return sessionLastActivityAt(s) ?? 0;
  if (key === 'tokenIn') return tokenCount(s.tokenUsage?.in) ?? -1;
  if (key === 'tokenOut') return tokenCount(s.tokenUsage?.out) ?? -1;
  if (key === 'adopt') return !!s.adopt;
  if (key === 'chat') return sessionLocationText(s).toLowerCase();
  if (key === 'title') return sessionDisplayTitle(s).toLowerCase();
  if (key === 'cliId') return sessionCliDisplayName(s).toLowerCase();
  return String(s[key] ?? '').toLowerCase();
}

function sessionCliDisplayName(row: any): string {
  return String(row.runtimeDisplayName ?? row.cliId ?? 'unknown');
}

export function compareRows(a: any, b: any, sortKey: string, sortDir: 'asc' | 'desc'): number {
  const av = sortValue(a, sortKey);
  const bv = sortValue(b, sortKey);
  let cmp = 0;
  if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
  else if (typeof av === 'boolean' && typeof bv === 'boolean') cmp = Number(av) - Number(bv);
  else cmp = String(av).localeCompare(String(bv));
  if (cmp === 0) cmp = Number(a.lastMessageAt ?? 0) - Number(b.lastMessageAt ?? 0);
  return sortDir === 'asc' ? cmp : -cmp;
}

function insightDur(ms?: number): string {
  if (ms === undefined) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
}

function CopyButton(props: { value: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      data-copy={props.value}
      onClick={(event) => {
        void copyText(props.value, t('sessions.copy'), event.currentTarget).then(didCopy => {
          if (!didCopy) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 800);
        });
      }}
    >
      {copied ? t('sessions.copied') : t('sessions.copy')}
    </button>
  );
}

function LocateButton(props: { row: any; locateSession: (row: any) => Promise<boolean>; className?: string }): React.JSX.Element {
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = window.setTimeout(() => setCooldown(cooldown - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);
  return (
    <button
      id="locate-btn"
      type="button"
      className={props.className}
      role="menuitem"
      disabled={busy || cooldown > 0}
      onClick={async () => {
        setBusy(true);
        const ok = await props.locateSession(props.row);
        setBusy(false);
        if (ok) setCooldown(30);
      }}
    >
      {cooldown > 0 ? t('sessions.cooldown', { seconds: cooldown }) : busy ? t('sessions.locating') : t('sessions.locate')}
    </button>
  );
}

/** 筛选条上的一个下拉：没选时只显示维度名，选了就显示「维度：值」并高亮。
 *  复用全站的 DropdownMenu（自绘弹层 + 视口内定位 + 可搜索），不再用原生 <select>。 */
function FilterChip(props: {
  name: string;
  className?: string;
  value: string;
  options: ChatFilterOption[];
  allLabel: string;
  searchable?: boolean;
  onChange: (value: string) => void;
}): React.JSX.Element {
  const current = props.options.find(option => option.value === props.value);
  const active = props.value !== '' && !!current;
  return (
    <DropdownMenu
      className={`sessions-filter-chip ${props.className ?? ''}${active ? ' is-active' : ''}`}
      ariaLabel={props.name}
      label={active ? `${props.name}${ui.locale === 'zh' ? '：' : ': '}${current!.label}` : props.name}
      value={props.value}
      options={[{ value: '', label: props.allLabel }, ...props.options]}
      searchable={props.searchable}
      searchPlaceholder={t('sessions.filters.searchOption')}
      searchEmptyLabel={t('sessions.filters.noMatch')}
      onChange={props.onChange}
    />
  );
}

// 工具栏：搜索 + 一排筛选下拉 + 清理空闲。看板的列本身就是状态分组、表格表头自带排序，
// 以前的「待处理/进行中/全部」快捷分段、排序下拉和「筛选」弹窗都和它们重复，已去掉。

/**
 * 「来源」筛选项。按平台筛（企业微信 / 飞书）只在确实有企业微信机器人或会话时出现；
 * 纯飞书部署只有「原生 / 外部接入」两项，与企微接入前一致。
 */
export function sessionSourceFilterOptions(showProviderSources: boolean): ChatFilterOption[] {
  return [
    ...(showProviderSources
      ? [
          { value: 'wecom', label: t('sessions.filters.sourceWecom') },
          { value: 'lark', label: t('sessions.filters.sourceLark') },
        ]
      : []),
    { value: 'no', label: t('sessions.filters.sourceNative') },
    { value: 'yes', label: t('sessions.filters.sourceAdopt') },
  ];
}

function SessionsFilters(props: {
  botOptions: ChatFilterOption[];
  chatOptions: ChatFilterOption[];
  filters: FiltersState;
  viewMode: SessionsViewMode;
  idleCleanup: IdleCleanupBarProps;
  showIdleCleanup?: boolean;
  showProviderSources?: boolean;
  setFilters: (updater: (prev: FiltersState) => FiltersState) => void;
}): React.JSX.Element {
  const { filters, setFilters } = props;
  const scopeName = t('sessions.filters.runtimeGroup');
  const scopeOptions: ChatFilterOption[] = [
    { value: SESSION_SCOPE_OPEN, label: t('sessions.filters.scopeOpen') },
    { value: SESSION_SCOPE_RESIDENT, label: t('sessions.filters.scopeResident') },
    { value: 'dormant', label: t('sessions.status.dormant') },
    { value: 'closed', label: t('sessions.status.closed') },
    { value: SESSION_SCOPE_ANY, label: t('sessions.filters.statusAnyInclClosed') },
  ];
  const effectiveScope = resolveSessionScope(filters.scope, props.viewMode === 'kanban');
  const currentScope = scopeOptions.find(option => option.value === effectiveScope)?.label;
  const statusOptions = SESSION_STATUS_OPTIONS.map(status => ({ value: status, label: statusFilterLabel(status) }));
  const cliOptions: ChatFilterOption[] = CLI_FILTER_OPTIONS.map(cli => ({ value: cli, label: cli }));
  const adoptOptions = sessionSourceFilterOptions(props.showProviderSources === true);
  const set = (key: 'scope' | 'status' | 'bot' | 'chat' | 'cli' | 'adopt') => (value: string) =>
    setFilters(prev => ({ ...prev, [key]: value }));
  const hasActive = hasActiveSessionFilters(filters);

  return (
    <form id="filters" className="filters dashboard-toolbar sessions-filters sessions-toolbar" onSubmit={event => event.preventDefault()}>
      <input
        type="search"
        name="q"
        placeholder={t('sessions.search')}
        value={filters.q}
        onChange={event => {
          const q = event.currentTarget.value;
          setFilters(prev => ({ ...prev, q }));
        }}
      />
      <div className="sessions-filter-chips" role="group" aria-label={t('sessions.filters.title')}>
        <DropdownMenu
          className={`sessions-filter-chip sessions-scope-filter${filters.scope ? ' is-active' : ''}`}
          ariaLabel={scopeName}
          label={filters.scope ? `${scopeName}${ui.locale === 'zh' ? '：' : ': '}${currentScope}` : scopeName}
          value={effectiveScope}
          options={scopeOptions}
          onChange={set('scope')}
          notifyOnReselect
        />
        <FilterChip
          className="sessions-status-filter"
          name={t('sessions.filters.taskGroup')}
          value={filters.status}
          options={statusOptions}
          allLabel={t('sessions.filters.all')}
          onChange={set('status')}
        />
        <FilterChip name={t('sessions.filters.bot')} value={filters.bot} options={props.botOptions} allLabel={t('sessions.filters.all')} searchable onChange={set('bot')} />
        <FilterChip name={t('sessions.location')} value={filters.chat} options={props.chatOptions} allLabel={t('sessions.filters.all')} searchable onChange={set('chat')} />
        <FilterChip name={t('sessions.cli')} value={filters.cli} options={cliOptions} allLabel={t('sessions.filters.all')} searchable onChange={set('cli')} />
        <FilterChip name={t('sessions.filters.source')} value={filters.adopt} options={adoptOptions} allLabel={t('sessions.filters.all')} onChange={set('adopt')} />
        <button
          type="button"
          className={`sessions-filter-toggle${filters.showUnknownChats ? ' is-active' : ''}`}
          aria-pressed={filters.showUnknownChats}
          title={t('sessions.filters.unknownChatsHint')}
          onClick={() => {
            const next = !filters.showUnknownChats;
            writeStoredSessionsShowUnknownChats(windowStorage(), next);
            setFilters(prev => ({ ...prev, showUnknownChats: next }));
          }}
        >
          {t('sessions.showUnknownChats')}
        </button>
        {hasActive ? (
          <button
            type="button"
            className="sessions-filter-clear"
            onClick={() => setFilters(prev => clearSessionFilters(prev))}
          >
            {t('sessions.filters.clear')}
          </button>
        ) : null}
      </div>
      {props.showIdleCleanup !== false ? <IdleCleanupBar {...props.idleCleanup} /> : null}
    </form>
  );
}

function BulkBar(props: {
  selectedCount: number;
  canClose?: boolean; canLock?: boolean; canMonitor?: boolean;
  lockDisabled: boolean;
  unlockDisabled: boolean;
  closeProgress: { done: number; total: number } | null;
  lockProgress: { locked: boolean; done: number; total: number } | null;
  monitorRoomText: string | null;
  onClear: () => void;
  onClose: () => void;
  onAddToMonitorRoom: () => void;
  onLock: (locked: boolean) => void;
}): React.JSX.Element {
  const busy = !!props.closeProgress || !!props.lockProgress;
  const lockText = props.lockProgress?.locked ? `${props.lockProgress.done}/${props.lockProgress.total}` : t('sessions.lockSelected');
  const unlockText = props.lockProgress && !props.lockProgress.locked ? `${props.lockProgress.done}/${props.lockProgress.total}` : t('sessions.unlockSelected');
  const webTerminalAvailable = dashboardShellAllowsWebTerminal();
  return (
    <div id="bulk-bar" className="bulk-bar" hidden={props.selectedCount === 0}>
      <span id="bulk-count">{t('sessions.selectedCount', { count: props.selectedCount })}</span>
      {webTerminalAvailable && props.canMonitor !== false ? (
        <button type="button" id="bulk-monitor-room" disabled={busy || props.selectedCount === 0} onClick={props.onAddToMonitorRoom}>
          {props.monitorRoomText ?? t('sessions.addToMonitorRoom')}
        </button>
      ) : null}
      {props.canLock !== false ? <><button type="button" id="bulk-lock" disabled={busy || props.lockDisabled} onClick={() => props.onLock(true)}>{lockText}</button>
      <button type="button" id="bulk-unlock" disabled={busy || props.unlockDisabled} onClick={() => props.onLock(false)}>{unlockText}</button></> : null}
      {props.canClose !== false ? <button type="button" id="bulk-close" className="contrast" disabled={busy} onClick={props.onClose}>
        {props.closeProgress ? `${props.closeProgress.done}/${props.closeProgress.total}` : t('sessions.closeSelected')}
      </button> : null}
      <button type="button" id="bulk-clear" disabled={busy} onClick={props.onClear}>{t('sessions.clearSelection')}</button>
    </div>
  );
}

function IdleCleanupBar(props: IdleCleanupBarProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [draftHours, setDraftHours] = useState<IdleCleanupHours>(props.hours);
  const [popStyle, setPopStyle] = useState<CSSProperties | undefined>();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  // 只在弹层打开时才数候选：它要扫一遍全部会话，放在每次渲染里等于每条 SSE 都跑一遍。
  const counts = open ? props.countForHours(draftHours) : null;
  const count = counts ? counts.idle + counts.dormant : null;

  useEffect(() => {
    if (open) setDraftHours(props.hours);
    else setPopStyle(undefined);
  }, [open, props.hours]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const button = buttonRef.current;
      const pop = popRef.current;
      if (!button || !pop) return;
      const margin = 12;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const width = Math.max(0, Math.min(292, viewportWidth - margin * 2));
      const buttonRect = button.getBoundingClientRect();
      const height = pop.offsetHeight;
      const maxLeft = Math.max(margin, viewportWidth - width - margin);
      const centeredLeft = buttonRect.left + buttonRect.width / 2 - width / 2;
      const left = Math.min(Math.max(centeredLeft, margin), maxLeft);
      const belowTop = buttonRect.bottom + 8;
      const aboveTop = buttonRect.top - height - 8;
      const top = belowTop + height <= viewportHeight - margin || aboveTop < margin
        ? Math.min(Math.max(belowTop, margin), Math.max(margin, viewportHeight - height - margin))
        : Math.max(margin, aboveTop);
      setPopStyle({ left, top, width });
    };
    const frame = window.requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, props.busy, props.status]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) return;
      if (target instanceof Node && popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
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
    <div
      id="idle-cleanup-bar"
      className={`idle-cleanup-bar${count === 0 ? ' is-empty' : ''}${open ? ' is-open' : ''}`}
      ref={rootRef}
    >
      <button
        ref={buttonRef}
        type="button"
        id="idle-cleanup-run"
        className="contrast idle-cleanup-run"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={props.busy}
        onClick={() => setOpen(value => !value)}
      >
        <svg className="idle-cleanup-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3.5 6.5h17" />
          <path d="M9 3.5h6" />
          <path d="m6.5 6.5.9 13h9.2l.9-13" />
          <path d="M10 10.5v5M14 10.5v5" />
        </svg>
        <span>{t('sessions.idleCleanupRun')}</span>
      </button>
      {open && counts && typeof document !== 'undefined' ? createPortal((
        <div
          ref={popRef}
          className="idle-cleanup-pop"
          role="dialog"
          aria-label={t('sessions.idleCleanupRun')}
          style={popStyle ?? { visibility: 'hidden' }}
        >
          <div className="idle-cleanup-pop-head">
            <span className="idle-cleanup-pop-title">{t('sessions.idleCleanupRun')}</span>
            <span id="idle-cleanup-count" className="idle-cleanup-count">
              <span className="idle-cleanup-dot" aria-hidden="true" />
              {t('cleanupDormant.countIdle', { count: counts.idle })}
              {' · '}
              {t('cleanupDormant.countDormant', { count: counts.dormant })}
            </span>
          </div>
          <p style={{ margin: 0, color: 'var(--muted)', fontSize: 12, lineHeight: 1.5 }}>
            {t('cleanupDormant.semanticsHint')}
          </p>
          <div className="idle-cleanup-pop-field">
            <span className="idle-cleanup-label">{t('sessions.idleCleanupOlderThan')}</span>
            <div
              id="idle-cleanup-threshold"
              className="idle-cleanup-threshold-options"
              role="radiogroup"
              aria-label={t('sessions.idleCleanupThreshold')}
            >
              {idleCleanupThresholdOptions.map(option => {
                const active = option.hours === draftHours;
                return (
                  <button
                    type="button"
                    key={option.value}
                    className={active ? 'active' : undefined}
                    aria-pressed={active ? 'true' : 'false'}
                    disabled={props.busy}
                    onClick={() => setDraftHours(option.hours)}
                  >
                    {option.hours === 0 ? t('sessions.idleCleanupAll') : option.label}
                  </button>
                );
              })}
            </div>
          </div>
          {props.busy && props.status ? (
            <span id="idle-cleanup-status" className="idle-cleanup-status" aria-live="polite">{props.status}</span>
          ) : null}
          <div className="idle-cleanup-pop-actions">
            <button type="button" className="idle-cleanup-cancel" disabled={props.busy} onClick={() => setOpen(false)}>
              {t('sessions.idleCleanupCancel')}
            </button>
            <button
              type="button"
              className="idle-cleanup-confirm"
              disabled={props.busy || count === 0}
              onClick={() => {
                void props.onRun(draftHours).then(() => setOpen(false));
              }}
            >
              {t('sessions.idleCleanupApply')}
            </button>
          </div>
        </div>
      ), document.body) : null}
    </div>
  );
}

// 表格 memo 化：此前每次页面渲染都全量重绘，于是「打开/关闭详情」这种只动抽屉状态的
// 操作也要重排上千行 DOM。memo 生效的前提是下面传进来的 props 引用稳定——页面侧的
// table*/list* 回调就是为此存在的。
// 注意：memo 会挡住父组件触发的重渲染，而表格内部直接调 t()。所以要 useT() 自己订阅
// locale，否则切语言时文案会停在旧语言上。
/** 表格每次多渲染多少行。几千行一次性铺开要 7 万个 DOM 节点，切到列表就卡一秒多。 */
const TABLE_PAGE_SIZE = 200;

export function SessionsTableBase(props: {
  rows: any[];
  limit: number;
  onShowMore: () => void;
  selected: Set<string>;
  hidden: boolean;
  sortKey: string;
  sortDir: 'asc' | 'desc';
  selectAllChecked: boolean;
  selectAllIndeterminate: boolean;
  selectAllDisabled: boolean;
  hiddenColumns: Set<string>;
  onToggleColumn: (colId: string) => void;
  onResetColumns: () => void;
  onOpen: (row: any) => void;
  onSelect: (id: string, selected: boolean) => void;
  onSelectAll: (selected: boolean) => void;
  onSort: (key: string) => void;
}): React.JSX.Element {
  useT();
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  useLayoutEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = props.selectAllIndeterminate;
  }, [props.selectAllIndeterminate]);

  const allColumns: Array<{ id: string; label: string }> = [
    { id: 'botName', label: t('sessions.bot') },
    { id: 'cliId', label: t('sessions.cli') },
    { id: 'status', label: t('sessions.status') },
    { id: 'chat', label: t('sessions.location') },
    { id: 'tokenIn', label: t('sessions.tokenIn') },
    { id: 'tokenOut', label: t('sessions.tokenOut') },
    { id: 'title', label: t('sessions.titleCol') },
    { id: 'workingDir', label: t('sessions.workingDir') },
    { id: 'spawnedAt', label: t('sessions.created') },
    { id: 'spawnedAtLocal', label: t('sessions.createdTime') },
    { id: 'lastMessageAt', label: t('sessions.last') },
    { id: 'lastActivityAtLocal', label: t('sessions.lastActivityTime') },
    { id: 'adopt', label: t('sessions.adopt') },
  ];
  const visibleColumns = allColumns.filter(c => !props.hiddenColumns.has(c.id));
  // select + visible data + actions
  const colSpan = 2 + visibleColumns.length;
  const labels = {
    select: t('sessions.selectSession'),
    botName: t('sessions.bot'),
    cliId: t('sessions.cli'),
    status: t('sessions.status'),
    chat: t('sessions.location'),
    tokenIn: t('sessions.tokenIn'),
    tokenOut: t('sessions.tokenOut'),
    context: t('sessions.context'),
    credits: t('sessions.credits'),
    title: t('sessions.titleCol'),
    workingDir: t('sessions.workingDir'),
    spawnedAt: t('sessions.created'),
    spawnedAtLocal: t('sessions.createdTime'),
    lastMessageAt: t('sessions.last'),
    lastActivityAtLocal: t('sessions.lastActivityTime'),
    adopt: t('sessions.adopt'),
    actions: t('sessions.actions'),
  };

  // 单元格渲染：按列 id 返回对应的 JSX，隐藏列不渲染。
  function renderCell(row: any, colId: string): React.JSX.Element | null {
    switch (colId) {
      case 'botName':
        return <td data-label={labels.botName}>{botDisplayName(row)}</td>;
      case 'cliId':
        return <td data-label={labels.cliId}><span className={`badge cli-${cssToken(row.cliId)}`} title={row.runtimeId && row.runtimeId !== row.cliId ? `${row.cliId} / ${row.runtimeId}` : undefined}>{sessionCliDisplayName(row)}</span></td>;
      case 'status':
        return <td data-label={labels.status}><StatusBadge row={row} /><TodoBadge row={row} /><LockChip row={row} /><RuntimeModeBadge row={row} /><SandboxDriftChip row={row} />{sessionSupports(row, 'modelPin') ? <ModelPinChip row={row} /> : null}</td>;
      case 'chat':
        return <td className="session-location-cell" data-label={labels.chat} title={sessionLocationTitle(row)}>{sessionLocationText(row)}</td>;
      case 'tokenIn': {
        const usage = formatSessionRowUsage(row);
        const showContext = usage.isRatioOrCreditsOnly && usage.contextPercentText !== null;
        return (
          <td
            className={`token-cell${showContext ? ' token-cell-ratio' : ''}`}
            data-label={showContext ? labels.context : labels.tokenIn}
            title={usage.summaryText ?? undefined}
          >
            {usage.tokenInText}
          </td>
        );
      }
      case 'tokenOut': {
        const usage = formatSessionRowUsage(row);
        const showCredits = usage.creditsText !== null;
        return (
          <td
            className={`token-cell${showCredits ? ' token-cell-credits' : ''}`}
            data-label={usage.isRatioOrCreditsOnly && showCredits ? labels.credits : labels.tokenOut}
            title={usage.summaryText ?? undefined}
          >
            {usage.tokenOutText}
          </td>
        );
      }
      case 'title': {
        const title = sessionDisplayTitle(row);
        const runtime = sessionRuntimeLabel(row);
        const meta = [props.hiddenColumns.has('chat') && chatDisplayTitle(row) && sessionLocationText(row), runtime.text].filter(Boolean).join(' · ');
        return <td className="sessions-table-text-cell" data-label={labels.title} title={title}>
          <div>{Array.from(title).slice(0, 48).join('')}</div>
          {meta && <small title={runtime.hint || meta}>{meta}</small>}
          {sessionSupportReason(row) ? <div className="session-support-reason" title={sessionSupportReason(row)}>{sessionSupportReason(row)}</div> : null}
        </td>;
      }
      case 'workingDir':
        return <td className="sessions-table-path-cell" data-label={labels.workingDir} title={row.workingDir ?? ''}>{String(row.workingDir ?? '').slice(-34)}</td>;
      case 'spawnedAt':
        return <td data-label={labels.spawnedAt}>{relTime(row.spawnedAt)}</td>;
      case 'spawnedAtLocal':
        return <td data-label={labels.spawnedAtLocal}><time className="session-table-time">{formatSessionTime(row.spawnedAt)}</time></td>;
      case 'lastMessageAt':
        return <td data-label={labels.lastMessageAt}>{relTime(sessionLastActivityAt(row) ?? 0)}</td>;
      case 'lastActivityAtLocal':
        return <td data-label={labels.lastActivityAtLocal}><time className="session-table-time">{formatSessionTime(sessionLastActivityAt(row))}</time></td>;
      case 'adopt':
        return <td data-label={labels.adopt}>{row.adopt ? <span className="badge">adopt</span> : null}</td>;
      default:
        return null;
    }
  }

  return (
    <table id="sessions-table" hidden={props.hidden}>
      <thead>
        <tr>
          <th>
            <input
              ref={selectAllRef}
              type="checkbox"
              id="select-all"
              title={t('sessions.activeOnly')}
              checked={props.selectAllChecked}
              disabled={props.selectAllDisabled}
              onChange={event => props.onSelectAll(event.currentTarget.checked)}
            />
          </th>
          {visibleColumns.map(col => (
            <SortHeader key={col.id} sort={col.id} label={col.label} sortKey={props.sortKey} sortDir={props.sortDir} onSort={props.onSort} />
          ))}
          <th className="session-table-columns-th">
            <details className="session-table-columns-menu">
              <summary title={t('sessions.columns')}>
                <span className="session-table-columns-icon" aria-hidden="true">
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12"/></svg>
                </span>
                {t('sessions.columns')}
              </summary>
              <div className="session-table-columns-dropdown" role="menu">
                <div className="session-table-columns-header">
                  <span>{t('sessions.columnsMenu')}</span>
                  <button type="button" className="session-table-columns-reset" onClick={props.onResetColumns}>{t('sessions.columnsReset')}</button>
                </div>
                {allColumns.map(col => (
                  <label key={col.id} className="session-table-columns-item">
                    <input
                      type="checkbox"
                      checked={!props.hiddenColumns.has(col.id)}
                      onChange={() => props.onToggleColumn(col.id)}
                    />
                    {col.label}
                  </label>
                ))}
              </div>
            </details>
          </th>
        </tr>
      </thead>
      <tbody>
        {props.rows.length ? props.rows.slice(0, props.limit).map(row => {
          const closed = row.status === 'closed';
          const id = String(row.sessionId);
          return (
            <tr key={id} data-id={id} onClick={() => props.onOpen(row)}>
              <td className="sessions-table-select-cell" data-label={labels.select} onClick={event => event.stopPropagation()}>
                <input
                  type="checkbox"
                  className="row-select"
                  checked={props.selected.has(id)}
                  disabled={closed}
                  onChange={event => props.onSelect(id, event.currentTarget.checked)}
                />
              </td>
              {visibleColumns.map(col => (
                <Fragment key={col.id}>{renderCell(row, col.id)}</Fragment>
              ))}
              <td className="sessions-table-action-cell" data-label={labels.actions}><button className="open" type="button">{t('sessions.details')}</button></td>
            </tr>
          );
        }) : (
          <tr><td colSpan={colSpan} className="empty">{t('sessions.empty')}</td></tr>
        )}
        {props.rows.length > props.limit ? (
          <tr className="sessions-table-more-row">
            <td colSpan={colSpan}>
              <button type="button" className="sessions-table-more" onClick={props.onShowMore}>
                {t('sessions.kanban.showMore', { count: props.rows.length - props.limit })}
              </button>
            </td>
          </tr>
        ) : null}
      </tbody>
    </table>
  );
}

const SessionsTable = memo(SessionsTableBase);

// 看板卡片的图标集。以前是渲染体里的对象字面量：每次渲染都换一个新引用，
// 于是每张卡片的 callbacks 都"变了"，React.memo 全部失效。图标本身是常量，
// 提到模块级即可让 memo 真正命中。
const KANBAN_ICONS: SessionsKanbanIcons = {
  feishu: ICON.feishu,
  history: ICON.history,
  lock: ICON.lock,
  restart: ICON.restart,
  close: ICON.close,
  terminal: ICON.terminal,
  unlock: ICON.unlock,
};

function isHistoryPage(body: unknown, previousToken?: string): boolean {
  if (!body || typeof body !== 'object') return false;
  const page = body as { messages?: unknown; hasMore?: unknown; pageToken?: unknown };
  if (!Array.isArray(page.messages) || !page.messages.every(item => item && typeof item === 'object' && !Array.isArray(item))) return false;
  if (page.hasMore !== undefined && typeof page.hasMore !== 'boolean') return false;
  return !page.hasMore || (typeof page.pageToken === 'string' && !!page.pageToken.trim() && page.pageToken !== previousToken);
}

export function HistoryModal(props: {
  state: HistoryState | null;
  onClose: () => void;
  onLoadMore?: () => void;
  footer?: React.ReactNode;
  messageAction?: (messageId?: string) => React.ReactNode;
  userBridge?: UserBridgeInfo | null;
  onReply?: (target: UserBridgeReplyTarget) => void;
  onReactionsChange?: (messageId: string, reactions: HistoryReaction[]) => void;
  onRefreshHistory?: () => Promise<void> | void;
}): React.JSX.Element {
  const row = props.state ? store.sessions.get(props.state.sessionId) : null;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pinnedSessionRef = useRef<string | null>(null);
  const prependAnchorRef = useRef<{ scrollHeight: number; count: number } | null>(null);
  const loaded = !!props.state && !props.state.loading && props.state.messages.length > 0;
  const count = props.state?.messages.length ?? 0;
  const loadingMore = Boolean(props.state?.loadingMore);
  const currentSessionId = props.state?.sessionId ?? null;

  useEffect(() => {
    if (!currentSessionId) {
      pinnedSessionRef.current = null;
    }
    prependAnchorRef.current = null;
  }, [currentSessionId]);

  // Initial open pins to the newest message; prepending older messages keeps the
  // current reading position stable and clears stale anchors on empty/failed pages.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || !props.state) return;
    if (prependAnchorRef.current && !loadingMore) {
      if (loaded && count > prependAnchorRef.current.count) {
        el.scrollTop += el.scrollHeight - prependAnchorRef.current.scrollHeight;
      }
      prependAnchorRef.current = null;
      return;
    }
    if (loaded && pinnedSessionRef.current !== props.state.sessionId) {
      el.scrollTop = el.scrollHeight;
      pinnedSessionRef.current = props.state.sessionId;
    }
  }, [loaded, props.state?.sessionId, count, loadingMore]);

  const handleLoadMore = useCallback(() => {
    const el = bodyRef.current;
    if (el) prependAnchorRef.current = { scrollHeight: el.scrollHeight, count };
    props.onLoadMore?.();
  }, [count, props.onLoadMore]);

  return (
    <ModalDialog
      id="history-modal"
      className="history-modal"
      open={!!props.state}
      onClose={props.onClose}
    >
      {props.state && row ? (
        <>
          <div className="term-modal-head">
            <span className="term-modal-title">
              <span dangerouslySetInnerHTML={rawHtml(botAvatarHtml({ name: botDisplayName(row), larkAppId: row.larkAppId, size: 'sm' }))} />
              <strong title={sessionTitleTooltip(row)}>{sessionDisplayTitle(row).slice(0, 60)}</strong>
              <span className="history-scope-tag">{t('sessions.history.title')}</span>
            </span>
            <span className="term-modal-actions">
              <IconActionButton id="history-close" icon={ICON.close} label={t('sessions.dismiss')} onClick={props.onClose} />
            </span>
          </div>
          {props.state.loadMoreFailed ? <div className="history-page-error" role="alert">{t('sessions.history.earlierFail')}</div> : null}
          <div className="history-body" ref={bodyRef}>
            {props.state.loading ? <LoadingState label={t('sessions.history.loading')} className="term-modal-loading" compact /> : null}
            {!props.state.loading && props.state.error ? (
              <div className="history-error">
                {t('sessions.history.fail')}: {props.state.error}
                {props.state.staleHint ? (
                  <><br /><span>{t('sessions.history.staleHint', props.state.staleHint)}</span></>
                ) : null}
              </div>
            ) : null}
            {props.state.accessError ? (
              <div className="history-error" role="status">
                {props.state.accessError.kind === 'forbidden' ? t('sessions.history.forbidden') : (
                  <>
                    <strong>{t('sessions.history.signIn')}</strong>
                    {props.state.accessError.loginUrl
                      ? <p><a className="auth-login-link primary" href={props.state.accessError.loginUrl} target="_top" rel="noopener">{t('sessions.history.openSignIn')}</a></p>
                      : <p>{t('sessions.history.localSignIn')}</p>}
                  </>
                )}
              </div>
            ) : null}
            {!props.state.loading && !props.state.error && !props.state.accessError && props.state.messages.length === 0 ? (
              <div className="history-error">
                {props.state.hasMore && props.onLoadMore ? (
                  <div className="fh-load-more-bar">
                    <button
                      type="button"
                      className="fh-load-more-btn"
                      disabled={props.state.loadingMore}
                      onClick={handleLoadMore}
                    >
                      {props.state.loadingMore ? t('sessions.history.loadingEarlier') : t('sessions.history.loadEarlier')}
                    </button>
                  </div>
                ) : null}
                <div>{t('sessions.history.empty')}</div>
              </div>
            ) : null}
            {!props.state.loading && props.state.messages.length > 0 ? (
              <FeishuHistoryView
                sessionId={props.state.sessionId}
                messages={props.state.messages}
                ownerOpenId={props.state.ownerOpenId}
                scope={props.state.scope}
                hasMore={props.state.hasMore}
                loadingMore={props.state.loadingMore}
                onLoadMore={props.onLoadMore ? handleLoadMore : undefined}
                messageAction={props.messageAction}
                scrollContainerRef={bodyRef}
                userBridge={props.userBridge}
                onReply={props.onReply}
                onReactionsChange={props.onReactionsChange}
                onRefreshHistory={props.onRefreshHistory}
              />
            ) : null}
          </div>
          {props.footer && !props.state.accessError ? <div className="history-modal-footer">{props.footer}</div> : null}
        </>
      ) : null}
    </ModalDialog>
  );
}

export function TerminalNameEditor(props: { row: any; onRename: (row: any, title: string) => void }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const title = sessionDisplayTitle(props.row);
  const initial = sessionEditableTitle(props.row);

  useLayoutEffect(() => {
    if (!editing || !inputRef.current) return;
    const input = inputRef.current;
    input.focus();
    input.select();
  }, [editing]);

  useLayoutEffect(() => {
    if (!editing || !inputRef.current) return;
    const input = inputRef.current;
    const fit = () => {
      const cs = getComputedStyle(input);
      const span = document.createElement('span');
      span.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
      span.style.fontSize = cs.fontSize;
      span.style.fontFamily = cs.fontFamily;
      span.style.fontWeight = cs.fontWeight;
      span.style.letterSpacing = cs.letterSpacing;
      span.textContent = input.value || ' ';
      document.body.appendChild(span);
      const max = Math.round(window.innerWidth * 0.6);
      input.style.width = `${Math.min(Math.max(span.offsetWidth + 22, 80), max)}px`;
      span.remove();
    };
    fit();
  }, [editing, value]);

  const finish = (commit: boolean) => {
    const next = value.trim();
    setEditing(false);
    if (commit && next && next !== initial) props.onRename(props.row, next);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        className="term-modal-name-input"
        maxLength={200}
        value={value}
        onChange={event => setValue(event.currentTarget.value)}
        onBlur={() => finish(true)}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Enter') { event.preventDefault(); finish(true); }
          else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
        }}
      />
    );
  }
  return (
    <>
      <strong className="term-modal-name" title={sessionTitleTooltip(props.row, title)}>{String(title).slice(0, 60)}</strong>
      <IconActionButton
        id="term-modal-edit"
        icon={ICON.edit}
        label={t('sessions.kanban.rename')}
        onClick={() => {
          setValue(initial);
          setEditing(true);
        }}
      />
    </>
  );
}

function TerminalModal(props: { state: TerminalState | null; onClose: () => void; onRename: (row: any, title: string) => void }): React.JSX.Element {
  const row = props.state ? store.sessions.get(props.state.sessionId) : null;
  const readonlyUrl = row ? terminalHref(row) : null;
  const url = props.state?.url ?? readonlyUrl ?? '';
  const rowCli = row ? sessionCliDisplayName(row) : '';
  const rowRepo = row ? repoBasename(row.workingDir) : '';
  return (
    <ModalDialog
      id="term-modal"
      className="term-modal"
      open={!!props.state}
      onClose={props.onClose}
    >
      {props.state && row ? (
        <>
          <div className="term-modal-head">
            <span className="term-modal-title">
              <span dangerouslySetInnerHTML={rawHtml(botAvatarHtml({ name: botDisplayName(row), larkAppId: row.larkAppId, size: 'sm' }))} />
              <span className="term-modal-title-copy">
                <span className="term-modal-title-main">
                  {sessionSupports(row, 'rename') ? <TerminalNameEditor row={row} onRename={props.onRename} /> : <strong>{sessionDisplayTitle(row)}</strong>}
                  <StatusBadge row={row} />
                </span>
                <span className="term-modal-subtitle">
                  <span>{botDisplayName(row)}</span>
                  <span>{rowCli}</span>
                  {rowRepo !== '-' ? <span title={row.workingDir ?? ''}>{rowRepo}</span> : null}
                </span>
              </span>
            </span>
            <span className="term-modal-actions">
              {row.feishuChatLink ? (
                <a
                  className="card-act"
                  href={row.feishuChatLink}
                  target="_blank"
                  rel="noopener"
                  title={t('sessions.kanban.openFeishu')}
                  aria-label={t('sessions.kanban.openFeishu')}
                  dangerouslySetInnerHTML={rawHtml(ICON.feishu)}
                />
              ) : null}
              <a
                id="term-modal-tab"
                className="card-act"
                href={url}
                target="_blank"
                rel="noopener"
                title={t('sessions.kanban.openTab')}
                aria-label={t('sessions.kanban.openTab')}
                dangerouslySetInnerHTML={rawHtml(ICON.terminal)}
              />
              <IconActionButton id="term-modal-close" icon={ICON.close} label={t('sessions.dismiss')} onClick={props.onClose} />
            </span>
          </div>
          <div className="term-modal-body">
            <div className="term-modal-frame-shell">
              {props.state.loading ? <LoadingState label={t('sessions.kanban.terminalLoading')} className="term-modal-loading" compact /> : (
                <iframe className="term-modal-frame" src={url} allow="clipboard-read; clipboard-write" />
              )}
            </div>
          </div>
        </>
      ) : null}
    </ModalDialog>
  );
}


function InsightReport(props: { report: any }): React.JSX.Element {
  const rep = props.report;
  if (!rep || rep.status !== 'ok') {
    const msg = rep?.error?.message ? String(rep.error.message) : String(rep?.status ?? 'error');
    return <p>{t('sessions.insightUnavailable')}: {msg}</p>;
  }
  const a = rep.agg ?? {};
  if (!a.totalSpans) return <p>{t('sessions.insightEmpty')}</p>;
  const metaBits = [
    rep.meta?.asOf ? t('sessions.insightAsOf', { asOf: String(rep.meta.asOf) }) : null,
    rep.meta?.partial ? t('sessions.insightPartial') : null,
  ].filter(Boolean);
  const suggestions = Array.isArray(rep.suggestions) ? rep.suggestions : [];
  const spans = Array.isArray(rep.spans) ? rep.spans : [];
  const suggestionIcon = (sev: string) => (sev === 'bad' ? '!' : sev === 'warn' ? '!' : 'i');
  const spanIcon = (status: string) => (status === 'error' ? '!' : status === 'running' ? '...' : 'ok');
  return (
    <>
      {metaBits.length ? <p style={{ fontSize: 12, color: 'var(--muted,#8f959e)' }}>{metaBits.join(' · ')}</p> : null}
      <p>{t('sessions.insightMetrics', {
        total: String(a.totalSpans ?? 0),
        failed: String(a.failedSpans ?? 0),
        slow: String(a.slowSpans ?? 0),
        rw: (a.readWriteRatio === null || a.readWriteRatio === undefined) ? '-' : String(a.readWriteRatio),
        compactions: String(a.compactions ?? 0),
      })}</p>
      {suggestions.length ? (
        <details open>
          <summary>{t('sessions.insightSuggestions')}</summary>
          <ul style={{ paddingLeft: 18, margin: '6px 0' }}>
            {suggestions.map((sg: any, index: number) => (
              <li key={index}>
                {suggestionIcon(String(sg.severity ?? ''))} <b>{String(sg.title ?? '')}</b> - {String(sg.action ?? '')}
                {Array.isArray(sg.evidence) && sg.evidence.length ? (
                  <><br /><small style={{ color: 'var(--muted,#8f959e)' }}>{sg.evidence.join('; ')}</small></>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {spans.length ? (
        <details>
          <summary>{t('sessions.insightSpans')} ({spans.length})</summary>
          {rep.meta?.capped ? (
            <p style={{ fontSize: 12, color: 'var(--muted,#8f959e)' }}>
              {t('sessions.insightCapped', { shown: String(rep.meta.spansReturned ?? spans.length), total: String(rep.meta.spansTotal ?? spans.length) })}
            </p>
          ) : null}
          <div style={{ maxHeight: 320, overflow: 'auto' }}>
            <table style={{ width: '100%', fontSize: 12 }}>
              <tbody>
                {[...spans].sort((x: any, y: any) => (x.relStartMs ?? 0) - (y.relStartMs ?? 0)).map((sp: any, index: number) => {
                  const io = [sp.inputSummary, sp.outputSummary].filter(Boolean).map(String).join(' -> ');
                  return (
                    <tr key={index} style={sp.status === 'error' ? { color: 'var(--danger,#d33)' } : undefined}>
                      <td>{spanIcon(String(sp.status ?? ''))}</td>
                      <td><code>{String(sp.tool ?? '')}</code></td>
                      <td>{String(sp.phase ?? '')}</td>
                      <td>{insightDur(sp.durationMs)}</td>
                      <td>#{String(sp.turnIndex ?? 0)}</td>
                      <td>{io}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </>
  );
}

function InsightPanel(props: { row: any }): React.JSX.Element | null {
  const [state, setState] = useState<{ loading: boolean; report?: any; error?: string } | null>(null);
  useEffect(() => setState(null), [props.row.sessionId]);
  if (!ui.authed) return null;
  const load = async () => {
    setState({ loading: true });
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(props.row.sessionId)}/insight?detail=spans`);
      const d = await r.json().catch(() => ({}));
      if (!d.ok || !d.report) setState({ loading: false, error: String(d.error ?? r.status) });
      else setState({ loading: false, report: d.report });
    } catch (e) {
      setState({ loading: false, error: String(e) });
    }
  };
  return (
    <>
      <button id="insight-btn" type="button" disabled={state?.loading} onClick={() => void load()}>{t('sessions.insight')}</button>
      <div id="insight-area">
        {state?.loading ? <LoadingState label={t('sessions.insightLoading')} compact /> : null}
        {state?.error ? <p>{t('sessions.insightUnavailable')}: {state.error}</p> : null}
        {state?.report ? <InsightReport report={state.report} /> : null}
      </div>
    </>
  );
}

/** 受控平台（企业微信）的会话写请求要带控制 CSRF 头和 `expectedGeneration`；其它平台不加任何东西。 */
function providerMutationOptions(row: any): RequestInit {
  if (!sessionWritesControlled(row)) return {};
  return {
    headers: { 'content-type': 'application/json', ...sessionWriteHeaders(row) },
    body: JSON.stringify(sessionMutationPayload(row)),
  };
}

export function SessionDetailsDrawer(props: {
  row: any | null;
  onClose: () => void;
  locateSession: (row: any) => Promise<boolean>;
  openHistory: (row: any) => void;
  resumeSession: (row: any, button?: HTMLButtonElement) => Promise<boolean>;
  restartSession: (row: any, button?: HTMLButtonElement) => Promise<boolean>;
  closeSession: (row: any, button?: HTMLButtonElement) => Promise<boolean>;
  setSessionLocked: (row: any, locked: boolean, button?: HTMLButtonElement) => Promise<boolean>;
  startSession: (row: any, button?: HTMLButtonElement) => Promise<boolean>;
  onTakeover: (row: any, button?: HTMLButtonElement) => void;
  onOpenTerminal?: (row:any) => void;
  interruptSession?: (row: any, button?: HTMLButtonElement) => Promise<boolean>;
  suspendSession?: (row:any,button?:HTMLButtonElement)=>Promise<boolean>;
  authed?: boolean;
  onQoderModeApplied?: (sessionId: string, mode: string) => void;
}): React.JSX.Element {
  const row = props.row;
  // A control request may settle after this drawer has been dismissed and
  // another one opened, even for the same session.
  const opening = useRef(0);
  useLayoutEffect(() => () => { opening.current++; }, [row?.sessionId]);
  async function dismissOnSuccess(operation: Promise<boolean>): Promise<void> {
    const origin = opening.current;
    if (await operation && opening.current === origin) props.onClose();
  }

  const terminal = row ? terminalHref(row) : null;
  const closed = !!row && row.status === 'closed';
  const footActions = row ? drawerFootActions(row) : 'none';
  const canTakeover = !!row && sessionSupports(row, 'takeover') && !closed && !!terminal;
  const usage = row ? formatSessionRowUsage(row) : null;
  const runtime = sessionRuntimeLabel(row);
  const [envOpen, setEnvOpen] = useState(false);
  useEffect(() => { setEnvOpen(false); }, [row?.sessionId]);
  return (
    <>
    <ModalDialog
      id="drawer"
      open={!!props.row}
      onClose={props.onClose}
    >
      {row ? (
        <article>
          <header>
            <div className="drawer-title-row">
              <h3 title={sessionTitleTooltip(row)}>{sessionDisplayTitle(row)}</h3>
              <IconActionButton id="drawer-close" className="card-act drawer-close-btn" icon={ICON.close} label={t('sessions.dismiss')} onClick={props.onClose} />
            </div>
            <span className="drawer-status-line">
              <StatusBadge row={row} />
              <TodoBadge row={row} />
              <LockChip row={row} />
              <QoderRuntimeModeControl row={row} authed={props.authed} onModeApplied={props.onQoderModeApplied} />
            </span>
            <p className="drawer-session-id"><code title={row.sessionId}>{row.sessionId}</code><CopyButton value={row.sessionId} /></p>
          </header>
          <div className="drawer-body">
            <p><b>{t('sessions.bot')}:</b> {botDisplayName(row)} · <b>{t('sessions.cli')}:</b> {sessionCliDisplayName(row)}
              {runtime.text && <span title={runtime.hint}> · {runtime.text}</span>}</p>
            {row.entryAgent && <p><b>{t('sessions.entryAgent')}:</b>{' '}
              {row.entryAgent.kind === 'template' ? t('entryAgent.template', { name: row.entryAgent.agentId }) : row.entryAgent.selectionKey}
              {row.entryAgentHit?.entryAlias && <> · {t('entryAgent.explicit')} {row.entryAgentHit.entryAlias}</>}
              {row.entryAgentHit && <> · {row.entryAgentHit.source === 'webhook'
                ? row.entryAgentHit.connectorId : t('entryAgent.feishu')}{row.entryAgentHit.model && <> · {row.entryAgentHit.model}</>}</>}
            </p>}
            <p><b>{t('sessions.location')}:</b> {sessionLocationText(row)}</p>
            {!isWecomSource(row) ? <><p><b>chatId:</b> <code>{row.chatId ?? ''}</code> <CopyButton value={row.chatId ?? ''} /></p>
            <p><b>rootMessageId:</b> <code>{row.rootMessageId ?? ''}</code> <CopyButton value={row.rootMessageId ?? ''} /></p></> : null}
            {!isWecomSource(row) && row.threadId ? <p><b>threadId:</b> <code>{row.threadId}</code></p> : null}
            <p><b>{t('sessions.workingDir')}:</b> {row.workingDir ?? '-'}</p>
            {usage?.summaryText ? <p className="drawer-usage"><b>{t('sessions.usage')}:</b> {usage.summaryText}</p> : null}
            <QoderAvailableCommandsPanel row={row} />
            {sessionSupports(row, 'insight') ? <InsightPanel row={row} /> : null}
          </div>
          <footer className="drawer-foot">
            <div className="drawer-foot-actions">
              {footActions === 'resume' ? (
                <button
                  id="resume-btn"
                  type="button"
                  className="primary drawer-btn-primary"
                  onClick={event => void dismissOnSuccess(props.resumeSession(row, event.currentTarget))}
                >
                  {t('sessions.resume')}
                </button>
              ) : footActions === 'live' ? (
                <>
                  {sessionSupports(row, 'takeover') ? <button
                    id="takeover-btn"
                    type="button"
                    className="primary drawer-btn-primary"
                    disabled={!canTakeover}
                    title={canTakeover ? undefined : t('sessions.openReadonlyTerminal')}
                    onClick={event => props.onTakeover(row, event.currentTarget)}
                  >
                    {t('sessions.takeoverTerminal')}
                  </button> : null}
                  {sessionSupports(row, 'terminal') && !sessionSupports(row, 'takeover') ? (
                    <button
                      type="button"
                      className="primary drawer-btn-primary"
                      disabled={!terminal}
                      onClick={() => props.onOpenTerminal?.(row)}
                    >
                      {t('sessions.viewTerminal')}
                    </button>
                  ) : null}
                  {canRestartSession(row) ? (
                    <button
                      id="restart-btn"
                      type="button"
                      className="drawer-btn-secondary"
                      onClick={event => void dismissOnSuccess(props.restartSession(row, event.currentTarget))}
                    >
                      {t('sessions.restart')}
                    </button>
                  ) : null}
                  {sessionSupports(row, 'close') ? <button
                    id="close-btn"
                    type="button"
                    className="drawer-btn-danger"
                    onClick={event => void dismissOnSuccess(props.closeSession(row, event.currentTarget))}
                  >
                    {t('sessions.close')}
                  </button> : null}
                  {sessionSupports(row, 'suspend') && props.suspendSession ? (
                    <button type="button" className="drawer-btn-secondary" onClick={event => void props.suspendSession?.(row, event.currentTarget)}>
                      {t('sessions.suspend')}
                    </button>
                  ) : null}
                  {sessionSupports(row, 'interrupt') && props.interruptSession ? (
                    <button type="button" className="drawer-btn-secondary" onClick={event => void props.interruptSession?.(row, event.currentTarget)}>
                      {t('sessions.interruptTask')}
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
            <details className="drawer-more">
              <summary aria-label={t('sessions.more')}>{t('sessions.more')}</summary>
              <div className="drawer-more-pop" role="menu">
                {sessionSupports(row, 'history') ? <button
                  id="history-drawer-btn"
                  type="button"
                  className="drawer-more-item"
                  role="menuitem"
                  onClick={() => props.openHistory(row)}
                >
                  {t('sessions.history.title')}
                </button> : null}
                {sessionSupports(row, 'spawnCommand') && shouldOpenWritableTerminal() && !closed ? (
                  <IconTip label={t('sessions.copyCommandHint')}>
                    <button
                      id="copy-cmd-btn"
                      type="button"
                      className="drawer-more-item"
                      role="menuitem"
                      onClick={event => void copySpawnCommand(row, event.currentTarget)}
                    >
                      {t('sessions.copyCommand')}
                    </button>
                  </IconTip>
                ) : null}
                {sessionSupports(row, 'lock') ? <button
                  id="lock-btn"
                  type="button"
                  className="drawer-more-item"
                  role="menuitem"
                  onClick={event => void props.setSessionLocked(row, !row.locked, event.currentTarget)}
                >
                  {lockActionLabel(row)}
                </button> : null}
                {!sessionSupports(row, 'locate') ? null : !row.feishuChatLink || row.scope !== 'chat' ? (
                  <LocateButton row={row} locateSession={props.locateSession} className="drawer-more-item" />
                ) : (
                  <a
                    className="drawer-more-item drawer-more-link"
                    href={row.feishuChatLink}
                    target="_blank"
                    rel="noopener"
                    role="menuitem"
                  >
                    {t('sessions.openChat')}
                  </a>
                )}
                {sessionSupports(row, 'start') && row.queued && !closed ? (
                  <button
                    id="start-btn"
                    type="button"
                    className="drawer-more-item"
                    role="menuitem"
                    onClick={event => void dismissOnSuccess(props.startSession(row, event.currentTarget))}
                  >
                    {t('sessions.create.start')}
                  </button>
                ) : null}
                {sessionSupports(row, 'environment') && !closed && row.larkAppId ? (
                  <button
                    id="session-env-btn"
                    type="button"
                    className="drawer-more-item"
                    role="menuitem"
                    data-action="open-session-env"
                    onClick={() => setEnvOpen(true)}
                  >
                    {t('sessionEnv.viewLive')}
                  </button>
                ) : null}
              </div>
            </details>
          </footer>
        </article>
      ) : null}
    </ModalDialog>
    {row ? (
      <SessionEnvLiveModal
        open={envOpen}
        larkAppId={String(row.larkAppId ?? '')}
        sessionId={String(row.sessionId)}
        title={sessionDisplayTitle(row) || undefined}
        onClose={() => setEnvOpen(false)}
      />
    ) : null}
    </>
  );
}

export function CreateSessionDialog(props: {
  dialog: HTMLDialogElement;
  state: CreateSessionState | null;
  onClose: () => void;
  onRetry: () => void;
  onSuccess: (body: any) => void;
}): React.JSX.Element | null {
  const state = props.state;
  // The same portal hosts each opening. A previous write can complete after
  // dismissal, including while another draft is being submitted.
  const opening = useRef(0);
  useLayoutEffect(() => () => { opening.current++; }, [state]);
  useEffect(() => {
    const dialog = props.dialog;
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [props.dialog]);

  useEffect(() => {
    const dialog = props.dialog;
    if (state) {
      if (!dialog.open) {
        try { dialog.showModal(); } catch { /* already open */ }
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [props.dialog, state]);
  useEffect(() => {
    const dialog = props.dialog;
    const handleClose = () => props.onClose();
    const handleClick = (event: MouseEvent | globalThis.MouseEvent) => {
      if (event.target === dialog) props.onClose();
    };
    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('click', handleClick);
    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('click', handleClick);
    };
  }, [props]);

  const [draft, setDraft] = useState<CreateSessionDraft>({ content: '', images: [] });
  const draftRef = useRef(draft);
  const nextAttachmentId = useRef(0);
  const { content, images } = draft;
  const pendingImages = images.some(image => image.data === null);
  const updateDraft = useCallback((next: CreateSessionDraft): void => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  const [selectedBots, setSelectedBots] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<'lead' | 'all'>('lead');
  const [lead, setLead] = useState('');
  const [column, setColumn] = useState<'in_progress' | 'backlog'>('in_progress');
  const [name, setName] = useState('');
  const [bindWorkingDir, setBindWorkingDir] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [keepOpen, setKeepOpen] = useState(() => readStoredCreateKeepOpen(windowStorage()));
  const [keptSuccess, setKeptSuccess] = useState<any>(null);
  const feed = useFeedGroups({
    enabled: !!state && !state.loading && !state.loadFailure && !state.success,
    reloadKey: state,
    onAuthError: (_kind, reason) => toast(reason, { kind: 'error' }),
  });
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  // Async marker removal maps the caret through the text delta; restore it
  // after React commits the new controlled value (a rAF can run before commit
  // for promise-callback updates and then be overwritten by the value reset).
  const pendingCaretRef = useRef<{ start: number; end: number; content: string } | null>(null);
  // A native cut/paste move preserves attachment identity explicitly; stale
  // ranges never fall back to adopting marker-like user text by label.
  const markerMoveRef = useRef<{ id: string; marker: string } | null>(null);

  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    pendingCaretRef.current = null;
    const textarea = contentRef.current;
    if (textarea && textarea.value === pending.content) {
      textarea.setSelectionRange(pending.start, pending.end);
    }
  }, [draft]);

  useLayoutEffect(() => {
    markerMoveRef.current = null;
    updateDraft({ content: '', images: [] });
    return () => {
      markerMoveRef.current = null;
      draftRef.current = { content: '', images: [] };
    };
  }, [state, updateDraft]);

  useEffect(() => {
    if (!state) return;
    setSelectedBots(new Set());
    setMode('lead');
    setLead('');
    setColumn('in_progress');
    setName('');
    setBindWorkingDir('');
    setAdvancedOpen(false);
    setSubmitting(false);
    setKeptSuccess(null);
    feed.reset();
    setMentionTrigger(null);
    setMentionIndex(0);
  }, [state]);

  if (!state) return null;
  if (state.success) {
    const body = state.success;
    const link = typeof body.shareLink === 'string' && body.shareLink ? body.shareLink : '';
    const failedN = Array.isArray(body.failed) ? body.failed.length : 0;
    const spawnedN = Array.isArray(body.spawned) ? body.spawned.length : 0;
    const colNote = body.column === 'backlog' ? t('sessions.create.doneBacklog') : t('sessions.create.doneInProgress');
    return (
      <article className="cs-card">
        <header className="cs-header"><h3>{t('sessions.create.doneTitle')}</h3></header>
        <p>{colNote}（{spawnedN}）</p>
        {failedN > 0 ? <p className="cs-warn">{t('sessions.create.partialFail', { n: String(failedN) })}</p> : null}
        {link ? <p><a href={link} target="_blank" rel="noopener">{t('sessions.create.openChat')}</a></p> : null}
        <div className="actions"><button type="button" id="cs-done" className="primary" onClick={props.onClose}>{t('sessions.create.close')}</button></div>
      </article>
    );
  }

  if (state.loading) {
    return (
      <article className="cs-card">
        <header className="cs-header">
          <h3>{t('sessions.create.title')}</h3>
        </header>
        <LoadingState label={t('common.loading')} className="cs-loading" compact />
        <div className="actions cs-actions">
          <button type="button" id="cs-cancel" onClick={props.onClose}>{t('sessions.create.cancel')}</button>
        </div>
      </article>
    );
  }

  if (state.loadFailure) {
    return (
      <article className="cs-card">
        <header className="cs-header">
          <h3>{t('sessions.create.title')}</h3>
        </header>
        <LoadFailureNotice failure={state.loadFailure} className="cs-warn" onRetry={props.onRetry} />
        <div className="actions cs-actions">
          <button type="button" id="cs-cancel" onClick={props.onClose}>{t('sessions.create.cancel')}</button>
        </div>
      </article>
    );
  }

  const bots = state.bots;
  const checkedIds = [...selectedBots];
  const leadOptions = checkedIds;
  const nameOf = (id: string) => bots.find(bot => bot.larkAppId === id)?.botName ?? id;
  const mentionBots = mentionTrigger
    ? filterMentionBots(bots, mentionTrigger.query).slice(0, 8)
    : [];

  const chooseMentionBot = (bot: PickerBot): void => {
    if (!mentionTrigger) return;
    const previous = draftRef.current;
    const inserted = insertBotMention(previous.content, mentionTrigger, bot.botName);
    const mappedImages = mapCreateSessionImagesThroughChange(previous.images, previous.content, inserted.text);
    const separator = inserted.caret > 0 ? { start: inserted.caret - 1, end: inserted.caret } : null;
    const images = mappedImages.map(image => {
      const ownsMentionSeparator = separator
        && image.markerRange.start === inserted.caret
        && inserted.text.slice(separator.start, separator.end) === ' '
        && inserted.text.slice(image.markerRange.start, image.markerRange.end) === image.marker;
      if (!ownsMentionSeparator) return image;
      return { ...image, ownedSeparators: [...image.ownedSeparators, separator] };
    });
    updateDraft({ content: inserted.text, images });
    setMentionTrigger(null);
    setMentionIndex(0);
    setSelectedBots(prev => new Set(prev).add(bot.larkAppId));
    setLead(prev => prev || bot.larkAppId);
    requestAnimationFrame(() => {
      const textarea = contentRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(inserted.caret, inserted.caret);
    });
  };

  const handleContentKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (!mentionTrigger || mentionBots.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setMentionIndex(index => (index + delta + mentionBots.length) % mentionBots.length);
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      chooseMentionBot(mentionBots[Math.min(mentionIndex, mentionBots.length - 1)]!);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setMentionTrigger(null);
    }
  };

  const handleContentCut = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    markerMoveRef.current = null;
    const textarea = event.currentTarget;
    const { selectionStart: start, selectionEnd: end } = textarea;
    const previous = draftRef.current;
    const moved = previous.images.find(image => image.markerRange.start === start
      && image.markerRange.end === end
      && previous.content.slice(start, end) === image.marker);
    if (!moved) return;
    try {
      event.clipboardData.setData('text/plain', moved.marker);
    } catch {
      return;
    }
    event.preventDefault();
    const next = previous.content.slice(0, start) + previous.content.slice(end);
    const images = mapCreateSessionImagesThroughEdit(previous.images, { start, end, replacement: '' })
      .map(image => image.id === moved.id ? { ...image, ownedSeparators: [] } : image);
    markerMoveRef.current = { id: moved.id, marker: moved.marker };
    pendingCaretRef.current = { start, end: start, content: next };
    updateDraft({ content: next, images });
    setMentionTrigger(null);
  };

  const handleContentPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    const pasted = [...event.clipboardData.files].filter(file => file.type.toLowerCase().startsWith('image/'));
    const move = markerMoveRef.current;
    if (pasted.length === 0) {
      const pastedText = event.clipboardData.getData('text/plain');
      const textarea = event.currentTarget;
      const previous = draftRef.current;
      const moved = move && pastedText === move.marker
        ? previous.images.find(image => image.id === move.id && image.marker === move.marker)
        : undefined;
      if (move && moved) {
        event.preventDefault();
        markerMoveRef.current = null;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const next = previous.content.slice(0, start) + move.marker + previous.content.slice(end);
        const images = mapCreateSessionImagesThroughEdit(previous.images, { start, end, replacement: move.marker })
          .map(image => image.id === moved.id ? {
            ...image,
            markerRange: { start, end: start + move.marker.length },
            ownedSeparators: [],
          } : image);
        pendingCaretRef.current = { start: start + move.marker.length, end: start + move.marker.length, content: next };
        updateDraft({ content: next, images });
        setMentionTrigger(null);
        return;
      }
      markerMoveRef.current = null;
      return;
    }
    markerMoveRef.current = null;
    event.preventDefault();
    if (submitting) return;
    const textarea = event.currentTarget;
    const { content, images } = draftRef.current;
    const supported = pasted.filter(file => CREATE_IMAGE_TYPES.has(file.type.toLowerCase()));
    if (supported.length !== pasted.length) {
      toast(t('sessions.create.imageUnsupported'), { kind: 'warning' });
      return;
    }
    if (images.length + supported.length > CREATE_IMAGE_MAX_COUNT) {
      toast(t('sessions.create.imageCountLimit', { n: String(CREATE_IMAGE_MAX_COUNT) }), { kind: 'warning' });
      return;
    }
    if (supported.some(file => file.size > CREATE_IMAGE_MAX_BYTES)) {
      toast(t('sessions.create.imageSizeLimit'), { kind: 'warning' });
      return;
    }
    const nextTotal = images.reduce((sum, image) => sum + image.size, 0)
      + supported.reduce((sum, file) => sum + file.size, 0);
    if (nextTotal > CREATE_IMAGE_MAX_TOTAL_BYTES) {
      toast(t('sessions.create.imageTotalLimit'), { kind: 'warning' });
      return;
    }
    const markerLabels = supported.map((_file, index) => createSessionImageMarker(images.length + index + 1));
    // Reserve the positions before reading any files. A completion may fill a
    // reservation, but cannot replace newer text or reinsert a removed image.
    const inserted = insertImageMarkers(
      content,
      textarea.selectionStart,
      textarea.selectionEnd,
      markerLabels,
    );
    const queued: CreateSessionImage[] = supported.map((file, index) => {
      const ordinal = images.length + index + 1;
      return {
        id: String(++nextAttachmentId.current),
        marker: markerLabels[index]!,
        markerRange: inserted.markerRanges[index]!.range,
        ownedSeparators: inserted.markerRanges[index]!.separators,
        name: file.name || `pasted-image-${ordinal}`,
        mimeType: file.type.toLowerCase(),
        size: file.size,
        data: null,
      };
    });
    const shiftedImages = mapCreateSessionImagesThroughEdit(images, inserted.edit);
    updateDraft({ content: inserted.text, images: [...shiftedImages, ...queued] });
    setMentionTrigger(null);
    requestAnimationFrame(() => {
      if (textarea === contentRef.current && textarea === document.activeElement && textarea.value === inserted.text) {
        textarea.setSelectionRange(inserted.caret, inserted.caret);
      }
    });
    for (const [index, file] of supported.entries()) {
      const { id } = queued[index]!;
      void imageFileDataUrl(file).then(previewUrl => {
        const comma = previewUrl.indexOf(',');
        if (comma < 0) throw new Error('bad_image_data');
        const current = draftRef.current;
        if (!current.images.some(image => image.id === id)) return;
        const data = { dataBase64: previewUrl.slice(comma + 1), previewUrl };
        updateDraft({ ...current, images: current.images.map(image => image.id === id ? { ...image, data } : image) });
      }).catch(() => {
        const textareaEl = contentRef.current;
        const selection = textareaEl && document.activeElement === textareaEl
          ? { start: textareaEl.selectionStart, end: textareaEl.selectionEnd }
          : null;
        const current = draftRef.current;
        const removal = removeCreateSessionImage(current, id);
        if (removal.draft === current) return;
        updateDraft(removal.draft);
        if (selection) {
          pendingCaretRef.current = {
            start: removal.mapOffset(selection.start),
            end: removal.mapOffset(selection.end),
            content: removal.draft.content,
          };
        }
        setMentionTrigger(previous => previous
          ? { ...previous, start: removal.mapOffset(previous.start), end: removal.mapOffset(previous.end) }
          : previous);
        toast(t('sessions.create.imageReadFailed'), { kind: 'error' });
      });
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { content, images } = draftRef.current;
    if (submitting || images.some(image => image.data === null)) return;
    const text = content.trim();
    if (!text) { toast(t('sessions.create.errContent'), { kind: 'warning' }); return; }
    if (checkedIds.length === 0) { toast(t('sessions.create.errNoBot'), { kind: 'warning' }); return; }
    const leadLarkAppId = lead || checkedIds[0] || '';
    if (mode === 'lead' && (!leadLarkAppId || !checkedIds.includes(leadLarkAppId))) { toast(t('sessions.create.errLead'), { kind: 'warning' }); return; }
    const submittedOpening = opening.current;
    const submittedTitle = name.trim() || text.split(/\r?\n/, 1)[0].slice(0, 48);
    const feedback = (message: string) => submittedOpening === opening.current ? message : `${submittedTitle} · ${message}`;
    setSubmitting(true);
    setKeptSuccess(null);
    try {
      const r = await fetch('/api/sessions/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content: text,
          larkAppIds: checkedIds,
          mode,
          column,
          leadLarkAppId: mode === 'lead' ? leadLarkAppId : undefined,
          name: name.trim() || undefined,
          bindWorkingDir: bindWorkingDir.trim() || undefined,
          feedGroupId: feed.selectedId || undefined,
          newFeedGroupName: feed.newName.trim() || undefined,
          feedGroupAppId: (feed.selectedId || feed.newName.trim()) ? feed.appId : undefined,
          images: images.flatMap(image => image.data ? [{
            name: image.name,
            mimeType: image.mimeType,
            dataBase64: image.data.dataBase64,
          }] : []),
        }),
      });
      const body = await r.json().catch(() => null);
      if (r.ok && body?.ok) {
        if (submittedOpening !== opening.current) {
          const failed = Array.isArray(body.failed) ? body.failed.length : 0;
          const detail = failed ? ' · ' + t('sessions.create.partialFail', { n: String(failed) }) : '';
          toast(feedback(t('sessions.create.doneTitle') + detail), { kind: failed ? 'warning' : 'success' });
          return;
        }
        if (keepOpen) {
          // 连续创建：不切成功页、不关弹窗，保留机器人勾选等配置，清空内容/群名继续下一条
          setKeptSuccess(body);
          updateDraft({ content: '', images: [] });
          setName('');
        } else {
          props.onSuccess(body);
        }
      } else if (r.status !== 401) toast(feedback(`${t('sessions.create.failed')}: ${body?.error ?? r.status}`), { kind: 'error' });
    } catch (e) {
      toast(feedback(`${t('sessions.create.failed')}: ${e}`), { kind: 'error' });
    } finally {
      if (opening.current === submittedOpening) setSubmitting(false);
    }
  };

  return (
    <article className="cs-card">
      <header className="cs-header"><h3>{t('sessions.create.title')}</h3></header>
      <form id="cs-form" onSubmit={submit}>
        <fieldset className="cs-content">
          <legend>{t('sessions.create.content')}</legend>
          <div className="cs-composer">
            <textarea
              ref={contentRef}
              name="content"
              rows={5}
              placeholder={t('sessions.create.contentPlaceholder')}
              aria-describedby="cs-content-help"
              required
              disabled={submitting}
              value={content}
              onChange={event => {
                const textarea = event.currentTarget;
                const next = textarea.value;
                markerMoveRef.current = null;
                const previous = draftRef.current;
                const caret = textarea.selectionStart === textarea.selectionEnd ? textarea.selectionStart : undefined;
                updateDraft({
                  content: next,
                  images: mapCreateSessionImagesThroughChange(previous.images, previous.content, next, caret),
                });
                setMentionTrigger(findMentionTrigger(next, textarea.selectionStart ?? next.length));
                setMentionIndex(0);
              }}
              onClick={event => setMentionTrigger(findMentionTrigger(content, event.currentTarget.selectionStart ?? content.length))}
              onKeyDown={handleContentKeyDown}
              onCut={handleContentCut}
              onCopy={() => { markerMoveRef.current = null; }}
              onPaste={handleContentPaste}
              onBlur={() => setTimeout(() => setMentionTrigger(null), 0)}
            />
            {mentionTrigger ? (
              <div className="cs-mention-menu" role="listbox" aria-label={t('sessions.create.mentionBots')}>
                {mentionBots.length ? mentionBots.map((bot, index) => (
                  <button
                    key={bot.larkAppId}
                    type="button"
                    role="option"
                    aria-selected={index === mentionIndex}
                    className={index === mentionIndex ? 'active' : undefined}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => chooseMentionBot(bot)}
                  >
                    <strong>@{bot.botName}</strong>
                    <small>{bot.larkAppId}</small>
                  </button>
                )) : <p>{t('sessions.create.noBotMatch')}</p>}
              </div>
            ) : null}
          </div>
          <small id="cs-content-help">{t('sessions.create.contentHelp')}</small>
          {images.length ? (
            <div className="cs-image-list" aria-label={t('sessions.create.pastedImages')}>
              {images.map(image => (
                <figure key={image.id} className="cs-image-item">
                  {image.data ? <img src={image.data.previewUrl} alt={image.name} /> : <span role="status">{t('common.loading')}</span>}
                  <figcaption title={`${image.marker} ${image.name}`}>
                    <strong>{image.marker}</strong>
                    <span>{image.name}</span>
                  </figcaption>
                  <button
                    type="button"
                    className="cs-image-remove"
                    aria-label={t('sessions.create.removeImage', { name: `${image.marker} ${image.name}` })}
                    title={t('sessions.create.removeImage', { name: `${image.marker} ${image.name}` })}
                    disabled={submitting}
                    onClick={() => {
                      const removal = removeCreateSessionImage(draftRef.current, image.id);
                      updateDraft(removal.draft);
                    }}
                  >
                    <svg aria-hidden="true" viewBox="0 0 24 24">
                      <path d="M7 7l10 10M17 7 7 17" />
                    </svg>
                  </button>
                </figure>
              ))}
            </div>
          ) : null}
        </fieldset>
        <fieldset className="cs-bots">
          <legend>{t('sessions.create.bots')}</legend>
          <BotMultiSelect
            bots={bots}
            selected={selectedBots}
            onToggle={(id, checked) => {
              setSelectedBots(prev => {
                const next = new Set(prev);
                if (checked) next.add(id);
                else next.delete(id);
                if (!next.has(lead)) setLead(next.values().next().value ?? '');
                return next;
              });
            }}
            searchPlaceholder={t('botPicker.searchPlaceholder')}
            noMatchLabel={t('botPicker.noMatch')}
            emptyLabel={t('sessions.create.noBots')}
            selectedCountLabel={n => t('botPicker.selectedCount', { n: String(n) })}
          />
        </fieldset>
        <fieldset className="cs-mode">
          <legend>{t('sessions.create.mode')}</legend>
          <label><input type="radio" name="mode" value="lead" checked={mode === 'lead'} onChange={() => setMode('lead')} /> {t('sessions.create.modeLead')}</label>
          <label><input type="radio" name="mode" value="all" checked={mode === 'all'} onChange={() => setMode('all')} /> {t('sessions.create.modeAll')}</label>
          <small>{t('sessions.create.modeHelp')}</small>
        </fieldset>
        <FeedGroupAuthOverlay feed={feed} titleId="session-feed-group-auth-title" />
        <fieldset className="cs-lead-row" hidden={mode !== 'lead'}>
          <legend>{t('sessions.create.lead')}</legend>
          <select name="lead" disabled={leadOptions.length === 0} value={leadOptions.includes(lead) ? lead : ''} onChange={event => setLead(event.currentTarget.value)}>
            {leadOptions.length ? leadOptions.map(id => <option key={id} value={id}>{nameOf(id)}</option>) : (
              <option value="" disabled>{t('sessions.create.leadPickFirst')}</option>
            )}
          </select>
          <small>{t('sessions.create.leadHelp')}</small>
        </fieldset>
        <fieldset className="cs-column">
          <legend>{t('sessions.create.column')}</legend>
          <label><input type="radio" name="column" value="in_progress" checked={column === 'in_progress'} onChange={() => setColumn('in_progress')} /> {t('sessions.create.columnInProgress')}</label>
          <label><input type="radio" name="column" value="backlog" checked={column === 'backlog'} onChange={() => setColumn('backlog')} /> {t('sessions.create.columnBacklog')}</label>
          <small>{t('sessions.create.columnHelp')}</small>
        </fieldset>
        <fieldset className={`cs-advanced${advancedOpen ? ' open' : ''}`}>
          <legend>
            <button
              type="button"
              id="cs-advanced-title"
              className="cs-advanced-title"
              aria-expanded={advancedOpen}
              aria-controls="cs-advanced-fields"
              onClick={() => setAdvancedOpen(open => !open)}
            >
              {t('sessions.create.optionalConfig')}
            </button>
          </legend>
          {advancedOpen ? (
          <div id="cs-advanced-fields" className="cs-advanced-fields">
            <label className="cs-advanced-field">
              <span>{t('sessions.create.groupName')}</span>
              <input className="cs-pill-input" type="text" name="name" maxLength={60} placeholder={t('sessions.create.groupNamePlaceholder')} value={name} onChange={event => setName(event.currentTarget.value)} />
            </label>
            <fieldset className="cs-feed-group">
              <legend>飞书标签（可选）</legend>
              <FeedGroupPicker
                groups={feed.groups}
                selectedId={feed.selectedId}
                newName={feed.newName}
                disabled={feed.loading || !!feed.error}
                onChange={feed.select}
              />
              <small>展开后可在第一行输入新标签名称，或选择下方已有标签。</small>
              {feed.loading ? <small>正在读取飞书标签…</small> : null}
              <FeedGroupAuthPrompt feed={feed} className="cs-warn" />
            </fieldset>
            <label className="cs-advanced-field">
              <span>{t('sessions.create.workingDir')}</span>
              <input className="cs-pill-input" type="text" name="bindWorkingDir" placeholder="e.g. ~/projects/foo" value={bindWorkingDir} onChange={event => setBindWorkingDir(event.currentTarget.value)} />
              <small>{t('sessions.create.workingDirHelp')}</small>
            </label>
          </div>
          ) : null}
        </fieldset>
        {keptSuccess ? (
          <p className="cs-keep-success" role="status">
            <span>
              {keptSuccess.column === 'backlog' ? t('sessions.create.doneBacklog') : t('sessions.create.doneInProgress')}
              {Array.isArray(keptSuccess.failed) && keptSuccess.failed.length > 0
                ? ` · ${t('sessions.create.partialFail', { n: String(keptSuccess.failed.length) })}`
                : ''}
            </span>
            {typeof keptSuccess.shareLink === 'string' && keptSuccess.shareLink
              ? <a href={keptSuccess.shareLink} target="_blank" rel="noopener">{t('sessions.create.openChat')}</a>
              : null}
          </p>
        ) : null}
        <div className="actions cs-actions">
          <label className="cs-keep-open" title={t('sessions.create.keepOpenHelp')}>
            <input
              type="checkbox"
              name="keepOpen"
              checked={keepOpen}
              onChange={event => {
                const next = event.currentTarget.checked;
                setKeepOpen(next);
                writeStoredCreateKeepOpen(windowStorage(), next);
              }}
            />
            <span>{t('sessions.create.keepOpen')}</span>
          </label>
          <button type="button" id="cs-cancel" onClick={props.onClose}>{t('sessions.create.cancel')}</button>
          <button type="submit" className="cs-submit" disabled={submitting || pendingImages || bots.length === 0}>{submitting ? t('sessions.create.submitting') : t('sessions.create.submit')}</button>
        </div>
      </form>
    </article>
  );
}

/** 首屏骨架屏：首个 /api/sessions 快照到达前不闪「空」。布局模仿看板的五列，
 *  纯展示，无交互。 */
function SessionsSkeleton(): React.JSX.Element {
  return (
    <div className="sessions-skeleton" aria-busy="true" aria-label={t('sessions.loadingSessions')}>
      {[0, 1, 2, 3, 4].map(column => (
        <div key={column} className="sessions-skeleton-col">
          <div className="skel skel-head" />
          <div className="skel skel-card" />
          <div className="skel skel-card skel-card-short" />
          <div className="skel skel-card" />
        </div>
      ))}
    </div>
  );
}

/** Cross-page creation follows the current session provider context. */
export function useSessionCreateEntry(openCreateSession: () => Promise<void>, blocked: boolean): void {
  useEffect(() => {
    const maybeOpenFromEntry = () => {
      const requested = consumePendingCreateSession();
      if (requested && ui.authed && !blocked) void openCreateSession();
    };
    maybeOpenFromEntry();
    window.addEventListener(OPEN_CREATE_SESSION_EVENT, maybeOpenFromEntry);
    return () => window.removeEventListener(OPEN_CREATE_SESSION_EVENT, maybeOpenFromEntry);
  }, [openCreateSession, blocked]);
}

export function SessionsPage(): React.JSX.Element {
  const titleMode = useStoreSelector(snapshot => snapshot.sessionTitleMode);
  useT();
  const providerRoster = useProviderRoster();
  const { onlyWecom, hasWecomBots } = providerRoster;
  const storeRows = useStoreSelector(snapshot => [...snapshot.sessions.values()] as SessionRow[]);
  const showProviderSources = useMemo(
    () => hasWecomBots || storeRows.some(row => isWecomSource(row)),
    [hasWecomBots, storeRows],
  );
  const bootstrapped = useStoreSelector(snapshot => snapshot.bootstrapped);
  const sessionSnapshotVersion = useStoreSelector(snapshot => snapshot.sessionSnapshotVersion);
  const closedCursor = useStoreSelector(snapshot => snapshot.closedCursor);
  const closedTotal = useStoreSelector(snapshot => snapshot.closedTotal);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(v => v + 1), []);
  const [filters, setFilters] = useState<FiltersState>(() => initialFilters('', readStoredSessionsShowUnknownChats(windowStorage())));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sortKey, setSortKey] = useState('lastMessageAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(() => new Set(readStoredHiddenTableColumns(windowStorage())));
  const [viewMode, setViewMode] = useState<SessionsViewMode>(() => readStoredSessionsViewMode(windowStorage()));
  const effectiveScope = resolveSessionScope(filters.scope, viewMode === 'kanban');
  // 已关闭行的任务态固定为 closed；任务筛选非空时，它们不可能进入结果。
  const mayShowClosed = filters.status === '' && (effectiveScope === 'closed' || effectiveScope === SESSION_SCOPE_ANY);
  useClosedHistorySearch(bootstrapped && closedCursor !== null && mayShowClosed ? filters.q : '', undefined, null);
  const [tableLimit, setTableLimit] = useState(TABLE_PAGE_SIZE);
  const viewStageInitialRef = useRef(true);
  const viewStageRef = useRef<HTMLDivElement | null>(null);
  const restartCooldownIds = useRef(new Set<string>());
  const [bulkCloseProgress, setBulkCloseProgress] = useState<{ done: number; total: number } | null>(null);
  const [bulkLockProgress, setBulkLockProgress] = useState<{ locked: boolean; done: number; total: number } | null>(null);
  const [monitorRoomFeedback, setMonitorRoomFeedback] = useState<string | null>(null);
  const [idleCleanupBusy, setIdleCleanupBusy] = useState(false);
  const [idleCleanupHours, setIdleCleanupHours] = useState<IdleCleanupHours>(24);
  const [idleCleanupStatus, setIdleCleanupStatus] = useState('');
  // `#/sessions?session=<id>`（⌘K 全局搜索等跨页入口）直接打开该会话的详情抽屉；
  // 会话还没进 store 时抽屉先不出，快照到了 rowsById 命中后自然弹出。
  const [drawerSessionId, setDrawerSessionId] = useState<string | null>(() => hashQueryParam('session'));
  const [historyLinkId, setHistoryLinkId] = useState<string | null>(() => hashQueryParam('history'));
  const [assistantLinkId, setAssistantLinkId] = useState<string | null>(null);
  const [sessionLink, setSessionLink] = useState<SessionLinkState | null>(null);
  const [sessionLinkAttempt, setSessionLinkAttempt] = useState(0);

  /** Load another history page without changing the active-session snapshot. */
  const loadMoreHistory = async (): Promise<void> => {
    setHistoryLoading(true);
    try { await store.loadMoreClosedSessions(); }
    catch { toast(t('sessions.historyLoadError')); }
    finally { setHistoryLoading(false); }
  };
  const {
    historyState,
    openHistoryModal,
    closeHistoryModal: resetHistoryModal,
    loadMoreSessionHistory,
    appendHistoryOptimisticMessage,
    updateHistoryReactions,
    refreshHistoryModal,
  } = useSessionHistoryState();
  const closeHistoryModal = useCallback(() => {
    resetHistoryModal();
    setAssistantLinkId(null);
    clearHashQueryParam('history');
  }, [resetHistoryModal]);
  const [historyBridge, setHistoryBridge] = useState<{
    sessionId: string;
    bridge: UserBridgeInfo | null;
  } | null>(null);
  const [historyReplyTarget, setHistoryReplyTarget] = useState<UserBridgeReplyTarget | null>(null);
  const historySessionId = historyState?.sessionId;
  useEffect(() => {
    setHistoryReplyTarget(null);
  }, [historySessionId]);
  const handleHistoryBridgeChange = useCallback((bridge: UserBridgeInfo | null) => {
    if (!bridge || !historySessionId) {
      setHistoryBridge(null);
      return;
    }
    setHistoryBridge(prev => (
      prev?.sessionId === historySessionId && prev.bridge === bridge
        ? prev
        : { sessionId: historySessionId, bridge }
    ));
  }, [historySessionId]);
  const [termState, setTermState] = useState<TerminalState | null>(null);
  const [kanbanHost, setKanbanHost] = useState<HTMLElement | null>(null);
  const [createDialogEl, setCreateDialogEl] = useState<HTMLDialogElement | null>(null);
  const [createState, setCreateState] = useState<CreateSessionState | null>(null);
  const [createLoading, setCreateLoading] = useState(false);
  const createRequestRef = useRef(0);

  // 视图切换的入场动画。以前靠 `key={viewStageAnimKey}` 换 key 强制 remount 整个
  // 舞台来重放 CSS animation——那等于每次切视图都把当前视图
  // 连同全部卡片从零重建一遍，5000+ 会话下单次点击主线程阻塞 4~6.6s。
  // 现在改成就地重启动画：摘掉 class、读一次 offsetWidth 触发 reflow、再加回去，
  // DOM 不动，React 也不用重建子树。
  // 入场 class 只由这里加，JSX 上的 className 保持静态——这正是本做法成立的前提：
  // React 只在 className 的计算值变化时才写 DOM，值恒为 "sessions-view-stage"，
  // 所以它不会把我们加上的 class 冲掉，也就不需要再拿一个 state 去驱动它。
  useLayoutEffect(() => {
    if (viewStageInitialRef.current) {
      viewStageInitialRef.current = false;
      return;
    }
    const stage = viewStageRef.current;
    if (!stage) return;
    stage.classList.remove('sessions-view-stage-enter');
    void stage.offsetWidth;
    stage.classList.add('sessions-view-stage-enter');
  }, [viewMode]);

  useEffect(() => {
    setCreateDialogEl(document.getElementById('create-session-modal') as HTMLDialogElement | null);
  }, []);

  useEffect(() => {
    void loadNameMaps().then(refresh);
  }, [refresh]);

  const chatOptions = useMemo<ChatFilterOption[]>(() => {
    const options = new Map<string, string>();
    for (const row of storeRows) {
      const chatId = String(row.chatId ?? '').trim();
      if (!chatId) continue;
      if (!filters.showUnknownChats && isUnknownChatSession(row)) continue;
      const label = sessionLocationText(row);
      options.set(chatId, preferChatFilterLabel(options.get(chatId), label, chatId));
    }
    return [...options.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label }));
  }, [filters.showUnknownChats, revision, storeRows]);

  // 机器人筛选项：只列当前有会话的 Bot，按显示名排序。
  const botOptions = useMemo<ChatFilterOption[]>(() => {
    const options = new Map<string, string>();
    for (const row of storeRows) {
      const id = providerBotKey(row).trim();
      if (id && !options.has(id)) options.set(id, botDisplayName(row));
    }
    return [...options.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label }));
  }, [revision, storeRows]);

  useEffect(() => {
    if (!filters.chat) return;
    if (chatOptions.some(option => option.value === filters.chat)) return;
    setFilters(prev => ({ ...prev, chat: '' }));
  }, [chatOptions, filters.chat]);

  const rows = useMemo(() => (
    // 范围与任务状态取交集；默认看板含已关闭，默认表格只看未关闭。
    filterSessionRows(storeRows, filters, { keepClosed: viewMode === 'kanban' })
      .sort((a, b) => compareRows(a, b, sortKey, sortDir))
  ), [filters, revision, sortDir, sortKey, storeRows, viewMode, titleMode]);
  // 统计忽略会话范围，但保留任务状态及其它条件，数量就是点击胶囊后的匹配数。
  const runtimeCounts = useMemo(() => sessionRuntimeCounts(
    filterSessionRows(storeRows, { ...filters, scope: SESSION_SCOPE_OPEN }, { keepClosed: true }),
  ), [filters, revision, storeRows, titleMode]);
  const selectRuntimeScope = (scope: string): void => {
    setFilters(prev => ({
      ...prev,
      scope: resolveSessionScope(prev.scope, viewMode === 'kanban') === scope ? SESSION_SCOPE_OPEN : scope,
    }));
  };

  // 看板只放「还在手上」的会话：休眠会话（进程已退出、等下条消息冷恢复）动辄几千个，
  // 全铺上去既看不过来、又让看板卡顿。手动拖进过某列的休眠会话例外，照旧留在原列。
  // 显式选择会话范围时不再收起，保证胶囊对应的会话可达；列内分页仍限制渲染数量。
  const { kanbanRows, dormantOffBoard } = useMemo(() => {
    if (viewMode !== 'kanban' || filters.scope !== '') {
      return { kanbanRows: rows, dormantOffBoard: 0 };
    }
    const onBoard: SessionRow[] = [];
    let off = 0;
    for (const row of rows) {
      if (isOffBoardKanbanRow(row, filters.status)) off += 1;
      else onBoard.push(row);
    }
    return { kanbanRows: onBoard, dormantOffBoard: off };
  }, [filters.scope, filters.status, rows, viewMode]);

  useEffect(() => {
    setTableLimit(TABLE_PAGE_SIZE);
  }, [filters, sortDir, sortKey]);

  const rowsById = useMemo(() => new Map(storeRows.map(row => [row.sessionId, row])), [storeRows, revision]);
  const drawerRow = drawerSessionId ? rowsById.get(drawerSessionId) ?? null : null;
  const linkedSessionId = historyLinkId ?? drawerSessionId;
  const linkedRow = linkedSessionId ? rowsById.get(linkedSessionId) : undefined;
  useEffect(() => {
    if (!linkedSessionId) {
      setSessionLink(null);
      return;
    }
    if (linkedRow) {
      if (historyLinkId && !sessionSupports(linkedRow, 'history')) {
        setSessionLink({ id: linkedSessionId, state: 'unavailable' });
        return;
      }
      setSessionLink(null);
      if (historyLinkId) {
        openHistoryModal(linkedRow);
        setAssistantLinkId(historyLinkId);
        setHistoryLinkId(null);
      }
      return;
    }
    setSessionLink({ id: linkedSessionId, state: 'loading' });
    if (!bootstrapped) return;

    let active = true;
    void store.ensureSession(linkedSessionId).then(() => {
      if (active && !store.sessions.has(linkedSessionId)) {
        setSessionLink({ id: linkedSessionId, state: 'unavailable' });
      }
    }, () => {
      if (active && !store.sessions.has(linkedSessionId)) {
        setSessionLink({ id: linkedSessionId, state: 'failed' });
      }
    });
    return () => { active = false; };
  }, [bootstrapped, historyLinkId, linkedRow, linkedSessionId, openHistoryModal, sessionLinkAttempt, sessionSnapshotVersion]);
  const closeDetails = useCallback(() => {
    setDrawerSessionId(null);
    clearHashQueryParam('session');
  }, []);
  const dismissSessionLink = () => {
    if (historyLinkId) {
      setHistoryLinkId(null);
      clearHashQueryParam('history');
    } else closeDetails();
  };
  // 下面这几个派生集合原来都是裸表达式，每次渲染（含每条 SSE session.update）都要
  // 在数千行上重跑一遍 filter/every/some。全部收进 useMemo：只有真正的输入变了才重算。
  // 全选只作用于表格当前已渲染的行：没展开的行用户看不到，不能被一键批量关掉。
  const selectableRows = useMemo(
    () => rows.slice(0, tableLimit).filter(row => row.status !== 'closed' && (sessionSupports(row, 'close') || sessionSupports(row, 'lock') || sessionSupports(row, 'monitorRoom'))),
    [rows, tableLimit],
  );
  const historyRow = historyState && rowsById.get(historyState.sessionId);
  const isAssistantLink = historyState !== null && assistantLinkId === historyState.sessionId;
  // hostTerminal (legacy owner) is an authoritative fallback: if the
  // /api/workbench/capabilities probe transiently fails and leaves the parsed
  // capabilities all-false, the owner must not lose the private composer until
  // a reload. Platform co-managers still rely on canAppendPrivateHistory.
  const canAppendPrivateHistory = ui.hostTerminal === true || ui.workbenchCapabilities.canAppendPrivateHistory === true;
  const assistantSession = canAppendPrivateHistory && !historyState?.accessError && historyRow && supportsPrivateGuidance(historyRow)
    ? historyRow.sessionId : undefined;
  const assistantNotes = useAssistantNotes(ui.hostTerminal ? assistantSession : undefined, refreshHistoryModal);
  const privateHistory = usePrivateHistory(assistantSession);
  const historyNotes = [...(assistantNotes?.notes ?? []), ...privateHistory.notes];
  const historyWithNotes = historyState && historyNotes.length ? {
    ...historyState,
    messages: [...historyState.messages, ...historyNotes].sort((a, b) => (a.createTime ?? 0) - (b.createTime ?? 0)),
  } : historyState;

  const selectedRows = useMemo(
    () => [...selected]
      .map(id => rowsById.get(id))
      .filter((row): row is SessionRow => !!row && row.status !== 'closed'),
    [rowsById, selected],
  );
  const { selectAllChecked, selectAllIndeterminate } = useMemo(() => {
    let anySelected = false;
    let allSelected = selectableRows.length > 0;
    for (const row of selectableRows) {
      if (selected.has(row.sessionId)) anySelected = true;
      else allSelected = false;
      if (anySelected && !allSelected) break;
    }
    return { selectAllChecked: allSelected, selectAllIndeterminate: anySelected && !allSelected };
  }, [selectableRows, selected]);

  useEffect(() => {
    setSelected(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        const row = rowsById.get(id);
        if (row && row.status !== 'closed') next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [rowsById]);

  const idleCleanupCandidatesFor = useCallback(
    (hours: IdleCleanupHours) => selectCleanupCandidates(rows.filter(row=>!isWecomSource(row)), hours),
    [rows],
  );

  const persistBoardMove = useCallback(async (
    row: any,
    column: SessionKanbanColumn,
    position: number,
    prev: { column: unknown; columnAt: unknown; position: unknown },
  ): Promise<void> => {
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/board`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionWriteHeaders(row) },
        body: JSON.stringify(sessionMutationPayload(row,{ column, position })),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body?.ok === false) {
        row.kanbanColumn = prev.column;
        row.kanbanColumnAt = prev.columnAt;
        row.kanbanPosition = prev.position;
        refresh();
        if (r.status !== 401) toast(`${t('sessions.kanban.moveFail')}: ${body?.error ?? r.status}`, { kind: 'error' });
      }
    } catch (e) {
      row.kanbanColumn = prev.column;
      row.kanbanColumnAt = prev.columnAt;
      row.kanbanPosition = prev.position;
      refresh();
      toast(`${t('sessions.kanban.moveFail')}: ${e}`, { kind: 'error' });
    }
  }, [refresh]);

  const handleKanbanMoves = useCallback((moves: SessionsKanbanMove[]): void => {
    let changed = false;
    for (const move of moves) {
      const sessionId = String(move.row.sessionId);
      if (!sessionId) continue;
      if (move.row.status === 'closed' && move.column !== 'done') continue;
      const row = store.sessions.get(sessionId);
      if (!row || !sessionSupports(row, 'board')) continue;
      const prev = { column: row.kanbanColumn, columnAt: row.kanbanColumnAt, position: row.kanbanPosition };
      row.kanbanColumn = move.column;
      row.kanbanColumnAt = Date.now();
      row.kanbanPosition = move.position;
      void persistBoardMove(row, move.column, move.position, prev);
      changed = true;
    }
    if (changed) refresh();
  }, [persistBoardMove, refresh]);

  const persistRename = useCallback(async (row: any, title: string): Promise<void> => {
    if (!sessionSupports(row, 'rename')) return;
    const prevTitle = row.title;
    const prevSource = row.titleSource;
    row.title = title;
    row.titleSource = 'dashboard';
    refresh();
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionWriteHeaders(row) },
        body: JSON.stringify(sessionMutationPayload(row,{ title })),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body?.ok === false) {
        row.title = prevTitle;
        row.titleSource = prevSource;
        refresh();
        if (r.status !== 401) toast(`${t('sessions.kanban.renameFail')}: ${body?.error ?? r.status}`, { kind: 'error' });
      }
    } catch (e) {
      row.title = prevTitle;
      row.titleSource = prevSource;
      refresh();
      toast(`${t('sessions.kanban.renameFail')}: ${e}`, { kind: 'error' });
    }
  }, [refresh]);

  const locateSession = useCallback(async (row: any): Promise<boolean> => {
    if (!sessionSupports(row, 'locate')) return false;
    // Busy/cooldown UI is owned by the React-state LocateButton / LocateIconButton;
    // do NOT imperatively mutate the button here — the board's locate button renders
    // its icon via dangerouslySetInnerHTML and a textContent write permanently wipes it.
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/locate`, { method: 'POST', headers: controlCsrfHeaders() });
      const body = await r.json();
      if (body.ok) return true;
      toast(`Locate failed: ${body.error ?? r.status}`, { kind: 'error' });
      return false;
    } catch (e) {
      toast(`Locate error: ${e}`, { kind: 'error' });
      return false;
    }
  }, []);

  const closeSession = useCallback(async (row: any, closeBtn?: HTMLButtonElement): Promise<boolean> => {
    if (!sessionSupports(row, 'close')) return false;
    if (!await confirm({ title: '关闭会话', message: t('sessions.closeConfirm'), danger: true })) return false;
    if (closeBtn) closeBtn.disabled = true;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/close`, { method: 'POST', ...providerMutationOptions(row) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body?.ok === false) {
        if (body?.error === 'close_admission_busy' && typeof body.message === 'string') {
          toast(body.message, { kind: 'warning' });
        } else if (r.status !== 401) {
          toast(`Close failed: ${body?.error ?? r.status}`, { kind: 'error' });
        }
        return false;
      }
      if (body?.archiveError) {
        const detail = body.archiveError === 'codex_archive_target_unverified'
          ? t('sessions.codexArchiveTargetUnverified') : body.archiveError === 'codex_archive_target_invalid'
            ? t('sessions.codexArchiveTargetInvalid') : body.archiveError;
        toast(t('sessions.codexArchiveFailed', { count: 1, detail }), { kind: 'warning' });
      }
      // Closed locally, but a remote session was left running (its control plane
      // could not be verified). The drawer is about to close, so this is the only
      // moment the operator can be told.
      const residual = parseCloseResidual(body);
      if (residual) {
        toast(closeResidualIsLocal(residual)
          ? `⚠️ Closed locally, but a credentialed host subtree could NOT be proven terminated: `
            + `${describeCloseResidual(residual)}. The remote session WAS cancelled — inspect the local host process.`
          : `⚠️ Closed locally, but the remote session was NOT cancelled: `
            + `${describeCloseResidual(residual)} — manual cleanup required.`, { kind: 'warning' });
      }
      setSelected(prev => {
        const next = new Set(prev);
        next.delete(row.sessionId);
        return next;
      });
      refresh();
      return true;
    } catch (e) {
      toast(`Close error: ${e}`, { kind: 'error' });
      return false;
    } finally {
      if (closeBtn) closeBtn.disabled = false;
    }
  }, [refresh]);

  const setSessionLocked = useCallback(async (row: any, locked: boolean, btn?: HTMLButtonElement): Promise<boolean> => {
    if (!sessionSupports(row, 'lock')) return false;
    const prev = !!row.locked;
    if (prev === locked) return true;
    row.locked = locked;
    refresh();
    if (btn) btn.disabled = true;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/lock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionWriteHeaders(row) },
        body: JSON.stringify(sessionMutationPayload(row,{ locked })),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body?.ok === false) {
        row.locked = prev;
        refresh();
        if (r.status !== 401) toast(`${t('sessions.lockFailed')}: ${body?.error ?? r.status}`, { kind: 'error' });
        return false;
      }
      row.locked = !!body.locked;
      refresh();
      return true;
    } catch (e) {
      row.locked = prev;
      refresh();
      toast(`${t('sessions.lockFailed')}: ${e}`, { kind: 'error' });
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }, [refresh]);

  const restartSession = useCallback(async (row: any, restartBtn?: HTMLButtonElement): Promise<boolean> => {
    if (!sessionSupports(row, 'restart')) return false;
    if (restartCooldownIds.current.has(row.sessionId)) return false;
    if (!await confirm({ title: '重启会话', message: restartConfirmMessage(row), danger: true })) return false;
    if (restartBtn) restartBtn.disabled = true;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/restart`, { method: 'POST', ...providerMutationOptions(row) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body?.ok === false) {
        if (r.status !== 401) toast(restartErrorMessage(body, r.status), { kind: 'error' });
        return false;
      }
      restartCooldownIds.current.add(row.sessionId);
      window.setTimeout(() => restartCooldownIds.current.delete(row.sessionId), 5000);
      return true;
    } catch (e) {
      toast(`${t('sessions.restartFailed')}: ${e}`, { kind: 'error' });
      return false;
    } finally {
      if (restartBtn) restartBtn.disabled = false;
    }
  }, []);

  const resumeSession = useCallback(async (row: any, button?: HTMLButtonElement): Promise<boolean> => {
    if (!sessionSupports(row, 'resume')) return false;
    if (button) button.disabled = true;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/resume`, { method: 'POST', ...providerMutationOptions(row) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.ok === false) {
        toast(resumeErrorMessage(body?.error ?? r.status, t), { kind: 'error' });
        return false;
      }
      return true;
    } catch (e) {
      toast(`${t('sessions.resumeFailed')}: ${e}`, { kind: 'error' });
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }, []);

  const startSession = useCallback(async (row: any, button?: HTMLButtonElement): Promise<boolean> => {
    if (!sessionSupports(row, 'start')) return false;
    if (button) button.disabled = true;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/start`, { method: 'POST', ...providerMutationOptions(row) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.ok === false) {
        if (r.status !== 401) toast(`${t('sessions.create.startFailed')}: ${body?.error ?? r.status}`, { kind: 'error' });
        return false;
      }
      return true;
    } catch (e) {
      toast(`${t('sessions.create.startFailed')}: ${e}`, { kind: 'error' });
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }, []);

  const handleQoderModeApplied = useCallback((sessionId: string, mode: string) => {
    store.applySse('session.update', { sessionId, patch: { runtimeMode: mode } });
    refresh();
  }, [store, refresh]);

  const suspendSession = useCallback(async (row: any, button?: HTMLButtonElement): Promise<boolean> => {
    if (!isWecomSource(row) || !sessionSupports(row, 'suspend')) return false;
    if (button) button.disabled = true;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/suspend`, { method: 'POST', ...providerMutationOptions(row) });
      if (!response.ok) throw new Error('suspend');
      toast(t('sessions.suspendRequested'));
      return true;
    } catch {
      toast(t('sessions.suspendFailed'), { kind: 'error' });
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }, []);
  const interruptSession = useCallback(async (row: any, button?: HTMLButtonElement): Promise<boolean> => {
    if (!sessionSupports(row, 'interrupt')) return false;
    if (button) button.disabled = true;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/interrupt`, { method: 'POST', ...providerMutationOptions(row) });
      if (!response.ok) throw new Error('interrupt');
      toast(t('sessions.interruptRequested'));
      return true;
    } catch {
      toast(t('sessions.interruptFailed'), { kind: 'error' });
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }, []);

  const openTerminalModal = useCallback((row: any): void => {
    if (!dashboardShellAllowsWebTerminal()) return;
    const readonlyUrl = terminalHref(row);
    if (!readonlyUrl) {
      setDrawerSessionId(row.sessionId);
      return;
    }
    setTermState({ sessionId: row.sessionId, url: readonlyUrl, loading: false });
  }, []);

  // 抽屉主操作「接管终端」：有权限直接开可写终端，否则退到只读终端弹窗。
  const takeoverSession = useCallback((row: any, button?: HTMLButtonElement): void => {
    if (isWecomSource(row) && !sessionSupports(row, 'takeover')) { if (sessionSupports(row, 'terminal')) openTerminalModal(row); return; }
    if (shouldOpenWritableTerminal() && row.status !== 'closed') {
      void openWriteLink(row, button);
      return;
    }
    openTerminalModal(row);
  }, [openTerminalModal]);

  const runBulkClose = useCallback(async (): Promise<void> => {
    // Snapshot the rows the user confirmed against. Mutation options for
    // controlled platforms carry the row's controlGeneration, and the server
    // rejects a stale generation: the request must use the generation present
    // when the batch started, not a newer one that arrives while the confirm
    // modal is open. Live store rows are used only for the closed/capability
    // gates inside the worker.
    const targets = selectedRows.filter(row => sessionSupports(row, 'close'));
    const ids = targets.map(row => row.sessionId);
    if (ids.length === 0) return;
    if (!await confirm({ title: '关闭会话', message: t('sessions.closeBulkConfirm', { count: ids.length }), danger: true })) return;
    setBulkCloseProgress({ done: 0, total: ids.length });
    let done = 0;
    const confirmed = new Set<string>();
    const snapshotById = new Map(targets.map(row => [row.sessionId, row]));
    // Counted separately: a residual is NOT a failure (the row closed) but must
    // never be folded into the silent success total.
    const residualIds: string[] = [];
    const archiveErrors: string[] = [];
    const queue = [...ids];
    async function worker() {
      while (queue.length) {
        const sid = queue.shift()!;
        try {
          const live = store.sessions.get(sid);
          if (!live || live.status === 'closed' || !sessionSupports(live, 'close')) continue;
          const snapshot = snapshotById.get(sid) ?? live;
          const r = await fetch(`/api/sessions/${encodeURIComponent(sid)}/close`, { method: 'POST', ...providerMutationOptions(snapshot) });
          const body = await r.json().catch(() => null);
          if (r.ok && body?.ok === true) {
            confirmed.add(sid);
            if (body?.archiveError) archiveErrors.push(String(body.archiveError));
            const residual = parseCloseResidual(body);
            if (residual) residualIds.push(describeCloseResidual(residual));
          }
        } catch {
          // A transport error is not a close acknowledgement. Keep the row
          // selected if it is still open when the user returns to the list.
        } finally {
          done += 1;
          setBulkCloseProgress({ done, total: ids.length });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, ids.length) }, () => worker()));
    setBulkCloseProgress(null);
    const batchIds = new Set(ids);
    // Checkbox pruning is scoped to this batch's own ids: a batch row that
    // closed, vanished or lost close capability mid-batch is no longer a
    // retryable close target and is dropped so it cannot flip canClose=false
    // and hide the bulk-close button for the rows that actually failed.
    // Selections the user added while the batch was in flight are outside
    // batchIds and must survive settlement untouched.
    const isRetryableClose = (id: string): boolean => {
      const row = store.sessions.get(id);
      return !!row && row.status !== 'closed' && sessionSupports(row, 'close');
    };
    setSelected(prev => new Set([...prev].filter(id => {
      if (confirmed.has(id)) return false;
      if (!batchIds.has(id)) return true;
      return isRetryableClose(id);
    })));
    refresh();
    // The receipt covers every batch row without an explicit ok acknowledgement
    // that still exists and is open — including a row the worker skipped because
    // its close capability disappeared while the confirm was open. "Still
    // retryable" (checkbox retention) and "close unconfirmed" (the receipt) are
    // different predicates; closed or vanished rows are excluded so they never
    // produce a false count.
    const isUnconfirmedOpen = (id: string): boolean => {
      const row = store.sessions.get(id);
      return !!row && row.status !== 'closed';
    };
    const unconfirmed = ids.filter(id => !confirmed.has(id) && isUnconfirmedOpen(id)).length;
    if (unconfirmed > 0) toast(t('sessions.closeBulkUnconfirmed', { count: unconfirmed, total: ids.length }), { kind: 'error' });
    if (archiveErrors.length) toast(t('sessions.codexArchiveFailed', { count: archiveErrors.length, detail: archiveErrors.join(', ') }), { kind: 'warning' });
    if (residualIds.length > 0) {
      // Fires even when nothing failed — otherwise an all-residual batch is
      // entirely silent and the operator believes everything is gone. Kind-neutral
      // (a batch can mix a surviving remote session and a local host subtree); each
      // label already states which.
      toast(`⚠️ ${residualIds.length}/${ids.length} closed locally but left a residual `
        + `requiring manual cleanup: ${residualIds.join(', ')}`, { kind: 'warning' });
    }
  }, [refresh, selectedRows]);

  const runBulkLock = useCallback(async (locked: boolean): Promise<void> => {
    const targetRows = [...selected]
      .map(id => rowsById.get(id))
      .filter((row): row is SessionRow => !!row && row.status !== 'closed' && sessionSupports(row, 'lock') && !!row.locked !== locked);
    if (targetRows.length === 0) return;
    setBulkLockProgress({ locked, done: 0, total: targetRows.length });
    let done = 0;
    let failed = 0;
    const queue = [...targetRows];
    async function worker() {
      while (queue.length) {
        const row = queue.shift()!;
        const prev = !!row.locked;
        try {
          const r = await fetch(`/api/sessions/${encodeURIComponent(row.sessionId)}/lock`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...sessionWriteHeaders(row) },
            body: JSON.stringify(sessionMutationPayload(row,{ locked })),
          });
          const body = await r.json().catch(() => ({}));
          if (!r.ok || body?.ok === false) {
            failed += 1;
            row.locked = prev;
          } else {
            row.locked = !!body.locked;
          }
        } catch {
          failed += 1;
          row.locked = prev;
        } finally {
          done += 1;
          setBulkLockProgress({ locked, done, total: targetRows.length });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, targetRows.length) }, () => worker()));
    setBulkLockProgress(null);
    refresh();
    if (failed > 0) toast(`${t('sessions.lockFailed')}: ${failed}/${targetRows.length}`, { kind: 'error' });
  }, [refresh, rowsById, selected]);

  const addSelectedToMonitorRoom = useCallback((): void => {
    const ids = [...selected].filter(id => !!rowsById.get(id) && sessionSupports(rowsById.get(id), 'monitorRoom'));
    if (ids.length === 0) return;
    const result = addMonitorRoomSessionIds(ids);
    setMonitorRoomFeedback(t('sessions.monitorRoomAdded', { added: result.added, total: result.total }));
    window.setTimeout(() => setMonitorRoomFeedback(null), 1800);
  }, [rowsById, selected]);

  const runIdleCleanup = useCallback(async (hours: IdleCleanupHours): Promise<void> => {
    const nextHours = parseIdleCleanupHours(hours);
    if (nextHours === null) return;
    const groups = idleCleanupCandidatesFor(nextHours);
    const candidates = [...groups.idle, ...groups.dormant];
    if (candidates.length === 0) return;
    // 「全部」是一次性的极端档位，不参与下次开层的默认值记忆，回落为上一次的非 0 档。
    setIdleCleanupHours(prev => (nextHours === 0 ? prev : nextHours));
    setIdleCleanupBusy(true);
    setIdleCleanupStatus(t('sessions.idleCleanupRunning'));
    try {
      const r = await fetch('/api/sessions/cleanup-idle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ olderThanHours: nextHours, sessionIds: candidates.map(c => c.sessionId) }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status !== 401) toast(`${t('sessions.idleCleanupFailed')}: ${body?.error ?? r.status}`, { kind: 'error' });
        setIdleCleanupStatus('');
        return;
      }
      setSelected(prev => {
        const next = new Set(prev);
        for (const item of body?.results ?? []) {
          if (item?.ok && item?.sessionId) next.delete(String(item.sessionId));
        }
        return next;
      });
      setIdleCleanupStatus(t('sessions.idleCleanupDone', {
        closed: Number(body?.closed ?? 0),
        failed: Number(body?.failed ?? 0),
      }));
      const archiveErrors = (body?.results ?? []).filter((item: any) => item?.archiveError);
      if (archiveErrors.length) toast(t('sessions.codexArchiveFailed', { count: archiveErrors.length, detail: archiveErrors.map((item: any) => item.archiveError === 'codex_archive_target_unverified'
        ? t('sessions.codexArchiveTargetUnverified') : item.archiveError === 'codex_archive_target_invalid'
          ? t('sessions.codexArchiveTargetInvalid') : item.archiveError).join(', ') }), { kind: 'warning' });
      const idleResiduals = (body?.results ?? [])
        .filter((item: any) => item?.ok && item?.residual)
        .map((item: any) => describeCloseResidual(item.residual));
      if (idleResiduals.length > 0) {
        // "closed N, failed 0" would otherwise state that everything is gone,
        // while some rows left a residual (a remote session still running, or a
        // local host subtree not proven terminated) needing manual cleanup.
        // Kind-neutral: a batch can mix both, and each label already says which.
        toast(`⚠️ ${idleResiduals.length} session(s) closed locally but left a residual `
          + `requiring manual cleanup: ${idleResiduals.join(', ')}`, { kind: 'warning' });
      }
      refresh();
    } catch (e) {
      toast(`${t('sessions.idleCleanupFailed')}: ${e}`, { kind: 'error' });
      setIdleCleanupStatus('');
    } finally {
      setIdleCleanupBusy(false);
    }
  }, [idleCleanupCandidatesFor, refresh]);

  const setView = (nextRaw: string | undefined): void => {
    const next = normalizeSessionsViewMode(nextRaw) ?? 'kanban';
    if (next === viewMode) return;
    setViewMode(next);
    writeStoredSessionsViewMode(windowStorage(), next);
  };
  // 表格表头排序与筛选条排序下拉共用同一套 state 切换逻辑。
  const handleSort = useCallback((key: string) => {
    if (sortKey === key) setSortDir(dir => (dir === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir(['spawnedAt', 'lastMessageAt', 'spawnedAtLocal', 'lastActivityAtLocal'].includes(key) ? 'desc' : 'asc');
    }
  }, [sortKey]);
  const showDormantInTable = useCallback(() => {
    setFilters(prev => ({ ...prev, scope: SESSION_SCOPE_OPEN }));
    setViewMode('table');
    writeStoredSessionsViewMode(windowStorage(), 'table');
  }, []);
  const tableOnShowMore = useCallback(() => setTableLimit(limit => limit + TABLE_PAGE_SIZE), []);

  // 看板回调必须是稳定引用。以前这十个回调都是 <SessionsKanbanView> 上的内联箭头，
  // 于是每次页面渲染（含每条 SSE）都生成一整套新函数 → 看板内部 props/display 换新
  // 引用 → 每张卡片的 memo 全部失效。底层 helper 本身早就是 useCallback 了，这里只是
  // 把「取 store 里的会话再转调」那层薄包装也固定下来。
  const kanbanOnClose = useCallback((row: any, button?: HTMLButtonElement) => {
    const s = store.sessions.get(String(row.sessionId));
    if (s) void closeSession(s, button);
  }, [closeSession]);
  const kanbanOnDetails = useCallback((row: any) => setDrawerSessionId(String(row.sessionId)), []);
  const kanbanOnRename = useCallback((row: any, title: string) => {
    const s = store.sessions.get(String(row.sessionId));
    if (s) void persistRename(s, title);
  }, [persistRename]);
  const kanbanOnRestart = useCallback((row: any, button: HTMLButtonElement) => {
    const s = store.sessions.get(String(row.sessionId));
    if (s) void restartSession(s, button);
  }, [restartSession]);
  const kanbanOnToggleLock = useCallback((row: any, button: HTMLButtonElement) => {
    const s = store.sessions.get(String(row.sessionId));
    if (s) void setSessionLocked(s, !s.locked, button);
  }, [setSessionLocked]);
  const kanbanOnInterrupt = useCallback((row: any, button?: HTMLButtonElement) => {
    const s = store.sessions.get(String(row.sessionId));
    if (s) void interruptSession(s, button);
  }, [interruptSession]);
  const kanbanOnToggleSelect = useCallback((row: any) => setSelected(prev => {
    const id = String(row.sessionId);
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), []);
  // 表格的回调同样必须是稳定引用。它们过去都是 JSX 上的内联箭头，于是每次页面
  // 渲染（含每条 SSE session.update、以及「打开/关闭详情」这种只改抽屉状态的操作）
  // 都换一套新函数 → 视图 memo 全部失效 → 数千行整体重排。
  const listOnOpen = useCallback((row: any) => setDrawerSessionId(String(row.sessionId)), []);
  const listOnSelect = useCallback((id: string, checked: boolean) => setSelected(prev => {
    const next = new Set(prev);
    if (checked) next.add(id); else next.delete(id);
    return next;
  }), []);
  const tableOnSelectAll = useCallback((checked: boolean) => setSelected(prev => {
    const next = new Set(prev);
    for (const row of selectableRows) {
      if (checked) next.add(row.sessionId);
      else next.delete(row.sessionId);
    }
    return next;
  }), [selectableRows]);
  const tableOnResetColumns = useCallback(() => {
    setHiddenColumns(new Set());
    writeStoredHiddenTableColumns(windowStorage(), []);
  }, []);
  const tableOnToggleColumn = useCallback((colId: string) => {
    const willHide = !hiddenColumns.has(colId);
    const next = new Set(hiddenColumns);
    if (willHide) next.add(colId);
    else next.delete(colId);
    // 落盘放在 updater 外：updater 必须是纯函数（StrictMode 下会跑两次）。
    writeStoredHiddenTableColumns(windowStorage(), Array.from(next));
    setHiddenColumns(next);
    // 如果当前排序列被隐藏，回退到默认 lastMessageAt desc
    if (willHide && colId === sortKey) {
      setSortKey('lastMessageAt');
      setSortDir('desc');
    }
  }, [hiddenColumns, sortKey]);

  // 看板卡片只有一个「终端」入口，和详情抽屉的「接管终端」同一套判定：有操作权限
  // （已登录）且会话没关就开可操作终端，否则（公开只读的访客）退回只读终端。
  // 开关来自 dashboard 配置，值在一次会话内不变，但函数引用必须固定。
  const kanbanOnOpenTerminal = dashboardShellAllowsWebTerminal() ? takeoverSession : undefined;

  const wecomSelected = onlyWecom || filters.adopt === 'wecom' || providerOfBotKey(filters.bot) === 'wecom';
  const createBlocked = wecomSelected || !deploymentSupports('createSession', providerRoster);
  const monitorAvailable = !wecomSelected || rows.some(row => sessionSupports(row, 'monitorRoom'));
  const closeCreateSession = useCallback(() => {
    createRequestRef.current += 1;
    setCreateLoading(false);
    setCreateState(null);
  }, []);

  const openCreateSession = useCallback(async (): Promise<void> => {
    if (createBlocked) return;
    const requestId = createRequestRef.current + 1;
    createRequestRef.current = requestId;
    setCreateState({ bots: [], loading: true });
    setCreateLoading(true);
    try {
      const result = await fetchPickerBots();
      if (createRequestRef.current !== requestId) return;
      setCreateState(result.ok ? { bots: result.bots } : { bots: [], loadFailure: result.failure });
    } finally {
      if (createRequestRef.current === requestId) setCreateLoading(false);
    }
  }, [createBlocked]);

  useSessionCreateEntry(openCreateSession, createBlocked);

  return (
    <section className="page sessions-page">
      <div className="page-heading">
        <div className="sessions-heading-main">
          <p className="eyebrow">{t('nav.sessions')}</p>
          <h1>{t('sessions.title')}</h1>
          <div className="sessions-view-controls">
            <div className="segmented sessions-view-toggle" role="group" aria-label={t('sessions.viewMode')}>
              {([
                ['kanban', t('sessions.viewKanban')],
                ['table', t('sessions.viewTable')],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  data-view={value}
                  className={viewMode === value ? 'active' : undefined}
                  aria-pressed={viewMode === value}
                  onClick={() => setView(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="page-heading-actions sessions-page-actions">
          {dashboardShellAllowsWebTerminal() && monitorAvailable ? (
            <button type="button" id="monitor-room-open" className="monitor-room-open" onClick={() => { window.location.href = monitorRoomUrl(); }}>
              {t('sessions.monitorRoom')}
            </button>
          ) : null}
          {ui.authed && !createBlocked ? (
            <CreateActionButton
              className="page-primary-action create-session-btn"
              disabled={createLoading}
              onClick={() => void openCreateSession()}
            >
              {t('sessions.create.button')}
            </CreateActionButton>
          ) : null}
        </div>
      </div>

      <DocCommentFailures />

      {sessionLink && sessionLink.id === linkedSessionId ? (
        <div className="sessions-link-feedback">
          <span role="status">{t(`sessions.link.${sessionLink.state}`)}</span>{' '}
          {sessionLink.state !== 'loading' ? (
            <button type="button" onClick={() => setSessionLinkAttempt(attempt => attempt + 1)}>
              {t('sessions.link.retry')}
            </button>
          ) : null}
          <button type="button" onClick={dismissSessionLink}>{t('sessions.link.dismiss')}</button>
        </div>
      ) : null}

      <div className="session-runtime-stats" role="group" aria-label={t('sessions.filters.runtimeGroup')} aria-live="polite">
        {([
          ['logical', SESSION_SCOPE_OPEN],
          ['resident', SESSION_SCOPE_RESIDENT],
          ['dormant', 'dormant'],
        ] as const).map(([kind, scope]) => (
          <button
            key={kind}
            type="button"
            data-runtime-filter={kind}
            aria-pressed={effectiveScope === scope}
            title={t(`sessions.runtime.${kind}Hint`)}
            onClick={() => selectRuntimeScope(scope)}
          >
            <span className="session-runtime-check" aria-hidden="true">✓</span>
            <b>{runtimeCounts[kind]}</b>{t(`sessions.runtime.${kind}`)}
          </button>
        ))}
      </div>

      <SessionsFilters
        showIdleCleanup={!wecomSelected}
        showProviderSources={showProviderSources}
        botOptions={botOptions}
        chatOptions={chatOptions}
        filters={filters}
        viewMode={viewMode}
        setFilters={setFilters}
        idleCleanup={{
          busy: idleCleanupBusy,
          hours: idleCleanupHours,
          status: idleCleanupStatus,
          countForHours: (hours) => {
            const groups = idleCleanupCandidatesFor(hours);
            return { idle: groups.idle.length, dormant: groups.dormant.length };
          },
          onRun: runIdleCleanup,
        }}
      />
      {bootstrapped && closedCursor !== null ? (
        <div className="sessions-history-pagination" role="status">
          <span>{t(mayShowClosed && filters.q.trim() ? 'sessions.historySearchPartial' : 'sessions.historyPartial', { count: closedTotal })}</span>{' '}
          <button type="button" disabled={historyLoading} onClick={() => void loadMoreHistory()}>
            {t(historyLoading ? 'sessions.historyLoading' : 'sessions.historyLoadMore')}
          </button>
        </div>
      ) : null}
      {bootstrapped ? <p className="sessions-result-count" role="status">{t('sessions.runtime.matching', { count: rows.length })}</p> : null}
      <BulkBar
        // The close action operates on the closeable subset (runBulkClose
        // filters selectedRows by capability), so the button stays available
        // whenever at least one selected row can close — a preserved
        // out-of-batch selection that cannot close must not hide the action
        // and strand a retained failed row's retry (review 6160329546).
        canClose={selectedRows.some(row=>sessionSupports(row,'close'))}
        canLock={selectedRows.every(row=>sessionSupports(row,'lock'))}
        canMonitor={selectedRows.every(row=>sessionSupports(row,'monitorRoom'))}
        selectedCount={selected.size}
        lockDisabled={!selectedRows.some(row => !row.locked)}
        unlockDisabled={!selectedRows.some(row => !!row.locked)}
        closeProgress={bulkCloseProgress}
        lockProgress={bulkLockProgress}
        monitorRoomText={monitorRoomFeedback}
        onClear={() => setSelected(new Set())}
        onClose={() => void runBulkClose()}
        onAddToMonitorRoom={addSelectedToMonitorRoom}
        onLock={locked => void runBulkLock(locked)}
      />

      <div
        ref={viewStageRef}
        className="sessions-view-stage"
        data-view={viewMode}
      >
        {!bootstrapped ? <SessionsSkeleton /> : null}
        {bootstrapped && rows.length === 0 ? (
          <div className="sessions-filter-empty" role="status">
            <p>{t(filters.scope === 'dormant' ? 'sessions.runtime.dormantEmpty' : 'sessions.empty')}</p>
            {effectiveScope !== SESSION_SCOPE_OPEN ? (
              <button type="button" onClick={() => setFilters(prev => ({ ...prev, scope: SESSION_SCOPE_OPEN }))}>
                {t('sessions.runtime.showOpen')}
              </button>
            ) : null}
            {filters.status ? (
              <button type="button" onClick={() => setFilters(prev => ({ ...prev, status: '' }))}>
                {t('sessions.runtime.clearTaskStatus')}
              </button>
            ) : null}
            {filters.q || filters.status || filters.bot || filters.chat || filters.cli || filters.adopt ? (
              <button type="button" onClick={() => setFilters(prev => ({ ...clearSessionFilters(prev), q: '' }))}>
                {t('sessions.runtime.clearSearchFilters')}
              </button>
            ) : null}
          </div>
        ) : null}
        {bootstrapped && rows.length > 0 && viewMode === 'table' ? (
        <SessionsTable
          rows={rows}
          limit={tableLimit}
          onShowMore={tableOnShowMore}
          selected={selected}
          hidden={false}
          sortKey={sortKey}
          sortDir={sortDir}
          selectAllChecked={selectAllChecked}
          selectAllIndeterminate={selectAllIndeterminate}
          selectAllDisabled={selectableRows.length === 0}
          hiddenColumns={hiddenColumns}
          onToggleColumn={tableOnToggleColumn}
          onResetColumns={tableOnResetColumns}
          onOpen={listOnOpen}
          onSelect={listOnSelect}
          onSelectAll={tableOnSelectAll}
          onSort={handleSort}
        />
        ) : null}

        {bootstrapped && rows.length > 0 && viewMode === 'kanban' ? (
        <div
          id="sessions-kanban"
          ref={setKanbanHost}
          className="sessions-kanban"
        >
          <SessionsKanbanView
            host={kanbanHost}
            rows={kanbanRows}
            canRestartSession={canRestartSession}
            icons={KANBAN_ICONS}
            lockActionLabel={lockActionLabel}
            sessionStatusText={sessionStatusText}
            onClose={kanbanOnClose}
            onDetails={kanbanOnDetails}
            onHistory={openHistoryModal}
            onMoveRows={handleKanbanMoves}
            onOpenTerminal={kanbanOnOpenTerminal}
            onRename={kanbanOnRename}
            onRestart={kanbanOnRestart}
            onInterrupt={kanbanOnInterrupt}
            onToggleLock={kanbanOnToggleLock}
            onToggleSelect={kanbanOnToggleSelect}
            selectedSessionIds={selected}
            namesVersion={revision}
            titleMode={titleMode}
          />
        </div>
        ) : null}
      </div>
      {bootstrapped && viewMode === 'kanban' && dormantOffBoard > 0 ? (
        <p className="sessions-dormant-hint">
          {t('sessions.kanban.dormantOffBoard', { count: dormantOffBoard })}
          <button type="button" onClick={showDormantInTable}>
            {t('sessions.kanban.dormantShowInTable')}
          </button>
        </p>
      ) : null}

      <SessionDetailsDrawer
        row={drawerRow}
        onClose={closeDetails}
        locateSession={locateSession}
        openHistory={openHistoryModal}
        resumeSession={resumeSession}
        restartSession={restartSession}
        closeSession={closeSession}
        setSessionLocked={setSessionLocked}
        startSession={startSession}
        onTakeover={takeoverSession}
        onOpenTerminal={openTerminalModal}
        interruptSession={interruptSession}
        suspendSession={suspendSession}
        onQoderModeApplied={handleQoderModeApplied}
      />
      <TerminalModal state={termState} onClose={() => setTermState(null)} onRename={persistRename} />
      <HistoryModal
        state={historyWithNotes}
        userBridge={historyState && historyBridge?.sessionId === historyState.sessionId ? historyBridge.bridge : null}
        onReply={setHistoryReplyTarget}
        onReactionsChange={(messageId, reactions) => {
          if (historyState) updateHistoryReactions(historyState.sessionId, messageId, reactions);
        }}
        onRefreshHistory={historyState ? () => refreshHistoryModal(historyState.sessionId) : undefined}
        messageAction={id => {
          const { view, sending, request } = privateHistory;
          const turn = view?.turns.find(t => t.history && t.id === id);
          if (!view || !turn) return null;
          const target = (turn.target ? turn.target.mode === 'thread' : historyState?.scope === 'thread') ? '原话题' : '原群';
          if (turn.published) return <span className="fh-private-publish">{turn.publishedBy === 'agent' ? '已由助手代发到' : '已发到'}{target}</span>;
          if (!ui.hostTerminal) return null;
          return <button className="fh-private-publish" type="button"
            disabled={sending || view.busy || historyRow?.status === 'closed'} onClick={async () => {
              if (await request('publish-answer', { turnId: turn.id, revision: view.revision }) && assistantSession) {
                await refreshHistoryModal(assistantSession);
              }
            }}>发到{target}</button>;
        }}
        onClose={closeHistoryModal}
        onLoadMore={loadMoreSessionHistory}
        footer={historyState ? (<>
          {assistantNotes?.error && <div role="status">{assistantNotes.error}</div>}
          <UserBridgeComposer
            sessionId={historyState.sessionId}
            open={!!historyState}
            assistantEnabled={Boolean(assistantSession && historyRow?.status !== 'closed')}
            preferAssistant={isAssistantLink && Boolean(assistantSession && historyRow?.status !== 'closed')}
            assistantOwnerActions={ui.hostTerminal}
            assistantHistory={privateHistory}
            onNavigatePlugin={closeHistoryModal}
            onMessageSent={msg => appendHistoryOptimisticMessage(historyState.sessionId, msg)}
            onRefreshHistory={() => refreshHistoryModal(historyState.sessionId)}
            replyTo={historyReplyTarget}
            onReplyTargetChange={setHistoryReplyTarget}
            onBridgeChange={handleHistoryBridgeChange}
          />
        </>) : undefined}
      />
      {createDialogEl ? createPortal(
        <CreateSessionDialog
          dialog={createDialogEl}
          state={createState}
          onClose={closeCreateSession}
          onRetry={() => void openCreateSession()}
          onSuccess={body => setCreateState(prev => prev ? { ...prev, success: body } : prev)}
        />,
        createDialogEl,
      ) : null}
    </section>
  );
}

export function renderSessionsPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <SessionsPage />);
}
