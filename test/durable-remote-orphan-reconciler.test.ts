import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { admitDurableLarkSession } from '../src/services/durable-session-primary.js';
import {
  durableRemoteOrphanOperationId,
  durableRemoteOrphanScanEpoch,
  parseDurableRemoteOrphanOperationId,
  scanDurableRemoteOrphans,
} from '../src/services/durable-remote-orphan-reconciler.js';
import { durableRemoteOrphanControlPartition } from '../src/services/durable-lark-session-control.js';
import { DURABLE_INBOX_LANE_SESSION_CONTROL } from '../src/services/durable-coordination.js';
import type { Session } from '../src/types.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seedRemoteSession(
  store: SqliteDurableCoordinationStore,
  session: Session,
  nowMs: number,
): Promise<void> {
  const facade = createDurableSessionFacade({ store, ownerId: 'seed-owner' });
  const admitted = await admitDurableLarkSession({
    facade,
    session,
    message: {
      eventId: `im.message.receive_v1:${session.larkAppId}:${session.rootMessageId}`,
      partitionKey: `lark-message-routing:${session.larkAppId}:${session.rootMessageId}`,
      larkAppId: session.larkAppId!,
      messageId: session.rootMessageId!,
      chatId: session.chatId,
      data: { message: { message_id: session.rootMessageId } },
      attempts: 1,
    },
  });
  expect(admitted.kind).toBe('committed');
  await facade.stop(nowMs ? 1_000 : 1_000);
}

describe('durable remote orphan reconciler', () => {
  it('parses current epoch-pinned and legacy revision-pinned operation ids', () => {
    const opId = durableRemoteOrphanOperationId({
      larkAppId: 'cli_app',
      sessionId: 'sess-1',
      generation: 3,
      epoch: 12,
    });
    expect(parseDurableRemoteOrphanOperationId(opId)).toEqual({ generation: 3, epoch: 12 });
    expect(parseDurableRemoteOrphanOperationId('trusted-host.remote-orphan:cli_app:sess-1:3:r7:e12')).toEqual({
      generation: 3,
      revision: 7,
      epoch: 12,
    });
    expect(parseDurableRemoteOrphanOperationId('other:prefix:1')).toBeUndefined();
  });

  it('enqueues orphan controls into isolated orphan partitions, skips recent/local sessions, and enforces per-scan budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-orphan-scan-'));
    dirs.push(dir);
    let clock = 1_700_000_000_000;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coord.sqlite'), { now: () => clock });

    const makeSession = (id: string, lastMessageAt: string): Session => ({
      sessionId: id,
      chatId: 'oc_chat',
      rootMessageId: `om_${id}`,
      larkAppId: 'cli_app',
      scope: 'thread',
      title: `Session ${id}`,
      workingDir: '/tmp',
      cliId: 'remote-runner',
      backendType: 'remote-runner',
      status: 'active',
      createdAt: lastMessageAt,
      lastMessageAt,
      remoteBackendState: {
        version: 1,
        provider: 'demo',
        generation: 1,
        remoteSessionId: `remote-${id}`,
      },
    } as Session);

    const oldIso = new Date(clock - 2 * 60 * 60_000).toISOString();
    const recentIso = new Date(clock - 5 * 60_000).toISOString();
    await seedRemoteSession(store, makeSession('s1', oldIso), clock);
    await seedRemoteSession(store, makeSession('s2', oldIso), clock);
    await seedRemoteSession(store, makeSession('s3', recentIso), clock);
    await seedRemoteSession(store, makeSession('s4', oldIso), clock);

    const first = await scanDurableRemoteOrphans({
      store,
      larkAppId: 'cli_app',
      ownerId: 'reconciler-1',
      hasLocalOwner: id => id === 's4',
      maxEnqueuePerScan: 1,
      recentActivityMs: 60 * 60_000,
      now: () => clock,
    });
    expect(first.enqueued).toBe(1);
    expect(first.deferred).toBe(true);

    const second = await scanDurableRemoteOrphans({
      store,
      larkAppId: 'cli_app',
      ownerId: 'reconciler-1',
      hasLocalOwner: id => id === 's4',
      maxEnqueuePerScan: 5,
      recentActivityMs: 60 * 60_000,
      now: () => clock,
    });
    expect(second.enqueued).toBe(1);
    expect(second.duplicates).toBe(1);
    expect(second.recent).toBe(1);

    const claim = await store.claimNextInbox({
      workerId: 'ctrl-worker',
      lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKeys: [durableRemoteOrphanControlPartition('cli_app', 's1')],
      leaseDurationMs: 30_000,
    });
    expect(claim?.event.eventId).toBe(durableRemoteOrphanOperationId({
      larkAppId: 'cli_app',
      sessionId: 's1',
      generation: 1,
      epoch: durableRemoteOrphanScanEpoch(clock, 's1'),
    }));
    await store.close();
  });
});
