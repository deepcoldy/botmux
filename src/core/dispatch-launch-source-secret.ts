import { join } from 'node:path';
import type { BotConfig } from '../bot-registry.js';
import { dispatchLaunchKeyDirectory } from '../services/project-authority-paths.js';
import { loadOrCreateSigningKey, readSigningKey } from '../services/signed-chat-key.js';

export function dispatchLaunchSourceSecret(
  dataDir: string,
  source: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport'> | undefined,
  use: 'sign' | 'verify',
): string | undefined {
  if (source?.larkTransport?.mode !== 'hosted') return source?.larkAppSecret || undefined;
  if (!/^cli_[A-Za-z0-9]+$/.test(source.larkAppId)) return undefined;
  const path = join(dispatchLaunchKeyDirectory(dataDir), source.larkAppId + '.json');
  const key = use === 'sign' ? loadOrCreateSigningKey(path) : readSigningKey(path);
  return key?.toString('base64url');
}

type DispatchSourceConfig = Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport'>;

export function resolveCliDispatchSourceCredential(
  dataDir: string,
  source: DispatchSourceConfig | undefined,
  startTopic: boolean,
): string | undefined {
  return startTopic || source?.larkTransport?.mode !== 'hosted'
    ? dispatchLaunchSourceSecret(dataDir, source, 'sign')
    : undefined;
}

export function createDaemonDispatchSourceCredentialResolver(
  dataDir: string,
  loadBotConfigs: () => readonly (DispatchSourceConfig & { apiOnly?: boolean })[],
): (sourceLarkAppId: string) => string | undefined {
  return sourceLarkAppId => {
    try {
      const source = loadBotConfigs().find(cfg => cfg.larkAppId === sourceLarkAppId && cfg.apiOnly !== true);
      return dispatchLaunchSourceSecret(dataDir, source, 'verify');
    } catch {
      return undefined;
    }
  };
}
