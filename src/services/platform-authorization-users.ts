import type { Brand } from '../im/lark/lark-hosts.js';
import { getIdentity } from '../im/lark/identity-cache.js';
import { readPlatformBinding, type PlatformBinding } from '../platform/binding.js';
import { getJson, deleteJson, type PostJsonResult } from '../platform/platform-http.js';
import { openIdsOfPerson } from './person-directory.js';
import { bumpCliAuthEpoch, readCliAuthEpoch } from './cli-auth-epoch.js';
import { dropPublishedIdentitiesForOpenId } from '../core/cli-identity.js';
import { capabilityOn, credentialSourceOf, type TriggerUserAuthConfig } from './trigger-user-auth.js';
import { listTriggerUserAuthUsers, type AuthorizationRoster, type PlatformTriggerUserAuthRosterUser } from './trigger-user-auth-users.js';
import type { TriggerUserToolStatus } from './trigger-user-auth-status.js';

export class PlatformAuthorizationError extends Error {
  constructor(readonly code: string) { super(code); }
}
const MACHINE_ROSTER_EPOCH = 'machine-authorization';

type Dependencies = { binding?: PlatformBinding | null };
function bindingOf(deps: Dependencies): PlatformBinding | null {
  return 'binding' in deps ? deps.binding ?? null : readPlatformBinding();
}
function checked(result: PostJsonResult, binding: PlatformBinding): Record<string, any> {
  if (result.status !== 200) throw new PlatformAuthorizationError(result.status === 404 ? 'platform_authorization_api_unavailable'
    : result.status === 401 || result.status === 403 ? 'platform_machine_authority_rejected' : 'platform_authorization_unavailable');
  const body = result.json as Record<string, any> | null;
  if (!body || body.ok !== true || body.machineId !== binding.machineId) throw new PlatformAuthorizationError('platform_authorization_invalid_response');
  return body;
}
function options(binding: PlatformBinding, signal?: AbortSignal) {
  return { headers: { authorization: `Bearer ${binding.machineToken}` }, timeoutMs: 10_000, signal };
}
function instant(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
function toolStatus(raw: Record<string, any> | undefined): TriggerUserToolStatus {
  if (!raw) return { state: 'unknown', basis: 'platform-record' };
  if (!['authorized', 'needs-login', 'revoked'].includes(raw.state)) throw new PlatformAuthorizationError('platform_authorization_invalid_response');
  return { state: raw.state, basis: 'platform-record',
    ...(['self', 'team', 'machine'].includes(raw.basis) ? { consentBasis: raw.basis } : {}),
    ...(instant(raw.authorizedAt) ? { authorizedAt: instant(raw.authorizedAt) } : {}),
    ...(instant(raw.lastUsedAt) ? { lastUsedAt: instant(raw.lastUsedAt) } : {}),
    ...(instant(raw.refreshExpiresAt) ? { refreshExpiresAt: instant(raw.refreshExpiresAt) } : {}),
  };
}

/** Uses the same source matrix as turn execution. Bound auto never falls back on failure. */
export async function listConfiguredAuthorizationUsers(input: {
  appId: string; brand: Brand; policy?: TriggerUserAuthConfig; knownOpenIds?: readonly string[]; signal?: AbortSignal;
}, deps: Dependencies = {}): Promise<AuthorizationRoster> {
  const binding = bindingOf(deps);
  const tools = (['bytedcli', 'lark-cli'] as const).filter(tool => {
    const capability = tool === 'bytedcli' ? 'bytecloud' : 'lark-user';
    const source = credentialSourceOf(input.policy, capability);
    return capabilityOn(input.policy, capability) && (source === 'platform' || (source === 'auto' && binding));
  });
  if (!tools.length) return listTriggerUserAuthUsers(input);
  if (!binding) throw new PlatformAuthorizationError('platform_machine_unbound');
  const rosterEpoch = readCliAuthEpoch(MACHINE_ROSTER_EPOCH);
  let result: PostJsonResult;
  try { result = await getJson(`${binding.platformUrl.replace(/\/+$/, '')}/v1/machine/credential-users?tools=${tools.join(',')}`, options(binding, input.signal)); }
  catch { input.signal?.throwIfAborted(); throw new PlatformAuthorizationError('platform_authorization_unavailable'); }
  if (readCliAuthEpoch(MACHINE_ROSTER_EPOCH) !== rosterEpoch) throw new PlatformAuthorizationError('platform_authorization_changed');
  const body = checked(result, binding);
  if (body.coverage !== 'platform-authorizations' || !Array.isArray(body.users)) throw new PlatformAuthorizationError('platform_authorization_invalid_response');
  const seen = new Set<string>();
  const users: PlatformTriggerUserAuthRosterUser[] = body.users.map((raw: Record<string, any>) => {
    if (!raw || typeof raw.unionId !== 'string' || !/^on_[A-Za-z0-9_-]{1,128}$/.test(raw.unionId)
      || !Array.isArray(raw.credentials) || seen.has(raw.unionId)) throw new PlatformAuthorizationError('platform_authorization_invalid_response');
    seen.add(raw.unionId);
    const openId = openIdsOfPerson(raw.unionId).find(person => person.appId === input.appId)?.openId;
    const name = (openId ? getIdentity(input.appId, openId)?.name : undefined) || (typeof raw.name === 'string' ? raw.name : undefined);
    const credentials = new Map<string, Record<string, any>>();
    for (const credential of raw.credentials) {
      if (!credential || !tools.includes(credential.tool) || credentials.has(credential.tool)) throw new PlatformAuthorizationError('platform_authorization_invalid_response');
      credentials.set(credential.tool, credential);
    }
    return { unionId: raw.unionId, ...(openId ? { openId } : {}), ...(name ? { userName: name } : {}),
      coverage: 'platform-authorizations', association: 'bot',
      tools: { bytedcli: toolStatus(credentials.get('bytedcli')), 'lark-cli': toolStatus(credentials.get('lark-cli')) },
    };
  });
  return { coverage: 'platform-authorizations', users, summary: {
    total: users.length,
    bytedcliAuthorized: users.filter(user => user.tools.bytedcli.state === 'authorized').length,
    bytedcliUnknown: users.filter(user => user.tools.bytedcli.state === 'unknown').length,
    larkAuthorized: users.filter(user => user.tools['lark-cli'].state === 'authorized').length, unattributed: 0,
  } };
}

export interface RevokePlatformAuthorizationResult {
  ok: true; unionId: string; scope: 'machine'; revoked: true; identitiesDropped: number; cacheInvalidated: boolean;
}
/** Remote block commits before retiring local leases. A retry completes partial local cleanup. */
export async function revokePlatformAuthorizationUser(input: { unionId: string; sessionDataDir: string }, deps: Dependencies = {}): Promise<RevokePlatformAuthorizationResult> {
  if (!/^on_[A-Za-z0-9_-]{1,128}$/.test(input.unionId)) throw new PlatformAuthorizationError('invalid_union_id');
  const binding = bindingOf(deps);
  if (!binding) throw new PlatformAuthorizationError('platform_machine_unbound');
  let response: PostJsonResult;
  try { response = await deleteJson(`${binding.platformUrl.replace(/\/+$/, '')}/v1/machine/credential-users/${encodeURIComponent(input.unionId)}`, options(binding)); }
  catch { throw new PlatformAuthorizationError('platform_authorization_unavailable'); }
  const body = checked(response, binding);
  if (body.unionId !== input.unionId || body.scope !== 'machine' || body.revoked !== true) throw new PlatformAuthorizationError('platform_authorization_invalid_response');
  let identitiesDropped = 0, cacheInvalidated = true;
  try { bumpCliAuthEpoch(MACHINE_ROSTER_EPOCH); } catch { cacheInvalidated = false; }
  try { bumpCliAuthEpoch(input.unionId); } catch { cacheInvalidated = false; }
  for (const person of openIdsOfPerson(input.unionId)) {
    try { bumpCliAuthEpoch(person.openId); } catch { cacheInvalidated = false; }
    // Removing the process-local cache does not depend on a successful disk
    // epoch write. Report a warning if the cross-daemon fence could not commit.
    try { identitiesDropped += dropPublishedIdentitiesForOpenId(input.sessionDataDir, person.openId); }
    catch { cacheInvalidated = false; }
  }
  return { ok: true, unionId: input.unionId, scope: 'machine', revoked: true, identitiesDropped, cacheInvalidated };
}
