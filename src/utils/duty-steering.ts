import { boundSteerKey, isMixedDirectKey, matchesSteerScope } from './codex-app-steerable.js';
import { dutyHistoryTurnPrefix, isDutyPublishTurn } from './duty-turn.js';
import type { CodexAppDispatchLedgerEntry, CodexAppTurnInput, WorkerToDaemon } from '../types.js';

interface Input {
  replyTurnId?: string;
  codexAppInput?: CodexAppTurnInput;
  codexAppSteerable?: boolean;
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  upgradeSteerToken?: string;
}

export function isHistoryInput(id?: string): boolean {
  return id?.startsWith(dutyHistoryTurnPrefix) === true;
}

function conversationInput(input: Input, root = false): boolean {
  // A targeted frame that missed its turn must never enter a manual batch.
  if (input.upgradeSteerToken) return false;
  const substitute = input.replyTurnId?.startsWith('om_') && input.codexAppInput?.additionalContext?.botmux_substitute_policy?.kind === 'application';
  // Publishing permission belongs to one private turn and must never be merged.
  const publicMention = input.replyTurnId?.startsWith('om_')
    && (input.codexAppSteerable === true || isMixedDirectKey(input.codexAppSubstituteKey) || (root && input.codexAppReceiveSteer === true));
  return (publicMention || substitute === true || isHistoryInput(input.replyTurnId))
    && !isDutyPublishTurn(input.replyTurnId) && !input.codexAppInput?.steerTargetTurnId;
}

/** Validate the full queue snapshot, then take only its same-visibility FIFO prefix. */
export function dutySteerBatch<T extends Input>(root: Input | undefined, queue: readonly T[], tailId: string, accepted?: readonly { input: Input }[]): T[] | undefined {
  if (!root || !conversationInput(root, true) || queue.at(-1)?.replyTurnId !== tailId) return;
  const privateRound = isHistoryInput(root.replyTurnId);
  let scope = accepted ? boundSteerKey(accepted) : root.codexAppSubstituteKey;
  const boundary = queue.findIndex(input => {
    if (!matchesSteerScope(scope, input.codexAppSubstituteKey)
        || isHistoryInput(input.replyTurnId) !== privateRound || !conversationInput(input)) return true;
    if (isMixedDirectKey(scope)) scope = input.codexAppSubstituteKey;
    return false;
  });
  if (boundary !== 0) return queue.slice(0, boundary < 0 ? queue.length : boundary);
}

export function guidanceQueueSnapshot(
  target: Extract<WorkerToDaemon, { type: 'codex_app_interrupt_target' }>['target'],
  ledger?: readonly CodexAppDispatchLedgerEntry[],
): { queued: number; target: string; replyDestination: 'dashboard' | 'feishu' } | undefined {
  if (!target?.guide) return;
  // An input may already be accepted by the daemon but still in transit to the runner.
  const last = ledger?.at(-1);
  if (last && last.turnId !== target.guide.tailId && last.replyTurnId !== target.guide.tailId) return;
  return {
    queued: target.guide.count,
    target: JSON.stringify([target.generation, target.turnEpoch, target.guide.tailId]),
    replyDestination: isHistoryInput(target.replyTurnId) ? 'dashboard' : 'feishu',
  };
}

export function guidanceReceipt(id: string): string {
  return 'botmux:guided:' + id;
}

export function dutyInputContext(inputs: readonly Input[]): NonNullable<CodexAppTurnInput['additionalContext']> {
  const context: NonNullable<CodexAppTurnInput['additionalContext']> = {};
  inputs.forEach((input, i) => {
    for (const [name, entry] of Object.entries(input.codexAppInput?.additionalContext ?? {})) {
      if (entry.kind === 'untrusted') context['input_' + (i + 1) + '_' + name] = entry;
    }
  });
  return context;
}

export function dutyDeliveryInstruction(rootId: string | undefined, inputs: readonly Input[]): string {
  const destination = isHistoryInput(rootId) ? 'the private dashboard' : 'the original group or topic';
  const internal = inputs.flatMap((item, index) => isHistoryInput(item.replyTurnId) ? [index + 1] : []);
  const origin = internal.length ? 'Private operator input positions: ' + internal.join(', ') + '. ' : '';
  return origin + 'Continue the original question using all of the above. The answer goes to ' + destination
    + '. Do not quote internal guidance. Return the answer directly without sending messages with tools.';
}
