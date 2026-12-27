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
export const PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_RAW_TEXT_LENGTH = PLUGIN_IM_USER_BRIDGE_INBOUND_RESPONSE_MAX_BYTES;

/** Cap model-bound text by Unicode code points; never split a surrogate pair. */
export function truncateInboundTextForModel(
  text: string,
  maxCodePoints: number = PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
): string {
  if (maxCodePoints <= 0) return '';
  if (text.length <= maxCodePoints) return text;
  let count = 0;
  let index = 0;
  while (index < text.length && count < maxCodePoints) {
    const code = text.codePointAt(index)!;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return index < text.length ? text.slice(0, index) : text;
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
const MAX_CAPABILITIES_ARRAY_LENGTH = PLUGIN_IM_USER_BRIDGE_CAPABILITIES.length * 4;
const MAX_SANITIZE_INPUT_LENGTH = 65_536;
const MAX_URL_DECODE_ROUNDS = 2;
const MAX_BRIDGE_IDENTIFIER_LENGTH = 256;
const MAX_ATTACHMENT_NAME_RAW_LENGTH = 1024;
const MAX_ATTACHMENT_MIME_RAW_LENGTH = 512;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const WHITESPACE_OR_CONTROL_CHAR_RE = /[\s\u0000-\u001f\u007f]/;
const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: '$1 [REDACTED]' },
  {
    re: /(["']?)\b(token|secret|password|passwd|cookie|set-cookie|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?key|client[_-]?secret|app[_-]?secret|private[_-]?key|access[_-]?key|secret[_-]?key|credential)(["']?)\s*([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
    replacement: '$1$2$3$4[REDACTED]',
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
  if (typeof raw !== 'string' || maxLength <= 0) return undefined;
  const scanBound = Math.max(maxLength + 4096, MAX_SANITIZE_INPUT_LENGTH);
  const boundedRaw = raw.length > scanBound ? truncateInboundTextForModel(raw, scanBound) : raw;
  let text = boundedRaw.replace(CONTROL_CHAR_RE, ' ').trim();
  if (!text) return undefined;
  for (const secret of secretsToRedact) {
    if (secret && secret.length >= 8 && text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  for (const { re, replacement } of SECRET_PATTERNS) {
    text = text.replace(re, replacement);
  }
  return truncateInboundTextForModel(text, maxLength);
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

function safeDecodeUriComponentOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed percent-encoding (e.g. `%ZZ` mixed with `%67`) must not abort
    // decoding valid percent-encoded segments in the same URL component.
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  }
}

function decodeUrlVariantsBounded(raw: string, maxRounds: number = MAX_URL_DECODE_ROUNDS): string[] {
  const variants: string[] = [raw];
  let current = raw;
  for (let round = 0; round < maxRounds; round += 1) {
    const decoded = safeDecodeUriComponentOnce(current);
    if (decoded === current) break;
    variants.push(decoded);
    current = decoded;
  }
  return variants;
}

function containsEncodedSecretValue(value: string, secretsToRedact: readonly string[]): boolean {
  for (const variant of decodeUrlVariantsBounded(value)) {
    if (containsSecretValue(variant, secretsToRedact)) return true;
  }
  return false;
}

function isSensitiveOrSecretUrlParam(
  paramName: string,
  paramValue: string,
  secretsToRedact: readonly string[],
): boolean {
  for (const nameVariant of decodeUrlVariantsBounded(paramName)) {
    if (isSensitiveUrlParamName(nameVariant) || containsSecretValue(nameVariant, secretsToRedact)) {
      return true;
    }
  }
  return containsEncodedSecretValue(paramValue, secretsToRedact);
}

export function sanitizeAvatarUrl(raw: unknown, secretsToRedact: readonly string[] = []): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (containsSecretValue(trimmed, secretsToRedact)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (containsEncodedSecretValue(parsed.pathname, secretsToRedact)) {
      return undefined;
    }
    for (const [paramName, paramValue] of parsed.searchParams.entries()) {
      if (isSensitiveOrSecretUrlParam(paramName, paramValue, secretsToRedact)) {
        return undefined;
      }
    }
    if (parsed.search.length > 1) {
      for (const queryVariant of decodeUrlVariantsBounded(parsed.search.slice(1))) {
        if (containsSecretValue(queryVariant, secretsToRedact)) {
          return undefined;
        }
        const queryParams = new URLSearchParams(queryVariant);
        for (const [paramName, paramValue] of queryParams.entries()) {
          if (isSensitiveOrSecretUrlParam(paramName, paramValue, secretsToRedact)) {
            return undefined;
          }
        }
      }
    }
    if (parsed.hash.length > 1) {
      const rawFragment = parsed.hash.slice(1);
      for (const fragmentVariant of decodeUrlVariantsBounded(rawFragment)) {
        if (containsSecretValue(fragmentVariant, secretsToRedact)) {
          return undefined;
        }
        const hashParams = new URLSearchParams(fragmentVariant);
        for (const [paramName, paramValue] of hashParams.entries()) {
          if (isSensitiveOrSecretUrlParam(paramName, paramValue, secretsToRedact)) {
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

  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || raw.capabilities.length > MAX_CAPABILITIES_ARRAY_LENGTH) {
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
  if (!seenCapabilities.has('status') || !seenCapabilities.has('send')) {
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
  const send = validateStrictPluginHttpPath(raw.endpoints.send, {
    allowRoot: false,
    allowTrailingSlash: false,
    errorCode: 'invalid_plugin_im_user_bridge_endpoint',
  });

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
    send,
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
   * Lark userId returned by `/agent/v1/me`, not an `ou_` open_id. History
   * reaction operators are `ou_` open_ids scoped to the Dashboard's Lark Bot
   * App, so the two namespaces are not guaranteed to match. The Dashboard
   * only treats an `ou_`-shaped bridge id as directly comparable to history
   * operators; otherwise add/remove toggles are reconciled with component-local
   * round tracking rather than guessing ownership.
   */
  id: string;
  name: string;
  avatarUrl?: string;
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

export interface ImUserBridgePluginStatusResponse {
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
  key?: string;
  isSelf?: boolean;
}

export interface ImUserBridgeInboundMessage {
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
  chatName?: string;
  isExternal: boolean;
  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;
  sender: ImUserBridgeInboundSender;
  mentions: ImUserBridgeInboundMention[];
  text: string;
  hasAttachments: boolean;
  createdAtMs: number;
}

export interface ImUserBridgeInboundPollRequest {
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
}

export interface ImUserBridgeReactSuccessResponse {
  ok: true;
}

export interface ImUserBridgePluginErrorBody {
  ok: false;
  code: string;
  message: string;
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

function clampPositiveInt(value: unknown, fallback: number, upperBound: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(upperBound, Math.max(1, Math.floor(value)));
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
  const maxAttachments = clampPositiveInt(
    features?.maxAttachments,
    PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS,
    PLUGIN_IM_USER_BRIDGE_MAX_ATTACHMENTS,
  );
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
        || entry.inlineId.length !== 36
        || !PLUGIN_IM_USER_BRIDGE_INLINE_ID_RE.test(entry.inlineId)
      ) {
        return { ok: false, code: 'invalid_attachment_inline_id' };
      }
      if (features && features.inlineImages !== true) {
        return { ok: false, code: 'attachment_inline_image_unsupported' };
      }
    }
    if (
      typeof entry.name !== 'string'
      || entry.name.length > MAX_ATTACHMENT_NAME_RAW_LENGTH
      || ATTACHMENT_NAME_UNSAFE_RE.test(entry.name)
    ) {
      return { ok: false, code: 'invalid_attachment_name' };
    }
    const name = entry.name.trim();
    if (!name || name === '.' || name === '..' || Array.from(name).length > 255) {
      return { ok: false, code: 'invalid_attachment_name' };
    }
    if (typeof entry.mimeType !== 'string' || entry.mimeType.length > MAX_ATTACHMENT_MIME_RAW_LENGTH) {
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
      ? clampPositiveInt(features?.maxImageBytes, PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES, PLUGIN_IM_USER_BRIDGE_MAX_IMAGE_BYTES)
      : clampPositiveInt(features?.maxFileBytes, PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES, PLUGIN_IM_USER_BRIDGE_MAX_FILE_BYTES);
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
    if (id && name) {
      user = { id, name, ...(avatarUrl ? { avatarUrl } : {}) };
    }
  }

  const declaredSet = new Set(declaredCapabilities);
  let capabilities: PluginImUserBridgeCapability[] | undefined;
  if (Array.isArray(raw.capabilities)) {
    const filtered: PluginImUserBridgeCapability[] = [];
    for (const item of raw.capabilities.slice(0, MAX_CAPABILITIES_ARRAY_LENGTH)) {
      if (typeof item === 'string' && declaredSet.has(item as PluginImUserBridgeCapability)) {
        const cap = item as PluginImUserBridgeCapability;
        if (!filtered.includes(cap)) filtered.push(cap);
      }
    }
    capabilities = filtered;
  }

  const detail = sanitizeBridgeText(raw.detail, 512, secretsToRedact);
  const features = parseFeatures(raw.features);

  return {
    ok: true,
    platform,
    ready: raw.ready,
    authenticated: raw.authenticated,
    ...(reason !== undefined ? { reason } : {}),
    ...(user ? { user } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(features ? { features } : {}),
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
  if (typeof raw !== 'string' || !raw || raw.length > maxLength || raw !== raw.trim()) return undefined;
  return /[\u0000-\u001f\u007f]/.test(raw) ? undefined : raw;
}

function parseStrictProtocolIdentifier(
  raw: unknown,
  maxLength: number,
  secretsToRedact: readonly string[] = [],
): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength) return undefined;
  if (WHITESPACE_OR_CONTROL_CHAR_RE.test(raw)) return undefined;
  if (containsSecretValue(raw, secretsToRedact)) return undefined;
  return raw;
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
  if (typeof record.isExternal !== 'boolean' || typeof record.hasAttachments !== 'boolean') invalid();
  if (typeof record.createdAtMs !== 'number' || !Number.isSafeInteger(record.createdAtMs) || record.createdAtMs <= 0) invalid();
  const rawText = record.text;
  if (typeof rawText !== 'string'
      || rawText.length > PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_RAW_TEXT_LENGTH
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
    ...(chatName ? { chatName } : {}),
    isExternal: record.isExternal as boolean,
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
  return {
    platform: raw.platform,
    sessionId,
    since,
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
      messages.push(parseImUserBridgeInboundMessage(message, secretsToRedact));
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
  const messageId = parseStrictProtocolIdentifier(raw.messageId, MAX_BRIDGE_IDENTIFIER_LENGTH, secretsToRedact);
  if (!messageId) {
    throw new Error('invalid_plugin_im_user_bridge_send_response');
  }
  let openMessageId: string | undefined;
  if (raw.openMessageId !== undefined) {
    openMessageId = parseStrictProtocolIdentifier(raw.openMessageId, MAX_BRIDGE_IDENTIFIER_LENGTH, secretsToRedact);
    if (!openMessageId) {
      throw new Error('invalid_plugin_im_user_bridge_send_response');
    }
  }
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

export function parseImUserBridgeReactResponse(raw: unknown): ImUserBridgeReactSuccessResponse {
  if (!isPlainObject(raw) || raw.ok !== true) {
    throw new Error('invalid_plugin_im_user_bridge_react_response');
  }
  return { ok: true };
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
    return { ok: false, code, message };
  }
  return { ok: false, code: fallbackCode, message: fallbackMessage };
}
