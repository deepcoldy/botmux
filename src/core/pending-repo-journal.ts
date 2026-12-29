import type { DaemonSession } from './types.js';
import type { PendingRepoSetup, Session } from '../types.js';
import { readGlobalConfig } from '../global-config.js';
import { getBot } from '../bot-registry.js';
import { resolveEffectiveLinkRefMode } from '../services/link-ref-config.js';
import * as sessionStore from '../services/session-store.js';
import { cloneSanitizedAttachmentRefusals } from '../im/lark/lark-errors.js';
import { nativeP2pAdmissionWrite } from './personal-substitute-native-p2p-admission.js';

/** Display-only cancelled preparation-card turnId carried across restart.
 *  Verified against `cancelledActivationTurnIds` so display metadata can never
 *  target an active or uncancelled turn, and never used for execution/auth. */
export function persistedCancelledCardTurnId(
  session: Pick<Session, 'pendingRepoSetup' | 'cancelledActivationTurnIds'>,
): string | undefined {
  const candidate = session.pendingRepoSetup?.cancelledCardTurnId;
  if (!candidate) return undefined;
  return (session.cancelledActivationTurnIds ?? []).includes(candidate) ? candidate : undefined;
}

export function recordCancelledPreparationTurn(session: Session, turnId: string | undefined): void {
  if (!turnId) return;
  session.cancelledPreparationTurnIds = [
    ...new Set([...(session.cancelledPreparationTurnIds ?? []), turnId]),
  ].slice(-16);
}

