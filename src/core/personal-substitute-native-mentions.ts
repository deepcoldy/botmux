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
  mention?: ImUserBridgeInboundMention;
  /** All identity candidates observed on the raw entry, including denied ones. */
  candidates: string[];
  denied: boolean;
  /** Denial that must also remove the same identity from another key. */
  globalDenied?: boolean;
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
  const idTypes = new Set([
    ...ownValues(mention, 'id_type', 'idType'),
    ...ownValues(nested, 'id_type', 'idType'),
  ]);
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
  const explicitHumanType = idTypes.size === 1
    && [...idTypes][0] !== 'app_id'
    && recognizedNamespaces.length === 1
    ? recognizedNamespaces[0]
    : undefined;
  const recognizedRestNamespace = restId ? explicitHumanType : undefined;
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

  // A WS nested object may omit id_type and carry all namespaces. An explicit
  // type on that object must correspond to the sole supplied namespace; a
  // mismatch (for example user_id plus an open_id object) is not a REST string.
  const nestedTypeMismatch = !!explicitHumanType && !restId
    && (values[explicitHumanType].size === 0
      || HUMAN_NAMESPACES.some(namespace =>
        namespace !== explicitHumanType && values[namespace].size > 0));
  const restPrefixMismatch = !!restId && !!explicitHumanType
    && ((restId.startsWith('ou_') && explicitHumanType !== 'openId')
      || (restId.startsWith('on_') && explicitHumanType !== 'unionId'));

  const candidates = [...new Set([
    ...HUMAN_NAMESPACES.flatMap(namespace =>
      [...values[namespace]].map(value => `${namespace === 'openId' ? 'open' : namespace === 'userId' ? 'user' : 'union'}:${value}`),
    ),
    ...[...appIds].map(id => `app:${id}`),
  ])];

  const explicitAppId = idTypes.has('app_id') || appIds.size > 0;
  const hasExplicitUnknownType = [...idTypes].some(idType =>
    idType !== 'app_id' && !Object.prototype.hasOwnProperty.call(ID_NAMESPACE, idType));
  // A REST string without a recognized human namespace cannot establish human
  // identity. Deny the entry and block an inline node from re-promoting the
  // same raw ID through a different source.
  const unrecognizedRestId = !!restId && !recognizedRestNamespace && !explicitAppId;
  const denied = conflict
    || typeConflict
    || explicitAppId
    || unrecognizedRestId
    || hasExplicitUnknownType
    || nestedTypeMismatch
    || restPrefixMismatch;

  const globalDenied = explicitAppId || restPrefixMismatch || nestedTypeMismatch;
  if (denied) {
    for (const appId of appIds) {
      if (appId.startsWith('ou_')) candidates.push(`open:${appId}`);
    }
    if (restId?.startsWith('ou_')) {
      candidates.push(`open:${restId}`);
    }
    // Keep key/name for text projection. If there are no display fields, omit
    // the entry entirely so it cannot create an empty mention object.
    if (!key && !name) {
      return { denied: true, globalDenied, candidates: [...new Set(candidates)] };
    }
    return {
      denied: true,
      globalDenied,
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
  crossNamespaceOpenIds: ReadonlySet<string>,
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
        || (target.startsWith('ou_') && (
          deniedTokens.has(`open:${target}`)
          || crossNamespaceOpenIds.has(target)
        ));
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
      // Preserve unresolved placeholder keys so repeated at nodes can be
      // deduplicated and their display names can render consistently.
      if (target.startsWith('@_') && !mention.key) mention.key = target;
      // `@everyone` is not a person whose identity got lost: keep it apart.
      if (target === 'all') mention.key = '@_all';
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
  const keyOrder: string[] = [];
  const keyRecords = new Map<string, {
    names: Set<string>;
    values: Record<HumanNamespace, Set<string>>;
    denied: boolean;
  }>();
  const keyless: ImUserBridgeInboundMention[] = [];
  const deniedKeys = new Set<string>();
  const deniedTokens = new Set<string>();
  const globalBlockedTokens = new Set<string>();
  const crossNamespaceOpenIds = new Set<string>();

  for (const item of parsedTopLevel) {
    // Keyless denied entries still carry identity candidates; they must block
    // a later inline post node from re-promoting the same raw ID.
    for (const token of item.candidates) {
      if (item.denied) deniedTokens.add(token);
      if (item.globalDenied) globalBlockedTokens.add(token);
      if (token.startsWith('user:') || token.startsWith('union:')) {
        const id = token.slice(token.startsWith('user:') ? 5 : 6);
        if (id.startsWith('ou_')) crossNamespaceOpenIds.add(id);
      }
    }
    const key = item.mention?.key;
    if (!key) {
      if (item.mention) keyless.push(item.mention);
      continue;
    }
    if (!keyRecords.has(key)) {
      keyOrder.push(key);
      keyRecords.set(key, {
        names: new Set(),
        values: { openId: new Set(), userId: new Set(), unionId: new Set() },
        denied: false,
      });
    }
    const record = keyRecords.get(key)!;
    if (item.mention?.name) record.names.add(item.mention.name);
    if (item.denied) record.denied = true;
    for (const token of item.candidates) {
      if (token.startsWith('open:')) record.values.openId.add(token.slice(5));
      else if (token.startsWith('user:')) {
        const id = token.slice(5);
        record.values.userId.add(id);
        if (id.startsWith('ou_')) crossNamespaceOpenIds.add(id);
      } else if (token.startsWith('union:')) {
        const id = token.slice(6);
        record.values.unionId.add(id);
        if (id.startsWith('ou_')) crossNamespaceOpenIds.add(id);
      }
    }
  }

  const byKey = new Map<string, ImUserBridgeInboundMention>();
  const topLevel = [...keyless];
  for (const key of keyOrder) {
    const record = keyRecords.get(key)!;
    const namespaceConflict = HUMAN_NAMESPACES.some(namespace => record.values[namespace].size > 1);
    const denied = record.denied || namespaceConflict;
    const name = [...record.names][0];
    if (denied) {
      deniedKeys.add(key);
      for (const namespace of HUMAN_NAMESPACES) {
        for (const id of record.values[namespace]) {
          deniedTokens.add(`${namespace === 'openId' ? 'open' : namespace === 'userId' ? 'user' : 'union'}:${id}`);
        }
      }
    }
    const openId = record.values.openId.size === 1 ? [...record.values.openId][0] : undefined;
    const userId = record.values.userId.size === 1 ? [...record.values.userId][0] : undefined;
    const unionId = record.values.unionId.size === 1 ? [...record.values.unionId][0] : undefined;
    const mention: ImUserBridgeInboundMention = {
      key,
      ...(name ? { name } : {}),
      ...(!denied && openId && !globalBlockedTokens.has(`open:${openId}`) ? { openId } : {}),
      ...(!denied && userId && !globalBlockedTokens.has(`user:${userId}`) ? { userId } : {}),
      ...(!denied && unionId && !globalBlockedTokens.has(`union:${unionId}`) ? { unionId } : {}),
    };
    byKey.set(key, mention);
    topLevel.push(mention);
  }

  const stripCrossEntryDeniedIdentity = (mention: ImUserBridgeInboundMention): ImUserBridgeInboundMention => ({
    ...mention,
    ...(mention.openId && globalBlockedTokens.has(`open:${mention.openId}`) ? { openId: undefined } : {}),
    ...(mention.userId && globalBlockedTokens.has(`user:${mention.userId}`) ? { userId: undefined } : {}),
    ...(mention.unionId && globalBlockedTokens.has(`union:${mention.unionId}`) ? { unionId: undefined } : {}),
  });
  const merged = [...topLevel];
  if (messageType === 'post' && typeof content === 'string') {
    for (const mention of postInlineMentions(
      content, byKey, deniedKeys, deniedTokens, crossNamespaceOpenIds,
    )) {
      const key = mention.key;
      const existingByKey = key ? byKey.get(key) : undefined;
      if (existingByKey) {
        // The top-level entry often carries stable IDs while the post node
        // supplies the display name. Merge metadata instead of dropping it.
        if (mention.name && !existingByKey.name) existingByKey.name = mention.name;
        continue;
      }
      const existingByInlineKey = key
        ? merged.find(existing => existing.key === key)
        : undefined;
      if (existingByInlineKey) {
        if (mention.name && !existingByInlineKey.name) existingByInlineKey.name = mention.name;
        if (mention.openId && !existingByInlineKey.openId) existingByInlineKey.openId = mention.openId;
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
  return merged.map(stripCrossEntryDeniedIdentity);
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
