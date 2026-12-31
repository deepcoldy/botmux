import { getDomain } from 'tldts';

export type PlatformSubdomainSeparator = '.' | '-';

export interface PlatformMachineAddress {
  platformUrl: string;
  machineId: string;
  /** Separator between m-/t-<machineId> and the platform host ("." nested, "-" flat sibling). */
  subdomainSeparator?: PlatformSubdomainSeparator;
}

function isFlatSubdomainEligibleHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  if (!normalized || normalized === 'localhost') return false;
  // IPv6 literals or IPv4 addresses cannot host flat sibling DNS labels.
  if (normalized.includes(':') || /^[0-9.]+$/.test(normalized)) return false;
  // Flat mode replaces the platform host's first label with m-/t-<id>-<label>.
  // It is safe only when that first label is below the registrable domain.
  // Counting labels is insufficient: example.co.uk and foo.github.io are both
  // registrable themselves, so a flat sibling would escape the owner's zone.
  const registrableDomain = getDomain(normalized, { allowPrivateDomains: true });
  return registrableDomain !== null
    && normalized !== registrableDomain
    && normalized.endsWith(`.${registrableDomain}`);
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

/** Exact nested/flat bases previously persisted for cleanup, bypassing current minting eligibility. */
export function platformHistoricalMachineBaseUrlsForBinding(binding: PlatformMachineAddress): string[] {
  try {
    const url = new URL(binding.platformUrl);
    const machineId = binding.machineId.trim();
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.host || !machineId) return [];
    return ['.', '-'].map(separator => `${url.protocol}//m-${machineId}${separator}${url.host}`);
  } catch {
    return [];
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
