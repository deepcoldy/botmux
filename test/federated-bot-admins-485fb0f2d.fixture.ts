import type { FederatedBot } from '../src/services/federation-store.js';

const MAX_BOTS = 200;

export function sanitizeBots485fb0f2d(input: unknown): FederatedBot[] {
  if (!Array.isArray(input)) return [];
  const out: FederatedBot[] = [];
  for (const raw of input.slice(0, MAX_BOTS)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.larkAppId !== 'string' || !r.larkAppId) continue;
    out.push({
      larkAppId: r.larkAppId,
      botName: typeof r.botName === 'string' ? r.botName : r.larkAppId,
      cliId: typeof r.cliId === 'string' ? r.cliId : '',
      botUnionId: typeof r.botUnionId === 'string' ? r.botUnionId : undefined,
      adminUnionIds: Array.isArray(r.adminUnionIds) && r.adminUnionIds.length > 0
        && r.adminUnionIds.every(admin => typeof admin === 'string' && admin.startsWith('on_'))
        ? [...new Set(r.adminUnionIds)] as string[] : undefined,
      capability: typeof r.capability === 'string' ? r.capability : null,
      hasTeamRole: !!r.hasTeamRole,
      // Preserve the remote's transport capability. ABSENT (pre-capability spoke)
      // stays undefined → consumers treat undefined as legacy normal (true).
      // Only an explicit boolean is propagated, so a false (apiOnly) survives.
      larkTransportEnabled: typeof r.larkTransportEnabled === 'boolean' ? r.larkTransportEnabled : undefined,
      ...(r.dispatchExcluded === true ? { dispatchExcluded: true } : {}),
      ownerUnionId: typeof r.ownerUnionId === 'string' ? r.ownerUnionId : undefined,
      ownerName: typeof r.ownerName === 'string' ? r.ownerName : undefined,
    });
  }
  return out;
}
