/**
 * Turn ids for main-session turns the daemon opens to hand a workflow run's
 * own events to its main bot (design §13.1 / §13.6, M1).
 *
 * Shape: `workflow-event:<runId>:<eventSeq>`. Only the run-owning daemon
 * mints them, and they reach a CLI only through the worker's authenticated
 * process-tree marker — never through env or argv. Parsing alone never
 * authorizes: `resolveCurrentTurnProvenance` refuses these turns unless the
 * caller supplies a run-bound verifier, and that verifier proves the session
 * is THIS run's main session and the event exists. Every other synthetic
 * mint (`trg_…`, recovery ids, …) stays refused as before.
 */

/** Same charset as v3 run ids; `:` is not in it, so the split is unambiguous. */
const WORKFLOW_EVENT_TURN_RE = /^workflow-event:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):([1-9][0-9]{0,8})$/;

export interface WorkflowEventTurnRef {
  runId: string;
  /** 1-based journal position of the event that woke the main session. */
  eventSeq: number;
}

export function mintWorkflowEventTurnId(runId: string, eventSeq: number): string {
  const turnId = `workflow-event:${runId}:${eventSeq}`;
  if (!WORKFLOW_EVENT_TURN_RE.test(turnId)) {
    throw new Error(`invalid workflow event turn (${JSON.stringify(runId)}, ${eventSeq})`);
  }
  return turnId;
}

export function parseWorkflowEventTurnId(turnId: string): WorkflowEventTurnRef | null {
  const match = WORKFLOW_EVENT_TURN_RE.exec(turnId);
  if (!match) return null;
  return { runId: match[1]!, eventSeq: Number(match[2]) };
}

/** A turn opened by an inbound chat message (a Lark message id, or the
 *  auto-start join turn) — never a daemon-minted synthetic turn. When a wake
 *  turn is overtaken, only such a turn may take over its request. */
export function isInboundMessageTurnId(turnId: string): boolean {
  return turnId.startsWith('om_') || turnId.startsWith('join_');
}

/** A daemon-minted turn nobody at the keyboard opened: an external trigger
 *  (`trg_…`, e.g. a `botmux report` relay), another workflow wake turn
 *  (`workflow-event:…`) or a scheduled fire (`schedule:…`). When one of these
 *  moves a session's turn pointers it is no interjection, so a wake turn it
 *  queues behind keeps acting (design §13.1). Anything else — a message
 *  (`om_` / `join_`), a card click (`cct_`), a recovery or an unknown id —
 *  still counts as overtaking it: fail closed. */
export function isUnattendedSyntheticTurnId(turnId: string): boolean {
  return turnId.startsWith('trg_') || turnId.startsWith('workflow-event:') || turnId.startsWith('schedule:');
}

/** A turn nobody attends, for credential identity: a daemon-minted synthetic
 *  turn or a detached `background:<job>` run. Authorization is never asked for these. */
export function isUnattendedIdentityTurnId(turnId: string | undefined): boolean {
  return !!turnId && (isUnattendedSyntheticTurnId(turnId) || turnId.startsWith('background:'));
}

export function isOwnerActorTurnId(turnId: string | undefined): boolean {
  return turnId?.startsWith('trg_owner_') === true;
}

/** A host-verified webhook with a credential scoped to this execution. */
export const WEBHOOK_CREDENTIAL_TURN_PREFIX = 'trg_runas_webhook_';

export function isWebhookCredentialTurn(turnId: string): boolean {
  return turnId.startsWith(WEBHOOK_CREDENTIAL_TURN_PREFIX);
}

export function webhookCredentialTurnId(suffix: string): string {
  return WEBHOOK_CREDENTIAL_TURN_PREFIX + suffix;
}

/** A trigger turn that runs under a person the host admin named (`runAs`). */
export function isRunAsTurnId(turnId: string | undefined): boolean {
  return turnId?.startsWith('trg_runas_') === true;
}

/** A trigger turn whose identity is one named person, resolved by the daemon:
 *  the bot owner (`actor: 'owner'`) or a `runAs` person. */
export function isPersonActorTurnId(turnId: string | undefined): boolean {
  return isOwnerActorTurnId(turnId) || isRunAsTurnId(turnId);
}

export function allowsPersonalIdentityForTurn(
  turnId: string | undefined,
  policy: { enabled?: boolean; allowOwnerActor?: boolean } | null | undefined,
): boolean {
  if (isRunAsTurnId(turnId)) return policy?.enabled === true;
  return !isOwnerActorTurnId(turnId) || (policy?.enabled === true && policy.allowOwnerActor === true);
}

/** Run-bound verification of a workflow event turn (injected by the caller
 *  that owns the run's binding). */
export type WorkflowEventTurnVerifier = (input: WorkflowEventTurnRef & {
  turnId: string;
  session: {
    sessionId: string;
    larkAppId: string;
    chatId: string;
    rootMessageId?: string;
    /** The session's live turn pointers. A message arriving during the event
     *  turn advances them; the verifier then reports `stale` (generation join)
     *  and the caller authenticates the request as that newer turn. */
    quoteTargetId?: string;
    currentReplyTargetTurnId?: string;
  };
}) => { ok: true; callerOpenId: string } | { ok: false; reason: string; stale?: boolean };
