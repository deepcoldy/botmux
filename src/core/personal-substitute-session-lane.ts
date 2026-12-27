/** Internal process-isolation lanes for the machine-wide personal substitute.
 * The visible Lark anchor remains unchanged; this suffix is routing identity only. */
export type PersonalSubstituteSessionLane = 'unrestricted' | 'read-only';

export function personalSubstituteSessionLaneForReadOnly(
  readOnly: boolean,
): PersonalSubstituteSessionLane {
  return readOnly ? 'read-only' : 'unrestricted';
}

/** Missing or mismatched durable proof is never compatible with an admitted
 * personal turn, even when its other read-only markers happen to match. */
export function personalSubstituteSessionLaneMatches(
  sessionLane: PersonalSubstituteSessionLane | undefined,
  turnLane: PersonalSubstituteSessionLane | undefined,
): boolean {
  return turnLane !== undefined && sessionLane === turnLane;
}

/** Never pass the returned value to a Lark send/reply API. It exists only to
 * keep differently privileged CLI processes from sharing one activeSessions key. */
export function personalSubstituteSessionRoutingAnchor(
  visibleAnchor: string,
  lane: PersonalSubstituteSessionLane,
): string {
  return `${visibleAnchor}::personal-substitute:${lane}`;
}
