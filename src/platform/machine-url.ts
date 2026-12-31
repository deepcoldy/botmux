export type PlatformSubdomainSeparator = '.' | '-';

export interface PlatformMachineAddress {
  platformUrl: string;
  machineId: string;
  /** Separator between m-/t-<machineId> and the platform host ("." nested, "-" flat sibling). */
  subdomainSeparator?: PlatformSubdomainSeparator;
}

function isFlatSubdomainEligibleHostname(hostname: string): boolean {
  if (!hostname || hostname.toLowerCase() === 'localhost') return false;
  // IPv6 literals or IPv4 addresses cannot host flat sibling DNS labels.
  if (hostname.includes(':') || /^[0-9.]+$/.test(hostname)) return false;
  // Require at least 3 DNS labels (e.g. botmux.example.com) so m-<id>-<host>
  // stays inside the parent zone (*.example.com) instead of minting an apex.
  return hostname.split('.').filter(Boolean).length >= 3;
}

export function normalizePlatformSubdomainSeparator(
  value: unknown,
  platformUrl?: string,
): PlatformSubdomainSeparator | undefined {
  if (value !== '-') return undefined;
  if (platformUrl !== undefined) {
    try {
      const url = new URL(platformUrl);
      if (!isFlatSubdomainEligibleHostname(url.hostname)) return undefined;
    } catch {
      return undefined;
    }
  }
  return '-';
}

/** Derive one machine's authority (`host[:port]`) for management (`m-`) or terminal (`t-`). */
export function platformMachineAuthorityForBinding(
  binding: PlatformMachineAddress,
  surface: 'dashboard' | 'terminal' = 'dashboard',
): string | null {
  try {
    const url = new URL(binding.platformUrl);
    const id = binding.machineId.trim();
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.host || !id) return null;
    const prefix = surface === 'terminal' ? 't-' : 'm-';
    const sep: PlatformSubdomainSeparator =
      normalizePlatformSubdomainSeparator(binding.subdomainSeparator, binding.platformUrl) ?? '.';
    const authority = `${prefix}${id}${sep}${url.host}`;
    if (sep === '-') {
      const firstLabel = authority.split('.')[0] ?? '';
      if (firstLabel.length > 63) return null;
    }
    return authority;
  } catch {
    return null;
  }
}

/** Derive one machine's management origin without exposing its machine token.
 * Kept free of Node imports so the Dashboard and daemon use the same URL rule. */
export function platformMachineBaseUrlForBinding(binding: PlatformMachineAddress): string | null {
  try {
    const url = new URL(binding.platformUrl);
    const authority = platformMachineAuthorityForBinding(binding, 'dashboard');
    return authority ? `${url.protocol}//${authority}` : null;
  } catch {
    return null;
  }
}

/** Derive one machine's terminal origin (`t-<machineId>.<host>` or `t-<machineId>-<host>`). */
export function platformTerminalBaseUrlForBinding(binding: PlatformMachineAddress): string | null {
  try {
    const url = new URL(binding.platformUrl);
    const authority = platformMachineAuthorityForBinding(binding, 'terminal');
    return authority ? `${url.protocol}//${authority}` : null;
  } catch {
    return null;
  }
}
