import type { LarkCapabilitiesProbe } from '../platform/lark-capabilities-client.js';
import {
  personalSubstituteInboundTransport,
  personalSubstituteTransport,
  type PersonalSubstituteGlobalConfig,
} from './personal-substitute-config.js';
import type { ImUserBridgeGateway } from './plugins/im-user-bridge/gateway.js';
import type {
  ImUserBridgeInboundMessage,
  ImUserBridgeInboundPollRequest,
  ImUserBridgeInboundPollResponse,
} from './plugins/im-user-bridge/protocol.js';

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
  ) {}

  static async select(gateway: ImUserBridgeGateway, enabled: readonly string[], config: Selection, signal: AbortSignal) {
    const snapshot = await gateway.probeStatus('lark', enabled, { signal });
    const requireSend = personalSubstituteTransport(config) === 'plugin';
    const ready = snapshot.bridges.filter(entry => enabled.includes(entry.pluginId) && entry.ready && entry.authenticated
      && entry.capabilities.includes('inbound') && (!requireSend || entry.capabilities.includes('send')));
    if (ready.length !== 1) return { count: ready.length };
    return { count: 1, source: new PluginInboundSource(ready[0].pluginId, gateway, enabled) };
  }

  async poll(request: ImUserBridgeInboundPollRequest, signal: AbortSignal) {
    const outcome = await this.gateway.pollInbound('lark', request, {
      enabledPluginIds: this.enabledPluginIds, bridgePluginId: this.id, signal,
    });
    if (!outcome.ok) throw new Error(outcome.code);
    return outcome.result;
  }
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
  return config.chatScope === 'all' && config.allowExternal !== true && config.transport === 'platform'
    && personalSubstituteInboundRoute(config, 'group') === 'plugin';
}
