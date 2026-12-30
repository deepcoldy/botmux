import { realpathSync } from 'node:fs';
import type { BotConfig } from '../bot-registry.js';
import type { DaemonSession } from '../core/types.js';
import { resolveSessionCliConfigDir } from '../core/cli-config-dir.js';
import { sandboxEnabled } from '../adapters/backend/sandbox.js';
import { expandHomePath } from '../utils/working-dir.js';
import { codexHome } from './codex-paths.js';
import { validateCodexConfigHome } from './codex-config-home.js';

/** This is a discovery override, not a second source of launch identity. Do
 * not offer a new host filesystem view to pooled, sandboxed or external CLIs. */
export function codexAdoptHistoryHome(bot: BotConfig, ds?: DaemonSession): string | undefined {
  if (bot.cliId !== 'codex' || !bot.codexAdoptHistoryDir) return undefined;
  const s = ds?.session;
  const cfg = ds?.initConfig;
  if ((s?.cliLaunchSnapshot?.cliId ?? s?.cliId ?? 'codex') !== 'codex') return undefined;
  return validateCodexConfigHome({
    ...bot, cliConfigDir: bot.codexAdoptHistoryDir,
    // The scan and launch homes may differ; equality is checked at admission.
    codexProfileHome: undefined,
    cliInstanceBinding: s?.cliInstanceBinding ?? cfg?.cliInstanceBinding,
    codexAuthSync: cfg?.codexAuthSync === 'isolated' ? 'isolated' : bot.codexAuthSync,
    sandbox: sandboxEnabled() ? true : (s?.sandbox ?? cfg?.sandbox ?? bot.sandbox),
    readIsolation: bot.readIsolation || cfg?.readIsolation,
    wrapperCli: s?.cliLaunchSnapshot?.wrapperCli || s?.wrapperCli || cfg?.wrapperCli || bot.wrapperCli,
    cliLaunchMode: s?.cliLaunchSnapshot?.cliLaunchMode || s?.cliLaunchMode || cfg?.cliLaunchMode || bot.cliLaunchMode,
    existingAppServerEndpoint: s?.existingAppServerEndpoint ?? cfg?.existingAppServerEndpoint,
    adoptMode: !!(s?.adoptedFrom || ds?.adoptedFrom || cfg?.adoptMode),
    backendType: s?.backendType ?? cfg?.backendType ?? bot.backendType,
  });
}

/** Capture the explicit override before discovery yields. Null means unset, so
 * existing launch-aware discovery still applies; undefined means this is not
 * a usable Codex history source. */
export function codexAdoptHistorySource(bot?: BotConfig, ds?: DaemonSession): string | null | undefined {
  if (bot?.cliId !== 'codex') return undefined;
  if (!bot.codexAdoptHistoryDir) return null;
  try {
    const home = codexAdoptHistoryHome(bot, ds);
    return home ? realpathSync(home) : undefined;
  } catch { return undefined; }
}

/** An import must work with the current topic's own launch home, including
 * a frozen default. Never copy a transcript or change the topic's credentials. */
export function canImportCodexAdoptHistory(home: string | null, bot: BotConfig | undefined, ds: DaemonSession): boolean {
  const s = ds.session;
  try {
    // An unset selection keeps existing launch behavior, unless the operator
    // has opted into an explicit source while that selection was pending.
    if (home === null) return bot?.cliId === 'codex' && !bot.codexAdoptHistoryDir;
    if (!bot) return false;
    const configured = codexAdoptHistoryHome(bot, ds);
    if (!configured) return false;
    const launch = resolveSessionCliConfigDir({
      cliId: 'codex', agentFrozen: s.agentFrozen, sessionCliConfigDir: s.cliConfigDir,
      codexProfileHome: s.codexProfileHome, cliLaunchSnapshot: s.cliLaunchSnapshot,
      cliInstanceBinding: s.cliInstanceBinding, adoptedFrom: s.adoptedFrom, botCliConfigDir: bot.cliConfigDir,
    });
    const source = realpathSync(home);
    return source === realpathSync(configured) && source === realpathSync(launch ? expandHomePath(launch) : codexHome());
  } catch { return false; }
}
