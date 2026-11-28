/**
 * dispatch-exclusion.ts — 「不参与调度」(BotConfig.dispatchExcluded) 的统一判定。
 *
 * 一个 bot 被它的 owner 标成不参与调度后，秘书派活、`botmux dispatch` 与工作流自动分配
 * 都不能把它选为执行者；群里直接 @ 它对话不受影响（那条路径根本不经过这里）。
 *
 * 判定来源（任一为 true 即排除）：
 *  - 本机 bots.json（真源）；
 *  - federation 存下的远端部署名单（spoke 推给 hub 的那份）；
 *  - 调用方传入的 hub 汇总名单（spoke 从 hub 拉回的那份）。
 * 读不到时按"参与"处理：这是 owner 的偏好，不是安全边界，读失败不应让派活整体瘫掉。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadBotConfigs } from '../bot-registry.js';
import { listAllFederatedDeployments } from './federation-store.js';
import { FEDERATION_STALE_MS } from './federation-roster.js';
import { botsInfoObjectEntries, isBotsInfoRouteEntry } from './bots-info-shape.js';

export interface DispatchExclusionRosterBot { appId: string; dispatchExcluded?: boolean }
export interface DispatchExclusionRoster { bots: DispatchExclusionRosterBot[] }

export interface DispatchExclusionSources {
  localConfigs?: () => Array<{ larkAppId: string; dispatchExcluded?: boolean }>;
  federated?: (dataDir: string) => Array<{ deployment: { lastSeenAt?: number; bots: Array<{ larkAppId: string; dispatchExcluded?: boolean }> } }>;
  now?: number;
}

export function dispatchExcludedApps(
  dataDir: string,
  hubs: DispatchExclusionRoster[] = [],
  sources: DispatchExclusionSources = {},
): Set<string> {
  const out = new Set<string>();
  try {
    for (const bot of (sources.localConfigs ?? loadBotConfigs)()) if (bot.dispatchExcluded === true) out.add(bot.larkAppId);
  } catch { /* unreadable → participates */ }
  try {
    const now = sources.now ?? Date.now();
    for (const { deployment } of (sources.federated ?? listAllFederatedDeployments)(dataDir)) {
      // A deployment that stopped syncing may no longer host the bot; its old
      // record must not keep the bot excluded forever.
      if (typeof deployment.lastSeenAt === 'number' && now - deployment.lastSeenAt > FEDERATION_STALE_MS) continue;
      for (const bot of deployment.bots) if (bot.dispatchExcluded === true) out.add(bot.larkAppId);
    }
  } catch { /* unreadable → participates */ }
  for (const hub of hubs) for (const bot of hub.bots) if (bot.dispatchExcluded === true) out.add(bot.appId);
  return out;
}

/** Throws when any requested executor is excluded. The message names them so
 *  the user (or the model) can pick someone else instead of retrying. */
export function assertDispatchTargetsAllowed(
  dataDir: string,
  targets: readonly string[],
  hubs: DispatchExclusionRoster[] = [],
  sources: DispatchExclusionSources = {},
): void {
  const excluded = dispatchExcludedApps(dataDir, hubs, sources);
  const blocked = targets.filter(target => excluded.has(target));
  if (blocked.length) {
    throw new Error(`executor_dispatch_excluded：${blocked.join('、')} 已被标记为不参与调度，不能派活给它；请换一个执行者（群里直接 @ 它聊天不受影响）。`);
  }
}

/**
 * open_id → larkAppId for LOCAL bots marked excluded, as seen from `viewerAppId`
 * (open_id is app-scoped). Covers the `botmux dispatch --bot <open_id>` form:
 * the viewer's cross-ref (`bot-openids-<viewer>.json`, name → open_id) joined
 * with bots-info.json (larkAppId → name / self open_id).
 */
export function excludedLocalBotOpenIds(
  dataDir: string,
  viewerAppId: string,
  configs: Array<{ larkAppId: string; dispatchExcluded?: boolean }>,
): Map<string, string> {
  const out = new Map<string, string>();
  const excluded = new Set(configs.filter(cfg => cfg.dispatchExcluded === true).map(cfg => cfg.larkAppId));
  if (!excluded.size) return out;
  let crossRef: Record<string, string> = {};
  try {
    const path = join(dataDir, `bot-openids-${viewerAppId}.json`);
    if (existsSync(path)) crossRef = JSON.parse(readFileSync(path, 'utf-8')) ?? {};
  } catch { crossRef = {}; }
  try {
    const path = join(dataDir, 'bots-info.json');
    if (!existsSync(path)) return out;
    for (const entry of botsInfoObjectEntries(JSON.parse(readFileSync(path, 'utf-8'))).filter(isBotsInfoRouteEntry)) {
      if (!excluded.has(entry.larkAppId)) continue;
      if (typeof entry.botOpenId === 'string' && entry.botOpenId) out.set(entry.botOpenId, entry.larkAppId);
      const name = typeof entry.botName === 'string' ? entry.botName.trim() : '';
      const seen = name ? crossRef[name] : undefined;
      if (typeof seen === 'string' && seen.startsWith('ou_')) out.set(seen, entry.larkAppId);
    }
  } catch { /* unreadable → participates */ }
  return out;
}
