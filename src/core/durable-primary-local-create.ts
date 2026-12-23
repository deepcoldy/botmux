import type { Session } from '../types.js';

/**
 * Durable primary: a reply found no local Session, but canonical may still
 * have an active one for this anchor (an idle retirement dropped the local
 * row while the message waited, or another replica holds it). Creating a
 * second local row would split the conversation while canonical keeps the old
 * id. Hand the message back to the Inbox instead so redelivery takes over the
 * canonical Session.
 */
export async function deferLocalCreateWhileCanonicalActive(
  ctx: {
    durablePrimaryDispatch?: unknown;
    readPrimarySession?: (sessionKey: string) => Promise<Session | undefined>;
  },
  stableKey: string,
  handBack: (reason: string) => boolean,
): Promise<{ deferred: false } | { deferred: true; canonicalSessionId?: string }> {
  if (!ctx.durablePrimaryDispatch || !ctx.readPrimarySession) return { deferred: false };
  let canonical: Session | undefined;
  try {
    canonical = await ctx.readPrimarySession(stableKey);
  } catch (error) {
    const reason = `could not read the canonical Session before creating one: ${error instanceof Error ? error.message : String(error)}`;
    return handBack(reason) ? { deferred: true } : { deferred: false };
  }
  if (canonical?.status !== 'active') return { deferred: false };
  return handBack('canonical Session is active; take it over instead of creating another')
    ? { deferred: true, canonicalSessionId: canonical.sessionId }
    : { deferred: false };
}