export function stagePendingRepoSetup(
  ds: DaemonSession,
  args: Pick<PendingRepoSetup, 'mode'> & Partial<Pick<
    PendingRepoSetup,
    'baseDir' | 'turnId' | 'force' | 'worktreePath' | 'branch' | 'reuseExisting' | 'targetSubdir' | 'linkRefMode' | 'requiresConfirmation'
  >>,
): void {
  const effectiveLinkRefMode = args.linkRefMode
    ?? ds.pendingLinkRefMode
    ?? ds.session.pendingRepoSetup?.linkRefMode
    ?? (() => {
      try {
        return resolveEffectiveLinkRefMode({
          env: process.env,
          bot: getBot(ds.larkAppId).config.linkRefs,
          global: readGlobalConfig().linkRefs,
        });
      } catch {
        return 'disabled' as const;
      }
    })();
  const legacyCardTurnId = persistedCancelledCardTurnId(ds.session);
  const prior = {
    queued: ds.session.queued,
    queuedPrompt: ds.session.queuedPrompt,
    queuedCodexAppText: ds.session.queuedCodexAppText,
    queuedCodexAppMessageContext: ds.session.queuedCodexAppMessageContext,
    queuedAttachmentRefusals: ds.session.queuedAttachmentRefusals,
    pendingRepoSetup: ds.session.pendingRepoSetup,
    cancelledPreparationTurnIds: ds.session.cancelledPreparationTurnIds
      ? [...ds.session.cancelledPreparationTurnIds]
      : undefined,
    pendingLinkRefMode: ds.pendingLinkRefMode,
  };
  const sanitizedAttachmentRefusals = cloneSanitizedAttachmentRefusals(ds.pendingAttachmentRefusals);
  const setup: PendingRepoSetup = {
    mode: args.mode,
    ...(args.mode === 'picker' && (args.requiresConfirmation || prior.pendingRepoSetup?.requiresConfirmation) ? {
      requiresConfirmation: true,
      repoCardMessageId: prior.pendingRepoSetup?.repoCardMessageId,
      preparedWorktree: prior.pendingRepoSetup?.preparedWorktree,
    } : {}),
    linkRefMode: effectiveLinkRefMode,
    prompt: ds.pendingPrompt ?? '',
    ...(ds.pendingRawInput ? { rawInput: ds.pendingRawInput } : {}),
    ...(args.turnId ? { turnId: args.turnId } : {}),
    ...(args.baseDir ? { baseDir: args.baseDir } : {}),
    ...(args.force !== undefined ? { force: args.force } : {}),
    ...(args.worktreePath ? { worktreePath: args.worktreePath } : {}),
    ...(args.branch ? { branch: args.branch } : {}),
    ...(args.reuseExisting !== undefined ? { reuseExisting: args.reuseExisting } : {}),
    ...(args.targetSubdir ? { targetSubdir: args.targetSubdir } : {}),
    ...(ds.pendingAcceptedInput ? { acceptedInput: structuredClone(ds.pendingAcceptedInput) } : {}),
    ...(ds.pendingCodexAppText !== undefined ? { codexAppText: ds.pendingCodexAppText } : {}),
    ...(ds.pendingCodexAppApplicationContext
      ? { codexAppApplicationContext: ds.pendingCodexAppApplicationContext }
      : {}),
    ...(ds.pendingCodexAppMessageContext
      ? { codexAppMessageContext: ds.pendingCodexAppMessageContext }
      : {}),
    ...(ds.pendingAttachments?.length
      ? { attachments: ds.pendingAttachments.map(attachment => ({ ...attachment })) }
      : {}),
    ...(sanitizedAttachmentRefusals ? { attachmentRefusals: sanitizedAttachmentRefusals } : {}),
    ...(ds.pendingInlineMention ? { inlineMention: true as const } : {}),
    ...(ds.pendingMentions?.length
      ? { mentions: ds.pendingMentions.map(mention => ({ ...mention })) }
      : {}),
    ...(ds.pendingSubstituteTrigger
      ? { substituteTrigger: structuredClone(ds.pendingSubstituteTrigger) }
      : {}),
    ...(ds.pendingCodexAppSubstituteKey
      ? { codexAppSubstituteKey: ds.pendingCodexAppSubstituteKey }
      : {}),
    ...(ds.pendingSender ? { sender: { ...ds.pendingSender } } : {}),
  };
  ds.session.queued = true;
  ds.session.queuedPrompt = setup.prompt;
  ds.session.queuedCodexAppText = setup.codexAppText;
  ds.session.queuedCodexAppMessageContext = setup.codexAppMessageContext;
  ds.session.queuedAttachmentRefusals = cloneSanitizedAttachmentRefusals(setup.attachmentRefusals);
  ds.session.pendingRepoSetup = setup;
  ds.pendingLinkRefMode = setup.linkRefMode;
  // Replacing the setup must not orphan an older cancelled display card. Move
  // its verified nested key into the independent journal in the same write.
  recordCancelledPreparationTurn(ds.session, legacyCardTurnId);
  try {
    const nativeAdmission = nativeP2pAdmissionWrite(ds.session, setup.turnId);
    // Bun's mock matcher distinguishes an omitted option from an explicit
    // undefined second argument; ordinary sessions retain the legacy call shape.
    if (nativeAdmission) sessionStore.updateSession(ds.session, nativeAdmission);
    else sessionStore.updateSession(ds.session);
  } catch (err) {
    ds.session.queued = prior.queued;
    ds.session.queuedPrompt = prior.queuedPrompt;
    ds.session.queuedCodexAppText = prior.queuedCodexAppText;
    ds.session.queuedCodexAppMessageContext = prior.queuedCodexAppMessageContext;
    ds.session.queuedAttachmentRefusals = prior.queuedAttachmentRefusals;
    ds.session.pendingRepoSetup = prior.pendingRepoSetup;
    ds.session.cancelledPreparationTurnIds = prior.cancelledPreparationTurnIds;
    ds.pendingLinkRefMode = prior.pendingLinkRefMode;
    throw err;
  }
}

export function persistPendingRepoCardMessageId(ds: DaemonSession, messageId: string): void {
  const setup = ds.session.pendingRepoSetup;
  if (!setup) return;
  const prior = setup.repoCardMessageId;
  setup.repoCardMessageId = messageId;
  try {
    sessionStore.updateSession(ds.session);
  } catch (err) {
    setup.repoCardMessageId = prior;
    throw err;
  }
}

export function retainQueuedActivationRawInput(session: Session, rawInput: string, rawTurnId?: string): void {
  session.queuedActivationRawInput = rawInput;
  session.queuedActivationRawTurnId = rawTurnId;
}

export function restoreQueuedActivationRawInput(ds: DaemonSession): void {
  const raw = ds.session.queuedActivationRawInput;
  if (raw === undefined) return;
  ds.pendingRawInput = raw;
  ds.pendingRawInputEnqueuedAt = undefined;
  ds.pendingRawTurnId = ds.session.queuedActivationRawTurnId ?? ds.session.queuedActivationTurnId;
}

