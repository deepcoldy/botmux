/**
 * Per-Bot policy and scope semantics for native `im:message.send_as_user`
 * owner-send capability.
 *
 * Tri-state persisted semantics (`BotConfig.nativeOwnerSendEnabled`):
 * - `undefined` (unset):
 *     - New native owner-send features (Dashboard session-history reply-as-owner
 *       and regular-group target Bot dispatch) are **OFF by default**, even when
 *       the user already holds a valid `im:message.send_as_user` token.
 *     - Previously configured native features on this Bot (Steward
 *       `send-as-owner`, Personal Substitute `platform` / `nativeP2p`) remain
 *       compatible without silent expansion or breakage.
 * - `true` (explicitly enabled):
 *     - Allows both the new native owner-send features and existing native
 *       send-as-user paths on this Bot (always subject to live authorization,
 *       target verification, and explicit confirmation).
 * - `false` (explicitly disabled):
 *     - Hard server-side kill switch blocking ALL native `im:message.send_as_user`
 *       sends within this Bot's scope (Dashboard session-history native send,
 *       direct private-Bot owner send, Steward send-as-owner, Personal Substitute
 *       platform & private-Bot native P2P).
 *     - Never affects ordinary Bot replies, existing `imUserBridge` plugins,
 *       or other Bots.
 */
import type { Brand } from '../im/lark/lark-runtime-hosts.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';

export const NATIVE_OWNER_SEND_SCOPE = SEND_AS_USER_OAUTH_SCOPES[0]!;
export const NATIVE_OWNER_SEND_SELF_MANAGE_SCOPE = 'application:application:self_manage';

export type NativeOwnerSendSwitchState = 'enabled' | 'disabled' | 'unset';

export type NativeOwnerSendEntryPoint =
  | 'dashboard_session'
  | 'steward'
  | 'personal_substitute_platform'
  | 'personal_substitute_private_bot'
  | 'private_bot_direct';

export type NativeOwnerSendGateResult =
  | { allowed: true }
  | { allowed: false; code: 'native_owner_send_disabled' | 'native_owner_send_not_enabled' };

export interface NativeOwnerSendLegacyCompat {
  /** Whether any legacy native send-as-user entry is currently configured on this Bot. */
  hasLegacyNativeFeatures: boolean;
  stewardEnabled: boolean;
  personalSubstitutePlatform: boolean;
  personalSubstitutePrivateBotP2p: boolean;
}

/** Lenient persisted parser: only an actual boolean survives; malformed values collapse to unset (fail-closed for new features). */
export function normalizeNativeOwnerSendEnabled(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Strict request-body parser for `PUT /api/bots/:appId/native-owner-send`. */
export function parseNativeOwnerSendToggleBody(
  raw: unknown,
): { ok: true; enabled: boolean } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_native_owner_send_body' };
  }
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  const allowedKeys = new Set(['enabled', 'nativeOwnerSendEnabled']);
  if (keys.length === 0 || keys.some(key => !allowedKeys.has(key))) {
    return { ok: false, error: 'invalid_native_owner_send_body' };
  }
  const hasEnabled = Object.prototype.hasOwnProperty.call(rec, 'enabled');
  const hasField = Object.prototype.hasOwnProperty.call(rec, 'nativeOwnerSendEnabled');
  if (hasEnabled && hasField && rec.enabled !== rec.nativeOwnerSendEnabled) {
    return { ok: false, error: 'invalid_native_owner_send_body' };
  }
  const value = hasEnabled ? rec.enabled : rec.nativeOwnerSendEnabled;
  if (typeof value !== 'boolean') {
    return { ok: false, error: 'invalid_native_owner_send_enabled' };
  }
  return { ok: true, enabled: value };
}

export function resolveNativeOwnerSendSwitchState(
  config: { nativeOwnerSendEnabled?: unknown } | null | undefined,
): NativeOwnerSendSwitchState {
  const normalized = normalizeNativeOwnerSendEnabled(config?.nativeOwnerSendEnabled);
  if (normalized === true) return 'enabled';
  if (normalized === false) return 'disabled';
  return 'unset';
}

