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

const HUMAN_NAMESPACES = ['openId', 'userId', 'unionId'] as const;
type HumanNamespace = (typeof HUMAN_NAMESPACES)[number];

const NAMESPACE_ALIASES: Record<HumanNamespace, readonly string[]> = {
  openId: ['open_id', 'openId'],
  userId: ['user_id', 'userId'],
  unionId: ['union_id', 'unionId'],
};

function addNamespaceValue(
  values: Record<HumanNamespace, Set<string>>,
  namespace: HumanNamespace,
  value: string | undefined,
): void {
  if (value) values[namespace].add(value);
}

function ownString(recordValue: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  return ownValues(recordValue, ...keys)[0];
}

function ownValues(recordValue: Record<string, unknown>, ...keys: readonly string[]): string[] {
  const values: string[] = [];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(recordValue, key)) {
      const value = nonEmptyString(recordValue[key]);
      if (value) values.push(value);
    }
  }
  return [...new Set(values)];
}

/** Parse one top-level `mentions[]` entry without ever promoting an app id. */
function strictTopLevelMention(raw: unknown): ParsedTopLevelMention | undefined {
  const mention = record(raw);
  if (!mention) return undefined;
  const key = ownString(mention, 'key');
  const name = ownString(mention, 'name');

  const nested = record(mention.id) ?? {};
  const restId = ownString(mention, 'id');
  const idTypes = new Set(ownValues(mention, 'id_type', 'idType'));
  const values: Record<HumanNamespace, Set<string>> = {
    openId: new Set(),
    userId: new Set(),
    unionId: new Set(),
  };
  const appIds = new Set<string>([
    ...ownValues(nested, 'app_id', 'appId'),
    ...ownValues(mention, 'app_id', 'appId'),
  ]);

  for (const namespace of HUMAN_NAMESPACES) {
    const [snakeKey, camelKey] = NAMESPACE_ALIASES[namespace];
    for (const value of ownValues(nested, snakeKey, camelKey)) {
      addNamespaceValue(values, namespace, value);
    }
    // Legacy/camelCase flat sibling fields are retained as identity candidates
    // so a partial owner match plus a conflicting secondary ID fails closed in
    // target-aware admission instead of disappearing during projection.
    for (const value of ownValues(mention, snakeKey, camelKey)) {
      addNamespaceValue(values, namespace, value);
    }
  }

  const recognizedNamespaces = [...idTypes]
    .map(idType => Object.prototype.hasOwnProperty.call(ID_NAMESPACE, idType)
      ? ID_NAMESPACE[idType]
      : undefined)
    .filter((namespace): namespace is HumanNamespace => namespace !== undefined);
  const typeConflict = idTypes.size > 1;
  const recognizedRestNamespace = !typeConflict && recognizedNamespaces.length === 1
    ? recognizedNamespaces[0]
    : undefined;
  if (restId && recognizedRestNamespace) {
    addNamespaceValue(values, recognizedRestNamespace, restId);
  }

  const identity: HumanMentionIdentity = {};
  let conflict = false;
  for (const namespace of HUMAN_NAMESPACES) {
    const namespaceValues = [...values[namespace]];
    if (namespaceValues.length > 1) conflict = true;
    else if (namespaceValues[0]) identity[namespace] = namespaceValues[0];
  }

  const candidates = [...new Set([
    ...HUMAN_NAMESPACES.flatMap(namespace =>
      [...values[namespace]].map(value => `${namespace === 'openId' ? 'open' : namespace === 'userId' ? 'user' : 'union'}:${value}`),
    ),
    ...[...appIds].map(id => `app:${id}`),
  ])];

  const explicitAppId = idTypes.has('app_id') || appIds.size > 0;
  // A REST string without a recognized human namespace cannot establish human
  // identity. Deny the entry and block an inline node from re-promoting the
  // same raw ID through a different source.
  const unrecognizedRestId = !!restId && !recognizedRestNamespace && !explicitAppId;
  const denied = conflict || typeConflict || explicitAppId || unrecognizedRestId;

  if (denied) {
    for (const appId of appIds) {
      if (appId.startsWith('ou_')) candidates.push(`open:${appId}`);
    }
    if (restId?.startsWith('ou_')) {
      candidates.push(`open:${restId}`);
    }
    // Keep key/name for text projection, but refuse to promote any identity.
    return {
      denied: true,
      candidates: [...new Set(candidates)],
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const body = resolvePostBody(parsed as Record<string, unknown>);
  if (!Array.isArray(body.content)) return [];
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
  messageType?: string,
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
  const merged = [...topLevel];
  if (messageType === 'post' && typeof content === 'string') {
    for (const mention of postInlineMentions(content, byKey, deniedKeys, deniedTokens)) {
      const key = mention.key;
      const existingByKey = key ? byKey.get(key) : undefined;
      if (existingByKey) {
        // The top-level entry often carries stable IDs while the post node
        // supplies the display name. Merge metadata instead of dropping it.
        if (mention.name && !existingByKey.name) existingByKey.name = mention.name;
        continue;
      }
      const tokens = identityTokens(mention);
      const existingByToken = merged.find(existing =>
        identityTokens(existing).some(token => tokens.includes(token)),
      );
      if (existingByToken) {
        if (mention.name && !existingByToken.name) existingByToken.name = mention.name;
        if (mention.key && !existingByToken.key) existingByToken.key = mention.key;
        continue;
      }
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
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const body = resolvePostBody(parsed as Record<string, unknown>);
      if (Array.isArray(body.content)) {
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
  }
  return extractMessageTextForRouting(projection) ?? '';
}
