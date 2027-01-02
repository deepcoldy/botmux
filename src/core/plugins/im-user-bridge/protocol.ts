import type {
  PluginImUserBridgeCapability,
  PluginImUserBridgeContribution,
  PluginImUserBridgeEndpoints,
} from '../types.js';
import { validateStrictPluginHttpPath } from '../webhooks/protocol.js';

export const PLUGIN_IM_USER_BRIDGE_SCHEMA_VERSION = 1;
export const PLUGIN_IM_USER_BRIDGE_TOKEN_ENV = 'BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN';
export const PLUGIN_IM_USER_BRIDGE_PLATFORM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const PLUGIN_IM_USER_BRIDGE_CAPABILITIES = ['status', 'send', 'react', 'inbound'] as const;
export const PLUGIN_IM_USER_BRIDGE_MAX_PLATFORMS = 16;
export const PLUGIN_IM_USER_BRIDGE_STATUS_TIMEOUT_MS = 3_000;
export const PLUGIN_IM_USER_BRIDGE_SEND_TIMEOUT_MS = 15_000;
export const PLUGIN_IM_USER_BRIDGE_SEND_WITH_ATTACHMENTS_TIMEOUT_MS = 40_000;
export const PLUGIN_IM_USER_BRIDGE_REACT_TIMEOUT_MS = 10_000;
export const PLUGIN_IM_USER_BRIDGE_INBOUND_TIMEOUT_GRACE_MS = 10_000;
export const PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_WAIT_SEC = 60;
export const PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_MESSAGES = 100;
export const PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES = 128 * 1024;
export const PLUGIN_IM_USER_BRIDGE_ATTACHMENT_REQUEST_MAX_BYTES = 38 * 1024 * 1024;
export const PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES = 64 * 1024;
export const PLUGIN_IM_USER_BRIDGE_INBOUND_RESPONSE_MAX_BYTES = 1024 * 1024;
export const PLUGIN_IM_USER_BRIDGE_MAX_TEXT_LENGTH = 8_000;
// Inbound chat commonly carries logs and source excerpts that exceed the
// composer limit. The parser keeps the full text for dedup/signature/command
// classification (the whole response stays byte-capped); this is the code-point
// cap applied only to the model-facing prompt, truncating without splitting a
// surrogate pair.
export const PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH = 64_000;

/** Cap model-bound text by Unicode code points; never split a surrogate pair. */
export function truncateInboundTextForModel(
  text: string,
  maxCodePoints: number = PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
): string {
  const codePoints = Array.from(text);
  return codePoints.length > maxCodePoints ? codePoints.slice(0, maxCodePoints).join('') : text;
}

export const PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES = 7 * 1024 * 1024;
export const PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS = 5;
export const PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024;
export const PLUGIN_IM_USER_BRIDGE_MAX_TITLE_LENGTH = 256;
export const PLUGIN_IM_USER_BRIDGE_MAX_MENTIONS = 50;
export const PLUGIN_IM_USER_BRIDGE_MAX_EMOJIS = 100;
export const PLUGIN_IM_USER_BRIDGE_MAX_MEMBERS = 500;
export const PLUGIN_IM_USER_BRIDGE_MAX_MEMBER_QUERY_LENGTH = 128;
export const PLUGIN_IM_USER_BRIDGE_MAX_MEMBER_LIMIT = 100;
export const PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES = 512 * 1024;
export const PLUGIN_IM_USER_BRIDGE_OPERATION_TIMEOUT_MS = 10_000;
export const PLUGIN_IM_USER_BRIDGE_RUNTIME_ENDPOINT_PREFIX = '/botmux/im-user-bridge/';
export const PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_KEY_RE = /^emoji_[A-Za-z0-9._-]{1,120}\.(?:png|webp|gif|jpg|jpeg)$/i;
// Inline image ids are RFC-4122 UUIDs end-to-end: the Dashboard composer
// generates UUIDv4 and the upstream Open Lark ComposedImageSchema.id plus the
// placeholder grammar (U+FFFC + 36 hex/hyphen chars + U+FFFC) enforce the
// same shape. Case-insensitive to match Zod's z.string().uuid(); the composer
// emits lowercase.
export const PLUGIN_IM_USER_BRIDGE_INLINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CAPABILITY_SET: ReadonlySet<string> = new Set(PLUGIN_IM_USER_BRIDGE_CAPABILITIES);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: '$1 [REDACTED]' },
  {
    re: /\b(token|secret|password|passwd|cookie|set-cookie|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?key|credential)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    replacement: '$1$2[REDACTED]',
  },
  // Lark tenant / user / app access tokens (`t-...`, `u-...`) and common opaque API keys (`sk-...`).
  { re: /\b(?:t|u)-[A-Za-z0-9._-]{16,}\b/g, replacement: '[REDACTED]' },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED]' },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isValidImUserBridgeEmojiMediaKey(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_KEY_RE.test(value);
}

export function isValidImUserBridgePlatform(value: unknown): value is string {
  return typeof value === 'string'
    && value === value.trim()
    && PLUGIN_IM_USER_BRIDGE_PLATFORM_RE.test(value);
}

/**
 * Redact any known secret or credential-like substring and strip control chars
 * from text returned by a plugin before forwarding it to logs or the Dashboard.
 */
export function sanitizeBridgeText(
  raw: unknown,
  maxLength: number,
  secretsToRedact: readonly string[] = [],
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let text = raw.replace(CONTROL_CHAR_RE, ' ').trim();
  if (!text) return undefined;
  for (const secret of secretsToRedact) {
    if (secret && secret.length >= 8 && text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  for (const { re, replacement } of SECRET_PATTERNS) {
    text = text.replace(re, replacement);
  }
  const chars = Array.from(text);
  if (chars.length > maxLength) {
    return chars.slice(0, maxLength).join('');
  }
  return text;
}

const SENSITIVE_URL_PARAM_WORDS: ReadonlySet<string> = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'passwd',
  'password',
  'pwd',
  'cookie',
  'cookies',
  'auth',
  'authorization',
  'bearer',
  'jwt',
  'sig',
  'sign',
  'signature',
  'apikey',
  'key',
  'session',
  'sid',
  'credential',
  'credentials',
  'cred',
  'creds',
  'oauth',
  'ticket',
]);

const SENSITIVE_URL_PARAM_COMPOUNDS: ReadonlySet<string> = new Set([
  'apikey',
  'authtoken',
  'idtoken',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'csrftoken',
  'jwttoken',
  'clientsecret',
  'appsecret',
  'accesskey',
  'secretkey',
  'sessionid',
  'sessionkey',
  'authkey',
  'authcode',
  'authheader',
  'privatekey',
  'signkey',
]);

function splitUrlParamNameTokens(rawName: string): string[] {
  // Split acronym + word boundaries (`APIKey` -> `API_Key`, `IDToken` -> `ID_Token`),
  // lower/digit-to-upper camelCase (`authToken` -> `auth_Token`, `oauth2Token` -> `oauth2_Token`),
  // then split on any non-alphanumeric separator (`_`, `-`, `.`, `[`, `]`, `:`, `/`).
  const separated = rawName
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return separated
    .split(/[^A-Za-z0-9]+/)
    .map(token => token.toLowerCase())
    .filter(Boolean);
}

