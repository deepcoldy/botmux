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
