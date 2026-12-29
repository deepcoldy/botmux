/**
 * Read-only local display-name lookup for Feishu history / quoted / topic
 * mention resolution.
 *
 * Strictly zero network requests and zero raw-ID fallbacks:
 * - `open_id` (`ou_*`) is app-scoped, so when `larkAppId` is known we only map
 *   the reading bot's own `botOpenId` from local bot metadata, never another
 *   app's `botOpenId`.
 * - `app_id` (`cli_*`) is global across Feishu and may map to any local bot's
 *   configured/fetched display name (never to the raw `cli_*` ID itself).
 * - Already-fetched messages from the same read batch can contribute their
 *   visible `sender_name` and explicit `mentions[].name` values as lower-priority
 *   fallbacks without making extra contact queries.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { effectiveBotDisplayName, getAllBots } from '../../bot-registry.js';
import { resolveBotmuxDataDir } from '../../core/data-dir.js';
import { normalizeBotsInfoRouteEntries } from '../../services/bots-info-shape.js';

export interface HistoryMentionNameSource {
  botOpenId?: string;
  botName?: string;
  botInfosRaw?: unknown;
}

export type HistoryMentionNameExtra = ReadonlyMap<string, string> | HistoryMentionNameSource;

export interface MentionNameResolutionOptions {
  /** Known app-scoped open_id / global app_id / user_id / union_id → display name. */
  mentionNames?: ReadonlyMap<string, string>;
  /** Reading bot's larkAppId so open_id fallback stays scoped to this app. */
  larkAppId?: string;
  /**
   * Controls new local display-name backfill (nameless mentions, post text/at
   * fill, and batch `mentionNames`). Live event parsing disables it so command
   * routing stays aligned with legacy platform rendering while keeping legacy
   * direct `<at id=...>` lookup intact.
   */
  enableLocalFill?: boolean;
}

interface ExtractedMentionIds {
  openId?: string;
  appId?: string;
  userId?: string;
  unionId?: string;
  rawId?: string;
}

function extractMentionIds(m: any): ExtractedMentionIds {
  if (!m || typeof m !== 'object') return {};
  const idType = typeof m.id_type === 'string'
    ? m.id_type
    : typeof m.idType === 'string'
      ? m.idType
      : undefined;
  const out: ExtractedMentionIds = {};

  if (typeof m.openId === 'string' && m.openId) out.openId = m.openId;
  if (typeof m.appId === 'string' && m.appId) out.appId = m.appId;
  else if (typeof m.app_id === 'string' && m.app_id) out.appId = m.app_id;
  if (typeof m.userId === 'string' && m.userId) out.userId = m.userId;
  if (typeof m.unionId === 'string' && m.unionId) out.unionId = m.unionId;

  const id = m.id;
  if (id && typeof id === 'object') {
    if (!out.openId && typeof id.open_id === 'string' && id.open_id) out.openId = id.open_id;
    if (!out.appId && typeof id.app_id === 'string' && id.app_id) out.appId = id.app_id;
    if (!out.userId && typeof id.user_id === 'string' && id.user_id) out.userId = id.user_id;
    if (!out.unionId && typeof id.union_id === 'string' && id.union_id) out.unionId = id.union_id;
  } else if (typeof id === 'string' && id) {
    out.rawId = id;
    if (!idType || idType === 'open_id') out.openId ??= id;
    else if (idType === 'app_id') out.appId ??= id;
    else if (idType === 'user_id') out.userId ??= id;
    else if (idType === 'union_id') out.unionId ??= id;
  }
  return out;
}

function isBroadcastMention(m: any, ids: ExtractedMentionIds): boolean {
  if (typeof m?.key === 'string' && m.key.trim().toLowerCase() === '@_all') return true;
  for (const id of [ids.openId, ids.userId, ids.rawId]) {
    if (typeof id === 'string' && id.trim().toLowerCase() === 'all') return true;
  }
  return false;
}

function readLocalBotsInfoRaw(): unknown {
  try {
    const dataDir = resolveBotmuxDataDir();
    if (!dataDir) return undefined;
    const infoPath = join(dataDir, 'bots-info.json');
    if (!existsSync(infoPath)) return undefined;
    return JSON.parse(readFileSync(infoPath, 'utf-8'));
  } catch {
    // Missing, unreadable (e.g. sandbox read-isolation), or malformed — degrade cleanly.
    return undefined;
  }
}

