import { getJson } from './platform-http.js';
import {
  parsePlatformOriginPair,
  platformOriginPairMatches,
} from './origin-pair.js';
import type { PlatformBinding } from './binding.js';

const TRANSPORT_ERROR_CODES = new Set([
  'ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE',
  'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'EAI_FAIL', 'ENOTFOUND', 'EAI_NODATA', 'EAI_NONAME', 'EPROTO',
  'ERR_SOCKET_CONNECTION_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/** Any HTTP response proves reachability; in particular 401/403 never failover. */
export function transportFailureCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const value = error as {
    code?: unknown;
    response?: unknown;
    cause?: { code?: unknown };
  };
  if (value.response !== undefined) return null;
  const code = typeof value.code === 'string' ? value.code
    : typeof value.cause?.code === 'string' ? value.cause.code : null;
  if (!code) return null;
  if (TRANSPORT_ERROR_CODES.has(code)) return code;
  if (/^(?:ERR_TLS_|ERR_SSL_)[A-Z0-9_]{1,56}$/.test(code)) return code;
  return null;
}

export interface CompanionProbeResult {
  ok: boolean;
  reason: string;
}

export type CompanionProbe = (
  origin: string,
  expectedOrigins: readonly [string, string],
) => Promise<CompanionProbeResult>;

/** Unauthenticated, short-timeout health and exact-pair validation. */
export async function probeCompanionOrigin(
  origin: string,
  expectedOrigins: readonly [string, string],
  get: typeof getJson = getJson,
  timeoutMs = 2_000,
): Promise<CompanionProbeResult> {
  let health;
  try {
    health = await get(`${origin}/healthz`, { timeoutMs, freshConnection: true });
  } catch {
    return { ok: false, reason: 'health_transport' };
  }
  if (health.status < 200 || health.status >= 300) {
    return { ok: false, reason: `health_http_${health.status || 'unknown'}` };
  }
  let config;
  try {
    config = await get(`${origin}/api/config`, { timeoutMs, freshConnection: true });
  } catch {
    return { ok: false, reason: 'config_transport' };
  }
  if (config.status < 200 || config.status >= 300) {
    return { ok: false, reason: `config_http_${config.status || 'unknown'}` };
  }
  const pair = parsePlatformOriginPair(config.json);
  if (!platformOriginPairMatches(pair, expectedOrigins)) {
    return { ok: false, reason: 'config_pair_mismatch' };
  }
  return { ok: true, reason: 'verified' };
}

export interface PlatformOriginFailoverOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  probeIntervalMs?: number;
  now?: () => number;
  probe?: CompanionProbe;
  onSwitch?: (from: string, to: string) => void;
  log?: (event: Record<string, unknown>) => void;
}

/**
 * Per-client in-memory origin selector. It never changes platformUrl, machineId
 * or machineToken on disk. A switch requires consecutive transport failures and
 * a fresh health + exact-pair probe of the durable companion.
 */
export class PlatformOriginFailover {
  private active: string;
  private companions: string[];
  private failures = 0;
  private generation = 0;
  private cooldownUntil = 0;
  private nextProbeAt = 0;
  private probing: Promise<boolean> | null = null;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly probeIntervalMs: number;
  private readonly now: () => number;
  private readonly probe: CompanionProbe;
  private readonly onSwitch?: (from: string, to: string) => void;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(
    private readonly bindingOrigin: string,
    companionOrigins: readonly string[] | undefined,
    options: PlatformOriginFailoverOptions = {},
  ) {
    this.active = bindingOrigin;
    this.companions = companionOrigins?.length === 1 && companionOrigins[0] !== bindingOrigin
      ? [companionOrigins[0]] : [];
    this.threshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 60_000;
    this.probeIntervalMs = options.probeIntervalMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.probe = options.probe ?? probeCompanionOrigin;
    this.onSwitch = options.onSwitch;
    this.log = options.log ?? (event => console.warn(`[platform-origin] ${JSON.stringify(event)}`));
    if (!Number.isSafeInteger(this.threshold) || this.threshold < 1) {
      throw new Error('Origin failover failureThreshold must be a positive integer');
    }
  }

