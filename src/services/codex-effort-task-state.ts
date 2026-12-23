import { computeInputHash } from '../utils/canonical-input-hash.js';
import type { LarkMessage, Session } from '../types.js';
import type { MessageResource } from '../im/lark/message-parser.js';
import { QODER_REASONING_EFFORTS, type QoderReasoningEffort } from './qoder-model-catalog.js';

export interface EffortTaskConfirmation {
  version: 1;
  messageId: string;
  inputHash: string;
  effort: NonNullable<Session['reasoningEffort']> | QoderReasoningEffort;
  cliId: string;
  nativeId?: string;
  workerGeneration?: number;
  sessionWorkerGeneration?: number;
  /** Diagnostic evidence only; never a submit or creator-identity proof. */
  senderIdentityHash?: string;
  senderFlipAudit?: {
    event: 'sender_identity_changed'; count: number; originalSenderHash: string;
    observedSenderHash: string; observedAt: string; source: 'confirmation' | 'native_event';
  };
  /** Canonical handling completed; capacity-only metadata, never submit proof. */
  terminal?: 'admitted' | 'ignored';
}

/** The durable envelope retains task bytes; this proof binds settings to them. */
export function effortTaskFingerprint(message: LarkMessage, resources: MessageResource[]): string {
  return computeInputHash({ content: message.content, senderId: message.senderId,
    senderUnionId: message.senderUnionId, senderType: message.senderType,
    rootId: message.rootId, parentId: message.parentId, threadId: message.threadId,
    mentions: message.mentions, resources });
}

const DEFAULT_EFFORT_TASK_RE = /^\/effort\s+(low|medium|high|xhigh|max|ultra)(?:\s+([\s\S]*))?$/i;
const QODER_EFFORT_TASK_RE = new RegExp(`^\\/effort\\s+(${QODER_REASONING_EFFORTS.join('|')})(?:\\s+([\\s\\S]*))?$`, 'i');

/** Shared existing grammar; this is receipt reconciliation, not slash admission. */
export function parseEffortTaskCommand(content: string, cliId?: string): { effort: string; task?: string } | undefined {
  const pattern = cliId === 'qodercli' ? QODER_EFFORT_TASK_RE : DEFAULT_EFFORT_TASK_RE;
  const match = pattern.exec(content.trim());
  return match ? { effort: match[1]!.toLowerCase(), task: match[2]?.trim() } : undefined;
}
export function effortTaskSenderFingerprint(message: LarkMessage): string {
  return computeInputHash({ senderId: message.senderId, senderUnionId: message.senderUnionId, senderType: message.senderType });
}
/** Persisted with the existing confirmation/checkpoint. No message content or
 * credentials, no creator authority, and no second execution-capacity counter. */
export function recordEffortTaskSenderFlip(confirmation: EffortTaskConfirmation, message: LarkMessage, nativeAudit?: { original: string; observed: string }): boolean {
  const source = confirmation.senderIdentityHash ? 'confirmation' : 'native_event';
  const original = confirmation.senderIdentityHash ?? nativeAudit?.original;
  const observed = confirmation.senderIdentityHash ? effortTaskSenderFingerprint(message) : nativeAudit?.observed;
  if (!original || !observed || original === observed) return false; // do not invent an old sender for a legacy row
  confirmation.senderFlipAudit = { event: 'sender_identity_changed', count: (confirmation.senderFlipAudit?.count ?? 0) + 1,
    originalSenderHash: original, observedSenderHash: observed, observedAt: new Date().toISOString(), source };
  return true;
}

export function findEffortTaskConfirmation(session: Session, messageId: string): EffortTaskConfirmation | undefined {
  return session.codexEffortTaskConfirmations?.find(item => item.messageId === messageId);
}

/** Pending proofs cannot be evicted: their Inbox message still owns replay. */
export function recordEffortTaskConfirmation(session: Session, input: Omit<EffortTaskConfirmation, 'version'>): void {
  const existing = findEffortTaskConfirmation(session, input.messageId);
  if (existing) {
    if (existing.inputHash !== input.inputHash || existing.effort !== input.effort) {
      throw new Error('Effort task input changed after settings confirmation');
    }
    // Only exact input-hash replay can backfill diagnostic evidence on an old row.
    existing.senderIdentityHash ??= input.senderIdentityHash;
    return;
  }
  const entries = [...(session.codexEffortTaskConfirmations ?? [])];
  if (entries.length >= 64) {
    const completed = entries.findIndex(item => item.terminal || session.durablePrimaryInputCommits?.some(proof => proof.turnId === item.messageId));
    if (completed < 0) throw new Error('Pending effort task confirmation capacity is exhausted');
    entries.splice(completed, 1);
  }
  session.codexEffortTaskConfirmations = [...entries, { ...input, version: 1 }];
}
