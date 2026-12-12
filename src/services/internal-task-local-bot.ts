import { loadBotConfigsCached, type BotConfig } from '../bot-registry.js';

// Each daemon registers just its own live bot. Resolve siblings from the
// host-owned inventory, never from an advertised profile or an incoming offer.
// Only a successful, unambiguous inventory lookup can prove absence.
export function findInternalTaskLocalBot(appId: string, hostId: string): BotConfig | undefined {
  const matches = loadBotConfigsCached({ strictRead: true }).filter(bot => bot.larkAppId === appId);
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