export function isSensitiveUrlParamName(paramName: string): boolean {
  const lower = paramName.trim().toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_URL_PARAM_WORDS.has(lower) || SENSITIVE_URL_PARAM_COMPOUNDS.has(lower)) {
    return true;
  }
  const tokens = splitUrlParamNameTokens(paramName);
  if (tokens.some(token => SENSITIVE_URL_PARAM_WORDS.has(token) || SENSITIVE_URL_PARAM_COMPOUNDS.has(token))) {
    return true;
  }
  const compact = tokens.join('');
  return SENSITIVE_URL_PARAM_WORDS.has(compact) || SENSITIVE_URL_PARAM_COMPOUNDS.has(compact);
}

function containsSecretValue(value: string, secretsToRedact: readonly string[]): boolean {
  for (const secret of secretsToRedact) {
    if (secret && secret.length >= 8 && value.includes(secret)) return true;
  }
  for (const { re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(value)) return true;
  }
  return false;
}

function sanitizeAvatarUrl(raw: unknown, secretsToRedact: readonly string[] = []): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (containsSecretValue(trimmed, secretsToRedact)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    for (const [paramName, paramValue] of parsed.searchParams.entries()) {
      if (isSensitiveUrlParamName(paramName) || containsSecretValue(paramValue, secretsToRedact)) {
        return undefined;
      }
    }
    if (parsed.hash.length > 1) {
      const rawFragment = parsed.hash.slice(1);
      let decodedFragment = rawFragment;
      try {
        decodedFragment = decodeURIComponent(rawFragment);
      } catch {
        // Malformed percent encoding: fall back to raw fragment so checks still run safely.
      }
      if (containsSecretValue(decodedFragment, secretsToRedact)) {
        return undefined;
      }
      const candidates = decodedFragment === rawFragment ? [rawFragment] : [rawFragment, decodedFragment];
      for (const candidate of candidates) {
        const hashParams = new URLSearchParams(candidate);
        for (const [paramName, paramValue] of hashParams.entries()) {
          if (isSensitiveUrlParamName(paramName) || containsSecretValue(paramValue, secretsToRedact)) {
            return undefined;
          }
        }
      }
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Parse and validate `dist/im-user-bridge/index.json` (used both at install
 * scan time and as defense-in-depth runtime re-validation in the gateway).
 */
export function parsePluginImUserBridgeContribution(raw: unknown): PluginImUserBridgeContribution {
  if (!isPlainObject(raw)) throw new Error('invalid_plugin_im_user_bridge');
  if (raw.schemaVersion !== PLUGIN_IM_USER_BRIDGE_SCHEMA_VERSION) {
    throw new Error('invalid_plugin_im_user_bridge_schema');
  }

  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0) {
    throw new Error('invalid_plugin_im_user_bridge_platforms');
  }
  if (raw.platforms.length > PLUGIN_IM_USER_BRIDGE_MAX_PLATFORMS) {
    throw new Error('plugin_im_user_bridge_platforms_too_many');
  }
  const platforms: string[] = [];
  const seenPlatforms = new Set<string>();
  for (const entry of raw.platforms) {
    if (!isValidImUserBridgePlatform(entry)) {
      throw new Error('invalid_plugin_im_user_bridge_platform');
    }
    if (!seenPlatforms.has(entry)) {
      seenPlatforms.add(entry);
      platforms.push(entry);
    }
  }

  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0) {
    throw new Error('invalid_plugin_im_user_bridge_capabilities');
  }
  const capabilities: PluginImUserBridgeCapability[] = [];
  const seenCapabilities = new Set<PluginImUserBridgeCapability>();
  for (const entry of raw.capabilities) {
    if (typeof entry !== 'string' || !CAPABILITY_SET.has(entry)) {
      throw new Error('invalid_plugin_im_user_bridge_capability');
    }
    const capability = entry as PluginImUserBridgeCapability;
    if (!seenCapabilities.has(capability)) {
      seenCapabilities.add(capability);
      capabilities.push(capability);
    }
  }
  if (!seenCapabilities.has('status') || !(seenCapabilities.has('send') || seenCapabilities.has('inbound'))) {
    throw new Error('plugin_im_user_bridge_required_capabilities_missing');
  }

  if (!isPlainObject(raw.endpoints)) {
    throw new Error('invalid_plugin_im_user_bridge_endpoints');
  }
  const status = validateStrictPluginHttpPath(raw.endpoints.status, {
    allowRoot: false,
    allowTrailingSlash: false,
    errorCode: 'invalid_plugin_im_user_bridge_endpoint',
  });
  const send = seenCapabilities.has('send') || raw.endpoints.send !== undefined
    ? validateStrictPluginHttpPath(raw.endpoints.send, {
      allowRoot: false,
      allowTrailingSlash: false,
      errorCode: 'invalid_plugin_im_user_bridge_endpoint',
    }) : undefined;

  let react: string | undefined;
  if (seenCapabilities.has('react')) {
    if (raw.endpoints.react === undefined) {
      throw new Error('plugin_im_user_bridge_react_endpoint_required');
    }
    react = validateStrictPluginHttpPath(raw.endpoints.react, {
      allowRoot: false,
      allowTrailingSlash: false,
      errorCode: 'invalid_plugin_im_user_bridge_endpoint',
    });
  } else if (raw.endpoints.react !== undefined) {
    react = validateStrictPluginHttpPath(raw.endpoints.react, {
      allowRoot: false,
      allowTrailingSlash: false,
      errorCode: 'invalid_plugin_im_user_bridge_endpoint',
    });
  }

  let inboundPoll: string | undefined;
  if (seenCapabilities.has('inbound')) {
    if (raw.endpoints.inboundPoll === undefined) {
      throw new Error('plugin_im_user_bridge_inbound_endpoint_required');
    }
    inboundPoll = validateStrictPluginHttpPath(raw.endpoints.inboundPoll, {
      allowRoot: false,
      allowTrailingSlash: false,
      errorCode: 'invalid_plugin_im_user_bridge_endpoint',
    });
  } else if (raw.endpoints.inboundPoll !== undefined) {
    inboundPoll = validateStrictPluginHttpPath(raw.endpoints.inboundPoll, {
      allowRoot: false,
      allowTrailingSlash: false,
      errorCode: 'invalid_plugin_im_user_bridge_endpoint',
    });
  }

  const endpoints: PluginImUserBridgeEndpoints = {
    status,
    ...(send !== undefined ? { send } : {}),
    ...(react !== undefined ? { react } : {}),
    ...(inboundPoll !== undefined ? { inboundPoll } : {}),
  };

  return {
    schemaVersion: 1,
    platforms,
    capabilities,
    endpoints,
  };
}

