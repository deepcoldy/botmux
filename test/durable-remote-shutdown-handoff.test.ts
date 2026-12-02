import { describe, expect, it, vi } from 'vitest';
import { publishRemoteShutdownHandoffs } from '../src/services/durable-remote-shutdown-handoff.js';

describe('publishRemoteShutdownHandoffs', () => {
  it('commits each session snapshot before enqueueing its handoff row', async () => {
    const events: string[] = [];
    await publishRemoteShutdownHandoffs(['s1', 's2'], {
      snapshotTimeoutMs: 500,
      commitSnapshot: async id => {
        events.push(`commit:${id}`);
        return { kind: 'committed' };
      },
      enqueueHandoff: async id => {
        events.push(`enqueue:${id}`);
      },
    });
    expect(events.indexOf('commit:s1')).toBeLessThan(events.indexOf('enqueue:s1'));
    expect(events.indexOf('commit:s2')).toBeLessThan(events.indexOf('enqueue:s2'));
  });

  it('still enqueues handoff when snapshot commit fails or times out and reports the outcome', async () => {
    const warned = vi.fn();
    const enqueued: string[] = [];
    await publishRemoteShutdownHandoffs(['err', 'slow'], {
      snapshotTimeoutMs: 25,
      commitSnapshot: async id => {
        if (id === 'err') throw new Error('store unavailable');
        return new Promise(() => {});
      },
      onSnapshotNotCommitted: (id, outcome) => warned(id, outcome.kind),
      enqueueHandoff: async id => { enqueued.push(id); },
    });
    expect(enqueued.sort()).toEqual(['err', 'slow']);
    expect(warned).toHaveBeenCalledWith('err', 'error');
    expect(warned).toHaveBeenCalledWith('slow', 'timed_out');
  });
});
