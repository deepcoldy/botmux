/**
 * Strict parsing and comparison for a platform's public/tunnel origin pair.
 * These claims are routing metadata, never credentials. Invalid or incomplete
 * claims produce no companion origin instead of weakening an existing binding.
 */
import type { PlatformBinding } from './binding.js';

export interface PlatformOriginPair {
  publicBaseUrl: string;
  tunnelBaseUrl: string;
  origins: [string, string];
}

/** Only an HTTPS origin is accepted: no credentials, path, query or fragment. */
export function normalizeDeclaredPlatformOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function responseRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const root = value as Record<string, unknown>;
  return root.data && typeof root.data === 'object' && !Array.isArray(root.data)
    ? { ...root, ...(root.data as Record<string, unknown>) }
    : root;
}

/** Parse exactly two distinct origins. A partial declaration is not a pair. */
export function parsePlatformOriginPair(value: unknown): PlatformOriginPair | null {
  const record = responseRecord(value);
  const publicBaseUrl = normalizeDeclaredPlatformOrigin(record.publicBaseUrl);
  const tunnelBaseUrl = normalizeDeclaredPlatformOrigin(record.tunnelBaseUrl);
  if (!publicBaseUrl || !tunnelBaseUrl || publicBaseUrl === tunnelBaseUrl) return null;
  return { publicBaseUrl, tunnelBaseUrl, origins: [publicBaseUrl, tunnelBaseUrl] };
}

/** The remote declaration must be exactly the locally trusted two-origin set. */
export function platformOriginPairMatches(
  pair: PlatformOriginPair | null,
  expectedOrigins: readonly string[],
): boolean {
  if (!pair || expectedOrigins.length !== 2 || new Set(expectedOrigins).size !== 2) return false;
  const expected = new Set(expectedOrigins);
  return pair.origins.every(origin => expected.has(origin));
}

/**
 * Normalize the persisted companion list. The current protocol has at most one
 * companion. Any malformed entry invalidates the whole list (fail closed), but
 * never invalidates the machine binding that contains it.
 */
export function normalizeCompanionOrigins(raw: unknown, activeOrigin: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 1) return [];
  const result: string[] = [];
  for (const entry of raw) {
    const origin = normalizeDeclaredPlatformOrigin(entry);
    if (!origin || origin === activeOrigin || result.includes(origin)) return [];
    result.push(origin);
  }
  return result;
}

/** Return the other origin only when the authenticated peer includes the active one. */
export function companionFromPlatformPair(
  activeOrigin: string,
  pair: PlatformOriginPair | null,
): string | null {
  if (!pair || !pair.origins.includes(activeOrigin)) return null;
  return pair.origins.find(origin => origin !== activeOrigin) ?? null;
}

/** Build a pair from the tunnel registered ACK's viewer/tunnel claims. */
export function platformOriginPairFromTunnelClaims(value: {
  viewerBaseUrl?: unknown;
  tunnelBaseUrl?: unknown;
}): PlatformOriginPair | null {
  return parsePlatformOriginPair({
    publicBaseUrl: value.viewerBaseUrl,
    tunnelBaseUrl: value.tunnelBaseUrl,
  });
}

/**
 * Two durable rows represent one logical platform only when both authenticated
 * companion lists point at each other and their machine identity is identical.
 */
export function isReciprocalSameMachineAlias(
  left: Pick<PlatformBinding, 'platformUrl' | 'machineId' | 'companionOrigins'>,
  right: Pick<PlatformBinding, 'platformUrl' | 'machineId' | 'companionOrigins'>,
): boolean {
  return left.platformUrl !== right.platformUrl
    && left.machineId === right.machineId
    && left.companionOrigins?.length === 1
    && left.companionOrigins[0] === right.platformUrl
    && right.companionOrigins?.length === 1
    && right.companionOrigins[0] === left.platformUrl;
}

/**
 * Both directions are required for an automatic hosted-origin alias:
 * 1. the OLD durable binding already trusts the new origin as its companion;
 * 2. the NEW origin's authenticated config declares exactly old + new.
 */
export function isVerifiedSamePlatformAlias(input: {
  previousOrigin: string;
  previousCompanionOrigins: readonly string[] | undefined;
  requestOrigin: string;
  remotePair: PlatformOriginPair | null;
}): boolean {
  return input.previousCompanionOrigins?.includes(input.requestOrigin) === true
    && platformOriginPairMatches(input.remotePair, [input.previousOrigin, input.requestOrigin]);
}
