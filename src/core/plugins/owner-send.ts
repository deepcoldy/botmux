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

/**
 * Send-time eligibility for ONE concrete target plugin. Unlike the guide
 * discovery (which must stay tolerant of an unrelated malformed declaration),
 * the signing path parses the target's own imUserBridge contribution strictly:
 * a present-but-invalid bridge declaration is ambiguous and must stop the call
 * rather than be silently treated as "not a bridge" and sent unsigned. A plugin
 * with no bridge contribution at all (e.g. a plain MCP `send_message` lookalike)
 * is simply ineligible and does not throw.
 */
export function resolveStrictLarkOwnerSendTarget(
  registry: PluginRegistryFile,
  enabledPluginIds: readonly string[],
  pluginId: string,
): boolean {
  if (!new Set(enabledPluginIds).has(pluginId)) return false;
  const hasRecord = Object.hasOwn(registry.plugins, pluginId);
  const record = hasRecord ? registry.plugins[pluginId] : undefined;
  // Enabled but absent from the registry is simply not an installed bridge.
  if (!hasRecord) return false;
  // A present-but-wrong-typed record/contributions block is corruption and
  // must fail closed rather than collapse to "no bridge". Note arrays also have
  // typeof 'object', so they must be excluded explicitly.
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('invalid_plugin_im_user_bridge');
  }
  const contributions = (record as { contributions?: unknown }).contributions;
  if (contributions === undefined) return false;
  if (contributions === null || typeof contributions !== 'object' || Array.isArray(contributions)) {
    throw new Error('invalid_plugin_im_user_bridge');
  }
  const contribution = (contributions as { imUserBridge?: unknown }).imUserBridge;
  // Only `undefined` means the bridge contribution was never declared (a plain
  // MCP `send_message` lookalike). An explicit null/false/0/'' or malformed
  // object is present-but-invalid and must reach the strict parser so a
  // corrupted target fails the send closed instead of being skipped as absent.
  // The live MCP route that invoked this already proves an MCP connection.
  if (contribution === undefined) return false;
  // Throws on a malformed target declaration; the caller fails the send closed.
  const parsed = parsePluginImUserBridgeContribution(contribution);
  return parsed.platforms.includes('lark') && parsed.capabilities.includes('send');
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
  const registry = readRegistry();
  const eligible = resolveStrictLarkOwnerSendTarget(registry, resolveEffectivePluginIds(bot, global), pluginId);
  return eligible ? signature : undefined;
}

/**
 * Keep the last VALID bot-signature decision across hot reads. The state is
 * three-valued: `null` = never successfully read (unknown), `''` = confirmed
 * empty, non-empty = confirmed signature.
 *
 * - Cold-start unknown + read failure: fail closed, because we cannot tell
 *   whether a signature is configured and an owner-send must not go out unsigned.
 * - Confirmed empty + later read failure: keep the last valid decision and stay
 *   available (no new failure for a session known to be unsigned).
 * - Confirmed signature + later read/parse failure: stop the call before any
 *   unsigned owner message can leave.
 */
export function createLiveOwnerSendSignatureProvider(deps: {
  loadBot(): OwnerSendBot | undefined;
  loadGlobal(): OwnerSendGlobal;
  readRegistry?: () => PluginRegistryFile;
}): (pluginId: string) => string | undefined {
  let lastValidSignature: string | null = null;
  return pluginId => {
    let bot: OwnerSendBot | undefined;
    try {
      bot = deps.loadBot();
      lastValidSignature = normalizeOwnerSendSignature(bot?.steward?.ownerSendSignature ?? '');
    } catch (error) {
      if (lastValidSignature === null || lastValidSignature) throw error;
      return undefined;
    }
    if (!lastValidSignature) return undefined;
    // Configured signing is fail closed for global-config and registry errors.
    const global = deps.loadGlobal();
    return resolveOwnerSendSignature(bot, global, pluginId, deps.readRegistry);
  };
}
