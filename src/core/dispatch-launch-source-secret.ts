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