/**
 * Look up a local bot's human-readable display name from the in-memory bot
 * registry without ever falling back to a raw `cli_*` app_id.
 *
 * When `larkAppId` is provided, `open_id` (`ou_*`) matching is strictly scoped
 * to that reading app; global `app_id` (`cli_*`) matches any registered bot.
 */
export function resolveLocalBotDisplayName(id: string, larkAppId?: string): string | undefined {
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  try {
    const list = getAllBots();
    if (!Array.isArray(list) || list.length === 0) return undefined;
    if (larkAppId) {
      const selfBot = list.find(bot => bot?.config?.larkAppId === larkAppId);
      if (selfBot && (selfBot.botOpenId === trimmed || selfBot.config?.larkAppId === trimmed)) {
        const name = effectiveBotDisplayName(selfBot, '').trim();
        if (name) return name;
      }
      if (trimmed.startsWith('cli_')) {
        const matched = list.find(bot => bot?.config?.larkAppId === trimmed);
        if (matched) {
          const name = effectiveBotDisplayName(matched, '').trim();
          if (name) return name;
        }
      }
      return undefined;
    }
    // No app context: `ou_*` is app-scoped, so an unscoped fleet-wide match can
    // borrow another app's bot name. Only the unambiguous single-bot registry
    // (or a global `cli_*` app_id) is allowed.
    const looksLikeOpenId = trimmed.startsWith('ou_');
    if (looksLikeOpenId && list.length !== 1) return undefined;
    const matched = list.find(bot => bot?.botOpenId === trimmed || bot?.config?.larkAppId === trimmed);
    if (matched) {
      const name = effectiveBotDisplayName(matched, '').trim();
      if (name) return name;
    }
  } catch { /* best-effort */ }
  return undefined;
}

/**
 * Build an app-scoped `id -> displayName` lookup map for history / quoted /
 * topic / forward reads from data already available locally and in the fetched
 * message batch. Never performs network I/O and never maps raw IDs as names.
 */
export function buildHistoryMentionNames(
  larkAppId?: string,
  rawMessages?: readonly any[],
  extra?: HistoryMentionNameExtra,
): Map<string, string> {
  const map = new Map<string, string>();
  const setIfMissing = (id: unknown, name: unknown): void => {
    if (typeof id !== 'string' || typeof name !== 'string') return;
    const cleanId = id.trim();
    const cleanName = name.trim();
    if (!cleanId || !cleanName || map.has(cleanId)) return;
    map.set(cleanId, cleanName);
  };

  const appId = typeof larkAppId === 'string' && larkAppId.trim() ? larkAppId.trim() : undefined;

  // 1. Explicit caller-supplied identity or map (e.g. Dashboard self identity).
  if (extra instanceof Map) {
    for (const [id, name] of extra.entries()) setIfMissing(id, name);
  } else if (extra && typeof extra === 'object') {
    const source = extra as HistoryMentionNameSource;
    if (typeof source.botName === 'string' && source.botName.trim()) {
      setIfMissing(source.botOpenId, source.botName);
      setIfMissing(appId, source.botName);
    }
  }

  // 2. In-memory bot registry (authoritative daemon state, strictly app-scoped for open_id).
  try {
    const list = getAllBots();
    if (Array.isArray(list)) {
      for (const bot of list) {
        const name = effectiveBotDisplayName(bot, '').trim();
        if (!name) continue;
        const botAppId = bot?.config?.larkAppId?.trim();
        setIfMissing(botAppId, name);
        if (appId) {
          if (botAppId === appId) setIfMissing(bot?.botOpenId, name);
        } else if (list.length === 1) {
          setIfMissing(bot?.botOpenId, name);
        }
      }
    }
  } catch { /* best-effort */ }

  // 3. Local bots-info.json (CLI subprocesses such as `botmux history` / `botmux quoted`).
  const hasExplicitBotInfos = Boolean(
    extra && !(extra instanceof Map) && 'botInfosRaw' in extra && extra.botInfosRaw !== undefined,
  );
  const botInfosRaw = hasExplicitBotInfos
    ? (extra as HistoryMentionNameSource).botInfosRaw
    : readLocalBotsInfoRaw();
  if (botInfosRaw !== undefined) {
    for (const entry of normalizeBotsInfoRouteEntries(botInfosRaw)) {
      const name = entry.botName?.trim();
      if (!name) continue;
      setIfMissing(entry.larkAppId, name);
      if (appId && entry.larkAppId === appId) {
        setIfMissing(entry.botOpenId, name);
      }
    }
  }

  // 4. Names already present in the fetched message batch (same app scope).
  if (Array.isArray(rawMessages)) {
    for (const msg of rawMessages) {
      if (!msg || typeof msg !== 'object') continue;
      setIfMissing(msg.sender?.id, msg.sender?.sender_name);
      if (Array.isArray(msg.mentions)) {
        for (const m of msg.mentions) {
          if (!m || typeof m.name !== 'string' || !m.name.trim()) continue;
          const ids = extractMentionIds(m);
          for (const id of [ids.openId, ids.appId, ids.userId, ids.unionId]) {
            setIfMissing(id, m.name);
          }
        }
      }
    }
  }

  return map;
}

