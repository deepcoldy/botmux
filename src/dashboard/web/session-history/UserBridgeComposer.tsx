import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { controlCsrfHeaders } from '../control-csrf.js';
import {
  formatFileSize,
  userBridgeFeatureEnabled,
  type UserBridgeAttachment,
  type UserBridgeFeatures,
  type UserBridgeInfo,
  type UserBridgeReplyTarget,
} from './types.js';
import './UserBridgeComposer.css';

export type { UserBridgeAttachment, UserBridgeFeatures, UserBridgeInfo, UserBridgeReplyTarget } from './types.js';

export interface UserBridgeSessionContext {
  supported: boolean;
  platform: string;
  scope: 'thread' | 'chat';
  chatType?: 'group' | 'p2p';
  chatMode?: 'group' | 'topic' | 'p2p' | 'unknown';
  requireMention: boolean;
  botName?: string;
  canSend: boolean;
  reason?: string;
}

export interface UserBridgeStatusResponse {
  ok: boolean;
  available: boolean;
  bridges: UserBridgeInfo[];
  sessionContext?: UserBridgeSessionContext;
}

export interface UserBridgeOptimisticMessage {
  messageId: string;
  openMessageId?: string;
  senderId: string;
  senderType: 'user';
  senderName: string;
  senderAvatar?: string;
  msgType: 'text';
  content: string;
  parentId?: string;
  createTime: number;
  _optimistic: true;
  _optimisticAt: number;
}

export interface UserBridgeComposerProps {
  sessionId: string;
  open: boolean;
  platform?: string;
  onNavigatePlugin?: () => void;
  onMessageSent?: (message: UserBridgeOptimisticMessage) => void;
  onRefreshHistory?: () => Promise<void> | void;
  /** Bounded post-send history refresh delays in ms. */
  refreshDelaysMs?: readonly number[];
  replyTo?: UserBridgeReplyTarget | null;
  onReplyTargetChange?: (target: UserBridgeReplyTarget | null) => void;
  onBridgeChange?: (bridge: UserBridgeInfo | null) => void;
}

const DEFAULT_REFRESH_DELAYS_MS: readonly number[] = [1_200, 3_500, 7_000];
const OPTIMISTIC_RETENTION_MS = 30_000;
const MAX_COMPOSER_TEXT_LENGTH = 8_000;
const UNKNOWN_DELIVERY_ERROR_TEXT = '发送结果未知，消息可能已送达，请先刷新历史确认';

export function appendOptimisticHistoryMessage(
  messages: readonly any[],
  optimistic: UserBridgeOptimisticMessage,
): any[] {
  if (messages.some(m => m?.messageId === optimistic.messageId)) return [...messages];
  return [...messages, optimistic];
}

export function mergeOptimisticHistoryMessages(
  serverMessages: readonly any[],
  previousMessages: readonly any[],
  now = Date.now(),
): any[] {
  const serverIds = new Set<string>();
  for (const message of serverMessages) {
    if (typeof message?.messageId === 'string' && message.messageId) {
      serverIds.add(message.messageId);
    }
  }
  const pendingOptimistic = previousMessages.filter((message) => {
    if (!message?._optimistic) return false;
    const sentAt = typeof message._optimisticAt === 'number' ? message._optimisticAt : 0;
    if (now - sentAt > OPTIMISTIC_RETENTION_MS) return false;
    if (typeof message.messageId === 'string' && serverIds.has(message.messageId)) return false;
    if (typeof message.openMessageId === 'string' && serverIds.has(message.openMessageId)) return false;
    return true;
  });
  return pendingOptimistic.length > 0 ? [...serverMessages, ...pendingOptimistic] : [...serverMessages];
}

