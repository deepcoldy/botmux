/**
 * Opt-in compact projection and bounded, activity-ranked selection for the
 * dashboard session list (`GET /api/sessions?compact=1&limit=N`).
 *
 * The default route never calls into this module unless one of the new query
 * parameters is present, so legacy responses keep the exact same shape,
 * fields and order. `limit` additionally returns `total` / `truncated`.
 *
 * Privacy contract: the compact allow-list only names lightweight scalar or
 * small status fields. It is applied on top of the audience projection
 * (`projectSessionsForAudience` in public-redact.ts), and `compactSessionRows`
 * additionally applies the same audience field filter itself, so an
 * accidental reordering of the upstream projection cannot reopen an
 * anonymous/Workbench-private field. Large structures (reply targets, full
 * previews, token/context usage, open-todo text, ...) are never named here.
 */
import {
  sessionFieldFilterFor,
  type SessionBoardAudience,
} from './public-redact.js';

/** Server-side ceiling for `limit`. A platform polling the aggregated board
 *  needs the most active sessions first; the cap keeps one machine's
 *  response comfortably under the aggregator's size limit. */
export const COMPACT_SESSION_LIMIT_MAX = 500;

/**
 * Whitelist for `compact=1`. Keep it explicit and fail-closed: anything not
 * listed is dropped. `previewTaskTitle` / `previewBotState` are display
 * fields allowed for management and Workbench; the anonymous audience filter
 * removes preview-prefixed keys before they can be emitted.
 */
export const COMPACT_SESSION_FIELDS = [
  'sessionId',
  'title',
  'status',
  'larkAppId',
  'botName',
  'botAvatarUrl',
  'chatId',
  'chatType',
  'chatDisplayName',
  'threadId',
  'rootMessageId',
  'scope',
  'cliId',
  'lastActivityAt',
  'lastMessageAt',
  'spawnedAt',
  'closedAt',
  'feishuChatLink',
  'feishuThreadLink',
  'previewTaskTitle',
  'previewBotState',
  'waiting',
  'queued',
  'pendingRepo',
  'snapshotStale',
  'provider',
  'taskStatus',
] as const;

export interface SessionListQuery {
  /** `compact=1` / `compact=true`. */
  compact: boolean;
  /** Effective (clamped) positive limit, or null when the parameter is absent/invalid. */
  limit: number | null;
  /** Lower-cased status tokens; null when no `status` parameter was supplied. */
  statuses: ReadonlySet<string> | null;
  /** Exact `larkAppId` values from `botAppId`; null when absent. */
  botAppIds: ReadonlySet<string> | null;
}

/**
 * Coarse activity tiers, highest priority first. The wire vocabulary is the
 * daemon screen status (`working|analyzing|starting|idle|limited|stalled|
 * interrupted|dormant|closed`); the aliases below cover the coarser labels
 * callers use ("error", "sleeping", "waiting") and legacy/WeCom statuses.
 */
const STATUS_TIER = new Map<string, number>([
  ['working', 0],
  ['analyzing', 0],
  ['starting', 0],
  ['active', 0],
  ['running', 0],
  ['idle', 1],
  ['waiting', 1],
  ['limited', 1],
  ['error', 2],
  ['interrupted', 2],
  ['stalled', 2],
  ['dormant', 3],
  ['sleeping', 3],
  ['closed', 4],
]);

/** Unknown provider statuses share the dormant tier: they sort after active
 *  work and before `closed`, so truncation never hides a closed row in favour
 *  of an unrecognized live status. */
const UNKNOWN_STATUS_TIER = 3;

/** Alias groups expand the coarse labels of the ranking spec onto concrete
 *  wire statuses. An unrecognized token matches its literal status only. */
const STATUS_FILTER_GROUPS = new Map<string, readonly string[]>([
  ['working', ['working', 'analyzing', 'starting', 'active', 'running']],
  ['busy', ['working', 'analyzing', 'starting', 'active', 'running']],
  ['waiting', ['idle', 'waiting', 'limited']],
  ['idle', ['idle', 'waiting', 'limited']],
  ['error', ['error', 'interrupted', 'stalled']],
  ['dormant', ['dormant', 'sleeping']],
  ['sleeping', ['dormant', 'sleeping']],
  ['closed', ['closed']],
]);

export const MAX_STATUS_FILTER_TOKENS = 64;
export const MAX_BOT_APP_ID_FILTER_TOKENS = 256;
export const MAX_FILTER_TOKEN_LENGTH = 128;

function parseBooleanFlag(raw: string | null): boolean {
  if (raw === null) return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true';
}

function parseLimit(raw: string | null): number | null {
  if (raw === null) return null;
  const value = raw.trim();
  // Strict positive integer only. Zero/negative/decimal/garbage values are
  // ignored (treated as absent) rather than producing an empty page or
  // throwing; over-cap values are clamped to the server ceiling.
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return Math.min(parsed, COMPACT_SESSION_LIMIT_MAX);
}

function parseTokenList(
  values: readonly string[],
  options: { lowercase?: boolean; maxTokens: number },
): Set<string> | null {
  const tokens: string[] = [];
  for (const value of values) {
    for (const rawToken of value.split(',')) {
      const token = rawToken.trim();
      if (!token) continue;
      if (token.length > MAX_FILTER_TOKEN_LENGTH) {
        throw new Error('invalid_session_filter');
      }
      tokens.push(options.lowercase === false ? token : token.toLowerCase());
    }
  }
  if (tokens.length > options.maxTokens) throw new Error('invalid_session_filter');
  return tokens.length > 0 ? new Set(tokens) : null;
}

/** Parse the opt-in list-selection parameters. Unknown query parameters are
 *  ignored; malformed scalar values degrade to absent, while oversized filter
 *  lists are rejected so a request cannot turn list filtering into an O(n*m)
 *  scan. */
