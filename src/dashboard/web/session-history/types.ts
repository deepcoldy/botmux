/**
 * Browser-safe types & formatting helpers for the structured Feishu session
 * history viewer (`src/dashboard/web/session-history/`).
 */

export type HistoryTextStyle = 'bold' | 'italic' | 'underline' | 'lineThrough' | 'code';

export interface HistoryMention {
  key?: string;
  name: string;
  id?: string;
  idType?: string;
  openId?: string;
  appId?: string;
  userId?: string;
  unionId?: string;
}

export interface HistoryReactionOperator {
  id: string;
  type: string;
  name?: string;
}

export interface HistoryReaction {
  emojiType: string;
  count: number;
  operators?: HistoryReactionOperator[];
}

/** Dashboard-local wire contract for user-bridge features reported by status. */
export interface UserBridgeFeatures {
  image?: boolean;
  file?: boolean;
  quote?: boolean;
  react?: boolean;
  mentions?: boolean;
  emojis?: boolean;
  richText?: boolean;
  postTitle?: boolean;
  inlineImages?: boolean;
  endpoints?: {
    members?: string;
    emojis?: string;
    media?: string;
  };
  maxImageBytes?: number;
  maxFileBytes?: number;
  maxAttachments?: number;
}

export interface UserBridgeInfo {
  pluginId: string;
  displayName: string;
  platform: string;
  ready: boolean;
  authenticated: boolean;
  capabilities?: string[];
  features?: UserBridgeFeatures;
  /** Confirmed `#/plugins/...` route only when the plugin provides a dashboard entry. */
  dashboardRoute?: string;
  reason?: string | null;
  detail?: string;
  user?: {
    id: string;
    name: string;
    avatarUrl?: string;
    /** Server-derived only when the id shares the session Bot's app namespace. */
    reactionOpenId?: string;
  };
}

export interface UserBridgeAttachment {
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  dataBase64: string;
  size?: number;
  width?: number;
  height?: number;
  inlineId?: string;
}

export interface UserBridgeMention {
  id: string;
  name: string;
  isAll?: boolean;
}

export interface UserBridgeEmoji {
  key: string;
  label: string;
}

export type UserBridgeEditorType = 'simple' | 'rich' | 'markdown' | 'post';

export interface UserBridgeMember extends UserBridgeMention {
  enName?: string;
  pinyin?: string;
  kind: 'bot' | 'user';
}

export interface UserBridgeEmojiDescriptor extends UserBridgeEmoji {
  iconKey?: string;
  skinKeys?: string[];
}

export interface UserBridgeEmojiGroup {
  id: string;
  keys: string[];
}

export interface UserBridgeReplyTarget {
  messageId: string;
  senderName: string;
  summary: string;
}

export function userBridgeFeatureEnabled(
  bridge: UserBridgeInfo | null | undefined,
  feature: 'image' | 'file' | 'react' | 'quote' | 'mentions' | 'emojis' | 'richText' | 'postTitle' | 'inlineImages',
): boolean {
  if (!bridge?.ready || !bridge.authenticated) return false;
  // Uploads and all v0.3 wire behavior require an explicit runtime opt-in.
  if (feature !== 'react' && feature !== 'quote') return bridge.features?.[feature] === true;
  // v1 already supports replies, and reactions only when the manifest/runtime
  // capability includes react. A features object may narrow those behaviors,
  // but partial feature descriptors must not accidentally disable them.
  if (feature === 'react') {
    return bridge.capabilities?.includes('react') === true && bridge.features?.react !== false;
  }
  return bridge.features?.quote !== false;
}

export interface HistoryCardHeader {
  title: string;
  subtitle?: string;
  template?: string;
  textTags?: Array<{ text: string; color?: string }>;
}

export interface HistoryLocalizedCardBlock {
  kind: 'plain' | 'markdown';
  text: string;
  sourceTag?: string;
  elementId?: string;
}

export interface HistoryLocalizedCardText {
  title?: string;
  blocks: HistoryLocalizedCardBlock[];
  /** True when the localized card contains bot-round confirmation control buttons. */
  isBotRoundControl?: boolean;
}

export interface HistoryCardData {
  schema: '2.0' | '1.0' | 'simplified';
  header?: HistoryCardHeader;
  elements: Record<string, unknown>[];
  source?: 'cache' | 'live' | 'merged';
  localizedText?: { default: HistoryLocalizedCardText; en?: HistoryLocalizedCardText };
  fallbackText?: string;
}

