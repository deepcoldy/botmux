import { describe, expect, it, vi } from 'vitest';
import {
  HostedTunnelStateReporter,
  hostedTunnelStateTargets,
  type HostedTunnelStateTarget,
} from '../src/platform/hosted-tunnel-state-reporter.js';
import {
  parseHostedTunnelStateSnapshot,
  type HostedTunnelStateSnapshot,
} from '../src/im/lark/hosted/tunnel-state.js';

function snapshot(input: Partial<HostedTunnelStateSnapshot> = {}): HostedTunnelStateSnapshot {
  return {
    v: 1,
    platformUrl: 'https://platform.test',
    tunnelId: 'tunnel-one',
    revision: 1,
    state: 'connected',
    dataState: 'connected',
    ...input,
  };
}

async function drainPromises(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) await Promise.resolve();
}

describe('hosted tunnel state wire parser', () => {
  it('accepts a canonical snapshot and rejects ambiguous or malformed state', () => {
    expect(parseHostedTunnelStateSnapshot(snapshot())).toEqual(snapshot());
    expect(parseHostedTunnelStateSnapshot(snapshot({
      dataState: 'reconnecting',
      dataOutageSince: 123,
    }))).toMatchObject({ dataState: 'reconnecting', dataOutageSince: 123 });
    expect(parseHostedTunnelStateSnapshot(snapshot({
      state: 'reconnecting',
      controlOutageSince: 123,
    }))).toMatchObject({ state: 'reconnecting', controlOutageSince: 123 });
    for (const invalid of [
      null,
      {},
      snapshot({ platformUrl: 'https://platform.test/?token=secret' }),
      snapshot({ platformUrl: 'https://platform.test/' }),
      snapshot({ revision: 0 }),
      snapshot({ tunnelId: 'bad id' }),
      snapshot({ dataState: 'reconnecting' }),
      snapshot({ dataOutageSince: -1 }),
      snapshot({ controlOutageSince: -1 }),
      snapshot({ controlOutageSince: 1.5 }),
    ]) expect(parseHostedTunnelStateSnapshot(invalid)).toBeUndefined();
  });
});

describe('hosted tunnel state targeting and replay', () => {
  it('selects only hosted daemons on the exact normalized platform origin', () => {
    const targets = hostedTunnelStateTargets(snapshot(), [
      { larkAppId: 'hosted', larkTransport: { mode: 'hosted', platformUrl: 'https://platform.test/' } },
      { larkAppId: 'other', larkTransport: { mode: 'hosted', platformUrl: 'https://other.test' } },
      { larkAppId: 'direct', larkTransport: { mode: 'direct' } },
    ], [
      { larkAppId: 'hosted', ipcPort: 1001 },
      { larkAppId: 'other', ipcPort: 1002 },
      { larkAppId: 'direct', ipcPort: 1003 },
    ]);
    expect(targets).toEqual([{ larkAppId: 'hosted', ipcPort: 1001 }]);
  });

  it('serializes transitions per daemon and replays the latest snapshot to a newly seen daemon', async () => {
    let targets: HostedTunnelStateTarget[] = [{ larkAppId: 'one', ipcPort: 1001 }];
    let releaseFirst!: () => void;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    const post = vi.fn((target: HostedTunnelStateTarget, _state: HostedTunnelStateSnapshot) => {
      if (target.larkAppId === 'one' && post.mock.calls.length === 1) return first;
      return Promise.resolve();
    });
    const reporter = new HostedTunnelStateReporter({ targets: () => targets, post });
    reporter.update(snapshot());
    reporter.update(snapshot({ revision: 2, state: 'reconnecting' }));
    await drainPromises(1);
    expect(post).toHaveBeenCalledTimes(1);

    releaseFirst();
    await drainPromises();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[1]).toMatchObject({ revision: 2, state: 'reconnecting' });
    await drainPromises();

    targets = [...targets, { larkAppId: 'two', ipcPort: 1002 }];
    reporter.replay();
    await drainPromises();
    expect(post).toHaveBeenCalledTimes(4);
    expect(post.mock.calls.slice(2).map(call => call[0].larkAppId).sort()).toEqual(['one', 'two']);
    expect(post.mock.calls.slice(2).every(call => call[1].revision === 2)).toBe(true);
  });

  it('continues with later recovery after a failed notification', async () => {
    const post = vi.fn()
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockResolvedValue(undefined);
    const reporter = new HostedTunnelStateReporter({
      targets: () => [{ larkAppId: 'one', ipcPort: 1001 }],
      post,
    });
    reporter.update(snapshot({ state: 'reconnecting' }));
    reporter.update(snapshot({ revision: 2 }));
    await drainPromises();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[1]).toMatchObject({ revision: 2, state: 'connected' });
  });
});
