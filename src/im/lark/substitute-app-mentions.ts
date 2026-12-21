import { setTimeout as delay } from 'node:timers/promises';
import { LARK_CODE_MESSAGE_BEING_SENT, structuredLarkCode } from './lark-errors.js';
import { getMessageDetail } from './client.js';
import {
  extractMentionIdentities, mentionAppId, mentionOpenId, resolvePostBody, type MentionIdentity,
} from './message-parser.js';
import { logger } from '../../utils/logger.js';

const SUPPORTED_TYPES = new Set(['text', 'post']);
const APP_ID = /^cli_[a-z0-9]+$/;
// Not JSON-serializable and not reachable from event content, so senders cannot forge it.
const VERIFIED_APP_IDS = Symbol('substituteVerifiedAppIds');

/** One @ in the event, as seen by this app. `key` is absent for post inline
 *  at-nodes when the event's mentions[] is empty. */
type EventMention = { key?: string; openId: string };
type RestMention = { key: string; openId?: string; appId?: string };

/** Mention identities for substitute matching, plus App IDs that
 *  resolveSubstituteAppMentions verified for this message object. */
export function substituteMentionIdentities(message: any): MentionIdentity[] {
  const mentions = extractMentionIdentities(message);
  const verified: Map<string, string> | undefined = message?.[VERIFIED_APP_IDS];
  if (!verified) return mentions;
  return mentions.map(mention => {
    const appId = !mention.appId && mention.openId ? verified.get(mention.openId) : undefined;
    return appId ? { ...mention, appId } : mention;
  });
}

type RetryErrorLayer = {
  code?: unknown;
  name?: unknown;
  status?: unknown;
  message?: unknown;
  response?: { status?: unknown; headers?: Record<string, unknown> };
  cause?: unknown;
};

// Walk the bounded cause chain: the SDK/axios can wrap a transport failure,
// and an outer code/status must not mask an inner signal.
function retryErrorLayers(error: unknown): RetryErrorLayer[] {
  const layers: RetryErrorLayer[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth++) {
    const layer = current as RetryErrorLayer;
    layers.push(layer);
    current = layer.cause;
  }
  return layers;
}

// Mirror the transport-code classification in client.ts: only STRING system /
// undici codes are transport codes. A numeric `.code` such as a DOMException
// legacy code (TimeoutError → 23) must not be read as a Lark business code.
const TRANSPORT_CODES = new Set([
  'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ENOTFOUND', 'ERR_NETWORK',
]);
// Text shapes for layers that dropped the structured code. Combines the
// system/undici code tokens, Axios's canonical messages (`Network Error`,
// `timeout of 2000ms exceeded`), and unambiguous socket phrases. A bare
// `timeout` word is deliberately NOT matched: a generic Error whose message is
// only "timeout" is an unspecified API failure and stays fail-closed.
const TRANSPORT_TEXT_RE = /\b(?:ECONNABORTED|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|ENOTFOUND|ERR_NETWORK|UND_ERR_[A-Z0-9_]+)\b|socket hang up|socket disconnected|connection (?:reset|refused|timed out|closed)|network error|timeout of \d+ms exceeded|fetch failed/i;

function isTransportCode(code: unknown): code is string {
  return typeof code === 'string' && (TRANSPORT_CODES.has(code.toUpperCase()) || /^UND_ERR_[A-Z0-9_]+$/.test(code.toUpperCase()));
}

function layerStatus(layer: RetryErrorLayer): number | undefined {
  const status = layer?.response?.status ?? layer?.status;
  return typeof status === 'number' ? status : undefined;
}

// Do not replay permission failures, rate limits or a successful read that
// disagrees with the event. Only retry an inconclusive transport / pending read.
//
// Precedence matters: an explicit deny (Retry-After / 401 / 403 / 429) anywhere
// on the chain wins, because permission/rate verdicts are deterministic. Then
// positive transient signals are collected from every layer. A numeric Lark
// business code is only consulted after the precise transport/timeout signals,
// so a DOMException code 23 or an outer business code cannot mask them.
function retryReason(error: unknown): string | undefined {
  const layers = retryErrorLayers(error);

  if (layers.some(layer => layer?.response?.headers?.['retry-after'] != null)) return;
  if (layers.some(layer => [401, 403, 429].includes(layerStatus(layer) ?? -1))) return;

  const gateway = layers.find(layer => [502, 503, 504].includes(layerStatus(layer) ?? -1));
  if (gateway) return 'gateway';
  if (layers.some(layer => layerStatus(layer) === 408)) return 'timeout';

  if (layers.some(layer => structuredLarkCode(layer) === LARK_CODE_MESSAGE_BEING_SENT)) return 'pending';

  if (layers.some(layer => isTransportCode(layer.code))) {
    return layers.some(layer => ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(String(layer.code).toUpperCase()))
      ? 'reset'
      : 'timeout';
  }
  if (layers.some(layer => layer?.name === 'TimeoutError' || layer?.name === 'LarkCallTimeoutError')) return 'timeout';

  // Some layers drop the structured code and keep only `read ECONNRESET`,
  // Axios's `Network Error` / `timeout of Nms exceeded`, etc.
  const textLayer = layers.find(layer => typeof layer?.message === 'string'
    && TRANSPORT_TEXT_RE.test(layer.message));
  if (textLayer) {
    const message = String(textLayer.message);
    if (/ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|connection reset/i.test(message)) return 'reset';
    if (/network error/i.test(message)) return 'network';
    return 'timeout';
  }
  // Any other outcome — a deterministic Lark business code (e.g. 230011
  // withdrawn), 4xx we did not classify, or an unrecognised error — is not
  // retried; the function falls through to undefined and verification fails
  // closed.
}

