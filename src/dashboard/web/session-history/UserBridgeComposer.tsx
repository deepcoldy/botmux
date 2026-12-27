import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { controlCsrfHeaders } from '../control-csrf.js';
import { useDashboardLocale, useT } from '../react-hooks.js';
import { t } from '../ui.js';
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

function targetScopeLabel(ctx: UserBridgeSessionContext | undefined, tr: typeof t = t): string {
  if (ctx?.chatType === 'p2p' || ctx?.chatMode === 'p2p') return tr('bridge.scope.p2p');
  if (ctx?.scope === 'chat') return tr('bridge.scope.chat');
  return tr('bridge.scope.thread');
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

export type SendOutcome =
  | 'success'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'attachment_read_error';

/**
 * Only uncertain-delivery outcomes (timeout / network failure) may retain the
 * pending `clientRequestId` for an idempotent retry. Deterministic failures
 * (non-timeout HTTP errors, attachment read failures) and completed sends must
 * clear it so the next attempt mints a fresh idempotency key.
 */
export function shouldRetainClientRequestId(outcome: SendOutcome): boolean {
  return outcome === 'timeout' || outcome === 'network_error';
}

/** Validate user-supplied link URLs: only http(s) with a host or non-empty mailto. */
export function isSafeLinkHref(href: string): boolean {
  if (typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (/^mailto:/i.test(trimmed)) {
    return trimmed.slice('mailto:'.length).trim().length > 0;
  }
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/** Validate avatar/media URLs: allow only http(s) or single-slash same-origin paths. */
export function isSafeMediaUrl(url: string | undefined): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//') && !trimmed.startsWith('/\\');
  }
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Truncate a string by Unicode code points rather than UTF-16 code units so
 * astral characters (e.g. 4-byte emoji) are never split into lone surrogates
 * and the length limit matches `Array.from(text).length` validation.
 */
export function truncateByCodePoints(value: string, maxCodePoints: number): string {
  if (!Number.isFinite(maxCodePoints) || maxCodePoints <= 0) return '';
  const limit = Math.floor(maxCodePoints);
  if (value.length <= limit) return value;
  let count = 0;
  let offset = 0;
  while (offset < value.length && count < limit) {
    const codePoint = value.codePointAt(offset)!;
    offset += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return value.slice(0, offset);
}

/**
 * Verify a cached Range is still connected to the live DOM and contained inside
 * `root` before passing it to insertion helpers. Prevents silent drops or
 * DOMExceptions after `replaceChildren()` or DOM detachment.
 */
export function resolveValidSavedRange(root: HTMLElement | null, saved: Range | null): Range | null {
  if (!root || !saved) return null;
  const ancestor = saved.commonAncestorContainer;
  if (!ancestor || !ancestor.isConnected || !root.contains(ancestor)) return null;
  if (saved.startContainer && (!saved.startContainer.isConnected || !root.contains(saved.startContainer))) {
    return null;
  }
  if (saved.endContainer && (!saved.endContainer.isConnected || !root.contains(saved.endContainer))) {
    return null;
  }
  return saved;
}

const ALLOWED_PASTE_TAGS = new Set([
  'b', 'strong', 'i', 'em', 's', 'strike', 'del',
  'code', 'pre', 'ul', 'ol', 'li', 'blockquote',
  'p', 'div', 'br', 'a',
]);

const DROP_PASTE_SUBTREE_TAGS = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'svg', 'math',
  'img', 'picture', 'source', 'audio', 'video', 'canvas',
  'object', 'embed', 'applet', 'form', 'input', 'button', 'select',
  'textarea', 'link', 'meta', 'base', 'head', 'title', 'noscript', 'template',
]);

const PLAIN_BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'blockquote', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr',
]);

const MAX_SANITIZE_DEPTH = 64;

function parseInertHtmlBody(html: string, doc: Document): ParentNode | null {
  const ParserCtor = doc.defaultView?.DOMParser
    ?? (typeof globalThis.DOMParser === 'function' ? globalThis.DOMParser : undefined);
  if (typeof ParserCtor === 'function') {
    const parsed = new ParserCtor().parseFromString(html, 'text/html');
    return parsed?.body ?? null;
  }
  if (typeof doc.implementation?.createHTMLDocument === 'function') {
    const inert = doc.implementation.createHTMLDocument('');
    if (inert?.body) {
      inert.body.innerHTML = html;
      return inert.body;
    }
  }
  return null;
}

