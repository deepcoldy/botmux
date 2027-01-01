/** Bounded work allowance for multi-million-fd hosts; still well inside the
 * identity route's 40s client deadline. Expiry always refuses the request. */
export const PEER_SCAN_BUDGET_MS = 15_000;
