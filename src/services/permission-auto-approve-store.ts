/**
 * Runtime daemon persistence for per-bot `autoApprovePermissionRequests`.
 *
 * Uses async `rmwBotEntry` (non-blocking `withFileLock` + `runDurableConfigMutation`)
 * so card clicks never self-deadlock against concurrent in-process `rmwBotEntry`
 * writers (e.g. Dashboard `PUT /api/bot-grant-prefs` or `/botconfig`).
 *
 * In-memory `bot.config.autoApprovePermissionRequests` is updated inside
 * `onCommitted` while still holding the file lock, keeping disk and memory
 * strictly ordered. A per-bot monotonic mutation epoch allows speculative
 * rollbacks (`expectedEpoch`) to abort safely if another admin write landed
 * in the meantime.
 */
import { getBot, getLoadedConfigPath } from '../bot-registry.js';
import { rmwBotEntry } from './config-store.js';
import { validateBotConfigEntries } from '../setup/bots-config-validation.js';
import type { SetBotAutoApproveResult } from '../setup/bots-store.js';

export type PermissionAutoApproveWriteResult =
  | (Extract<SetBotAutoApproveResult, { ok: true }> & { epoch: number })
  | Extract<SetBotAutoApproveResult, { ok: false }>;

const mutationEpochs = new Map<string, number>();

export function currentPermissionAutoApproveEpoch(larkAppId: string): number {
  return mutationEpochs.get(larkAppId) ?? 0;
}

/** Called inside a bots.json write lock (e.g. grant-prefs-store onCommitted)
 *  whenever another surface mutates `autoApprovePermissionRequests`. */
export function bumpPermissionAutoApproveEpoch(larkAppId: string): number {
  const next = (mutationEpochs.get(larkAppId) ?? 0) + 1;
  mutationEpochs.set(larkAppId, next);
  return next;
}

export interface SetBotAutoApproveOptions {
  path?: string;
  syncMemory?: boolean;
  /**
   * Conditional write guard (for race-loss rollback): if provided, the mutation
   * proceeds ONLY if the bot's current mutation epoch still equals `expectedEpoch`
   * when the file lock is acquired. Otherwise returns `{ ok: true, changed: false }`
   * without touching disk or memory, so a losing rollback never clobbers a newer
   * intentional enable from Dashboard or another card.
   */
  expectedEpoch?: number;
}

export async function setBotAutoApprovePermissionRequests(
  larkAppId: string,
  enabled: boolean,
  options: SetBotAutoApproveOptions = {},
): Promise<PermissionAutoApproveWriteResult> {
  if (!larkAppId) return { ok: false, reason: 'missing_lark_app_id' };
  if (typeof enabled !== 'boolean') return { ok: false, reason: 'invalid_value' };
  const path = options.path ?? getLoadedConfigPath();
  if (!path) return { ok: false, reason: 'config_path_unknown' };

  const syncMemory = options.syncMemory !== false;
  let committedEpoch = currentPermissionAutoApproveEpoch(larkAppId);

  try {
    const res = await rmwBotEntry<PermissionAutoApproveWriteResult>(
      larkAppId,
      (entry) => {
        if (
          options.expectedEpoch !== undefined
          && currentPermissionAutoApproveEpoch(larkAppId) !== options.expectedEpoch
        ) {
          return {
            write: false,
            result: {
              ok: true as const,
              enabled: entry.autoApprovePermissionRequests === true,
              changed: false,
              epoch: currentPermissionAutoApproveEpoch(larkAppId),
            },
          };
        }

        const alreadyTarget = enabled
          ? entry.autoApprovePermissionRequests === true
          : !Object.hasOwn(entry, 'autoApprovePermissionRequests');
        if (alreadyTarget) {
          // Still bump epoch when explicitly asserting target state (unless this
          // is a conditional rollback) so an earlier losing write cannot revert it.
          const epoch = options.expectedEpoch === undefined
            ? bumpPermissionAutoApproveEpoch(larkAppId)
            : currentPermissionAutoApproveEpoch(larkAppId);
          committedEpoch = epoch;
          if (syncMemory) {
            try { getBot(larkAppId).config.autoApprovePermissionRequests = enabled || undefined; } catch { /* unregistered */ }
          }
          return {
            write: false,
            result: { ok: true as const, enabled, changed: false, epoch },
          };
        }

        const wasEnabled = entry.autoApprovePermissionRequests === true;
        const candidate: Record<string, unknown> = { ...entry };
        if (enabled) candidate.autoApprovePermissionRequests = true;
        else delete candidate.autoApprovePermissionRequests;

        const validation = validateBotConfigEntries([candidate]);
        if (!validation.ok) {
          return {
            write: false,
            result: { ok: false as const, reason: validation.message },
          };
        }

        if (enabled) entry.autoApprovePermissionRequests = true;
        else delete entry.autoApprovePermissionRequests;

        return {
          write: true,
          result: {
            ok: true as const,
            enabled,
            changed: wasEnabled !== enabled,
            epoch: currentPermissionAutoApproveEpoch(larkAppId) + 1,
          },
        };
      },
      {
        path,
        onCommitted: () => {
          committedEpoch = bumpPermissionAutoApproveEpoch(larkAppId);
          if (syncMemory) {
            try {
              getBot(larkAppId).config.autoApprovePermissionRequests = enabled || undefined;
            } catch {
              // Bot may not be registered in isolated tests.
            }
          }
        },
      },
    );

    if (!res.ok) return { ok: false, reason: res.reason };
    if (!res.result.ok) return res.result;
    return { ...res.result, epoch: committedEpoch };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