function collectSanitizedPlainText(node: Node, chunks: string[], depth: number): void {
  if (depth > MAX_SANITIZE_DEPTH) return;
  const textNodeType = node.TEXT_NODE ?? 3;
  const elementNodeType = node.ELEMENT_NODE ?? 1;
  if (node.nodeType === textNodeType) {
    if (node.nodeValue) chunks.push(node.nodeValue);
    return;
  }
  if (node.nodeType !== elementNodeType) return;
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (DROP_PASTE_SUBTREE_TAGS.has(tag)) return;
  if (tag === 'br') {
    chunks.push('\n');
    return;
  }
  const beforeLen = chunks.length;
  for (const child of Array.from(element.childNodes)) {
    collectSanitizedPlainText(child, chunks, depth + 1);
  }
  if (PLAIN_BLOCK_TAGS.has(tag) && chunks.length > beforeLen) {
    const last = chunks[chunks.length - 1];
    if (last && !last.endsWith('\n')) chunks.push('\n');
  }
}

function appendSanitizedRichNode(
  node: Node,
  target: Node,
  doc: Document,
  depth: number,
  insideLink: boolean,
): void {
  if (depth > MAX_SANITIZE_DEPTH) return;
  const textNodeType = node.TEXT_NODE ?? 3;
  const elementNodeType = node.ELEMENT_NODE ?? 1;
  if (node.nodeType === textNodeType) {
    if (node.nodeValue) target.appendChild(doc.createTextNode(node.nodeValue));
    return;
  }
  if (node.nodeType !== elementNodeType) return;
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (DROP_PASTE_SUBTREE_TAGS.has(tag)) return;

  if (!ALLOWED_PASTE_TAGS.has(tag)) {
    for (const child of Array.from(element.childNodes)) {
      appendSanitizedRichNode(child, target, doc, depth + 1, insideLink);
    }
    return;
  }

  if (tag === 'br') {
    target.appendChild(doc.createElement('br'));
    return;
  }

  if (tag === 'pre') {
    const preChunks: string[] = [];
    for (const child of Array.from(element.childNodes)) {
      collectSanitizedPlainText(child, preChunks, depth + 1);
    }
    const codeText = preChunks.join('');
    const pre = doc.createElement('pre');
    if (codeText) pre.appendChild(doc.createTextNode(codeText));
    target.appendChild(pre);
    return;
  }

  if (tag === 'a') {
    const href = (element.getAttribute('href') ?? '').trim();
    if (!insideLink && isSafeLinkHref(href)) {
      const anchor = doc.createElement('a');
      anchor.setAttribute('href', href);
      anchor.setAttribute('rel', 'noopener noreferrer');
      for (const child of Array.from(element.childNodes)) {
        appendSanitizedRichNode(child, anchor, doc, depth + 1, true);
      }
      if (anchor.childNodes.length > 0) target.appendChild(anchor);
      return;
    }
    // Invalid or nested link: downgrade to a safe plain text node while still
    // stripping any dangerous descendant subtrees (script/img/svg/etc.).
    const textChunks: string[] = [];
    for (const child of Array.from(element.childNodes)) {
      collectSanitizedPlainText(child, textChunks, depth + 1);
    }
    const fallbackText = textChunks.join('').replace(/\n+$/, '');
    if (fallbackText) target.appendChild(doc.createTextNode(fallbackText));
    return;
  }

  // Reconstruct allowed element from scratch with zero copied attributes:
  // strips all `on*` event handlers, `style`, `class`, and `data-*` tokens
  // (`data-mention-*`, `data-emoji-*`, `data-inline-id`).
  const clean = doc.createElement(tag);
  for (const child of Array.from(element.childNodes)) {
    appendSanitizedRichNode(child, clean, doc, depth + 1, insideLink);
  }
  target.appendChild(clean);
}

/**
 * Parse pasted HTML in an inert offscreen document and rebuild a clean
 * DocumentFragment using a strict tag/attribute allowlist. Drops active/media
 * elements (`script`, `style`, `iframe`, `svg`, `img`, `object`, `embed`, etc.),
 * all event handlers (`on*`), and all `data-*` attributes so pasted markup can
 * neither execute script nor spoof composer mention/emoji/inline-image tokens.
 */
export function sanitizePastedHtml(
  html: string,
  doc: Document,
  allowRichText: boolean,
): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  if (!html) return fragment;
  const body = parseInertHtmlBody(html, doc);
  if (!body) return fragment;

  if (!allowRichText) {
    const chunks: string[] = [];
    for (const child of Array.from(body.childNodes)) {
      collectSanitizedPlainText(child, chunks, 0);
    }
    const plainText = chunks.join('').replace(/\n+$/, '');
    if (plainText) fragment.appendChild(doc.createTextNode(plainText));
    return fragment;
  }

  for (const child of Array.from(body.childNodes)) {
    appendSanitizedRichNode(child, fragment, doc, 0, false);
  }
  return fragment;
}

