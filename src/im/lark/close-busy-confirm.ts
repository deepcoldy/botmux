import { t, type Locale } from '../../i18n/index.js';
import type { SessionCloseBusyState } from '../../core/session-close-busy.js';
import { callbackButton, plainText } from './card-primitives.js';

export function busyCloseConfirmTitle(locale?: Locale): string {
  return t('card.close_busy.confirm_title', undefined, locale);
}

/** One shared reason/consequence rendering for the native dialog and the
 *  backend fallback card. Counts are numeric session facts, never markup. */
export function busyCloseConfirmText(busy: SessionCloseBusyState, locale?: Locale): string {
  const reasons: string[] = [];
  if (busy.mainTurn) reasons.push(t('card.close_busy.reason_main', undefined, locale));
  if (busy.queuedInput) reasons.push(t('card.close_busy.reason_queued', undefined, locale));
  if (busy.backgroundTasks > 0) {
    reasons.push(t('card.close_busy.reason_background', { count: busy.backgroundTasks }, locale));
  }
  const separator = locale === 'en' ? '; ' : '；';
  const ending = locale === 'en' ? '. ' : '。';
  return `${reasons.join(separator)}${ending}${t('card.close_busy.confirm_text', undefined, locale)}`;
}

export function busyCloseNativeConfirm(busy: SessionCloseBusyState, locale?: Locale) {
  return {
    title: plainText(busyCloseConfirmTitle(locale)),
    text: plainText(busyCloseConfirmText(busy, locale)),
  };
}

export interface BusyCloseCardBinding {
  sessionId: string;
  rootId: string;
  larkAppId: string;
  chatId: string;
  cliId?: string;
  /** Private snapshots and separate operator-only cards bypass the public
   *  durable lifecycle lane, exactly like the existing private close action. */
  visibility?: 'private';
}

function busyCloseActionBase(binding: BusyCloseCardBinding): Record<string, string> {
  return {
    session_id: binding.sessionId,
    root_id: binding.rootId,
    lark_app_id: binding.larkAppId,
    chat_id: binding.chatId,
    ...(binding.cliId ? { cli_id: binding.cliId } : {}),
    ...(binding.visibility ? { visibility: binding.visibility } : {}),
  };
}

/** Compact second-step card used when a historically idle card races with new
 *  live work. Identity comes only from the current server-side session. */
export function buildBusyCloseConfirmCard(
  binding: BusyCloseCardBinding,
  busy: SessionCloseBusyState,
  locale?: Locale,
): string {
  const actionBase = busyCloseActionBase(binding);
  return JSON.stringify({
    config: { wide_screen_mode: true },
    elements: [
      {
        tag: 'markdown',
        content: `**${busyCloseConfirmTitle(locale)}**\n\n${busyCloseConfirmText(busy, locale)}`,
      },
      {
        tag: 'action',
        actions: [
          callbackButton(t('card.close_busy.confirm_button', undefined, locale), 'danger', {
            action: 'close', confirm_busy: '1', ...actionBase,
          }),
          callbackButton(t('card.reply_actions.cancel', undefined, locale), 'default', {
            action: 'close', busy_close_cancel: '1', ...actionBase,
          }),
        ],
      },
    ],
  });
}