/** Keep the successful view local to this event. A later read must still
 *  match its body, timestamp and recipient before an App ID can be used. */
async function readMentionViews(larkAppId: string, messageId: string) {
  const read = (appView: boolean, timeoutMs: number) => getMessageDetail(larkAppId, messageId, {
    userCardContent: false, timeoutMs, ...(appView ? { userIdType: 'open_id' as const } : {}),
  });
  const first = async (appView: boolean) => {
    try {
      return { value: await read(appView, 2_000) };
    } catch (error) {
      const reason = retryReason(error);
      if (!reason) throw error;
      return { reason };
    }
  };
  const [app, open] = await Promise.all([first(true), first(false)]);
  if (!app.reason && !open.reason) return [app.value, open.value];

  logger.info(`[substitute:${larkAppId}] retrying mention lookup msg=${messageId.slice(0, 12)} app=${app.reason ?? 'ok'} open=${open.reason ?? 'ok'}`);
  await delay(100);
  return Promise.all([
    app.reason ? read(true, 1_000) : app.value,
    open.reason ? read(false, 1_000) : open.value,
  ]);
}

/** Recover stable bot App IDs from this exact message, without names or a bot roster. */
export async function resolveSubstituteAppMentions(larkAppId: string, message: any): Promise<any> {
  const type = message?.message_type ?? message?.msg_type;
  const messageId = message?.message_id;
  if (!SUPPORTED_TYPES.has(type) || typeof messageId !== 'string' || !message?.chat_id) return message;
  const unverified = (reason: string) => {
    logger.debug(`[substitute:${larkAppId}] App ID mention not verified msg=${messageId.substring(0, 12)}: ${reason}`);
    return message;
  };
  try {
    const occurrences = eventMentions(message, type);
    if (!occurrences) return unverified('event mentions malformed');
    if (!occurrences.length) return message;
    // GET /open-apis/im/v1/messages/:message_id returns bot mentions as
    // { id: 'cli_…', id_type: 'app_id' } when user_id_type=open_id is explicit,
    // and as this app's observer-scoped open_id when it is omitted. Both views
    // keep @_user_N placeholders in the body, so the key joins them.
    const [detail, observed] = await readMentionViews(larkAppId, messageId);
    const item = detail?.items?.find((entry: any) => entry.message_id === messageId);
    const baseline = observed?.items?.find((entry: any) => entry.message_id === messageId);
    if (!item || !baseline) return unverified('message missing from REST');
    if (item.chat_id !== message.chat_id || baseline.chat_id !== message.chat_id
        || restType(item) !== type || restType(baseline) !== type) return unverified('chat or type mismatch');
    // The body may keep the same @_user_N after an edit changes its recipient.
    // Both REST views must describe the same version, and so must the event
    // whenever it carries a version (WS often omits update_time).
    if (baseline.body?.content !== item.body?.content
        || baseline.create_time !== item.create_time
        || baseline.update_time !== item.update_time) return unverified('REST views differ');
    if ((message.create_time && item.create_time && message.create_time !== item.create_time)
        || (message.update_time && message.update_time !== item.update_time)) return unverified('version mismatch');
    const body = bodyShape(type, message.content);
    if (body === undefined || body !== bodyShape(type, item.body?.content)) return unverified('body mismatch');
    const rest = restMentions(type, item, baseline);
    if (!rest) return unverified('REST mentions malformed');
    const verified = pairMentions(occurrences, rest);
    if (!verified) return unverified('event mentions do not match REST');
    return verified.size ? { ...message, [VERIFIED_APP_IDS]: verified } : message;
  } catch (err) {
    // API failure is never permission to guess a bot identity from its display name.
    return unverified(`lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function restType(item: any): string | undefined {
  return item.msg_type ?? item.message_type;
}

function parseContent(content: unknown): any {
  return JSON.parse(typeof content === 'string' ? content : '{}') ?? {};
}

function textBody(content: unknown): string | undefined {
  const text = parseContent(content).text;
  return typeof text === 'string' ? text : undefined;
}

function postAtIds(content: unknown): unknown[] {
  const ids: unknown[] = [];
  for (const paragraph of resolvePostBody(parseContent(content)).content) {
    if (!Array.isArray(paragraph)) continue;
    for (const node of paragraph) if (node?.tag === 'at') ids.push(node.user_id);
  }
  return ids;
}

/** `@_user_1` must not match inside `@_user_10`. */
function hasPlaceholder(text: string, key: string): boolean {
  for (let i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {
    if (!/\w/.test(text[i + key.length] ?? '')) return true;
  }
  return false;
}

/** WS and REST serialize the same body differently (locale wrapper, key order,
 *  style arrays, open_id vs @_user_N in at-nodes), so compare the visible
 *  shape: title, paragraph structure, node tags and text. At-nodes are slots;
 *  their identities are checked by pairMentions. */
function bodyShape(type: string, content: unknown): string | undefined {
  if (type === 'text') {
    const text = textBody(content);
    return text === undefined ? undefined : JSON.stringify(text);
  }
  const post = resolvePostBody(parseContent(content));
  return JSON.stringify([post.title, post.content.map((paragraph: any) =>
    (Array.isArray(paragraph) ? paragraph : []).map((node: any) =>
      node?.tag === 'at' ? ['at'] : [node?.tag, typeof node?.text === 'string' ? node.text : null]))]);
}

/** Event @s that still need an App ID; undefined means nothing may be
 *  verified. Every occurrence must sit in the body. */
function eventMentions(message: any, type: string): EventMention[] | undefined {
  const mentions: any[] = Array.isArray(message.mentions) ? message.mentions : [];
  const out: EventMention[] = [];
  if (mentions.length) {
    const text = type === 'text' ? textBody(message.content) : undefined;
    const atIds = type === 'post' ? postAtIds(message.content) : [];
    for (const mention of mentions) {
      const openId = mentionOpenId(mention);
      if (!openId || openId === 'all' || mentionAppId(mention)) continue;
      const key = mention.key;
      if (typeof key !== 'string' || !key) return undefined;
      const inBody = text !== undefined
        ? hasPlaceholder(text, key)
        : atIds.some(id => id === key || id === openId);
      if (inBody) out.push({ key, openId });
    }
    return out;
  }
  // Post events often leave mentions[] empty and carry the observer open_id
  // directly in each at-node.
  if (type !== 'post') return out;
  for (const id of postAtIds(message.content)) {
    if (id === 'all' || (typeof id === 'string' && id.startsWith('cli_'))) continue;
    if (typeof id !== 'string' || !id.startsWith('ou_')) return undefined;
    out.push({ openId: id });
  }
  return out;
}

/** REST mentions joined across both views by key. Both views must list the
 *  same unique keys in the same order; a key missing from the body is unused. */
function restMentions(type: string, item: any, baseline: any): RestMention[] | undefined {
  const app: any[] = Array.isArray(item.mentions) ? item.mentions : [];
  const base: any[] = Array.isArray(baseline.mentions) ? baseline.mentions : [];
  if (app.length !== base.length) return undefined;
  const text = type === 'text' ? textBody(item.body?.content) ?? '' : undefined;
  const atIds = type === 'post' ? postAtIds(item.body?.content) : [];
  const keys = new Set<string>();
  const out: RestMention[] = [];
  for (let i = 0; i < app.length; i++) {
    const key = app[i]?.key;
    if (typeof key !== 'string' || !key || base[i]?.key !== key || keys.has(key)) return undefined;
    keys.add(key);
    if (text !== undefined ? !hasPlaceholder(text, key) : !atIds.includes(key)) continue;
    out.push({ key, openId: mentionOpenId(base[i]), appId: mentionAppId(app[i]) });
  }
  return out;
}

/** Every event @ consumes its own REST mention with the same observer open_id
 *  (and the same key when the event has one), so a repeated @ needs a repeated
 *  REST mention. Any unpaired event @ fails the whole message. */
function pairMentions(occurrences: EventMention[], rest: RestMention[]): Map<string, string> | undefined {
  const consumed = new Set<RestMention>();
  const verified = new Map<string, string>();
  for (const occurrence of occurrences) {
    const match = rest.find(entry => !consumed.has(entry)
      && entry.openId === occurrence.openId
      && (occurrence.key === undefined || entry.key === occurrence.key));
    if (!match) return undefined;
    consumed.add(match);
    if (!match.appId || !APP_ID.test(match.appId)) continue;
    const previous = verified.get(occurrence.openId);
    if (previous && previous !== match.appId) return undefined;
    verified.set(occurrence.openId, match.appId);
  }
  return verified;
}