export type HistoryMessagePart =
  | { type: 'title'; text: string }
  | { type: 'paragraph'; children: HistoryMessagePart[] }
  | { type: 'text'; text: string; style?: HistoryTextStyle[] }
  | { type: 'link'; text: string; href: string; style?: HistoryTextStyle[] }
  | { type: 'mention'; name: string; id?: string; key?: string; isAll?: boolean }
  | { type: 'code_block'; code: string; language?: string }
  | { type: 'markdown'; text: string }
  | { type: 'hr' }
  | { type: 'br' }
  | { type: 'image'; imageKey: string; width?: number; height?: number; alt?: string }
  | { type: 'file'; fileKey: string; fileName?: string; fileSize?: number }
  | { type: 'audio'; fileKey: string; durationMs?: number }
  | { type: 'video'; fileKey: string; imageKey?: string; fileName?: string; durationMs?: number }
  | { type: 'sticker'; fileKey: string }
  | { type: 'emotion'; emojiType: string }
  | { type: 'quote'; parentId: string }
  | { type: 'card'; card?: HistoryCardData; fallbackText?: string }
  | { type: 'merge_forward'; messageId: string; title?: string }
  | { type: 'vote'; topic: string; options: string[] }
  | { type: 'share_chat'; chatId?: string; name?: string }
  | { type: 'share_user'; userId?: string; name?: string }
  | { type: 'calendar'; summary: string; startMs?: number; endMs?: number }
  | { type: 'task'; summary: string; dueMs?: number }
  | { type: 'system'; text: string }
  | { type: 'unsupported'; msgType: string; text: string };

export interface HistoryMessageItem {
  messageId?: string;
  senderId?: string;
  senderType?: string;
  senderName?: string;
  senderAvatar?: string;
  avatarUrl?: string;
  senderBotAppId?: string;
  msgType?: string;
  content?: string;
  createTime?: number;
  parts?: HistoryMessagePart[];
  mentions?: HistoryMention[];
  parentId?: string;
  rootId?: string;
  threadId?: string;
  deleted?: boolean;
  updated?: boolean;
  updateTime?: number;
  reactions?: HistoryReaction[];
  /** Completeness of the whole message reaction snapshot, including an empty one. */
  reactionsComplete?: boolean;
  card?: HistoryCardData;
  children?: HistoryMessageItem[];
  /** Live write-through tail not yet confirmed by a remote page. */
  liveTail?: boolean;
  /** Content was masked by the protected-result boundary; never retain old card. */
  protectedRedacted?: boolean;
  /** Mask came only from a temporary chat-wide pending fence; an authoritative
   *  unflagged post-fence page may replace it. */
  protectionFence?: boolean;
}

export interface HistoryState {
  sessionId: string;
  source?: 'local';
  hint?: 'local_history_unavailable';
  loading: boolean;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
  deferredCardCount?: number;
  /** Cold card ids the server did not fully resolve in the first paint; these
   *  must be background-hydrated even if they already carry a partial card. */
  deferredCardIds?: string[];
  messages: HistoryMessageItem[];
  ownerOpenId?: string;
  scope?: 'chat' | 'thread';
  hasMore?: boolean;
  pageToken?: string;
  /** Changes on every explicit open, including same-session close/reopen in one batch. */
  openGeneration?: number;
  /** Daemon live-history revision; unlike lastMessageAt it covers edits/recalls/cards. */
  historyRevision?: number;
  /** Last Dashboard activity token against which this page was remotely read. */
  activityAt?: number;
  /** Daemon-only or otherwise cursor-less pages need one silent live revalidation. */
  needsRevalidate?: boolean;
  error?: string;
  accessError?: { kind: 'sign-in'; loginUrl?: string } | { kind: 'forbidden' };
  staleHint?: { running: string; disk: string };
}

export function rawHtml(html: string): { __html: string } {
  return { __html: html };
}

export function isSafeHttpUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^(https?:|mailto:)/i.test(url.trim());
}

