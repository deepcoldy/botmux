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

function entry(e: DshJournalEvent) {
  return { type: 'event' as const, event: e };
}

/**
 * Scripted gateway: each connection runs one script step. `historyEvents` are
 * returned by history() filtered past `after`; `live` events are yielded after
 * the snapshot; `throwImmediately` makes the first next() reject.
 */
function scriptedGateway(steps: Array<{
  throwImmediately?: boolean;
  history?: DshJournalEvent[];
  live?: DshJournalEvent[];
}>) {
  let connection = 0;
  const all: DshJournalEvent[] = [];
  return {
    connections: 0,
    close() {},
    async call(endpoint: string) {
      if (endpoint === 'session/projections') return { values: { workingDirectory: CWD } };
      if (endpoint === 'session/prompt') return { accepted: true };
      return {};
    },
    async *history(_id: string, _snap: unknown, after: number) {
      const step = steps[connection - 1];
      for (const e of step?.history ?? []) {
        if (e.seq > after) yield e;
      }
    },
    async *follow() {
      connection += 1;
      this.connections = connection;
      const step = steps[connection - 1]!;
      if (step.throwImmediately) throw new DshGatewayUnavailable('down');
      const seq = all.length;
      const snapshotCursor = seq;
      yield { type: 'snapshot', header: { id: 'session-1' }, cursor: snapshotCursor, records: [], hasMore: false };
      for (const e of step.live ?? []) {
        all.push(e);
        yield entry(e);
      }
      throw new DshGatewayUnavailable('stall after live');
    },
  };
}

describe('DshWebSession reconnect budget R2 counterexamples', () => {
  it('does not let a replayed receipt refresh the streak forever', async () => {
    // Only receipt seq=0 exists; every reconnect replays it with no new seq.
    const receipt0 = event(0, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [{ id: 'm-0', source: { rpcId: 'botmux:turn-a' } }],
    });
    const gw = scriptedGateway(Array.from({ length: 20 }, () => ({ history: [receipt0] })));
    const session = new DshWebSession({
      base: new URL('http://127.0.0.1:1/'), tokenFile: '/tmp/token', sessionId: 'session-1',
      cwd: CWD, canCreate: false,
    });
    vi.spyOn(session as unknown as { connect: () => Promise<unknown> }, 'connect').mockResolvedValue(gw);

    await expect(session.prompt({
      requestId: 'turn-a', content: 'hi', signal: AbortSignal.timeout(60_000), event: () => {},
    })).rejects.toThrow('reconnect timed out');
    // Bounded: the old cumulative budget allowed ~48 connections; the monotonic
    // high-water must cap this around the 7-failure threshold.
    expect(gw.connections).toBeLessThanOrEqual(10);
    session.close();
  }, 30_000);

  it('covers the interruptedClaim activate exit in the failure streak', async () => {
    // 6 progress-free failures, then an interrupted claim (new progress),
    // then one failure, then completion on the 9th connection.
    const claimEvents: DshJournalEvent[] = [
      event(0, 'agent/inbox/spliced', {
        target: 'next-turn', start: 0, inserted: [{ id: 'm-0', source: { rpcId: 'botmux:turn-b' } }],
      }),
      event(1, 'turn/start', { turn: 1 }),
      // Removal of our queued item without a canceled outcome claims it.
      event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'interrupted' } }),
    ];
    const completeLive: DshJournalEvent[] = [
      event(4, 'user/message', { id: 'm-4', source: { rpcId: 'botmux:turn-b' } }),
      event(5, 'turn/start', { turn: 2 }),
      event(6, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ];
    const steps = [
      ...Array.from({ length: 6 }, () => ({ throwImmediately: true })),
      { history: claimEvents, live: [] },
      { throwImmediately: true },
      // Replay the claim via history after the stall rewind, then deliver the
      // completed turn live.
      { history: claimEvents, live: completeLive },
    ];
    const gw = scriptedGateway(steps);
    const session = new DshWebSession({
      base: new URL('http://127.0.0.1:1/'), tokenFile: '/tmp/token', sessionId: 'session-1',
      cwd: CWD, canCreate: false,
    });
    vi.spyOn(session as unknown as { connect: () => Promise<unknown> }, 'connect').mockResolvedValue(gw);

    const outcome = await session.prompt({
      requestId: 'turn-b', content: 'hi', signal: AbortSignal.timeout(60_000), event: () => {},
    });
    expect(outcome).toBe('completed');
    expect(gw.connections).toBe(9);
    session.close();
  }, 40_000);
});