export interface ImUserBridgeUserInfo {
  /**
   * Identifier of the authenticated user in the bridge plugin's own identity
   * namespace. For the generic Open Lark user-side bridge this is the numeric
   * Lark userId returned by `/agent/v1/me`, not an `ou_` open_id.
   */
  id: string;
  name: string;
  avatarUrl?: string;
  /**
   * App that issued an `ou_` id. The Dashboard compares this with the session
   * Bot's app before deriving `reactionOpenId`; an `ou_` prefix alone is not
   * cross-application identity evidence.
   */
  openIdAppId?: string;
  /** Dashboard-only output; plugin input is never trusted to supply this. */
  reactionOpenId?: string;
}

export interface ImUserBridgeRuntimeEndpoints {
  members?: string;
  emojis?: string;
  media?: string;
}

export interface ImUserBridgeFeatures {
  image?: boolean;
  file?: boolean;
  quote?: boolean;
  react?: boolean;
  mentions?: boolean;
  emojis?: boolean;
  richText?: boolean;
  postTitle?: boolean;
  inlineImages?: boolean;
  endpoints?: ImUserBridgeRuntimeEndpoints;
  maxImageBytes?: number;
  maxFileBytes?: number;
  maxAttachments?: number;
}

export type ImUserBridgeEditorType = 'simple' | 'rich' | 'markdown' | 'post';

export interface ImUserBridgeMention {
  id: string;
  name: string;
  isAll?: boolean;
}

export interface ImUserBridgeEmoji {
  key: string;
  label: string;
}

export interface ImUserBridgeMember {
  id: string;
  name: string;
  enName?: string;
  pinyin?: string;
  kind: 'bot' | 'user';
}

export interface ImUserBridgeMembersRequest {
  platform: string;
  sessionId: string;
  chatId: string;
  scope: 'thread' | 'chat';
  chatType: 'group' | 'p2p';
  q?: string;
  limit?: number;
}

export interface ImUserBridgeMembersResponse {
  ok: true;
  members: ImUserBridgeMember[];
  supportsMentionAll: boolean;
}

export interface ImUserBridgeEmojiDescriptor extends ImUserBridgeEmoji {
  iconKey?: string;
  skinKeys?: string[];
}

export interface ImUserBridgeEmojiGroup {
  id: string;
  keys: string[];
}

export type ImUserBridgeEmojiMediaContentType = 'image/png' | 'image/webp' | 'image/gif' | 'image/jpeg';

export interface ImUserBridgeEmojisResponse {
  ok: true;
  emojis: ImUserBridgeEmojiDescriptor[];
  groups: ImUserBridgeEmojiGroup[];
}

export interface ImUserBridgeAttachment {
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  /** Standard base64 without a data-URL prefix. */
  dataBase64: string;
  size?: number;
  width?: number;
  height?: number;
  /** Composer-local identifier used to place an image inline in rich content. */
  inlineId?: string;
}

export type ImUserBridgeAttachmentParseResult =
  | { ok: true; value?: ImUserBridgeAttachment[] }
  | { ok: false; code: string };

export interface ImUserBridgeInboundPolicy {
  groupScope: 'allowlist' | 'all_internal';
  dmScope: 'allowlist' | 'owner_self_only' | 'all_internal_human';
  hasSelfChat: boolean;
  excludedCount: number;
  triggerPrefixes: string[];
}

export interface ImUserBridgeEffectivePolicy {
  version: 1;
  groupScope: ImUserBridgeInboundPolicy['groupScope'] | 'disabled';
  dmScope: ImUserBridgeInboundPolicy['dmScope'] | 'disabled' | 'inherit';
  excludeChatIds: string[];
  allowChatIds: string[];
  triggerPrefixes: string[];
  groupTriggerPrefixes?: string[];
  dmTriggerPrefixes?: string[];
  groupRequirePrefix?: boolean;
  dmRequirePrefix?: boolean;
}

export interface ImUserBridgePluginStatusResponse {
  policy?: ImUserBridgeInboundPolicy;
  ok: true;
  platform: string;
  ready: boolean;
  authenticated: boolean;
  reason?: string | null;
  user?: ImUserBridgeUserInfo;
  capabilities?: PluginImUserBridgeCapability[];
  features?: ImUserBridgeFeatures;
  detail?: string;
}

export interface ImUserBridgeMessageAnchor {
  createTimeMs?: number;
  senderName?: string;
  textSnippet?: string;
}

export interface ImUserBridgeMentionBot {
  enabled: boolean;
  botName?: string;
  botOpenId?: string;
  appId?: string;
}

export interface ImUserBridgeSendRequest {
  platform: string;
  sessionId: string;
  chatId: string;
  scope: 'thread' | 'chat';
  rootMessageId?: string;
  rootMessageAnchor?: ImUserBridgeMessageAnchor;
  replyToMessageId?: string;
  replyToAnchor?: ImUserBridgeMessageAnchor;
  text: string;
  editorType?: ImUserBridgeEditorType;
  title?: string;
  mentions?: ImUserBridgeMention[];
  emojis?: ImUserBridgeEmoji[];
  attachments?: ImUserBridgeAttachment[];
  mentionBot?: ImUserBridgeMentionBot;
  clientRequestId?: string;
}

export interface ImUserBridgeSendSuccessResponse {
  ok: true;
  platform: string;
  /** Provider-native message id (a numeric feed message id for Open Lark user-side bridges). */
  messageId: string;
  openMessageId?: string;
  senderName?: string;
  sentAt?: number;
}

export interface ImUserBridgeInboundIdentity {
  userId?: string;
  openId?: string;
  unionId?: string;
  name?: string;
}

export interface ImUserBridgeInboundSender extends ImUserBridgeInboundIdentity {
  senderType: string;
  /** Authenticated by the bridge itself: this message was sent by the bridged owner. */
  isSelf: boolean;
}

export interface ImUserBridgeInboundMention extends ImUserBridgeInboundIdentity {
  /** Verified provider placeholder immediately after the authored prefix. */
  afterPrefix?: true;
  key?: string;
  isSelf?: boolean;
}

export interface ImUserBridgeQuotedMessageContext {
  messageId: string;
  chatId: string;
  text: string;
  senderOpenId?: string;
  senderName?: string;
}

