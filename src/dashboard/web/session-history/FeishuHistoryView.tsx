import type React from 'react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { botAvatarHtml, t, ui } from '../ui.js';
import { useDashboardLocale } from '../react-hooks.js';
import { historySenderKey } from '../sessions.js';
import { FeishuCardRenderer } from './FeishuCardRenderer.js';
import { FeishuImageLightbox, type LightboxImage } from './FeishuMediaRenderer.js';
import { FeishuPostRenderer } from './FeishuPostRenderer.js';
import { FeishuQuoteBar } from './FeishuQuoteBar.js';
import { FeishuReactionBar } from './FeishuReactionBar.js';
import { buildNativeOwnerDraftSource, type NativeOwnerDraftSource } from './native-owner-draft.js';
import {
  formatShortTime,
  formatTimeDivider,
  historyMessageSummary,
  rawHtml,
  shouldInsertTimeDivider,
  userBridgeFeatureEnabled,
  type HistoryMessageItem,
  type HistoryReaction,
  type UserBridgeInfo,
  type UserBridgeReplyTarget,
} from './types.js';

interface MergeForwardOverlayState {
  messageId: string;
  title: string;
  loading: boolean;
  messages: HistoryMessageItem[];
  error?: string;
  unavailable?: boolean;
}

interface ForwardScrollPosition {
  top: number;
  anchor?: { key: string; offset: number };
}

function captureForwardScrollPosition(body: HTMLDivElement | null): ForwardScrollPosition {
  const top = body?.scrollTop ?? 0;
  if (!body) return { top };
  const bodyTop = body.getBoundingClientRect().top;
  const items = Array.from(body.querySelectorAll<HTMLElement>('[data-forward-anchor]'));
  const anchor = items.find(item => item.getBoundingClientRect().bottom > bodyTop + 1) ?? items.at(-1);
  const key = anchor?.dataset.forwardAnchor;
  return anchor && key
    ? { top, anchor: { key, offset: anchor.getBoundingClientRect().top - bodyTop } }
    : { top };
}

function applyForwardScrollPosition(body: HTMLDivElement, position: ForwardScrollPosition): void {
  const anchorKey = position.anchor?.key;
  const anchor = anchorKey
    ? Array.from(body.querySelectorAll<HTMLElement>('[data-forward-anchor]'))
      .find(item => item.dataset.forwardAnchor === anchorKey)
    : undefined;
  if (anchor && position.anchor) {
    const offset = anchor.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTop += offset - position.anchor.offset;
  } else {
    body.scrollTop = position.top;
  }
}

function resolveSenderDisplay(
  message: HistoryMessageItem,
  ownerOpenId?: string,
): { name: string; isHuman: boolean; isBot: boolean; isSelf: boolean; avatar?: string } {
  const isHuman = message.senderType === 'user';
  const isBot = message.senderType === 'app' || message.senderType === 'bot';
  const isSelf = Boolean(isHuman && ownerOpenId && message.senderId === ownerOpenId);
  const name = isHuman
    ? (message.senderName || (isSelf ? t('sessions.history.owner') : t('sessions.history.user')))
    : (message.senderName || String(message.senderId ?? '').slice(0, 16) || t(isBot ? 'sessions.history.bot' : 'sessions.history.system'));
  const avatar = message.senderAvatar || message.avatarUrl || undefined;
  return { name, isHuman, isBot, isSelf, avatar };
}

function isStandaloneMediaType(message: HistoryMessageItem): boolean {
  if (message.deleted) return false;
  if (message.msgType === 'sticker' || message.msgType === 'image' || message.msgType === 'file'
    || message.msgType === 'media' || message.msgType === 'audio' || message.msgType === 'merge_forward') {
    return true;
  }
  return false;
}

