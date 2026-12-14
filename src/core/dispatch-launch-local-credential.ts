import { createHmac } from 'node:crypto';
import type { BotConfig } from '../bot-registry.js';
import { assertHostedCredentialFileReady } from '../im/lark/hosted/hosted-credential.js';
import { hostedChatSigningKey } from '../services/signed-chat-key.js';
import type { DispatchLaunchIpcSourceCredential } from './dispatch-launch-ipc-auth.js';

/**
 * Resolve the separate source identity proof used by topic-start dispatch.
 * Direct bots retain their AppSecret. Hosted bots use an independent host-only
 * per-Bot key with protocol domain separation; residual direct secrets and hbt
 * credentials are never accepted as compatibility fallbacks.
 */
export function dispatchLaunchLocalSourceCredential(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport'>,
  dataDir: string,
): DispatchLaunchIpcSourceCredential | undefined {
  const transport = bot.larkTransport;
  if (transport?.mode === 'hosted') {
    if (!transport.credentialRef) return undefined;
    try {
      assertHostedCredentialFileReady(transport.credentialRef);
      const secret = createHmac('sha256', hostedChatSigningKey(dataDir, bot.larkAppId))
        .update(`botmux-dispatch-launch-source-v1:${bot.larkAppId}`).digest('base64url');
      return { larkAppId: bot.larkAppId, secret };
    } catch {
      return undefined;
    }
  }
  if (!bot.larkAppSecret) return undefined;
  return { larkAppId: bot.larkAppId, secret: bot.larkAppSecret };
}
