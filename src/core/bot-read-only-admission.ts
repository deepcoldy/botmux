import { effectiveReadOnlyToolOptions } from './read-only-tool-options.js';
import type { Session } from '../types.js';

export type ReadOnlySessionLane = 'unrestricted' | 'read-only';

export interface BotReadOnlyTurnDecision {
  active: true;
  readOnly: boolean;
  lane: ReadOnlySessionLane;
  ownerOpenId?: string;
}

/** Only an authenticated human sender whose open_id is the current strict Bot
 * owner is exempt. Bot senders, missing evidence, stale/unresolved owners and
 * system turns all stay on the restricted lane. */
export function botReadOnlyTurnDecision(input: {
  sandbox: unknown;
  guestToolPolicy?: unknown;
  strictOwnerOpenId?: string;
  senderOpenId?: string;
  senderType?: string;
}): BotReadOnlyTurnDecision | undefined {
  // Raw historical Session rows may still carry the retired value even though
  // BotConfig itself is normalized at load. Never let that row bypass the floor.
  if (input.sandbox !== 'readonly'
      && input.guestToolPolicy !== 'readonly'
      && input.guestToolPolicy !== 'tiered') return undefined;
  const ownerExempt = input.senderType === 'user'
    && !!input.senderOpenId
    && !!input.strictOwnerOpenId
    && input.senderOpenId === input.strictOwnerOpenId;
  return {
    active: true,
    readOnly: !ownerExempt,
    lane: ownerExempt ? 'unrestricted' : 'read-only',
    ...(ownerExempt ? { ownerOpenId: input.strictOwnerOpenId } : {}),
  };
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
 * A restricted generic turn also freezes transcript delivery because Bash and
 * botmux send are unavailable to the CLI. Personal-substitute policy may replace
 * the internal marker with a more restrictive external marker afterwards. */
export function freezeBotReadOnlySessionPolicy(
  session: {
    readOnlySessionLane?: ReadOnlySessionLane;
    substituteReadOnly?: { schemaVersion: 1; external: boolean; trust: 'internal' | 'external' | 'unknown'; source?: 'im-user-bridge' };
    substituteTranscriptDelivery?: boolean;
  },
  decision: BotReadOnlyTurnDecision | undefined,
  turnTrust?: {
    external: boolean;
    trust: 'internal' | 'external' | 'unknown';
    /** Authenticated bridge evidence is frozen on the marker so the worker
     * never re-probes a human chat the Bot is not a member of. */
    source?: 'im-user-bridge';
  },
): void {
  if (!decision) return;
  session.readOnlySessionLane = decision.lane;
  if (decision.readOnly) {
    session.substituteReadOnly = {
      schemaVersion: 1,
      ...(turnTrust ?? { external: false, trust: 'internal' as const }),
    };
    session.substituteTranscriptDelivery = true;
  }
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
