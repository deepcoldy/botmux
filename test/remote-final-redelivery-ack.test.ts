import { describe, expect, it } from 'vitest';
import {
  beginRemoteFinalRedeliveryAck,
  settleRemoteFinalRedeliveryAck,
  waitForRemoteFinalRedeliveryAcks,
} from '../src/core/remote-final-redelivery-ack.js';
import type { DaemonSession } from '../src/core/types.js';

describe('remote final redelivery ack tracker', () => {
  it('resolves immediately when no pending redeliveries exist', async () => {
    const ds = {} as DaemonSession;
    expect(await waitForRemoteFinalRedeliveryAcks(ds, Date.now() + 1_000)).toBe(true);
  });

  it('waits until every pending redelivery settles and cleans up its map', async () => {
    const ds = {} as DaemonSession;
    beginRemoteFinalRedeliveryAck(ds, 'turn-1');
    beginRemoteFinalRedeliveryAck(ds, 'turn-2');
    setTimeout(() => settleRemoteFinalRedeliveryAck(ds, 'turn-1'), 10);
    setTimeout(() => settleRemoteFinalRedeliveryAck(ds, 'turn-2'), 20);
    expect(await waitForRemoteFinalRedeliveryAcks(ds, Date.now() + 1_000)).toBe(true);
    expect(ds.remoteFinalRedeliveryAcks).toBeUndefined();
  });

  it('returns false when deadline expires before acknowledgement arrives', async () => {
    const ds = {} as DaemonSession;
    const settle = beginRemoteFinalRedeliveryAck(ds, 'turn-stuck');
    expect(await waitForRemoteFinalRedeliveryAcks(ds, Date.now() + 25)).toBe(false);
    settle();
    expect(ds.remoteFinalRedeliveryAcks).toBeUndefined();
  });
});
