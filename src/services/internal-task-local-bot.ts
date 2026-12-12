import { loadBotConfigsCached, type BotConfig } from '../bot-registry.js';
import { validInternalTaskIngressConfig } from './internal-task-protocol.js';

// Each daemon registers just its own live bot. Resolve siblings from the
// host-owned inventory, never from an advertised profile or an incoming offer.
// Only a successful, unambiguous inventory lookup can prove absence.
export function findInternalTaskLocalBot(appId: string, hostId: string): BotConfig | undefined {
  return installedBot(loadBotConfigsCached({ strictRead: true }), appId, hostId);
}

function installedBot(inventory: readonly BotConfig[], appId: string, hostId: string): BotConfig | undefined {
  const matches = inventory.filter(bot => bot.larkAppId === appId);
  if (!matches.length) return undefined;
  const [bot] = matches;
  if (matches.length !== 1 || !hostId || !bot.internalTaskExecution?.enabled
      || bot.internalTaskExecution.hostId !== hostId) throw new Error('internal_source_host_unavailable');
  return bot;
}

export function requireInternalTaskLocalBot(appId: string, hostId: string): BotConfig {
  const bot = findInternalTaskLocalBot(appId, hostId);
  if (!bot) throw new Error('internal_source_host_unavailable');
  return bot;
}

/** The running configuration is an upper bound. Check both ends in one
 * current snapshot as well, so revocation takes effect before a restart. */
export function localSignalPeer(self: BotConfig, appId: string) {
  const host = self.internalTaskExecution;
  const ingress = self.internalTaskIngress;
  if (!host?.enabled || !validInternalTaskIngressConfig(ingress) || ingress.presentation !== 'card') return;
  const inventory = loadBotConfigsCached({ strictRead: true });
  const current = installedBot(inventory, self.larkAppId, host.hostId);
  const bot = installedBot(inventory, appId, host.hostId);
  const allows = (from: BotConfig, to: string) => {
    const config = from.internalTaskIngress;
    return validInternalTaskIngressConfig(config) && config.presentation === 'card'
      && config.fixedChatId === ingress.fixedChatId && (from.larkAppId === to
        || (config.peers.some(p => p.appId === to && p.receiverOpenId)
          && from.internalTaskExecution?.agents.some(a => a.appId === to && a.enabled && a.hostId === host.hostId)));
  };
  if (!current?.larkAppSecret || self.larkAppSecret !== current.larkAppSecret || !bot?.larkAppSecret
    || !allows(self, appId) || !allows(current, appId) || !allows(bot, self.larkAppId)) return;
  return { appId, secret: bot.larkAppSecret };
}
