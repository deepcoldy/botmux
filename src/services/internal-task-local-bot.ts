import { createHmac } from 'node:crypto';
import { loadBotConfigsCached, type BotConfig } from '../bot-registry.js';
import { config } from '../config.js';
import { assertHostedCredentialFileReady } from '../im/lark/hosted/hosted-credential.js';
import { hostedChatSigningKey } from './signed-chat-key.js';
import { validInternalTaskIngressConfig } from './internal-task-protocol.js';

// Each daemon registers just its own live bot. Resolve siblings from the
// host-owned inventory, never from an advertised profile or an incoming offer.
// Only a successful, unambiguous inventory lookup can prove absence.
export function findInternalTaskLocalBot(appId: string, hostId: string): BotConfig | undefined {
  return installedBot(loadBotConfigsCached({ strictRead: true }), appId, hostId);
}

function installedBot(inventory: readonly BotConfig[], appId: string, hostId: string): BotConfig | undefined {
  const matches = inventory.filter(bot => bot.larkAppId === appId);
  if (!matches.length) return undefined;
  const [bot] = matches;
  if (matches.length !== 1 || !hostId || !bot.internalTaskExecution?.enabled
      || bot.internalTaskExecution.hostId !== hostId) throw new Error('internal_source_host_unavailable');
  return bot;
}

export function requireInternalTaskLocalBot(appId: string, hostId: string): BotConfig {
  const bot = findInternalTaskLocalBot(appId, hostId);
  if (!bot) throw new Error('internal_source_host_unavailable');
  return bot;
}

interface LocalSignalIdentity {
  /** Direct secret changes and hosted transport replacement revoke a running snapshot. */
  revision: string;
  secret: string;
}

function localSignalIdentity(bot: BotConfig, dataDir: string): LocalSignalIdentity | undefined {
  const transport = bot.larkTransport;
  if (transport?.mode === 'hosted') {
    if (!transport.credentialRef) return undefined;
    try {
      assertHostedCredentialFileReady(transport.credentialRef);
      // Derive a protocol-specific key instead of reusing either the chat-default
      // MAC key directly or a residual direct AppSecret. Every daemon on this host
      // derives the same per-Bot value, while a missing/corrupt key fails closed.
      const secret = createHmac('sha256', hostedChatSigningKey(dataDir, bot.larkAppId))
        .update(`botmux-internal-task-local-signal-v1:${bot.larkAppId}`).digest('base64url');
      return { revision: JSON.stringify(transport), secret };
    } catch {
      return undefined;
    }
  }
  if (!bot.larkAppSecret) return undefined;
  return { revision: 'direct', secret: bot.larkAppSecret };
}

/** The running configuration is an upper bound. Check both ends in one
 * current snapshot as well, so revocation takes effect before a restart. */
export function localSignalPeer(self: BotConfig, appId: string, {
  dataDir = config.session.dataDir, inventory: providedInventory,
}: { dataDir?: string; inventory?: readonly BotConfig[] } = {}) {
  const host = self.internalTaskExecution;
  const ingress = self.internalTaskIngress;
  if (!host?.enabled || !validInternalTaskIngressConfig(ingress) || ingress.presentation !== 'card') return;
  const inventory = providedInventory ?? loadBotConfigsCached({ strictRead: true });
  const current = installedBot(inventory, self.larkAppId, host.hostId);
  const bot = installedBot(inventory, appId, host.hostId);
  const allows = (from: BotConfig, to: string) => {
    const config = from.internalTaskIngress;
    return validInternalTaskIngressConfig(config) && config.presentation === 'card'
      && config.fixedChatId === ingress.fixedChatId && (from.larkAppId === to
        || (config.peers.some(p => p.appId === to && p.receiverOpenId)
          && from.internalTaskExecution?.agents.some(a => a.appId === to && a.enabled && a.hostId === host.hostId)));
  };
  if (!current || !bot || !allows(self, appId) || !allows(current, appId) || !allows(bot, self.larkAppId)) return;
  const runningIdentity = localSignalIdentity(self, dataDir);
  const currentIdentity = localSignalIdentity(current, dataDir);
  const peerIdentity = localSignalIdentity(bot, dataDir);
  if (!runningIdentity || !currentIdentity || !peerIdentity
    || runningIdentity.revision !== currentIdentity.revision || runningIdentity.secret !== currentIdentity.secret) return;
  return { appId, secret: peerIdentity.secret, revision: peerIdentity.revision };
}
