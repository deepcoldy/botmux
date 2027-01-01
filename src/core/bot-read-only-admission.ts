import { effectiveReadOnlyToolOptions } from './read-only-tool-options.js';
import type { SubstituteReadOnlySessionMarker, SubstituteReadOnlyTurnPolicy } from './substitute-mode-policy.js';
import type { Session } from '../types.js';

export const READ_ONLY_SESSION_LANES = ['unrestricted', 'read-only', 'guarded'] as const;
export type ReadOnlySessionLane = (typeof READ_ONLY_SESSION_LANES)[number];

/** `unrestricted` is the strict owner's lane; the other two hold visitors. */
export interface BotReadOnlyTurnDecision {
  active: true;
  readOnly: boolean;
  lane: ReadOnlySessionLane;
  ownerOpenId?: string;
}

/** Which restriction this Bot puts on visitors, or undefined for none. */
export function botVisitorPolicy(input: { sandbox?: unknown; guestToolPolicy?: unknown }): 'read-only' | 'guarded' | undefined {
  // Raw historical Session rows may still carry the retired value even though
  // BotConfig itself is normalized at load. Never let that row bypass the floor.
  if (input.sandbox === 'readonly' || input.guestToolPolicy === 'readonly' || input.guestToolPolicy === 'tiered') return 'read-only';
  return input.guestToolPolicy === 'guarded' ? 'guarded' : undefined;
}

/** Only an authenticated human sender whose open_id is the current strict Bot
 * owner is exempt. Bot senders, missing evidence, stale/unresolved owners and
 * system turns all stay on the restricted lane, and so does a turn the
 * substitute trust check already `restricted`, whoever sent it. */
export function botReadOnlyTurnDecision(input: {
  sandbox: unknown;
  guestToolPolicy?: unknown;
  strictOwnerOpenId?: string;
  senderOpenId?: string;
  senderType?: string;
  restricted?: boolean;
}): BotReadOnlyTurnDecision | undefined {
  const policy = botVisitorPolicy(input);
  if (!policy) return undefined;
  const ownerExempt = input.restricted !== true
    && input.senderType === 'user'
    && !!input.senderOpenId
    && !!input.strictOwnerOpenId
    && input.senderOpenId === input.strictOwnerOpenId;
  if (ownerExempt) return { active: true, readOnly: false, lane: 'unrestricted', ownerOpenId: input.strictOwnerOpenId };
  return { active: true, readOnly: policy === 'read-only', lane: policy };
}

/** Internal routing identity only; never send this value to a Lark API. */
export function botReadOnlySessionRoutingAnchor(visibleAnchor: string, lane: ReadOnlySessionLane): string {
  return `${visibleAnchor}::bot-readonly:${lane}`;
}

export function botReadOnlySessionLaneMatches(
  sessionLane: ReadOnlySessionLane | undefined,
  turnLane: ReadOnlySessionLane | undefined,
): boolean {
  return turnLane !== undefined && sessionLane === turnLane;
}

/** Freeze process privilege at the same transactional birth as the Session row.
 * A read-only generic turn also freezes transcript delivery because Bash and
 * botmux send are unavailable to the CLI; a guarded one keeps its normal
 * delivery. Personal-substitute policy may replace the internal marker with a
 * more restrictive external marker afterwards. */
export function freezeBotReadOnlySessionPolicy(
  session: Pick<Session, 'readOnlySessionLane' | 'substituteReadOnly' | 'guestGuard' | 'substituteTranscriptDelivery'>,
  decision: BotReadOnlyTurnDecision | undefined,
  /** Authenticated bridge evidence is frozen on the marker so the worker never
   * re-probes a human chat the Bot is not a member of. */
  turnTrust?: SubstituteReadOnlyTurnPolicy,
): void {
  if (!decision) return;
  session.readOnlySessionLane = decision.lane;
  if (decision.lane === 'unrestricted') return;
  const marker: SubstituteReadOnlySessionMarker = {
    schemaVersion: 1,
    ...(turnTrust ?? { external: false, trust: 'internal' as const }),
  };
  if (decision.lane === 'guarded') {
    session.guestGuard = marker;
    return;
  }
  session.substituteReadOnly = marker;
  session.substituteTranscriptDelivery = true;
}

/** Worker launch consumes only durable session authority. In particular, a
 * legacy row without extension metadata has an empty grant; live Bot config is
 * deliberately absent from this interface so later additions cannot leak in. */
export function frozenReadOnlyWorkerInitFields(
  session: Pick<Session, 'substituteReadOnly' | 'readOnlyTools' | 'readOnlyExtensions'>,
): {
  substituteReadOnly: NonNullable<Session['substituteReadOnly']>;
  readOnlyTools: ReturnType<typeof effectiveReadOnlyToolOptions>;
  readOnlyExtensions: NonNullable<Session['readOnlyExtensions']>;
} | undefined {
  if (!session.substituteReadOnly) return undefined;
  return {
    substituteReadOnly: structuredClone(session.substituteReadOnly),
    readOnlyTools: effectiveReadOnlyToolOptions(session.readOnlyTools),
    readOnlyExtensions: structuredClone(session.readOnlyExtensions ?? []),
  };
}
