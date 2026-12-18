import { isRemoteAccessEnabled, readGlobalConfig, type GlobalConfig } from '../global-config.js';
import { platformMachineBaseUrl } from '../platform/binding.js';

export const LOOPBACK_OAUTH_REDIRECT_URI = 'http://127.0.0.1:9768/callback';

export type OAuthRedirectBaseSource = 'manual' | 'platform_auto' | 'loopback';

export interface OAuthRedirectBaseResolution {
  /** The persisted value. Undefined means the user never chose a callback mode. */
  configured: string | null | undefined;
  /** Effective http(s) origin, without a trailing slash; null means loopback. */
  effective: string | null;
  source: OAuthRedirectBaseSource;
}

function normalizeBase(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve the callback base without erasing the user's explicit loopback choice.
 * Missing config is the only state that opts into platform auto derivation.
 */
export function resolveOAuthRedirectBase(overrides?: {
  global?: Pick<GlobalConfig, 'oauthRedirectBase' | 'oauthRedirectBaseSource'>;
  remoteAccess?: boolean;
  platformBase?: string | null;
}): OAuthRedirectBaseResolution {
  let global: Pick<GlobalConfig, 'oauthRedirectBase' | 'oauthRedirectBaseSource'>;
  let remoteAccess: boolean;
  let platformBase: string | null;
  try {
    global = overrides?.global ?? readGlobalConfig();
    remoteAccess = overrides?.remoteAccess ?? isRemoteAccessEnabled();
    platformBase = overrides?.platformBase === undefined ? platformMachineBaseUrl() : overrides.platformBase;
  } catch {
    return { configured: null, effective: null, source: 'loopback' };
  }

  const configured = global.oauthRedirectBase;
  const automatic = remoteAccess ? normalizeBase(platformBase) : null;
  if (configured === null || (typeof configured === 'string' && !configured.trim())) {
    return { configured, effective: null, source: 'loopback' };
  }
  if (global.oauthRedirectBaseSource === 'platform_auto') {
    return automatic
      ? { configured, effective: automatic, source: 'platform_auto' }
      : { configured, effective: null, source: 'loopback' };
  }
  const manual = normalizeBase(configured);
  if (manual) return { configured, effective: manual, source: 'manual' };
  // null and the legacy hand-written empty string are explicit opt-outs. Only
  // undefined (including every pre-existing config file) may derive a base.
  if (configured !== undefined) return { configured, effective: null, source: 'loopback' };
  if (automatic) return { configured, effective: automatic, source: 'platform_auto' };
  return { configured, effective: null, source: 'loopback' };
}

export function oauthRedirectUriFromBase(base: string | null): string {
  return base ? `${base}/oauth/callback` : LOOPBACK_OAUTH_REDIRECT_URI;
}

/** Extra origins accepted only for paste-back recognition, never auto-selected. */
export function configuredOAuthCallbackOrigins(overrides?: {
  global?: Pick<GlobalConfig, 'oauthRedirectBase' | 'oauthRedirectBaseSource'>;
  remoteAccess?: boolean;
  platformBase?: string | null;
  publicUrl?: string | null;
}): Set<string> {
  const origins = new Set<string>();
  const add = (value: string | null | undefined) => {
    const base = normalizeBase(value);
    if (!base) return;
    try { origins.add(new URL(base).origin); } catch { /* invalid values stay untrusted */ }
  };
  const resolved = resolveOAuthRedirectBase(overrides);
  add(resolved.effective);
  add(overrides?.platformBase === undefined ? platformMachineBaseUrl() : overrides.platformBase);
  add(overrides?.publicUrl === undefined ? process.env.BOTMUX_PUBLIC_URL : overrides.publicUrl);
  return origins;
}
