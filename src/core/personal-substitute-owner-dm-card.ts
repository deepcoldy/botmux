import type {
  PersonalSubstituteOwnerDmCardContext,
  SubstituteTrigger,
} from '../types.js';
import { isUsableOpenId } from '../utils/open-id.js';
import type { DaemonSession } from './types.js';
import {
  personalSubstituteNativeP2pOwner,
  personalSubstituteOwnerDmStreamingCardEnabled,
} from './personal-substitute-config.js';
import { resolveEffectiveSubstituteMode } from './personal-substitute-runtime.js';
import { isPersonalSubstituteTurn } from './reply-target.js';

/** Untrusted callback marker. Authorization never trusts this bit on its own. */
export const PERSONAL_SUBSTITUTE_OWNER_DM_ACTION_MARKER = 'personal_substitute_owner_dm';

function cleanDisplayText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, maxLength).join('');
}

/** Keep only bounded, display-only source facts. The prompt itself remains on
 * the ordinary worker-input path; this is its first-line card summary. */
export function freezePersonalSubstituteOwnerDmCardContext(
  trigger: SubstituteTrigger,
): PersonalSubstituteOwnerDmCardContext | undefined {
  const evidence = trigger.personalEvidence;
  if (trigger.personalSubstitute !== true || !evidence) return undefined;
  const firstLine = (trigger.promptText ?? evidence.gateText).trim().split(/\r?\n/u, 1)[0];
  return {
    chatType: evidence.chatType,
    ...(cleanDisplayText(evidence.bridge?.chatName, 80)
      ? { chatName: cleanDisplayText(evidence.bridge?.chatName, 80) } : {}),
    ...(cleanDisplayText(evidence.sender.name, 80)
      ? { senderName: cleanDisplayText(evidence.sender.name, 80) } : {}),
    ...(cleanDisplayText(firstLine, 120)
      ? { questionSummary: cleanDisplayText(firstLine, 120) } : {}),
  };
}

export interface PersonalSubstituteOwnerDmTarget {
  openId: string;
  context: PersonalSubstituteOwnerDmCardContext;
}

/** Frozen identity and display context for an already-admitted turn. This does
 * NOT authorize a new card or a new recipient; it only proves what an existing
 * owner-DM card was originally created from. */
export function personalSubstituteOwnerDmFrozenCard(
  ds: DaemonSession,
  turnId = ds.currentTurnId,
): PersonalSubstituteOwnerDmTarget | undefined {
  if (!turnId) return undefined;
  const entry = ds.session.replyTargets?.[turnId];
  const policy = entry?.substituteOwnerPolicy;
  if (policy?.personal !== true) return undefined;
  const openId = policy.personalOwner?.openId;
  if (!isUsableOpenId(openId)) return undefined;
  const frozen = policy.ownerDmCard;
  const chatType = frozen?.chatType ?? policy.personalBridge?.source?.chatType ?? ds.chatType;
  const chatName = frozen?.chatName
    ?? (chatType === 'group' ? cleanDisplayText(ds.session.chatDisplayName, 80) : undefined);
  return {
    openId,
    context: {
      chatType,
      ...(chatName ? { chatName } : {}),
      ...(frozen?.senderName ? { senderName: frozen.senderName } : {}),
      ...(frozen?.questionSummary ? { questionSummary: frozen.questionSummary } : {}),
    },
  };
}

/** Recipient of a one-off failure message about this exact turn: its frozen
 * owner, only while still the single configured one. Independent of the live-card
 * toggle, because a lost answer must be reported even to an owner without cards. */
export function personalSubstituteOwnerNoticeRecipient(
  ds: DaemonSession,
  turnId: string,
): PersonalSubstituteOwnerDmTarget | undefined {
  const frozen = personalSubstituteOwnerDmFrozenCard(ds, turnId);
  const mode = frozen && resolveEffectiveSubstituteMode(ds.larkAppId);
  if (!mode || mode.personalSubstitute?.targetBotAppId !== ds.larkAppId) return undefined;
  return personalSubstituteNativeP2pOwner({ targets: mode.targets })?.openId === frozen.openId ? frozen : undefined;
}

/** Exact durable proof that an already-published card still occupies an owner DM.
 * A current proof survives until a matching per-turn publication records withdrawal;
 * after replacement, the retained per-turn proof still protects late settlement. */
function hasRetainedPersonalSubstituteOwnerDmCard(ds: DaemonSession, turnId: string | undefined): boolean {
  if (!turnId) return false;
  const publication = ds.session.replyTargets?.[turnId]?.ownerDmCardPublication;
  const current = ds.session.ownerDmStreamCard;
  if (current?.turnId === turnId) {
    return !(publication?.messageId === current.messageId && publication.withdrawn === true);
  }
  return publication !== undefined && publication.withdrawn !== true;
}

