/**
 * User-facing reopen guidance for a closed Remote Runner conversation.
 *
 * A local CLI's close card offers a host resume command and working directory.
 * Neither applies to a Remote Runner user whose agent ran in a remote compute
 * sandbox. Instead, messaging the bot again in the same topic reopens the
 * conversation from its remote snapshot until the deployment's retention period
 * (`BOTMUX_REMOTE_CONTEXT_RETENTION_SECONDS`) expires.
 */
import { t, type Locale } from '../i18n/index.js';

export const REMOTE_CONTEXT_RETENTION_ENV = 'BOTMUX_REMOTE_CONTEXT_RETENTION_SECONDS';

/** How long a closed topic keeps its remote context, or undefined when the
 *  deployment sets no limit, an unreadable value, or 0. */
export function remoteContextRetentionSeconds(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[REMOTE_CONTEXT_RETENTION_ENV]?.trim() ?? '';
  if (!/^\d+$/.test(raw)) return undefined;
  const seconds = Number(raw);
  return seconds > 0 && Number.isSafeInteger(seconds) ? seconds : undefined;
}

/** Rounded down to whole days or hours so the card never promises more than is kept. */
function retentionLabel(seconds: number, locale?: Locale): string | undefined {
  const days = Math.floor(seconds / 86_400);
  if (days >= 1) return t('card.body.remote_reopen_days', { count: days }, locale);
  const hours = Math.floor(seconds / 3_600);
  return hours >= 1 ? t('card.body.remote_reopen_hours', { count: hours }, locale) : undefined;
}

/** Where a closed Remote Runner conversation lives: a group needs an @ to
 *  reach the bot again, while a private chat does not. */
export interface RemoteReopenPlace {
  scope?: 'thread' | 'chat';
  chatType?: 'group' | 'p2p';
}

/** Guidance line shown on a closed Remote Runner session card. */
export function remoteReopenHint(
  place: RemoteReopenPlace,
  retentionSeconds: number | undefined,
  locale?: Locale,
): string {
  const chat = place.scope === 'chat';
  const where = place.chatType === 'p2p'
    ? (chat ? 'p2p_chat' : 'p2p_topic')
    : (chat ? 'chat' : 'topic');
  const retention = retentionSeconds === undefined ? undefined : retentionLabel(retentionSeconds, locale);
  return retention
    ? t(`card.body.remote_reopen_${where}_within`, { retention }, locale)
    : t(`card.body.remote_reopen_${where}`, undefined, locale);
}

/** Idle auto-close notice for a Remote Runner conversation. */
export function remoteIdleCloseNotice(
  place: RemoteReopenPlace,
  idleDays: number,
  retentionSeconds: number | undefined,
  locale?: Locale,
): string {
  return t(place.scope === 'chat' ? 'session.idle_close_notice.remote_chat' : 'session.idle_close_notice.remote_topic', {
    days: String(idleDays),
    hint: remoteReopenHint(place, retentionSeconds, locale),
  }, locale);
}
