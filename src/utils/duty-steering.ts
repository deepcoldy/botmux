import { dutyHistoryTurnPrefix, isDutyPublishTurn } from './duty-turn.js';
import type { CodexAppDispatchLedgerEntry, CodexAppTurnInput, WorkerToDaemon } from '../types.js';

interface Input {
  replyTurnId?: string;
  codexAppInput?: CodexAppTurnInput;
  codexAppSteerable?: boolean;
}

export function isHistoryInput(id?: string): boolean {
  return id?.startsWith(dutyHistoryTurnPrefix) === true;
}

function publicMention(input: Input): boolean {
  return input.replyTurnId?.startsWith('om_') === true && input.codexAppSteerable === true;
}

function conversationInput(input: Input): boolean {
  const substitute = input.replyTurnId?.startsWith('om_') && input.codexAppInput?.additionalContext?.botmux_substitute_policy?.kind === 'application';
  // Publishing permission belongs to one private turn and must never be merged.
  return (publicMention(input) || substitute === true || isHistoryInput(input.replyTurnId))
    && !isDutyPublishTurn(input.replyTurnId) && !input.codexAppInput?.steerTargetTurnId;
}

/** Snapshot the whole queue. A later input or a different turn invalidates a dashboard click. */
export function dutySteerBatch<T extends Input>(root: Input | undefined, queue: readonly T[], tailId?: string): T[] | undefined {
  if (!root || !conversationInput(root) || !queue.length) return;
  if (tailId !== undefined) {
    if (queue.at(-1)?.replyTurnId === tailId && queue.every(conversationInput)) return [...queue];
    return;
  }
  // A group mention may still guide a private root through its usual native admission.
  if (isHistoryInput(root.replyTurnId) && publicMention(queue[0]) && conversationInput(queue[0])) return [queue[0]];
}

export function guidanceQueueSnapshot(
  target: Extract<WorkerToDaemon, { type: 'codex_app_interrupt_target' }>['target'],
  ledger?: readonly CodexAppDispatchLedgerEntry[],
): { queued: number; target: string } | undefined {
  if (!target?.guide) return;
  // An input may already be accepted by the daemon but still in transit to the runner.
  const last = ledger?.at(-1);
  if (last && last.turnId !== target.guide.tailId && last.replyTurnId !== target.guide.tailId) return;
  return { queued: target.guide.count, target: JSON.stringify([target.generation, target.turnEpoch, target.guide.tailId]) };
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