export function parseSessionListQuery(params: URLSearchParams): SessionListQuery {
  return {
    compact: parseBooleanFlag(params.get('compact')),
    limit: parseLimit(params.get('limit')),
    statuses: parseTokenList(params.getAll('status'), {
      lowercase: true,
      maxTokens: MAX_STATUS_FILTER_TOKENS,
    }),
    botAppIds: parseTokenList(params.getAll('botAppId'), {
      lowercase: false,
      maxTokens: MAX_BOT_APP_ID_FILTER_TOKENS,
    }),
  };
}

function recordOf(row: unknown): Record<string, unknown> {
  return row && typeof row === 'object' && !Array.isArray(row)
    ? row as Record<string, unknown>
    : {};
}

function hasWaitingEvidence(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

interface CompiledStatusFilter {
  statuses: Set<string>;
  waitingEvidence: boolean;
  queued: boolean;
}

function compileStatusFilter(statuses: ReadonlySet<string>): CompiledStatusFilter {
  const concreteStatuses = new Set<string>();
  let waitingEvidence = false;
  let queued = false;

  for (const token of statuses) {
    if (token === 'waiting') {
      for (const status of STATUS_FILTER_GROUPS.get('waiting') ?? []) {
        concreteStatuses.add(status);
      }
      waitingEvidence = true;
    } else if (token === 'queued') {
      queued = true;
    } else {
      const group = STATUS_FILTER_GROUPS.get(token);
      if (group) {
        for (const status of group) concreteStatuses.add(status);
      } else {
        concreteStatuses.add(token);
      }
    }
  }

  return { statuses: concreteStatuses, waitingEvidence, queued };
}

/** Apply `status` (OR within the parameter) and `botAppId` filters. Filters are
 *  ANDed across parameters. With neither filter the original array is
 *  returned by reference, so the legacy pipeline keeps object identity. */
export function filterSessionRows<T>(rows: readonly T[], query: SessionListQuery): T[] {
  if (!query.statuses && !query.botAppIds) return rows as T[];
  const statusFilter = query.statuses ? compileStatusFilter(query.statuses) : null;
  return rows.filter((row) => {
    const record = recordOf(row);
    if (statusFilter) {
      const status = typeof record.status === 'string' ? record.status.toLowerCase() : '';
      const matchesStatus = statusFilter.statuses.has(status)
        || (statusFilter.waitingEvidence && hasWaitingEvidence(record.waiting))
        || (statusFilter.queued
          && (status === 'queued' || record.queued === true));
      if (!matchesStatus) return false;
    }
    if (query.botAppIds) {
      const appId = typeof record.larkAppId === 'string' ? record.larkAppId : '';
      if (!query.botAppIds.has(appId)) return false;
    }
    return true;
  });
}

/** Latest known activity timestamp, matching the spec's fallback chain:
 *  explicit activity progress, then last routed message, then spawn time. */
export function sessionActivityTime(row: unknown): number {
  const record = recordOf(row);
  for (const key of ['lastActivityAt', 'lastMessageAt', 'spawnedAt'] as const) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

/** Coarse activity tier for ranking; unknown statuses land between error and dormant. */
export function sessionStatusTier(row: unknown): number {
  const record = recordOf(row);
  const status = typeof record.status === 'string' ? record.status.toLowerCase() : '';
  const tier = STATUS_TIER.get(status) ?? UNKNOWN_STATUS_TIER;
  // Only a working screen with live waiting evidence is treated as blocked;
  // starting with reason=cli_start is normal startup and stays in the active tier.
  if (status === 'working' && hasWaitingEvidence(record.waiting)) return 1;
  return tier;
}

function compareActivity<T>(a: T, b: T): number {
  const tierDiff = sessionStatusTier(a) - sessionStatusTier(b);
  if (tierDiff !== 0) return tierDiff;
  const timeDiff = sessionActivityTime(b) - sessionActivityTime(a);
  if (timeDiff !== 0) return timeDiff;
  // Deterministic final tie-break (ascending id) so identical timestamps do
  // not depend on the aggregator's insertion order.
  const aId = recordOf(a).sessionId;
  const bId = recordOf(b).sessionId;
  const aKey = typeof aId === 'string' ? aId : '';
  const bKey = typeof bId === 'string' ? bId : '';
  if (aKey < bKey) return -1;
  if (aKey > bKey) return 1;
  return 0;
}

export interface TopSessions<T> {
  sessions: T[];
  /** Row count after filtering, before truncation. */
  total: number;
  truncated: boolean;
}

/** Sort by activity tier then recency and keep the first `limit` rows. Does
 *  not mutate the input. `limit` must already be a positive clamped integer. */
export function selectTopSessions<T>(rows: readonly T[], limit: number): TopSessions<T> {
  const sorted = rows.slice().sort(compareActivity);
  return {
    sessions: sorted.slice(0, limit),
    total: sorted.length,
    truncated: sorted.length > limit,
  };
}

/**
 * Reduce rows to the compact allow-list. The audience filter is applied as a
 * fail-closed second gate even though dashboard.ts already projects rows
 * upstream. `undefined` values are omitted (JSON.stringify drops them anyway),
 * while explicit `null` values are preserved.
 */
export function compactSessionRows(
  rows: readonly unknown[],
  audience: SessionBoardAudience = 'management',
): Record<string, unknown>[] {
  const isPrivate = sessionFieldFilterFor(audience);
  return rows.map((row) => {
    const source = recordOf(row);
    const out: Record<string, unknown> = {};
    for (const key of COMPACT_SESSION_FIELDS) {
      if (isPrivate?.(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      const value = source[key];
      if (value === undefined) continue;
      out[key] = value;
    }
    return out;
  });
}
