/**
 * spoke 节点缓存的 hub 联邦名册（从原 group-secretary-report-forwarding 拆出，去掉秘书专用部分）。
 * 供同主人 Bot 互信（federated-bot-trust）和看板使用。
 */
import { getDeploymentIdentity } from './deployment-identity.js';
import { listMemberships, membershipCredentialsMatch, pinMembershipHub, type RemoteMembership } from './federation-membership-store.js';
import { logger } from '../utils/logger.js';

export interface FederationHubRoster {
  membership: RemoteMembership;
  deploymentIds: string[];
  bots: Array<{ appId: string; machineId: string; unionId?: string; adminUnionIds?: string[]; dispatchAdminUnionIds?: string[];
    larkTransportEnabled?: boolean; stale?: boolean;
    name?: string; machineName?: string; capability?: string | null }>;
}

function currentHubMembership(dataDir: string, saved: RemoteMembership): RemoteMembership | undefined {
  return listMemberships(dataDir).find(current => membershipCredentialsMatch(current, saved)
    && current.hubDeploymentId === saved.hubDeploymentId && !current.hubIdentityConflict);
}

const rosterCache = new Map<string, { roster: FederationHubRoster; receivedAt: number; expires: number; fetcher: typeof fetch }>();
export function cachedFederationHubRosters(
  dataDir: string,
  options: { maxAgeMs?: number; staleIfExpired?: boolean } = {},
): FederationHubRoster[] {
  return listMemberships(dataDir).flatMap(membership => {
    const key = JSON.stringify([dataDir, membership.hubUrl, membership.teamId]);
    const cached = rosterCache.get(key);
    if (cached && currentHubMembership(dataDir, cached.roster.membership)
      && (options.maxAgeMs === undefined || cached.receivedAt + options.maxAgeMs > Date.now())) {
      return [cached.roster];
    }
    if (!options.staleIfExpired) return [];
    // 鉴权用途不能把过期/刷新中的 last-known 当成消失：整份只作 stale 冲突证据，不提供 fresh 候选。
    const known = cached?.roster ?? lastVerifiedRosters.get(key);
    if (!known || !currentHubMembership(dataDir, known.membership)) return [];
    return [{ ...known, bots: known.bots.map(bot => ({ ...bot, stale: true })) }];
  });
}
/** 本机所属的每个 hub 是否都有新鲜名单：任何一个缺失或过期都算需要刷新。 */
export function federationHubRostersStale(dataDir: string, maxAgeMs: number): boolean {
  const selfId = getDeploymentIdentity(dataDir).deploymentId;
  return listMemberships(dataDir).some(membership => {
    if (membership.deploymentId !== selfId || membership.hubIdentityConflict) return false; // 刷新也不会取这些
    const cached = rosterCache.get(JSON.stringify([dataDir, membership.hubUrl, membership.teamId]));
    return !cached || cached.receivedAt + maxAgeMs <= Date.now() || !currentHubMembership(dataDir, cached.roster.membership);
  });
}
/**
 * 每个 hub 最后一次通过验证的名单：刷新失败不删，直到新的可信名单替换它，或成员资格 / 凭据变了。
 * 只用于 keepLastKnown 的回退，不算"新鲜"（新鲜度只看 rosterCache）。
 */
const lastVerifiedRosters = new Map<string, FederationHubRoster>();
/**
 * 同一 hub 的并发刷新按发起顺序编号：只有比已发布的更新的已验证响应才能写缓存 / lastVerified；
 * 晚到的旧响应既不发布，也不拿给本次调用选路（改用已发布的那份）。
 */
const rosterRequestSeq = new Map<string, number>();
/**
 * 成功与明确拒绝共用的终态水位；拒绝 tombstone 防止旧成功或 last-known 回退复活已作废身份。
 * 临时网络错误/5xx 不推进这个水位，仍由调用方的宽限窗口决定旧名册能否放行。
 */
const rosterTerminalSeq = new Map<string, number>();
const rosterTerminalRejections = new Set<string>();
/**
 * timeoutMs：单个 hub 的取名单时限（默认 4 秒）。keepLastKnown：某个 hub 在时限内没给出有效名单时，
 * 用它最后一次验证过的名单顶上，而不是当它不存在——这样一个慢 hub 既不会拖住健康 hub 的结果，
 * 它登记过的路由也一直参与多路冲突判断。offline：不发网络请求，只用新鲜缓存和最后验证过的名单。
 */
