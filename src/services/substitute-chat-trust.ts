import { getChatRoutingFacts } from '../im/lark/client.js';
import { logger } from '../utils/logger.js';
import { BoundedMap } from '../utils/bounded-map.js';
import type { SubstituteReadOnlyTurnPolicy } from '../core/substitute-mode-policy.js';

export const SUBSTITUTE_CHAT_TRUST_TTL_MS = 60_000;

type CacheEntry = { policy: SubstituteReadOnlyTurnPolicy; expiresAt: number };
type FetchFacts = (appId: string, chatId: string) => Promise<{ external: boolean; mode: 'group' | 'p2p' }>;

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
  const cache = new BoundedMap<string, CacheEntry>(1000);
  const inFlight = new Map<string, Promise<SubstituteReadOnlyTurnPolicy>>();

  return async (appId: string, chatId: string): Promise<SubstituteReadOnlyTurnPolicy> => {
    const key = `${appId}::${chatId}`;
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now()) return cached.policy;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = (async (): Promise<SubstituteReadOnlyTurnPolicy> => {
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
      cache.set(key, { policy, expiresAt: now() + ttlMs });
      if (policy.external) {
        logger.info(`[substitute] read-only external MCP downgrade app=${appId} chat=${chatId} trust=${policy.trust}`);
      }
      return policy;
    })().finally(() => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  };
}

export const resolveSubstituteChatTrust = createSubstituteChatTrustResolver();
