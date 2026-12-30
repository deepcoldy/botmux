import { getBotClient } from '../bot-registry.js';
import { larkGet } from '../im/lark/lark-get.js';
import { logger } from '../utils/logger.js';

const DEFAULT_REFRESH_INTERVAL_MS = 60_000;
const MAX_ROSTER_PAGES = 20;
const ROSTER_PAGE_SIZE = 100;

export interface PersonalSubstituteNativeGroupMembershipOptions {
  larkAppId: string;
  get?(path: string, params: URLSearchParams, signal: AbortSignal): Promise<unknown>;
  now?(): number;
  refreshIntervalMs?: number;
  log?: Pick<typeof logger, 'warn'>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Authoritative Bot roster plus synchronous WS membership observations.
 *
 * Native group reads fail closed until a complete roster is available. A join
 * exclusion is released only by a clean roster that also contains the chat; a
 * removal is admitted only by a clean post-event roster that omits it. Raced
 * snapshots never become proof, so time and eventual consistency cannot reopen
 * native polling beside the Bot's WS connection. */
export class PersonalSubstituteNativeGroupMembership {
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;
  private readonly log: Pick<typeof logger, 'warn'>;
  private cached?: ReadonlySet<string>;
  private refreshedAtMs = Number.NEGATIVE_INFINITY;
  private eventVersion = 0;
  private inFlight?: Promise<ReadonlySet<string>>;
  private readonly recentJoins = new Set<string>();
  private readonly pendingRemovals = new Set<string>();

  constructor(private readonly options: PersonalSubstituteNativeGroupMembershipOptions) {
    this.now = options.now ?? (() => Date.now());
    this.refreshIntervalMs = Math.max(1_000, options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
    this.log = options.log ?? logger;
  }

  noteBotAdded(chatId: string): void {
    if (!/^oc_[A-Za-z0-9_-]+$/.test(chatId)) return;
    this.eventVersion += 1;
    this.pendingRemovals.delete(chatId);
    this.recentJoins.add(chatId);
    if (this.cached) this.cached = new Set([...this.cached, chatId]);
  }

  noteBotRemoved(chatId: string): void {
    if (!/^oc_[A-Za-z0-9_-]+$/.test(chatId)) return;
    this.eventVersion += 1;
    this.recentJoins.delete(chatId);
    this.pendingRemovals.add(chatId);
    if (this.cached) {
      const next = new Set(this.cached);
      next.delete(chatId);
      this.cached = next;
    }
    // A local event alone never grants native reads. Only a clean post-event
    // roster that omits the chat can clear pendingRemovals.
    this.refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  async snapshot(signal: AbortSignal): Promise<ReadonlySet<string>> {
    const age = this.now() - this.refreshedAtMs;
    if (this.cached && age >= 0 && age < this.refreshIntervalMs) return this.cached;
    this.inFlight ??= this.refresh(signal).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async refresh(signal: AbortSignal): Promise<ReadonlySet<string>> {
    const startedEventVersion = this.eventVersion;
    const fetched = new Set<string>();
    const visitedTokens = new Set<string>();
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < MAX_ROSTER_PAGES; page += 1) {
        const params = new URLSearchParams({
          sort_type: 'ByCreateTimeAsc',
          page_size: String(ROSTER_PAGE_SIZE),
          ...(pageToken ? { page_token: pageToken } : {}),
        });
        const raw = await (this.options.get ?? ((path, query, abort) =>
          larkGet(getBotClient(this.options.larkAppId), path, Object.fromEntries(query), { signal: abort })))(
            '/open-apis/im/v1/chats', params, signal,
          );
        if (signal.aborted) throw new Error('native_group_membership_aborted');
        const body = record(raw);
        const data = record(body?.data);
        if (body?.code !== 0 || !data || !Array.isArray(data.items)) {
          throw new Error('native_group_membership_invalid_response');
        }
        for (const value of data.items) {
          const item = record(value);
          const chatId = typeof item?.chat_id === 'string' ? item.chat_id : '';
          if (/^oc_[A-Za-z0-9_-]+$/.test(chatId)) fetched.add(chatId);
        }
        const next = data.has_more === true && typeof data.page_token === 'string'
          ? data.page_token : undefined;
        if (data.has_more === true && (!next || next === pageToken || visitedTokens.has(next))) {
          throw new Error('native_group_membership_invalid_continuation');
        }
        if (!next) {
          if (startedEventVersion !== this.eventVersion) {
            // Never return even an apparently safe cached subset after a race:
            // the completed response has not established the post-event state.
            throw new Error('native_group_membership_changed_during_refresh');
          }
          this.commit(fetched);
          return this.cached!;
        }
        visitedTokens.add(next);
        pageToken = next;
      }
      throw new Error('native_group_membership_too_many_pages');
    } catch (error) {
      if (!signal.aborted) {
        this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] Bot roster refresh failed; native group reads paused error=${error instanceof Error ? error.message : 'unknown'}`);
      }
      throw error;
    }
  }

  private commit(fetched: ReadonlySet<string>): void {
    for (const chatId of this.recentJoins) {
      // A clean roster containing the join is itself sufficient exclusion proof.
      // An omitted join never expires merely because wall-clock time advances.
      if (fetched.has(chatId)) this.recentJoins.delete(chatId);
    }
    for (const chatId of this.pendingRemovals) {
      if (!fetched.has(chatId)) this.pendingRemovals.delete(chatId);
    }
    this.cached = new Set([...fetched, ...this.recentJoins]);
    // A still-present removal remains excluded by this roster. Keep the proof
    // fresh for the normal interval instead of amplifying one stale chat into a
    // per-message roster refresh; a later clean absence clears pendingRemovals.
    this.refreshedAtMs = this.now();
  }
}