  activeOrigin(): string {
    return this.active;
  }

  enabled(): boolean {
    return this.companions.length === 1;
  }

  expectedOrigins(): readonly [string, string] | null {
    return this.enabled() ? [this.bindingOrigin, this.companions[0]!] : null;
  }

  /** registered can learn/update the pair without recreating the tunnel. */
  setCompanionOrigins(origins: readonly string[]): void {
    const next = origins.length === 1 && origins[0] !== this.bindingOrigin ? [origins[0]] : [];
    if (next.length === this.companions.length
      && next.every((origin, index) => origin === this.companions[index])) return;
    this.generation += 1;
    this.companions = next;
    this.failures = 0;
    this.cooldownUntil = 0;
    this.nextProbeAt = 0;
    if (!this.enabled()
      || (this.active !== this.bindingOrigin && this.active !== this.companions[0])) {
      this.active = this.bindingOrigin;
    }
  }

  noteSuccess(origin = this.active): void {
    if (origin === this.active) {
      this.failures = 0;
      this.generation += 1;
    }
  }

  async noteTransportError(error: unknown, origin = this.active): Promise<boolean> {
    if ((error as { response?: unknown } | null)?.response !== undefined) {
      this.noteSuccess(origin);
      return false;
    }
    const code = transportFailureCode(error);
    return code ? this.noteTransportFailure(origin, code) : false;
  }

  async noteTransportFailure(origin = this.active, reason = 'TRANSPORT'): Promise<boolean> {
    if (!this.enabled() || origin !== this.active) return false;
    const now = this.now();
    if (now < this.cooldownUntil) return false;
    this.failures += 1;
    if (this.failures < this.threshold || now < this.nextProbeAt || this.probing) {
      if (this.probing) return this.probing;
      return false;
    }
    const probe = this.trySwitch(origin, reason);
    this.probing = probe;
    try {
      return await probe;
    } finally {
      if (this.probing === probe) this.probing = null;
    }
  }

  async waitForSettled(): Promise<void> {
    if (this.probing) await this.probing;
  }

  private async trySwitch(origin: string, reason: string): Promise<boolean> {
    const expected = this.expectedOrigins();
    const candidate = expected?.find(item => item !== origin);
    if (!expected || !candidate) return false;
    const generation = this.generation;
    this.nextProbeAt = this.now() + this.probeIntervalMs;
    let result: CompanionProbeResult;
    try {
      result = await this.probe(candidate, expected);
    } catch {
      result = { ok: false, reason: 'probe_exception' };
    }
    if (!result.ok) {
      this.log({
        event: 'origin_failover_probe_rejected',
        from: origin,
        to: candidate,
        reason: result.reason,
      });
      return false;
    }
    // A concurrent success, pair update or switch invalidates this attempt while
    // the unauthenticated probe was in flight. Never apply a stale result.
    if (this.active !== origin || this.generation !== generation) return false;
    this.active = candidate;
    this.generation += 1;
    this.failures = 0;
    this.cooldownUntil = this.now() + this.cooldownMs;
    this.log({
      event: 'origin_failover_switched',
      from: origin,
      to: candidate,
      reason,
      consecutiveFailures: this.threshold,
    });
    try { this.onSwitch?.(origin, candidate); } catch { /* routing state is already committed */ }
    return true;
  }
}

/** Single-origin bindings construct no selector and retain the old hot path. */
export function createPlatformOriginFailover(
  binding: Pick<PlatformBinding, 'platformUrl' | 'companionOrigins'>,
  options: PlatformOriginFailoverOptions = {},
): PlatformOriginFailover | undefined {
  if (binding.companionOrigins?.length !== 1) return undefined;
  return new PlatformOriginFailover(binding.platformUrl, binding.companionOrigins, options);
}
