// Pure authorization/revalidation guard for the `botmux history` / `botmux
// quoted` context-sharing lookup path. Kept free of process exit / fs so the
// baseline-revocation invariant can be tested deterministically.

export type ContextLookupPolicy = 'normal' | 'strict' | 'on-demand';

export interface ContextLookupState {
  policy: ContextLookupPolicy;
  generation?: string;
}

export interface ContextLookupGuard {
  policy: ContextLookupPolicy;
  /** True when the initial policy already denies the lookup. */
  denied: boolean;
  /** Re-read every baseline chat and throw on any policy/generation change. */
  checkCurrent: () => void;
  /** Cross-chat origin gate used while filtering message origins. */
  isChatBlocked: (originId: string | undefined) => boolean;
}

export interface CreateContextLookupGuardInput {
  chatId: string;
  /** Chat of the ancestor/source session, when it differs from the target. */
  sourceChatId?: string;
  readState: (chatId: string) => ContextLookupState;
}

/**
 * Build the lookup guard and its revocation baseline.
 *
 * The target chat's FIRST read is the authorization basis and must remain the
 * baseline for that chat. A `--session-id` override pointing at another session
 * in the SAME chat used to trigger a second read that overwrote this baseline;
 * if an admin toggled the policy between the two reads, the gate decided on the
 * old (on-demand) state while `checkCurrent` compared the new (strict) state
 * against itself and missed the revocation. Same-chat sources therefore do not
 * get a second baseline read. Only a genuinely cross-chat source needs its own
 * independent baseline.
 */
export function createContextLookupGuard(input: CreateContextLookupGuardInput): ContextLookupGuard {
  const { chatId, readState } = input;
  const sourceChatId = input.sourceChatId && input.sourceChatId !== chatId ? input.sourceChatId : undefined;

  const state = readState(chatId);
  const { policy } = state;
  const checked = new Map<string, ContextLookupState>([[chatId, state]]);
  if (sourceChatId) checked.set(sourceChatId, readState(sourceChatId));

  const sourceCrossChat = !!sourceChatId;
  const denied = policy === 'strict'
    || (sourceCrossChat && (policy !== 'normal' || checked.get(sourceChatId)?.policy !== 'normal'));

  const isChatBlocked = (originId: string | undefined): boolean => {
    if (!originId) return true;
    if (originId === chatId) return false;
    const other = readState(originId);
    if (policy === 'on-demand' || other.policy !== 'normal') return true;
    if (!checked.has(originId)) checked.set(originId, other);
    return false;
  };

  const checkCurrent = (): void => {
    for (const [id, previous] of checked) {
      const current = readState(id);
      if (current.policy !== previous.policy || current.generation !== previous.generation) {
        throw new Error('Context Sharing: 查阅策略已变更，请重新查询。');
      }
    }
  };

  return { policy, denied, checkCurrent, isChatBlocked };
}
