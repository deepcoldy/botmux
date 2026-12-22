// Decision for whether a bot app should run the best-effort
// `im.message.recalled_v1` subscription reconciliation at startup.
//
// Group-context settings are deliberately group-wide and readable by every
// managed app sharing the registry, but the recall event subscription is a
// per-app platform configuration. The authoritative scoping signal is actual
// group membership: an app needs the subscription for an enabled group iff it
// is a member. Membership also recovers legacy sessionless enablement (records
// written before any per-app attribution existed) and never carries stale
// off/on attribution.
//
// When the membership query is inconclusive (rate limit / network / token), fall
// back to app-bound session evidence: the session store is bound to this app, so
// legacy rows missing `larkAppId` are normalized to the current app.

export interface RecallGateSession {
  larkAppId?: string | null;
  chatType?: string | null;
  chatId?: string | null;
}

export interface ResolveRecallInput {
  appId: string;
  /** Chat IDs currently enabled in the shared settings registry. */
  enabledChatIds: readonly string[];
  /** Sessions visible in this app's own session store. */
  sessions: readonly RecallGateSession[];
  /** Whether a session chat currently has group context enabled. */
  isChatEnabled: (chatId: string) => boolean;
  /** Tri-state membership: true/false from Feishu, undefined when unknown. */
  isMember: (chatId: string) => Promise<boolean | undefined>;
}

/** Local, network-free evidence used when membership lookup is inconclusive. */
export function shouldReconcileRecallFromSessions(input: {
  appId: string;
  sessions: readonly RecallGateSession[];
  isChatEnabled: (chatId: string) => boolean;
}): boolean {
  return input.sessions.some(session => {
    if (!session.chatId || session.chatType === 'p2p') return false;
    // An explicit, different app attribution excludes the row; an empty/missing
    // attribution is normalized to this app because the store is app-bound.
    if (session.larkAppId && session.larkAppId !== input.appId) return false;
    return input.isChatEnabled(session.chatId);
  });
}

export async function resolveRecallReconcile(input: ResolveRecallInput): Promise<boolean> {
  if (input.enabledChatIds.length === 0) return false;

  let membershipUnknown = false;
  for (const chatId of input.enabledChatIds) {
    const member = await input.isMember(chatId);
    if (member === true) return true;
    if (member === undefined) membershipUnknown = true;
    // member === false: Feishu explicitly says this app is not in the chat.
  }

  // Every enabled chat was answered definitively (and this app is in none).
  if (!membershipUnknown) return false;

  // Some membership queries were inconclusive; use local app-bound evidence.
  return shouldReconcileRecallFromSessions(input);
}
