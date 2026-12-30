import { resolveUserUnionId as defaultResolveUserUnionId } from './client.js';
import type { CardActionData } from './card-handler.js';

/** Resolved operator identity returned by `resolveCardOperatorUnionId`. */
export interface CardOperatorIdentity {
  /** Verified `on_`-prefixed union_id, or `undefined` when verification fails. */
  unionId?: string;
  /** The verified `operator.open_id` echoed back for audit/log purposes. Never
   *  used as an authn/authz proxy when `unionId` is absent. */
  openId?: string;
}

/** Optional deps for `resolveCardOperatorUnionId` — production omits, tests
 *  inject a fake `resolveUserUnionId` to avoid hitting the Lark contact API. */
export interface ResolveCardOperatorUnionIdDeps {
  resolveUserUnionId?: (larkAppId: string, openId: string) => Promise<{ unionId?: string; name?: string }>;
}

/**
 * Resolve the verified `union_id` of the operator who clicked a card button.
 *
 * Three-state semantics:
 *  1. `operator.union_id` starts with `on_` → trust it directly.
 *  2. `operator.union_id` is present but does NOT start with `on_` (e.g.
 *     `ou_xxx`, malformed) → reject; do NOT fallback. Trusting `open_id`
 *     after a malformed verified field would be a bypass.
 *  3. `operator.union_id` is absent → fall back to
 *     `resolveUserUnionId(larkAppId, openId)`, accepting only `on_`-prefixed
 *     results.
 *
 * In every failure mode (missing open_id, fallback returns no unionId,
 * fallback throws) the function returns `{ openId }` with `unionId` left
 * undefined, so callers fail closed.
 *
 * `action.value` is NEVER read here — see the unit tests that pin that
 * contract.
 */
export async function resolveCardOperatorUnionId(
  data: CardActionData,
  larkAppId: string,
  deps: ResolveCardOperatorUnionIdDeps = {},
): Promise<CardOperatorIdentity> {
  const openId = data.operator?.open_id;
  if (!openId) return {};
  const verified = data.operator?.union_id;
  if (typeof verified === 'string') {
    // Verified field present — must be on_ prefix or we reject. Fallback is
    // deliberately skipped: a malformed verified identity is a stronger
    // negative signal than its absence.
    if (verified.startsWith('on_')) return { unionId: verified, openId };
    return { openId };
  }
  // Verified field absent — fallback to the contact API. Wrapped in try/catch
  // so resolver errors don't bubble up and surprise card-callback paths.
  const resolver = deps.resolveUserUnionId ?? defaultResolveUserUnionId;
  try {
    const { unionId } = await resolver(larkAppId, openId);
    if (typeof unionId === 'string' && unionId.startsWith('on_')) {
      return { unionId, openId };
    }
    return { openId };
  } catch {
    return { openId };
  }
}
