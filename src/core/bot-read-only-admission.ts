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
  strictOwnerOpenId?: string;
  senderOpenId?: string;
  senderType?: string;
}): BotReadOnlyTurnDecision | undefined {
  if (input.sandbox !== 'readonly') return undefined;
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
): void {
  if (!decision) return;
  session.readOnlySessionLane = decision.lane;
  if (decision.readOnly) {
    session.substituteReadOnly = { schemaVersion: 1, external: false, trust: 'internal' };
    session.substituteTranscriptDelivery = true;
  }
}
