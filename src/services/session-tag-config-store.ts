import { getBot } from '../bot-registry.js';
import { rmwBotEntry } from './config-store.js';
import { parseHookCommand } from './hook-runner.js';
import type { SessionTagConfig } from './session-tag-config.js';
import { normalizeSessionTagConfig } from './session-tag-config-validation.js';

/** Dashboard-only sessionTag writer. Deliberately outside bot-config-store's
 * CONFIG_FIELDS: chat commands cannot edit executable paths or this switch. */
export async function updateSessionTagConfig(
  larkAppId: string,
  raw: unknown,
): Promise<{ ok: true; config: SessionTagConfig } | { ok: false; reason: string }> {
  const normalized = normalizeSessionTagConfig(raw);
  if (!normalized) return { ok: false, reason: 'invalid_session_tag' };
  // Disabled form is a draft editor: allow unfinished text. The moment it is
  // enabled, both executable paths must parse successfully.
  if (normalized.enabled) {
    for (const command of [normalized.optionsCommand, normalized.submitCommand]) {
      try {
        parseHookCommand(command);
      } catch {
        return { ok: false, reason: 'invalid_session_tag_command' };
      }
    }
  }

  let bot: ReturnType<typeof getBot>;
  try { bot = getBot(larkAppId); }
  catch { return { ok: false, reason: 'bot_not_registered' }; }

  // The Dashboard form (and older clients) may omit relatedTopicsHint; preserve
  // an existing explicit value instead of resetting it to the default off.
  const omittedRelatedTopicsHint = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    && !Object.prototype.hasOwnProperty.call(raw, 'relatedTopicsHint');
  if (omittedRelatedTopicsHint && bot.config.sessionTag?.relatedTopicsHint !== undefined) {
    normalized.relatedTopicsHint = bot.config.sessionTag.relatedTopicsHint;
  }

  const result = await rmwBotEntry(larkAppId, entry => {
    entry.sessionTag = normalized;
    return { write: true, result: undefined };
  });
  if (!result.ok) return { ok: false, reason: result.reason };
  bot.config.sessionTag = normalized;
  return { ok: true, config: normalized };
}
