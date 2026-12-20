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

/** Project the CURRENT effective Bot owner using the same priority as
 * getOwnerOpenId(): an explicit open_id wins only while it remains in the
 * daemon's resolved allowlist; otherwise the first valid resolved open_id is
 * the current owner. A raw ownerUnionId carries no open_id mapping across the
 * dashboard process boundary, so it is never paired with the selected openId.
 *
 * Offline descriptors contain no resolved allowlist and therefore cannot prove
 * the current owner. Return null rather than resurrecting a stale declaration;
 * the tenant-stable deployment-owner fallback remains available separately. */
export function botPersonalSubstituteOwnerTarget(
  bot: OwnerBot,
  online: OnlineOwner | undefined,
): SubstituteTarget | null {
  if (!online) return null;
  const configuredOpenId = normalizedId(bot.ownerOpenId, 'open');
  const configuredUnionId = normalizedId(bot.ownerUnionId, 'union');
  const resolvedOpenIds = [...new Set((online.resolvedAllowedUsers ?? [])
    .map(value => normalizedId(value, 'open'))
    .filter((value): value is string => !!value))];
  if (configuredUnionId && resolvedOpenIds.length > 1) {
    // explicitOwner() also consults rawAllowedUserResolution, which is private
    // to the daemon. With multiple candidates, a hidden union→open mapping can
    // change the effective owner. The only mapping-independent multi-candidate
    // case is a configured openId that is already the first resolved owner.
    return configuredOpenId === resolvedOpenIds[0] ? { openId: resolvedOpenIds[0] } : null;
  }
  const openId = configuredOpenId && resolvedOpenIds.includes(configuredOpenId)
    ? configuredOpenId
    : resolvedOpenIds[0];
  return openId ? { openId } : null;
}