function makeClientRequestId(): string {
  return `ub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function targetScopeLabel(ctx: UserBridgeSessionContext | undefined): string {
  if (ctx?.chatType === 'p2p' || ctx?.chatMode === 'p2p') return '当前飞书私聊';
  if (ctx?.scope === 'chat') return '当前飞书群';
  return '当前飞书话题';
}

function shouldShowMentionToggle(ctx: UserBridgeSessionContext | undefined): boolean {
  if (!ctx) return false;
  if (ctx.chatType === 'p2p' || ctx.chatMode === 'p2p') return false;
  if (ctx.chatMode === 'topic') return false;
  return ctx.scope === 'chat' || ctx.requireMention;
}

function isTimeoutOutcome(status: number, body: Record<string, any>): boolean {
  return status === 504
    || body?.code === 'plugin_im_user_bridge_timeout'
    || body?.code === 'daemon_timeout';
}

interface PendingBridgeAttachment {
  id: string;
  file: File;
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  size: number;
  previewUrl?: string;
  width?: number;
  height?: number;
}

const DEFAULT_MAX_IMAGE_BYTES = 7 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENTS = 5;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function attachmentLimits(features: UserBridgeFeatures | undefined): {
  maxImageBytes: number;
  maxFileBytes: number;
  maxAttachments: number;
} {
  return {
    maxImageBytes: positiveLimit(features?.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES),
    maxFileBytes: positiveLimit(features?.maxFileBytes, DEFAULT_MAX_FILE_BYTES),
    maxAttachments: Math.floor(positiveLimit(features?.maxAttachments, DEFAULT_MAX_ATTACHMENTS)),
  };
}

async function fileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function UserBridgeComposer(props: UserBridgeComposerProps): React.JSX.Element | null {
  const platform = props.platform ?? 'lark';
  const refreshDelays = props.refreshDelaysMs ?? DEFAULT_REFRESH_DELAYS_MS;

  const [status, setStatus] = useState<UserBridgeStatusResponse | null>(null);
  const [selectedBridgeId, setSelectedBridgeId] = useState<string>('');
  const [mentionBot, setMentionBot] = useState<boolean>(false);
  const [text, setText] = useState<string>('');
  const [sending, setSending] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<PendingBridgeAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);

  const sendingRef = useRef(false);
  const sendEpochRef = useRef(0);
  const attachmentSeqRef = useRef(0);
  const attachmentsRef = useRef<PendingBridgeAttachment[]>([]);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const imagePickerRef = useRef<HTMLInputElement | null>(null);
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const pendingRequestRef = useRef<{
    sessionId: string;
    bridgePluginId: string;
    text: string;
    mentionBot: boolean;
    attachmentsKey: string;
    replyToMessageId?: string;
    clientRequestId: string;
  } | null>(null);
  const composingRef = useRef(false);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const onRefreshRef = useRef(props.onRefreshHistory);
  onRefreshRef.current = props.onRefreshHistory;

  const clearRefreshTimers = useCallback(() => {
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current.clear();
  }, []);

  const clearAttachments = useCallback(() => {
    for (const attachment of attachmentsRef.current) {
      if (attachment.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(attachment.previewUrl);
      }
    }
    attachmentsRef.current = [];
    setAttachments([]);
  }, []);

  useEffect(() => () => {
    for (const attachment of attachmentsRef.current) {
      if (attachment.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(attachment.previewUrl);
      }
    }
  }, []);

  useEffect(() => {
    if (props.replyTo) composerRef.current?.focus();
  }, [props.replyTo?.messageId]);

  useEffect(() => {
    sendEpochRef.current += 1;
    pendingRequestRef.current = null;
    clearRefreshTimers();
    setStatus(null);
    setErrorText(null);
    setAttachmentError(null);
    setDropActive(false);
    setText('');
    clearAttachments();
    setSending(false);
    sendingRef.current = false;

    if (!props.open || !props.sessionId) {
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    void (async () => {
      try {
        const query = `platform=${encodeURIComponent(platform)}&sessionId=${encodeURIComponent(props.sessionId)}`;
        const response = await fetch(`/api/im-user-bridge/status?${query}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (cancelled) return;
        if (!response.ok) {
          setStatus(null);
          return;
        }
        const body = await response.json().catch(() => null) as UserBridgeStatusResponse | null;
        if (cancelled || !body || body.ok !== true) {
          if (!cancelled) setStatus(null);
          return;
        }
        const bridges = Array.isArray(body.bridges) ? body.bridges : [];
        const readyBridges = bridges.filter(bridge => (
          bridge.ready
          && bridge.authenticated
          && (!Array.isArray(bridge.capabilities) || bridge.capabilities.includes('send'))
        ));
        setStatus({ ...body, bridges });
        setSelectedBridgeId(prev => (
          readyBridges.some(bridge => bridge.pluginId === prev)
            ? prev
            : (readyBridges[0]?.pluginId ?? '')
        ));
        setMentionBot(Boolean(body.sessionContext?.requireMention));
      } catch {
        if (!cancelled) setStatus(null);
      }
    })();

    return () => {
      cancelled = true;
      sendEpochRef.current += 1;
      controller.abort();
      clearRefreshTimers();
    };
  }, [props.open, props.sessionId, platform, clearRefreshTimers, clearAttachments]);

  const readyBridges = useMemo(
    () => (status?.bridges ?? []).filter(bridge => (
      bridge.ready
      && bridge.authenticated
      && (!Array.isArray(bridge.capabilities) || bridge.capabilities.includes('send'))
    )),
    [status],
  );

  const selectedBridge = useMemo(
    () => readyBridges.find(bridge => bridge.pluginId === selectedBridgeId) ?? readyBridges[0],
    [readyBridges, selectedBridgeId],
  );

  useEffect(() => {
    props.onBridgeChange?.(selectedBridge ?? null);
    return () => { props.onBridgeChange?.(null); };
  }, [selectedBridge, props.onBridgeChange]);

  const canImage = userBridgeFeatureEnabled(selectedBridge, 'image');
  const canFile = userBridgeFeatureEnabled(selectedBridge, 'file');
  const canUpload = canImage || canFile;
  const limits = attachmentLimits(selectedBridge?.features);

  useEffect(() => {
    clearAttachments();
    setAttachmentError(null);
  }, [selectedBridge?.pluginId, clearAttachments]);
  useEffect(() => {
    if (props.replyTo && selectedBridge && !userBridgeFeatureEnabled(selectedBridge, 'quote')) {
      props.onReplyTargetChange?.(null);
    }
  }, [selectedBridge, props.replyTo, props.onReplyTargetChange]);

  const sessionContext = status?.sessionContext;
  const showMentionToggle = shouldShowMentionToggle(sessionContext);

  const scheduleBoundedRefresh = useCallback((epoch: number) => {
    clearRefreshTimers();
    for (const delay of refreshDelays) {
      const timer = setTimeout(() => {
        timersRef.current.delete(timer);
        if (sendEpochRef.current !== epoch) return;
        void onRefreshRef.current?.();
      }, delay);
      timersRef.current.add(timer);
    }
  }, [clearRefreshTimers, refreshDelays]);

  const addAttachments = useCallback((files: readonly File[], expectedKind?: 'image' | 'file'): void => {
    if (files.length === 0 || sendingRef.current) return;
    const current = attachmentsRef.current;
    if (current.length + files.length > limits.maxAttachments) {
      setAttachmentError(`一次最多发送 ${limits.maxAttachments} 个附件`);
      return;
    }
    const totalBytes = current.reduce((sum, attachment) => sum + attachment.size, 0)
      + files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      setAttachmentError('附件总大小不能超过 25 MiB，请减少或压缩后重试');
      return;
    }
    // The dedicated pickers state their intent: the image picker only accepts
    // images, while the file picker sends everything as kind:"file" — the
    // protocol allows a file attachment to carry an image/* MIME, so a
    // file-only bridge can still receive a PNG chosen via 选文件. Drag/drop
    // and paste fall back to MIME-based classification.
    const classifyKind = (file: File): 'image' | 'file' => {
      if (expectedKind === 'image') return 'image';
      if (expectedKind === 'file') return 'file';
      return file.type.toLowerCase().startsWith('image/') ? 'image' : 'file';
    };
    for (const file of files) {
      const isImageMime = file.type.toLowerCase().startsWith('image/');
      if (expectedKind === 'image' && !isImageMime) {
        setAttachmentError(`“${file.name}”不是图片文件`);
        return;
      }
      const kind = classifyKind(file);
      if (kind === 'image' && !canImage) {
        setAttachmentError('当前桥接不支持发送图片');
        return;
      }
      if (kind === 'file' && !canFile) {
        setAttachmentError('当前桥接不支持发送文件');
        return;
      }
      const maxBytes = kind === 'image' ? limits.maxImageBytes : limits.maxFileBytes;
      if (file.size > maxBytes) {
        setAttachmentError(`${kind === 'image' ? '图片' : '文件'}“${file.name}”过大，最大支持 ${formatFileSize(maxBytes)}`);
        return;
      }
    }

    const additions = files.map<PendingBridgeAttachment>((file) => {
      const kind = classifyKind(file);
      let previewUrl: string | undefined;
      if (kind === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try { previewUrl = URL.createObjectURL(file); } catch { /* preview is optional */ }
      }
      attachmentSeqRef.current += 1;
      return {
        id: `uba_${Date.now().toString(36)}_${attachmentSeqRef.current}`,
        file,
        kind,
        name: file.name || (kind === 'image' ? '图片' : '文件'),
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        previewUrl,
      };
    });
    const next = [...current, ...additions];
    attachmentsRef.current = next;
    setAttachments(next);
    setAttachmentError(null);
    composerRef.current?.focus();
  }, [canFile, canImage, limits.maxAttachments, limits.maxFileBytes, limits.maxImageBytes]);

  const removeAttachment = useCallback((id: string): void => {
    const current = attachmentsRef.current;
    const removed = current.find(attachment => attachment.id === id);
    if (removed?.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(removed.previewUrl);
    }
    const next = current.filter(attachment => attachment.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
    setAttachmentError(null);
  }, []);

  const handleSend = useCallback(async () => {
    if (sendingRef.current || !selectedBridge) return;
    const trimmed = text.trim();
    const outgoingAttachments = attachmentsRef.current;
    if (!trimmed && outgoingAttachments.length === 0) return;

    const epoch = sendEpochRef.current;
    const replyToMessageId = props.replyTo?.messageId;
    const attachmentsKey = outgoingAttachments.map(attachment => attachment.id).join(',');
    sendingRef.current = true;
    setSending(true);
    setErrorText(null);
    setAttachmentError(null);

    const effectiveMention = showMentionToggle ? mentionBot : Boolean(sessionContext?.requireMention);
    const prevPending = pendingRequestRef.current;
    const clientRequestId = (
      prevPending
      && prevPending.sessionId === props.sessionId
      && prevPending.bridgePluginId === selectedBridge.pluginId
      && prevPending.text === trimmed
      && prevPending.mentionBot === effectiveMention
      && prevPending.attachmentsKey === attachmentsKey
      && prevPending.replyToMessageId === replyToMessageId
    )
      ? prevPending.clientRequestId
      : makeClientRequestId();
    pendingRequestRef.current = {
      sessionId: props.sessionId,
      bridgePluginId: selectedBridge.pluginId,
      text: trimmed,
      mentionBot: effectiveMention,
      attachmentsKey,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      clientRequestId,
    };

    try {
      let encodedAttachments: UserBridgeAttachment[];
      try {
        encodedAttachments = await Promise.all(outgoingAttachments.map(async attachment => ({
          kind: attachment.kind,
          name: attachment.name,
          mimeType: attachment.mimeType,
          dataBase64: await fileBase64(attachment.file),
          size: attachment.size,
          ...(attachment.width ? { width: attachment.width } : {}),
          ...(attachment.height ? { height: attachment.height } : {}),
        })));
      } catch {
        if (sendEpochRef.current === epoch) setAttachmentError('读取附件失败，请重新选择');
        return;
      }
      if (sendEpochRef.current !== epoch) return;
      const response = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/send-as-user`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...controlCsrfHeaders(),
        },
        body: JSON.stringify({
          text: trimmed,
          mentionBot: effectiveMention,
          bridgePluginId: selectedBridge.pluginId,
          clientRequestId,
          ...(encodedAttachments.length > 0 ? { attachments: encodedAttachments } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
        }),
      });
      if (sendEpochRef.current !== epoch) return;
      const body = await response.json().catch(() => ({})) as Record<string, any>;
      if (sendEpochRef.current !== epoch) return;
      if (!response.ok || body?.ok !== true) {
        if (isTimeoutOutcome(response.status, body)) {
          setErrorText(UNKNOWN_DELIVERY_ERROR_TEXT);
          void onRefreshRef.current?.();
          return;
        }
        const message = typeof body?.message === 'string' && body.message.trim()
          ? body.message.trim()
          : typeof body?.code === 'string' && body.code.trim()
            ? body.code.trim()
            : typeof body?.error === 'string' && body.error.trim()
              ? body.error.trim()
              : `发送失败（HTTP ${response.status}）`;
        setErrorText(message);
        return;
      }

      pendingRequestRef.current = null;
      setText('');
      clearAttachments();
      if (replyToMessageId) props.onReplyTargetChange?.(null);
      const sentAt = typeof body.sentAt === 'number' && Number.isFinite(body.sentAt)
        ? body.sentAt
        : Date.now();
      const attachmentSummary = outgoingAttachments
        .map(attachment => `[${attachment.kind === 'image' ? '图片' : '文件'}] ${attachment.name}`)
        .join('\n');
      const outgoingContent = [trimmed, attachmentSummary].filter(Boolean).join('\n');
      const displayContent = effectiveMention
        ? `@${sessionContext?.botName || 'Bot'} ${outgoingContent}`
        : outgoingContent;
      props.onMessageSent?.({
        messageId: typeof body.messageId === 'string' && body.messageId ? body.messageId : clientRequestId,
        ...(typeof body.openMessageId === 'string' && body.openMessageId ? { openMessageId: body.openMessageId } : {}),
        senderId: selectedBridge.user?.id || `bridge:${selectedBridge.pluginId}`,
        senderType: 'user',
        senderName: (typeof body.senderName === 'string' && body.senderName)
          || selectedBridge.user?.name
          || selectedBridge.displayName
          || selectedBridge.pluginId,
        ...(selectedBridge.user?.avatarUrl ? { senderAvatar: selectedBridge.user.avatarUrl } : {}),
        msgType: 'text',
        content: displayContent,
        ...(replyToMessageId ? { parentId: replyToMessageId } : {}),
        createTime: sentAt,
        _optimistic: true,
        _optimisticAt: Date.now(),
      });
      scheduleBoundedRefresh(epoch);
    } catch {
      if (sendEpochRef.current === epoch) {
        setErrorText(UNKNOWN_DELIVERY_ERROR_TEXT);
        void onRefreshRef.current?.();
      }
    } finally {
      if (sendEpochRef.current === epoch) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }, [
    clearAttachments,
    mentionBot,
    props.onMessageSent,
    props.onReplyTargetChange,
    props.replyTo?.messageId,
    props.sessionId,
    scheduleBoundedRefresh,
    selectedBridge,
    sessionContext?.botName,
    sessionContext?.requireMention,
    showMentionToggle,
    text,
  ]);

  if (!props.open || !props.sessionId) return null;
  if (!status || !status.available || status.bridges.length === 0) return null;
  if (sessionContext && sessionContext.supported === false) return null;

  if (readyBridges.length === 0) {
    const first = status.bridges[0];
    const pluginLabel = first.displayName || first.pluginId;
    const configHref = typeof first.dashboardRoute === 'string' && first.dashboardRoute.startsWith('#/plugins/')
      ? first.dashboardRoute
      : '#/plugins';
    return (
      <div className="user-bridge-notice" data-testid="user-bridge-notice">
        <span className="user-bridge-notice-text">
          用户身份桥接插件（{pluginLabel}）尚未完成配置或登录，暂无法以真人身份发送消息
        </span>
        <a
          className="user-bridge-config-link"
          href={configHref}
          onClick={() => props.onNavigatePlugin?.()}
        >
          前往插件配置
        </a>
      </div>
    );
  }

  const activeBridge = selectedBridge!;
  const identityName = activeBridge.user?.name || activeBridge.displayName || activeBridge.pluginId;
  const scopeLabel = targetScopeLabel(sessionContext);

  return (
    <div
      className={`user-bridge-composer${dropActive ? ' is-drop-active' : ''}`}
      data-testid="user-bridge-composer"
      onKeyDown={event => {
        if (event.key === 'Escape' && props.replyTo) {
          event.preventDefault();
          event.stopPropagation();
          props.onReplyTargetChange?.(null);
        }
      }}
      onDragOver={event => {
        if (!canUpload || sending) return;
        const types = event.dataTransfer?.types;
        if (types && !Array.from(types).includes('Files')) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={event => {
        if (!canUpload || sending) return;
        event.preventDefault();
        setDropActive(false);
        addAttachments(Array.from(event.dataTransfer?.files ?? []));
      }}
    >
      <div className="user-bridge-header">
        <span className="user-bridge-identity" data-testid="user-bridge-identity">
          {activeBridge.user?.avatarUrl ? (
            <img
              className="user-bridge-avatar"
              src={activeBridge.user.avatarUrl}
              alt=""
              decoding="async"
              referrerPolicy="no-referrer"
            />
          ) : null}
          <span>以真人身份 {identityName} 发送到{scopeLabel}</span>
        </span>
        <span className="user-bridge-controls">
          {readyBridges.length > 1 ? (
            <select
              className="user-bridge-select"
              aria-label="选择用户身份桥接插件"
              data-testid="user-bridge-select"
              value={activeBridge.pluginId}
              disabled={sending}
              onChange={event => setSelectedBridgeId(event.currentTarget.value)}
            >
              {readyBridges.map(bridge => (
                <option key={bridge.pluginId} value={bridge.pluginId}>
                  {bridge.user?.name ? `${bridge.user.name} (${bridge.displayName || bridge.pluginId})` : (bridge.displayName || bridge.pluginId)}
                </option>
              ))}
            </select>
          ) : null}
          {showMentionToggle ? (
            <label className="user-bridge-mention-toggle">
              <input
                type="checkbox"
                data-testid="user-bridge-mention-toggle"
                checked={mentionBot}
                disabled={sending}
                onChange={event => setMentionBot(event.currentTarget.checked)}
              />
              <span>@{sessionContext?.botName || 'Bot'}</span>
            </label>
          ) : null}
        </span>
      </div>
      {props.replyTo ? (
        <div className="user-bridge-reply" data-testid="user-bridge-reply">
          <span className="user-bridge-reply-label">回复 {props.replyTo.senderName}</span>
          <span className="user-bridge-reply-summary">{props.replyTo.summary}</span>
          <button
            type="button"
            className="user-bridge-reply-clear"
            aria-label="取消引用回复"
            disabled={sending}
            onClick={() => props.onReplyTargetChange?.(null)}
          >×</button>
        </div>
      ) : null}
      {errorText ? (
        <div className="user-bridge-error" role="alert" data-testid="user-bridge-error">
          {errorText}
        </div>
      ) : null}
      {attachmentError ? (
        <div className="user-bridge-error" role="alert" data-testid="user-bridge-attachment-error">
          {attachmentError}
        </div>
      ) : null}
      {attachments.length > 0 ? (
        <div className="user-bridge-attachments" role="group" aria-label="待发送附件">
          {attachments.map(attachment => (
            <div className="user-bridge-attachment" key={attachment.id} data-testid="user-bridge-attachment">
              {attachment.kind === 'image' ? (
                <img
                  className="user-bridge-attachment-thumb"
                  src={attachment.previewUrl}
                  alt={attachment.name}
                  onLoad={event => {
                    const width = event.currentTarget.naturalWidth;
                    const height = event.currentTarget.naturalHeight;
                    if (!width || !height || (attachment.width === width && attachment.height === height)) return;
                    const next = attachmentsRef.current.map(item => item.id === attachment.id ? { ...item, width, height } : item);
                    attachmentsRef.current = next;
                    setAttachments(next);
                  }}
                />
              ) : <span className="user-bridge-file-icon" aria-hidden="true">FILE</span>}
              <span className="user-bridge-attachment-info">
                <strong title={attachment.name}>{attachment.name}</strong>
                <small>{formatFileSize(attachment.size) || '0 B'}</small>
              </span>
              <button
                type="button"
                className="user-bridge-attachment-remove"
                aria-label={`移除附件 ${attachment.name}`}
                disabled={sending}
                onClick={() => removeAttachment(attachment.id)}
              >×</button>
            </div>
          ))}
        </div>
      ) : null}
      {canUpload ? (
        <div className="user-bridge-attachment-toolbar" role="group" aria-label="添加附件">
          <input
            ref={imagePickerRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            data-testid="user-bridge-image-picker"
            onChange={event => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              addAttachments(files, 'image');
            }}
          />
          <input
            ref={filePickerRef}
            type="file"
            multiple
            hidden
            data-testid="user-bridge-file-picker"
            onChange={event => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              addAttachments(files, 'file');
            }}
          />
          {canImage ? (
            <button type="button" className="user-bridge-attachment-btn" aria-label="选择图片" disabled={sending} onClick={() => imagePickerRef.current?.click()}>
              <span aria-hidden="true">🖼️</span><span>选图</span>
            </button>
          ) : null}
          {canFile ? (
            <button type="button" className="user-bridge-attachment-btn" aria-label="选择文件" disabled={sending} onClick={() => filePickerRef.current?.click()}>
              <span aria-hidden="true">📎</span><span>选文件</span>
            </button>
          ) : null}
          <span className="user-bridge-attachment-hint">可粘贴图片或拖拽附件</span>
        </div>
      ) : null}
      <div className="user-bridge-input-row">
        <textarea
          ref={composerRef}
          className="user-bridge-textarea"
          data-testid="user-bridge-input"
          rows={2}
          maxLength={MAX_COMPOSER_TEXT_LENGTH}
          placeholder={canUpload ? '输入消息，可粘贴图片或拖拽附件；Enter 发送' : '输入消息，Enter 发送，Shift+Enter 换行'}
          value={text}
          disabled={sending}
          onChange={event => setText(event.currentTarget.value)}
          onPaste={event => {
            if (!canImage || sending) return;
            const directFiles = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.toLowerCase().startsWith('image/'));
            const files = directFiles.length > 0 ? directFiles : Array.from(event.clipboardData?.items ?? []).flatMap(item => {
              if (item.kind !== 'file') return [];
              const file = item.getAsFile();
              return file && file.type.toLowerCase().startsWith('image/') ? [file] : [];
            });
            if (files.length > 0) {
              event.preventDefault();
              addAttachments(files, 'image');
            }
          }}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              const native = event.nativeEvent as { isComposing?: boolean; keyCode?: number } | undefined;
              if (composingRef.current || native?.isComposing || native?.keyCode === 229) {
                return;
              }
              event.preventDefault();
              void handleSend();
            }
          }}
        />
        <button
          type="button"
          className="user-bridge-send-btn"
          data-testid="user-bridge-send"
          disabled={sending || (!text.trim() && attachments.length === 0)}
          onClick={() => void handleSend()}
        >
          {sending ? '发送中…' : '发送'}
        </button>
      </div>
    </div>
  );
}
