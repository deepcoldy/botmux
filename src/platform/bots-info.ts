import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadBotConfigs } from '../bot-registry.js';
import { getBotSpecialties } from '../services/bot-profile-store.js';
import { getBotUnionId } from '../services/bot-union-ids-store.js';
import { normalizeBotsInfoRouteEntries } from '../services/bots-info-shape.js';
import { platformBotTransportInfo, platformBotTriggerUserAuthInfo, type PlatformBotInfo } from './tunnel-client.js';

/** 读本机 bots-info.json，转成上报给平台的 bot 概要（人→机器→bot + 拉群用）。 */
export function readPlatformBotsInfo(dataDir: string): PlatformBotInfo[] {
  try {
    const fp = join(dataDir, 'bots-info.json');
    if (!existsSync(fp)) return [];
    const entries = normalizeBotsInfoRouteEntries(JSON.parse(readFileSync(fp, 'utf8')));
    // Merge per-bot team-visibility config (showInTeam) from bots.json by
    // larkAppId so the platform team page can hide bots. Default: showInTeam =
    // true (shown). bots.json may be unreadable from the dashboard process →
    // fall back to the default. apiOnly is read from the same config to derive
    // `mentionable` (a core-only bot has no Feishu transport → can't be @-ed).
    const cfgByAppId = new Map<string, {
      showInTeam?: boolean;
      apiOnly?: boolean;
      larkTransport?: import('../bot-registry.js').BotConfig['larkTransport'];
      triggerUserAuth?: import('../bot-registry.js').BotConfig['triggerUserAuth'];
    }>();
    let configsLoaded = false;
    try {
      for (const cfg of loadBotConfigs()) {
        cfgByAppId.set(cfg.larkAppId, {
          showInTeam: cfg.showInTeam, apiOnly: cfg.apiOnly, larkTransport: cfg.larkTransport,
          triggerUserAuth: cfg.triggerUserAuth,
        });
      }
      configsLoaded = true;
    } catch {
      // 保留既有降级：配置暂时不可读时仍按缓存上报并使用默认能力字段，
      // 不能把一次读取故障放大成平台清空全部 Bot。
    }

    // bots.json 成功加载后是 Bot 集合的权威来源，过滤已删除配置留下的历史
    // 缓存。空数组同样权威，不能误走上面的故障降级。反过来，只有配置而尚
    // 未写入 bots-info 的新 Bot 不在此合成：openId/name/avatar 仍等待名片探测，
    // 保持既有启动语义。这里只读共享缓存，不在心跳读取路径物理清理仍供离线
    // 名称展示与路由使用的历史资料，避免把一次异常读取扩大成缓存数据删除。
    const visibleEntries = configsLoaded ? entries.filter(entry => cfgByAppId.has(entry.larkAppId)) : entries;
    return visibleEntries
      .map((e) => {
        const cfg = cfgByAppId.get(e.larkAppId);
        return {
          appId: e.larkAppId,
          openId: e.botOpenId,
          name: e.botName || e.larkAppId || 'bot',
          avatar: e.botAvatarUrl || undefined,
          cli: e.cliId ?? undefined,
          showInTeam: cfg?.showInTeam !== false, // default true
          // 自家消息回声学到的租户稳定 union_id（可能尚未学到 → undefined）。
          // 平台聚合团队 roster 用，见 bot-union-ids-store / platform-team-store。
          unionId: e.larkAppId ? getBotUnionId(dataDir, e.larkAppId) : undefined,
          // 团队维度 Agent 互查（additive，交接契约 §端点2 / register|heartbeat）：
          //  · specialties：owner 预配的专长标签（bot-profiles），发现/拉群匹配依据，仅展示不可信。
          //  · mentionable：是否有飞书传输身份能被 @（core-only/apiOnly → false）。cfg 读不到
          //    时保守按可传输(true)，与 team-bot-directory「undefined 按可传输」同源
          //    （fail-open 仅在本机自报、无跨部署放大风险；真正的 no-transport 由 apiOnly 明示）。
          specialties: e.larkAppId ? getBotSpecialties(dataDir, e.larkAppId) : [],
          mentionable: cfg?.apiOnly !== true,
          ...platformBotTransportInfo(cfg?.larkTransport),
          // Unknown while bots.json is unreadable; an explicit false is reserved
          // for a Bot whose real configuration was loaded successfully.
          ...(cfg ? platformBotTriggerUserAuthInfo(cfg.triggerUserAuth) : {}),
        };
      })
      .filter((b) => b.appId);
  } catch {
    return [];
  }
}