export async function refreshFederationHubRosters(dataDir: string, fetcher: typeof fetch = fetch,
  options: { cache?: boolean; timeoutMs?: number; keepLastKnown?: boolean; offline?: boolean } = {}): Promise<FederationHubRoster[]> {
  const selfId = getDeploymentIdentity(dataDir).deploymentId;
  const memberships = listMemberships(dataDir);
  const matches = await Promise.all(memberships.map(async (membership): Promise<FederationHubRoster | undefined> => {
    const cacheKey = JSON.stringify([dataDir, membership.hubUrl, membership.teamId]);
    const cached = rosterCache.get(cacheKey);
    const eligible = membership.deploymentId === selfId && !membership.hubIdentityConflict;
    const verified = lastVerifiedRosters.get(cacheKey);
    if (verified && (!eligible || !membershipCredentialsMatch(verified.membership, membership))) lastVerifiedRosters.delete(cacheKey);
    if (options.offline) {
      if (!eligible) return;
      if (cached && cached.expires > Date.now() && membershipCredentialsMatch(cached.roster.membership, membership)) return cached.roster;
      return options.keepLastKnown && !rosterTerminalRejections.has(cacheKey) ? lastVerifiedRosters.get(cacheKey) : undefined;
    }
    const fresh = await fetchHubRoster(membership, cacheKey, cached);
    if (fresh) return fresh;
    return options.keepLastKnown && eligible && !rosterTerminalRejections.has(cacheKey) ? lastVerifiedRosters.get(cacheKey) : undefined;
  }));
  // 汇总时别的调用可能已发布了某个 hub 更新的已验证名单（本次还在等别的 hub）：选路前按当前凭据换成最新发布的那份。
  // 只替换本次已纳入的 hub；本次没拿到的仍按原规则处理，不因此放宽失败。
  const latest = memberships.map((membership, index) => {
    const match = matches[index];
    const key = JSON.stringify([dataDir, membership.hubUrl, membership.teamId]);
    // 等待其它 hub 期间，本 hub 可能已被另一请求明确拒绝；当前 tombstone 优先于先前取得的 match。
    if (rosterTerminalRejections.has(key)) return undefined;
    const published = lastVerifiedRosters.get(key);
    const usable = published && membership.deploymentId === selfId && !membership.hubIdentityConflict
      && membershipCredentialsMatch(published.membership, membership);
    // 本次没拿到：只有 keepLastKnown 才用等待期间别的调用发布的名单（默认失败处理不变）。
    if (!match) return options.keepLastKnown && usable ? published : undefined;
    return usable && published !== match ? published : match;
  });
  return latest.filter((match): match is FederationHubRoster => !!match && !!currentHubMembership(dataDir, match.membership));

  async function fetchHubRoster(membership: RemoteMembership, cacheKey: string,
    cached: ReturnType<typeof rosterCache.get>): Promise<FederationHubRoster | undefined> {
    if (membership.deploymentId !== selfId || membership.hubIdentityConflict) { rosterCache.delete(cacheKey); return; }
    if (options.cache && cached && cached.fetcher === fetcher && cached.expires > Date.now()
      && membershipCredentialsMatch(cached.roster.membership, membership)
      && cached.roster.membership.hubDeploymentId === membership.hubDeploymentId) return cached.roster;
    // 请求前不清缓存：请求进行中或 hub 暂时不可达时，旧名单按 receivedAt 计龄，能不能用由调用方的 maxAgeMs 决定。
    const seq = (rosterRequestSeq.get(cacheKey) ?? 0) + 1;
    rosterRequestSeq.set(cacheKey, seq);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(4_000, options.timeoutMs ?? 4_000))); timer.unref?.();
    try {
      const response = await fetcher(`${membership.hubUrl}/api/federation/roster`, {
        headers: { authorization: `Bearer ${membership.syncToken}` }, signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) {
        // 5xx 当作 hub 暂时故障，保留旧名单；4xx 是 hub 明确拒绝（凭据失效、被移出团队），进入终态排序。
        if (response.status < 500) return reject(`http_${response.status}`);
        reportFailure(membership, cacheKey, `http_${response.status}`, seq);
        return;
      }
      const roster = await response.json() as { ok?: boolean; deployments?: Array<{ id?: string; local?: boolean }>;
        bots?: Array<{ larkAppId?: string; name?: string; capability?: string | null; botUnionId?: string; adminUnionIds?: unknown; dispatchAdminUnionIds?: unknown; larkTransportEnabled?: boolean;
          deployment?: { id?: string; name?: string; local?: boolean; stale?: boolean } }> };
      if (roster.ok !== true || !Array.isArray(roster.deployments)) return reject('invalid_roster');
      const hubs = roster.deployments.filter(deployment => deployment?.local === true);
      if (hubs.length !== 1 || typeof hubs[0].id !== 'string' || hubs[0].id === selfId) return reject('invalid_hub_identity');
      const pinned = pinMembershipHub(dataDir, membership, hubs[0].id);
      if (!pinned) return reject('hub_identity_mismatch');
      const deployments = roster.deployments.filter(deployment => typeof deployment?.id === 'string'
        && typeof deployment.local === 'boolean');
      const deploymentIds = [...new Set(deployments.map(deployment => deployment.id!))];
      const bots = Array.isArray(roster.bots) ? roster.bots.flatMap(bot => {
        if (typeof bot?.larkAppId !== 'string' || typeof bot.deployment?.id !== 'string') return [];
        const owners = deployments.filter(deployment => deployment.id === bot.deployment!.id);
        if (owners.length !== 1 || owners[0].local !== bot.deployment.local) return [];
        return [{ appId: bot.larkAppId, machineId: bot.deployment.id,
          name: typeof bot.name === 'string' ? bot.name : undefined,
          machineName: typeof bot.deployment.name === 'string' ? bot.deployment.name : undefined,
          capability: typeof bot.capability === 'string' ? bot.capability : null,
          adminUnionIds: Array.isArray(bot.adminUnionIds) && bot.adminUnionIds.length > 0
            && bot.adminUnionIds.every(admin => typeof admin === 'string' && admin.startsWith('on_'))
            ? [...new Set(bot.adminUnionIds)] as string[] : undefined,
          dispatchAdminUnionIds: bot.dispatchAdminUnionIds === undefined ? undefined
            : Array.isArray(bot.dispatchAdminUnionIds)
              && bot.dispatchAdminUnionIds.every(admin => typeof admin === 'string' && admin.startsWith('on_'))
              ? [...new Set(bot.dispatchAdminUnionIds)] as string[] : [],
          larkTransportEnabled: bot.larkTransportEnabled,
          stale: bot.deployment.stale !== false,
          ...(typeof bot.botUnionId === 'string' ? { unionId: bot.botUnionId } : {}) }];
      }) : [];
      const result = { membership: pinned, deploymentIds, bots };
      if ((rosterTerminalSeq.get(cacheKey) ?? 0) > seq) {
        // 较新的成功或拒绝已经生效：旧成功只能看到那个终态，不能再发布，也不能借 last-known 复活拒绝。
        return latestTerminalResult();
      }
      rosterTerminalSeq.set(cacheKey, seq);
      rosterTerminalRejections.delete(cacheKey);
      rosterCache.set(cacheKey, { roster: result, receivedAt: Date.now(), expires: Date.now() + 30_000, fetcher });
      lastVerifiedRosters.set(cacheKey, result);
      if (failingHubs.delete(cacheKey)) logger.info(`[federation] hub roster refresh recovered: team=${membership.teamId}`);
      return result;
    } catch (error) {
      // 网络错误、超时、响应体读不出来：当作暂时故障，保留旧名单。
      reportFailure(membership, cacheKey, controller.signal.aborted ? 'timeout' : (error instanceof Error ? error.message : String(error)), seq);
      return;
    }
    finally { clearTimeout(timer); }

    function latestTerminalResult(): FederationHubRoster | undefined {
      if (rosterTerminalRejections.has(cacheKey)) return undefined;
      const current = rosterCache.get(cacheKey)?.roster;
      return current && membershipCredentialsMatch(current.membership, membership) ? current : undefined;
    }

    function reject(reason: string): FederationHubRoster | undefined {
      if ((rosterTerminalSeq.get(cacheKey) ?? 0) > seq) return latestTerminalResult();
      rosterTerminalSeq.set(cacheKey, seq);
      rosterTerminalRejections.add(cacheKey);
      rosterCache.delete(cacheKey);
      reportFailure(membership, cacheKey, reason, seq);
      return undefined;
    }
  }
}

/** 正在失败的 hub：只在"成功→失败"和"失败→恢复"时各记一行，hub 长时间不可达也不会每分钟刷屏。 */
const failingHubs = new Set<string>();
function reportFailure(membership: RemoteMembership, cacheKey: string, reason: string, seq: number): void {
  if ((rosterTerminalSeq.get(cacheKey) ?? 0) > seq || failingHubs.has(cacheKey)) return;
  failingHubs.add(cacheKey);
  logger.warn(`[federation] hub roster refresh failed: team=${membership.teamId} reason=${reason}`);
}
