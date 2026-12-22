// Pure decision for whether a bot app should run the best-effort
// `im.message.recalled_v1` subscription reconciliation at startup.
//
// The gate must not depend on the model-session list alone: `/context-sharing`
// is a sessionless command, so an enabled group can have zero sessions. The
// shared settings registry is the authoritative enablement record. Legacy
// session rows in an app's own store may predate the `larkAppId` field; because
// the store is bound to that app, a missing attribution is normalized to the
// current app rather than excluding the row.

export interface RecallGateSession {
  larkAppId?: string | null;
  chatType?: string | null;
  chatId?: string | null;
}

export interface ShouldReconcileRecallInput {
  appId: string;
  /** Chat IDs with group context enabled in the sessionless settings registry. */
  enabledChatIds: readonly string[];
  /** Sessions visible in this app's own session store. */
  sessions: readonly RecallGateSession[];
  /** Whether a session chat currently has group context enabled. */
  isChatEnabled: (chatId: string) => boolean;
}

export function shouldReconcileRecallForApp(input: ShouldReconcileRecallInput): boolean {
  // Sessionless enablement: the registry record exists even with no model
  // session, so restart must still backfill the subscription.
  if (input.enabledChatIds.length > 0) return true;

  // Fallback for legacy deployments whose only evidence is own-store session
  // rows. An explicit, different app attribution still excludes the row; an
  // empty/missing attribution is normalized to this app (the store is app-bound).
  return input.sessions.some(session => {
    if (!session.chatId || session.chatType === 'p2p') return false;
    if (session.larkAppId && session.larkAppId !== input.appId) return false;
    return input.isChatEnabled(session.chatId);
  });
}
