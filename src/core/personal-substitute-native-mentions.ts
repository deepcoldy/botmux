import { extractMessageTextForRouting, resolvePostBody } from '../im/lark/message-parser.js';
import type { ImUserBridgeInboundMention } from './plugins/im-user-bridge/protocol.js';

/**
 * Strict mention projection for the native user-token REST pollers.
 *
 * Lark delivers two mention `id` shapes:
 *  - WebSocket events: `id` is a nested object `{ open_id, user_id, union_id }`
 *  - REST `im/v1/messages` list/get: `id` is a bare string plus sibling
 *    `id_type` (`open_id` / `user_id` / `union_id` / `app_id`)
 *
 * The REST string form used to be read only as `id.open_id`, so every real REST
 * response lost all mention identities and the target gate failed closed.
 * Identity is promoted only from a recognized human namespace; `app_id`, an
 * unrecognized or missing `id_type`, and nested/flat contradictions never
 * grant target authority (the mention key/name may still be kept for text
 * rendering).
 */

type HumanMentionIdentity = Pick<ImUserBridgeInboundMention, 'openId' | 'userId' | 'unionId'>;

const ID_NAMESPACE: Record<string, keyof HumanMentionIdentity> = {
  open_id: 'openId',
  user_id: 'userId',
  union_id: 'unionId',
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function identityTokens(mention: ImUserBridgeInboundMention): string[] {
  const tokens: string[] = [];
  if (mention.openId) tokens.push(`open:${mention.openId}`);
  if (mention.userId) tokens.push(`user:${mention.userId}`);
  if (mention.unionId) tokens.push(`union:${mention.unionId}`);
  return tokens;
}

interface ParsedTopLevelMention {
  mention: ImUserBridgeInboundMention;
  /** All identity candidates observed on the raw entry, including ones that
   *  conflicted with another source. Used to block re-promotion via a later
   *  inline post node. */
  candidates: string[];
  denied: boolean;
}

function candidateTokens(ids: HumanMentionIdentity): string[] {
  const tokens: string[] = [];
  if (ids.openId) tokens.push(`open:${ids.openId}`);
  if (ids.userId) tokens.push(`user:${ids.userId}`);
  if (ids.unionId) tokens.push(`union:${ids.unionId}`);
  return [...new Set(tokens)];
}

function namespaceToken(idType: string | undefined, id: string): string | undefined {
  if (idType === 'open_id') return `open:${id}`;
  if (idType === 'user_id') return `user:${id}`;
  if (idType === 'union_id') return `union:${id}`;
  return undefined;
}

/** Parse one top-level `mentions[]` entry without ever promoting an app id. */
function strictTopLevelMention(raw: unknown): ParsedTopLevelMention | undefined {
  const mention = record(raw);
  if (!mention) return undefined;
  const key = nonEmptyString(mention.key);
  const name = nonEmptyString(mention.name);

  const nested = record(mention.id);
  const nestedIds: HumanMentionIdentity = {
    ...(nonEmptyString(nested?.open_id) ? { openId: nonEmptyString(nested!.open_id) } : {}),
    ...(nonEmptyString(nested?.user_id) ? { userId: nonEmptyString(nested!.user_id) } : {}),
    ...(nonEmptyString(nested?.union_id) ? { unionId: nonEmptyString(nested!.union_id) } : {}),
  };
  // REST flat form: `id` is the string itself.
  const restId = nonEmptyString(mention.id);
  const idType = nonEmptyString(mention.id_type) ?? nonEmptyString(mention.idType);

  // Legacy/camelCase flat sibling fields are only used for contradiction
  // detection; they never independently promote an identity.
  const flatIds: HumanMentionIdentity = {
    ...(nonEmptyString(mention.open_id) || nonEmptyString(mention.openId)
      ? { openId: nonEmptyString(mention.open_id) ?? nonEmptyString(mention.openId) } : {}),
    ...(nonEmptyString(mention.user_id) || nonEmptyString(mention.userId)
      ? { userId: nonEmptyString(mention.user_id) ?? nonEmptyString(mention.userId) } : {}),
    ...(nonEmptyString(mention.union_id) || nonEmptyString(mention.unionId)
      ? { unionId: nonEmptyString(mention.union_id) ?? nonEmptyString(mention.unionId) } : {}),
  };

  const candidates = [...new Set([
    ...candidateTokens(nestedIds),
    ...candidateTokens(flatIds),
    ...(restId ? [namespaceToken(idType, restId)].filter((token): token is string => !!token) : []),
  ])];

  let conflict = false;
  const identity: HumanMentionIdentity = {};
  if (restId) {
    const namespace = idType ? ID_NAMESPACE[idType] : undefined;
    if (namespace) {
      if ((nestedIds[namespace] && nestedIds[namespace] !== restId)
          || (flatIds[namespace] && flatIds[namespace] !== restId)) {
        conflict = true;
      } else {
        identity[namespace] = restId;
      }
    }
    // `app_id`, missing `id_type` and unknown namespaces carry no human id.
  } else if (nested) {
    for (const namespace of ['openId', 'userId', 'unionId'] as const) {
      const value = nestedIds[namespace];
      if (!value) continue;
      if (flatIds[namespace] && flatIds[namespace] !== value) {
        conflict = true;
        continue;
      }
      identity[namespace] = value;
    }
    // An explicit app_id namespace must not be relabelled as a human open_id.
    if (idType === 'app_id') {
      delete identity.openId;
      delete identity.userId;
      delete identity.unionId;
    }
  }

  if (conflict) {
    // Keep key/name for text projection, but refuse to promote any identity.
    return {
      denied: true,
      candidates,
      mention: {
        ...(key ? { key } : {}),
        ...(name ? { name } : {}),
      },
    };
  }
  const normalized: ImUserBridgeInboundMention = {
    ...identity,
    ...(key ? { key } : {}),
    ...(name ? { name } : {}),
  };
  if (!normalized.openId && !normalized.userId && !normalized.unionId && !key && !name) return undefined;
  return { denied: false, candidates, mention: normalized };
}

/**
 * Inline `at` nodes of a post body. REST posts frequently omit top-level
 * `mentions[]`; their `user_id` is an `ou_` open_id (or a mention placeholder
 * key that links back to a top-level entry). `cli_` app ids carry no human
 * identity in the bridge mention projection.
 */
function postInlineMentions(
  content: string,
  topByKey: ReadonlyMap<string, ImUserBridgeInboundMention>,
  deniedKeys: ReadonlySet<string>,
  deniedTokens: ReadonlySet<string>,
): ImUserBridgeInboundMention[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  const body = resolvePostBody(parsed as Record<string, unknown>);
  const out: ImUserBridgeInboundMention[] = [];
  for (const paragraph of body.content) {
    const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
    for (const node of nodes) {
      const at = record(node);
      if (at?.tag !== 'at') continue;
      const target = nonEmptyString(at.user_id);
      if (!target) continue;
      const name = nonEmptyString(at.user_name);
      const linked = topByKey.get(target);
      const denied = deniedKeys.has(target)
        || (target.startsWith('ou_') && deniedTokens.has(`open:${target}`));
      // A contradictory top-level entry already keeps its key/name for text
      // rendering; never append a second, identity-less projection of it.
      if (denied) continue;
      const mention: ImUserBridgeInboundMention = {};
      if (linked) {
        if (linked.openId) mention.openId = linked.openId;
        if (linked.userId) mention.userId = linked.userId;
        if (linked.unionId) mention.unionId = linked.unionId;
        if (linked.key) mention.key = linked.key;
        if (!name && linked.name) mention.name = linked.name;
      } else if (target.startsWith('ou_')) {
        mention.openId = target;
      }
      if (name) mention.name = name;
      // `cli_` ids and unresolvable placeholder keys stay name/key-only.
      if (!mention.openId && !mention.userId && !mention.unionId && !mention.name && !mention.key) continue;
      out.push(mention);
    }
  }
  return out;
}

/** Normalized mentions for the native poller's admission and text projection. */
export function parseNativeInboundMentions(
  rawMentions: unknown,
  content?: string,
): ImUserBridgeInboundMention[] {
  const parsedTopLevel = Array.isArray(rawMentions)
    ? rawMentions.flatMap(raw => {
      const parsed = strictTopLevelMention(raw);
      return parsed ? [parsed] : [];
    })
    : [];
  const topLevel = parsedTopLevel.map(item => item.mention);
  const byKey = new Map<string, ImUserBridgeInboundMention>();
  const deniedKeys = new Set<string>();
  const deniedTokens = new Set<string>();
  for (const item of parsedTopLevel) {
    if (item.mention.key) byKey.set(item.mention.key, item.mention);
    if (item.denied) {
      if (item.mention.key) deniedKeys.add(item.mention.key);
      for (const token of item.candidates) deniedTokens.add(token);
    }
  }
  const seenTokens = new Set<string>();
  const seenKeys = new Set<string>();
  for (const mention of topLevel) {
    for (const token of identityTokens(mention)) seenTokens.add(token);
    if (mention.key) seenKeys.add(mention.key);
  }

  const merged = [...topLevel];
  if (typeof content === 'string') {
    for (const mention of postInlineMentions(content, byKey, deniedKeys, deniedTokens)) {
      if (mention.key && seenKeys.has(mention.key)) continue;
      const tokens = identityTokens(mention);
      if (tokens.some(token => seenTokens.has(token))) continue;
      for (const token of tokens) seenTokens.add(token);
      if (mention.key) seenKeys.add(mention.key);
      merged.push(mention);
    }
  }
  return merged;
}

/**
 * Routing text for native REST messages. Text messages keep the shared
 * placeholder-key rendering; post messages must also render inline `at` nodes
 * as `@name` so the leading-owner mention rule sees the same text the WS leg
 * renders. Without this, a post with an inline @Owner was indistinguishable
 * from a mention-free body even after its identity was extracted.
 */
export function nativeRoutingText(
  messageType: string,
  content: string,
  projection: Record<string, unknown>,
  mentions: readonly ImUserBridgeInboundMention[],
): string {
  if (messageType === 'post') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const body = resolvePostBody(parsed as Record<string, unknown>);
      const nameByTarget = new Map<string, string>();
      for (const mention of mentions) {
        if (!mention.name) continue;
        // REST at nodes may reference either the placeholder key or the
        // open_id directly; index both so rendering never drops the name.
        if (mention.key) nameByTarget.set(mention.key, mention.name);
        if (mention.openId) nameByTarget.set(mention.openId, mention.name);
        if (mention.userId) nameByTarget.set(mention.userId, mention.name);
        if (mention.unionId) nameByTarget.set(mention.unionId, mention.name);
      }
      const lines = body.content.map(paragraph => {
        const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
        return nodes.map(node => {
          const part = record(node);
          if (part?.tag === 'text' && typeof part.text === 'string') return part.text;
          if (part?.tag === 'at') {
            const name = nonEmptyString(part.user_name)
              ?? (typeof part.user_id === 'string' ? nameByTarget.get(part.user_id) : undefined);
            return name ? `@${name}` : '';
          }
          return '';
        }).join('');
      }).filter(Boolean);
      if (lines.length > 0) return lines.join('\n');
    }
  }
  return extractMessageTextForRouting(projection) ?? '';
}
