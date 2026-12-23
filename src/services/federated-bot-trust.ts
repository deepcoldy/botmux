import { loadBotConfigs } from '../bot-registry.js';
import { readBotAdminUnions } from './bot-admin-unions-store.js';
import { getDeploymentIdentity } from './deployment-identity.js';
import { FEDERATION_STALE_MS, FEDERATION_TRUST_ROSTER_GRACE_MS } from './federation-roster.js';
import { listAllFederatedDeployments } from './federation-store.js';
import { cachedFederationHubRosters } from './federation-hub-roster.js';

export function trustsFederatedSameOwnerBot(dataDir: string, appId: string,
  allowedUsers: readonly string[] | undefined, senderUnionId?: string): boolean {
  if (!senderUnionId?.startsWith('on_')) return false;
  try {
    const configs = loadBotConfigs();
    const receiver = configs.find(bot => bot.larkAppId === appId);
    if (!receiver || receiver.apiOnly || receiver.trustSameOwnerBots === false
      || JSON.stringify(receiver.allowedUsers) !== JSON.stringify(allowedUsers)) return false;
    const mine = readBotAdminUnions(dataDir, appId, receiver.allowedUsers);
    if (!mine?.exact || mine.admins.size === 0) return false;
    const selfId = getDeploymentIdentity(dataDir).deploymentId;
    const bots = listAllFederatedDeployments(dataDir).flatMap(({ deployment }) => deployment.bots.map(bot => ({
      appId: bot.larkAppId, machineId: deployment.deploymentId, unionId: bot.botUnionId,
      adminUnionIds: bot.adminUnionIds, larkTransportEnabled: bot.larkTransportEnabled,
      stale: Date.now() - deployment.lastSeenAt > FEDERATION_STALE_MS,
    })));
    for (const hub of cachedFederationHubRosters(dataDir, { maxAgeMs: FEDERATION_TRUST_ROSTER_GRACE_MS })) {
      if (hub.membership.deploymentId === selfId) bots.push(...hub.bots.map(bot => ({
        appId: bot.appId, machineId: bot.machineId, unionId: bot.unionId,
        adminUnionIds: bot.adminUnionIds, larkTransportEnabled: bot.larkTransportEnabled,
        stale: bot.stale !== false,
      })));
    }
    const matches = bots.filter(bot => bot.unionId === senderUnionId);
    if (matches.length === 0 || new Set(matches.map(bot => JSON.stringify([bot.appId, bot.machineId]))).size !== 1) return false;
    const candidate = matches[0];
    if (candidate.machineId === selfId || configs.some(bot => bot.larkAppId === candidate.appId)) return false;
    if (bots.some(bot => bot.appId === candidate.appId && bot.machineId !== candidate.machineId)) return false;
    return matches.every(bot => !bot.stale && bot.larkTransportEnabled === true && Array.isArray(bot.adminUnionIds)
      && bot.adminUnionIds.length > 0 && bot.adminUnionIds.every(admin => mine.admins.has(admin)));
  } catch { return false; }
}