function restoredEmptyBareCodexOpening(setup: PendingRepoSetup): boolean {
  return setup.mode === 'picker' && setup.requiresConfirmation === true
    && setup.codexAppText === '' && !setup.prompt.trim() && !setup.rawInput
    && !setup.acceptedInput && (setup.attachments?.length ?? 0) === 0
    && (setup.attachmentRefusals?.length ?? 0) === 0
    && !setup.codexAppApplicationContext && !setup.codexAppMessageContext
    && !setup.substituteTrigger;
}

/** True when a promoted queued activation head still requires topic-start
 *  confirmation (repository/model selection) before any worker may start —
 *  for example after a crash between tail promotion and launch-selection
 *  commit, or after a rejected/throwing topic-start fork rolled back
 *  workingDir/modelPin and kept the confirmation card retryable. */
export function isPromotedActivationAwaitingTopicStartConfirmation(
  session: Pick<
    Session,
    | 'queuedActivationPending'
    | 'queuedActivationInput'
    | 'queuedActivationTurnId'
    | 'cancelledActivationTurnIds'
    | 'pendingRepoSetup'
  >,
): boolean {
  if (session.queuedActivationPending !== true || !session.queuedActivationInput) return false;
  if (session.queuedActivationTurnId
    && (session.cancelledActivationTurnIds ?? []).includes(session.queuedActivationTurnId)) {
    return false;
  }
  return session.pendingRepoSetup?.requiresConfirmation === true;
}

export function restorePendingRepoRuntime(ds: DaemonSession): boolean {
  const setup = ds.session.pendingRepoSetup;
  if (!setup) return false;
  if (ds.session.queuedActivationPending) {
    if (!isPromotedActivationAwaitingTopicStartConfirmation(ds.session)) return false;
    // The promoted opening already lives in queuedActivationInput; restore
    // only the confirmation-form gate and card identity so restart never
    // resurrects cancelled opening buffers or auto-starts without confirmation.
    ds.pendingRepo = true;
    ds.pendingPrompt = undefined;
    ds.pendingPromptEnqueuedAt = undefined;
    ds.pendingRawInput = undefined;
    ds.pendingRawInputEnqueuedAt = undefined;
    ds.pendingRawTurnId = undefined;
    ds.pendingTurnId = undefined;
    ds.pendingFollowUpInput = undefined;
    ds.pendingFollowUps = undefined;
    ds.pendingCodexAppText = undefined;
    ds.pendingCodexAppApplicationContext = undefined;
    ds.pendingCodexAppMessageContext = undefined;
    ds.pendingAcceptedInput = undefined;
    ds.pendingAttachments = undefined;
    ds.pendingAttachmentRefusals = undefined;
    ds.pendingChatContext = undefined;
    ds.pendingGroupJoinContext = undefined;
    ds.pendingLinkRefMode = setup.linkRefMode;
    ds.repoCardMessageId = setup.repoCardMessageId;
    ds.initialStartPending = false;
    return true;
  }
  ds.pendingRepo = true;
  ds.pendingPrompt = setup.prompt;
  ds.pendingPromptEnqueuedAt = undefined;
  ds.pendingRawInput = setup.rawInput;
  ds.pendingRawInputEnqueuedAt = undefined;
  ds.pendingCodexAppText = restoredEmptyBareCodexOpening(setup) ? undefined : setup.codexAppText;
  ds.pendingAcceptedInput = setup.acceptedInput ? structuredClone(setup.acceptedInput) : undefined;
  if (ds.pendingAcceptedInput) ds.pendingTrustedCaller = ds.pendingAcceptedInput.trustedCaller;
  ds.pendingCodexAppApplicationContext = setup.codexAppApplicationContext;
  ds.pendingCodexAppMessageContext = setup.codexAppMessageContext;
  ds.pendingAttachments = setup.attachments?.map(attachment => ({ ...attachment }));
  ds.pendingAttachmentRefusals = cloneSanitizedAttachmentRefusals(setup.attachmentRefusals);
  ds.pendingInlineMention = setup.inlineMention;
  ds.pendingMentions = setup.mentions?.map(mention => ({ ...mention }));
  ds.pendingSubstituteTrigger = setup.substituteTrigger
    ? structuredClone(setup.substituteTrigger)
    : undefined;
  ds.pendingCodexAppSubstituteKey = setup.codexAppSubstituteKey;
  ds.pendingSender = setup.sender ? { ...setup.sender } : undefined;
  ds.pendingLinkRefMode = setup.linkRefMode;
  ds.repoCardMessageId = setup.repoCardMessageId;
  ds.initialStartPending = false;
  return true;
}
