/**
 * Persistent hot-reload store for per-Bot `nativeOwnerSendEnabled` in `bots.json`.
 * Uses the shared `rmwBotEntry` file lock and updates in-memory `BotState`
 * inside `onCommitted` (before the cross-process lock releases) so concurrent
 * toggles can never invert disk vs memory order.
 */
import { getBot, loadBotConfigsCached } from '../bot-registry.js';
import { dashboardEventBus } from '../core/dashboard-events.js';
import { normalizeNativeOwnerSendEnabled } from '../core/native-owner-send-policy.js';
import { rmwBotEntry } from './config-store.js';

export function getBotNativeOwnerSendEnabled(larkAppId: string): boolean | undefined {
  try {
    return normalizeNativeOwnerSendEnabled(getBot(larkAppId).config.nativeOwnerSendEnabled);
  } catch {
    try {
      const cfg = loadBotConfigsCached().find(bot => bot.larkAppId === larkAppId);
      return normalizeNativeOwnerSendEnabled(cfg?.nativeOwnerSendEnabled);
    } catch {
      return undefined;
    }
  }
}

export async function setBotNativeOwnerSendEnabled(
  larkAppId: string,
  enabled: boolean,
): Promise<{ ok: true; nativeOwnerSendEnabled: boolean } | { ok: false; reason: string }> {
  if (typeof enabled !== 'boolean') {
    return { ok: false, reason: 'invalid_native_owner_send_enabled' };
  }
  let saved: { ok: true; result: boolean } | { ok: false; reason: string };
  try {
    saved = await rmwBotEntry(
      larkAppId,
      entry => {
        entry.nativeOwnerSendEnabled = enabled;
        return { write: true, result: enabled };
      },
      {
        onCommitted: () => {
          try {
            getBot(larkAppId).config.nativeOwnerSendEnabled = enabled;
          } catch {
            // Offline/Dashboard standalone persistence: bots.json is updated cleanly.
          }
        },
      },
    );
  } catch {
    return { ok: false, reason: 'config_persist_failed' };
  }
  if (!saved.ok) return { ok: false, reason: saved.reason };
  try {
    dashboardEventBus.publish({
      type: 'bots.changed',
      body: { signature: `native-owner-send:${larkAppId}:${enabled ? '1' : '0'}` },
    });
  } catch {
    // Non-fatal UI notification.
  }
  return { ok: true, nativeOwnerSendEnabled: enabled };
}
