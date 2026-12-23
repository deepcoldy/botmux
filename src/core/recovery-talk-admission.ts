/**
 * Synchronous recovery-only bridge to the dispatcher's canonical talk policy.
 * The dispatcher owns and registers the implementation; keeping this adapter
 * dependency-free prevents feed-group services from importing the whole event
 * routing graph (and closing a command-handler/feed-tagger import cycle).
 */
import type { ChatKind } from '../im/lark/event-dispatcher.js';

export type RecoveryTalkAdmission = (
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId?: string,
  memberUnionId?: string,
  chatType?: ChatKind,
) => boolean;

let admission: RecoveryTalkAdmission | undefined;

export function registerRecoveryTalkAdmission(implementation: RecoveryTalkAdmission): void {
  admission = implementation;
}

/** Recovery has no safe fallback of its own: before dispatcher wiring, deny. */
export function recoveryCanTalk(...args: Parameters<RecoveryTalkAdmission>): boolean {
  return admission?.(...args) ?? false;
}
