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
 * Structural discriminator for the raw file-lock timeout. The bind path has no
 * Bot Memory around-coordinator, so a post-commit managed-directory retention
 * release timeout surfaces as the plain `FileLockTimeoutError` class instead of
 * being normalized to `BotMemoryError(409, 'lock_timeout')`.
 */
export function isFileLockTimeoutError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && (error as { name?: unknown }).name === 'FileLockTimeoutError'
  );
}

/**
 * Codes whose failure point can be AFTER the bots.json rename.
 *
 * The around-coordinator wraps the whole write, and `writeRawConfigAtomic` runs
 * the managed-directory reservation release in a `finally` after the rename; a
 * release lock timeout or filesystem error is normalized by the outer wiki lock
 * wrapper into one of these codes. The same code can also be raised before the
 * write (e.g. state dir creation), but in every case "check /oncall status" is
 * the safe receipt — we must not claim the write did not happen. Each code keeps
 * its own wording because the cause differs (lock wait vs state I/O failure).
 */
const OUTCOME_UNKNOWN_MESSAGE_KEY = new Map<string, string>([
  ['lock_timeout', 'cmd.oncall.lock_timeout'],
  ['state_write_failed', 'cmd.oncall.state_write_unknown'],
]);

/**
 * Format coordinator failures for the chat /oncall commands.
 *
 * `lock_timeout` and `state_write_failed` are deliberately outcome-unknown: a
 * post-commit reservation release can fail after the bots.json rename has
 * committed, so the receipt directs the user to /oncall status instead of
 * asserting the write landed or did not.
 */
export function oncallBotMemoryFailureReceipt(
  action: 'bind' | 'unbind',
  error: BotMemoryError,
  loc: Locale,
): string {
  const unknownKey = OUTCOME_UNKNOWN_MESSAGE_KEY.get(error.code);
  if (unknownKey) {
    return t(unknownKey, undefined, loc);
  }
  return t(action === 'bind' ? 'cmd.oncall.bind_failed' : 'cmd.oncall.unbind_failed', {
    reason: error.code,
  }, loc);
}

/** Receipt for a raw lock timeout on the coordinator-less bind path. */
export function oncallLockTimeoutReceipt(loc: Locale): string {
  return t('cmd.oncall.lock_timeout', undefined, loc);
}

/**
 * Map any recognized oncall write-lock failure to a chat receipt. Returns
 * `undefined` for unrelated errors so the caller can rethrow them and preserve
 * the outer log-only catch semantics.
 */
export function oncallChatFailureReceipt(
  action: 'bind' | 'unbind',
  error: unknown,
  loc: Locale,
): string | undefined {
  if (isBotMemoryError(error)) {
    return oncallBotMemoryFailureReceipt(action, error, loc);
  }
  if (isFileLockTimeoutError(error)) {
    return oncallLockTimeoutReceipt(loc);
  }
  return undefined;
}
