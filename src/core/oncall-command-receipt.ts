import type { BotMemoryError } from '../services/bot-memory.js';
import { t, type Locale } from '../i18n/index.js';

/**
 * Format coordinator failures for the chat /oncall commands.
 *
 * `lock_timeout` is deliberately outcome-unknown: a managed-directory
 * reservation release can time out after the bots.json rename has committed.
 */
export function oncallBotMemoryFailureReceipt(
  action: 'bind' | 'unbind',
  error: BotMemoryError,
  loc: Locale,
): string {
  if (error.code === 'lock_timeout') {
    return t('cmd.oncall.lock_timeout', undefined, loc);
  }
  return t(action === 'bind' ? 'cmd.oncall.bind_failed' : 'cmd.oncall.unbind_failed', {
    reason: error.code,
  }, loc);
}
