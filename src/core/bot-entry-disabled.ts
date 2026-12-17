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
