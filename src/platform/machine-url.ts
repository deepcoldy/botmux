export interface PlatformMachineAddress {
  platformUrl: string;
  machineId: string;
}

/** Derive one machine's management origin without exposing its machine token.
 * Kept free of Node imports so the Dashboard and daemon use the same URL rule. */
export function platformMachineBaseUrlForBinding(binding: PlatformMachineAddress): string | null {
  try {
    const url = new URL(binding.platformUrl);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.host || !binding.machineId.trim()) return null;
    return `${url.protocol}//m-${binding.machineId.trim()}.${url.host}`;
  } catch {
    return null;
  }
}
