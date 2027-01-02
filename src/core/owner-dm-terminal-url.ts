import { backendSupportsWebTerminal } from '../adapters/backend/capabilities.js';
import { sendableCardLink } from '../im/lark/local-address-context.js';
import { buildPlatformDashboardLoginUrl } from './dashboard-url.js';
import { nativeSessionWebLink } from './native-session-web.js';
import {
  currentPersonalSubstituteOwnerDmTurnId,
  personalSubstituteOwnerDmCardIdentityConflict,
  personalSubstituteOwnerDmFrozenCard,
  personalSubstituteOwnerDmTarget,
} from './personal-substitute-owner-dm-card.js';
import { platformTerminalReadEntryActive } from './terminal-url.js';
import type { DaemonSession } from './types.js';

export interface OwnerDmTerminalUrlOptions {
  /** Exact turn the card belongs to. Defaults mirror streamingCardSession. */
  turnId?: string;
  /** Re-render of an already-published owner-DM card (settlement/frozen):
   *  identity is proven by the frozen policy, not live target config. */
  existingOwnerDmCard?: boolean;
}

/** Single turn resolution shared by {@link streamingCardSession} and the
 *  terminal URL so the `twinTurn` capability is always bound to the exact turn
 *  whose owner-DM context is rendered. */
export function resolveStreamingCardTurnId(ds: DaemonSession, explicit?: string): string | undefined {
  return explicit
    ?? ds.streamCardPendingTurnId
    ?? ds.streamCardDisplayTarget?.turnId
    ?? ds.currentTurnId
    ?? currentPersonalSubstituteOwnerDmTurnId(ds);
}

function sessionSupportsWebTerminal(ds: DaemonSession): boolean {
  const backendType = ds.initConfig?.backendType ?? ds.session.backendType;
  // Pre-backend-stamp sessions are legacy tmux sessions and retain Web TUI.
  return backendType === undefined || backendSupportsWebTerminal(backendType);
}

/** Token-free SSO deep link for one exact personal-owner-DM turn.
 *
 * The URL carries only `twinTurn`; it never embeds a token. The terminal front
 * proxy resolves the turn's frozen owner unionId and rejects any platform
 * principal that does not match it (peer-signed delegation is a separate path).
 * Returns `undefined` whenever the current state cannot guarantee that
 * owner-union authentication, so callers fall back to the ordinary card URL. */
export function personalOwnerDmSsoTerminalUrl(
  ds: DaemonSession,
  turnId?: string,
): string | undefined {
  const resolvedTurnId = turnId ?? resolveStreamingCardTurnId(ds);
  if (!resolvedTurnId) return undefined;
  const policy = ds.session.replyTargets?.[resolvedTurnId]
    ?.substituteOwnerPolicy;
  // Defense in depth: require the personal-substitute policy itself, not just a
  // residual unionId (the front proxy repeats this check server-side).
  if (policy?.personal !== true || !policy.personalOwner?.unionId) return undefined;
  const native = nativeSessionWebLink(ds);
  if (native || ds.riffAccessUrl || !sessionSupportsWebTerminal(ds)) return undefined;
  if (!platformTerminalReadEntryActive()) return undefined;
  const loginUrl = buildPlatformDashboardLoginUrl(
    `/s/${encodeURIComponent(ds.session.sessionId)}?twinTurn=${encodeURIComponent(resolvedTurnId)}`,
  );
  if (!loginUrl || !sendableCardLink(loginUrl, ds.larkAppId)) return undefined;
  return loginUrl;
}

/** Defense at the card serialization boundary: an owner-DM URL button is safe
 * only for the exact token-free SSO shapes emitted above. In particular, a
 * `twinTurn` parameter must never make a URL carrying view/write credentials
 * eligible for direct rendering. */
export function isPersonalOwnerDmSsoTerminalUrl(value: string): boolean {
  const hasCapability = (params: URLSearchParams): boolean =>
    Array.from(params.keys()).some(key => ['token', 'viewtoken'].includes(key.toLowerCase()));
  try {
    const outer = new URL(value);
    if (!['http:', 'https:'].includes(outer.protocol) || outer.username || outer.password
      || hasCapability(outer.searchParams)) return false;
    const nextValues = outer.searchParams.getAll('next');
    if (nextValues.length > 1) return false;
    if (nextValues.length === 1) {
      if (!/^\/open\/[^/]+$/.test(outer.pathname)) return false;
      const next = nextValues[0]!;
      if (!next.startsWith('/s/')) return false;
      const terminal = new URL(next, outer);
      return /^\/s\/[^/]+\/?$/.test(terminal.pathname)
        && terminal.searchParams.getAll('twinTurn').length === 1
        && !!terminal.searchParams.get('twinTurn')
        && !hasCapability(terminal.searchParams);
    }
    return /^\/s\/[^/]+\/?$/.test(outer.pathname)
      && outer.searchParams.getAll('twinTurn').length === 1
      && !!outer.searchParams.get('twinTurn');
  } catch {
    return false;
  }
}

/** Terminal button URL for a streaming progress card.
 *
 * Non-owner cards retain their ordinary fallback. Owner-DM cards are stricter:
 * the fallback is only a readiness/recoverability witness, never something to
 * serialize. A non-empty live or session-level fallback plus a valid token-free
 * SSO URL produces the direct link; every other owner case hides the entry so
 * view/write bearer capabilities cannot leak through a forwarded card. */
export function ownerDmCardTerminalUrlFor(
  ds: DaemonSession,
  fallbackUrl: string,
  options: OwnerDmTerminalUrlOptions = {},
): string {
  // A current owner-DM message with conflicting nonce proof must never fall
  // back to an ordinary bearer URL. An explicit newer-turn POST may replace it.
  if (personalSubstituteOwnerDmCardIdentityConflict(ds) && !options.turnId) return '';
  const turnId = resolveStreamingCardTurnId(ds, options.turnId);
  const owner = options.existingOwnerDmCard
    ? personalSubstituteOwnerDmFrozenCard(ds, turnId)
    : personalSubstituteOwnerDmTarget(ds, turnId);
  if (!owner) return fallbackUrl;
  if (!fallbackUrl) return '';
  return personalOwnerDmSsoTerminalUrl(ds, turnId) ?? '';
}
