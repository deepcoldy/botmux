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
 * Match a queued start-bot command to a raw `bots.json` slot that is disabled.
 *
 * The command carries the stable raw `botIndex` from when it was enqueued and
 * an `appId` identity. AppId is the strong identity; the index is only trusted
 * when the indexed slot carries no conflicting appId (rows inserted/removed
 * above it can shift indexes). Used by the supervisor to discard a stale
 * persistent start replay for a bot that was disabled after the command was
 * enqueued.
 */
export function isDisabledBotSlot(
  entries: readonly unknown[],
  ref: { appId?: string; botIndex?: number },
): boolean {
  if (typeof ref.appId === 'string' && ref.appId) {
    if (entries.some(entry => isBotEntryDisabled(entry)
      && (entry as { larkAppId?: unknown } | null)?.larkAppId === ref.appId)) {
      return true;
    }
  }
  if (Number.isInteger(ref.botIndex) && (ref.botIndex as number) >= 0) {
    const indexed = entries[ref.botIndex as number];
    if (isBotEntryDisabled(indexed)) {
      const indexedAppId = (indexed as { larkAppId?: unknown } | null)?.larkAppId;
      // Index drift: the slot now holds a different app than the command. Let
      // the appId check above decide rather than spawning by a stale index.
      if (typeof ref.appId === 'string' && ref.appId
        && typeof indexedAppId === 'string' && indexedAppId
        && indexedAppId !== ref.appId) {
        return false;
      }
      return true;
    }
  }
  return false;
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
