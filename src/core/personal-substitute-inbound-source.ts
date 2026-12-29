import type { LarkCapabilitiesProbe } from '../platform/lark-capabilities-client.js';
import {
  effectivePersonalSubstituteSceneTriggerPrefixes,
  personalSubstituteInboundTransport,
  personalSubstituteTransport,
  type PersonalSubstituteGlobalConfig,
} from './personal-substitute-config.js';
import type { ImUserBridgeGateway } from './plugins/im-user-bridge/gateway.js';
import type {
  ImUserBridgeEffectivePolicy,
  ImUserBridgeInboundMessage,
  ImUserBridgeInboundPollRequest,
  ImUserBridgeInboundPollResponse,
} from './plugins/im-user-bridge/protocol.js';
import { isValidEffectivePolicyPrefix } from './plugins/im-user-bridge/protocol.js';

type Scene = ImUserBridgeInboundMessage['chatType'];
type ReadCapabilities = Pick<LarkCapabilitiesProbe, 'readGroupAsUserSupported' | 'readP2pAsUserSupported'>;
type Selection = Pick<PersonalSubstituteGlobalConfig, 'transport' | 'inboundTransport'>;

export interface PersonalSubstituteInboundSource {
  /** Opaque cursors are valid only for the same provider. */
  readonly id: string;
  poll(request: ImUserBridgeInboundPollRequest, signal: AbortSignal): Promise<ImUserBridgeInboundPollResponse>;
}

export class PluginInboundSource implements PersonalSubstituteInboundSource {
  private constructor(
    readonly id: string,
    private readonly gateway: ImUserBridgeGateway,
    private readonly enabledPluginIds: readonly string[],
    readonly effectivePolicy?: ImUserBridgeEffectivePolicy,
    readonly hasSelfChat = false,
  ) {}

  static async select(gateway: ImUserBridgeGateway, enabled: readonly string[], config: PersonalSubstituteGlobalConfig, signal: AbortSignal) {
    const snapshot = await gateway.probeStatus('lark', enabled, { signal });
    const requireSend = personalSubstituteTransport(config) === 'plugin';
    const ready = snapshot.bridges.filter(entry => enabled.includes(entry.pluginId) && entry.ready && entry.authenticated
      && entry.capabilities.includes('inbound') && (!requireSend || entry.capabilities.includes('send')));
    if (ready.length !== 1) return { count: ready.length };
    return { count: 1, source: new PluginInboundSource(ready[0].pluginId, gateway, enabled,
      ready[0].policy ? pluginInboundPolicy(config) : undefined, ready[0].policy?.hasSelfChat) };
  }

  async poll(request: ImUserBridgeInboundPollRequest, signal: AbortSignal) {
    const outcome = await this.gateway.pollInbound('lark', this.effectivePolicy ? { ...request, effectivePolicy: this.effectivePolicy } : request, {
      enabledPluginIds: this.enabledPluginIds, bridgePluginId: this.id, signal,
    });
    if (!outcome.ok) throw new Error(outcome.code);
    return outcome.result;
  }
}

type InboundPolicyConfig = Pick<PersonalSubstituteGlobalConfig,
  'chatScope' | 'enableGroup' | 'enableDm' | 'dmScope' | 'chats' | 'excludedChats' | 'allowExternal'
  | 'triggerPrefixes' | 'groupTriggerPrefixes' | 'dmTriggerPrefixes' | 'groupRequirePrefix' | 'dmRequirePrefix'>;

