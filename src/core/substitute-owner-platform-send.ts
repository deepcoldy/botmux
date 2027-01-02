import type { OutputProviderPayload, OutputProviderRequestIdentity, PersonalDeliveryPhase } from '../services/output-delivery-journal.js';
import { personalFinalFormat, samePersonalTarget } from './personal-substitute-reply-plan.js';
import type { BotConfig } from '../bot-registry.js';
import type { FrozenSessionReplyTarget, SubstituteOwnerTurnPolicy } from '../types.js';
import {
  ownerPlatformMessageUuid,
  sendOwnerTextViaPlatform,
  type OwnerPlatformSendDeps,
  type OwnerPlatformSendOutcome,
} from './owner-platform-send.js';

export interface SubstituteOwnerPlatformSendInput {
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'larkTransport'>;
  ownerPolicy: SubstituteOwnerTurnPolicy;
  phase?: PersonalDeliveryPhase;
  sessionId: string;
  chatId: string;
  target: FrozenSessionReplyTarget;
  /** Raw body; the shared platform sender applies the signature exactly once. */
  text: string;
  ownerSendSignature?: string;
  attachments?: readonly unknown[];
  clientRequestId: string;
  signal?: AbortSignal;
  /** Hard Lark POST budget; injectable for timeout regression tests. */
  timeoutMs?: number;
  /** Revalidate turn/config authority before asking for a credential. */
  beforeGrant(): void;
  /** The journal's exact external-effect boundary, called after the grant. */
  beforeSend(identity: OutputProviderRequestIdentity, payload: OutputProviderPayload): void;
  /** Body of an earlier request of this answer, repeated byte for byte. */
  firstPayload?: OutputProviderPayload;
}

export type SubstituteOwnerPlatformSendDeps = OwnerPlatformSendDeps;
export type SubstituteOwnerPlatformSendOutcome = OwnerPlatformSendOutcome;

function ownerChatAliases(chatId: string, bridge: SubstituteOwnerTurnPolicy['personalBridge']): string[] {
  return [...new Set([chatId, bridge?.providerChatId, bridge?.openChatId]
    .filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

/** Backwards-compatible name for the shared deterministic provider uuid. */
export function substituteOwnerPlatformUuid(clientRequestId: string): string {
  return ownerPlatformMessageUuid(clientRequestId);
}

/** Personal Substitute keeps its frozen turn/reply policy; the actual grant,
 * uuid construction and OpenAPI transport live in owner-platform-send.ts so
 * Steward and Substitute cannot drift into separate send implementations. */
export async function sendSubstituteOwnerPlatform(
  input: SubstituteOwnerPlatformSendInput,
  overrides: Partial<SubstituteOwnerPlatformSendDeps> = {},
): Promise<SubstituteOwnerPlatformSendOutcome> {
  const bridge = input.ownerPolicy.personalBridge;
  const source = bridge?.source;
  if (source) {
    const target = input.target;
    const anchorMessageIds = [source.messageId, source.rootMessageId, source.parentMessageId]
      .filter((id): id is string => !!id);
    const validSourceMessageId = target.mode === 'plain'
      ? /^(?:om_[\w-]+|[1-9]\d{0,31})$/.test(source.messageId)
      : /^om_[\w-]+$/.test(source.messageId);
    const sameMessage = target.mode === 'plain'
      ? target.chatId === input.chatId && source.chatType === 'p2p'
      : /^om_[\w-]+$/.test(target.rootMessageId) && anchorMessageIds.includes(target.rootMessageId);
    if ((source.replyTarget && !samePersonalTarget(target, source.replyTarget))
        || (source.chatId && source.chatId !== input.chatId) || !sameMessage || !validSourceMessageId || !/^oc_[\w-]+$/.test(input.chatId)
        || input.chatId !== (bridge.openChatId ?? bridge.providerChatId)) {
      return { ok: false, code: 'reply_target_mismatch', providerAttempted: false };
    }
  }
  return sendOwnerTextViaPlatform({
    bot: input.bot,
    owner: input.ownerPolicy.personalOwner,
    sessionId: input.sessionId,
    target: {
      chatId: input.chatId,
      ...(input.target.mode !== 'plain' ? { replyToMessageId: input.target.rootMessageId ?? null } : {}),
      ...(input.target.mode === 'thread' ? { replyInThread: true } : {}),
    },
    text: input.text,
    ...(input.ownerSendSignature !== undefined ? { ownerSendSignature: input.ownerSendSignature } : {}),
    personalPost: input.ownerPolicy.personal
      ? { chatIds: ownerChatAliases(input.chatId, bridge),
          journaled: !!source,
          senderOpenId: source?.senderOpenId,
          ...(source?.nativeP2p === true ? { nativeP2p: true as const } : {}),
          ...(source?.nativeGroup === true ? { nativeGroup: true as const } : {}),
          replyFormat: input.phase !== 'draft' ? personalFinalFormat(input.ownerPolicy) : undefined }
      : undefined,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    clientRequestId: input.clientRequestId,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    beforeGrant: input.beforeGrant,
    beforeSend: input.beforeSend,
    ...(input.firstPayload ? { firstPayload: input.firstPayload } : {}),
  }, overrides);
}
