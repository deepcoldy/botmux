import { normalizeOpenApiBaseUrl } from '../open-api-base-url.js';

/** Host-HMAC daemon IPC used by the Dashboard to replay hosted tunnel health. */
export const HOSTED_LARK_TUNNEL_STATE_IPC_PATH = '/api/hosted-lark/v1/tunnel-state';
export const HOSTED_LARK_TUNNEL_STATE_MAX_BODY_BYTES = 4 * 1024;

export type HostedTunnelControlState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
export type HostedTunnelDataState = 'connected' | 'reconnecting';

/**
 * Versioned health snapshot for one Dashboard tunnel instance.
 *
 * `revision` orders notifications within `tunnelId`; a different tunnelId is a
 * replacement and establishes a new revision sequence. `dataOutageSince` is
 * present while a sustained data-path outage is open and on its recovery
 * snapshot, so a daemon that missed the intervening transition can still bound
 * the recovery window without inventing a synthetic inbound timestamp.
 */
export interface HostedTunnelStateSnapshot {
  v: 1;
  platformUrl: string;
  tunnelId: string;
  revision: number;
  state: HostedTunnelControlState;
  dataState: HostedTunnelDataState;
  dataOutageSince?: number;
  /**
   * Dashboard-recorded start of the current control-plane disconnect episode.
   * Ordering-immune across the health/delivery IPC channels: even a delayed or
   * reordered reconnecting snapshot carries the real disconnect time, letting
   * the daemon suppress sub-threshold blips and bound long outages precisely.
   */
  controlOutageSince?: number;
}

const CONTROL_STATES = new Set<HostedTunnelControlState>([
  'connecting', 'connected', 'reconnecting', 'disconnected',
]);

export function hostedTunnelSnapshotConnected(
  snapshot: Pick<HostedTunnelStateSnapshot, 'state' | 'dataState'>,
): boolean {
  return snapshot.state === 'connected' && snapshot.dataState === 'connected';
}

export function parseHostedTunnelStateSnapshot(value: unknown): HostedTunnelStateSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (input.v !== 1 || typeof input.platformUrl !== 'string'
      || typeof input.tunnelId !== 'string'
      || !/^[A-Za-z0-9_-]{1,64}$/.test(input.tunnelId)
      || typeof input.revision !== 'number'
      || !Number.isSafeInteger(input.revision) || input.revision < 1
      || typeof input.state !== 'string'
      || !CONTROL_STATES.has(input.state as HostedTunnelControlState)
      || (input.dataState !== 'connected' && input.dataState !== 'reconnecting')) return undefined;
  let platformUrl: string;
  try {
    platformUrl = normalizeOpenApiBaseUrl(input.platformUrl);
  } catch {
    return undefined;
  }
  if (platformUrl !== input.platformUrl) return undefined;
  if (input.dataOutageSince !== undefined
      && (typeof input.dataOutageSince !== 'number'
        || !Number.isSafeInteger(input.dataOutageSince) || input.dataOutageSince < 0)) return undefined;
  if (input.controlOutageSince !== undefined
      && (typeof input.controlOutageSince !== 'number'
        || !Number.isSafeInteger(input.controlOutageSince) || input.controlOutageSince < 0)) return undefined;
  if (input.dataState === 'reconnecting' && input.dataOutageSince === undefined) return undefined;
  return {
    v: 1,
    platformUrl,
    tunnelId: input.tunnelId,
    revision: input.revision,
    state: input.state as HostedTunnelControlState,
    dataState: input.dataState,
    ...(input.dataOutageSince !== undefined ? { dataOutageSince: input.dataOutageSince as number } : {}),
    ...(input.controlOutageSince !== undefined ? { controlOutageSince: input.controlOutageSince as number } : {}),
  };
}
