/**
 * How the turn that is executing right now came to exist, as the daemon
 * itself recorded it. Consumed by `botmux execution current --json` so an
 * external shim can tell "a person asked" from "a scheduled task fired"
 * without parsing turn-id prefixes.
 *
 * Every input is daemon state: the attested live turn id (worker private IPC,
 * daemon-minted), the session's per-turn registries and recovery markers, and
 * the trigger registry below. Nothing comes from the requesting process, its
 * environment or files it can write.
 */
import type { DaemonSession } from './types.js';
import { REPORT_RELAY_CONNECTOR_ID, TRIGGER_SOURCE_TYPES, type TriggerRequest, type TriggerSourceType } from '../services/trigger-types.js';
import { parseScheduledTurnId } from './scheduled-turn-provenance.js';
import { registryEntryProvesHumanSender, registryTurnMayAuthenticateHuman } from './reply-target.js';
import { isDutyOwnerTurn, isDutyTurn } from '../utils/duty-turn.js';
import { isWebhookCredentialTurn } from './workflow-event-turn.js';

export const TURN_ORIGINS = ['im', 'dispatch', 'schedule', 'trigger', 'recovery', 'unknown'] as const;
export type TurnOrigin = typeof TURN_ORIGINS[number];

/** The daemon-side origin table is the SAME runtime constant the trigger
 *  validator admits requests with (services/trigger-types), not a second
 *  hand-written list: a connector kind accepted at the edge can always be
 *  represented here. The CLI bundle keeps its own literal (it must not import
 *  daemon modules); the K4 consistency test pins the two lists together. */
export const TRIGGER_SOURCES = TRIGGER_SOURCE_TYPES;
// Compile-time guard for the statement above: if TRIGGER_SOURCES ever becomes
// a separate hand-written list and misses a TriggerSourceType, tsc fails here
// (TS2322). No type annotation on TRIGGER_SOURCES — widening it to
// `readonly TriggerSourceType[]` would defeat this check. Exported so the
// guard binding is not flagged as unused.
export const _triggerSourcesExhaustive:
  Exclude<TriggerSourceType, typeof TRIGGER_SOURCES[number]> extends never ? true : never = true;

export interface TurnOriginFacts {
  origin: TurnOrigin;
  /** Only with origin `schedule`: the task this turn was fired for. */
  scheduleTaskId?: string;
  /** Only with origin `trigger`: the connector kind that submitted it. */
  triggerSource?: TriggerSourceType;
}

// Trigger turns carry no human sender and no per-turn session record, so the
// admission path registers them here when it mints the id. In memory only:
// after a daemon restart the live execution proof is re-established from
// scratch and a turn the registry no longer knows reads as `unknown`.
const TRIGGER_TURN_LIMIT = 4096;
const triggerTurns = new Map<string, TriggerSourceType>();

export function rememberTriggerTurn(turnId: string, source: TriggerSourceType): void {
  if (!turnId) return;
  triggerTurns.delete(turnId);
  triggerTurns.set(turnId, source);
  while (triggerTurns.size > TRIGGER_TURN_LIMIT) {
    const oldest = triggerTurns.keys().next().value;
    if (oldest === undefined) break;
    triggerTurns.delete(oldest);
  }
}

/**
 * Trigger turns that a caller outside the daemon submitted through its public
 * trigger entry: a script, a webhook connector, the platform or the Dashboard.
 * The daemon and other bot daemons mint relays with the same machinery
 * (`botmux report`, meeting transcripts, ask continuations, project-import
 * notices, listener previews); those carry other people's content and are never
 * recorded here. Only a turn recorded here may run as the bot owner when nobody
 * started it (core/lark-user-owner-fallback). In memory only, like the table
 * above: after a daemon restart the turn no longer qualifies (fail closed).
 */
const externalTriggerTurns = new Set<string>();

export function rememberExternalTriggerTurn(turnId: string): void {
  if (!turnId) return;
  externalTriggerTurns.delete(turnId);
  externalTriggerTurns.add(turnId);
  while (externalTriggerTurns.size > TRIGGER_TURN_LIMIT) {
    const oldest = externalTriggerTurns.values().next().value;
    if (oldest === undefined) break;
    externalTriggerTurns.delete(oldest);
  }
}