export interface ImUserBridgeInboundMessage {
  /** True for a relay/forward, irrespective of its rendered body. */
  forwarded?: boolean;
  /** Stable provider event identity. When an Open Lark event id is available,
   * use the same value as Bot WS header.event_id for cross-transport dedup. */
  eventId: string;
  providerMessageId: string;
  openMessageId?: string;
  /** Preferred routing id. Implementations may set this to openChatId or providerChatId. */
  chatId: string;
  providerChatId: string;
  openChatId?: string;
  chatType: 'group' | 'p2p';
  chatMode: 'group' | 'topic' | 'direct';
  /** Present only for an explicitly opted-in, provider-verified self DM. */
  ownerSelfChat?: { chatId: string; peerOpenId: string };
  p2pPeer?: { chatId: string; peerOpenId: string; isOwnerSelfChat: boolean; isExternal: boolean };
  /** Wire post for pre-claim echo and opening-address evidence. Never sent to the model. */
  postContent?: string;
  chatName?: string;
  isExternal: boolean;
  rootMessageId?: string;
  parentMessageId?: string;
  /** Host-only visible quote ID preserved before native topic-root routing
   * normalization. Generic plugin wire deliberately drops this field. */
  nativeQuotedMessageId?: string;
  /** Internal native user-token, same-chat quote summary. Generic plugin wire
   * deliberately drops this field; only the host poller may attach it. */
  quotedMessage?: ImUserBridgeQuotedMessageContext;
  threadId?: string;
  /** Internal native-poller proof that this message is the verified topic root.
   * Generic bridge wire and Bot WS events never supply this marker. */
  nativeTopicRoot?: true;
  sender: ImUserBridgeInboundSender;
  mentions: ImUserBridgeInboundMention[];
  text: string;
  hasAttachments: boolean;
  createdAtMs: number;
}

export interface ImUserBridgeInboundPollRequest {
  effectivePolicy?: ImUserBridgeEffectivePolicy;
  platform: string;
  sessionId: string;
  /** Opaque server cursor, or the special initial value `now` to skip history. */
  since: string;
  waitSec: number;
  limit?: number;
}

export interface ImUserBridgeInboundPollResponse {
  ok: true;
  platform: string;
  /** Cursor to pass as `since` on the next request, including when messages is empty. */
  cursor: string;
  self: ImUserBridgeInboundIdentity;
  messages: ImUserBridgeInboundMessage[];
  /** Malformed entries isolated from this batch; never includes message content. */
  droppedCount?: number;
}

export interface ImUserBridgeReactRequest {
  platform: string;
  chatId: string;
  messageId: string;
  messageAnchor?: ImUserBridgeMessageAnchor;
  emojiType: string;
  action?: 'add' | 'remove';
  /** Opaque provider handle. Only remove a reaction created by this bridge. */
  reactionId?: string;
  /** Stable caller-owned key for idempotent adds and late cleanup. */
  turnKey?: string;
}

export interface ImUserBridgeReactSuccessResponse {
  ok: true;
  reactionId?: string;
}

export interface ImUserBridgePluginErrorBody {
  ok: false;
  code: string;
  message: string;
  retryAfterMs?: number;
}

export const PLUGIN_IM_USER_BRIDGE_MAX_RETRY_AFTER_MS = 300_000;

export class ImUserBridgePollError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(code: string, options: { status?: number; retryAfterMs?: number } = {}) {
    super(code);
    this.name = 'ImUserBridgePollError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

const ATTACHMENT_NAME_UNSAFE_RE = /[\u0000-\u001f\u007f/\\:]/;
const MIME_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

function parseRuntimeEndpoint(raw: unknown): string | undefined {
  try {
    const endpoint = validateStrictPluginHttpPath(raw, {
      allowRoot: false,
      allowTrailingSlash: false,
      errorCode: 'invalid_plugin_im_user_bridge_runtime_endpoint',
    });
    return endpoint.startsWith(PLUGIN_IM_USER_BRIDGE_RUNTIME_ENDPOINT_PREFIX) ? endpoint : undefined;
  } catch {
    return undefined;
  }
}

function parseFeatures(raw: unknown): ImUserBridgeFeatures | undefined {
  if (!isPlainObject(raw)) return undefined;
  const features: ImUserBridgeFeatures = {};
  for (const key of [
    'image',
    'file',
    'quote',
    'react',
    'mentions',
    'emojis',
    'richText',
    'postTitle',
    'inlineImages',
  ] as const) {
    if (typeof raw[key] === 'boolean') features[key] = raw[key];
  }
  if (isPlainObject(raw.endpoints)) {
    const endpoints: ImUserBridgeRuntimeEndpoints = {};
    for (const key of ['members', 'emojis', 'media'] as const) {
      const endpoint = parseRuntimeEndpoint(raw.endpoints[key]);
      if (endpoint) endpoints[key] = endpoint;
    }
    if (Object.keys(endpoints).length > 0) features.endpoints = endpoints;
  }
  const limits = [
    ['maxImageBytes', PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES],
    ['maxFileBytes', PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES],
    ['maxAttachments', PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS],
  ] as const;
  for (const [key, upperBound] of limits) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      features[key] = Math.min(upperBound, Math.max(1, Math.floor(value)));
    }
  }
  return Object.keys(features).length > 0 ? features : undefined;
}

function isStandardBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const dataLength = value.length - padding;
  for (let index = 0; index < dataLength; index += 1) {
    const code = value.charCodeAt(index);
    const valid = (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57)
      || code === 43
      || code === 47;
    if (!valid) return false;
  }
  for (let index = dataLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return false;
  }
  return true;
}

/**
 * Validate attachment metadata and standard base64 without decoding the payload.
 * Passing a features object additionally enforces the selected plugin's runtime
 * capability advertisement; omitting it applies only the protocol-wide bounds.
 */
