import { describe, expect, it, vi } from 'vitest';
import { LegacyTMatesOutboxPump } from '../src/core/legacy-tmates-outbox-pump.js';
import type { LegacyTMatesRetirementStartupNotice } from '../src/core/legacy-tmates.js';

function notice(): LegacyTMatesRetirementStartupNotice {
  return { kind: 'legacy_tmates_retirement', sessionId: 'sess-pump', chatId: 'oc_chat', rootMessageId: 'om_root', remoteTaskIds: ['123456'] };
}

function fixture(deliverImpl: (notice: LegacyTMatesRetirementStartupNotice) => Promise<'delivered' | 'pending'>) {
  const pending = new Set(['sess-pump']);
  const timers: Array<{ delay: number; run: () => void }> = [];
  const deliver = vi.fn(deliverImpl);
  const pump = new LegacyTMatesOutboxPump({
    deliver,
    isPending: id => pending.has(id),
    schedule: (delay, run) => { timers.push({ delay, run }); return { delay, run };
    },
    initialDelayMs: 10,
    maxDelayMs: 40,
  });
  return { pump, deliver, timers, pending };
}

describe('legacy TMates runtime outbox pump', () => {
  it('retries a transient failure, stops after a real ack, and does not replay on restore', async () => {
    const f = fixture(async () => {
      if (f.deliver.mock.calls.length === 1) return 'pending';
      f.pending.clear();
      return 'delivered';
    });
    const first = await f.pump.request(notice());
    expect(first).toBe('pending');
    expect(f.timers.map(t => t.delay)).toEqual([10]);

    f.timers[0]!.run();
    await vi.waitFor(() => expect(f.deliver).toHaveBeenCalledTimes(2));
    expect(f.timers).toHaveLength(1);
    expect(f.pending.size).toBe(0);

    await expect(f.pump.request(notice())).resolves.toBe('delivered');
    expect(f.deliver).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight attempt and one backoff timer per session', async () => {
    const gate = Promise.withResolvers<'delivered' | 'pending'>();
    const f = fixture(() => gate.promise);
    const first = f.pump.request(notice());
    const second = f.pump.request(notice());
    expect(second).toBe(first);
    expect(f.deliver).toHaveBeenCalledOnce();
    gate.resolve('pending');
    await Promise.all([first, second]);
    expect(f.timers.map(t => t.delay)).toEqual([10]);
    expect(f.pump.schedule(notice())).toBe('pending');
    expect(f.timers).toHaveLength(1);
  });

  it('increases backoff on repeated pending results without firing immediately', async () => {
    const f = fixture(async () => {
      if (f.deliver.mock.calls.length < 3) return 'pending';
      f.pending.clear();
      return 'delivered';
    });
    expect(f.pump.schedule(notice())).toBe('pending');
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.timers.map(t => t.delay)).toEqual([10]);

    f.timers[0]!.run();
    await vi.waitFor(() => expect(f.timers).toHaveLength(2));
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.timers.map(t => t.delay)).toEqual([10, 20]);
    f.timers[1]!.run();
    await vi.waitFor(() => expect(f.timers).toHaveLength(3));
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(f.timers.map(t => t.delay)).toEqual([10, 20, 30]);
    f.timers[2]!.run();
    await vi.waitFor(() => expect(f.deliver).toHaveBeenCalledTimes(3));
    expect(f.timers).toHaveLength(3);
  });

  it('does not stop when delivery reports success but the ack did not clear the marker', async () => {
    const f = fixture(async () => {
      if (f.deliver.mock.calls.length === 1) return 'delivered';
      f.pending.clear();
      return 'delivered';
    });
    expect(await f.pump.request(notice())).toBe('pending');
    expect(f.timers.map(t => t.delay)).toEqual([10]);

    f.timers[0]!.run();
    await vi.waitFor(() => expect(f.pending.size).toBe(0));
    expect(f.timers).toHaveLength(1);
  });

  it('cancels an existing timer when another surface acknowledges the marker', async () => {
    const pending = new Set(['sess-pump']);
    const cancelled = vi.fn();
    const pump = new LegacyTMatesOutboxPump({
      deliver: vi.fn(async () => 'delivered'),
      isPending: id => pending.has(id),
      schedule: (delay, run) => ({ delay, run }),
      cancel: cancelled,
      initialDelayMs: 10,
    });
    expect(pump.schedule(notice())).toBe('pending');
    pending.clear();

    await expect(pump.request(notice())).resolves.toBe('delivered');
    expect(cancelled).toHaveBeenCalledOnce();
    expect(pump.schedule(notice())).toBe('delivered');
  });

  it('does not deliver from an old timer after another surface acknowledges the marker', async () => {
    const pending = new Set(['sess-pump']);
    const timers: Array<{ delay: number; run: () => void }> = [];
    const deliver = vi.fn(async () => 'delivered' as const);
    const pump = new LegacyTMatesOutboxPump({
      deliver,
      isPending: id => pending.has(id),
      schedule: (delay, run) => { timers.push({ delay, run }); return { delay, run }; },
      initialDelayMs: 10,
    });
    expect(pump.schedule(notice())).toBe('pending');
    pending.clear();

    timers[0]!.run();
    await Promise.resolve();
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('cancels scheduled work on stop', () => {
    const cancelled = vi.fn();
    const f = fixture(async () => 'pending');
    const pump = new LegacyTMatesOutboxPump({
      deliver: f.deliver,
      isPending: () => true,
      schedule: (delay, run) => ({ delay, run }),
      cancel: cancelled,
      initialDelayMs: 10,
    });
    expect(pump.schedule(notice())).toBe('pending');
    pump.stop();
    expect(cancelled).toHaveBeenCalledOnce();
    expect(f.deliver).not.toHaveBeenCalled();
  });
});