export function isExternalTriggerTurn(turnId: string): boolean {
  return externalTriggerTurns.has(turnId);
}

/** Whether a request arriving at the public trigger entry was submitted from
 *  outside: relays other daemons send to the same entry are not. */
export function isExternallySubmittedTriggerSource(source: { type: string; connectorId?: string }): boolean {
  return source.type !== 'vc_meeting' && source.type !== 'headless' && source.type !== 'workflow'
    && source.connectorId !== REPORT_RELAY_CONNECTOR_ID;
}

/** The daemon's own Ask continuation (`core/explicit-ask-continuation`), never a
 *  person: it is the one connector that may still reach the unified reply card,
 *  and only when the host attests a verified answerer (see below). */
export const ASK_CONTINUATION_CONNECTOR_ID = 'ask-continuation';

const NON_HUMAN_UI_CONNECTOR_IDS: ReadonlySet<string> = new Set([
  REPORT_RELAY_CONNECTOR_ID,
  'project-import',
  'duty-sessions',
  'message-listener-preview',
]);

/** Whether a trigger request dispatched via `trigger-session` represents a
 *  genuine human-initiated IM turn (e.g. `/ai` dispatch or Dashboard UI turn)
 *  that may be admitted to the unified reply card when the target session also
 *  satisfies every Feishu chat/reply-target/CLI/sandbox gate. Fail-closed:
 *  webhooks, schedules, workflows, VC meetings, headless runs, internal relays,
 *  HTTP response-mode turns, suppressed-final turns, handoff live cards, and
 *  private duty turns are all excluded.
 *
 *  The one exception is the Ask continuation: a person answered a question card
 *  and the daemon continues that turn. It is still not a human-origin request,
 *  so `ask-continuation` is never admitted on the connector id alone — the host
 *  must attest, from its own Ask receipt, that a verified person answered
 *  (`context.verifiedAskContinuationAnswer`). Its HTTP-style async/suppressed
 *  options belong to that receipt dispatch, not to its origin, so they are not
 *  read as a downgrade there; every other connector keeps the original rule. */
export function isHumanReplyCardTriggerRequest(
  req: Pick<TriggerRequest, 'source' | 'options' | 'presentation'>,
  triggerId: string,
  context: {
    verifiedUserWebhook?: boolean;
    suppressFinalOutput?: boolean;
    hasMessageListener?: boolean;
    verifiedAskContinuationAnswer?: boolean;
  } = {},
): boolean {
  if (!triggerId.startsWith('trg_')) return false;
  if (isDutyTurn(triggerId) || isDutyOwnerTurn(triggerId)) return false;
  if (triggerId.startsWith('trg_runas_internal_') || isWebhookCredentialTurn(triggerId)) return false;
  if (context.verifiedUserWebhook || context.suppressFinalOutput || context.hasMessageListener) return false;
  if (req.source.type !== 'ui') return false;
  const askContinuation = req.source.connectorId === ASK_CONTINUATION_CONNECTOR_ID;
  if (askContinuation) {
    if (context.verifiedAskContinuationAnswer !== true) return false;
  } else {
    if (req.source.connectorId && NON_HUMAN_UI_CONNECTOR_IDS.has(req.source.connectorId)) return false;
    if (req.options?.asyncReturnSessionId || req.options?.suppressFinalOutput) return false;
  }
  if (req.options?.dryRun || req.options?.waitForFinalOutput) return false;
  if (req.presentation?.liveCard === 'on-start') return false;
  return true;
}

const humanReplyCardTriggerTurns = new Set<string>();
const verifiedAskContinuationReplyCardTurns = new Set<string>();

export function rememberHumanReplyCardTriggerTurn(turnId: string): void {
  if (!turnId || !turnId.startsWith('trg_')) return;
  humanReplyCardTriggerTurns.delete(turnId);
  humanReplyCardTriggerTurns.add(turnId);
  while (humanReplyCardTriggerTurns.size > TRIGGER_TURN_LIMIT) {
    const oldest = humanReplyCardTriggerTurns.values().next().value;
    if (oldest === undefined) break;
    humanReplyCardTriggerTurns.delete(oldest);
  }
}

