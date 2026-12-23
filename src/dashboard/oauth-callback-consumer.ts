import {
  invalidateHostedOAuthTransportConfigs,
  syncHostedOAuthTransports,
  type HostedOAuthConfig,
} from '../im/lark/hosted/hosted-oauth-client.js';

/** Shared by Dashboard's loopback and manual callback routes. Pending state is
 * cross-process, but HostedOAuthTransport is process-local, so every consumer
 * reconciles the current config before consuming the one-time authorization. */
export async function consumeDashboardOAuthCallback<T>(args: {
  callbackUrl: string;
  loadConfigs: () => readonly HostedOAuthConfig[];
  consume: (callbackUrl: string) => Promise<T>;
}): Promise<T> {
  try {
    syncHostedOAuthTransports(args.loadConfigs());
  } catch {
    invalidateHostedOAuthTransportConfigs();
  }
  return args.consume(args.callbackUrl);
}