function MessageAvatar(props: {
  name: string;
  isHuman: boolean;
  avatar?: string;
  larkAppId?: string;
}): React.JSX.Element {
  if (props.isHuman) {
    if (props.avatar) {
      return (
        <img
          className="fh-avatar-img"
          src={props.avatar}
          alt=""
          decoding="async"
          referrerPolicy="no-referrer"
        />
      );
    }
    return (
      <span className="fh-avatar-user" aria-hidden="true">
        {String(props.name).slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <span
      className="fh-avatar-bot"
      dangerouslySetInnerHTML={rawHtml(botAvatarHtml({
        name: props.name,
        larkAppId: props.larkAppId,
        avatarUrl: props.avatar,
        size: 'sm',
      }))}
    />
  );
}

function MessageRow(props: {
  sessionId: string;
  message: HistoryMessageItem;
  scope?: 'chat' | 'thread';
  ownerOpenId?: string;
  groupStart: boolean;
  highlighted: boolean;
  quotedMessage?: HistoryMessageItem;
  onJumpToMessage?: (messageId: string) => void;
  onOpenLightbox: (img: LightboxImage) => void;
  onOpenMergeForward: (messageId: string, title?: string) => void;
  userBridge?: UserBridgeInfo | null;
  onReply?: (target: UserBridgeReplyTarget) => void;
  onUseAsOwnerDraft?: (draft: NativeOwnerDraftSource) => void;
  onReactionsChange?: (messageId: string, reactions: HistoryReaction[]) => void;
  onRefreshHistory?: () => Promise<void> | void;
}): React.JSX.Element {
  const m = props.message;
  const locale = useDashboardLocale();
  const sender = resolveSenderDisplay(m, props.ownerOpenId);
  const messageId = m.messageId ?? '';
  const openMessage = !m.deleted && m.msgType !== 'system' && messageId.startsWith('om_');
  const canReply = Boolean(
    openMessage
    && props.onReply
    && userBridgeFeatureEnabled(props.userBridge, 'quote'),
  );
  const ownerDraft = openMessage && props.onUseAsOwnerDraft
    ? buildNativeOwnerDraftSource(m, sender.name, locale)
    : null;
  const handleReactionsChange = props.onReactionsChange
    ? (reactions: HistoryReaction[]) => props.onReactionsChange?.(messageId, reactions)
    : undefined;
  const interactiveActions = openMessage && (
    canReply || Boolean(ownerDraft) || userBridgeFeatureEnabled(props.userBridge, 'react')
  ) ? (
    <div className="fh-msg-actions">
      <FeishuReactionBar
        reactions={m.reactions}
        reactionsComplete={m.reactionsComplete}
        sessionId={props.sessionId}
        messageId={messageId}
        bridge={props.userBridge}
        onReactionsChange={handleReactionsChange}
        onRefreshHistory={props.onRefreshHistory}
      />
      {ownerDraft ? (
        <button
          type="button"
          className="fh-reply-action fh-owner-draft-action"
          data-action="use-as-owner-draft"
          data-source-message-id={ownerDraft.messageId}
          aria-label={t('nativeOwnerSend.useAsDraftAria', { sender: ownerDraft.senderName })}
          onClick={() => props.onUseAsOwnerDraft?.(ownerDraft)}
        >
          {t('nativeOwnerSend.useAsDraft')}
        </button>
      ) : null}
      {canReply ? (
        <button
          type="button"
          className="fh-reply-action"
          aria-label={`引用回复 ${sender.name} 的消息`}
          onClick={() => props.onReply?.({
            messageId,
            senderName: sender.name,
            summary: historyMessageSummary(m),
          })}
        >
          引用回复
        </button>
      ) : null}
    </div>
  ) : null;

  if (m.deleted) {
    return (
      <div
        className="fh-system-row fh-recalled-row"
        data-message-id={messageId || undefined}
      >
        <span className="fh-system-pill">
          {sender.name} {t('sessions.history.recalled')}
        </span>
      </div>
    );
  }

  if (m.msgType === 'system') {
    return (
      <div
        className="fh-system-row"
        data-message-id={messageId || undefined}
      >
        <span className="fh-system-pill">{String(m.content ?? '').trim() || t('sessions.history.system')}</span>
        {interactiveActions}
      </div>
    );
  }

  const isCard = m.msgType === 'interactive' || Boolean(m.card);
  const standaloneMedia = !isCard && isStandaloneMediaType(m);
  const showQuote = Boolean(
    m.parentId && (props.scope === 'chat' || !m.rootId || m.parentId !== m.rootId),
  );
  const quotedMessage = showQuote ? props.quotedMessage : undefined;
  const fallbackContent = String(m.content ?? '').trim() || `[${m.msgType ?? 'message'}]`;
  const timeText = formatShortTime(m.createTime);

  const rowClasses = [
    'fh-msg',
    sender.isSelf ? 'fh-msg-self' : 'fh-msg-peer',
    props.groupStart ? 'is-group-start' : 'is-continuation',
    isCard ? 'is-card-msg' : '',
    props.highlighted ? 'is-highlighted' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={rowClasses} data-message-id={messageId || undefined}>
      {!sender.isSelf ? (
        props.groupStart ? (
          <MessageAvatar
            name={sender.name}
            isHuman={sender.isHuman}
            avatar={sender.avatar}
            larkAppId={m.senderBotAppId}
          />
        ) : <span className="fh-avatar-spacer" aria-hidden="true" />
      ) : null}

      <div className="fh-msg-main">
        {props.groupStart ? (
          <div className="fh-msg-meta">
            <span className="fh-msg-sender">{sender.name}</span>
            {sender.isBot ? <span className="fh-bot-badge">{t('sessions.history.botBadge')}</span> : null}
            {timeText ? <time className="fh-msg-time">{timeText}</time> : null}
          </div>
        ) : null}

        {showQuote && m.parentId ? (
          <FeishuQuoteBar
            parentId={m.parentId}
            quotedMessage={quotedMessage}
            ownerOpenId={props.ownerOpenId}
            onJump={props.onJumpToMessage}
          />
        ) : null}

        {isCard ? (
          <FeishuCardRenderer
            sessionId={props.sessionId}
            messageId={messageId}
            card={m.card}
            fallbackText={fallbackContent}
            mentions={m.mentions}
            onOpenLightbox={props.onOpenLightbox}
          />
        ) : standaloneMedia ? (
          <div className={`fh-media-shell${m.msgType === 'sticker' ? ' is-sticker' : ''}`}>
            <FeishuPostRenderer
              sessionId={props.sessionId}
              messageId={messageId}
              parts={m.parts}
              fallbackContent={fallbackContent}
              mentions={m.mentions}
              onOpenLightbox={props.onOpenLightbox}
              onOpenMergeForward={props.onOpenMergeForward}
            />
          </div>
        ) : (
          <div className={`fh-bubble${sender.isSelf ? ' fh-bubble-self' : ' fh-bubble-peer'}`}>
            <FeishuPostRenderer
              sessionId={props.sessionId}
              messageId={messageId}
              parts={m.parts}
              fallbackContent={fallbackContent}
              mentions={m.mentions}
              onOpenLightbox={props.onOpenLightbox}
              onOpenMergeForward={props.onOpenMergeForward}
            />
          </div>
        )}

        {m.updated ? (
          <div className="fh-msg-status">
            <span className="fh-edited-badge">{t('sessions.history.edited')}</span>
          </div>
        ) : null}

        {interactiveActions ?? <FeishuReactionBar reactions={m.reactions} />}
      </div>

      {sender.isSelf ? (
        props.groupStart ? (
          <MessageAvatar
            name={sender.name}
            isHuman={sender.isHuman}
            avatar={sender.avatar}
          />
        ) : <span className="fh-avatar-spacer" aria-hidden="true" />
      ) : null}
    </div>
  );
}

const MemoMessageRow = memo(MessageRow);

function ForwardedMessageTree(props: {
  sessionId: string;
  messages: readonly HistoryMessageItem[];
  onOpenLightbox: (img: LightboxImage) => void;
  onOpenMergeForward: (messageId: string, title?: string) => void;
  depth?: number;
  path?: string;
}): React.JSX.Element {
  const depth = props.depth ?? 0;
  const path = props.path ?? 'root';
  return (
    <div className={`fh-forward-list${depth > 0 ? ' is-nested' : ''}`}>
      {props.messages.map((msg, idx) => {
        const sender = resolveSenderDisplay(msg);
        const msgId = msg.messageId ?? `fwd-${depth}-${idx}`;
        const itemPath = `${path}.${idx}`;
        const isCard = msg.msgType === 'interactive' || Boolean(msg.card);
        const fallback = String(msg.content ?? '').trim() || `[${msg.msgType ?? 'message'}]`;
        return (
          <div key={msgId} className="fh-forward-item" data-forward-anchor={itemPath}>
            <MessageAvatar
              name={sender.name}
              isHuman={sender.isHuman}
              avatar={sender.avatar}
              larkAppId={msg.senderBotAppId}
            />
            <div className="fh-forward-item-main">
              <div className="fh-msg-meta">
                <span className="fh-msg-sender">{sender.name}</span>
                {sender.isBot ? <span className="fh-bot-badge">{t('sessions.history.botBadge')}</span> : null}
                {msg.createTime ? <time className="fh-msg-time">{formatShortTime(msg.createTime)}</time> : null}
              </div>
              {msg.children && msg.children.length > 0 ? (
                <div className="fh-forward-nested-box">
                  <div className="fh-forward-nested-title">{t('sessions.history.mergeForwardTitle')}</div>
                  <ForwardedMessageTree
                    sessionId={props.sessionId}
                    messages={msg.children}
                    onOpenLightbox={props.onOpenLightbox}
                    onOpenMergeForward={props.onOpenMergeForward}
                    depth={depth + 1}
                    path={itemPath}
                  />
                </div>
              ) : isCard ? (
                <FeishuCardRenderer
                  sessionId={props.sessionId}
                  messageId={msg.messageId ?? ''}
                  card={msg.card}
                  fallbackText={fallback}
                  mentions={msg.mentions}
                  onOpenLightbox={props.onOpenLightbox}
                />
              ) : (
                <div className="fh-forward-body">
                  <FeishuPostRenderer
                    sessionId={props.sessionId}
                    messageId={msg.messageId ?? ''}
                    parts={msg.parts}
                    fallbackContent={fallback}
                    mentions={msg.mentions}
                    onOpenLightbox={props.onOpenLightbox}
                    onOpenMergeForward={props.onOpenMergeForward}
                  />
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface FeishuHistoryViewProps {
  messageAction?: (messageId?: string) => React.ReactNode;
  sessionId: string;
  messages: readonly HistoryMessageItem[];
  ownerOpenId?: string;
  scope?: 'chat' | 'thread';
  hasMore?: boolean;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
  onLoadMore?: () => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  /** Prevents a hidden/zero-height first paint from auto-loading an older page. */
  initialPinCompleteRef?: React.RefObject<boolean>;
  /** Bumps when the initial bottom pin completes; triggers a re-check so a short
   *  page that never scrolls after pin still auto-loads older messages. */
  initialPinVersion?: number;
  userBridge?: UserBridgeInfo | null;
  onReply?: (target: UserBridgeReplyTarget) => void;
  onUseAsOwnerDraft?: (draft: NativeOwnerDraftSource) => void;
  onReactionsChange?: (messageId: string, reactions: HistoryReaction[]) => void;
  onRefreshHistory?: () => Promise<void> | void;
}

export function FeishuHistoryView(props: FeishuHistoryViewProps): React.JSX.Element {
  return <SessionHistoryContent key={props.sessionId} {...props} />;
}

function SessionHistoryContent(props: FeishuHistoryViewProps): React.JSX.Element {
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [mergeForward, setMergeForward] = useState<MergeForwardOverlayState | null>(null);
  const [parents, setParents] = useState<Array<{ view: MergeForwardOverlayState; scroll: ForwardScrollPosition }>>([]);
  const drawerBody = useRef<HTMLDivElement>(null);
  const restoreScroll = useRef<ForwardScrollPosition | null>(null);
  const mergeCacheRef = useRef<Map<string, HistoryMessageItem[]>>(new Map());
  const latestReads = useRef(new Map<string, MergeForwardOverlayState>());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const prependAnchorRef = useRef<{ scrollHeight: number; count: number } | null>(null);
  const autoLoadPendingRef = useRef(false);
  const autoLoadFailedRef = useRef(false);

  const requestLoadMore = useCallback(() => {
    if (!props.onLoadMore || props.loadingMore || autoLoadPendingRef.current) return;
    const body = props.scrollContainerRef?.current;
    if (body) prependAnchorRef.current = { scrollHeight: body.scrollHeight, count: props.messages.length };
    autoLoadPendingRef.current = true;
    props.onLoadMore();
  }, [props.loadingMore, props.messages.length, props.onLoadMore, props.scrollContainerRef]);

  // Restore by content-height delta only after the older page has committed.
  // This runs for both the explicit button and scroll-triggered loads.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (!anchor || props.loadingMore) return;
    prependAnchorRef.current = null;
    const body = props.scrollContainerRef?.current;
    if (body && props.messages.length > anchor.count) {
      body.scrollTop += body.scrollHeight - anchor.scrollHeight;
    }
  }, [props.messages, props.loadingMore, props.scrollContainerRef]);

  useEffect(() => {
    if (props.loadingMore) return;
    autoLoadPendingRef.current = false;
    if (props.loadMoreFailed) autoLoadFailedRef.current = true;
  }, [props.loadingMore, props.loadMoreFailed, props.messages]);

  const maybeAutoLoadMore = useCallback(() => {
    const body = props.scrollContainerRef?.current;
    if (!body) return;
    if (body.scrollTop > 160 || !props.hasMore || props.loadingMore
      || props.initialPinCompleteRef?.current === false
      || props.loadMoreFailed || autoLoadFailedRef.current || autoLoadPendingRef.current) return;
    requestLoadMore();
  }, [
    props.hasMore,
    props.loadingMore,
    props.loadMoreFailed,
    props.initialPinCompleteRef,
    props.scrollContainerRef,
    requestLoadMore,
  ]);

  useEffect(() => {
    const body = props.scrollContainerRef?.current;
    if (!body || !props.onLoadMore) return undefined;
    let frame: number | null = null;
    const check = () => {
      frame = null;
      maybeAutoLoadMore();
    };
    const onScroll = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(check);
    };
    body.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      body.removeEventListener('scroll', onScroll);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [props.onLoadMore, props.scrollContainerRef, maybeAutoLoadMore]);

  // The initial pin flips a ref (no render) and a short page may never emit a
  // scroll event afterwards. Re-run the near-top check when the reactive pin
  // version advances, on the next frame so the pin's scroll position is applied.
  useEffect(() => {
    if (!props.onLoadMore) return undefined;
    const frame = window.requestAnimationFrame(() => maybeAutoLoadMore());
    return () => window.cancelAnimationFrame(frame);
  }, [props.initialPinVersion, props.onLoadMore, maybeAutoLoadMore]);

  const handleManualLoadMore = useCallback(() => {
    autoLoadFailedRef.current = false;
    autoLoadPendingRef.current = false;
    requestLoadMore();
  }, [requestLoadMore]);

  useLayoutEffect(() => {
    const position = restoreScroll.current;
    restoreScroll.current = null;
    const body = drawerBody.current;
    if (!position || !body) return;

    let disposed = false;
    let frame: number | null = null;
    let observer: ResizeObserver | null = null;
    const previousOverflowAnchor = body.style.overflowAnchor;
    body.style.overflowAnchor = 'none';
    const restore = () => {
      if (!disposed) applyForwardScrollPosition(body, position);
    };
    const scheduleRestore = () => {
      if (disposed || frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        restore();
      });
    };
    const onContentLayout = () => {
      restore();
      scheduleRestore();
    };
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      body.style.overflowAnchor = previousOverflowAnchor;
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      body.removeEventListener('load', onContentLayout, true);
      body.removeEventListener('error', onContentLayout, true);
      body.removeEventListener('wheel', cleanup);
      body.removeEventListener('touchmove', cleanup);
      body.removeEventListener('pointerdown', cleanup);
      body.removeEventListener('keydown', cleanup);
    };

    restore();
    scheduleRestore();
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(onContentLayout);
      const content = body.querySelector('.fh-forward-list') ?? body.firstElementChild;
      if (content) observer.observe(content);
    }
    // Media can settle after the first layout. Keep restoring the stable item
    // anchor until the reader intentionally interacts or navigation cleans up.
    body.addEventListener('load', onContentLayout, true);
    body.addEventListener('error', onContentLayout, true);
    body.addEventListener('wheel', cleanup, { passive: true });
    body.addEventListener('touchmove', cleanup, { passive: true });
    body.addEventListener('pointerdown', cleanup, { passive: true });
    body.addEventListener('keydown', cleanup);
    return cleanup;
  }, [mergeForward?.messageId]);

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
  }, []);

  useEffect(() => {
    if (!mergeForward) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !lightbox) {
        event.preventDefault();
        event.stopPropagation();
        setMergeForward(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [mergeForward, lightbox]);

  const messageById = useMemo(() => {
    const map = new Map<string, HistoryMessageItem>();
    for (const m of props.messages) {
      if (m.messageId) map.set(m.messageId, m);
    }
    return map;
  }, [props.messages]);

  const handleJumpToMessage = useCallback((targetId: string) => {
    const root = props.scrollContainerRef?.current ?? listRef.current;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(targetId)
      : targetId.replace(/["\\]/g, '\\$&');
    const target = root?.querySelector?.(`[data-message-id="${escaped}"]`) as HTMLElement | null;
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    setHighlightedId(targetId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedId(null), 1600);
  }, [props.scrollContainerRef]);

  const handleOpenMergeForward = useCallback((messageId: string, title?: string) => {
    const label = title || t('sessions.history.mergeForwardTitle');
    const cached = mergeCacheRef.current.get(messageId);
    if (cached) {
      setMergeForward({ messageId, title: label, loading: false, messages: cached });
      return;
    }
    const pending = { messageId, title: label, loading: true, messages: [] };
    latestReads.current.set(messageId, pending);
    setMergeForward(pending);
    void (async () => {
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(props.sessionId)}/history/${encodeURIComponent(messageId)}/merge-forward`,
        );
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body?.ok === false) {
          setMergeForward(prev => prev === pending
            ? { messageId, title: label, loading: false, messages: [], error: String(body?.error ?? res.status), unavailable: res.status === 404 && body?.error === 'message_not_found' }
            : prev);
          return;
        }
        const items = Array.isArray(body?.messages) ? body.messages as HistoryMessageItem[] : [];
        if (latestReads.current.get(messageId) === pending) mergeCacheRef.current.set(messageId, items);
        setMergeForward(prev => prev === pending
          ? { messageId, title: label, loading: false, messages: items }
          : prev);
      } catch (err) {
        setMergeForward(prev => prev === pending
          ? { messageId, title: label, loading: false, messages: [], error: String(err) }
          : prev);
      } finally {
        if (latestReads.current.get(messageId) === pending) latestReads.current.delete(messageId);
      }
    })();
  }, [props.sessionId]);

  const handleOpenTopLevelMergeForward = useCallback((messageId: string, title?: string) => {
    setParents([]);
    handleOpenMergeForward(messageId, title);
  }, [handleOpenMergeForward]);

  const locale = ui.locale;

  return (
    <div className="fh-view" ref={listRef}>
      {props.hasMore && props.onLoadMore ? (
        <div className="fh-load-more-bar">
          <button
            type="button"
            className="fh-load-more-btn"
            disabled={props.loadingMore}
            onClick={handleManualLoadMore}
          >
            {props.loadingMore ? t('sessions.history.loadingEarlier') : t('sessions.history.loadEarlier')}
          </button>
        </div>
      ) : null}

      <div className="fh-list">
        {props.messages.map((message, index, list) => {
          const prev = index > 0 ? list[index - 1] : undefined;
          const showDivider = shouldInsertTimeDivider(prev, message);
          const prevNonGroupable = Boolean(prev?.deleted || prev?.msgType === 'system');
          const currNonGroupable = Boolean(message.deleted || message.msgType === 'system');
          const groupStart = index === 0
            || showDivider
            || prevNonGroupable
            || currNonGroupable
            || historySenderKey(prev) !== historySenderKey(message);

          return (
            <div key={message.messageId ?? `m-${index}`} className="fh-item-slot">
              {showDivider && message.createTime ? (
                <div className="fh-time-divider">
                  <span>{formatTimeDivider(message.createTime, locale)}</span>
                </div>
              ) : null}
              <MemoMessageRow
                sessionId={props.sessionId}
                message={message}
                scope={props.scope}
                ownerOpenId={props.ownerOpenId}
                groupStart={groupStart}
                highlighted={Boolean(message.messageId && highlightedId === message.messageId)}
                quotedMessage={message.parentId ? messageById.get(message.parentId) : undefined}
                onJumpToMessage={handleJumpToMessage}
                onOpenLightbox={setLightbox}
                onOpenMergeForward={handleOpenTopLevelMergeForward}
                userBridge={props.userBridge}
                onReply={props.onReply}
                onUseAsOwnerDraft={props.onUseAsOwnerDraft}
                onReactionsChange={props.onReactionsChange}
                onRefreshHistory={props.onRefreshHistory}
              />
              {props.messageAction?.(message.messageId)}
            </div>
          );
        })}
      </div>

      {mergeForward ? (
        <div
          className="fh-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={mergeForward.title}
          onClick={e => { if (e.target === e.currentTarget) setMergeForward(null); }}
        >
          <div className="fh-drawer-panel">
            <div className="fh-drawer-head">
              {parents.length > 0 && (
                <button type="button" className="fh-drawer-back" onClick={() => {
                  const parent = parents[parents.length - 1]!;
                  restoreScroll.current = parent.scroll;
                  setParents(parents.slice(0, -1));
                  setMergeForward(parent.view);
                }}>{t('sessions.history.mergeForwardBack')}</button>
              )}
              <strong className="fh-drawer-title">{mergeForward.title}</strong>
              <button
                type="button"
                className="fh-drawer-close"
                aria-label={t('sessions.dismiss')}
                onClick={() => setMergeForward(null)}
              >
                ×
              </button>
            </div>
            <div className="fh-drawer-body" ref={drawerBody}>
              {mergeForward.loading ? (
                <div className="fh-drawer-status">{t('sessions.history.mergeForwardLoading')}</div>
              ) : mergeForward.error ? (
                <div className="fh-drawer-status is-error">
                  {parents.length > 0 && mergeForward.unavailable
                    ? t('sessions.history.mergeForwardNestedUnavailable')
                    : `${t('sessions.history.mergeForwardFail')}: ${mergeForward.error}`}
                  <button type="button" className="fh-drawer-retry"
                    onClick={() => handleOpenMergeForward(mergeForward.messageId, mergeForward.title)}>
                    {t('sessions.history.mergeForwardRetry')}
                  </button>
                </div>
              ) : mergeForward.messages.length === 0 ? (
                <div className="fh-drawer-status">{t('sessions.history.mergeForwardEmpty')}</div>
              ) : (
                <ForwardedMessageTree
                  sessionId={props.sessionId}
                  messages={mergeForward.messages}
                  onOpenLightbox={setLightbox}
                  onOpenMergeForward={(id, title) => {
                    if (id === mergeForward.messageId) return;
                    const prior = parents.findIndex(parent => parent.view.messageId === id);
                    const scroll = captureForwardScrollPosition(drawerBody.current);
                    setParents(prior < 0 ? [...parents, { view: mergeForward, scroll }] : parents.slice(0, prior));
                    handleOpenMergeForward(id, title);
                  }}
                />
              )}
            </div>
          </div>
        </div>
      ) : null}

      <FeishuImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}
