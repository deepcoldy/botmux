/**
 * The card a bot sends a person, privately, before it uses a login they made
 * through another bot (services/shared-login-consent.ts). Only that person can
 * answer it: the callback checks the operator against the open_id it was sent to.
 */
import { t, type Locale } from '../../i18n/index.js';

export const SHARED_LOGIN_CONSENT_ACTION = 'shared_login_consent';
/** An unanswered card stops working after this; the next refused command sends a new one. */
export const SHARED_LOGIN_CONSENT_CARD_TTL_MS = 24 * 60 * 60_000;

export function sharedLoginConsentCard(args: { openId: string; provider: string; locale?: Locale; now?: number }): string {
  const { openId, provider, locale } = args;
  const value = (decision: 'allow' | 'deny') => ({
    action: SHARED_LOGIN_CONSENT_ACTION, decision, target_open_id: openId, issued_at: args.now ?? Date.now(),
  });
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: t('card.shared_login_consent.title', { provider }, locale) } },
    elements: [
      { tag: 'markdown', content: t('card.shared_login_consent.body', { provider }, locale) },
      {
        tag: 'action',
        actions: [
          { tag: 'button', type: 'primary', text: { tag: 'plain_text', content: t('card.shared_login_consent.allow', undefined, locale) }, value: value('allow') },
          { tag: 'button', type: 'default', text: { tag: 'plain_text', content: t('card.shared_login_consent.deny', undefined, locale) }, value: value('deny') },
        ],
      },
    ],
  });
}

export function sharedLoginConsentResultCard(result: 'allowed' | 'continuing' | 'denied', provider: string, locale?: Locale): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    elements: [{
      tag: 'markdown',
      content: t({
        allowed: 'card.shared_login_consent.allowed',
        continuing: 'card.shared_login_consent.allowed_continuing',
        denied: 'card.shared_login_consent.denied',
      }[result], { provider }, locale),
    }],
  });
}
