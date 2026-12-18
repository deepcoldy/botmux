import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { controlCsrfHeaders } from '../control-csrf.js';
import {
  formatFileSize,
  userBridgeFeatureEnabled,
  type UserBridgeAttachment,
  type UserBridgeEditorType,
  type UserBridgeEmoji,
  type UserBridgeEmojiDescriptor,
  type UserBridgeEmojiGroup,
  type UserBridgeFeatures,
  type UserBridgeInfo,
  type UserBridgeMember,
  type UserBridgeMention,
  type UserBridgeReplyTarget,
} from './types.js';
import {
  applyComposerFormat,
  captureComposerSelection,
  deleteAdjacentComposerToken,
  insertComposerText,
  insertEmojiAtCursor,
  insertInlineImageAnchor,
  insertMentionAtCursor,
  mentionTriggerAtCursor,
  readComposerDocument,
  removeInlineImageAnchor,
  type ComposerDocument,
  type ComposerFormat,
} from './composer-document.js';
import { ComposerIcon } from './ComposerIcons.js';
import {
  EmojiPanel,
  FormatToolbar,
  LinkPopover,
  MentionPanel,
  type EmojiPanelItem,
} from './UserBridgePanels.js';
import {
  AssistantComposer,
  AssistantEditor,
  AssistantQueueStrip,
  useAssistantDraft,
  type AssistantHistory,
} from './AssistantComposer.js';
import './UserBridgeComposer.css';

export type {
  UserBridgeAttachment,
  UserBridgeFeatures,
  UserBridgeInfo,
  UserBridgeReplyTarget,
} from './types.js';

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
  /** Enables the in-shell private assistant mode when the session supports it. */
  assistantHistory?: AssistantHistory;
  assistantEnabled?: boolean;
  preferAssistant?: boolean;
  assistantOwnerActions?: boolean;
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

/**
 * RFC-4122 UUIDv4 for inline image anchors. The upstream Open Lark
 * ComposedImageSchema.id and the inline placeholder grammar
 * (U+FFFC + 36 lowercase hex/hyphen chars + U+FFFC) strictly require a UUID;
 * the previous `img_<ts>_<seq>_<rand>` shape was rejected by the upstream
 * Zod validation with HTTP 400 on real cross-repo integration. Prefer the
 * platform CSPRNG; fall back to getRandomValues (available in non-secure HTTP
 * Dashboard origins where crypto.randomUUID is absent) and finally Math.random.
 */
export function makeInlineId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

