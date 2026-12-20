import { getBot } from '../bot-registry.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';

/**
 * Consume an OAuth callback only on behalf of one bound Bot. Pending files are
 * shared across same-host processes, while hosted transports are process-local:
 * reconcile only this Bot's current config, then let the consumer enforce the
 * same app boundary before touching the one-time pending state.
 */
export async function consumeBoundBotOAuthCallback<T>(
  callbackUrl: string,
  appId: string,
  consume: (callbackUrl: string, options: { expectedAppId: string }) => Promise<T>,
): Promise<T> {
  syncHostedOAuthTransport(getBot(appId).config);
  return consume(callbackUrl, { expectedAppId: appId });
}
