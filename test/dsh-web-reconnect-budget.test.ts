import { describe, expect, it, vi } from 'vitest';
import { DshGatewayUnavailable, type DshJournalEvent } from '../src/services/dsh-web-gateway.js';
import { DshWebSession } from '../src/services/dsh-web-session.js';

const CWD = '/tmp/dsh-web-budget';

function event(seq: number, type: string, data: Record<string, unknown>): DshJournalEvent {
  return { seq, type, data };
}

const receipt = (seq: number): DshJournalEvent => event(seq, 'agent/inbox/spliced', {
  target: 'next-turn', start: 0, inserted: [{ id: `m-${seq}`, source: { rpcId: 'botmux:turn-1' } }],
});

/**
 * Fake gateway whose follow stream delivers one new journal batch per
 * connection and then drops, forcing a reconnect + history replay.
 */
function makeProgressGateway(stallsBeforeComplete: number) {
  const journal: DshJournalEvent[] = [receipt(0)];
  let connections = 0;
  return {
    journal,
    get connections() { return connections; },
    close() {},
    async call(endpoint: string) {
      if (endpoint === 'session/projections') return { values: { workingDirectory: CWD } };
      if (endpoint === 'session/prompt') return { accepted: true };
      return {};
    },
    async *history(_id: string, _snap: unknown, after: number) {
      for (const e of journal) if (e.seq > after) yield e;
    },
    async *follow() {
      connections += 1;
      const n = connections;
      // Each reconnect makes real new journal progress until the terminal turn.
      if (n <= stallsBeforeComplete) {
        journal.push(event(journal.length, 'tool/call', { name: 'x' }));
      } else {
        journal.push(event(journal.length, 'user/message', { id: 'm-final', source: { rpcId: 'botmux:turn-1' } }));
        journal.push(event(journal.length, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } }));
        journal.push(event(journal.length, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
      }
      yield { type: 'snapshot', header: { id: 'session-1' }, cursor: journal.length - 1, records: [], hasMore: false };
      // Drop silently after the snapshot: the session reconnects and replays.
      throw new DshGatewayUnavailable('simulated stall');
    },
  };
}

describe('DshWebSession reconnect budget', () => {
  it('resets the no-progress streak after productive reconnects and completes', async () => {
    const session = new DshWebSession({
      base: new URL('http://127.0.0.1:1/'), tokenFile: '/tmp/token', sessionId: 'session-1',
      cwd: CWD, canCreate: false, followIdleMs: 50,
    });
    const gw = makeProgressGateway(9);
    vi.spyOn(session as unknown as { connect: () => Promise<unknown> }, 'connect').mockResolvedValue(gw);

    const output: DshJournalEvent[] = [];
    const outcome = await session.prompt({
      requestId: 'turn-1', content: 'hi', signal: AbortSignal.timeout(30_000),
      event: e => output.push(e),
    });
    expect(outcome).toBe('completed');
    // 10 connections (9 stalls + the terminal batch): a fixed 7-attempt budget
    // would have killed this; progress resets the streak.
    expect(gw.connections).toBeGreaterThan(7);
    session.close();
  });

  it('gives up after seven consecutive progress-free failures', async () => {
    const session = new DshWebSession({
      base: new URL('http://127.0.0.1:1/'), tokenFile: '/tmp/token', sessionId: 'session-1',
      cwd: CWD, canCreate: false,
    });
    const gw = {
      close() {},
      async *follow() { throw new DshGatewayUnavailable('down'); },
    };
    vi.spyOn(session as unknown as { connect: () => Promise<unknown> }, 'connect').mockResolvedValue(gw);

    await expect(session.prompt({
      requestId: 'turn-2', content: 'hi', signal: AbortSignal.timeout(60_000),
      event: () => {},
    })).rejects.toThrow('reconnect timed out');
    session.close();
  }, 20_000);
});