export function isHumanReplyCardTriggerTurn(turnId: string): boolean {
  return humanReplyCardTriggerTurns.has(turnId);
}

/** Remember a host-attested Ask continuation turn whose async/suppressed
 *  options belong to its durable receipt dispatch rather than a non-UI origin. */
export function rememberVerifiedAskContinuationReplyCardTurn(turnId: string): void {
  if (!turnId || !turnId.startsWith('trg_')) return;
  verifiedAskContinuationReplyCardTurns.delete(turnId);
  verifiedAskContinuationReplyCardTurns.add(turnId);
  while (verifiedAskContinuationReplyCardTurns.size > TRIGGER_TURN_LIMIT) {
    const oldest = verifiedAskContinuationReplyCardTurns.values().next().value;
    if (oldest === undefined) break;
    verifiedAskContinuationReplyCardTurns.delete(oldest);
  }
}

export function isVerifiedAskContinuationReplyCardTurn(turnId: string): boolean {
  return verifiedAskContinuationReplyCardTurns.has(turnId);
}

export function __testOnly_resetTriggerTurns(): void {
  triggerTurns.clear();
  externalTriggerTurns.clear();
  humanReplyCardTriggerTurns.clear();
  verifiedAskContinuationReplyCardTurns.clear();
}

type OriginSession = Pick<DaemonSession, 'activeInteractiveTurn'> & {
  session: Pick<DaemonSession['session'],
    'replyTargets' | 'ordinaryTurnRecovery' | 'failedTurnRecovery' | 'readonlyTaskContinuation'>;
};

/**
 * Classify one exact turn. Order matters:
 *  1. schedule — `schedule:<task>:<uuid>` is minted only by the daemon, per
 *     fire; its semantic-recovery continuations keep the prefix on purpose, so
 *     a scheduled task's retry still reads as the scheduled task.
 *  2. trigger — registered at admission.
 *  3. recovery — a continuation the daemon issued for an earlier turn
 *     (ordinary / failed-turn / read-only task continuation). Not a new human
 *     request even though it may inherit the original reply context.
 *  4. im / dispatch — the inbound message's sender: the live interactive turn
 *     record first, then the durable per-turn registry under the same rule the
 *     identity checks use (a person only when the registry proves a non-bot
 *     sender).
 *  5. unknown — anything else (local CLI input, worker-minted ids, a turn the
 *     daemon has no record for). Never guessed into `im`.
 */
export function resolveTurnOrigin(ds: OriginSession, turnId: string): TurnOriginFacts {
  const scheduleTaskId = parseScheduledTurnId(turnId);
  if (scheduleTaskId) return { origin: 'schedule', scheduleTaskId };

  const triggerSource = triggerTurns.get(turnId);
  if (triggerSource) return { origin: 'trigger', triggerSource };

  const s = ds.session;
  const ordinary = s.ordinaryTurnRecovery;
  const readonly = s.readonlyTaskContinuation;
  if ((ordinary && ordinary.currentTurnId === turnId && ordinary.logicalTurnId !== turnId)
    || s.failedTurnRecovery?.turnId === turnId
    || (readonly && readonly.currentTurnId === turnId && readonly.logicalTurnId !== turnId)) {
    return { origin: 'recovery' };
  }

  const interactive = ds.activeInteractiveTurn;
  if (interactive?.turnId === turnId && !interactive.caller.source) {
    if (interactive.caller.senderType === 'user') return { origin: 'im' };
    if (interactive.caller.senderType === 'bot') return { origin: 'dispatch' };
  }

  const entry = s.replyTargets?.[turnId];
  if (entry && registryTurnMayAuthenticateHuman(s, turnId)) {
    if (registryEntryProvesHumanSender(entry)) return { origin: 'im' };
    const sender = entry.senderOpenId;
    if (sender && entry.participants?.some(p => p.openId === sender && p.isBot === true)) {
      return { origin: 'dispatch' };
    }
  }
  return { origin: 'unknown' };
}