/** Whether this exact personal turn must keep its live card in the owner DM.
 * This is a routing requirement, independent of the feature toggle and of
 * whether an owner can currently be resolved. A new Bot-WS group turn has no
 * per-turn bridge/native-group evidence and instead uses the ordinary
 * source-group card, unless an exact existing publication proves that its live
 * card was already emitted to the owner DM before an upgrade.
 * Missing exact policy on a dedicated personal session stays owner-DM-only:
 * without that evidence there is no safe source-chat fallback. */
export function personalSubstituteOwnerDmRequired(
  ds: DaemonSession,
  turnId = ds.currentTurnId,
): boolean {
  if (!isPersonalSubstituteTurn(ds, turnId)) return false;
  const policy = turnId ? ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy : undefined;
  if (policy?.personal !== true) return true;
  if (hasRetainedPersonalSubstituteOwnerDmCard(ds, turnId)) return true;
  const chatType = policy.ownerDmCard?.chatType ?? policy.personalBridge?.source?.chatType ?? ds.chatType;
  return policy.personalBridge !== undefined
    || chatType === 'p2p'
    // A native-group marker is session-scoped and can outlive Bot membership.
    // Frozen per-turn context proves a newer no-bridge Bot-WS group turn; only
    // legacy records without that evidence need the session-marker fallback.
    || (policy.ownerDmCard === undefined && ds.session.nativeGroupSubstitute === true);
}

/** Resolve the only permitted live-card recipient for this exact turn.
 *
 * The per-turn owner must match the current personal policy's single, fully
 * app-scoped human identity. Missing, partially identified, or multiple owners
 * are all ambiguous and therefore produce no card. There is deliberately no
 * fallback to the source chat or to the Bot's broader operator/audience list. */
export function personalSubstituteOwnerDmTarget(
  ds: DaemonSession,
  turnId = ds.currentTurnId,
): PersonalSubstituteOwnerDmTarget | undefined {
  if (!personalSubstituteOwnerDmRequired(ds, turnId)) return undefined;
  const frozen = personalSubstituteOwnerDmFrozenCard(ds, turnId);
  if (!frozen) return undefined;
  const mode = resolveEffectiveSubstituteMode(ds.larkAppId);
  const config = mode?.personalSubstitute;
  if (!config || config.targetBotAppId !== ds.larkAppId
    || !personalSubstituteOwnerDmStreamingCardEnabled(config)) return undefined;
  const owner = personalSubstituteNativeP2pOwner({ targets: mode.targets });
  return owner?.openId === frozen.openId ? frozen : undefined;
}

/** Resolve the turn recorded for the CURRENT owner-DM card publication.
 *
 * This is only a fallback for runtime fields that are absent on an opening or
 * restored session. A retained publication for a replaced card, or one whose
 * persisted nonce disagrees with the live card, proves nothing about the
 * current card and must never lend it a turn. Legacy records without a nonce
 * retain exact-message matching. */
export function currentPersonalSubstituteOwnerDmTurnId(ds: DaemonSession): string | undefined {
  const publication = ds.session.ownerDmStreamCard;
  if (!publication || publication.messageId !== ds.streamCardId) return undefined;
  if (publication.nonce !== undefined && publication.nonce !== ds.streamCardNonce) return undefined;
  return publication.turnId;
}

/** The durable proof names the current owner-DM message, but its nonce cannot
 * authenticate the runtime card. Such a card must stay untouched: rendering it
 * as an ordinary session would expose bearer links and non-owner controls. */
export function personalSubstituteOwnerDmCardIdentityConflict(ds: DaemonSession): boolean {
  const publication = ds.session.ownerDmStreamCard;
  if (!publication || publication.messageId !== ds.streamCardId) return false;
  return publication.nonce !== undefined && publication.nonce !== ds.streamCardNonce;
}

/** Owner-DM cards are private control surfaces, not merely private renders.
 * Re-prove the verified callback operator, current card identity and exact
 * session/nonce before ANY action (including non-sensitive display actions). */
export function authorizePersonalSubstituteOwnerDmCardAction(
  ds: DaemonSession | undefined,
  input: {
    operatorOpenId?: string;
    cardMessageId?: string;
    sessionId?: string;
    cardNonce?: string;
  },
): boolean {
  if (!ds || ds.session.status !== 'active' || !input.operatorOpenId
    || !input.cardMessageId || !input.sessionId || !input.cardNonce) return false;
  if (personalSubstituteOwnerDmCardIdentityConflict(ds)) return false;
  if (ds.streamCardId !== input.cardMessageId
    || ds.streamCardNonce !== input.cardNonce
    || ds.session.sessionId !== input.sessionId) return false;
  const turnId = ds.streamCardDisplayTarget?.turnId ?? ds.currentTurnId
    ?? currentPersonalSubstituteOwnerDmTurnId(ds);
  return personalSubstituteOwnerDmTarget(ds, turnId)?.openId === input.operatorOpenId;
}
