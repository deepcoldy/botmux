import { loadBotConfigsCached } from '../bot-registry.js';
import { getDeploymentIdentity } from './deployment-identity.js';
import { listAllFederatedDeployments } from './federation-store.js';
import { FEDERATION_STALE_MS } from './federation-roster.js';
import { buildTeamRoster } from './team-roster.js';
import { refreshFederationHubRosters } from './federation-hub-roster.js';
import { listOnlineDaemons } from '../utils/daemon-discovery.js';

export interface FederationBotCandidate {
  larkAppId: string; name: string; machineId: string; machineName: string;
  capability: string | null; online: boolean; inChat: boolean;
}
type CandidateEvidence = FederationBotCandidate & { dispatchExcluded?: boolean; larkTransportEnabled?: boolean };

export function selectFederationBotCandidates(input: CandidateEvidence[], selfAppId: string, limit = 30): FederationBotCandidate[] {
  const grouped = new Map<string, CandidateEvidence[]>();
  for (const candidate of input) {
    if (!/^cli_[A-Za-z0-9_-]+$/.test(candidate.larkAppId)) continue;
    grouped.set(candidate.larkAppId, [...grouped.get(candidate.larkAppId) ?? [], candidate]);
  }
  return [...grouped.entries()].flatMap(([appId, versions]) => {
    if (appId === selfAppId || new Set(versions.map(entry => entry.machineId)).size !== 1
      || versions.some(entry => entry.dispatchExcluded || entry.larkTransportEnabled === false)) return [];
    const candidate = versions[0];
    return [{ larkAppId: appId, name: candidate.name.slice(0, 160), machineId: candidate.machineId,
      machineName: candidate.machineName.slice(0, 160), capability: candidate.capability?.slice(0, 500) ?? null,
      online: versions.some(entry => entry.online), inChat: versions.some(entry => entry.inChat) }];
  }).sort((left, right) => Number(right.online) - Number(left.online) || left.larkAppId.localeCompare(right.larkAppId))
    .slice(0, Math.max(0, Math.min(limit, 5000)));
}

export async function federationBotCandidates(dataDir: string, selfAppId: string,
  options: { chatAppIds?: string[]; federationOnly?: boolean; limit?: number } = {}): Promise<FederationBotCandidate[]> {
  const local = getDeploymentIdentity(dataDir);
  const present = new Set(options.chatAppIds ?? []);
  const evidence: CandidateEvidence[] = [];
  if (!options.federationOnly) {
    const roster = buildTeamRoster(dataDir);
    const online = new Set(listOnlineDaemons(dataDir).map(daemon => daemon.larkAppId));
    for (const bot of loadBotConfigsCached()) {
      if (options.chatAppIds && !present.has(bot.larkAppId)) continue;
      const running = roster.bots.find(entry => entry.larkAppId === bot.larkAppId);
      evidence.push({ larkAppId: bot.larkAppId, name: bot.displayName || running?.name || bot.larkAppId, machineId: local.deploymentId,
        machineName: local.name, capability: running?.capability ?? null, online: online.has(bot.larkAppId), inChat: present.has(bot.larkAppId),
        dispatchExcluded: bot.dispatchExcluded, larkTransportEnabled: !bot.apiOnly });
    }
  }
  for (const { deployment } of listAllFederatedDeployments(dataDir)) {
    for (const bot of deployment.bots) evidence.push({ larkAppId: bot.larkAppId, name: bot.botName,
      machineId: deployment.deploymentId, machineName: deployment.name, capability: bot.capability ?? null,
      online: Date.now() - deployment.lastSeenAt < FEDERATION_STALE_MS, inChat: present.has(bot.larkAppId),
      dispatchExcluded: bot.dispatchExcluded, larkTransportEnabled: bot.larkTransportEnabled });
  }
  for (const hub of await refreshFederationHubRosters(dataDir, fetch, { cache: true })) {
    for (const bot of hub.bots) {
      if (bot.machineId === local.deploymentId) continue;
      evidence.push({ larkAppId: bot.appId, name: bot.name ?? bot.appId, machineId: bot.machineId,
        machineName: bot.machineName ?? bot.machineId, capability: bot.capability ?? null, online: bot.stale === false,
        inChat: present.has(bot.appId), dispatchExcluded: bot.dispatchExcluded, larkTransportEnabled: bot.larkTransportEnabled });
    }
  }
  return selectFederationBotCandidates(evidence, selfAppId, options.limit);
}