export function mediaProxyUrl(
  sessionId: string,
  messageId: string,
  resourceKey: string,
  type: 'image' | 'file',
  options?: { name?: string; download?: boolean },
): string {
  const params = new URLSearchParams({ type });
  if (options?.name) params.set('name', options.name);
  if (options?.download) params.set('download', '1');
  return `/api/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(messageId)}/${encodeURIComponent(resourceKey)}?${params.toString()}`;
}

export function historyMessageSummary(message: HistoryMessageItem): string {
  const content = String(message.content ?? '').trim();
  if (content) return content.replace(/\s+/g, ' ').slice(0, 240);
  const file = message.parts?.find(part => part.type === 'file' || part.type === 'video');
  if (file && (file.type === 'file' || file.type === 'video') && file.fileName) return file.fileName;
  const labels: Record<string, string> = {
    image: '[图片]',
    file: '[文件]',
    audio: '[语音]',
    media: '[视频]',
    sticker: '[表情]',
    merge_forward: '[合并转发消息]',
    interactive: '[卡片消息]',
  };
  return labels[message.msgType ?? ''] ?? '[消息]';
}

export function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}″`;
}

export function formatShortTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatTimeDivider(ts: number, locale: string = 'zh', nowMs: number = Date.now()): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date(nowMs);
  const hhmm = formatShortTime(ts);

  const sameYear = d.getFullYear() === now.getFullYear();
  const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday = d.getFullYear() === yesterday.getFullYear()
    && d.getMonth() === yesterday.getMonth()
    && d.getDate() === yesterday.getDate();

  if (sameDay) return hhmm;
  if (isYesterday) return locale === 'en' ? `Yesterday ${hhmm}` : `昨天 ${hhmm}`;
  if (sameYear) {
    return locale === 'en'
      ? `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`
      : `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  }
  return locale === 'en'
    ? `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hhmm}`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
}

export const TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;

export function shouldInsertTimeDivider(prev?: HistoryMessageItem, curr?: HistoryMessageItem): boolean {
  const currTime = curr?.createTime;
  if (!currTime || !Number.isFinite(currTime)) return false;
  if (!prev || !prev.createTime || !Number.isFinite(prev.createTime)) return true;
  if (Math.abs(currTime - prev.createTime) >= TIME_DIVIDER_GAP_MS) return true;
  const a = new Date(prev.createTime);
  const b = new Date(currTime);
  return a.getFullYear() !== b.getFullYear() || a.getMonth() !== b.getMonth() || a.getDate() !== b.getDate();
}

const FEISHU_EMOJI_MAP: Record<string, string> = {
  THUMBSUP: '👍',
  THUMBSDOWN: '👎',
  OK: '👌',
  DONE: '✅',
  CHECKMARK: '✔️',
  CROSSMARK: '❌',
  JIAYI: '+1',
  HEART: '❤️',
  LOVE: '😍',
  CLAP: '👏',
  APPLAUSE: '👏',
  SMILE: '😊',
  LAUGH: '😄',
  JOYFUL: '😁',
  LOL: '😂',
  CHUCKLE: '🤭',
  WINK: '😉',
  BLUSH: '😳',
  THINKING: '🤔',
  EYES: '👀',
  FIRE: '🔥',
  PARTY: '🎉',
  ROCKET: '🚀',
  MUSCLE: '💪',
  SALUTE: '🫡',
  THANKS: '🙏',
  FISTBUMP: '🤜',
  FINGERHEART: '🫰',
  ROSE: '🌹',
  COFFEE: '☕',
  BEER: '🍺',
  CAKE: '🎂',
  GIFT: '🎁',
  SPARKLES: '✨',
  STAR: '⭐',
  TROPHY: '🏆',
  HUNDRED: '💯',
  '100': '💯',
  CRY: '😢',
  SOB: '😭',
  SURPRISED: '😮',
  SHOCKED: '😱',
  SWEAT: '😅',
  FACEPALM: '🤦',
  ANGRY: '😠',
  SKULL: '💀',
  LIGHTBULB: '💡',
  PIN: '📌',
  WARNING: '⚠️',
  QUESTION: '❓',
  EXCLAMATION: '❗',
  GET: '✅',
  ONIT: '🏃',
  ONE: '1️⃣',
  TWO: '2️⃣',
  THREE: '3️⃣',
};

export function emojiGlyphForType(emojiType: string): string {
  const key = emojiType.trim().toUpperCase();
  return FEISHU_EMOJI_MAP[key] ?? emojiType;
}
