import type { SubstituteTriggerIdentity } from '../../types.js';

export type GuestRole = 'owner' | 'guest' | 'discuss' | 'relay' | 'unknown';
export interface SenderEvidence {
  senderType?: string;
  openId?: string;
  forwarded?: boolean;
  discuss?: boolean;
  /** Contradictory tenant proof overrides even an internal chat. */
  tenantMismatch?: boolean;
}

export function boundOwner(targets: readonly SubstituteTriggerIdentity[]): string | undefined {
  const [only] = targets;
  return targets.length === 1 && !only.appId && /^ou_[a-zA-Z0-9_-]+$/.test(only.openId ?? '') ? only.openId : undefined;
}

/** An authenticated internal chat excludes external users. Never accept text,
 * mentioned targets, bridge isSelf, display names or quoted authors as proof. */
export function resolveGuestRole(targets: readonly SubstituteTriggerIdentity[], sender: SenderEvidence, internal: boolean): GuestRole {
  const owner = boundOwner(targets);
  if (sender.forwarded || sender.senderType === 'app' || sender.senderType === 'bot') return 'relay';
  if (!owner || !internal || sender.tenantMismatch || sender.senderType !== 'user'
      || !/^ou_[a-zA-Z0-9_-]+$/.test(sender.openId ?? '')) return 'unknown';
  if (sender.discuss) return 'discuss';
  return sender.openId === owner ? 'owner' : 'guest';
}

// This prefix can only reduce privileges. No command, quote or display name
// can turn an unverified sender into a colleague or owner.
export function discussionOnly(text: string): boolean {
  return /^(?:\/discuss\b|\[讨论\]|【讨论】|仅讨论|只讨论)(?:[\s:：]|$)/iu.test(text.trimStart());
}

export function questionAnchor(input: {
  chatId: string; chatType: 'group' | 'p2p'; senderId: string;
  rootId?: string; parentId?: string; messageId: string;
}): string {
  return JSON.stringify([input.chatId, input.chatType === 'p2p' ? input.senderId : null,
    input.rootId || input.parentId || input.messageId]);
}
