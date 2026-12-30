import { getChatRoutingFacts, getChatRoutingFactsWithClient } from '../im/lark/client.js';
import { createDetachedLarkClient, loadBotConfigs } from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import { BoundedMap } from '../utils/bounded-map.js';
import type { SubstituteReadOnlyTurnPolicy } from '../core/substitute-mode-policy.js';

export const SUBSTITUTE_CHAT_TRUST_TTL_MS = 60_000;

type CacheEntry = { policy: SubstituteReadOnlyTurnPolicy; expiresAt: number };
type FetchFacts = (appId: string, chatId: string) => Promise<{ external: boolean; mode: 'group' | 'p2p' }>;
type TrustRequest = {
  id: number;
  forced: boolean;
  pending: boolean;
  promise: Promise<SubstituteReadOnlyTurnPolicy>;
};
type ChatTrustState = {
  cache?: CacheEntry;
  latest?: TrustRequest;
};

export function createSubstituteChatTrustResolver(deps: {
  fetchFacts?: FetchFacts;
  now?: () => number;
  ttlMs?: number;
  warn?: (message: string) => void;
} = {}) {
  const fetchFacts = deps.fetchFacts ?? getChatRoutingFacts;
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? SUBSTITUTE_CHAT_TRUST_TTL_MS;
  const warn = deps.warn ?? ((message: string) => logger.warn(message));
  // Cache and latest request share one eviction unit. Evicting only the request
  // while retaining an older internal cache would let ordinary reads bypass the
  // forced refresh already in flight for this chat.
  const states = new BoundedMap<string, ChatTrustState>(1000);
  // Keep the latest request after settlement too: an older request completing
  // later must adopt the newer caller's result, not merely be blocked from
  // overwriting the cache while its own stale policy escapes to admission.
  let nextRequestId = 0;

  return async (
    appId: string,
    chatId: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<SubstituteReadOnlyTurnPolicy> => {
    const key = `${appId}::${chatId}`;
    const forceRefresh = options.forceRefresh === true;
    const state = states.get(key);
    const latest = state?.latest;
    if (!forceRefresh) {
      // Once a forced refresh starts, even a previously cached/internal ordinary
      // read waits for it. Never join a pre-refresh in-flight request.
      if (latest?.pending && latest.forced) return latest.promise;
      if (state?.cache && state.cache.expiresAt > now()) return state.cache.policy;
      if (latest?.pending) return latest.promise;
    }
    const request = {
      id: ++nextRequestId,
      forced: forceRefresh,
      pending: true,
    } as TrustRequest;
    const nextState = state ?? {};
    nextState.latest = request;
    states.set(key, nextState);
    request.promise = (async (): Promise<SubstituteReadOnlyTurnPolicy> => {
      let policy: SubstituteReadOnlyTurnPolicy;
      try {
        const facts = await fetchFacts(appId, chatId);
        policy = facts.external === false
          ? { external: false, trust: 'internal' }
          : { external: true, trust: 'external' };
      } catch (error) {
        // Never reuse stale internal proof after a failed refresh. Unknown is
        // external for authorization purposes and gets its own audit trail.
        policy = { external: true, trust: 'unknown' };
        warn(`[substitute] chat trust unknown; using external read-only policy app=${appId} chat=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const currentState = states.get(key);
      const current = currentState?.latest;
      if (!currentState || !current || current.id !== request.id) {
        // A newer request owns the authorization answer. Its promise is retained
        // after settlement, so out-of-order completion cannot resurrect the old
        // internal result. If the whole chat state was evicted, fail closed.
        if (current && current.id > request.id) return current.promise;
        return { external: true, trust: 'unknown' };
      }
      currentState.cache = { policy, expiresAt: now() + ttlMs };
      states.set(key, currentState);
      if (policy.external) {
        logger.info(`[substitute] read-only external MCP downgrade app=${appId} chat=${chatId} trust=${policy.trust}`);
      }
      return policy;
    })().finally(() => {
      request.pending = false;
    });
    return request.promise;
  };
}

export const resolveSubstituteChatTrust = createSubstituteChatTrustResolver();

/** Worker processes deliberately do not call registerBot. Resolve the same
 * fresh bot config they already load for other host checks and use a one-shot
 * detached client (direct, clientAssertion and hosted all share this factory).
 * The daemon resolver above keeps using its registered long-lived client. */
export function createDetachedSubstituteChatTrustResolver(deps: {
  now?: () => number;
  ttlMs?: number;
  warn?: (message: string) => void;
} = {}) {
  return createSubstituteChatTrustResolver({
    ...deps,
    fetchFacts: async (appId, chatId) => {
      const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
      if (!bot) throw new Error(`Bot config not found: ${appId}`);
      return getChatRoutingFactsWithClient(createDetachedLarkClient(bot), chatId);
    },
  });
}

export const resolveDetachedSubstituteChatTrust = createDetachedSubstituteChatTrustResolver();
