import {
  getBot,
  getBotClient,
  hotReloadBotConfigSnapshot,
  loadBotConfigsCached,
  registerBot,
  type BotConfig,
} from '../bot-registry.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { logger } from '../utils/logger.js';

/**
 * Dashboard has no boot-time bot registration loop. Ensure the target app from
 * the CURRENT bots.json before any Feishu lookup, including after bot additions,
 * credential/brand changes, apiOnly transitions, removals, and config rewrites.
 *
 * This is deliberately Dashboard-only: daemon transport identity changes still
 * require the daemon restart enforced by its own config watcher.
 */
export interface DashboardLarkClientDeps {
  loadConfigs: () => readonly BotConfig[];
  getBot: typeof getBot;
  getBotClient: typeof getBotClient;
  registerBot: typeof registerBot;
  hotReloadConfig: typeof hotReloadBotConfigSnapshot;
}

const defaultDeps: DashboardLarkClientDeps = {
  // The cached loader still rereads the file and fails closed on any change or
  // read error; strictRead keeps raw validator values out of our warning logs.
  loadConfigs: () => loadBotConfigsCached({ strictRead: true }),
  getBot,
  getBotClient,
  registerBot,
  hotReloadConfig: hotReloadBotConfigSnapshot,
};

function clientAssertionIdentity(config: Pick<BotConfig, 'clientAssertion'>): string {
  return JSON.stringify(config.clientAssertion ?? null);
}

function sameTransportIdentity(current: BotConfig, next: BotConfig): boolean {
  return current.larkAppSecret === next.larkAppSecret
    && clientAssertionIdentity(current) === clientAssertionIdentity(next)
    && JSON.stringify(current.larkTransport ?? { mode: 'direct' })
      === JSON.stringify(next.larkTransport ?? { mode: 'direct' })
    && normalizeBrand(current.brand) === normalizeBrand(next.brand)
    && (current.apiOnly === true) === (next.apiOnly === true);
}

function conciseError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 300);
}

/** Return a client for larkAppId, or throw without ever using stale credentials. */
export function ensureDashboardLarkClient(
  larkAppId: string,
  overrides: Partial<DashboardLarkClientDeps> = {},
): ReturnType<typeof getBotClient> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    // Always reload before consulting the process cache. An already-registered
    // client must not bypass a broken config, a removed bot, or a secret rotation.
    const configured = deps.loadConfigs().find(candidate => candidate.larkAppId === larkAppId);
    if (!configured) throw new Error(`Bot ${larkAppId} is absent from the current bots.json`);
    // Registration normalizes a few fields in place. Do not mutate the shared
    // cached loader's object; this is the same JSON data just read from bots.json.
    const config = JSON.parse(JSON.stringify(configured)) as BotConfig;
    // loadBotConfigs validates this too. Keep the local guard so alternate config
    // sources cannot make the SDK constructor fail after a stale client was used.
    if (config.apiOnly !== true && config.larkTransport?.mode !== 'hosted'
      && !config.larkAppSecret && !config.clientAssertion) {
      throw new Error(`Bot ${larkAppId} has no Feishu app secret or clientAssertion`);
    }

    let current: ReturnType<typeof getBot> | undefined;
    try { current = deps.getBot(larkAppId); } catch { /* lazy registration below */ }
    if (!current || !sameTransportIdentity(current.config, config)) {
      deps.registerBot(config);
    } else if (JSON.stringify(current.config) !== JSON.stringify(config)) {
      // Keep the registered config object (and bot metadata) stable while syncing
      // non-transport edits. The identity equality above is its required guard.
      deps.hotReloadConfig(larkAppId, config);
    }
    return deps.getBotClient(larkAppId);
  } catch (error) {
    logger.warn(
      `[dashboard:lark-client] cannot initialize bot ${larkAppId}: ${conciseError(error)}; `
      + 'refusing Feishu identity lookup',
    );
    throw error;
  }
}
