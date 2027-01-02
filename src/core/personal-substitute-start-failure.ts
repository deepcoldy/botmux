/**
 * Personal-substitute questions whose CLI could not be started.
 *
 * A question read from a chat its Bot is not in has nobody there to pick a
 * directory, read an error or send it again, so the owner is told instead.
 */
import { config } from '../config.js';
import { localeForBot, t } from '../i18n/index.js';
import { CAPACITY_WAKE_PREFIX } from '../services/execution-capacity.js';
import * as sessionStore from '../services/session-store.js';
import { discardUnsentInputs, unsentInputJournalFile } from '../services/unsent-input-journal.js';
import type { Session } from '../types.js';
import { logger } from '../utils/logger.js';
import type { PersonalSubstituteUnansweredQuestion } from './personal-substitute-intake-health.js';
import { substituteChatName } from './personal-substitute-reply-plan.js';
import { personalSubstituteReactions } from './personal-substitute-reactions.js';
import type { DaemonSession } from './types.js';
import {
  discardUnstartedTurns, reconcileQueuedActivationOnWorkerDetach, SubstituteCliStoppedError, substituteOutcomeRecorded,
} from './worker-pool.js';
import { isTerminalMissingWorkingDirError, MissingWorkingDirError } from './working-dir-recovery.js';

type Report = (question: PersonalSubstituteUnansweredQuestion) => void;
let report: Report | undefined;

/** The daemon owns the owner alerts; it registers them here. */
export function setSubstituteUnansweredReporter(reporter: Report | undefined): void {
  report = reporter;
}

export function isPersonalSubstituteSession(session: Session): boolean {
  return session.substitutePersonalSession === true || session.substitutePersonalBridge === true;
}

export function reportSubstituteStartFailure(
  larkAppId: string,
  question: Omit<PersonalSubstituteUnansweredQuestion, 'reason'>,
  err: unknown,
): void {
  const locale = localeForBot(larkAppId);
  const error = err instanceof Error ? err.message : String(err);
  const reason = isTerminalMissingWorkingDirError(err)
    ? t('personal_substitute.start_dir_missing', { dir: err instanceof MissingWorkingDirError ? err.path : error }, locale)
    : err instanceof SubstituteCliStoppedError
      ? error.replace(/^⚠️\s*/u, '')
      : t('personal_substitute.start_failed', { error }, locale);
  logger.warn(`[personal-substitute:${larkAppId}] question ${question.messageId} was not started: ${error}`);
  report?.({ ...question, reason });
}

function questionIn(ds: DaemonSession, messageId: string): Omit<PersonalSubstituteUnansweredQuestion, 'reason'> {
  const chatName = substituteChatName(ds.session, messageId);
  return { messageId, ...(chatName ? { chatName } : {}) };
}

/** An automatic continuation is a turn of its own, for the question it continues. */
function askedMessageId(ds: DaemonSession, turnId: string): string {
  return ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy?.personalBridge?.source?.messageId ?? turnId;
}

const MAX_TOLD_TURNS = 64;

/** A CLI that dies before confirming a question is noticed twice: by its exit and
 * by the delivery that never completed, or by the daemon that starts next. The
 * owner hears once per question. */
function firstReport(ds: DaemonSession, messageId: string): boolean {
  const told = ds.session.substituteToldTurnIds ?? [];
  if (messageId.startsWith(CAPACITY_WAKE_PREFIX) || told.includes(messageId)) return false;
  ds.session.substituteToldTurnIds = [...told, messageId].slice(-MAX_TOLD_TURNS);
  try { sessionStore.updateSession(ds.session); }
  catch (error) { logger.warn(`[personal-substitute:${ds.larkAppId}] could not save that ${messageId} was reported: ${String(error)}`); }
  return true;
}

export function reportUnstartedQuestions(ds: DaemonSession, turnIds: readonly string[], err: unknown): void {
  const messageIds = turnIds.map(turnId => askedMessageId(ds, turnId));
  const folded = messageIds.flatMap(messageId => personalSubstituteReactions.foldedTurnIds(ds, messageId))
    .filter(turnId => !personalSubstituteReactions.isAnswered(ds, turnId));
  for (const messageId of [...messageIds, ...folded]) {
    if (!firstReport(ds, messageId)) continue;
    reportSubstituteStartFailure(ds.larkAppId, questionIn(ds, messageId), err);
    personalSubstituteReactions.end(ds.larkAppId, ds.chatId, messageId);
  }
}

/** A question its CLI was given and did not answer. It may have acted on it, so
 * it is not sent again. `failure` is what the CLI sent in place of an answer. */
export function reportUndeliveredQuestion(ds: DaemonSession, turnId: string, failure?: string): void {
  const messageId = askedMessageId(ds, turnId);
  if (personalSubstituteReactions.isAnswered(ds, messageId, failure === undefined)
    || (failure === undefined && substituteOutcomeRecorded(ds, messageId)) || !firstReport(ds, messageId)) return;
  report?.({
    ...questionIn(ds, messageId),
    reason: failure?.trim() || t('personal_substitute.question_unconfirmed', undefined, localeForBot(ds.larkAppId)),
  });
  personalSubstituteReactions.end(ds.larkAppId, ds.chatId, messageId);
  for (const folded of personalSubstituteReactions.foldedTurnIds(ds, messageId)) reportUndeliveredQuestion(ds, folded, failure);
}

/** What its CLI was answering when it went away together with the last daemon. */
export function reportQuestionsLostOnRestart(ds: DaemonSession): void {
  const turn = ds.session.ordinaryTurnRecovery;
  if (!ds.session.substitutePersonalBridge || turn?.status !== 'running') return;
  for (const turnId of [turn.logicalTurnId, ...turn.queuedLogicalTurnIds ?? []]) reportUndeliveredQuestion(ds, turnId);
}

/** Questions parked in the session, or saved by its last worker for the next
 * one, were already settled with their source, which will not deliver them
 * again. Drop them, hand them to the owner together with `failedTurnIds`, and
 * let the next question start the CLI. */
export function giveUpUnstartedQuestions(ds: DaemonSession, err: unknown, failedTurnIds: readonly string[] = []): void {
  const saved = discardUnsentInputs(unsentInputJournalFile(config.session.dataDir, ds.session.sessionId), error => {
    // substituteToldTurnIds below is the durable replay fence; a leftover file
    // must not turn a physical cleanup error into an unhandled rejection.
    logger.warn(`[personal-substitute:${ds.larkAppId}] could not delete abandoned unsent input: ${String(error)}`);
  }).filter(turnId => !personalSubstituteReactions.isAnswered(ds, turnId) && !substituteOutcomeRecorded(ds, turnId));
  reportUnstartedQuestions(ds, discardUnstartedTurns(ds, [...failedTurnIds, ...saved]), err);
  reconcileQueuedActivationOnWorkerDetach(ds);
}