export function inboundPolicy(config: InboundPolicyConfig): ImUserBridgeEffectivePolicy {
  const openIds = (ids: string[] = []) => ids.filter(id => /^oc_[\w-]{1,251}$/.test(id));
  const groupScope = config.chatScope === 'allowlist' ? 'allowlist' : 'all_internal';
  const dmScope: ImUserBridgeEffectivePolicy['dmScope'] = config.enableDm === false ? 'disabled'
    : (!config.dmScope || config.dmScope === 'inherit') && groupScope === 'allowlist' ? 'allowlist'
      : config.dmScope ?? 'inherit';
  // Both v1 readers consult this list only for restricted scenes. Always
  // include the array, even when the other scene is open or disabled.
  const needsList = (config.enableGroup !== false && groupScope === 'allowlist')
    || dmScope === 'allowlist' || dmScope === 'owner_self_only';
  // Historical strict-saved configs may contain the approval commands
  // (/ok, /reject, /cancel) or other tokens the v1 wire parser rejects.
  // Drop them at the policy boundary so one legacy value cannot make the
  // whole long-poll request fail after upgrade. The host gate still reads the
  // stored config; only the plugin subscription is sanitized.
  const wirePrefixes = (values: readonly string[]) => values.filter(isValidEffectivePolicyPrefix);
  const group = wirePrefixes(effectivePersonalSubstituteSceneTriggerPrefixes(config, 'group'));
  const dm = wirePrefixes(effectivePersonalSubstituteSceneTriggerPrefixes(config, 'p2p'));
  const split = config.groupTriggerPrefixes !== undefined || config.dmTriggerPrefixes !== undefined;
  return {
    version: 1,
    groupScope: config.enableGroup === false ? 'disabled' : groupScope,
    dmScope,
    excludeChatIds: openIds(config.excludedChats),
    allowChatIds: needsList ? openIds(config.chats) : [],
    // Older readers intersect their local list with this union. Send both
    // overrides together so the other scene never inherits the union.
    triggerPrefixes: [...new Set([
      ...(config.enableGroup === false ? [] : group),
      ...(dmScope === 'disabled' ? [] : dm),
    ])],
    ...(split ? { groupTriggerPrefixes: group, dmTriggerPrefixes: dm } : {}),
    groupRequirePrefix: group.length > 0 && config.groupRequirePrefix !== false,
    dmRequirePrefix: dm.length > 0 && config.dmRequirePrefix !== false,
  };
}

/** The protocol cannot represent explicitly allowed external groups. In that
 * configuration the host remains the only scope authority; sending all_internal
 * would drop authorized messages inside the plugin before host admission. */
export function pluginInboundPolicy(config: InboundPolicyConfig): ImUserBridgeEffectivePolicy | undefined {
  return config.allowExternal === true ? undefined : inboundPolicy(config);
}

export class PlatformReadInboundSource implements PersonalSubstituteInboundSource {
  readonly id = 'platform:read';
  constructor(private readonly capabilities?: ReadCapabilities) {}

  probe(scene: Scene) {
    const supported = scene === 'group'
      ? this.capabilities?.readGroupAsUserSupported === true
      : this.capabilities?.readP2pAsUserSupported === true;
    // A platform scope alone cannot supply a cursor or an authenticated event.
    return { supported, implemented: false, ready: false, reason: 'platform_inbound_not_implemented' };
  }

  async poll(): Promise<ImUserBridgeInboundPollResponse> {
    throw new Error('platform_inbound_not_implemented');
  }
}

const platformRead = new PlatformReadInboundSource();

/** Pick exactly one ingress per scene. A missing plugin never enables WS as a fallback. */
export function personalSubstituteInboundRoute(
  config: Selection, scene: Scene, platform = platformRead,
): 'plugin' | 'platform' | 'bot-ws' | 'unavailable' {
  const inbound = personalSubstituteInboundTransport(config);
  if (inbound === 'plugin') return 'plugin';
  if (config.inboundTransport === undefined) return 'bot-ws';
  const status = platform.probe(scene);
  if (status.implemented && status.supported && status.ready) return 'platform';
  return inbound === 'auto' ? 'plugin' : 'unavailable';
}

/** Only the unified bridge can attest to membership of newly discovered groups. */
export function usesAllInternalGroups(config: PersonalSubstituteGlobalConfig): boolean {
  return (config.chatScope === 'all' || config.chatScope === 'blocklist')
    && config.allowExternal !== true && config.transport === 'platform'
    && personalSubstituteInboundRoute(config, 'group') === 'plugin';
}
