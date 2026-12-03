import { resolveSandboxMode } from '../adapters/cli/sandbox-mode.js';
import type { Session } from '../types.js';
import { isRemoteBackendId } from '../core/remote-cli-ids.js';
import { supportsTranscriptReplyDeliveryForBot, type ZeroPromptSandboxValue } from '../core/zero-prompt-support.js';

const guidanceTranscriptCliIds: ReadonlySet<string> = new Set(['claude-code', 'codex', 'pi', 'traex', 'grok']);

export function supportsPrivateGuidance(session: {
  cliId?: string;
  chatType?: string;
  chatId?: string;
  backendType?: string;
  sandbox?: ZeroPromptSandboxValue;
  privateGuidanceAllowed?: boolean;
}): boolean {
  if (session.privateGuidanceAllowed !== undefined) return session.privateGuidanceAllowed;
  return session.chatType !== 'p2p' && session.chatId?.startsWith('oc_') === true
    && !(session.backendType && isRemoteBackendId(session.backendType))
    && (session.cliId === 'codex-app'
      || (!!session.cliId && guidanceTranscriptCliIds.has(session.cliId) && supportsTranscriptReplyDeliveryForBot(session.cliId, session)));
}

export function supportsSessionPrivateGuidance(session: Session, bot: { sandbox?: unknown; readIsolation?: boolean }): boolean {
  if (!session.larkAppId || session.adoptedFrom || session.messageListenerRun || session.vcMeetingReceiver
    || session.workflowNode || session.principalLane) return false;
  const sandbox = resolveSandboxMode({
    configSandbox: session.sandbox ?? bot.sandbox,
    readIsolation: session.sandbox === undefined ? bot.readIsolation : undefined,
    envValue: process.env.BOTMUX_SANDBOX,
  });
  const { chatType, chatId, backendType } = session;
  return supportsPrivateGuidance({ cliId: privateGuidanceCliId(session), chatType, chatId, backendType, sandbox });
}

export function privateGuidanceCliId(session: Session): Session['cliId'] {
  return session.cliLaunchSnapshot?.cliId ?? session.cliId;
}

export const dutyHistoryTurnPrefix = 'trg_duty_history_';
export const dutyPublishTurnPrefix = dutyHistoryTurnPrefix + 'publish_';
export const dutyTurnTimeoutMs = 300_000;

export function isDutyPublishTurn(turnId?: string): boolean {
  return turnId?.startsWith(dutyPublishTurnPrefix) === true;
}

export function hasDutyPublishPermission(turnId?: string, now = Date.now()): boolean {
  if (!turnId || !isDutyPublishTurn(turnId)) return false;
  const expiresAt = Number(turnId.slice(dutyPublishTurnPrefix.length).split('_', 1)[0]);
  return Number.isSafeInteger(expiresAt) && now < expiresAt;
}

/** Only the authenticated dashboard mints these IDs. Keep late private output
 * identifiable even after the waiting HTTP caller has timed out. */
export function isDutyTurn(turnId?: string): boolean {
  return turnId?.startsWith('trg_duty_') === true;
}

export function isDutyOwnerTurn(turnId?: string): boolean {
  return turnId?.startsWith('trg_owner_duty_') === true;
}

export function dutyTurnInProgress(ds: { pendingWaitPromises?: Map<string, unknown> }, turnId?: string): boolean {
  if (isDutyTurn(turnId) || isDutyOwnerTurn(turnId)) return true;
  for (const id of ds.pendingWaitPromises?.keys() ?? []) {
    if (isDutyTurn(id)) return true;
  }
  return false;
}

/**
 * Live streaming-card / auxiliary card UI is suppressed only while a private
 * duty turn is the active turn. `dutyPrivateTranscript` is a persistent session
 * marker (the session has hosted a private operator turn); it must NOT latch
 * card suppression for every later ordinary Feishu turn — the same per-turn
 * discipline the substitute-turn gate uses (a session-level latch would
 * permanently kill normal-turn cards). The persistent marker still gates
 * terminal-screenshot sources and send-attestation separately.
 */
export function dutyStreamingCardSuppressed(
  ds: { currentTurnId?: string; pendingWaitPromises?: Map<string, unknown> },
  turnId?: string,
): boolean {
  if (dutyTurnInProgress(ds, turnId)) return true;
  return isDutyTurn(ds.currentTurnId) || isDutyOwnerTurn(ds.currentTurnId);
}

export function privateHistoryDeliveryContext(turnId?: string): string {
  const delivery = isDutyPublishTurn(turnId)
    ? 'The operator enabled sending for this turn. Only if their latest dashboard instruction asks to send, run botmux send --response-kind auxiliary --no-mention with the intended public message and no destination flags. Wait for the send receipt before reporting success. Do not quote private dashboard context.'
    : 'Do not send messages or call ask-card tools. The operator can publish a selected answer separately.';
  return 'Your final answer goes only to the private Botmux dashboard. ' + delivery;
}
