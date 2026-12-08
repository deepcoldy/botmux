/**
 * Host-minted decision-board hint turn ids. Parsing identifies the synthetic
 * input shape only; it never authenticates a caller or authorizes delivery.
 * Kept free of board rendering/model imports so the worker queue can share the
 * exact grammar without pulling the board service into its dependency graph.
 */
export function parseHintTurnId(turnId: string): { appId: string; round: number; seq?: number } | null {
  const m = /^board:([^:]+):hint-(\d{1,16})(?:-(\d+))?$/.exec(turnId);
  return m ? { appId: m[1]!, round: Number(m[2]), ...(m[3] !== undefined ? { seq: Number(m[3]) } : {}) } : null;
}
