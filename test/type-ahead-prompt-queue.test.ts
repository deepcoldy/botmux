import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tmpRoot: string;
let prevDataDir: string | undefined;
beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-type-ahead-queue-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = tmpRoot;
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
});

const {
  claimPromptContext, fingerprintPromptText, prefixOf, writePromptContext,
  claimPromptContextAmongTurns,
} = await import('../src/services/prompt-context-store.js');
const {
  dropTypeAheadPromptTurn, liveTypeAheadTurnIds, markTypeAheadPromptClaimed,
  noteTypeAheadDelivery, noteTypeAheadPromptTurn, promoteTypeAheadPromptTurn, reconcileTypeAheadPromptTurns,
} = await import('../src/core/type-ahead-prompt-queue.js');

function makeDs(turnIds: string[], activeTurnId = 'om_running') {
  return {
    session: { sessionId: 's-queue', status: 'active' },
    managedTurnOrigin: { turnId: activeTurnId, capability: 'c'.repeat(64) },
    typeAheadPromptTurnIds: turnIds,
  } as any;
}
function claim(sessionId: string, turnId: string, prompt: string) {
  return claimPromptContext(sessionId, turnId, fingerprintPromptText(prompt), prefixOf(prompt));
}

describe('type-ahead prompt queue lifecycle', () => {
  it('deduplicates registrations without moving their original queue position', () => {
    const ds = makeDs([]);
    noteTypeAheadPromptTurn(ds, 'om_A');
    noteTypeAheadPromptTurn(ds, 'om_B');
    noteTypeAheadPromptTurn(ds, 'om_A');
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_A', 'om_B']);
  });

  it('drops only the retired turn and preserves an active origin sidecar', () => {
    const ds = makeDs(['om_A', 'om_B'], 'om_A');
    writePromptContext('s-queue', 'om_A', 'A', 'ENV-A');
    writePromptContext('s-queue', 'om_B', 'B', 'ENV-B');
    dropTypeAheadPromptTurn(ds, 'om_B');
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_A']);
    expect(claimPromptContextAmongTurns('s-queue', ds.typeAheadPromptTurnIds,
      fingerprintPromptText('B'), prefixOf('B'))).toBeUndefined();
    dropTypeAheadPromptTurn(ds, 'om_A');
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
    // The turn advanced to managed origin before its stale queue entry was
    // removed; the normal current-turn claim still works.
    expect(claim('s-queue', 'om_A', 'A')).toBe('ENV-A');
  });

  it('promotes a queued turn without deleting its delayed current-turn sidecar', () => {
    const ds = makeDs(['om_B', 'om_D'], 'om_B');
    writePromptContext('s-queue', 'om_B', 'B', 'ENV-B');
    promoteTypeAheadPromptTurn(ds, 'om_B');
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_D']);
    expect(claim('s-queue', 'om_B', 'B')).toBe('ENV-B');
  });

  it('keeps every live queued candidate beyond the former capacity', () => {
    const ds = makeDs([]);
    for (let i = 0; i < 40; i++) {
      const turnId = `om_${String(i).padStart(2, '0')}`;
      const prompt = `prompt-${i}`;
      noteTypeAheadPromptTurn(ds, turnId);
      writePromptContext('s-queue', turnId, prompt, `ENV-${i}`);
    }
    expect(ds.typeAheadPromptTurnIds).toHaveLength(40);
    const prompt = 'prompt-0';
    expect(claimPromptContextAmongTurns('s-queue', ds.typeAheadPromptTurnIds,
      fingerprintPromptText(prompt), prefixOf(prompt)))
      .toEqual({ turnId: 'om_00', envelope: 'ENV-0' });
  });

  it('reconciles a restored queue and removes only entries absent from the snapshot', () => {
    const ds = makeDs(['om_restored', 'om_stale', 'om_active'], 'om_active');
    writePromptContext('s-queue', 'om_restored', 'R', 'ENV-R');
    writePromptContext('s-queue', 'om_stale', 'S', 'ENV-S');
    writePromptContext('s-queue', 'om_active', 'A', 'ENV-A');

    reconcileTypeAheadPromptTurns(ds, ['om_restored', 'om_restored']);

    expect(ds.typeAheadPromptTurnIds).toEqual(['om_restored']);
    expect(claim('s-queue', 'om_restored', 'R')).toBe('ENV-R');
    expect(claimPromptContextAmongTurns('s-queue', ds.typeAheadPromptTurnIds,
      fingerprintPromptText('S'), prefixOf('S'))).toBeUndefined();
    writePromptContext('s-queue', 'om_stale', 'S', 'ENV-S-NEW');
    noteTypeAheadPromptTurn(ds, 'om_stale', 'write-S');
    expect(claim('s-queue', 'om_stale', 'S')).toBe('ENV-S-NEW');
    expect(claim('s-queue', 'om_active', 'A')).toBe('ENV-A');
  });

  it('accepts delivery only for the current write id and clears it with the queue lifetime', () => {
    const ds = makeDs(['om_A', 'om_B']);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-A');
    noteTypeAheadPromptTurn(ds, 'om_B', 'write-B');
    noteTypeAheadDelivery(ds, 'om_missing', 'write-missing', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();

    noteTypeAheadDelivery(ds, 'om_A', 'write-A', { channel: 'adapter-write' });
    noteTypeAheadDelivery(ds, 'om_B', 'write-B', { channel: 'rpc', steer: true });
    expect(ds.typeAheadDeliveryByTurnId).toEqual(new Map([
      ['om_A', { channel: 'adapter-write' }],
      ['om_B', { channel: 'rpc', steer: true }],
    ]));
    // A duplicate observation for the same physical write is idempotent.
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-A');
    expect(ds.typeAheadDeliveryByTurnId?.has('om_A')).toBe(true);

    dropTypeAheadPromptTurn(ds, 'om_A');
    // A late receipt for the dropped turn cannot resurrect its delivery state.
    noteTypeAheadDelivery(ds, 'om_A', 'write-A', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId).toEqual(new Map([['om_B', { channel: 'rpc', steer: true }]]));
    expect(ds.typeAheadWriteIdByTurnId).toEqual(new Map([['om_B', 'write-B']]));

    reconcileTypeAheadPromptTurns(ds, ['om_B']);
    expect(ds.typeAheadDeliveryByTurnId?.has('om_B')).toBe(true);
    reconcileTypeAheadPromptTurns(ds, []);
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(ds.typeAheadWriteIdByTurnId).toBeUndefined();
  });

  it('invalidates delivery on promotion and queue re-registration', () => {
    const ds = makeDs(['om_A']);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-old');
    noteTypeAheadDelivery(ds, 'om_A', 'write-old', { channel: 'adapter-write' });
    promoteTypeAheadPromptTurn(ds, 'om_A');
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(ds.typeAheadWriteIdByTurnId).toBeUndefined();

    // Even the same token cannot be reused after the queue entry was removed.
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-old');
    noteTypeAheadDelivery(ds, 'om_A', 'write-old', { channel: 'adapter-write' });
    ds.typeAheadPromptTurnIds = [];
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-old');
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();

    // With no prior receipt left, a stale token map alone still cannot create
    // delivery while the queue entry is absent.
    ds.typeAheadPromptTurnIds = [];
    noteTypeAheadDelivery(ds, 'om_A', 'write-old', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
  });

  it('rejects a late delivery from the older write id after a new physical write', () => {
    const ds = makeDs(['om_A']);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-old');
    noteTypeAheadDelivery(ds, 'om_A', 'write-old', { channel: 'adapter-write' });
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-new');
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();

    noteTypeAheadDelivery(ds, 'om_A', 'write-old', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    noteTypeAheadDelivery(ds, 'om_A', 'write-new', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId).toEqual(new Map([['om_A', { channel: 'adapter-write' }]]));
  });

  it('clears delivery and write identity for a legacy observation without a token', () => {
    const ds = makeDs(['om_A']);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-new');
    noteTypeAheadDelivery(ds, 'om_A', 'write-new', { channel: 'adapter-write' });
    noteTypeAheadPromptTurn(ds, 'om_A');
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(ds.typeAheadWriteIdByTurnId).toBeUndefined();
  });

  it('preserves delivery tracking when prompt context is claimed before or after type_ahead_delivered', () => {
    const ds = makeDs([]);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-A');
    noteTypeAheadPromptTurn(ds, 'om_B', 'write-B');

    // Ordering 1 (Claude Code common case): UserPromptSubmit claims before writeInput confirms.
    markTypeAheadPromptClaimed(ds, 'om_A');
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_B']);
    expect(liveTypeAheadTurnIds(ds)).toEqual(['om_B', 'om_A']);
    noteTypeAheadDelivery(ds, 'om_A', 'write-A', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.get('om_A')).toEqual({ channel: 'adapter-write' });

    // Ordering 2: delivery arrives first, then UserPromptSubmit claims.
    noteTypeAheadDelivery(ds, 'om_B', 'write-B', { channel: 'adapter-write' });
    markTypeAheadPromptClaimed(ds, 'om_B');
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
    expect(liveTypeAheadTurnIds(ds)).toEqual(['om_A', 'om_B']);
    expect(ds.typeAheadDeliveryByTurnId?.get('om_B')).toEqual({ channel: 'adapter-write' });

    // Duplicate pre-write observation for the same physical write stays claimed and keeps receipt.
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-A');
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
    expect(ds.typeAheadDeliveryByTurnId?.get('om_A')).toEqual({ channel: 'adapter-write' });

    // Reconcile keeps claimed live turns out of unclaimed candidates while retaining receipts.
    reconcileTypeAheadPromptTurns(ds, ['om_A', 'om_B']);
    expect(ds.typeAheadPromptTurnIds).toEqual([]);
    expect(liveTypeAheadTurnIds(ds)).toEqual(['om_A', 'om_B']);
    expect(ds.typeAheadDeliveryByTurnId?.get('om_A')).toEqual({ channel: 'adapter-write' });

    // Dropping or promoting retires claimed state and blocks late receipts.
    dropTypeAheadPromptTurn(ds, 'om_A');
    expect(liveTypeAheadTurnIds(ds)).toEqual(['om_B']);
    noteTypeAheadDelivery(ds, 'om_A', 'write-A', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.has('om_A')).toBe(false);

    promoteTypeAheadPromptTurn(ds, 'om_B');
    expect(ds.typeAheadClaimedTurnIds).toBeUndefined();
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(ds.typeAheadWriteIdByTurnId).toBeUndefined();
  });

  it('resets claimed state and stale delivery on a new physical write of the same turn', () => {
    const ds = makeDs([]);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-1');
    markTypeAheadPromptClaimed(ds, 'om_A');
    noteTypeAheadDelivery(ds, 'om_A', 'write-1', { channel: 'adapter-write' });

    noteTypeAheadPromptTurn(ds, 'om_A', 'write-2');
    expect(ds.typeAheadPromptTurnIds).toEqual(['om_A']);
    expect(ds.typeAheadClaimedTurnIds).toBeUndefined();
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();

    // Old receipt is rejected; new receipt lands.
    noteTypeAheadDelivery(ds, 'om_A', 'write-1', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    noteTypeAheadDelivery(ds, 'om_A', 'write-2', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.get('om_A')).toEqual({ channel: 'adapter-write' });

    // An empty snapshot retires the projection and removes every claim
    // candidate, but does not race a retry by unlinking its sidecar. The next
    // admission atomically replaces the old envelope before claiming resumes.
    markTypeAheadPromptClaimed(ds, 'om_A');
    writePromptContext('s-queue', 'om_A', 'retry-context', 'ENV-RETRY');
    reconcileTypeAheadPromptTurns(ds, []);
    expect(ds.typeAheadClaimedTurnIds).toBeUndefined();
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(ds.typeAheadWriteIdByTurnId).toBeUndefined();
    expect(claimPromptContextAmongTurns('s-queue', ds.typeAheadPromptTurnIds,
      fingerprintPromptText('retry-context'), prefixOf('retry-context'))).toBeUndefined();
    writePromptContext('s-queue', 'om_A', 'retry-context', 'ENV-FRESH-RETRY');
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-3');
    expect(claim('s-queue', 'om_A', 'retry-context')).toBe('ENV-FRESH-RETRY');
  });

  it.each([false, true])('keeps a later retry sidecar across a stale empty snapshot (claimed=%s)', (wasClaimed) => {
    const ds = makeDs([]);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-old');
    if (wasClaimed) markTypeAheadPromptClaimed(ds, 'om_A');
    writePromptContext('s-queue', 'om_A', 'later-retry', 'ENV-LATER-RETRY');

    // A delayed empty snapshot still retires the old in-memory projection, but
    // it cannot know whether this file belongs to a retry admitted behind it.
    // Remove candidates, not the physical envelope.
    reconcileTypeAheadPromptTurns(ds, []);
    expect(liveTypeAheadTurnIds(ds) ?? []).not.toContain('om_A');
    expect(ds.typeAheadWriteIdByTurnId).toBeUndefined();
    expect(ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(claimPromptContextAmongTurns('s-queue', ds.typeAheadPromptTurnIds,
      fingerprintPromptText('later-retry'), prefixOf('later-retry'))).toBeUndefined();

    // The delayed retry observation can still claim its own envelope and land
    // its own delivery receipt; no stale context was kept and none was lost.
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-new');
    expect(claim('s-queue', 'om_A', 'later-retry')).toBe('ENV-LATER-RETRY');
    if (wasClaimed) markTypeAheadPromptClaimed(ds, 'om_A');
    noteTypeAheadDelivery(ds, 'om_A', 'write-new', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.get('om_A')).toEqual({ channel: 'adapter-write' });
  });

  it.each([false, true])('keeps a later retry sidecar across a delayed drop (claimed=%s)', (wasClaimed) => {
    const ds = makeDs([]);
    noteTypeAheadPromptTurn(ds, 'om_A', 'write-old');
    if (wasClaimed) markTypeAheadPromptClaimed(ds, 'om_A');
    writePromptContext('s-queue', 'om_A', 'retry-after-drop', 'ENV-AFTER-DROP');

    // The drop may have been emitted before this retry's admission, but it is
    // delivered afterwards. Retire only the old candidates, not the new file.
    dropTypeAheadPromptTurn(ds, 'om_A');
    expect(liveTypeAheadTurnIds(ds) ?? []).not.toContain('om_A');
    expect(claimPromptContextAmongTurns('s-queue', ds.typeAheadPromptTurnIds,
      fingerprintPromptText('retry-after-drop'), prefixOf('retry-after-drop'))).toBeUndefined();

    noteTypeAheadPromptTurn(ds, 'om_A', 'write-new');
    expect(claim('s-queue', 'om_A', 'retry-after-drop')).toBe('ENV-AFTER-DROP');
    if (wasClaimed) markTypeAheadPromptClaimed(ds, 'om_A');
    noteTypeAheadDelivery(ds, 'om_A', 'write-new', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.get('om_A')).toEqual({ channel: 'adapter-write' });
  });
});
