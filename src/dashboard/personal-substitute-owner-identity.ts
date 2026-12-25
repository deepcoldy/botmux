import type { SubstituteTarget } from '../bot-registry.js';

const LARK_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{1,128}$/;
const LARK_UNION_ID_PATTERN = /^on_[A-Za-z0-9_-]{1,128}$/;

function normalizedId(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return pattern.test(id) ? id : undefined;
}

/** Add a tenant-stable ID only when the selected Bot resolved it from the exact
 * same app-scoped Open ID. A missing, malformed, or conflicting resolution
 * leaves the original target untouched; declarations from different sources
 * are never combined into a guessed identity pair. */
export function mergeVerifiedPersonalSubstituteOwnerUnionId(
  target: SubstituteTarget,
  resolution: { openId?: string; unionId?: string },
): SubstituteTarget {
  const openId = normalizedId(target.openId, LARK_OPEN_ID_PATTERN);
  const resolvedOpenId = normalizedId(resolution.openId, LARK_OPEN_ID_PATTERN);
  const unionId = normalizedId(resolution.unionId, LARK_UNION_ID_PATTERN);
  if (!openId || target.openId !== openId || resolvedOpenId !== openId || !unionId) return { ...target };
  if (target.unionId !== undefined && target.unionId !== unionId) return { ...target };
  return { ...target, unionId };
}