export function parseImUserBridgeAttachments(
  raw: unknown,
  features?: ImUserBridgeFeatures,
): ImUserBridgeAttachmentParseResult {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, code: 'invalid_attachments' };
  const maxAttachments = features?.maxAttachments ?? PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS;
  if (raw.length > maxAttachments) return { ok: false, code: 'too_many_attachments' };

  const attachments: ImUserBridgeAttachment[] = [];
  let totalBytes = 0;
  for (const entry of raw) {
    if (!isPlainObject(entry) || (entry.kind !== 'image' && entry.kind !== 'file')) {
      return { ok: false, code: 'invalid_attachment' };
    }
    const kind = entry.kind;
    if (features && kind === 'image' && features.image !== true) {
      return { ok: false, code: 'attachment_image_unsupported' };
    }
    if (features && kind === 'file' && features.file !== true) {
      return { ok: false, code: 'attachment_file_unsupported' };
    }
    if (entry.inlineId !== undefined) {
      if (
        kind !== 'image'
        || typeof entry.inlineId !== 'string'
        || !PLUGIN_IM_USER_BRIDGE_INLINE_ID_RE.test(entry.inlineId)
      ) {
        return { ok: false, code: 'invalid_attachment_inline_id' };
      }
      if (features && features.inlineImages !== true) {
        return { ok: false, code: 'attachment_inline_image_unsupported' };
      }
    }
    if (typeof entry.name !== 'string' || ATTACHMENT_NAME_UNSAFE_RE.test(entry.name)) {
      return { ok: false, code: 'invalid_attachment_name' };
    }
    const name = entry.name.trim();
    if (!name || name === '.' || name === '..' || Array.from(name).length > 255) {
      return { ok: false, code: 'invalid_attachment_name' };
    }
    if (typeof entry.mimeType !== 'string') {
      return { ok: false, code: 'invalid_attachment_mime_type' };
    }
    const mimeType = entry.mimeType.trim().toLowerCase();
    if (!MIME_TYPE_RE.test(mimeType) || (kind === 'image' && !mimeType.startsWith('image/'))) {
      return { ok: false, code: 'invalid_attachment_mime_type' };
    }
    if (typeof entry.dataBase64 !== 'string' || !entry.dataBase64) {
      return { ok: false, code: 'invalid_attachment_base64' };
    }

    const kindLimit = kind === 'image'
      ? features?.maxImageBytes ?? PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES
      : features?.maxFileBytes ?? PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES;
    if (entry.dataBase64.length > 4 * Math.ceil(kindLimit / 3)) {
      return { ok: false, code: 'attachment_too_large' };
    }
    if (!isStandardBase64(entry.dataBase64)) {
      return { ok: false, code: 'invalid_attachment_base64' };
    }
    const padding = entry.dataBase64.endsWith('==') ? 2 : entry.dataBase64.endsWith('=') ? 1 : 0;
    const decodedBytes = entry.dataBase64.length / 4 * 3 - padding;
    if (!Number.isSafeInteger(decodedBytes) || decodedBytes <= 0) {
      return { ok: false, code: 'invalid_attachment_base64' };
    }
    if (decodedBytes > kindLimit) return { ok: false, code: 'attachment_too_large' };
    totalBytes += decodedBytes;
    if (totalBytes > PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENT_TOTAL_BYTES) {
      return { ok: false, code: 'attachments_total_too_large' };
    }
    if (entry.size !== undefined && (
      typeof entry.size !== 'number'
      || !Number.isSafeInteger(entry.size)
      || entry.size !== decodedBytes
    )) {
      return { ok: false, code: 'invalid_attachment_size' };
    }
    for (const dimension of ['width', 'height'] as const) {
      const value = entry[dimension];
      if (value !== undefined && (
        kind !== 'image'
        || typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < 1
        || value > 100_000
      )) {
        return { ok: false, code: 'invalid_attachment_dimensions' };
      }
    }

    attachments.push({
      kind,
      name,
      mimeType,
      dataBase64: entry.dataBase64,
      ...(entry.size !== undefined ? { size: decodedBytes } : {}),
      ...(entry.width !== undefined ? { width: entry.width as number } : {}),
      ...(entry.height !== undefined ? { height: entry.height as number } : {}),
      ...(entry.inlineId !== undefined ? { inlineId: entry.inlineId as string } : {}),
    });
  }
  return { ok: true, value: attachments };
}

