import { frozenSessionSandboxMode, resolveSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { credentialSourceForcesBotHome } from './cli-credential-source.js';

/** Canonical parser wire form for a live `BotConfig.sandbox`: oncall → `true`,
 *  scratch → `'scratch'`, every other value (including raw `'off'`/invalid) →
 *  `false`. Publishing the raw string would leave a truthy `'off'` in memory and
 *  trip bare-truthy consumers until the next registry reload. Never throws. */
export function canonicalSandboxWire(raw: unknown): boolean | 'scratch' {
  const mode = frozenSessionSandboxMode(raw);
  return mode === 'oncall' ? true : mode === 'scratch' ? 'scratch' : false;
}

/** The launch/config fields that decide recap's context-dependent default.
 * Runtime combines the bot config with the session's frozen init config;
 * display and persistence callers use the bot's current config. */
export interface ReplyCardRecapConfig {
  cliId?: string;
  sandbox?: unknown;
  readIsolation?: boolean;
  credentialsSourceDir?: unknown;
  replyCardRecap?: unknown;
}

export interface ReplyCardRecapTransition {
  previous: ReplyCardRecapConfig;
  next: ReplyCardRecapConfig;
}

/** Match the registry parser for fields relevant to recap. In particular every
 * non-boolean recap value is absence, and an omitted legacy cliId is Claude. */
export function normalizeReplyCardRecapConfig(cfg?: ReplyCardRecapConfig): ReplyCardRecapConfig {
  return {
    cliId: cfg?.cliId ?? 'claude-code',
    sandbox: cfg?.sandbox,
    readIsolation: cfg?.readIsolation === true,
    credentialsSourceDir: cfg?.credentialsSourceDir,
    replyCardRecap: typeof cfg?.replyCardRecap === 'boolean' ? cfg.replyCardRecap : undefined,
  };
}

/** Isolated sessions retain their pre-default-ON behaviour: absence means off,
 * while an explicit true remains an opt-in. An invalid global sandbox value is
 * treated as isolated here (the worker refuses that spawn fail-closed). */
export function replyCardRecapIsolated(
  cfg: Pick<ReplyCardRecapConfig, 'cliId' | 'sandbox' | 'readIsolation' | 'credentialsSourceDir'>,
  envValue: string | undefined = process.env.BOTMUX_SANDBOX,
): boolean {
  let sandboxRequested: boolean;
  try {
    sandboxRequested = resolveSandboxMode({
      configSandbox: cfg.sandbox,
      readIsolation: cfg.readIsolation === true,
      envValue,
    }) !== 'off';
  } catch {
    return true;
  }
  return sandboxRequested || credentialSourceForcesBotHome({
    sourceDir: cfg.credentialsSourceDir,
    cliId: cfg.cliId ?? 'claude-code',
    sandboxRequested,
  });
}

export function replyCardRecapDefaultOn(
  cfg: Pick<ReplyCardRecapConfig, 'cliId' | 'sandbox' | 'readIsolation' | 'credentialsSourceDir'>,
  envValue: string | undefined = process.env.BOTMUX_SANDBOX,
): boolean {
  return !replyCardRecapIsolated(cfg, envValue);
}

/** Effective switch value. Explicit true/false always wins; only absence uses
 * the ordinary-vs-isolated default. */
export function resolveReplyCardRecap(
  cfg: ReplyCardRecapConfig,
  envValue: string | undefined = process.env.BOTMUX_SANDBOX,
): boolean {
  if (cfg.replyCardRecap === true) return true;
  if (cfg.replyCardRecap === false) return false;
  return replyCardRecapDefaultOn(cfg, envValue);
}

/** Runtime session value. Keep the legacy opt-in default if EITHER the frozen
 * launch or current bot config carries an isolation signal. The OR is deliberate:
 * old/incomplete init messages must not hide configured isolation, and removing
 * a bot default must not retroactively reopen a live isolated pane. */
export function resolveSessionReplyCardRecap(
  cfg: ReplyCardRecapConfig,
  launch?: ReplyCardRecapConfig,
  envValue: string | undefined = process.env.BOTMUX_SANDBOX,
): boolean {
  if (cfg.replyCardRecap === true) return true;
  if (cfg.replyCardRecap === false) return false;
  return !replyCardRecapIsolated(cfg, envValue)
    && !(launch && replyCardRecapIsolated(launch, envValue));
}

/** Whether any live-session shape could have an ON→OFF edge. This only avoids
 * waking the broadcaster for provably irrelevant commits; the broadcaster still
 * compares the actual frozen launch of every session before sending cancel. */
export function replyCardRecapTransitionMayRevoke(
  transition: ReplyCardRecapTransition,
  envValue: string | undefined = process.env.BOTMUX_SANDBOX,
): boolean {
  const launches = [
    undefined,
    { cliId: 'claude-code', sandbox: false },
    { cliId: 'claude-code', sandbox: 'oncall' },
  ];
  return launches.some(launch => resolveSessionReplyCardRecap(transition.previous, launch, envValue)
    && !resolveSessionReplyCardRecap(transition.next, launch, envValue));
}