/**
 * Fill missing or blank `name` fields on structured mention entries using
 * caller-supplied `mentionNames` and local app-scoped bot display names.
 * Existing non-empty `m.name` values are always preserved verbatim.
 */
export function fillMissingMentionNames<T extends Record<string, any>>(
  mentions: readonly T[] | undefined,
  options?: MentionNameResolutionOptions,
): T[] | undefined {
  if (!mentions) return undefined;
  // Live event ingestion opts out of local backfill to preserve command-lane
  // rendering exactly as delivered by the platform.
  if (options?.enableLocalFill === false) return mentions as T[];
  let changed = false;
  const out = mentions.map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (typeof m.name === 'string' && m.name.trim().length > 0) return m;
    const ids = extractMentionIds(m);
    if (isBroadcastMention(m, ids)) {
      changed = true;
      return { ...m, name: '所有人' };
    }
    const candidates = [ids.openId, ids.appId, ids.userId, ids.unionId];
    for (const id of candidates) {
      if (!id) continue;
      const known = options?.mentionNames?.get(id)?.trim()
        || resolveLocalBotDisplayName(id, options?.larkAppId);
      if (known) {
        changed = true;
        return { ...m, name: known };
      }
    }
    return m;
  });
  return changed ? out : (mentions as T[]);
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const URL_MASK_STOP_RE = /[\s\u0000-\u001f\u007f<>"'`，。、；：！？【】《》〈〉「」『』“”‘’]/u;

function escapeMentionKeyRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Collect declared custom keys that start with `@_user_<digits>` and carry an
 * extra suffix (e.g. `@_user_1a`), including nameless entries, so matchers can
 * handle the full token instead of letting generic `@_user_\d+` truncate or
 * misattribute the prefix.
 */
export function collectNumericPrefixedMentionKeys(mentions: unknown): string[] {
  if (!Array.isArray(mentions)) return [];
  const out: string[] = [];
  for (const m of mentions) {
    const key = typeof (m as any)?.key === 'string' ? (m as any).key : '';
    if (key && /^@_user_\d+/.test(key) && !/^@_user_\d+$/.test(key)) {
      out.push(key);
    }
  }
  return out;
}

/**
 * Build a linear-time mention key matcher shared by plain-text, post, and
 * Dashboard structured-part rendering:
 * 1. Declared custom keys starting with `@_user_<digits>` (e.g. `@_user_1a`)
 *    come BEFORE generic `@_user_\d+`, sorted longest-first by raw length, so
 *    numeric placeholder matching never truncates them.
 * 2. Generic `@_user_\d+` matches all numeric placeholders whole before any
 *    shorter custom prefix (e.g. `@_user_`) can steal `@_user_10`/`@_user_1000`.
 * 3. Remaining custom keys (`@_all`, `@_user_`, display-name keys) follow
 *    `@_user_\d+`, sorted longest-first by raw length.
 */
export function buildMentionKeyRegex(keys: Iterable<string>): RegExp {
  const numericPrefixed: string[] = [];
  const otherCustom: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key || seen.has(key) || /^@_user_\d+$/.test(key)) continue;
    seen.add(key);
    if (/^@_user_\d+/.test(key)) numericPrefixed.push(key);
    else otherCustom.push(key);
  }
  if (numericPrefixed.length === 0 && otherCustom.length === 0) {
    return /@_user_\d+/g;
  }
  numericPrefixed.sort((a, b) => b.length - a.length);
  otherCustom.sort((a, b) => b.length - a.length);
  return new RegExp(
    [
      ...numericPrefixed.map(escapeMentionKeyRegExp),
      '@_user_\\d+',
      ...otherCustom.map(escapeMentionKeyRegExp),
    ].join('|'),
    'g',
  );
}

/**
 * Find non-overlapping literal spans that mention resolution must never rewrite
 * or strip: fenced code blocks (backtick or tilde fences with a matching closing
 * fence), inline code spans, and HTTP(S) URLs.
 *
 * Linear O(n) worst-case: unclosed backtick run lengths and unclosed fence
 * markers are memoized so pathological inputs never degrade quadratically.
 */