function insertComposerFragment(
  root: HTMLElement,
  fragment: DocumentFragment,
  suppliedRange?: Range | null,
): void {
  const doc = root.ownerDocument;
  const selection = doc.getSelection?.();
  let range = resolveValidSavedRange(root, suppliedRange ?? null);
  if (!range && selection && selection.rangeCount > 0) {
    range = resolveValidSavedRange(root, selection.getRangeAt(0));
  }
  if (!range) {
    range = doc.createRange();
    range.selectNodeContents(root);
    range.collapse(false);
  }
  range.deleteContents();
  const lastInserted = fragment.lastChild;
  range.insertNode(fragment);
  if (selection && lastInserted) {
    const caret = doc.createRange();
    const textNodeType = lastInserted.TEXT_NODE ?? 3;
    if (lastInserted.nodeType === textNodeType) {
      caret.setStart(lastInserted, lastInserted.nodeValue?.length ?? 0);
    } else if (lastInserted.parentNode) {
      const idx = Array.from(lastInserted.parentNode.childNodes).indexOf(lastInserted);
      caret.setStart(lastInserted.parentNode, Math.max(0, idx + 1));
    } else {
      caret.selectNodeContents(root);
    }
    caret.collapse(true);
    selection.removeAllRanges();
    selection.addRange(caret);
  }
  if (doc.defaultView?.Event) {
    root.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  }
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

const FALLBACK_EMOJI_DEFS: ReadonlyArray<{ key: string; labelKey: string; glyph: string }> = [
  { key: 'fallback-smile', labelKey: 'bridge.fallbackEmoji.smile', glyph: '😊' },
  { key: 'fallback-laugh', labelKey: 'bridge.fallbackEmoji.laugh', glyph: '😄' },
  { key: 'fallback-joy', labelKey: 'bridge.fallbackEmoji.joy', glyph: '😂' },
  { key: 'fallback-wink', labelKey: 'bridge.fallbackEmoji.wink', glyph: '😉' },
  { key: 'fallback-thinking', labelKey: 'bridge.fallbackEmoji.thinking', glyph: '🤔' },
  { key: 'fallback-thumbsup', labelKey: 'bridge.fallbackEmoji.thumbsup', glyph: '👍' },
  { key: 'fallback-clap', labelKey: 'bridge.fallbackEmoji.clap', glyph: '👏' },
  { key: 'fallback-heart', labelKey: 'bridge.fallbackEmoji.heart', glyph: '❤️' },
  { key: 'fallback-party', labelKey: 'bridge.fallbackEmoji.party', glyph: '🎉' },
  { key: 'fallback-fire', labelKey: 'bridge.fallbackEmoji.fire', glyph: '🔥' },
  { key: 'fallback-rocket', labelKey: 'bridge.fallbackEmoji.rocket', glyph: '🚀' },
  { key: 'fallback-eyes', labelKey: 'bridge.fallbackEmoji.eyes', glyph: '👀' },
  { key: 'fallback-cry', labelKey: 'bridge.fallbackEmoji.cry', glyph: '😢' },
  { key: 'fallback-sob', labelKey: 'bridge.fallbackEmoji.sob', glyph: '😭' },
  { key: 'fallback-surprised', labelKey: 'bridge.fallbackEmoji.surprised', glyph: '😮' },
  { key: 'fallback-angry', labelKey: 'bridge.fallbackEmoji.angry', glyph: '😠' },
  { key: 'fallback-thanks', labelKey: 'bridge.fallbackEmoji.thanks', glyph: '🙏' },
  { key: 'fallback-muscle', labelKey: 'bridge.fallbackEmoji.muscle', glyph: '💪' },
  { key: 'fallback-coffee', labelKey: 'bridge.fallbackEmoji.coffee', glyph: '☕' },
  { key: 'fallback-rose', labelKey: 'bridge.fallbackEmoji.rose', glyph: '🌹' },
  { key: 'fallback-check', labelKey: 'bridge.fallbackEmoji.check', glyph: '✅' },
  { key: 'fallback-cross', labelKey: 'bridge.fallbackEmoji.cross', glyph: '❌' },
  { key: 'fallback-star', labelKey: 'bridge.fallbackEmoji.star', glyph: '⭐' },
  { key: 'fallback-hundred', labelKey: 'bridge.fallbackEmoji.hundred', glyph: '💯' },
];

function localizedFallbackEmojis(tr: typeof t = t): EmojiPanelItem[] {
  return FALLBACK_EMOJI_DEFS.map(item => ({ key: item.key, label: tr(item.labelKey), glyph: item.glyph }));
}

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
  const tr = useT();
  const dashboardLocale = useDashboardLocale();
  const fallbackEmojis = useMemo(() => localizedFallbackEmojis(tr), [dashboardLocale, tr]);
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
  const [nativeEmojiItems, setNativeEmojiItems] = useState<EmojiPanelItem[] | null>(null);
  const [emojiGroups, setEmojiGroups] = useState<UserBridgeEmojiGroup[]>([]);
  const [activeEmojiGroup, setActiveEmojiGroup] = useState('all');
  const [emojiLoading, setEmojiLoading] = useState(false);
  const [nativeEmojiLoaded, setNativeEmojiLoaded] = useState(false);
  const emojiItems = nativeEmojiItems ?? fallbackEmojis;

  // Shared private-assistant draft so the fallback composer shown while the
  // bridge status loads and the shell's embedded editor are the same state.
  const assistantDraft = useAssistantDraft();

  const sendingRef = useRef(false);
  const sendEpochRef = useRef(0);
  const draftGenerationRef = useRef(0);
  const sendAbortRef = useRef<AbortController | null>(null);
  const preferAssistantRef = useRef(Boolean(props.preferAssistant));
  preferAssistantRef.current = Boolean(props.preferAssistant);
  const assistantEnabledRef = useRef(assistantEnabled);
  assistantEnabledRef.current = assistantEnabled;
  const modeRef = useRef<ComposerMode>(mode);
  modeRef.current = mode;
  const userSelectedModeRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const titleRef = useRef(title);
  titleRef.current = title;
  const replyToIdRef = useRef<string | undefined>(props.replyTo?.messageId);
  replyToIdRef.current = props.replyTo?.messageId;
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

  const abortInFlightSend = useCallback(() => {
    sendEpochRef.current += 1;
    draftGenerationRef.current += 1;
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    pendingRequestRef.current = null;
    sendingRef.current = false;
    setSending(false);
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
    if (memberQueryTimerRef.current) {
      clearTimeout(memberQueryTimerRef.current);
      memberQueryTimerRef.current = null;
    }
    sendEpochRef.current += 1;
    draftGenerationRef.current += 1;
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    pendingRequestRef.current = null;
    sendingRef.current = false;
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    emojiRequestSeqRef.current += 1;
    emojiRequestAbortRef.current?.abort();
    clearRefreshTimers();
  }, [clearRefreshTimers]);

  useEffect(() => {
    if (props.replyTo) {
      if (richEditorRef.current) richEditorRef.current.focus();
      else composerRef.current?.focus();
    }
  }, [props.replyTo?.messageId]);

  useEffect(() => {
    abortInFlightSend();
    if (memberQueryTimerRef.current) {
      clearTimeout(memberQueryTimerRef.current);
      memberQueryTimerRef.current = null;
    }
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    memberRequestAbortRef.current = null;
    emojiRequestSeqRef.current += 1;
    emojiRequestAbortRef.current?.abort();
    emojiRequestAbortRef.current = null;
    savedRangeRef.current = null;
    userSelectedModeRef.current = false;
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
    setMode(preferAssistantRef.current && assistantEnabledRef.current ? 'assistant' : 'bridge');
    setMentionQuery('');
    setMembers([]);
    setSupportsMentionAll(false);
    setMembersError(null);
    setMembersLoading(false);
    setMentionActiveIndex(0);
    setEmojiQuery('');
    setNativeEmojiLoaded(false);
    setNativeEmojiItems(null);
    setEmojiGroups([]);
    setActiveEmojiGroup('all');
    setEmojiLoading(false);
    clearAttachments();
    assistantDraft.setText('');
    assistantDraft.setAttachments([]);
    assistantDraft.setAllowPublish(false);
    assistantDraft.setAttachmentError('');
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
      draftGenerationRef.current += 1;
      sendAbortRef.current?.abort();
      sendAbortRef.current = null;
      pendingRequestRef.current = null;
      sendingRef.current = false;
      controller.abort();
      clearRefreshTimers();
    };
  }, [props.open, props.sessionId, platform, abortInFlightSend, clearRefreshTimers, clearAttachments]);

  // Honor late-arriving `preferAssistant` only when the user has not explicitly
  // chosen a mode or started composing a bridge draft, without clearing state.
  useEffect(() => {
    if (!props.preferAssistant || !assistantEnabled) return;
    if (userSelectedModeRef.current) return;
    if (textRef.current.trim() || attachmentsRef.current.length > 0 || titleRef.current.trim()) return;
    setMode('assistant');
  }, [props.preferAssistant, assistantEnabled]);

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
    abortInFlightSend();
    clearRefreshTimers();
    if (memberQueryTimerRef.current) {
      clearTimeout(memberQueryTimerRef.current);
      memberQueryTimerRef.current = null;
    }
    memberRequestSeqRef.current += 1;
    memberRequestAbortRef.current?.abort();
    memberRequestAbortRef.current = null;
    emojiRequestSeqRef.current += 1;
    emojiRequestAbortRef.current?.abort();
    emojiRequestAbortRef.current = null;
    savedRangeRef.current = null;
    clearAttachments();
    setAttachmentError(null);
    setErrorText(null);
    setTitle('');
    setExpanded(false);
    setFormatOpen(false);
    setActivePanel(null);
    setMentionQuery('');
    setMembers([]);
    setSupportsMentionAll(false);
    setMembersError(null);
    setMembersLoading(false);
    setMentionActiveIndex(0);
    setEmojiQuery('');
    setNativeEmojiLoaded(false);
    setNativeEmojiItems(null);
    setEmojiGroups([]);
    setActiveEmojiGroup('all');
    setEmojiLoading(false);
    setLegacyEmojis([]);
    if (richEditorRef.current) richEditorRef.current.replaceChildren();
    setText('');
  }, [selectedBridge?.pluginId, abortInFlightSend, clearRefreshTimers, clearAttachments]);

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
      setText(current => truncateByCodePoints(current + value, MAX_COMPOSER_TEXT_LENGTH));
      return;
    }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const next = truncateByCodePoints(
      `${input.value.slice(0, start)}${value}${input.value.slice(end)}`,
      MAX_COMPOSER_TEXT_LENGTH,
    );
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
      setAttachmentError(tr('bridge.error.maxAttachments', { max: limits.maxAttachments }));
      return;
    }
    const totalBytes = current.reduce((sum, attachment) => sum + attachment.size, 0)
      + files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      setAttachmentError(tr('bridge.error.maxTotalSize'));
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
        setAttachmentError(tr('bridge.error.notImage', { name: file.name }));
        return;
      }
      const kind = classifyKind(file);
      if (kind === 'image' && !canImage) {
        setAttachmentError(tr('bridge.error.imageUnsupported'));
        return;
      }
      if (kind === 'file' && !canFile) {
        setAttachmentError(tr('bridge.error.fileUnsupported'));
        return;
      }
      const maxBytes = kind === 'image' ? limits.maxImageBytes : limits.maxFileBytes;
      if (file.size > maxBytes) {
        setAttachmentError(kind === 'image'
          ? tr('bridge.error.imageTooLarge', { name: file.name, max: formatFileSize(maxBytes) })
          : tr('bridge.error.fileTooLarge', { name: file.name, max: formatFileSize(maxBytes) }));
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
        name: file.name || (kind === 'image' ? tr('bridge.attachment.image') : tr('bridge.attachment.file')),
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
  }, [canFile, canImage, canInlineImages, limits.maxAttachments, limits.maxFileBytes, limits.maxImageBytes, syncRichEditor, tr]);

  const removeAttachment = useCallback((id: string): void => {
    if (sendingRef.current) return;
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
        throw new Error(typeof body.message === 'string' ? body.message : tr('bridge.mention.loadFailed'));
      }
      setMembers(body.members as UserBridgeMember[]);
      setSupportsMentionAll(body.supportsMentionAll === true);
      setMentionActiveIndex(0);
      return body.members as UserBridgeMember[];
    } catch (error) {
      if (!isCurrent()) return null;
      setMembers([]);
      setSupportsMentionAll(false);
      setMembersError(error instanceof Error ? error.message : tr('bridge.mention.loadFailed'));
      return [];
    } finally {
      if (isCurrent()) {
        setMembersLoading(false);
        memberRequestAbortRef.current = null;
      }
    }
  }, [canMention, props.sessionId, selectedBridge, tr]);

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
    ...(supportsMentionAll ? [{ id: 'all', name: tr('bridge.mention.allName'), kind: 'user' as const, isAll: true }] : []),
    ...members,
  ], [dashboardLocale, members, supportsMentionAll, tr]);

  const selectMention = useCallback((member: UserBridgeMember) => {
    if (sendingRef.current) return;
    if (richEditorRef.current) {
      const range = resolveValidSavedRange(richEditorRef.current, savedRangeRef.current);
      insertMentionAtCursor(richEditorRef.current, member, range);
      syncRichEditor();
    }
    setActivePanel(null);
    setMentionQuery('');
  }, [syncRichEditor]);

  const mentionCurrentBot = useCallback(async () => {
    if (sendingRef.current) return;
    const botName = sessionContext?.botName || 'Bot';
    if (!canMention) {
      setMentionBot(current => !current);
      return;
    }
    const epoch = sendEpochRef.current;
    const draftGeneration = draftGenerationRef.current;
    const candidates = await loadMembers(botName);
    if (candidates === null) return;
    if (
      sendEpochRef.current !== epoch
      || draftGenerationRef.current !== draftGeneration
      || sendingRef.current
      || modeRef.current !== 'bridge'
    ) {
      return;
    }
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
      setNativeEmojiItems(loaded.length > 0 ? loaded : null);
      const groups = Array.isArray(body.groups) ? body.groups as UserBridgeEmojiGroup[] : [];
      setEmojiGroups(groups);
      setActiveEmojiGroup(groups[0]?.id ?? 'all');
      setNativeEmojiLoaded(loaded.length > 0);
    } catch (error) {
      if (!isCurrent()) return;
      if ((error as { name?: string } | null)?.name === 'AbortError') return;
      setNativeEmojiItems(null);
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
      setNativeEmojiItems(null);
      setEmojiGroups([]);
      setActiveEmojiGroup('all');
    }
  }, [canNativeEmoji, loadNativeEmojis]);

  const selectEmoji = useCallback((emoji: EmojiPanelItem) => {
    if (sendingRef.current) return;
    if (richEditorRef.current) {
      const range = resolveValidSavedRange(richEditorRef.current, savedRangeRef.current);
      insertEmojiAtCursor(richEditorRef.current, emoji, range);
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
    if (!richEditorRef.current || sendingRef.current) return;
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
    if (!richEditorRef.current || sendingRef.current) return;
    const trimmedHref = linkHref.trim();
    if (!trimmedHref) return;
    if (!isSafeLinkHref(trimmedHref)) {
      setErrorText(
        dashboardLocale === 'en'
          ? 'Invalid link URL. Only http://, https://, or mailto: links are allowed.'
          : '链接地址无效，仅支持 http://、https:// 或 mailto: 链接',
      );
      return;
    }
    const range = resolveValidSavedRange(richEditorRef.current, savedRangeRef.current);
    setErrorText(null);
    applyComposerFormat(richEditorRef.current, 'link', { href: trimmedHref, range });
    syncRichEditor();
    setActivePanel(null);
    setLinkHref('');
  }, [dashboardLocale, linkHref, syncRichEditor]);

  const handleSend = useCallback(async () => {
    if (sendingRef.current || !selectedBridge) return;
    const documentValue = readCurrentDocument();
    const trimmed = documentValue.text.trim();
    const outgoingAttachments = attachmentsRef.current;
    if (!trimmed && outgoingAttachments.length === 0) return;
    if (Array.from(trimmed).length > MAX_COMPOSER_TEXT_LENGTH) {
      setErrorText(tr('bridge.error.maxLength', { max: MAX_COMPOSER_TEXT_LENGTH }));
      return;
    }

    const epoch = sendEpochRef.current;
    draftGenerationRef.current += 1;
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

    const sendController = new AbortController();
    sendAbortRef.current?.abort();
    sendAbortRef.current = sendController;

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
        if (sendEpochRef.current === epoch) {
          if (!shouldRetainClientRequestId('attachment_read_error')) {
            pendingRequestRef.current = null;
          }
          setAttachmentError(tr('bridge.error.readAttachmentFailed'));
        }
        return;
      }
      if (sendEpochRef.current !== epoch || sendController.signal.aborted) return;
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
        signal: sendController.signal,
      });
      if (sendEpochRef.current !== epoch || sendController.signal.aborted) return;
      const body = await response.json().catch(() => ({})) as Record<string, any>;
      if (sendEpochRef.current !== epoch || sendController.signal.aborted) return;
      if (!response.ok || body?.ok !== true) {
        if (isTimeoutOutcome(response.status, body)) {
          if (!shouldRetainClientRequestId('timeout')) {
            pendingRequestRef.current = null;
          }
          setErrorText(tr('bridge.error.unknownDelivery'));
          void onRefreshRef.current?.();
          return;
        }
        if (!shouldRetainClientRequestId('http_error')) {
          pendingRequestRef.current = null;
        }
        const message = typeof body?.message === 'string' && body.message.trim()
          ? body.message.trim()
          : typeof body?.code === 'string' && body.code.trim()
            ? body.code.trim()
            : typeof body?.error === 'string' && body.error.trim()
              ? body.error.trim()
              : tr('bridge.error.sendFailedHttp', { status: response.status });
        setErrorText(message);
        return;
      }

      if (!shouldRetainClientRequestId('success')) {
        pendingRequestRef.current = null;
      }
      draftGenerationRef.current += 1;
      savedRangeRef.current = null;
      setText('');
      setLegacyEmojis([]);
      setTitle('');
      setExpanded(false);
      setFormatOpen(false);
      if (richEditorRef.current) richEditorRef.current.replaceChildren();
      clearAttachments();
      if (replyToMessageId && replyToIdRef.current === replyToMessageId) {
        props.onReplyTargetChange?.(null);
      }
      const sentAt = typeof body.sentAt === 'number' && Number.isFinite(body.sentAt)
        ? body.sentAt
        : Date.now();
      const imageTag = `[${tr('bridge.attachment.image')}]`;
      const attachmentSummary = outgoingAttachments
        .map(attachment => `[${attachment.kind === 'image' ? tr('bridge.attachment.image') : tr('bridge.attachment.file')}] ${attachment.name}`)
        .join('\n');
      const readableText = trimmed.replace(/￼[A-Za-z0-9_-]{8,64}￼/g, imageTag);
      const outgoingContent = [readableText, attachmentSummary].filter(Boolean).join('\n');
      const displayContent = effectiveMention && !hasCurrentBotPill
        ? `@${sessionContext?.botName || 'Bot'} ${outgoingContent}`
        : outgoingContent;
      const safeAvatar = isSafeMediaUrl(selectedBridge.user?.avatarUrl)
        ? selectedBridge.user!.avatarUrl!.trim()
        : undefined;
      props.onMessageSent?.({
        messageId: typeof body.messageId === 'string' && body.messageId ? body.messageId : clientRequestId,
        ...(typeof body.openMessageId === 'string' && body.openMessageId ? { openMessageId: body.openMessageId } : {}),
        senderId: selectedBridge.user?.id || `bridge:${selectedBridge.pluginId}`,
        senderType: 'user',
        senderName: (typeof body.senderName === 'string' && body.senderName)
          || selectedBridge.user?.name
          || selectedBridge.displayName
          || selectedBridge.pluginId,
        ...(safeAvatar ? { senderAvatar: safeAvatar } : {}),
        msgType: 'text',
        content: displayContent,
        ...(replyToMessageId ? { parentId: replyToMessageId } : {}),
        createTime: sentAt,
        _optimistic: true,
        _optimisticAt: Date.now(),
      });
      scheduleBoundedRefresh(epoch);
    } catch {
      if (sendEpochRef.current === epoch && !sendController.signal.aborted) {
        if (!shouldRetainClientRequestId('network_error')) {
          pendingRequestRef.current = null;
        }
        setErrorText(tr('bridge.error.unknownDelivery'));
        void onRefreshRef.current?.();
      }
    } finally {
      if (sendAbortRef.current === sendController) {
        sendAbortRef.current = null;
      }
      if (sendEpochRef.current === epoch) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }, [
    canMention,
    canNativeEmoji,
    canPostTitle,
    canRichText,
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
    tr,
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
    if (sendingRef.current) return;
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
          {tr('bridge.notice.unconfigured', { plugin: pluginLabel })}
        </span>
        <a
          className="user-bridge-config-link"
          href={configHref}
          onClick={() => props.onNavigatePlugin?.()}
        >
          {tr('bridge.notice.configurePlugin')}
        </a>
      </div>
    </>;
  }

  const activeBridge = selectedBridge!;
  const identityName = activeBridge.user?.name || activeBridge.displayName || activeBridge.pluginId;
  const scopeLabel = targetScopeLabel(sessionContext, tr);
  const placeholder = sessionContext?.scope === 'thread'
    ? tr('bridge.placeholder.reply', { scope: scopeLabel, identity: identityName })
    : tr('bridge.placeholder.send', { scope: scopeLabel, identity: identityName });
  const privateView = props.assistantHistory?.view;
  const showPrivateStatus = Boolean(
    assistantEnabled
    && props.assistantOwnerActions
    && mode === 'bridge'
    && privateView?.active
    && ((privateView.active.queued ?? 0) > 0 || privateView.busy || privateView.active.question),
  );
  const modeSwitch = assistantEnabled ? (
    <div className="ub-mode-switch" role="tablist" aria-label={tr('bridge.mode.aria')}>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'bridge'}
        className={mode === 'bridge' ? 'is-active' : ''}
        data-testid="mode-bridge"
        onClick={() => { userSelectedModeRef.current = true; setMode('bridge'); setActivePanel(null); }}
      ><ComposerIcon name="chat" size={14} />{tr('bridge.mode.feishu')}</button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'assistant'}
        className={mode === 'assistant' ? 'is-active' : ''}
        data-testid="mode-assistant"
        onClick={() => { userSelectedModeRef.current = true; setMode('assistant'); setActivePanel(null); }}
      ><ComposerIcon name="assistant" size={14} />{tr('bridge.mode.assistant')}</button>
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
                <span>{privateView?.busy
                  ? tr('bridge.privateStatus.replying', { count: privateView?.active?.queued ?? 0 })
                  : tr('bridge.privateStatus.processing', { count: privateView?.active?.queued ?? 0 })}</span>
                <AssistantQueueStrip history={props.assistantHistory} compact />
              </div>
            ) : null}
            {props.replyTo ? (
              <div className="user-bridge-reply" data-testid="user-bridge-reply">
                <span className="user-bridge-reply-label">{tr('bridge.reply.prefix', { sender: props.replyTo.senderName })}</span>
                <span className="user-bridge-reply-summary">{props.replyTo.summary}</span>
                <button
                  type="button"
                  className="user-bridge-reply-clear"
                  aria-label={tr('bridge.reply.clearAria')}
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
                aria-label={tr('bridge.postTitle.aria')}
                placeholder={tr('bridge.postTitle.placeholder')}
                maxLength={256}
                value={title}
                disabled={sending}
                onChange={event => setTitle(event.currentTarget.value)}
              />
            ) : null}
            {formatOpen && canRichText ? <FormatToolbar onAction={applyFormat} /> : null}
            {attachments.length > 0 ? (
              <div className="user-bridge-attachments" role="group" aria-label={tr('bridge.attachment.listAria')}>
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
                      aria-label={tr('bridge.attachment.removeAria', { name: attachment.name })}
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
                  if (sendingRef.current || sending) {
                    event.preventDefault();
                    return;
                  }
                  const directFiles = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.toLowerCase().startsWith('image/'));
                  const files = directFiles.length > 0 ? directFiles : Array.from(event.clipboardData?.items ?? []).flatMap(item => {
                    if (item.kind !== 'file') return [];
                    const file = item.getAsFile();
                    return file && file.type.toLowerCase().startsWith('image/') ? [file] : [];
                  });
                  if (files.length > 0) {
                    event.preventDefault();
                    if (canImage) {
                      addAttachments(files, 'image');
                    } else {
                      setAttachmentError(tr('bridge.error.imageUnsupported'));
                    }
                    return;
                  }
                  event.preventDefault();
                  const editor = richEditorRef.current;
                  if (!editor) return;
                  const html = event.clipboardData?.getData('text/html') ?? '';
                  const plain = event.clipboardData?.getData('text/plain') ?? '';
                  if (canRichText && html) {
                    const sanitized = sanitizePastedHtml(html, editor.ownerDocument, true);
                    if (sanitized.childNodes.length > 0) {
                      insertComposerFragment(editor, sanitized);
                      syncRichEditor();
                      return;
                    }
                  }
                  if (plain) {
                    insertComposerText(editor, plain);
                    syncRichEditor();
                    return;
                  }
                  if (!canRichText && html) {
                    const sanitizedPlain = sanitizePastedHtml(html, editor.ownerDocument, false);
                    if (sanitizedPlain.childNodes.length > 0) {
                      insertComposerFragment(editor, sanitizedPlain);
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
            <div className="ub-toolbar" role="toolbar" aria-label={tr('bridge.toolbar.aria')}>
              <div className="ub-toolbar-left">
                {mode === 'bridge' ? modeSwitch : null}
                {readyBridges.length > 1 ? (
                  <select
                    className="user-bridge-select"
                    aria-label={tr('bridge.toolbar.selectPluginAria')}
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
                    {isSafeMediaUrl(activeBridge.user?.avatarUrl) ? (
                      <img className="user-bridge-avatar" src={activeBridge.user!.avatarUrl!.trim()} alt="" referrerPolicy="no-referrer" />
                    ) : null}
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
                    aria-label={tr('bridge.format.toolbarAria')}
                    title={tr('bridge.format.toolbarAria')}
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
                  aria-label={tr('bridge.emoji.panelAria')}
                  title={tr('bridge.emoji.panelAria')}
                  data-testid="toggle-emoji"
                  disabled={sending}
                  onMouseDown={event => event.preventDefault()}
                  onClick={openEmojiPanel}
                ><ComposerIcon name="emoji" /></button>
                {canMention ? (
                  <button
                    type="button"
                    className={`ub-tool-button${activePanel === 'mention' ? ' is-active' : ''}`}
                    aria-label={tr('bridge.toolbar.mention')}
                    title={tr('bridge.toolbar.mention')}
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
                  <button type="button" className="ub-tool-button" aria-label={tr('bridge.toolbar.pickImage')} title={tr('bridge.attachment.image')} disabled={sending} onMouseDown={event => event.preventDefault()} onClick={() => imagePickerRef.current?.click()}>
                    <ComposerIcon name="image" />
                  </button>
                ) : null}
                {canFile ? (
                  <button type="button" className="ub-tool-button" aria-label={tr('bridge.toolbar.pickFile')} title={tr('bridge.attachment.file')} disabled={sending} onMouseDown={event => event.preventDefault()} onClick={() => filePickerRef.current?.click()}>
                    <ComposerIcon name="attachment" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`ub-tool-button${expanded ? ' is-active' : ''}`}
                  aria-label={expanded ? tr('bridge.toolbar.collapseAria') : tr('bridge.toolbar.expandAria')}
                  title={expanded ? tr('bridge.toolbar.collapseTitle') : (canPostTitle ? tr('bridge.toolbar.expandPostTitle') : tr('bridge.toolbar.expandAria'))}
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
                  aria-label={sending ? tr('bridge.toolbar.sending') : tr('bridge.toolbar.send')}
                  title={expanded ? tr('bridge.toolbar.sendExpandedTitle') : tr('bridge.toolbar.sendTitle')}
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