/**
 * Extract the exact OAuth scopes present in a generated authorization URL so
 * route disclosures always match what the user is actually asked to grant.
 */
export function extractAuthUrlScopes(
  authUrl: string,
  fallback: readonly string[] = SEND_AS_USER_OAUTH_SCOPES,
): string[] {
  try {
    const raw = new URL(authUrl).searchParams.get('scope');
    if (typeof raw === 'string') {
      const scopes = raw.split(/\s+/).filter(Boolean);
      if (scopes.length > 0) return scopes;
    }
  } catch {
    // Fall through to declared fallback if an injected stub returned a non-URL.
  }
  return [...fallback];
}

/**
 * Authoritative server-side gate for every native `im:message.send_as_user`
 * entry point within a Bot's scope.
 */
export function evaluateNativeOwnerSendGate(
  config: { nativeOwnerSendEnabled?: unknown } | null | undefined,
  entry: NativeOwnerSendEntryPoint,
): NativeOwnerSendGateResult {
  const state = resolveNativeOwnerSendSwitchState(config);
  if (state === 'disabled') {
    return { allowed: false, code: 'native_owner_send_disabled' };
  }
  if (entry === 'dashboard_session') {
    return state === 'enabled'
      ? { allowed: true }
      : { allowed: false, code: 'native_owner_send_not_enabled' };
  }
  // Legacy explicitly configured native entries remain compatible when unset,
  // and are immediately blocked when explicitly disabled (`false`).
  return { allowed: true };
}

/**
 * Inspect whether this Bot currently has any legacy explicitly configured
 * native send-as-user capability (Steward or Personal Substitute platform/P2P),
 * so the UI can explain the tri-state compatibility semantics clearly.
 */
export function describeLegacyNativeOwnerSendCompat(
  bot: { larkAppId: string; steward?: { enabled?: boolean } },
  globalConfig?: {
    personalSubstitute?: {
      enabled?: boolean;
      targetBotAppId?: string;
      transport?: string;
      nativeP2pEnabled?: boolean;
      enableDm?: boolean;
    };
  },
): NativeOwnerSendLegacyCompat {
  const stewardEnabled = bot.steward?.enabled === true;
  const personal = globalConfig?.personalSubstitute;
  const targetsThisBot = personal?.enabled === true && personal.targetBotAppId === bot.larkAppId;
  const personalSubstitutePlatform = targetsThisBot && personal?.transport === 'platform';
  const personalSubstitutePrivateBotP2p = targetsThisBot
    && personal?.nativeP2pEnabled === true
    && personal?.enableDm !== false;
  return {
    hasLegacyNativeFeatures: stewardEnabled || personalSubstitutePlatform || personalSubstitutePrivateBotP2p,
    stewardEnabled,
    personalSubstitutePlatform,
    personalSubstitutePrivateBotP2p,
  };
}

export function buildSendAsUserScopeConsoleDeepLink(
  appId: string,
  brand: Brand = 'feishu',
  openApiBaseUrl?: string,
): string {
  const consoleOrigin = larkHosts(normalizeBrand(brand), openApiBaseUrl).console;
  return `${consoleOrigin}/app/${encodeURIComponent(appId)}/auth?q=${encodeURIComponent(NATIVE_OWNER_SEND_SCOPE)}&op_from=openapi&token_type=user`;
}

export function buildSelfManageScopeConsoleDeepLink(
  appId: string,
  brand: Brand = 'feishu',
  openApiBaseUrl?: string,
): string {
  const consoleOrigin = larkHosts(normalizeBrand(brand), openApiBaseUrl).console;
  return `${consoleOrigin}/app/${encodeURIComponent(appId)}/auth?q=${encodeURIComponent(NATIVE_OWNER_SEND_SELF_MANAGE_SCOPE)}&op_from=openapi&token_type=tenant`;
}
