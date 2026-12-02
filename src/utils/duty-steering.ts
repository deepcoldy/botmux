import type { CodexAppTurnInput } from '../types.js';

interface Input {
  replyTurnId?: string;
  codexAppInput?: CodexAppTurnInput;
  codexAppSteerable?: boolean;
}

export function isHistoryInput(id?: string): boolean {
  return id?.startsWith('trg_duty_history_') === true;
}

export function isSubstituteInput(input: Input): boolean {
  return input.replyTurnId?.startsWith('om_') === true
    && input.codexAppInput?.additionalContext?.botmux_substitute_policy?.kind === 'application';
}

function publicMention(input: Input): boolean {
  return input.replyTurnId?.startsWith('om_') === true && input.codexAppSteerable === true;
}

/** Only an operator may fold the consecutive, already queued substitutes into a steer. */
export function dutySteerBatch<T extends Input>(root: Input | undefined, queue: readonly T[]): T[] | undefined {
  if (!root || !(publicMention(root) || isSubstituteInput(root) || isHistoryInput(root.replyTurnId))) return;
  const end = queue.findIndex(input => !isSubstituteInput(input));
  if (end < 0) return;
  const head = queue[end];
  if (head.codexAppSteerable !== true || !head.codexAppInput || head.codexAppInput.steerTargetTurnId) return;
  if (isHistoryInput(head.replyTurnId) || (end === 0 && isHistoryInput(root.replyTurnId) && publicMention(head))) {
    return queue.slice(0, end + 1);
  }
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

export function dutyDeliveryInstruction(rootId: string | undefined, lastId?: string): string {
  const destination = isHistoryInput(rootId) ? 'the private dashboard' : 'the original group or topic';
  const origin = isHistoryInput(lastId) ? 'The last input is private operator guidance. ' : '';
  return origin + 'Continue the original question using all of the above. The answer goes to ' + destination
    + '. Do not quote internal guidance. Return the answer directly without sending messages with tools.';
}
