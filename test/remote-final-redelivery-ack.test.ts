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

  it('keeps the newest same-turn entry reachable when a second re-delivery replaces the first', async () => {
    const ds = {} as DaemonSession;
    beginRemoteFinalRedeliveryAck(ds, 'turn-1');
    beginRemoteFinalRedeliveryAck(ds, 'turn-1');
    // The replacement must keep the tracker map attached to the session with
    // exactly the newest entry for the turn.
    expect(ds.remoteFinalRedeliveryAcks?.size).toBe(1);
    expect(ds.remoteFinalRedeliveryAcks?.get('turn-1')).toBeDefined();

    let settled = false;
    const waiting = waitForRemoteFinalRedeliveryAcks(ds, Date.now() + 1_000).then(ok => {
      settled = true;
      return ok;
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    // The newest hand-off's final_ack has not been reported yet: the wait must
    // still be outstanding rather than resolving against an orphaned Map.
    expect(settled).toBe(false);

    // The worker's remote_final_acknowledged IPC settles the newest entry.
    settleRemoteFinalRedeliveryAck(ds, 'turn-1');
    expect(await waiting).toBe(true);
    expect(settled).toBe(true);
    expect(ds.remoteFinalRedeliveryAcks).toBeUndefined();
  });
});
