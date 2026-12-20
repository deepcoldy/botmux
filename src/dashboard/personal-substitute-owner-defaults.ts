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

/** Resolve the default owner for one target Bot without combining identifiers
 * from different people. Explicit ownerOpenId/ownerUnionId are a declared pair
 * in bots.json and take priority. Otherwise use the live allowlist's first
 * resolved open_id on its own; never attach an unrelated deployment name. */
export function botPersonalSubstituteOwnerTarget(
  bot: OwnerBot,
  online: OnlineOwner | undefined,
  deployment: Pick<DeploymentIdentity, 'ownerUnionId' | 'ownerName'>,
): SubstituteTarget | null {
  const configuredOpenId = normalizedId(bot.ownerOpenId, 'open');
  const configuredUnionId = normalizedId(bot.ownerUnionId, 'union');
  const resolvedOpenId = online?.resolvedAllowedUsers
    ?.map(value => normalizedId(value, 'open'))
    .find((value): value is string => !!value);
  const openId = configuredOpenId ?? resolvedOpenId;
  if (openId) {
    const unionId = configuredOpenId ? configuredUnionId : undefined;
    const name = displayNameForUnion(unionId, deployment);
    return { openId, ...(unionId ? { unionId } : {}), ...(name ? { name } : {}) };
  }
  if (configuredUnionId) {
    const name = displayNameForUnion(configuredUnionId, deployment);
    return { unionId: configuredUnionId, ...(name ? { name } : {}) };
  }
  return null;
}
