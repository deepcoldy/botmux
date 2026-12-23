import { describe, expect, it } from 'vitest';
import { observeDshWebTurn } from '../src/services/dsh-web-turn.js';
import type { DshJournalEvent } from '../src/services/dsh-web-gateway.js';

const message = { id: 'botmux-message', source: { rpcId: 'botmux:turn-id' } };
const browser = { id: 'browser-message', source: { rpcId: 'browser-turn' } };

function splice(start: number, inserted: typeof message[], removedCount = 0, outcome?: string, target = 'next-turn') {
  return { seq: 0, type: 'agent/inbox/spliced', data: { target, start, removedCount, inserted, outcome } };
}

function observer() {
  const output: unknown[] = [];
  const terminal: unknown[] = [];
  const observer = observeDshWebTurn(message.source.rpcId, event => output.push(event), reason => terminal.push(reason));
  return { turn: { ...observer, apply: (event: Omit<DshJournalEvent, 'seq'>) => observer.apply({ ...event, seq: 0 }),
    get interruptedClaim() { return observer.interruptedClaim; } }, output, terminal };
}

describe('DSH Web prompt observation', () => {
  it('settles the exact occurrence removed by the browser after preceding queue edits', () => {
    const { turn, terminal } = observer();
    turn.apply(splice(0, [browser, message]));
    turn.apply(splice(0, [], 1, 'canceled'));
    turn.flushRemoval();
    expect(terminal).toEqual([]);

    turn.apply(splice(0, [], 1, 'canceled'));
    turn.flushRemoval();
    turn.flushRemoval();
    expect(terminal).toEqual(['canceled']);
  });

  it('replays the accepted input through both turns and forwards only its output', () => {
    const { turn, output, terminal } = observer();
    const reply = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'BotMux reply' }] } } };
    const end = { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } };
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      splice(0, [message]),
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Browser reply' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', data: { turn: 2 } },
      splice(0, [], 1),
      { type: 'user/message', data: message },
      reply,
      end,
    ];
    for (const event of events) turn.apply(event);
    turn.flushRemoval();
    expect(output).toEqual([{ ...reply, seq: 0 }, { ...end, seq: 0 }]);
    expect(terminal).toEqual(['completed']);
  });

  it('keeps a message that the browser moves to the current turn', () => {
    const { turn, terminal } = observer();
    turn.apply({ type: 'turn/start', data: { turn: 1 } });
    turn.apply(splice(0, [message]));
    turn.apply(splice(0, [], 1, 'canceled'));
    turn.apply(splice(0, [message], 0, undefined, 'next-step'));
    turn.flushRemoval();
    expect(terminal).toEqual([]);
    turn.apply(splice(0, [], 1, undefined, 'next-step'));
    turn.apply({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
    expect(terminal).toEqual(['aborted']);
  });

  it.each([false, true])('waits for a restored claim only if no step started (%s)', started => {
    const { turn, terminal } = observer();
    turn.apply(splice(0, [message]));
    turn.apply({ type: 'turn/start', data: { turn: 1 } });
    turn.apply(splice(0, [], 1));
    if (started) turn.apply({ type: 'step/start', data: { turn: 1 } });
    turn.apply({ type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } });
    expect(turn.interruptedClaim).toBe(!started);
    expect(terminal).toEqual(started ? ['interrupted'] : []);
    if (!started) {
      turn.apply(splice(0, [message]));
      turn.apply({ type: 'turn/start', data: { turn: 2 } });
      turn.apply(splice(0, [], 1));
      turn.apply({ type: 'user/message', data: message });
      turn.apply({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
      expect(terminal).toEqual(['completed']);
    }
  });
});
