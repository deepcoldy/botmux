/**
 * "Is this request coming from this very machine?" — the trust signal behind
 * local owner auto-login.
 *
 * The dashboard owner normally proves itself with the management cookie
 * (`botmux_dashboard_token`). This predicate lets a request that physically
 * originates on this host skip that step: its TCP peer address is either a
 * loopback literal or one of this host's own interface addresses.
 *
 * SECURITY: only `req.socket.remoteAddress` may feed this. Never trust
 * `X-Forwarded-For` / `Forwarded` — those are client-spoofable, and a
 * `localhost`-bound reverse proxy would also present as loopback, so the
 * caller must not route external traffic through such a proxy if it wants
 * this guarantee.
 */
import { networkInterfaces } from 'node:os';

/** Lowercase, drop the `%zone` suffix, and un-map IPv4-mapped IPv6 (`::ffff:a.b.c.d`). */
function normalizePeerAddress(addr: string): string {
  let out = addr.trim().toLowerCase();
  const zone = out.indexOf('%');
  if (zone !== -1) out = out.slice(0, zone);
  if (out.startsWith('::ffff:')) out = out.slice('::ffff:'.length);
  return out;
}

let cachedAt = 0;
let cachedAddresses: ReadonlySet<string> = new Set();

/** This host's own addresses (loopback + every interface). Cached briefly; DHCP can move them. */
function hostAddresses(): ReadonlySet<string> {
  const now = Date.now();
  if (now - cachedAt < 30_000 && cachedAddresses.size > 0) return cachedAddresses;
  const addrs = new Set<string>(['127.0.0.1', '::1']);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addrs.add(normalizePeerAddress(entry.address));
  }
  cachedAt = now;
  cachedAddresses = addrs;
  return addrs;
}

/** True when `remoteAddress` (a raw `req.socket.remoteAddress`) names this host. */
export function isLocalPeer(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return hostAddresses().has(normalizePeerAddress(remoteAddress));
}

/** Test hook: drop the interface-address cache. */
export function __resetLocalPeerCacheForTest(): void {
  cachedAt = 0;
  cachedAddresses = new Set();
}
