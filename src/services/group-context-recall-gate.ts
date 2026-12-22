// Pure decision for whether a bot app should run the best-effort
// `im.message.recalled_v1` subscription reconciliation at startup.
//
// Group-context settings are deliberately group-wide and readable by every
// managed app sharing the registry, but the recall event subscription is a
// per-app platform configuration. A shared enabled chat must therefore not make
// an unrelated app submit a subscription add. Evidence is app-scoped:
//   1. chats this app enabled through the sessionless `/context-sharing` command
//      (attribution persisted on the settings record);
//   2. this app's own session-store rows (the store is app-bound), with legacy
//      rows missing `larkAppId` normalized to the current app.

export interface RecallGateSession {
  larkAppId?: string | null;
  chatType?: string | null;
  chatId?: string | null;
}

export interface ShouldReconcileRecallInput {
  appId: string;
  /** Chat IDs currently enabled in the shared settings registry. */
  enabledChatIds: readonly string[];
  /** Enabled chats this app itself turned on sessionlessly. */
  attributedChatIds: readonly string[];
  /** Sessions visible in this app's own session store. */
  sessions: readonly RecallGateSession[];
  /** Whether a session chat currently has group context enabled. */
  isChatEnabled: (chatId: string) => boolean;
}

export function shouldReconcileRecallForApp(input: ShouldReconcileRecallInput): boolean {
  const enabled = new Set(input.enabledChatIds);

  // Sessionless enablement attributed to this exact app.
  if (input.attributedChatIds.some(chatId => enabled.has(chatId))) return true;

  // Usage evidence from this app's own store. An explicit, different app
  // attribution still excludes the row; an empty/missing attribution is
  // normalized to this app because the store is app-bound.
  return input.sessions.some(session => {
    if (!session.chatId || session.chatType === 'p2p') return false;
    if (session.larkAppId && session.larkAppId !== input.appId) return false;
    return input.isChatEnabled(session.chatId);
  });
}
