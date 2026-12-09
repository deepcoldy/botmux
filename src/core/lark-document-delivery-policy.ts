import type { BotConfig } from '../bot-registry.js';
import { larkUserNative } from '../services/trigger-user-auth.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';

/** The saved choice stays dormant when mode, capabilities or binding change. */
export function larkBotDocumentDeliveryEnabled(
  bot: Pick<BotConfig, 'larkBotDocumentDelivery' | 'triggerUserAuth' | 'larkToolBinding'>,
): boolean {
  return bot.larkBotDocumentDelivery === true
    && bytecloudBrokerEnabled(bot.triggerUserAuth)
    && larkUserNative(bot.triggerUserAuth)
    && bot.larkToolBinding !== false;
}
