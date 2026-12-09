/**
 * Local passwordless owner admission.
 *
 * Two independent request facts must both be local before the dashboard may
 * synthesize an owner identity:
 *   1. the TCP peer (`req.socket.remoteAddress`) is loopback or a current host
 *      interface address;
 *   2. the raw HTTP `Host` authority is an explicit local literal (loopback,
 *      `localhost`, or a current host interface address).
 *
 * The Host check is what keeps DNS rebinding from turning a remote web origin
 * into a local owner. Never substitute Forwarded/X-Forwarded-Host here, and do
 * not add BOTMUX_PUBLIC_URL: passwordless access is intentionally limited to
 * local-literal authorities. Public hostnames and reverse proxies must keep
 * using the management cookie/token or platform identity paths.
 *
 * Interface addresses are re-read for every admission decision. A cached NIC
 * snapshot is not an authorization authority: DHCP can release an address and
 * assign it to another machine while the cache is still alive.
 */
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/**
 * Normalize a raw, unscoped IP literal. Scoped non-loopback addresses fail
 * closed: an IPv6 link-local address is meaningful only together with its
 * interface scope, so stripping `%zone` can equate peers on different links.
 */
function normalizeIpAddress(addr: string): string | undefined {
  let out = addr.trim().toLowerCase();
  if (!out || out.includes('%')) return undefined;
  if (out.startsWith('::ffff:')) {
    const mapped = out.slice('::ffff:'.length);
    if (isIP(mapped) === 4) out = mapped;
  }
  return isIP(out) === 0 ? undefined : out;
}

/**
 * IPv4 loopback is the whole `127.0.0.0/8` block, not only `127.0.0.1`.
 * `networkInterfaces()` normally reports just the primary loopback literal.
 */
function isLoopbackLiteral(normalized: string): boolean {
  if (normalized === '::1') return true;
  const firstOctet = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(normalized)?.[1];
  return firstOctet === '127';
}

/** Current, unscoped addresses configured on this host. No authentication cache. */
function readLocalHostAddresses(): ReadonlySet<string> {
  const addresses = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const normalized = normalizeIpAddress(entry.address);
      if (normalized) addresses.add(normalized);
    }
  }
  return addresses;
}

type LocalHostAddressSource = () => ReadonlySet<string>;

/** True when `remoteAddress` names this host in the supplied current snapshot. */
export function isLocalPeer(
  remoteAddress: string | undefined,
  hostAddresses: ReadonlySet<string> = readLocalHostAddresses(),
): boolean {
  if (!remoteAddress) return false;
  const normalized = normalizeIpAddress(remoteAddress);
  return !!normalized && (isLoopbackLiteral(normalized) || hostAddresses.has(normalized));
}

/**
 * Parse only the authority shapes eligible for passwordless local access.
 * Everything else — DNS names (apart from exact `localhost`), userinfo, paths,
 * malformed ports, unbracketed IPv6 and scoped literals — fails closed.
 */
function localAuthorityHostname(authority: string | undefined): string | undefined {
  const value = authority?.trim().toLowerCase() ?? '';
  if (!value || value.length > 256 || value.includes('%')) return undefined;

  let hostname: string;
  let port: string | undefined;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return undefined;
    hostname = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (rest && !rest.startsWith(':')) return undefined;
    port = rest ? rest.slice(1) : undefined;
  } else {
    const match = /^([^:]+)(?::([0-9]{1,5}))?$/.exec(value);
    if (!match) return undefined;
    hostname = match[1];
    port = match[2];
  }
  if (port !== undefined) {
    if (!/^\d{1,5}$/.test(port)) return undefined;
    const parsedPort = Number(port);
    if (parsedPort < 1 || parsedPort > 65_535) return undefined;
  }
  if (hostname === 'localhost') return hostname;
  return normalizeIpAddress(hostname);
}

/** Raw Host must itself be an explicit local literal; public/forwarded hosts do not qualify. */
function isLocalDashboardAuthority(
  authority: string | undefined,
  hostAddresses: ReadonlySet<string>,
): boolean {
  const hostname = localAuthorityHostname(authority);
  if (!hostname) return false;
  return hostname === 'localhost' || isLoopbackLiteral(hostname) || hostAddresses.has(hostname);
}

/**
 * Switch-gated composition shared by HTTP identity/gate and host-terminal WS.
 * The optional source is the test seam; production re-reads networkInterfaces
 * once per decision and uses that same snapshot for both peer and Host checks.
 */
export function localPeerRequestAllowed(
  trustLocalPeer: boolean | undefined,
  remoteAddress: string | undefined,
  hostAuthority: string | undefined,
  hostAddressSource: LocalHostAddressSource = readLocalHostAddresses,
): boolean {
  if (trustLocalPeer !== true) return false;
  const hostAddresses = hostAddressSource();
  return isLocalPeer(remoteAddress, hostAddresses)
    && isLocalDashboardAuthority(hostAuthority, hostAddresses);
}
