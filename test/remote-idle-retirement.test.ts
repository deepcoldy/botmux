import { describe, expect, it, vi } from 'vitest';
import { retireIdleRemoteSession } from '../src/core/remote-idle-retirement.js';
import type { DaemonSession } from '../src/core/types.js';

function fakeSession(): DaemonSession {
  return { session: { sessionId: 'sess-idle-1', status: 'active' } } as unknown as DaemonSession;
}

describe('retireIdleRemoteSession', () => {
  it('detaches, retires worker, commits snapshot, releases lease, and drops local projection in order', async () => {
    const order: string[] = [];
    const outcome = await retireIdleRemoteSession(fakeSession(), {
      detach: async () => { order.push('detach'); return { ok: true, taskId: null, disposition: 'lineage_persisted' }; },
      retireWorker: () => { order.push('retireWorker'); },
      commitSnapshot: async () => { order.push('commitSnapshot'); return { kind: 'committed' }; },
      releaseLease: async () => { order.push('releaseLease'); return true; },
      dropLocalProjection: () => { order.push('dropLocalProjection'); },
    });
    expect(outcome).toEqual({ kind: 'retired', leaseReleased: true });
    expect(order).toEqual(['detach', 'retireWorker', 'commitSnapshot', 'releaseLease', 'dropLocalProjection']);
  });

  it('keeps the worker untouched when detach is refused', async () => {
    const retireWorker = vi.fn();
    const commitSnapshot = vi.fn();
    const releaseLease = vi.fn();
    const dropLocalProjection = vi.fn();
    const outcome = await retireIdleRemoteSession(fakeSession(), {
      detach: async () => ({ ok: false, taskId: null, error: 'busy' }),
      retireWorker,
      commitSnapshot,
      releaseLease,
      dropLocalProjection,
    });
    expect(outcome).toEqual({ kind: 'refused', reason: 'busy' });
    expect(retireWorker).not.toHaveBeenCalled();
    expect(commitSnapshot).not.toHaveBeenCalled();
    expect(releaseLease).not.toHaveBeenCalled();
    expect(dropLocalProjection).not.toHaveBeenCalled();
  });

  it('retains local projection and lease when snapshot commit fails', async () => {
    const releaseLease = vi.fn();
    const dropLocalProjection = vi.fn();
    const outcome = await retireIdleRemoteSession(fakeSession(), {
      detach: async () => ({ ok: true, taskId: null, disposition: 'lineage_persisted' }),
      retireWorker: () => {},
      commitSnapshot: async () => ({ kind: 'occupied', reason: 'peer_lease' }),
      releaseLease,
      dropLocalProjection,
    });
    expect(outcome.kind).toBe('suspended_local');
    expect(releaseLease).not.toHaveBeenCalled();
    expect(dropLocalProjection).not.toHaveBeenCalled();
  });
});
