import { config } from '../config.js';
import type { BotConfig } from '../bot-registry.js';
import type { CliId } from '../adapters/cli/types.js';
import type { BackendType } from '../adapters/backend/types.js';
import type { DaemonSession } from './types.js';
import { reconcilePairedBackendId, resolvePairedBackendId } from './remote-cli-ids.js';
import { zeroPromptInjectionUnsupportedReason } from './zero-prompt-support.js';
import { EntryAgentConfigError } from './entry-agent.js';

/** An entry choice changes the CLI while retaining the bot's execution backend and prompt policy. */
export function assertEntryAgentBackend(
  bot: Partial<Pick<BotConfig, 'cliId' | 'backendType' | 'riff' | 'promptInjection' | 'sandbox' | 'readIsolation' | 'codexRpcInput'>>,
  cliId: CliId,
): void {
  const backend = resolvePairedBackendId(bot.cliId, bot.backendType, config.daemon.backendType);
  const selectedBackend = resolvePairedBackendId(cliId, bot.backendType, config.daemon.backendType);
  if (cliId === 'riff' || bot.riff !== undefined || backend === 'riff') {
    throw new EntryAgentConfigError('Riff requires bot-level backend configuration and cannot be selected per entry');
  }
  if (backend !== selectedBackend) {
    throw new EntryAgentConfigError(`Entry Agent ${cliId} requires backend ${selectedBackend}; this bot uses ${backend}`);
  }
  if (bot.promptInjection === 'none') {
    const reason = zeroPromptInjectionUnsupportedReason(cliId, { ...bot, backendType: selectedBackend });
    if (reason) throw new EntryAgentConfigError(`Entry Agent ${cliId} cannot use zero prompt injection: ${reason}`);
  }
}

/**
 * Planned backend type for an opening prompt before `forkWorker` stamps
 * `ds.session.backendType`. Mirrors `resolvePairedSpawnBackendType` in
 * `persistent-backend.ts` while remaining a dependency-free leaf so callers
 * avoid adding new named imports onto heavily partial-mocked modules.
 *
 * A live worker's frozen `initConfig.backendType` always wins.
 */
export function plannedOpeningBackendType(
  ds: Pick<DaemonSession, 'initConfig'> & { session: Pick<DaemonSession['session'], 'backendType'> },
  cliId: CliId,
  botCfg?: Pick<BotConfig, 'backendType'>,
): BackendType {
  if (ds.initConfig?.backendType && (!ds.initConfig.cliId || ds.initConfig.cliId === cliId)) {
    return ds.initConfig.backendType;
  }
  const defaultType = config.daemon.backendType;
  const resolved = ds.session.backendType ?? botCfg?.backendType ?? defaultType;
  return reconcilePairedBackendId(cliId, resolved, defaultType) as BackendType;
}
