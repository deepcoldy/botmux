/**
 * Which loopback connections into the dashboard were opened by the platform
 * tunnel.
 *
 * The tunnel splices platform traffic onto a plain loopback TCP connection to
 * this process's dashboard server, so at the HTTP layer a request that came
 * through the platform is indistinguishable from one sent on this machine.
 * Headers the platform injects — `X-Botmux-Actor`, the union_id of the person
 * its Feishu SSO signed in — are therefore only as trustworthy as our ability
 * to tell those two apart: anyone holding the local dashboard token can send
 * the same header directly.
 *
 * The bridge knows the local port of every connection it opens. The dashboard
 * compares a request's peer address and port against that set. A local client
 * cannot occupy a live bridge's (address, port) pair, and a port is forgotten
 * the moment its bridge connection closes.
 */
interface BridgedPeerEntry {
  registration: symbol;
  textFrames: boolean;
  machineId?: string;
  platformUrl?: string;
  platformUrls?: readonly string[];
  platformGenerations?: Readonly<Record<string, number>>;
}

const bridgedPorts = new Map<number, BridgedPeerEntry>();

/** Record a bridge connection's local port; returns its removal. The removal
 *  only clears its own registration: once a closed bridge's port has been
 *  reused by a newer bridge, the old close must not unregister the new one. */
export function registerPlatformTunnelBridge(
  localPort: number | undefined,
  options?: {
    textFrames?: boolean;
    machineId?: string;
    platformUrl?: string;
    platformUrls?: readonly string[];
    platformGenerations?: Readonly<Record<string, number>>;
  },
): () => void {
  if (typeof localPort !== 'number' || !Number.isInteger(localPort) || localPort <= 0) return () => {};
  const registration = Symbol('platform-tunnel-bridge');
  const platformUrls = [...new Set([options?.platformUrl, ...(options?.platformUrls ?? [])]
    .filter((value): value is string => typeof value === 'string' && value.length > 0))];
  bridgedPorts.set(localPort, {
    registration,
    textFrames: Boolean(options?.textFrames),
    machineId: options?.machineId,
    platformUrl: options?.platformUrl,
    ...(platformUrls.length > 1 ? { platformUrls } : {}),
    ...(options?.platformGenerations ? { platformGenerations: { ...options.platformGenerations } } : {}),
  });
  return () => {
    if (bridgedPorts.get(localPort)?.registration === registration) bridgedPorts.delete(localPort);
  };
}

const LOOPBACK = new Set(['127.0.0.1', '::ffff:127.0.0.1']);

/** True only when `socket` is the dashboard end of a live platform bridge. */
export function isPlatformTunnelPeer(
  socket: { remoteAddress?: string | null; remotePort?: number | null } | undefined,
): boolean {
  if (!socket?.remoteAddress || !LOOPBACK.has(socket.remoteAddress)) return false;
  return typeof socket.remotePort === 'number' && bridgedPorts.has(socket.remotePort);
}

/** Binding identity carried by this specific platform bridge, when known. */
export function platformTunnelIdentityForPeer(
  socket: { remoteAddress?: string | null; remotePort?: number | null } | undefined,
): {
  machineId: string;
  platformUrl?: string;
  platformUrls?: readonly string[];
  bindingGeneration?: number;
  platformGenerations?: Readonly<Record<string, number>>;
} | null {
  if (!socket?.remoteAddress || !LOOPBACK.has(socket.remoteAddress)) return null;
  if (typeof socket.remotePort !== 'number') return null;
  const entry = bridgedPorts.get(socket.remotePort);
  if (!entry?.machineId) return null;
  const bindingGeneration = entry.platformUrl
    ? entry.platformGenerations?.[entry.platformUrl]
    : undefined;
  return {
    machineId: entry.machineId,
    platformUrl: entry.platformUrl,
    ...(entry.platformUrls ? { platformUrls: [...entry.platformUrls] } : {}),
    ...(bindingGeneration !== undefined ? { bindingGeneration } : {}),
    ...(entry.platformGenerations ? { platformGenerations: { ...entry.platformGenerations } } : {}),
  };
}

/** True when `socket` is bridged over a platform tunnel negotiated for JSON text
 *  WebSocket framing (so downstream WebSockets avoid binary frames too). */
export function isPlatformTunnelTextFramesPeer(
  socket: { remoteAddress?: string | null; remotePort?: number | null } | undefined,
): boolean {
  if (!socket?.remoteAddress || !LOOPBACK.has(socket.remoteAddress)) return false;
  if (typeof socket.remotePort !== 'number') return false;
  return bridgedPorts.get(socket.remotePort)?.textFrames === true;
}
