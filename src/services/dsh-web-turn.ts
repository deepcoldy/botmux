import type { DshJournalEvent } from './dsh-web-gateway.js';

interface DshInput { id: string; source?: { rpcId?: string } }

export function dshEventInputs(event: DshJournalEvent): DshInput[] {
  if (event.type === 'user/message') return [event.data as unknown as DshInput];
  return event.type === 'agent/inbox/spliced' && Array.isArray(event.data.inserted) ? event.data.inserted : [];
}

/** Track the input's occurrence in DSH's durable inbox and its assigned turn.
 * The browser can remove and reinsert the same message when steering it. The
 * caller confirms the journal cut after a removal before settling it. */
export function observeDshWebTurn(
  requestId: string,
  publish: (event: DshJournalEvent) => void,
  finish: (reason: string) => void,
  onAccept?: () => void,
) {
  let id: string | undefined;
  let currentTurn: number | undefined;
  let claimed = false;
  let stepStarted = false;
  let interruptedClaim = false;
  let firstStepSeq: number | undefined;
  let entered = false;
  let queued: { target: string; index: number } | undefined;
  let removed = false;
  let settled = false;

  function settle(reason: string) {
    if (settled) return;
    settled = true;
    finish(reason);
  }

  return {
    get messageId() { return id; },
    get firstStepSeq() { return firstStepSeq; },
    get pendingRemoval() { return removed && !settled; },
    get interruptedClaim() { return interruptedClaim && !settled; },
    flushRemoval() { if (removed) settle('canceled'); },
    apply(event: DshJournalEvent) {
      if (settled) return;
      switch (event.type) {
        case 'turn/start':
        case 'step/start':
          if (typeof event.data.turn === 'number') currentTurn = event.data.turn;
          if (event.type === 'step/start' && claimed) {
            stepStarted = true;
            firstStepSeq ??= event.seq;
          }
          break;
        case 'agent/inbox/spliced': {
          const { target, start, outcome } = event.data;
          if (typeof target !== 'string' || typeof start !== 'number') break;
          const removedCount = typeof event.data.removedCount === 'number' ? event.data.removedCount : 0;
          const inserted = dshEventInputs(event);
          if (queued?.target === target && queued.index >= start) {
            if (queued.index >= start + removedCount) {
              queued.index += inserted.length - removedCount;
            } else {
              queued = undefined;
              removed = outcome === 'canceled';
              claimed = !removed;
              stepStarted = false;
            }
          }
          const index = inserted.findIndex(candidate => candidate.source?.rpcId === requestId);
          if (index !== -1) {
            id = inserted[index].id;
            queued = { target, index: start + index };
            removed = false;
            claimed = false;
            interruptedClaim = false;
          }
          break;
        }
        case 'user/message': {
          const message = dshEventInputs(event)[0];
          if (message.source?.rpcId === requestId) {
            id = message.id;
            claimed = entered = true;
            firstStepSeq ??= event.seq;
            queued = undefined;
            removed = false;
            interruptedClaim = false;
            // The prompt is now a durable journal user message: the native
            // session identity is real and the preamble-bearing first turn has
            // been taken by DSH, even if the turn later stalls or times out.
            onAccept?.();
          }
          break;
        }
        case 'assistant/message':
        case 'tool/call':
        case 'tool/result':
          if (entered) publish(event);
          break;
        case 'turn/end': {
          // A replay may start at the matching inbox splice in the middle of
          // another turn, with no preceding turn/start in the page.
          if ((claimed || entered) && (currentTurn === undefined || currentTurn === event.data.turn)) {
            if (entered) publish(event);
            const reason = (event.data.reason as { kind?: string } | undefined)?.kind;
            if (reason === 'interrupted' && !entered && !stepStarted) {
              // DSH restores claims left by an unopened step when it resumes
              // the Agent. The input still belongs to this BotMux turn.
              interruptedClaim = true;
              claimed = false;
            } else {
              settle(reason ?? 'error');
            }
          }
          currentTurn = undefined;
          break;
        }
      }
    },
  };
}
