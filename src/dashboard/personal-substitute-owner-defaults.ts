import type { BotConfig, SubstituteTarget } from '../bot-registry.js';
import type { DeploymentIdentity } from '../services/deployment-identity.js';
import { LARK_UNION_ID_PATTERN } from '../services/trigger-types.js';

/** Only runtime-matchable identity fields plus display metadata cross this API
 * boundary. Never copy allowedUsers, emails, secrets, or daemon descriptors. */
type OwnerBot = Pick<BotConfig, 'ownerOpenId' | 'ownerUnionId'>;
type OnlineOwner = { resolvedAllowedUsers?: readonly string[] };

const LARK_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{1,128}$/;

function normalizedId(value: unknown, kind: 'open' | 'union'): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return (kind === 'open' ? LARK_OPEN_ID_PATTERN : LARK_UNION_ID_PATTERN).test(id) ? id : undefined;
}

function displayNameForUnion(
  unionId: string | undefined,
  deployment: Pick<DeploymentIdentity, 'ownerUnionId' | 'ownerName'>,
): string | undefined {
  const name = typeof deployment.ownerName === 'string' ? deployment.ownerName.trim() : '';
  return unionId && deployment.ownerUnionId === unionId && name ? name : undefined;
}

/** Tenant-stable Dashboard/deployment owner fallback. A union_id is portable
 * between this owner's Lark apps; no app-scoped open_id is guessed here. */
export function deploymentPersonalSubstituteOwnerTarget(
  deployment: Pick<DeploymentIdentity, 'ownerUnionId' | 'ownerName'>,
): SubstituteTarget | null {
  const unionId = normalizedId(deployment.ownerUnionId, 'union');
  if (!unionId) return null;
  const name = displayNameForUnion(unionId, deployment);
  return { unionId, ...(name ? { name } : {}) };
}

function rawOpenId(value: unknown): string | undefined {
  // Canonical getConfiguredOwnerOpenId/getOwnerOpenId use startsWith without
  // trimming. Branch on those exact bytes or a whitespace declaration could be
  // mistaken for a different, still-allowed person.
  return typeof value === 'string' && value.startsWith('ou_') ? value : undefined;
}

function targetForOpenId(value: string): SubstituteTarget | null {
  const openId = normalizedId(value, 'open');
  // Never "repair" an unusual canonical value by trimming it into another ID.
  return openId === value ? { openId } : null;
}

/** Resolve the default owner from the target daemon's current resolved
 * allowlist. The Dashboard cannot verify a raw ownerUnionId → openId mapping,
 * so it never pairs those fields or trusts an offline declaration. A configured
 * openId keeps priority only while still present in the live allowlist, matching
 * getOwnerOpenId; removal falls back to the first currently resolved person. */
export function botPersonalSubstituteOwnerTarget(
  bot: OwnerBot,
  online: OnlineOwner | undefined,
): SubstituteTarget | null {
  if (!online?.resolvedAllowedUsers) return null;
  const resolvedOpenIds = [...new Set(online.resolvedAllowedUsers
    .map(value => rawOpenId(value))
    .filter((value): value is string => !!value))];
  const firstResolved = resolvedOpenIds[0];
  const configuredOpenId = rawOpenId(bot.ownerOpenId);
  const configuredUnionId = typeof bot.ownerUnionId === 'string'
    && LARK_UNION_ID_PATTERN.test(bot.ownerUnionId)
    ? bot.ownerUnionId
    : undefined;
  if (!firstResolved) return null;

  // Once the declared openId is no longer allowed, every branch of
  // explicitOwner() falls back to the first currently resolved person.
  if (configuredOpenId && !resolvedOpenIds.includes(configuredOpenId)) {
    return targetForOpenId(firstResolved);
  }
  if (configuredUnionId) {
    // If the configured openId is first, a matching union selects it and a
    // missing/conflicting union falls back to that same first person. With no
    // configured openId, one resolved person is likewise the only possible
    // outcome. Every other shape depends on the unavailable raw union mapping.
    if (configuredOpenId === firstResolved || (!configuredOpenId && resolvedOpenIds.length === 1)) {
      return targetForOpenId(firstResolved);
    }
    return null;
  }
  const openId = configuredOpenId ?? firstResolved;
  // Without rawAllowedUserResolution, attaching ownerUnionId could silently add
  // a second person. Return exactly one independently matchable app-scoped ID.
  return targetForOpenId(openId);
}
