/**
 * Persistent per-bot stop switch.
 *
 * A disabled entry keeps its raw `bots.json` array slot (and therefore its
 * `BOTMUX_BOT_INDEX`, default process name and log file), but is absent from
 * the supervised fleet. This is intentionally different from `apiOnly`:
 * an apiOnly bot still runs a core-only daemon and serves its HTTP control
 * API, while a disabled bot has no daemon at all.
 */
export function isBotEntryDisabled(entry: unknown): boolean {
  return Boolean(
    entry
    && typeof entry === 'object'
    && !Array.isArray(entry)
    && (entry as Record<string, unknown>).disabled === true,
  );
}

/**
 * Result of reconciling a durable start-bot command with the current raw
 * bots.json slots.
 *
 * - `start`: the exact slot (or a unique App-ID relocation) is enabled.
 * - `discard`: the App is disabled or no longer configured; the stale command
 *   can be acknowledged safely.
 * - `defer`: the old index drifted and the App ID matches multiple rows, so a
 *   safe replacement index cannot be determined. Leave the command queued.
 */
export type BotStartSlotResolution =
  | { action: 'start'; botIndex: number; entry: Record<string, unknown> }
  | { action: 'discard'; reason: 'disabled' | 'missing' }
  | { action: 'defer'; reason: 'ambiguous_app_id' };

function entryAppId(entry: unknown): string {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '';
  const appId = (entry as Record<string, unknown>).larkAppId;
  return typeof appId === 'string' ? appId : '';
}

export function resolveBotStartSlot(
  entries: readonly unknown[],
  ref: { appId?: string; botIndex?: number },
): BotStartSlotResolution {
  const appId = typeof ref.appId === 'string' ? ref.appId : '';
  const requestedIndex = Number.isInteger(ref.botIndex) && (ref.botIndex as number) >= 0
    ? ref.botIndex as number
    : -1;
  const indexed = requestedIndex >= 0 ? entries[requestedIndex] : undefined;

  // An exact slot match wins, even when another row has the same App ID.
  // Duplicate hosted/direct rows are legitimate, and the command explicitly
  // addressed this index; checking "any disabled row with this App ID" first
  // would incorrectly discard a healthy duplicate.
  if (indexed && typeof indexed === 'object' && !Array.isArray(indexed)) {
    const indexedAppId = entryAppId(indexed);
    if (!appId || !indexedAppId || indexedAppId === appId) {
      return isBotEntryDisabled(indexed)
        ? { action: 'discard', reason: 'disabled' }
        : { action: 'start', botIndex: requestedIndex, entry: indexed as Record<string, unknown> };
    }
  }

  if (!appId) return { action: 'defer', reason: 'ambiguous_app_id' };

  const matches: Array<{ index: number; entry: unknown }> = [];
  entries.forEach((entry, index) => {
    if (entryAppId(entry) === appId) matches.push({ index, entry });
  });
  if (matches.length === 0) return { action: 'discard', reason: 'missing' };
  if (matches.length > 1) return { action: 'defer', reason: 'ambiguous_app_id' };

  const only = matches[0]!;
  if (isBotEntryDisabled(only.entry)) return { action: 'discard', reason: 'disabled' };
  return {
    action: 'start',
    botIndex: only.index,
    entry: only.entry as Record<string, unknown>,
  };
}

/** Backwards-compatible boolean view of the disabled-slot decision. */
export function isDisabledBotSlot(
  entries: readonly unknown[],
  ref: { appId?: string; botIndex?: number },
): boolean {
  const resolution = resolveBotStartSlot(entries, ref);
  return resolution.action === 'discard' && resolution.reason === 'disabled';
}

/**
 * The `start-bot` activation gate verdict for a disabled slot, or `null` when
 * the entry is not disabled. Kept as a pure seam so the CLI gate is testable
 * without spawning the whole command.
 */
export function disabledBotStartRejection(
  appId: string,
  entry: unknown,
): { ok: false; reason: 'not_ready'; message: string } | null {
  if (!isBotEntryDisabled(entry)) return null;
  return {
    ok: false,
    reason: 'not_ready',
    message: `appId ${appId} is disabled in bots.json (disabled: true); set it to false or remove the field, then retry start-bot (or run botmux restart)`,
  };
}
