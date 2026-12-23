import type { BotMemoryError } from '../services/bot-memory.js';
import { t, type Locale } from '../i18n/index.js';

/**
 * Structural discriminator for BotMemoryError.
 *
 * Deliberately does NOT use `instanceof` / a runtime import of bot-memory.js:
 * that module performs a top-level `registerOncallTraceSettingsCoordinator`
 * side effect, so statically importing it from command-handler pulls the whole
 * coordinator graph into every command test that partially mocks oncall-store.
 * BotMemoryError pins a stable `name` and a string `code` in its constructor.
 */
export function isBotMemoryError(error: unknown): error is BotMemoryError {
  return (
    typeof error === 'object'
    && error !== null
    && (error as { name?: unknown }).name === 'BotMemoryError'
    && typeof (error as { code?: unknown }).code === 'string'
  );
}

/**
 * Format coordinator failures for the chat /oncall commands.
 *
 * `lock_timeout` is deliberately outcome-unknown: a managed-directory
 * reservation release can time out after the bots.json rename has committed,
 * so the receipt must not claim the write did not happen.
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