function targetScopeLabel(ctx: UserBridgeSessionContext | undefined): string {
  if (ctx?.chatType === 'p2p' || ctx?.chatMode === 'p2p') return '当前私聊';
  if (ctx?.scope === 'chat') return '当前群';
  return '当前话题';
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
  inlineId?: string;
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

const FALLBACK_EMOJIS: EmojiPanelItem[] = [
  { key: 'fallback-smile', label: '微笑', glyph: '😊' },
  { key: 'fallback-laugh', label: '大笑', glyph: '😄' },
  { key: 'fallback-joy', label: '笑哭', glyph: '😂' },
  { key: 'fallback-wink', label: '眨眼', glyph: '😉' },
  { key: 'fallback-thinking', label: '思考', glyph: '🤔' },
  { key: 'fallback-thumbsup', label: '点赞', glyph: '👍' },
  { key: 'fallback-clap', label: '鼓掌', glyph: '👏' },
  { key: 'fallback-heart', label: '爱心', glyph: '❤️' },
  { key: 'fallback-party', label: '庆祝', glyph: '🎉' },
  { key: 'fallback-fire', label: '火', glyph: '🔥' },
  { key: 'fallback-rocket', label: '火箭', glyph: '🚀' },
  { key: 'fallback-eyes', label: '在看', glyph: '👀' },
  { key: 'fallback-cry', label: '哭', glyph: '😢' },
  { key: 'fallback-sob', label: '大哭', glyph: '😭' },
  { key: 'fallback-surprised', label: '惊讶', glyph: '😮' },
  { key: 'fallback-angry', label: '生气', glyph: '😠' },
  { key: 'fallback-thanks', label: '感谢', glyph: '🙏' },
  { key: 'fallback-muscle', label: '加油', glyph: '💪' },
  { key: 'fallback-coffee', label: '咖啡', glyph: '☕' },
  { key: 'fallback-rose', label: '玫瑰', glyph: '🌹' },
  { key: 'fallback-check', label: '完成', glyph: '✅' },
  { key: 'fallback-cross', label: '错误', glyph: '❌' },
  { key: 'fallback-star', label: '星星', glyph: '⭐' },
  { key: 'fallback-hundred', label: '满分', glyph: '💯' },
];

type ActivePanel = 'mention' | 'emoji' | 'link' | null;
type ComposerMode = 'bridge' | 'assistant';

function emptyDocument(text: string, legacyEmojis: UserBridgeEmoji[] = []): ComposerDocument {
  return {
    text,
    mentions: [],
    emojis: legacyEmojis.filter((emoji, index, all) => (
      text.includes(`[${emoji.label}]`)
      && all.findIndex(candidate => candidate.key === emoji.key && candidate.label === emoji.label) === index
    )),
    inlineImageIds: [],
    hasFormatting: false,
  };
}

export function UserBridgeComposer(props: UserBridgeComposerProps): React.JSX.Element | null {
  const platform = props.platform ?? 'lark';
  const refreshDelays = props.refreshDelaysMs ?? DEFAULT_REFRESH_DELAYS_MS;
  const assistantEnabled = Boolean(props.assistantEnabled && props.assistantHistory);

  const [status, setStatus] = useState<UserBridgeStatusResponse | null>(null);
  const [selectedBridgeId, setSelectedBridgeId] = useState<string>('');
  const [mentionBot, setMentionBot] = useState<boolean>(false);
  const [text, setText] = useState<string>('');
  const [legacyEmojis, setLegacyEmojis] = useState<UserBridgeEmoji[]>([]);
  const [sending, setSending] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<PendingBridgeAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [mode, setMode] = useState<ComposerMode>(props.preferAssistant && assistantEnabled ? 'assistant' : 'bridge');
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [formatOpen, setFormatOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [title, setTitle] = useState('');
  const [linkHref, setLinkHref] = useState('');

  const [mentionQuery, setMentionQuery] = useState('');
  const [members, setMembers] = useState<UserBridgeMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [supportsMentionAll, setSupportsMentionAll] = useState(false);
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);

  const [emojiQuery, setEmojiQuery] = useState('');
  const [emojiItems, setEmojiItems] = useState<EmojiPanelItem[]>(FALLBACK_EMOJIS);
  const [emojiGroups, setEmojiGroups] = useState<UserBridgeEmojiGroup[]>([]);
  const [activeEmojiGroup, setActiveEmojiGroup] = useState('all');
  const [emojiLoading, setEmojiLoading] = useState(false);
  const [nativeEmojiLoaded, setNativeEmojiLoaded] = useState(false);

  // Shared private-assistant draft so the fallback composer shown while the
  // bridge status loads and the shell's embedded editor are the same state.
  const assistantDraft = useAssistantDraft();

  const sendingRef = useRef(false);
  const sendEpochRef = useRef(0);
  const attachmentSeqRef = useRef(0);
  const attachmentsRef = useRef<PendingBridgeAttachment[]>([]);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const richEditorRef = useRef<HTMLDivElement | null>(null);
  const savedRangeRef = useRef<Range | null>(null);
  const imagePickerRef = useRef<HTMLInputElement | null>(null);
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const memberQueryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const memberRequestSeqRef = useRef(0);
  const memberRequestAbortRef = useRef<AbortController | null>(null);
  const emojiRequestSeqRef = useRef(0);
  const emojiRequestAbortRef = useRef<AbortController | null>(null);
  const pendingRequestRef = useRef<{
    sessionId: string;
    bridgePluginId: string;
    signature: string;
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
    if (memberQueryTimerRef.current) clearTimeout(memberQueryTimerRef.current);
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    emojiRequestSeqRef.current += 1;
    emojiRequestAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    if (props.replyTo) {
      if (richEditorRef.current) richEditorRef.current.focus();
      else composerRef.current?.focus();
    }
  }, [props.replyTo?.messageId]);

  useEffect(() => {
    sendEpochRef.current += 1;
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    memberRequestAbortRef.current = null;
    emojiRequestSeqRef.current += 1;
    emojiRequestAbortRef.current?.abort();
    emojiRequestAbortRef.current = null;
    pendingRequestRef.current = null;
    clearRefreshTimers();
    setStatus(null);
    setErrorText(null);
    setAttachmentError(null);
    setDropActive(false);
    setText('');
    setLegacyEmojis([]);
    setTitle('');
    setExpanded(false);
    setFormatOpen(false);
    setActivePanel(null);
    setMode(props.preferAssistant ? 'assistant' : 'bridge');
    setMentionQuery('');
    setMembers([]);
    setEmojiQuery('');
    setNativeEmojiLoaded(false);
    setEmojiItems(FALLBACK_EMOJIS);
    setEmojiGroups([]);
    setEmojiLoading(false);
    clearAttachments();
    assistantDraft.setText('');
    assistantDraft.setAttachments([]);
    assistantDraft.setAllowPublish(false);
    assistantDraft.setAttachmentError('');
    setSending(false);
    sendingRef.current = false;
    if (richEditorRef.current) richEditorRef.current.replaceChildren();

    if (!props.open || !props.sessionId) return;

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
  }, [props.open, props.sessionId, props.preferAssistant, platform, clearRefreshTimers, clearAttachments]);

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
  const canMention = userBridgeFeatureEnabled(selectedBridge, 'mentions')
    && Boolean(selectedBridge?.features?.endpoints?.members);
  const canNativeEmoji = userBridgeFeatureEnabled(selectedBridge, 'emojis')
    && Boolean(selectedBridge?.features?.endpoints?.emojis)
    && Boolean(selectedBridge?.features?.endpoints?.media);
  const canRichText = userBridgeFeatureEnabled(selectedBridge, 'richText');
  const canPostTitle = userBridgeFeatureEnabled(selectedBridge, 'postTitle');
  const canInlineImages = userBridgeFeatureEnabled(selectedBridge, 'inlineImages');
  const richEditor = canMention || canRichText || canInlineImages;
  const limits = attachmentLimits(selectedBridge?.features);

  useEffect(() => {
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    memberRequestAbortRef.current = null;
    emojiRequestSeqRef.current += 1;
    emojiRequestAbortRef.current?.abort();
    emojiRequestAbortRef.current = null;
    clearAttachments();
    setAttachmentError(null);
    setActivePanel(null);
    setNativeEmojiLoaded(false);
    setEmojiItems(FALLBACK_EMOJIS);
    setEmojiGroups([]);
    setEmojiLoading(false);
    setLegacyEmojis([]);
    if (richEditorRef.current) richEditorRef.current.replaceChildren();
    setText('');
  }, [selectedBridge?.pluginId, clearAttachments]);

  // If the private-assistant mode becomes unavailable (e.g. the session closes
  // while the user is in that mode), return to the bridge editor so neither
  // panel is left hidden.
  useEffect(() => {
    if (!assistantEnabled && mode === 'assistant') setMode('bridge');
  }, [assistantEnabled, mode]);
  useEffect(() => {
    if (props.replyTo && selectedBridge && !userBridgeFeatureEnabled(selectedBridge, 'quote')) {
      props.onReplyTargetChange?.(null);
    }
  }, [selectedBridge, props.replyTo, props.onReplyTargetChange]);

  const sessionContext = status?.sessionContext;
  const showMentionToggle = shouldShowMentionToggle(sessionContext) && !canMention;
  const showMentionShortcut = shouldShowMentionToggle(sessionContext) && canMention;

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

  const readCurrentDocument = useCallback((): ComposerDocument => {
    if (richEditor && richEditorRef.current) return readComposerDocument(richEditorRef.current);
    return emptyDocument(text, legacyEmojis);
  }, [richEditor, text, legacyEmojis]);

  const syncRichEditor = useCallback(() => {
    const editor = richEditorRef.current;
    if (!editor) return;
    const documentValue = readComposerDocument(editor);
    setText(documentValue.text);
    savedRangeRef.current = captureComposerSelection(editor);
    if (canMention) {
      const trigger = mentionTriggerAtCursor(editor);
      if (trigger) {
        savedRangeRef.current = trigger.range;
        setActivePanel('mention');
        setMentionQuery(trigger.query);
        setMentionActiveIndex(0);
      } else {
        setActivePanel(current => current === 'mention' ? null : current);
      }
    }
  }, [canMention]);

  const insertLegacyText = useCallback((value: string) => {
    const input = composerRef.current;
    if (!input) {
      setText(current => current + value);
      return;
    }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const next = `${input.value.slice(0, start)}${value}${input.value.slice(end)}`.slice(0, MAX_COMPOSER_TEXT_LENGTH);
    setText(next);
    requestAnimationFrame(() => {
      input.focus();
      const caret = Math.min(start + value.length, next.length);
      input.setSelectionRange(caret, caret);
    });
  }, []);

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
        ...(kind === 'image' && canInlineImages ? { inlineId: makeInlineId() } : {}),
      };
    });
    const next = [...current, ...additions];
    attachmentsRef.current = next;
    setAttachments(next);
    setAttachmentError(null);
    if (canInlineImages && richEditorRef.current) {
      for (const attachment of additions) {
        if (attachment.inlineId) insertInlineImageAnchor(richEditorRef.current, attachment.inlineId);
      }
      syncRichEditor();
    }
    if (richEditorRef.current) richEditorRef.current.focus();
    else composerRef.current?.focus();
  }, [canFile, canImage, canInlineImages, limits.maxAttachments, limits.maxFileBytes, limits.maxImageBytes, syncRichEditor]);

  const removeAttachment = useCallback((id: string): void => {
    const current = attachmentsRef.current;
    const removed = current.find(attachment => attachment.id === id);
    if (removed?.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(removed.previewUrl);
    }
    if (removed?.inlineId && richEditorRef.current) {
      removeInlineImageAnchor(richEditorRef.current, removed.inlineId);
      syncRichEditor();
    }
    const next = current.filter(attachment => attachment.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
    setAttachmentError(null);
  }, [syncRichEditor]);

  const loadMembers = useCallback(async (query: string): Promise<UserBridgeMember[] | null> => {
    if (!selectedBridge || !canMention) return null;
    const requestSeq = ++memberRequestSeqRef.current;
    memberRequestAbortRef.current?.abort();
    const controller = new AbortController();
    memberRequestAbortRef.current = controller;
    const isCurrent = () => requestSeq === memberRequestSeqRef.current;
    setMembersLoading(true);
    setMembersError(null);
    try {
      const response = await fetch('/api/im-user-bridge/members', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({
          sessionId: props.sessionId,
          pluginId: selectedBridge.pluginId,
          ...(query.trim() ? { q: query.trim() } : {}),
          limit: 30,
        }),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({})) as Record<string, any>;
      if (!isCurrent()) return null;
      if (!response.ok || body.ok !== true || !Array.isArray(body.members)) {
        throw new Error(typeof body.message === 'string' ? body.message : '成员列表加载失败');
      }
      setMembers(body.members as UserBridgeMember[]);
      setSupportsMentionAll(body.supportsMentionAll === true);
      setMentionActiveIndex(0);
      return body.members as UserBridgeMember[];
    } catch (error) {
      if (!isCurrent()) return null;
      setMembers([]);
      setSupportsMentionAll(false);
      setMembersError(error instanceof Error ? error.message : '成员列表加载失败');
      return [];
    } finally {
      if (isCurrent()) {
        setMembersLoading(false);
        memberRequestAbortRef.current = null;
      }
    }
  }, [canMention, props.sessionId, selectedBridge]);

  const scheduleMemberQuery = useCallback((query: string) => {
    if (memberQueryTimerRef.current) clearTimeout(memberQueryTimerRef.current);
    // A new query supersedes any in-flight lookup immediately: bump the
    // generation and abort it BEFORE the debounce window. Otherwise the old
    // request can resolve during the 160ms debounce (before the new load
    // starts and bumps the seq) and its results would populate/select under
    // the new query.
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    memberRequestAbortRef.current = null;
    memberQueryTimerRef.current = setTimeout(() => {
      memberQueryTimerRef.current = null;
      void loadMembers(query);
    }, 160);
  }, [loadMembers]);

  useEffect(() => {
    if (activePanel === 'mention') scheduleMemberQuery(mentionQuery);
    return () => {
      if (memberQueryTimerRef.current) {
        clearTimeout(memberQueryTimerRef.current);
        memberQueryTimerRef.current = null;
      }
    };
  }, [activePanel, mentionQuery, scheduleMemberQuery]);

  const openMentionPanel = useCallback((query = '') => {
    if (!canMention) return;
    if (richEditorRef.current) {
      const trigger = mentionTriggerAtCursor(richEditorRef.current);
      savedRangeRef.current = trigger?.range ?? captureComposerSelection(richEditorRef.current);
    }
    setActivePanel('mention');
    setMentionQuery(query);
    setMentionActiveIndex(0);
  }, [canMention]);

  const mentionEntries = useMemo<UserBridgeMember[]>(() => [
    ...(supportsMentionAll ? [{ id: 'all', name: '所有人', kind: 'user' as const, isAll: true }] : []),
    ...members,
  ], [members, supportsMentionAll]);

  const selectMention = useCallback((member: UserBridgeMember) => {
    if (richEditorRef.current) {
      insertMentionAtCursor(richEditorRef.current, member, savedRangeRef.current);
      syncRichEditor();
    }
    setActivePanel(null);
    setMentionQuery('');
  }, [syncRichEditor]);

  const mentionCurrentBot = useCallback(async () => {
    const botName = sessionContext?.botName || 'Bot';
    if (!canMention) {
      setMentionBot(current => !current);
      return;
    }
    const candidates = await loadMembers(botName);
    if (candidates === null) return;
    const bot = candidates.find(member => member.kind === 'bot' && member.name === botName)
      ?? candidates.find(member => member.kind === 'bot');
    if (bot) selectMention(bot);
    else openMentionPanel(botName);
  }, [canMention, loadMembers, openMentionPanel, selectMention, sessionContext?.botName]);

  const loadNativeEmojis = useCallback(async () => {
    if (!selectedBridge || !canNativeEmoji || nativeEmojiLoaded) return;
    // Generation + abort guard mirrors loadMembers: a catalog response from a
    // bridge/session that has since been switched away must never overwrite the
    // current catalog or feed emoji metadata into the wrong plugin's send.
    const requestSeq = ++emojiRequestSeqRef.current;
    emojiRequestAbortRef.current?.abort();
    const controller = new AbortController();
    emojiRequestAbortRef.current = controller;
    const isCurrent = () => requestSeq === emojiRequestSeqRef.current;
    setEmojiLoading(true);
    try {
      const query = new URLSearchParams({ pluginId: selectedBridge.pluginId, platform });
      const response = await fetch(`/api/im-user-bridge/emojis?${query.toString()}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({})) as Record<string, any>;
      if (!isCurrent()) return;
      if (!response.ok || body.ok !== true || !Array.isArray(body.emojis)) throw new Error('emoji_load_failed');
      const loaded = body.emojis as UserBridgeEmojiDescriptor[];
      setEmojiItems(loaded.length > 0 ? loaded : FALLBACK_EMOJIS);
      const groups = Array.isArray(body.groups) ? body.groups as UserBridgeEmojiGroup[] : [];
      setEmojiGroups(groups);
      setActiveEmojiGroup(groups[0]?.id ?? 'all');
      setNativeEmojiLoaded(loaded.length > 0);
    } catch (error) {
      if (!isCurrent()) return;
      if ((error as { name?: string } | null)?.name === 'AbortError') return;
      setEmojiItems(FALLBACK_EMOJIS);
      setEmojiGroups([]);
      setActiveEmojiGroup('all');
      setNativeEmojiLoaded(false);
    } finally {
      if (isCurrent()) {
        setEmojiLoading(false);
        emojiRequestAbortRef.current = null;
      }
    }
  }, [canNativeEmoji, nativeEmojiLoaded, platform, selectedBridge]);

  const openEmojiPanel = useCallback(() => {
    if (richEditorRef.current) savedRangeRef.current = captureComposerSelection(richEditorRef.current);
    setActivePanel(current => current === 'emoji' ? null : 'emoji');
    setEmojiQuery('');
    if (canNativeEmoji) void loadNativeEmojis();
    else {
      // Degraded/fallback catalog: clear any loading flag left by a stale
      // native catalog request whose generation was invalidated on bridge switch.
      setEmojiLoading(false);
      setEmojiItems(FALLBACK_EMOJIS);
      setEmojiGroups([]);
      setActiveEmojiGroup('all');
    }
  }, [canNativeEmoji, loadNativeEmojis]);

  const selectEmoji = useCallback((emoji: EmojiPanelItem) => {
    if (richEditorRef.current) {
      insertEmojiAtCursor(richEditorRef.current, emoji, savedRangeRef.current);
      syncRichEditor();
    } else if (emoji.glyph) {
      insertLegacyText(emoji.glyph);
    } else {
      insertLegacyText(`[${emoji.label}]`);
      setLegacyEmojis(current => [...current, { key: emoji.key, label: emoji.label }]);
    }
    setActivePanel(null);
  }, [insertLegacyText, syncRichEditor]);

  const emojiMediaUrl = useCallback((emoji: EmojiPanelItem): string => {
    const query = new URLSearchParams({
      pluginId: selectedBridge?.pluginId ?? '',
      platform,
      key: emoji.iconKey || emoji.key,
    });
    return `/api/im-user-bridge/emoji-media?${query.toString()}`;
  }, [platform, selectedBridge?.pluginId]);

  const applyFormat = useCallback((format: ComposerFormat) => {
    if (!richEditorRef.current) return;
    if (format === 'link') {
      savedRangeRef.current = captureComposerSelection(richEditorRef.current);
      setLinkHref('');
      setActivePanel('link');
      return;
    }
    applyComposerFormat(richEditorRef.current, format, { range: captureComposerSelection(richEditorRef.current) });
    syncRichEditor();
  }, [syncRichEditor]);

  const submitLink = useCallback(() => {
    if (!richEditorRef.current || !linkHref.trim()) return;
    applyComposerFormat(richEditorRef.current, 'link', { href: linkHref, range: savedRangeRef.current });
    syncRichEditor();
    setActivePanel(null);
    setLinkHref('');
  }, [linkHref, syncRichEditor]);

  const handleSend = useCallback(async () => {
    if (sendingRef.current || !selectedBridge) return;
    const documentValue = readCurrentDocument();
    const trimmed = documentValue.text.trim();
    const outgoingAttachments = attachmentsRef.current;
    if (!trimmed && outgoingAttachments.length === 0) return;
    if (Array.from(trimmed).length > MAX_COMPOSER_TEXT_LENGTH) {
      setErrorText(`消息内容超过最大长度限制（${MAX_COMPOSER_TEXT_LENGTH} 字符）`);
      return;
    }

    const epoch = sendEpochRef.current;
    const replyToMessageId = props.replyTo?.messageId;
    const encodedInlineIds = new Set(documentValue.inlineImageIds);
    const outgoingForSignature = outgoingAttachments.map(attachment => (
      `${attachment.id}:${attachment.inlineId && encodedInlineIds.has(attachment.inlineId) ? attachment.inlineId : ''}`
    )).join(',');
    // In the v0.3 explicit-mention path every selected member (including any
    // bot) is notified via mentions[] with its authoritative id. The legacy
    // mentionBot flag therefore follows only the session's requireMention
    // policy here; a pill for ANOTHER bot (kind=bot but a different identity)
    // must not additionally @ the session's own bot. The display dedup below
    // only treats a bot pill whose name matches this session's bot as the
    // legacy @bot already present in the rendered text.
    const botDisplayName = sessionContext?.botName || 'Bot';
    const hasCurrentBotPill = documentValue.mentions.some(
      mention => mention.isBot === true && mention.name === botDisplayName,
    );
    const effectiveMention = canMention
      ? Boolean(sessionContext?.requireMention)
      : showMentionToggle ? mentionBot : Boolean(sessionContext?.requireMention);
    const editorType: UserBridgeEditorType = expanded && canPostTitle
      ? 'post'
      : documentValue.hasFormatting && canRichText ? 'markdown' : 'simple';
    const outgoingTitle = expanded && canPostTitle ? title.trim() : '';
    const outgoingMentions: UserBridgeMention[] = canMention
      ? documentValue.mentions.map(({ id, name, isAll }) => ({ id, name, ...(isAll ? { isAll: true } : {}) }))
      : [];
    const outgoingEmojis: UserBridgeEmoji[] = canNativeEmoji ? documentValue.emojis : [];
    const signature = JSON.stringify({
      text: trimmed,
      mentionBot: effectiveMention,
      attachments: outgoingForSignature,
      replyToMessageId,
      editorType,
      title: outgoingTitle,
      mentions: outgoingMentions,
      emojis: outgoingEmojis,
    });
    sendingRef.current = true;
    setSending(true);
    setErrorText(null);
    setAttachmentError(null);
    setActivePanel(null);

    const prevPending = pendingRequestRef.current;
    const clientRequestId = (
      prevPending
      && prevPending.sessionId === props.sessionId
      && prevPending.bridgePluginId === selectedBridge.pluginId
      && prevPending.signature === signature
    )
      ? prevPending.clientRequestId
      : makeClientRequestId();
    pendingRequestRef.current = {
      sessionId: props.sessionId,
      bridgePluginId: selectedBridge.pluginId,
      signature,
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
          ...(attachment.inlineId && encodedInlineIds.has(attachment.inlineId) ? { inlineId: attachment.inlineId } : {}),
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
          ...(editorType !== 'simple' ? { editorType } : {}),
          ...(outgoingTitle ? { title: outgoingTitle } : {}),
          ...(outgoingMentions.length > 0 ? { mentions: outgoingMentions } : {}),
          ...(outgoingEmojis.length > 0 ? { emojis: outgoingEmojis } : {}),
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
      setLegacyEmojis([]);
      setTitle('');
      setExpanded(false);
      setFormatOpen(false);
      if (richEditorRef.current) richEditorRef.current.replaceChildren();
      clearAttachments();
      if (replyToMessageId) props.onReplyTargetChange?.(null);
      const sentAt = typeof body.sentAt === 'number' && Number.isFinite(body.sentAt)
        ? body.sentAt
        : Date.now();
      const attachmentSummary = outgoingAttachments
        .map(attachment => `[${attachment.kind === 'image' ? '图片' : '文件'}] ${attachment.name}`)
        .join('\n');
      const readableText = trimmed.replace(/￼[A-Za-z0-9_-]{8,64}￼/g, '[图片]');
      const outgoingContent = [readableText, attachmentSummary].filter(Boolean).join('\n');
      const displayContent = effectiveMention && !hasCurrentBotPill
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
    canMention,
    canNativeEmoji,
    canPostTitle,
    clearAttachments,
    expanded,
    mentionBot,
    props.onMessageSent,
    props.onReplyTargetChange,
    props.replyTo?.messageId,
    props.sessionId,
    readCurrentDocument,
    scheduleBoundedRefresh,
    selectedBridge,
    sessionContext?.botName,
    sessionContext?.requireMention,
    showMentionToggle,
    title,
  ]);

  const handleEscape = useCallback((event: {
    preventDefault: () => void;
    stopPropagation: () => void;
  }) => {
    if (activePanel) {
      event.preventDefault();
      event.stopPropagation();
      setActivePanel(null);
      if (richEditorRef.current) richEditorRef.current.focus();
      return;
    }
    if (expanded) {
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      setFormatOpen(false);
      return;
    }
    if (props.replyTo) {
      event.preventDefault();
      event.stopPropagation();
      props.onReplyTargetChange?.(null);
    }
  }, [activePanel, expanded, props]);

  const handleMentionKeyboard = useCallback((event: {
    key: string;
    preventDefault: () => void;
    stopPropagation: () => void;
  }): boolean => {
    if (activePanel !== 'mention') return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      setMentionActiveIndex(current => (
        mentionEntries.length > 0
          ? (current + direction + mentionEntries.length) % mentionEntries.length
          : 0
      ));
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && mentionEntries.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      selectMention(mentionEntries[Math.min(mentionActiveIndex, mentionEntries.length - 1)]);
      return true;
    }
    return event.key === 'Enter';
  }, [activePanel, mentionActiveIndex, mentionEntries, selectMention]);

  const handleEditorKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      handleEscape(event);
      return;
    }
    const native = event.nativeEvent as { isComposing?: boolean; keyCode?: number } | undefined;
    if (composingRef.current || native?.isComposing || native?.keyCode === 229) return;
    if (handleMentionKeyboard(event)) return;
    if (
      (event.key === 'Backspace' || event.key === 'Delete')
      && richEditorRef.current
      && deleteAdjacentComposerToken(richEditorRef.current, event.key === 'Backspace' ? 'Backward' : 'Forward')
    ) {
      event.preventDefault();
      syncRichEditor();
      return;
    }
    if (activePanel && event.key === 'Enter') {
      event.preventDefault();
      return;
    }
    if (event.key !== 'Enter') return;
    const submit = expanded ? (event.metaKey || event.ctrlKey) : !event.shiftKey;
    if (!submit) return;
    event.preventDefault();
    void handleSend();
  }, [activePanel, expanded, handleEscape, handleMentionKeyboard, handleSend, syncRichEditor]);

  if (!props.open || !props.sessionId) return null;

  const assistantFallback = assistantEnabled && props.assistantHistory
    ? <AssistantComposer key={props.sessionId} history={props.assistantHistory} ownerActions={props.assistantOwnerActions === true} draft={assistantDraft} />
    : null;
  if (!status || !status.available || status.bridges.length === 0) return assistantFallback;
  if (sessionContext && sessionContext.supported === false) return assistantFallback;

  if (readyBridges.length === 0) {
    const first = status.bridges[0];
    const pluginLabel = first.displayName || first.pluginId;
    const configHref = typeof first.dashboardRoute === 'string' && first.dashboardRoute.startsWith('#/plugins/')
      ? first.dashboardRoute
      : '#/plugins';
    return <>
      {assistantFallback}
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
    </>;
  }

  const activeBridge = selectedBridge!;
  const identityName = activeBridge.user?.name || activeBridge.displayName || activeBridge.pluginId;
  const scopeLabel = targetScopeLabel(sessionContext);
  const placeholder = `${sessionContext?.scope === 'thread' ? '回复' : '发送给'} ${scopeLabel} · 以 ${identityName}`;
  const privateView = props.assistantHistory?.view;
  const showPrivateStatus = Boolean(
    assistantEnabled
    && props.assistantOwnerActions
    && mode === 'bridge'
    && privateView?.active
    && ((privateView.active.queued ?? 0) > 0 || privateView.busy || privateView.active.question),
  );
  const modeSwitch = assistantEnabled ? (
    <div className="ub-mode-switch" role="tablist" aria-label="输入模式">
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'bridge'}
        className={mode === 'bridge' ? 'is-active' : ''}
        data-testid="mode-bridge"
        onClick={() => { setMode('bridge'); setActivePanel(null); }}
      ><ComposerIcon name="chat" size={14} />发到飞书</button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'assistant'}
        className={mode === 'assistant' ? 'is-active' : ''}
        data-testid="mode-assistant"
        onClick={() => { setMode('assistant'); setActivePanel(null); }}
      ><ComposerIcon name="assistant" size={14} />私下补充 AI</button>
    </div>
  ) : null;
  const hasOutgoingContent = Boolean(text.trim() || attachments.length > 0);

  return (
    <div
      className={`user-bridge-composer ub-native${dropActive ? ' is-drop-active' : ''}${expanded ? ' is-expanded' : ''}`}
      data-testid="user-bridge-composer"
      onKeyDown={event => {
        if (event.key === 'Escape') handleEscape(event);
        else if (
          composingRef.current
          || event.nativeEvent.isComposing
          || event.nativeEvent.keyCode === 229
        ) return;
        else if (event.target !== richEditorRef.current) handleMentionKeyboard(event);
      }}
      onDragOver={event => {
        if (!canUpload || sending || mode !== 'bridge') return;
        const types = event.dataTransfer?.types;
        if (types && !Array.from(types).includes('Files')) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={event => {
        if (!canUpload || sending || mode !== 'bridge') return;
        event.preventDefault();
        setDropActive(false);
        addAttachments(Array.from(event.dataTransfer?.files ?? []));
      }}
    >
      <div className="ub-shell">
        {assistantEnabled && props.assistantHistory ? (
          <div
            className="ub-mode-panel"
            data-testid="assistant-mode-panel"
            hidden={mode !== 'assistant'}
          >
            <AssistantEditor history={props.assistantHistory} ownerActions={props.assistantOwnerActions === true} embedded draft={assistantDraft} />
            <div className="ub-toolbar ub-assistant-mode-toolbar">{mode === 'assistant' ? modeSwitch : null}</div>
          </div>
        ) : null}
        <div className="ub-mode-panel" data-testid="bridge-mode-panel" hidden={mode === 'assistant' && assistantEnabled}>
            {showPrivateStatus && props.assistantHistory ? (
              <div className="ub-private-status" data-testid="private-queue-strip">
                <span>{privateView?.busy ? '助手正在回复' : '助手正在处理'} · {privateView?.active?.queued ?? 0} 条待引导</span>
                <AssistantQueueStrip history={props.assistantHistory} compact />
              </div>
            ) : null}
            {props.replyTo ? (
              <div className="user-bridge-reply" data-testid="user-bridge-reply">
                <span className="user-bridge-reply-label">回复 {props.replyTo.senderName}：</span>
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
            {errorText ? <div className="user-bridge-error" role="alert" data-testid="user-bridge-error">{errorText}</div> : null}
            {attachmentError ? <div className="user-bridge-error" role="alert" data-testid="user-bridge-attachment-error">{attachmentError}</div> : null}
            {expanded && canPostTitle ? (
              <input
                className="ub-post-title"
                data-testid="post-title-input"
                aria-label="添加标题"
                placeholder="添加标题…"
                maxLength={256}
                value={title}
                disabled={sending}
                onChange={event => setTitle(event.currentTarget.value)}
              />
            ) : null}
            {formatOpen && canRichText ? <FormatToolbar onAction={applyFormat} /> : null}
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
            {richEditor ? (
              <div
                ref={richEditorRef}
                className="user-bridge-textarea ub-rich-editor"
                data-testid="user-bridge-input"
                data-placeholder={placeholder}
                role="textbox"
                aria-label={placeholder}
                aria-multiline="true"
                contentEditable={!sending}
                suppressContentEditableWarning
                onInput={syncRichEditor}
                onKeyUp={() => {
                  if (richEditorRef.current) {
                    const trigger = mentionTriggerAtCursor(richEditorRef.current);
                    savedRangeRef.current = trigger?.range ?? captureComposerSelection(richEditorRef.current);
                  }
                }}
                onMouseUp={() => {
                  if (richEditorRef.current) {
                    const trigger = mentionTriggerAtCursor(richEditorRef.current);
                    savedRangeRef.current = trigger?.range ?? captureComposerSelection(richEditorRef.current);
                  }
                }}
                onPaste={event => {
                  if (sending) return;
                  const directFiles = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.toLowerCase().startsWith('image/'));
                  const files = directFiles.length > 0 ? directFiles : Array.from(event.clipboardData?.items ?? []).flatMap(item => {
                    if (item.kind !== 'file') return [];
                    const file = item.getAsFile();
                    return file && file.type.toLowerCase().startsWith('image/') ? [file] : [];
                  });
                  if (files.length > 0) {
                    if (canImage) {
                      event.preventDefault();
                      addAttachments(files, 'image');
                    }
                    return;
                  }
                  // A bridge without richText cannot render markdown: force
                  // plain-text paste so the editor never keeps formatting that
                  // would serialize to an editorType the gateway rejects.
                  if (!canRichText) {
                    const plain = event.clipboardData?.getData('text/plain') ?? '';
                    if (plain) {
                      event.preventDefault();
                      if (richEditorRef.current) insertComposerText(richEditorRef.current, plain);
                      syncRichEditor();
                    }
                  }
                }}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; syncRichEditor(); }}
                onKeyDown={handleEditorKeyDown}
              />
            ) : (
              <textarea
                ref={composerRef}
                className="user-bridge-textarea"
                data-testid="user-bridge-input"
                rows={expanded ? 9 : 1}
                maxLength={MAX_COMPOSER_TEXT_LENGTH}
                placeholder={placeholder}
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
                onKeyDown={handleEditorKeyDown}
              />
            )}
            <div className="ub-toolbar" role="toolbar" aria-label="消息工具栏">
              <div className="ub-toolbar-left">
                {mode === 'bridge' ? modeSwitch : null}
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
                ) : (
                  <span className="ub-identity-token" data-testid="user-bridge-identity" title={`${placeholder}`}>
                    {activeBridge.user?.avatarUrl ? <img className="user-bridge-avatar" src={activeBridge.user.avatarUrl} alt="" referrerPolicy="no-referrer" /> : null}
                    <span>{identityName}</span>
                  </span>
                )}
                {readyBridges.length > 1 ? <span className="ub-identity-token" data-testid="user-bridge-identity">{identityName}</span> : null}
                {showMentionToggle ? (
                  <label className="user-bridge-mention-toggle ub-mention-chip">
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
                {showMentionShortcut ? (
                  <button
                    type="button"
                    className="ub-mention-chip ub-quick-mention"
                    data-testid="quick-mention-bot"
                    disabled={sending}
                    onClick={() => void mentionCurrentBot()}
                  >@{sessionContext?.botName || 'Bot'}</button>
                ) : null}
              </div>
              <div className="ub-toolbar-actions">
                {canRichText ? (
                  <button
                    type="button"
                    className={`ub-tool-button ub-aa-button${formatOpen ? ' is-active' : ''}`}
                    aria-label="富文本格式"
                    title="富文本格式"
                    data-testid="toggle-format"
                    aria-expanded={formatOpen}
                    disabled={sending}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => setFormatOpen(current => !current)}
                  >Aa</button>
                ) : null}
                <button
                  type="button"
                  className={`ub-tool-button${activePanel === 'emoji' ? ' is-active' : ''}`}
                  aria-label="表情"
                  title="表情"
                  data-testid="toggle-emoji"
                  disabled={sending}
                  onMouseDown={event => event.preventDefault()}
                  onClick={openEmojiPanel}
                ><ComposerIcon name="emoji" /></button>
                {canMention ? (
                  <button
                    type="button"
                    className={`ub-tool-button${activePanel === 'mention' ? ' is-active' : ''}`}
                    aria-label="提及成员"
                    title="提及成员"
                    data-testid="toggle-mention"
                    disabled={sending}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => {
                      if (richEditorRef.current) insertComposerText(richEditorRef.current, '@');
                      openMentionPanel('');
                    }}
                  ><ComposerIcon name="at" /></button>
                ) : null}
                {canImage ? (
                  <button type="button" className="ub-tool-button" aria-label="选择图片" title="图片" disabled={sending} onMouseDown={event => event.preventDefault()} onClick={() => imagePickerRef.current?.click()}>
                    <ComposerIcon name="image" />
                  </button>
                ) : null}
                {canFile ? (
                  <button type="button" className="ub-tool-button" aria-label="选择文件" title="文件" disabled={sending} onMouseDown={event => event.preventDefault()} onClick={() => filePickerRef.current?.click()}>
                    <ComposerIcon name="attachment" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`ub-tool-button${expanded ? ' is-active' : ''}`}
                  aria-label={expanded ? '收起编辑区' : '展开编辑区'}
                  title={expanded ? '收起编辑区 · Esc' : (canPostTitle ? '展开 Post 编辑' : '展开编辑区')}
                  data-testid="toggle-expanded"
                  aria-expanded={expanded}
                  disabled={sending}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => {
                    setExpanded(current => {
                      if (!current && canRichText) setFormatOpen(true);
                      if (current) setFormatOpen(false);
                      return !current;
                    });
                  }}
                ><ComposerIcon name={expanded ? 'collapse' : 'expand'} /></button>
                <span className="ub-toolbar-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="ub-send-button"
                  data-testid="user-bridge-send"
                  aria-label={sending ? '发送中' : '发送'}
                  title={expanded ? '发送 · Cmd/Ctrl+Enter' : '发送 · Enter'}
                  disabled={sending || !hasOutgoingContent}
                  onClick={() => void handleSend()}
                >
                  {sending ? <span className="ub-send-spinner" aria-hidden="true" /> : <ComposerIcon name="send" size={19} />}
                </button>
              </div>
            </div>
            {activePanel === 'mention' ? (
              <MentionPanel
                query={mentionQuery}
                members={members}
                supportsMentionAll={supportsMentionAll}
                loading={membersLoading}
                error={membersError}
                activeIndex={mentionActiveIndex}
                onQueryChange={query => { setMentionQuery(query); setMentionActiveIndex(0); }}
                onActiveIndexChange={setMentionActiveIndex}
                onSelect={selectMention}
              />
            ) : null}
            {activePanel === 'emoji' ? (
              <EmojiPanel
                query={emojiQuery}
                emojis={emojiItems}
                groups={emojiGroups}
                activeGroup={activeEmojiGroup}
                loading={emojiLoading}
                native={canNativeEmoji && nativeEmojiLoaded}
                mediaUrl={emojiMediaUrl}
                onQueryChange={setEmojiQuery}
                onActiveGroupChange={setActiveEmojiGroup}
                onSelect={selectEmoji}
              />
            ) : null}
            {activePanel === 'link' ? <LinkPopover value={linkHref} onChange={setLinkHref} onSubmit={submitLink} /> : null}
        </div>
      </div>
    </div>
  );
}
