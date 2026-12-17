import type { BotConfig } from '../../bot-registry.js';
import type { GlobalConfig } from '../../global-config.js';
import { readPluginRegistry, readPluginRegistryStrictSnapshot } from '../../services/plugin-registry-store.js';
import { normalizeOwnerSendSignature } from '../owner-send-signature.js';
import { resolveEffectivePluginIds } from './effective.js';
import { parsePluginImUserBridgeContribution } from './im-user-bridge/protocol.js';
import type { PluginRegistryFile } from './types.js';

export type OwnerSendBot = Pick<BotConfig, 'plugins' | 'steward'>;
export type OwnerSendGlobal = Pick<GlobalConfig, 'plugins'>;

/**
 * Declarative, synchronous discovery for the board guide. The MCP gateway still
 * revalidates the concrete tool route before signing; a declaration alone never
 * authorizes a send or proves that the downstream service is ready.
 */
export function larkOwnerSendMcpPluginIds(
  registry: PluginRegistryFile,
  enabledPluginIds: readonly string[],
): string[] {
  const pluginIds: string[] = [];
  for (const pluginId of new Set(enabledPluginIds)) {
    const record = Object.hasOwn(registry.plugins, pluginId) ? registry.plugins[pluginId] : undefined;
    const contribution = record?.contributions?.imUserBridge;
    if (!record?.contributions?.mcp || !contribution) continue;
    try {
      const parsed = parsePluginImUserBridgeContribution(contribution);
      if (parsed.platforms.includes('lark') && parsed.capabilities.includes('send')) pluginIds.push(record.id);
    } catch {
      // An unrelated malformed declaration must not make `board guide` unavailable.
    }
  }
  return pluginIds.sort((a, b) => a.localeCompare(b));
}

export function resolveEnabledLarkOwnerSendMcpPluginIds(
  bot: OwnerSendBot,
  global: OwnerSendGlobal,
  readRegistry: () => PluginRegistryFile = readPluginRegistry,
): string[] {
  return larkOwnerSendMcpPluginIds(readRegistry(), resolveEffectivePluginIds(bot, global));
}

/** Live per-call lookup: Dashboard edits apply without rebuilding the MCP host. */
export function resolveOwnerSendSignature(
  bot: OwnerSendBot | undefined,
  global: OwnerSendGlobal,
  pluginId: string,
  readRegistry: () => PluginRegistryFile = readPluginRegistryStrictSnapshot,
): string | undefined {
  const signature = normalizeOwnerSendSignature(bot?.steward?.ownerSendSignature ?? '');
  if (!bot || !signature) return undefined;
  return resolveEnabledLarkOwnerSendMcpPluginIds(bot, global, readRegistry).includes(pluginId) ? signature : undefined;
}

/**
 * Keep the last VALID bot-signature decision across hot reads. A malformed
 * bots.json must not add an availability failure to a previously unsigned
 * session; once a non-empty signature is configured, subsequent read/parse
 * failures instead stop the call before any unsigned owner message can leave.
 */
export function createLiveOwnerSendSignatureProvider(deps: {
  loadBot(): OwnerSendBot | undefined;
  loadGlobal(): OwnerSendGlobal;
  readRegistry?: () => PluginRegistryFile;
}): (pluginId: string) => string | undefined {
  let lastValidSignature = '';
  return pluginId => {
    let bot: OwnerSendBot | undefined;
    try {
      bot = deps.loadBot();
      lastValidSignature = normalizeOwnerSendSignature(bot?.steward?.ownerSendSignature ?? '');
    } catch (error) {
      if (lastValidSignature) throw error;
      return undefined;
    }
    if (!lastValidSignature) return undefined;
    // Configured signing is fail closed for global-config and registry errors.
    const global = deps.loadGlobal();
    return resolveOwnerSendSignature(bot, global, pluginId, deps.readRegistry);
  };
}
