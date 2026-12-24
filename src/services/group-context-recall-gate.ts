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
// For each enabled chat the tri-state membership answer is handled per chat:
//   - true      -> reconcile, provided the chat is still enabled after the await;
//   - false     -> this app is explicitly not in the chat; any stale session for
//                  that chat must NOT count (mixed tri-state leak guard);
//   - undefined -> membership unknown (rate limit/network/permission); count
//                  only app-bound local evidence FOR THAT SAME CHAT, normalizing
//                  legacy rows missing `larkAppId` to this app.
//
// The enabled state is re-read after each asynchronous membership query so a
// toggle (e.g. admin `off` during the query) cancels a stale decision.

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
  /** Current enabled state for a chat (read after async awaits). */
  isChatEnabled: (chatId: string) => boolean;
  /** Tri-state membership: true/false from Feishu, undefined when unknown. */
  isMember: (chatId: string) => Promise<boolean | undefined>;
}

function hasLocalEvidenceForChat(input: {
  appId: string;
  chatId: string;
  sessions: readonly RecallGateSession[];
}): boolean {
  return input.sessions.some(session => {
    if (session.chatId !== input.chatId || session.chatType === 'p2p') return false;
    // An explicit, different app attribution excludes the row; an empty/missing
    // attribution is normalized to this app because the store is app-bound.
    if (session.larkAppId && session.larkAppId !== input.appId) return false;
    return true;
  });
}

export async function resolveRecallReconcile(input: ResolveRecallInput): Promise<boolean> {
  if (input.enabledChatIds.length === 0) return false;

  for (const chatId of input.enabledChatIds) {
    const member = await input.isMember(chatId);
    // Re-read after the await: a concurrent off/on must invalidate the snapshot.
    if (!input.isChatEnabled(chatId)) continue;

    if (member === true) return true;

    if (member === undefined
      && hasLocalEvidenceForChat({ appId: input.appId, chatId, sessions: input.sessions })) {
      return true;
    }
    // member === false: explicit non-membership; ignore stale sessions.
  }

  return false;
}
