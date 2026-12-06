/**
 * What {@link deliverAuthLink} does when Feishu refuses this bot's DM because
 * the person is outside the bot's availability: on a platform-bound host the
 * platform bot DMs the same message, and when nothing reaches the person the
 * bot's admins are asked to add them to the availability.
 */
import { effectiveBotDisplayName, getBot, getDashboardAdminOpenIds } from '../bot-registry.js';
import { t, localeForBot } from '../i18n/index.js';
import { sendUserMessage } from '../im/lark/client.js';
import { readPlatformBinding } from '../platform/binding.js';
import { relayAuthLinkViaPlatform } from '../platform/auth-link-relay-client.js';
import { logger } from '../utils/logger.js';
import { platformUnionIdFor } from './platform-credential-source.js';
import { AuthLinkWriteCancelledError, type OutOfRangeEscalation } from './auth-link-delivery.js';

/** The same person stays out of range until an admin publishes a new app
 *  version; one notice per bot and person within this window is enough. */
const ADMIN_NOTICE_MS = 60 * 60_000;
const adminNotices = new Map<string, { at: number; sent: Promise<boolean> }>();

/** `isCurrent`: the authorization the message belongs to is still live; checked before each send. */
export function outOfRangeEscalation(larkAppId: string, openId: string, isCurrent?: () => boolean): OutOfRangeEscalation {
  const botName = effectiveBotDisplayName(getBot(larkAppId));
  return {
    botName,
    ...(readPlatformBinding() ? {
      relayViaPlatform: async (text: string) => {
        const unionId = await platformUnionIdFor(larkAppId, openId);
        if (!unionId) return 'unavailable' as const;
        const result = await relayAuthLinkViaPlatform({ unionId, appId: larkAppId, text }, { isCurrent });
        if (result !== 'sent') logger.warn(`[auth-link] platform relay to ${openId} for ${larkAppId}: ${result}`);
        return result;
      },
    } : {}),
    notifyAdmins: async () => {
      const key = `${larkAppId}|${openId}`;
      const now = Date.now();
      for (const [k, notice] of adminNotices) if (now - notice.at >= ADMIN_NOTICE_MS) adminNotices.delete(k);
      if (isCurrent?.() === false) return false;
      const existing = adminNotices.get(key);
      if (existing) return existing.sent;
      const sent = (async () => {
        const text = t('auth_link.admin_out_of_range', { person: `<at user_id="${openId}"></at>`, bot: botName }, localeForBot(larkAppId));
        let told = false;
        for (const admin of getDashboardAdminOpenIds(larkAppId)) {
          if (isCurrent?.() === false) break;
          if (admin === openId) continue;
          try {
            await sendUserMessage(larkAppId, admin, text, 'text', undefined, undefined, {
              beforeWrite: () => { if (isCurrent?.() === false) throw new AuthLinkWriteCancelledError(); },
            });
            told = true;
          } catch (error) {
            logger.warn(`[auth-link] out-of-range notice to admin ${admin} of ${larkAppId} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return told;
      })();
      const notice = { at: now, sent };
      adminNotices.set(key, notice);
      const told = await sent;
      if (!told && adminNotices.get(key) === notice) adminNotices.delete(key);
      return told;
    },
  };
}
