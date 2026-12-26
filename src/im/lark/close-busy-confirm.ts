import { t, type Locale } from '../../i18n/index.js';
import type { SessionCloseBusyState } from '../../core/session-close-busy.js';
import { plainText } from './card-primitives.js';

export function busyCloseConfirmTitle(locale?: Locale): string {
  return t('card.close_busy.confirm_title', undefined, locale);
}

function busyCloseReasonText(busy: SessionCloseBusyState, locale?: Locale): string {
  const reasons: string[] = [];
  if (busy.mainTurn) reasons.push(t('card.close_busy.reason_main', undefined, locale));
  if (busy.queuedInput) reasons.push(t('card.close_busy.reason_queued', undefined, locale));
  if (busy.backgroundTasks > 0) {
    reasons.push(t('card.close_busy.reason_background', { count: busy.backgroundTasks }, locale));
  }
  const separator = locale === 'en' ? '; ' : '；';
  const ending = locale === 'en' ? '. ' : '。';
  return `${reasons.join(separator)}${ending}`;
}

/** One shared reason/consequence rendering for the native dialog. Counts are
 *  numeric session facts, never markup. */
export function busyCloseConfirmText(busy: SessionCloseBusyState, locale?: Locale): string {
  return `${busyCloseReasonText(busy, locale)}${t('card.close_busy.confirm_text', undefined, locale)}`;
}

export function busyCloseNativeConfirm(busy: SessionCloseBusyState, locale?: Locale) {
  return {
    title: plainText(busyCloseConfirmTitle(locale)),
    text: plainText(busyCloseConfirmText(busy, locale)),
  };
}

/** Feedback for an unconfirmed stale-card click. Patchable cards are refreshed
 * in place; private one-shot snapshots cannot be PATCHed and only get a toast. */
export function busyCloseRefreshToast(
  busy: SessionCloseBusyState,
  locale?: Locale,
  feedback: 'private' | 'public' | 'unpatchable' = 'public',
): string {
  const key = feedback === 'private'
    ? 'card.close_busy.private_refresh_toast'
    : feedback === 'unpatchable'
      ? 'card.close_busy.unpatchable_refresh_toast'
      : 'card.close_busy.refresh_toast';
  return `${busyCloseReasonText(busy, locale)}${t(key, undefined, locale)}`;
}
