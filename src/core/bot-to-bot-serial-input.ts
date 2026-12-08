/**
 * Effective policy for serializing inbound messages sent by OTHER bots behind
 * the active CLI turn (the #4583 bot-to-bot Queue rule), with a machine-wide
 * default and a per-bot tri-state override.
 *
 * Precedence (first defined wins):
 *   1. per-bot `bots.json` `botToBotSerialInput` (`true` / `false`)
 *   2. global `~/.botmux/config.json` top-level `botToBotSerialInput`
 *   3. the built-in default `true` — preserving the #4583 behaviour for every
 *      existing install (old configs without the key keep queueing).
 *
 * The value is read live on every ingress decision (the global reader has a
 * short TTL cache and same-process writes invalidate immediately; the per-bot
 * registry is synced in memory by the config stores), so a Dashboard flip takes
 * effect without restarting any daemon.
 *
 * `false` means a foreign bot's message is treated exactly like a human
 * message: on CLIs that accept input while busy (Claude Code, Codex, Codex
 * App, …) it is inserted into the running turn through the normal steer/input
 * channel instead of being parked behind the active turn. The explicit
 * first-line `@steer` directive is still parsed and stripped either way.
 *
 * This module is intentionally pure (no filesystem / registry imports) so the
 * precedence table is trivially testable on both the Vitest and Bun engines.
 */

/** Built-in default: bot-to-bot serial queueing stays ON (legacy behaviour). */
export const BOT_TO_BOT_SERIAL_INPUT_DEFAULT = true;

/** Structural view of either config layer that may carry the switch. */
export interface BotToBotSerialInputConfig {
  botToBotSerialInput?: boolean;
}

/**
 * Resolve the effective bot-to-bot serial-input switch for one bot.
 *
 * `undefined` / missing keys at every layer fall through to the next; only an
 * explicit boolean at a higher-precedence layer pins the result. Non-boolean
 * garbage is ignored (the config normalizers already drop it, but the resolver
 * stays defensive for hand-edited / partial snapshots).
 */
export function resolveBotToBotSerialInput(
  botCfg: BotToBotSerialInputConfig | null | undefined,
  globalCfg: BotToBotSerialInputConfig | null | undefined,
): boolean {
  const perBot = botCfg?.botToBotSerialInput;
  if (typeof perBot === 'boolean') return perBot;
  const global = globalCfg?.botToBotSerialInput;
  if (typeof global === 'boolean') return global;
  return BOT_TO_BOT_SERIAL_INPUT_DEFAULT;
}