export function findProtectedMentionSpans(text: string): Array<{ start: number; end: number }> {
  if (!text) return [];
  const hasCode = text.includes('`') || text.includes('~');
  const hasUrl = text.includes('http://') || text.includes('https://') || /https?:\/\//i.test(text);
  if (!hasCode && !hasUrl) return [];

  const len = text.length;
  const spans: Array<{ start: number; end: number }> = [];
  const failedTickLens = new Set<number>();
  const failedFenceMinLen: Record<string, number> = {};
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    if (atLineStart) {
      const lineEnd = text.indexOf('\n', i);
      const end = lineEnd < 0 ? len : lineEnd;
      const line = text.slice(i, end);
      if (hasCode) {
        const m = FENCE_OPEN_RE.exec(line);
        const marker = m?.[1];
        const rest = m ? line.slice(m[0].length) : '';
        if (marker && !(marker[0] === '`' && rest.includes('`'))) {
          const fenceChar = marker[0]!;
          const fenceLen = marker.length;
          const knownFailedMin = failedFenceMinLen[fenceChar];
          if (knownFailedMin === undefined || fenceLen < knownFailedMin) {
            let scan = lineEnd < 0 ? len : lineEnd + 1;
            let closedEnd = -1;
            let closedNextLine = len;
            while (scan < len) {
              const nextNl = text.indexOf('\n', scan);
              const scanEnd = nextNl < 0 ? len : nextNl;
              const candidate = text.slice(scan, scanEnd);
              const closeMatch = FENCE_OPEN_RE.exec(candidate);
              const closeMarker = closeMatch?.[1];
              const closeRest = closeMatch ? candidate.slice(closeMatch[0].length) : '';
              if (closeMarker && closeMarker[0] === fenceChar && closeMarker.length >= fenceLen && !closeRest.trim()) {
                closedEnd = scanEnd;
                closedNextLine = nextNl < 0 ? len : nextNl + 1;
                break;
              }
              if (nextNl < 0) break;
              scan = nextNl + 1;
            }
            if (closedEnd >= 0) {
              spans.push({ start: i, end: closedEnd });
              failedTickLens.clear();
              i = closedNextLine;
              atLineStart = true;
              continue;
            }
            failedFenceMinLen[fenceChar] = knownFailedMin === undefined
              ? fenceLen
              : Math.min(knownFailedMin, fenceLen);
          }
        }
      }
      if (!line.trim()) {
        failedTickLens.clear();
      }
      atLineStart = false;
    }

    const ch = text[i]!;
    if (ch === '\n') {
      atLineStart = true;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let runEnd = i + 1;
      while (runEnd < len && text[runEnd] === '`') runEnd++;
      const tickLen = runEnd - i;
      if (!failedTickLens.has(tickLen)) {
        let j = runEnd;
        let closed = -1;
        while (j < len) {
          if (text[j] === '\n') {
            let next = j + 1;
            while (next < len && (text[next] === ' ' || text[next] === '\t')) next++;
            if (next < len && text[next] === '\n') break;
          }
          if (text[j] === '`') {
            let closeEnd = j + 1;
            while (closeEnd < len && text[closeEnd] === '`') closeEnd++;
            if (closeEnd - j === tickLen) {
              closed = closeEnd;
              break;
            }
            j = closeEnd;
            continue;
          }
          j++;
        }
        if (closed >= 0) {
          spans.push({ start: i, end: closed });
          i = closed;
          continue;
        }
        failedTickLens.add(tickLen);
      }
      i = runEnd;
      continue;
    }
    if (hasUrl && (ch === 'h' || ch === 'H')) {
      const proto = text.slice(i, i + 8).toLowerCase();
      const protoLen = proto.startsWith('https://') ? 8 : proto.startsWith('http://') ? 7 : 0;
      if (protoLen > 0) {
        let j = i + protoLen;
        let parenDepth = 0;
        let bracketDepth = 0;
        while (j < len) {
          const c = text[j]!;
          if (URL_MASK_STOP_RE.test(c)) break;
          if (c === '(') parenDepth++;
          else if (c === ')') {
            if (parenDepth === 0) break;
            parenDepth--;
          } else if (c === '[') bracketDepth++;
          else if (c === ']') {
            if (bracketDepth === 0) break;
            bracketDepth--;
          }
          j++;
        }
        if (j > i + protoLen) {
          spans.push({ start: i, end: j });
          i = j;
          continue;
        }
      }
    }
    i++;
  }

  return spans;
}