export function parseImUserBridgeStatusResponse(
  raw: unknown,
  expectedPlatform: string,
  declaredCapabilities: readonly PluginImUserBridgeCapability[],
  secretsToRedact: readonly string[] = [],
): ImUserBridgePluginStatusResponse {
  if (!isPlainObject(raw) || raw.ok !== true) {
    throw new Error('invalid_plugin_im_user_bridge_status_response');
  }
  if (raw.platform !== undefined && raw.platform !== expectedPlatform) {
    throw new Error('plugin_im_user_bridge_platform_mismatch');
  }
  const platform = expectedPlatform;
  if (typeof raw.ready !== 'boolean' || typeof raw.authenticated !== 'boolean') {
    throw new Error('invalid_plugin_im_user_bridge_status_response');
  }

  let reason: string | null | undefined;
  if (raw.reason === null) {
    reason = null;
  } else if (raw.reason !== undefined) {
    reason = sanitizeBridgeText(raw.reason, 256, secretsToRedact) ?? null;
  }

  let user: ImUserBridgeUserInfo | undefined;
  if (isPlainObject(raw.user)) {
    const id = sanitizeBridgeText(raw.user.id, 128, secretsToRedact);
    const name = sanitizeBridgeText(raw.user.name, 128, secretsToRedact);
    const avatarUrl = sanitizeAvatarUrl(raw.user.avatarUrl, secretsToRedact);
    const rawOpenIdAppId = sanitizeBridgeText(raw.user.openIdAppId, 128, secretsToRedact);
    const openIdAppId = rawOpenIdAppId && /^cli_[A-Za-z0-9_-]+$/.test(rawOpenIdAppId)
      ? rawOpenIdAppId
      : undefined;
    if (id && name) {
      // reactionOpenId is deliberately not parsed from plugin input. The
      // Dashboard derives it only after comparing openIdAppId with the session.
      user = { id, name, ...(avatarUrl ? { avatarUrl } : {}), ...(openIdAppId ? { openIdAppId } : {}) };
    }
  }

  const declaredSet = new Set(declaredCapabilities);
  let capabilities: PluginImUserBridgeCapability[] | undefined;
  if (raw.capabilities !== undefined && !Array.isArray(raw.capabilities)) {
    throw new Error('invalid_plugin_im_user_bridge_capabilities');
  }
  if (Array.isArray(raw.capabilities)) {
    const filtered: PluginImUserBridgeCapability[] = [];
    for (const item of raw.capabilities) {
      if (typeof item === 'string' && declaredSet.has(item as PluginImUserBridgeCapability)) {
        const cap = item as PluginImUserBridgeCapability;
        if (!filtered.includes(cap)) filtered.push(cap);
      }
    }
    if (!filtered.includes('status') || !(filtered.includes('send') || filtered.includes('inbound'))) {
      throw new Error('plugin_im_user_bridge_required_capabilities_missing');
    }
    capabilities = filtered;
  }

  const detail = sanitizeBridgeText(raw.detail, 512, secretsToRedact);
  const features = parseFeatures(raw.features);
  const p = raw.policy;
  let policy: ImUserBridgeInboundPolicy | undefined;
  if (isPlainObject(p) && (p.groupScope === 'allowlist' || p.groupScope === 'all_internal')
      && (p.dmScope === 'allowlist' || p.dmScope === 'owner_self_only' || p.dmScope === 'all_internal_human')
      && typeof p.hasSelfChat === 'boolean' && typeof p.excludedCount === 'number'
      && Number.isSafeInteger(p.excludedCount) && p.excludedCount >= 0 && Array.isArray(p.triggerPrefixes)) {
    policy = { groupScope: p.groupScope, dmScope: p.dmScope, hasSelfChat: p.hasSelfChat, excludedCount: p.excludedCount,
      triggerPrefixes: p.triggerPrefixes.filter((v): v is string => typeof v === 'string'
        && /^\S{1,32}$/u.test(v) && !/^(?:oc|ou|on|om|cli)_/i.test(v) && sanitizeBridgeText(v, 32, secretsToRedact) === v) };
  }

  return {
    ok: true,
    platform,
    ready: raw.ready,
    authenticated: raw.authenticated,
    ...(reason !== undefined ? { reason } : {}),
    ...(user ? { user } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(features ? { features } : {}),
    ...(policy ? { policy } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function parseImUserBridgeMembersResponse(
  raw: unknown,
  expectedPlatform: string,
  chatType: 'group' | 'p2p',
  secretsToRedact: readonly string[] = [],
): ImUserBridgeMembersResponse {
  if (!isPlainObject(raw) || raw.ok !== true || !Array.isArray(raw.members)) {
    throw new Error('invalid_plugin_im_user_bridge_members_response');
  }
  if (raw.platform !== undefined && raw.platform !== expectedPlatform) {
    throw new Error('plugin_im_user_bridge_platform_mismatch');
  }
  const members: ImUserBridgeMember[] = [];
  const seen = new Set<string>();
  for (const entry of raw.members.slice(0, PLUGIN_IM_USER_BRIDGE_MAX_MEMBERS)) {
    if (!isPlainObject(entry) || (entry.kind !== 'bot' && entry.kind !== 'user')) continue;
    const id = sanitizeBridgeText(entry.id, 128, secretsToRedact);
    const name = sanitizeBridgeText(entry.name, 128, secretsToRedact);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const enName = sanitizeBridgeText(entry.enName, 128, secretsToRedact);
    const pinyin = sanitizeBridgeText(entry.pinyin, 128, secretsToRedact);
    members.push({
      id,
      name,
      ...(enName ? { enName } : {}),
      ...(pinyin ? { pinyin } : {}),
      kind: entry.kind,
    });
  }
  return {
    ok: true,
    members,
    supportsMentionAll: chatType !== 'p2p' && raw.supportsMentionAll === true,
  };
}

export function parseImUserBridgeEmojisResponse(
  raw: unknown,
  expectedPlatform: string,
  secretsToRedact: readonly string[] = [],
): ImUserBridgeEmojisResponse {
  if (!isPlainObject(raw) || raw.ok !== true || !Array.isArray(raw.emojis)) {
    throw new Error('invalid_plugin_im_user_bridge_emojis_response');
  }
  if (raw.platform !== undefined && raw.platform !== expectedPlatform) {
    throw new Error('plugin_im_user_bridge_platform_mismatch');
  }
  const emojis: ImUserBridgeEmojiDescriptor[] = [];
  const seenKeys = new Set<string>();
  for (const entry of raw.emojis.slice(0, 500)) {
    if (!isPlainObject(entry)) continue;
    const key = sanitizeBridgeText(entry.key, 128, secretsToRedact);
    const label = sanitizeBridgeText(entry.label, 128, secretsToRedact);
    if (!key || !label || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const iconKey = sanitizeBridgeText(entry.iconKey, 128, secretsToRedact);
    const skinKeys = Array.isArray(entry.skinKeys)
      ? [...new Set(entry.skinKeys
          .slice(0, 16)
          .map(value => sanitizeBridgeText(value, 128, secretsToRedact))
          .filter((value): value is string => Boolean(value)))]
      : undefined;
    emojis.push({
      key,
      label,
      ...(iconKey ? { iconKey } : {}),
      ...(skinKeys && skinKeys.length > 0 ? { skinKeys } : {}),
    });
  }
  const groups: ImUserBridgeEmojiGroup[] = [];
  const seenGroups = new Set<string>();
  if (Array.isArray(raw.groups)) {
    for (const entry of raw.groups.slice(0, 50)) {
      if (!isPlainObject(entry) || !Array.isArray(entry.keys)) continue;
      const id = sanitizeBridgeText(entry.id, 128, secretsToRedact);
      if (!id || seenGroups.has(id)) continue;
      const keys = [...new Set(entry.keys
        .slice(0, 1_000)
        .map(value => sanitizeBridgeText(value, 128, secretsToRedact))
        .filter((value): value is string => Boolean(value) && seenKeys.has(value as string)))];
      seenGroups.add(id);
      groups.push({ id, keys });
    }
  }
  return { ok: true, emojis, groups };
}

export function isValidImUserBridgeChatId(value: unknown): value is string {
  return typeof value === 'string'
    && (/^oc_[A-Za-z0-9_-]{1,251}$/.test(value) || /^[1-9]\d{0,31}$/.test(value));
}

export function isValidImUserBridgeMessageId(value: unknown): value is string {
  return typeof value === 'string'
    && (/^om_[A-Za-z0-9_-]{1,251}$/.test(value) || /^[1-9]\d{0,31}$/.test(value));
}

function strictProtocolText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || raw.length > maxLength) return undefined;
  return /[\u0000-\u001f\u007f]/.test(raw) ? undefined : raw;
}

function parseInboundIdentity(
  raw: unknown,
  secretsToRedact: readonly string[],
): ImUserBridgeInboundIdentity | undefined {
  if (!isPlainObject(raw)) return undefined;
  const identity: ImUserBridgeInboundIdentity = {};
  for (const key of ['userId', 'openId', 'unionId'] as const) {
    if (raw[key] === undefined) continue;
    const value = strictProtocolText(raw[key], 128);
    if (!value) throw new Error('invalid_plugin_im_user_bridge_inbound_identity');
    identity[key] = value;
  }
  const name = sanitizeBridgeText(raw.name, 128, secretsToRedact);
  if (name) identity.name = name;
  return identity;
}

export function parseImUserBridgeInboundMessage(
  raw: unknown,
  secretsToRedact: readonly string[] = [],
): ImUserBridgeInboundMessage {
  const invalid = (): never => { throw new Error('invalid_plugin_im_user_bridge_inbound_message'); };
  if (!isPlainObject(raw)) invalid();
  const record = raw as Record<string, unknown>;
  const eventId = strictProtocolText(record.eventId, 256);
  const providerMessageId = isValidImUserBridgeMessageId(record.providerMessageId) ? record.providerMessageId : undefined;
  const providerChatId = isValidImUserBridgeChatId(record.providerChatId) ? record.providerChatId : undefined;
  const chatId = isValidImUserBridgeChatId(record.chatId) ? record.chatId : undefined;
  if (!eventId || !providerMessageId || !providerChatId || !chatId) invalid();
  if (record.openMessageId !== undefined && !isValidImUserBridgeMessageId(record.openMessageId)) invalid();
  if (record.openChatId !== undefined && !isValidImUserBridgeChatId(record.openChatId)) invalid();
  for (const key of ['rootMessageId', 'parentMessageId'] as const) {
    if (record[key] !== undefined && !isValidImUserBridgeMessageId(record[key])) invalid();
  }
  if ((record.chatType !== 'group' && record.chatType !== 'p2p')
      || (record.chatMode !== 'group' && record.chatMode !== 'topic' && record.chatMode !== 'direct')
      || (record.chatType === 'p2p' ? record.chatMode !== 'direct' : record.chatMode === 'direct')) invalid();
  if (record.forwarded !== undefined && typeof record.forwarded !== 'boolean') invalid();
  if (typeof record.isExternal !== 'boolean' || typeof record.hasAttachments !== 'boolean') invalid();
  if (typeof record.createdAtMs !== 'number' || !Number.isSafeInteger(record.createdAtMs) || record.createdAtMs <= 0) invalid();
  const rawText = record.text;
  if (typeof rawText !== 'string'
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(rawText)) invalid();
  // Keep the full text here: dedup fingerprints, owner-signature detection and
  // pause/resume command classification must see the complete original. The
  // model-facing prompt is capped separately by truncateInboundTextForModel().
  const text = rawText as string;
  const rawSender = record.sender;
  if (!isPlainObject(rawSender) || typeof rawSender.isSelf !== 'boolean') invalid();
  const senderRecord = rawSender as Record<string, unknown>;
  const senderIdentity = parseInboundIdentity(senderRecord, secretsToRedact);
  const senderType = strictProtocolText(senderRecord.senderType, 32);
  if (!senderIdentity || !senderType) invalid();
  let ownerSelfChat: ImUserBridgeInboundMessage['ownerSelfChat'];
  if (record.ownerSelfChat !== undefined) {
    const peer = record.ownerSelfChat;
    if (!isPlainObject(peer) || record.chatType !== 'p2p' || !chatId?.startsWith('oc_')
        || peer.chatId !== chatId || typeof peer.peerOpenId !== 'string'
        || !/^ou_[\w-]{1,125}$/.test(peer.peerOpenId) || peer.peerOpenId !== senderIdentity?.openId) {
      return invalid();
    }
    ownerSelfChat = { chatId, peerOpenId: peer.peerOpenId };
  }
  let p2pPeer: ImUserBridgeInboundMessage['p2pPeer'];
  if (record.p2pPeer !== undefined) {
    const peer = record.p2pPeer;
    if (!isPlainObject(peer) || record.chatType !== 'p2p'
        || typeof peer.isExternal !== 'boolean' || peer.isExternal !== record.isExternal
        || (record.isExternal === true && !!ownerSelfChat)
        || !chatId?.startsWith('oc_') || peer.chatId !== chatId || providerChatId !== chatId
        || (record.openChatId !== undefined && record.openChatId !== chatId)
        || typeof peer.peerOpenId !== 'string' || !/^ou_[\w-]{1,125}$/.test(peer.peerOpenId)
        || senderType !== 'user' || senderIdentity?.openId !== peer.peerOpenId
        || peer.isOwnerSelfChat !== !!ownerSelfChat || senderRecord.isSelf !== peer.isOwnerSelfChat) return invalid();
    p2pPeer = { chatId, peerOpenId: peer.peerOpenId, isOwnerSelfChat: !!ownerSelfChat,
      isExternal: record.isExternal as boolean };
  }
  if (!Array.isArray(record.mentions) || record.mentions.length > PLUGIN_IM_USER_BRIDGE_MAX_MENTIONS) invalid();
  const rawMentions = record.mentions as unknown[];
  const mentions = rawMentions.map(entry => {
    if (!isPlainObject(entry) || (entry.isSelf !== undefined && typeof entry.isSelf !== 'boolean')) invalid();
    const mentionRecord = entry as Record<string, unknown>;
    const identity = parseInboundIdentity(mentionRecord, secretsToRedact);
    if (!identity) invalid();
    const key = strictProtocolText(mentionRecord.key, 256);
    if (mentionRecord.key !== undefined && !key) invalid();
    return {
      ...identity,
      ...(key ? { key } : {}),
      ...(mentionRecord.afterPrefix === true && key ? { afterPrefix: true as const } : {}),
      ...(mentionRecord.isSelf !== undefined ? { isSelf: mentionRecord.isSelf as boolean } : {}),
    };
  });
  const chatName = sanitizeBridgeText(record.chatName, 256, secretsToRedact);
  const threadId = strictProtocolText(record.threadId, 256);
  if (record.threadId !== undefined && !threadId) invalid();
  return {
    eventId: eventId!,
    providerMessageId: providerMessageId!,
    ...(record.openMessageId !== undefined ? { openMessageId: record.openMessageId as string } : {}),
    chatId: chatId!,
    providerChatId: providerChatId!,
    ...(record.openChatId !== undefined ? { openChatId: record.openChatId as string } : {}),
    chatType: record.chatType as 'group' | 'p2p',
    chatMode: record.chatMode as 'group' | 'topic' | 'direct',
    ...(ownerSelfChat ? { ownerSelfChat } : {}),
    ...(p2pPeer ? { p2pPeer } : {}),
    // Opening-at order is also required when the sender is authenticated by a
    // matching owner openId rather than the bridge's isSelf marker. The bounded
    // bridge response already caps this field; it is never exposed to the model.
    ...(typeof record.postContent === 'string' ? { postContent: record.postContent } : {}),
    ...(chatName ? { chatName } : {}),
    isExternal: record.isExternal as boolean,
    ...(record.forwarded === true ? { forwarded: true } : {}),
    ...(record.rootMessageId !== undefined ? { rootMessageId: record.rootMessageId as string } : {}),
    ...(record.parentMessageId !== undefined ? { parentMessageId: record.parentMessageId as string } : {}),
    ...(threadId ? { threadId } : {}),
    sender: { ...senderIdentity!, senderType: senderType!, isSelf: senderRecord.isSelf as boolean },
    mentions,
    text,
    hasAttachments: record.hasAttachments as boolean,
    createdAtMs: record.createdAtMs as number,
  };
}

/** Wire-valid trigger token for v1 effective policies. Reserved approval
 * commands and invisible control/format characters cannot be prefixes. */
export function isValidEffectivePolicyPrefix(value: unknown): value is string {
  return typeof value === 'string'
    && /^\S{1,32}$/u.test(value)
    && !/[\p{Cc}\p{Cf}]/u.test(value)
    && !/^\/(ok|reject|cancel)$/i.test(value);
}

export function parseImUserBridgeInboundPollRequest(raw: unknown): ImUserBridgeInboundPollRequest {
  if (!isPlainObject(raw) || !isValidImUserBridgePlatform(raw.platform)) {
    throw new Error('invalid_plugin_im_user_bridge_inbound_request');
  }
  const sessionId = strictProtocolText(raw.sessionId, 256);
  const since = strictProtocolText(raw.since, 512);
  if (!sessionId || !since || typeof raw.waitSec !== 'number'
      || !Number.isSafeInteger(raw.waitSec) || raw.waitSec < 0
      || raw.waitSec > PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_WAIT_SEC) {
    throw new Error('invalid_plugin_im_user_bridge_inbound_request');
  }
  if (raw.limit !== undefined && (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit)
      || raw.limit < 1 || raw.limit > PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_MESSAGES)) {
    throw new Error('invalid_plugin_im_user_bridge_inbound_request');
  }
  const p = raw.effectivePolicy;
  let effectivePolicy: ImUserBridgeEffectivePolicy | undefined;
  if (p !== undefined) {
    const chatIds = (value: unknown): value is string[] => Array.isArray(value)
      && value.every(id => typeof id === 'string' && /^oc_[\w-]{1,251}$/.test(id));
    const prefixes = (value: unknown): value is string[] => Array.isArray(value)
      && value.every(isValidEffectivePolicyPrefix);
    if (!isPlainObject(p) || p.version !== 1
        || (p.groupScope !== 'allowlist' && p.groupScope !== 'all_internal' && p.groupScope !== 'disabled')
        || (p.dmScope !== 'owner_self_only' && p.dmScope !== 'allowlist' && p.dmScope !== 'all_internal_human'
          && p.dmScope !== 'inherit' && p.dmScope !== 'disabled')
        || !chatIds(p.excludeChatIds) || !chatIds(p.allowChatIds) || !prefixes(p.triggerPrefixes)) {
      throw new Error('invalid_plugin_im_user_bridge_inbound_request');
    }
    effectivePolicy = { version: 1, groupScope: p.groupScope, dmScope: p.dmScope,
      excludeChatIds: p.excludeChatIds, allowChatIds: p.allowChatIds, triggerPrefixes: p.triggerPrefixes };
    for (const key of ['groupTriggerPrefixes', 'dmTriggerPrefixes'] as const) {
      if (!(key in p)) continue;
      const value = p[key];
      if (!prefixes(value)) throw new Error('invalid_plugin_im_user_bridge_inbound_request');
      effectivePolicy[key] = value;
    }
    for (const key of ['groupRequirePrefix', 'dmRequirePrefix'] as const) {
      if (!(key in p)) continue;
      const value = p[key];
      if (typeof value !== 'boolean') throw new Error('invalid_plugin_im_user_bridge_inbound_request');
      effectivePolicy[key] = value;
    }
  }
  return {
    platform: raw.platform,
    sessionId,
    since,
    ...(effectivePolicy ? { effectivePolicy } : {}),
    waitSec: raw.waitSec,
    ...(raw.limit !== undefined ? { limit: raw.limit as number } : {}),
  };
}

export function parseImUserBridgeInboundPollResponse(
  raw: unknown,
  expectedPlatform: string,
  secretsToRedact: readonly string[] = [],
): ImUserBridgeInboundPollResponse {
  if (!isPlainObject(raw) || raw.ok !== true) {
    throw new Error('invalid_plugin_im_user_bridge_inbound_response');
  }
  if (raw.platform !== undefined && raw.platform !== expectedPlatform) {
    throw new Error('plugin_im_user_bridge_platform_mismatch');
  }
  const cursor = strictProtocolText(raw.cursor, 512);
  const self = parseInboundIdentity(raw.self, secretsToRedact);
  if (!cursor || !self || !(self.userId || self.openId || self.unionId) || !Array.isArray(raw.messages)
      || raw.messages.length > PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_MESSAGES) {
    throw new Error('invalid_plugin_im_user_bridge_inbound_response');
  }
  const messages: ImUserBridgeInboundMessage[] = [];
  let droppedCount = 0;
  for (const message of raw.messages) {
    try {
      const parsed = parseImUserBridgeInboundMessage(message, secretsToRedact);
      if (parsed.p2pPeer && (!self.openId || parsed.p2pPeer.isOwnerSelfChat !== (parsed.p2pPeer.peerOpenId === self.openId))) {
        throw new Error('inconsistent_p2p_peer');
      }
      messages.push(parsed);
    } catch {
      // A malformed entry must not hold the batch cursor at the same poison
      // message forever. Diagnostics stay numeric: never log untrusted content.
      droppedCount += 1;
    }
  }
  return {
    ok: true,
    platform: expectedPlatform,
    cursor,
    self,
    messages,
    ...(droppedCount > 0 ? { droppedCount } : {}),
  };
}

export function parseImUserBridgeSendResponse(
  raw: unknown,
  expectedPlatform: string,
  secretsToRedact: readonly string[] = [],
): ImUserBridgeSendSuccessResponse {
  if (!isPlainObject(raw) || raw.ok !== true) {
    throw new Error('invalid_plugin_im_user_bridge_send_response');
  }
  if (raw.platform !== undefined && raw.platform !== expectedPlatform) {
    throw new Error('plugin_im_user_bridge_platform_mismatch');
  }
  const platform = expectedPlatform;
  const messageId = sanitizeBridgeText(raw.messageId, 256, secretsToRedact);
  if (!messageId) {
    throw new Error('invalid_plugin_im_user_bridge_send_response');
  }
  const openMessageId = sanitizeBridgeText(raw.openMessageId, 256, secretsToRedact);
  const senderName = sanitizeBridgeText(raw.senderName, 128, secretsToRedact);
  const sentAt = typeof raw.sentAt === 'number' && Number.isFinite(raw.sentAt) && raw.sentAt > 0
    ? Math.floor(raw.sentAt)
    : undefined;

  return {
    ok: true,
    platform,
    messageId,
    ...(openMessageId ? { openMessageId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(sentAt !== undefined ? { sentAt } : {}),
  };
}

export function parseImUserBridgeReactResponse(raw: unknown, secrets: readonly string[] = []): ImUserBridgeReactSuccessResponse {
  if (!isPlainObject(raw) || raw.ok !== true) {
    throw new Error('invalid_plugin_im_user_bridge_react_response');
  }
  if (raw.reactionId === undefined) return { ok: true };
  if (typeof raw.reactionId !== 'string' || !/^[\w-][\w.:-]{0,510}={0,2}$/.test(raw.reactionId)
      || containsSecretValue(raw.reactionId, secrets)) {
    throw new Error('invalid_plugin_im_user_bridge_reaction_id');
  }
  return { ok: true, reactionId: raw.reactionId };
}

function clampRetryAfterMs(ms: number): number {
  return Math.min(PLUGIN_IM_USER_BRIDGE_MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(ms)));
}

/** Parse bounded retry delay (`0..300_000` ms) from error JSON `retryAfterMs`
 * (preferred) or HTTP `Retry-After` header (delta-seconds or HTTP-date). */
export function parseImUserBridgeRetryAfterMs(
  rawBody: unknown,
  retryAfterHeader?: string | null,
  nowMs: number = Date.now(),
): number | undefined {
  if (isPlainObject(rawBody)) {
    const rawDelay = rawBody.retryAfterMs;
    if (typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay >= 0) {
      return clampRetryAfterMs(rawDelay);
    }
  }
  if (typeof retryAfterHeader === 'string') {
    const trimmed = retryAfterHeader.trim();
    if (trimmed) {
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const seconds = Number(trimmed);
        if (Number.isFinite(seconds) && seconds >= 0) {
          return clampRetryAfterMs(seconds * 1_000);
        }
      } else {
        const targetMs = Date.parse(trimmed);
        if (Number.isFinite(targetMs)) {
          return clampRetryAfterMs(targetMs - nowMs);
        }
      }
    }
  }
  return undefined;
}

export function parseImUserBridgeErrorBody(
  raw: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  secretsToRedact: readonly string[] = [],
): ImUserBridgePluginErrorBody {
  if (isPlainObject(raw) && raw.ok === false) {
    const rawCode = typeof raw.code === 'string' ? raw.code.trim() : '';
    const codeSafe = SAFE_CODE_RE.test(rawCode)
      && !containsSecretValue(rawCode, secretsToRedact)
      && sanitizeBridgeText(rawCode, 80, secretsToRedact) === rawCode;
    const code = codeSafe ? rawCode : fallbackCode;
    const message = sanitizeBridgeText(raw.message, 256, secretsToRedact) ?? fallbackMessage;
    const retryAfterMs = parseImUserBridgeRetryAfterMs(raw);
    return {
      ok: false,
      code,
      message,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return { ok: false, code: fallbackCode, message: fallbackMessage };
}
