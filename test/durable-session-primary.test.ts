// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
// 本文件有用例在 homedir()/temp 下建 SQLite 临时目录；2026-11-06 一次绕过 setupFiles 的全量运行里，
// 这些目录建在了真实的 ~/temp 下。
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import type {
  DurableSessionRecord,
  WriteSessionResult,
} from '../src/services/durable-coordination.js';
import {
  createDurableSessionFacade,
  type DurableSessionFacadeStore,
} from '../src/services/durable-session-facade.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import type { DurableLarkSessionControlClaim } from '../src/services/durable-lark-session-control.js';
import type { EffortTaskConfirmation } from '../src/services/codex-effort-task-state.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  admitDurableLarkSession,
  checkpointDurableLarkSession,
  claimDurableLarkActiveSession,
  commitDurableLarkBackgroundClose,
  commitDurableLarkSessionControl,
  commitDurableLarkRemoteSnapshot,
  durablePrimarySessionProjection,
  listValidDurablePrimarySessions,
  parseDurablePrimarySessionRecord,
} from '../src/services/durable-session-primary.js';

// SQLite 临时目录建在 homedir()/temp 下：HOME 不在本文件的测试围栏内就拒绝加载，一个文件都不写。
if (!isInsideDir(homedir(), process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run: HOME ${homedir()} is not inside the test fence`);
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    chatId: 'oc_chat',
    chatType: 'group',
    rootMessageId: 'om_root',
    scope: 'thread',
    title: 'Primary Session',
    status: 'active',
    createdAt: '2026-10-05T00:00:00.000Z',
    lastMessageAt: '2026-10-05T00:01:00.000Z',
    larkAppId: 'cli_test',
    ownerOpenId: 'ou_owner',
    workingDir: '/shared/project',
    dispatchInputReceipts: {
      om_previous: {
        rootMessageId: 'om_root',
        committedAt: '2026-10-05T00:00:30.000Z',
        workerGeneration: 2,
      },
    },
    ...overrides,
  };
}

function message(messageId: string): DurableLarkMessageClaim {
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: `im.message.receive_v1:cli_test:${messageId}`,
    partitionKey: 'lark-message-routing:cli_test:oc_chat',
    larkAppId: 'cli_test',
    messageId,
    attempts: 1,
    data: { message: { message_id: messageId } },
  };
}

function effortConfirmation(messageId: string): EffortTaskConfirmation {
  return {
    version: 1, messageId, inputHash: `hash-${messageId}`, effort: 'high',
    cliId: 'codex', nativeId: 'native-session-1', workerGeneration: 3, sessionWorkerGeneration: 3,
  };
}

function control(operationId: string, action: 'close' | 'resume'): DurableLarkSessionControlClaim {
  return {
    operationId,
    partitionKey: 'lark-session-control:cli_test:session-1',
    larkAppId: 'cli_test',
    action,
    sessionId: 'session-1',
    rootId: 'om_root',
    operatorOpenId: 'ou_operator',
    cardMessageId: 'om_card',
    attempts: 1,
    data: {},
  };
}

function fakeStore() {
  const records = new Map<string, DurableSessionRecord>();
  let epoch = 0;
  const store: DurableSessionFacadeStore = {
    acquireSessionLease: vi.fn(async input => ({
      kind: 'acquired',
      lease: {
        sessionKey: input.sessionKey,
        ownerId: input.ownerId,
        epoch: ++epoch,
        leaseUntil: 60_000,
      },
    })),
    renewSessionLease: vi.fn(),
    releaseSessionLease: vi.fn(async lease => ({ kind: 'applied', lease })),
    readSession: vi.fn(async sessionKey => records.get(sessionKey)),
    writeSession: vi.fn(async input => {
      const current = records.get(input.lease.sessionKey);
      if ((current?.revision ?? null) !== input.expectedRevision) {
        return { kind: 'conflict', current } as WriteSessionResult;
      }
      const record: DurableSessionRecord = {
        sessionKey: input.lease.sessionKey,
        revision: (current?.revision ?? 0) + 1,
        value: input.value,
        updatedAt: 10_000 + (current?.revision ?? 0),
      };
      records.set(record.sessionKey, record);
      return { kind: 'written', record } as WriteSessionResult;
    }),
  };
  return { store, records };
}

describe('durable primary Session admission', () => {
  it('merges canonical pending effort A with local-only pending effort B and synchronizes the local Session', async () => {
    mkdirSync(join(homedir(), 'temp'), { recursive: true });
    const root = mkdtempSync(join(homedir(), 'temp', 'durable-checkpoint-merge-pending-'));
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-merge-pending' });
    const canonicalPending = effortConfirmation('om_effort_a');
    const localPending = effortConfirmation('om_effort_b');
    try {
      await admitDurableLarkSession({
        facade, message: message('om_previous'),
        session: session({ codexEffortTaskConfirmations: [canonicalPending] }),
      });
      const local = session({ reasoningEffort: 'high', codexEffortTaskConfirmations: [localPending] });

      const checkpoint = await checkpointDurableLarkSession({
        facade, message: message('om_effort_b'), session: local,
      });

      expect(checkpoint).toMatchObject({ kind: 'checkpointed', record: { revision: 2 } });
      expect(checkpoint).not.toHaveProperty('receipt');
      const persisted = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(persisted.session.codexEffortTaskConfirmations).toEqual([canonicalPending, localPending]);
      expect(local.codexEffortTaskConfirmations).toEqual([canonicalPending, localPending]);
      expect(persisted.admissions.map(item => item.messageId)).toEqual(['om_previous']);
      expect(persisted.session.durablePrimaryInputCommits).toBeUndefined();
      expect(persisted.session.dispatchInputReceipts).not.toHaveProperty('om_effort_a');
      expect(persisted.session.dispatchInputReceipts).not.toHaveProperty('om_effort_b');
    } finally {
      await facade.stop();
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves canonical admitted effort A over local pending A and synchronizes the terminal without provider proof', async () => {
    mkdirSync(join(homedir(), 'temp'), { recursive: true });
    const root = mkdtempSync(join(homedir(), 'temp', 'durable-checkpoint-merge-terminal-'));
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-merge-terminal' });
    const pending = effortConfirmation('om_effort_a');
    try {
      const admitted = await admitDurableLarkSession({
        facade, message: message('om_effort_a'),
        session: session({ codexEffortTaskConfirmations: [pending] }),
      });
      expect(admitted).toMatchObject({ kind: 'committed', record: { revision: 1 } });
      const canonical = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      expect(canonical.session.codexEffortTaskConfirmations).toEqual([{ ...pending, terminal: 'admitted' }]);
      expect(canonical.session.durablePrimaryInputCommits).toBeUndefined();
      expect(canonical.session.dispatchInputReceipts).not.toHaveProperty('om_effort_a');

      const stalePending = effortConfirmation('om_effort_a');
      const local = session({ codexEffortTaskConfirmations: [stalePending] });
      expect(stalePending).not.toHaveProperty('terminal');
      const checkpoint = await checkpointDurableLarkSession({
        facade, message: message('om_effort_a'), session: local,
      });

      expect(checkpoint).toMatchObject({ kind: 'checkpointed', record: { revision: 2 } });
      expect(checkpoint).not.toHaveProperty('receipt');
      const persisted = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
      const terminal = [{ ...stalePending, terminal: 'admitted' }];
      expect(persisted.session.codexEffortTaskConfirmations).toEqual(terminal);
      expect(local.codexEffortTaskConfirmations).toEqual(terminal);
      expect(persisted.admissions).toEqual(canonical.admissions);
      expect(persisted.session.durablePrimaryInputCommits).toBeUndefined();
      expect(local.durablePrimaryInputCommits).toBeUndefined();
      expect(persisted.session.dispatchInputReceipts).not.toHaveProperty('om_effort_a');
    } finally {
      await facade.stop();
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checkpoints an active Session in SQLite without admitting the pending task', async () => {
    mkdirSync(join(homedir(), 'temp'), { recursive: true });
    const root = mkdtempSync(join(homedir(), 'temp', 'durable-primary-checkpoint-'));
    const store = new SqliteDurableCoordinationStore(join(root, 'coordination.db'));
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-owner' });
    try {
      await admitDurableLarkSession({ facade, message: message('om_previous'), session: session() });
      await commitDurableLarkSessionControl({
        facade,
        control: control('card.action.trigger:cli_test:evt_resume', 'resume'),
        session: session(),
        result: { status: 'active' },
      });
      const before = await store.readSession('om_root::cli_test');
      if (!before) throw new Error('expected initial primary Session');
      const updated = session({ reasoningEffort: 'high' });

      const checkpoint = await checkpointDurableLarkSession({
        facade, message: message('om_pending_task'), session: updated,
      });
      expect(checkpoint).toMatchObject({ kind: 'checkpointed', record: { revision: 3 } });
      expect(checkpoint).not.toHaveProperty('receipt');
      const after = await store.readSession('om_root::cli_test');
      expect(after?.value).toEqual({
        ...before.value as Record<string, unknown>,
        session: updated,
      });
      expect(parseDurablePrimarySessionRecord(after!)).toMatchObject({
        session: { reasoningEffort: 'high' },
        admission: { messageId: 'om_previous' },
        admissions: [{ messageId: 'om_previous' }],
        controls: [{ action: 'resume' }],
      });
    } finally {
      await facade.stop();
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not checkpoint a missing, inactive, replaced, or corrupt primary Session', async () => {
    for (const canonical of [
      undefined,
      session({ status: 'closed' }),
      session({ sessionId: 'session-successor' }),
      session({ rootMessageId: 'om_corrupt_anchor' }),
    ]) {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-fail-closed' });
      if (canonical) {
        const projected = durablePrimarySessionProjection(canonical, message('om_previous'));
        records.set('om_root::cli_test', {
          sessionKey: 'om_root::cli_test', revision: 1, value: projected.value, updatedAt: 1,
        });
      }
      const before = records.get('om_root::cli_test');
      try {
        await expect(checkpointDurableLarkSession({
          facade, message: message('om_pending_task'), session: session({ reasoningEffort: 'high' }),
        })).rejects.toThrow(/checkpoint|mismatched routing identity/);
        expect(store.writeSession).not.toHaveBeenCalled();
        expect(records.get('om_root::cli_test')).toEqual(before);
      } finally {
        await facade.stop();
      }
    }
  });

  it('rejects a facade current record belonging to another stable Session key', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-key-identity' });
    const projected = durablePrimarySessionProjection(session({ rootMessageId: 'om_other' }), message('om_previous'));
    const current: DurableSessionRecord = {
      sessionKey: projected.sessionKey, revision: 1, value: projected.value, updatedAt: 1,
    };
    records.set('om_root::cli_test', current);

    await expect(checkpointDurableLarkSession({
      facade, message: message('om_pending_task'), session: session({ reasoningEffort: 'high' }),
    })).rejects.toThrow(/checkpoint.*changed before write/);
    expect(store.writeSession).not.toHaveBeenCalled();
    expect(records.get('om_root::cli_test')).toEqual(current);
    await facade.stop();
  });

  it('rejects checkpoint identity changes before entering the durable write lane', async () => {
    const { store } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-identity' });
    try {
      await expect(checkpointDurableLarkSession({
        facade, message: message('om_pending_task'), session: session({ larkAppId: 'cli_other' }),
      })).rejects.toThrow(/does not belong/);
      await expect(checkpointDurableLarkSession({
        facade, message: message('om_pending_task'), session: session({ status: 'closed' }),
      })).rejects.toThrow(/checkpoint.*active/);
      await expect(checkpointDurableLarkSession({
        facade, message: { ...message('om_pending_task'), larkAppId: '' }, session: session(),
      })).rejects.toThrow(/checkpoint.*larkAppId/);
      expect(store.acquireSessionLease).not.toHaveBeenCalled();
      expect(store.writeSession).not.toHaveBeenCalled();
    } finally {
      await facade.stop();
    }
  });

  it('preserves the canonical snapshot when checkpoint loses distributed fencing', async () => {
    mkdirSync(join(homedir(), 'temp'), { recursive: true });
    const root = mkdtempSync(join(homedir(), 'temp', 'durable-checkpoint-fencing-'));
    const path = join(root, 'coordination.db');
    const ownerStore = new SqliteDurableCoordinationStore(path);
    const peerStore = new SqliteDurableCoordinationStore(path);
    const owner = createDurableSessionFacade({ store: ownerStore, ownerId: 'checkpoint-live-owner' });
    const peer = createDurableSessionFacade({ store: peerStore, ownerId: 'checkpoint-contender' });
    try {
      await admitDurableLarkSession({ facade: owner, message: message('om_previous'), session: session() });
      const before = await ownerStore.readSession('om_root::cli_test');
      await expect(checkpointDurableLarkSession({
        facade: peer, message: message('om_pending_task'), session: session({ reasoningEffort: 'high' }),
      })).resolves.toMatchObject({ kind: 'occupied', ownerId: 'checkpoint-live-owner' });
      expect(await peerStore.readSession('om_root::cli_test')).toEqual(before);
    } finally {
      await Promise.all([owner.stop(), peer.stop()]);
      await Promise.all([ownerStore.close(), peerStore.close()]);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('freezes checkpoint state and identity before waiting in the exact write lane', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-frozen' });
    await admitDurableLarkSession({ facade, message: message('om_previous'), session: session() });
    const before = records.get('om_root::cli_test');
    let unblockRead!: (value: DurableSessionRecord | undefined) => void;
    vi.mocked(store.readSession).mockImplementationOnce(() => new Promise(resolve => {
      unblockRead = resolve;
    }));
    const mutable = session({ reasoningEffort: 'high' });
    const saved = checkpointDurableLarkSession({
      facade, message: message('om_pending_task'), session: mutable,
    });
    mutable.sessionId = 'mutated-session';
    mutable.rootMessageId = 'om_mutated';
    mutable.larkAppId = 'cli_mutated';
    mutable.reasoningEffort = 'low';
    await Promise.resolve();
    unblockRead(before);
    await expect(saved).resolves.toMatchObject({ kind: 'checkpointed' });
    expect(parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!)).toMatchObject({
      session: { sessionId: 'session-1', rootMessageId: 'om_root', larkAppId: 'cli_test', reasoningEffort: 'high' },
      admissions: [{ messageId: 'om_previous' }],
    });
    expect(records.has('om_mutated::cli_mutated')).toBe(false);
    await facade.stop();
  });

  it('preserves the exact legacy envelope when checkpointing a pre-history record', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'checkpoint-legacy' });
    const projected = durablePrimarySessionProjection(session(), message('om_previous'));
    const value = projected.value as Record<string, unknown>;
    delete value.admissions;
    records.set(projected.sessionKey, { sessionKey: projected.sessionKey, revision: 1, value: projected.value, updatedAt: 1 });
    const updated = session({ reasoningEffort: 'high' });

    await expect(checkpointDurableLarkSession({
      facade, message: message('om_pending_task'), session: updated,
    })).resolves.toMatchObject({ kind: 'checkpointed' });
    expect(records.get(projected.sessionKey)?.value).toEqual({ ...value, session: updated });
    expect(records.get(projected.sessionKey)?.value).not.toHaveProperty('admissions');
    expect(records.get(projected.sessionKey)?.value).not.toHaveProperty('controls');
    await facade.stop();
  });

  it('round-trips the full persisted Session and its canonical admission identity', () => {
    const projected = durablePrimarySessionProjection(session({
      durablePrimaryInputCommits: [{
        version: 1,
        turnId: 'om_current',
        workerGeneration: 3,
        dispatchAttempt: 2,
        committedAt: '2026-10-05T00:00:45.000Z',
      }],
    }), message('om_current'));
    const record: DurableSessionRecord = {
      sessionKey: projected.sessionKey,
      revision: 1,
      value: projected.value,
      updatedAt: 10_000,
    };

    expect(projected.sessionKey).toBe('om_root::cli_test');
    expect(parseDurablePrimarySessionRecord(record)).toMatchObject({
      session: {
        sessionId: 'session-1',
        ownerOpenId: 'ou_owner',
        workingDir: '/shared/project',
        dispatchInputReceipts: { om_previous: { workerGeneration: 2 } },
        durablePrimaryInputCommits: [{
          turnId: 'om_current',
          workerGeneration: 3,
          dispatchAttempt: 2,
        }],
      },
      admission: {
        eventId: 'im.message.receive_v1:cli_test:om_current',
        partitionKey: 'lark-message-routing:cli_test:oc_chat',
        messageId: 'om_current',
      },
      admissions: [{ messageId: 'om_current' }],
    });
  });

  it('reads a version-1 primary record written before admission history was added', () => {
    const projected = durablePrimarySessionProjection(session(), message('om_legacy'));
    const value = projected.value as Record<string, unknown>;
    delete value.admissions;
    const parsed = parseDurablePrimarySessionRecord({
      sessionKey: projected.sessionKey,
      revision: 1,
      value: projected.value,
      updatedAt: 10_000,
    });
    expect(parsed.admissions).toEqual([parsed.admission]);
  });

  it('commits concurrent events as exact FIFO revisions and mints event-bound receipts', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-session-boot' });

    const first = admitDurableLarkSession({ facade, message: message('om_1'), session: session() });
    const second = admitDurableLarkSession({
      facade,
      message: message('om_2'),
      session: session({ lastMessageAt: '2026-10-05T00:02:00.000Z' }),
    });
    await expect(first).resolves.toMatchObject({
      kind: 'committed',
      receipt: { eventId: 'im.message.receive_v1:cli_test:om_1', sessionEpoch: 1, sessionRevision: 1 },
      record: { revision: 1 },
    });
    await expect(second).resolves.toMatchObject({
      kind: 'committed',
      receipt: { eventId: 'im.message.receive_v1:cli_test:om_2', sessionEpoch: 2, sessionRevision: 2 },
      record: { revision: 2 },
    });
    expect(store.writeSession).toHaveBeenCalledTimes(2);
    expect(parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!))
      .toMatchObject({
        admission: { messageId: 'om_2' },
        admissions: [{ messageId: 'om_1' }, { messageId: 'om_2' }],
      });
    await facade.stop();
  });

  it('keeps the earlier turn admission after a type-ahead turn commits', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-type-ahead-boot' });

    await admitDurableLarkSession({ facade, message: message('om_n'), session: session() });
    await admitDurableLarkSession({
      facade,
      message: message('om_n_plus_1'),
      session: session({ lastMessageAt: '2026-10-05T00:02:00.000Z' }),
    });

    const parsed = parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!);
    expect(parsed.admissions.find(entry => entry.messageId === 'om_n')).toMatchObject({
      eventId: 'im.message.receive_v1:cli_test:om_n',
    });
    expect(parsed.admissions.find(entry => entry.messageId === 'om_n_plus_1')).toMatchObject({
      eventId: 'im.message.receive_v1:cli_test:om_n_plus_1',
    });
    await facade.stop();
  });

  it('commits lifecycle controls without losing admission history and preserves them on later turns', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-control-boot' });
    await admitDurableLarkSession({ facade, message: message('om_1'), session: session() });

    await expect(commitDurableLarkSessionControl({
      facade,
      control: control('card.action.trigger:cli_test:evt_close', 'close'),
      session: session({ status: 'closed', closedAt: '2026-10-05T00:03:00.000Z' }),
      result: { status: 'closed' },
    })).resolves.toMatchObject({ kind: 'committed', record: { revision: 2 } });
    let parsed = parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!);
    expect(parsed).toMatchObject({
      session: { status: 'closed' },
      admissions: [{ messageId: 'om_1' }],
      controls: [{
        operationId: 'card.action.trigger:cli_test:evt_close',
        action: 'close',
        result: { status: 'closed' },
      }],
    });

    await admitDurableLarkSession({
      facade,
      message: message('om_2'),
      session: session({ lastMessageAt: '2026-10-05T00:04:00.000Z' }),
    });
    parsed = parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!);
    expect(parsed.admissions.map(entry => entry.messageId)).toEqual(['om_1', 'om_2']);
    expect(parsed.controls.map(entry => entry.operationId)).toEqual([
      'card.action.trigger:cli_test:evt_close',
    ]);
    await facade.stop();
  });

  it('refuses to replace an active canonical Session with a different session id', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-owner-fence' });
    await admitDurableLarkSession({ facade, message: message('om_1'), session: session() });

    await expect(admitDurableLarkSession({
      facade,
      message: message('om_2'),
      session: session({ sessionId: 'session-2' }),
    })).rejects.toThrow(/active canonical Session/);

    expect(parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!)).toMatchObject({
      session: { sessionId: 'session-1', status: 'active' },
      admissions: [{ messageId: 'om_1' }],
      controls: [],
    });
    await facade.stop();
  });

  it('starts a clean canonical history when a closed Session is replaced at the same anchor', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-closed-successor' });
    await admitDurableLarkSession({
      facade,
      message: message('om_old'),
      session: session({ status: 'closed', closedAt: '2026-10-05T00:02:00.000Z' }),
    });
    await commitDurableLarkSessionControl({
      facade,
      control: control('card.action.trigger:cli_test:evt_close_old', 'close'),
      session: session({ status: 'closed', closedAt: '2026-10-05T00:02:00.000Z' }),
      result: { status: 'closed' },
    });

    await expect(admitDurableLarkSession({
      facade,
      message: message('om_new'),
      session: session({ sessionId: 'session-2' }),
    })).resolves.toMatchObject({ kind: 'committed' });

    expect(parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!)).toMatchObject({
      session: { sessionId: 'session-2', status: 'active' },
      admissions: [{ messageId: 'om_new' }],
      controls: [],
    });
    await facade.stop();
  });

  it('bounds admission history while retaining the newest 64 turns', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-bounded-boot' });

    for (let index = 0; index < 65; index += 1) {
      await admitDurableLarkSession({
        facade,
        message: message(`om_${index}`),
        session: session({ lastMessageAt: `2026-10-05T00:02:${String(index).padStart(2, '0')}.000Z` }),
      });
    }

    const parsed = parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!);
    expect(parsed.admissions).toHaveLength(64);
    expect(parsed.admissions[0]?.messageId).toBe('om_1');
    expect(parsed.admissions.at(-1)?.messageId).toBe('om_64');
    await facade.stop();
  });

  it('accepts the durable identity of a message-updated first-mention turn', () => {
    const updated: DurableLarkMessageClaim = {
      ...message('om_edited'),
      eventType: 'lark.im.message.updated_v1',
      eventId: 'im.message.updated_v1:cli_test:evt_edit_1',
    };
    const projected = durablePrimarySessionProjection(session(), updated);
    expect(parseDurablePrimarySessionRecord({
      sessionKey: projected.sessionKey,
      revision: 1,
      value: projected.value,
      updatedAt: 10_000,
    }).admission).toMatchObject({
      eventId: 'im.message.updated_v1:cli_test:evt_edit_1',
      messageId: 'om_edited',
    });
  });

  it('forces a new revision for a retried exact event and keeps sensitive Session fields out of the receipt', async () => {
    const { store } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'primary-session-boot' });
    const input = { facade, message: message('om_retry'), session: session() };

    const first = await admitDurableLarkSession(input);
    const retry = await admitDurableLarkSession(input);
    expect(first).toMatchObject({ kind: 'committed', receipt: { sessionRevision: 1 } });
    expect(retry).toMatchObject({ kind: 'committed', receipt: { sessionRevision: 2 } });
    if (retry.kind !== 'committed') throw new Error('expected committed retry');
    expect(JSON.stringify(retry.receipt)).not.toContain('ou_owner');
    expect(JSON.stringify(retry.receipt)).not.toContain('/shared/project');
    expect(JSON.stringify(retry.receipt)).not.toContain('Primary Session');
    await facade.stop();
  });

  it('claims an unchanged active canonical Session under a fresh exact revision', async () => {
    const { store, records } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'takeover-owner' });
    await admitDurableLarkSession({ facade, message: message('om_initial'), session: session() });

    await expect(claimDurableLarkActiveSession({
      facade,
      sessionKey: 'om_root::cli_test',
      expectedSessionId: 'session-1',
      expectedLarkAppId: 'cli_test',
    })).resolves.toMatchObject({
      kind: 'claimed',
      session: { sessionId: 'session-1', status: 'active' },
      record: { revision: 2 },
      lease: { ownerId: 'takeover-owner' },
    });
    expect(parseDurablePrimarySessionRecord(records.get('om_root::cli_test')!)).toMatchObject({
      session: { sessionId: 'session-1', status: 'active' },
      admissions: [{ messageId: 'om_initial' }],
    });
    await facade.stop();
  });

  it('does not materialize ownership when another owner still holds the Session lease', async () => {
    const { store } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'takeover-contender' });
    vi.mocked(store.acquireSessionLease).mockResolvedValueOnce({
      kind: 'occupied',
      ownerId: 'live-owner',
      epoch: 4,
      leaseUntil: 90_000,
    });

    await expect(claimDurableLarkActiveSession({
      facade,
      sessionKey: 'om_root::cli_test',
      expectedSessionId: 'session-1',
      expectedLarkAppId: 'cli_test',
    })).resolves.toEqual({
      kind: 'occupied',
      ownerId: 'live-owner',
      epoch: 4,
      leaseUntil: 90_000,
      coalescedCount: 1,
    });
    expect(store.readSession).not.toHaveBeenCalled();
    expect(store.writeSession).not.toHaveBeenCalled();
    await facade.stop();
  });

  it('fails closed when the canonical Session changed before takeover claim', async () => {
    const { store } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'takeover-stale-reader' });
    await admitDurableLarkSession({ facade, message: message('om_closed'), session: session({
      status: 'closed',
      closedAt: '2026-10-05T00:02:00.000Z',
    }) });

    await expect(claimDurableLarkActiveSession({
      facade,
      sessionKey: 'om_root::cli_test',
      expectedSessionId: 'session-1',
      expectedLarkAppId: 'cli_test',
    })).rejects.toThrow(/changed before claim/);
    await facade.stop();
  });

  it('rejects mismatched app and corrupted restore identities', () => {
    expect(() => durablePrimarySessionProjection(
      session({ larkAppId: 'cli_other' }),
      message('om_current'),
    )).toThrow(/does not belong/);

    const projected = durablePrimarySessionProjection(session(), message('om_current'));
    expect(() => parseDurablePrimarySessionRecord({
      sessionKey: 'om_other::cli_test',
      revision: 1,
      value: projected.value,
      updatedAt: 1,
    })).toThrow(/mismatched routing identity/);
  });

  it('remote snapshots propagate recovered-marker resolution and terminal owner removal', async () => {
    const { store } = fakeStore();
    const facade = createDurableSessionFacade({ store, ownerId: 'remote-snapshot' });
    const caller = { requestUserOpenId: 'ou_user', requestLarkAppId: 'cli_test', senderType: 'user' as const };
    const failedAt = '2026-10-05T00:02:00.000Z';
    const canonical = session({
      cliId: 'remote-runner', backendType: 'remote-runner',
      remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
      lastFailedTurn: {
        turnId: 'om_recovered', failedAt, status: 'ambiguous', userPrompt: 'work', cliInput: 'work',
        retryCount: 0, recoveredRemoteTurn: true,
      },
      activeTurnOwners: [
        { turnId: 'om_done', caller, recordedAtMs: 1 },
        { turnId: 'om_running', caller, recordedAtMs: 2 },
      ],
    });
    await admitDurableLarkSession({ facade, message: message('om_root'), session: canonical });
    const mixedVersion = session({ ...canonical, activeTurnOwners: undefined });
    await commitDurableLarkRemoteSnapshot({ facade, session: mixedVersion });
    expect(parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!)
      .session.activeTurnOwners?.map(owner => owner.turnId)).toEqual(['om_done', 'om_running']);
    const resolved = session({
      ...canonical,
      lastFailedTurn: {
        turnId: 'om_recovered', failedAt, status: 'ambiguous', userPrompt: 'work', cliInput: 'work', retryCount: 0,
      },
      activeTurnOwners: [{ turnId: 'om_running', caller, recordedAtMs: 2 }],
    });
    const committed = await commitDurableLarkRemoteSnapshot({ facade, session: resolved });
    expect(committed.kind).toBe('committed');
    let persisted = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
    expect(persisted.session.lastFailedTurn?.recoveredRemoteTurn).toBeUndefined();
    expect(persisted.session.lastFailedTurn?.turnId).toBe('om_recovered');
    expect(persisted.session.activeTurnOwners?.map(owner => owner.turnId)).toEqual(['om_running']);

    const drained = session({ ...resolved, lastFailedTurn: undefined, activeTurnOwners: [] });
    await commitDurableLarkRemoteSnapshot({ facade, session: drained });
    persisted = parseDurablePrimarySessionRecord((await store.readSession('om_root::cli_test'))!);
    expect(persisted.session.lastFailedTurn).toMatchObject({ turnId: 'om_recovered' });
    expect(persisted.session.lastFailedTurn?.recoveredRemoteTurn).toBeUndefined();
    expect(persisted.session.activeTurnOwners).toBeUndefined();
    await facade.stop();
  });

  it('quarantines a malformed legacy row without hiding valid Dashboard rows', () => {
    const projected = durablePrimarySessionProjection(session(), message('om_current'));
    const valid: DurableSessionRecord = {
      sessionKey: projected.sessionKey,
      revision: 1,
      value: projected.value,
      updatedAt: 1,
    };
    const invalid: DurableSessionRecord = {
      ...valid,
      sessionKey: 'om_stale_legacy::cli_test',
    };
    const onInvalid = vi.fn();

    expect(listValidDurablePrimarySessions(
      [invalid, valid],
      'cli_test',
      onInvalid,
    )).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
    expect(onInvalid).toHaveBeenCalledWith(invalid, expect.any(Error));
  });

  it('releases the Session lease after background close commits or finds canonical already closed', async () => {
    const tempBase = join(homedir(), 'temp');
    mkdirSync(tempBase, { recursive: true });
    const dir = mkdtempSync(join(tempBase, 'botmux-bg-close-lease-'));
    try {
      const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 100 });
      const facade = createDurableSessionFacade({
        store,
        ownerId: 'bg-close-owner',
        keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
      });
      const activeSession = session();
      await admitDurableLarkSession({ facade, message: message('om_bg_close'), session: activeSession });
      expect(facade.ownsLease('om_root::cli_test')).toBe(true);

      const closed = { ...activeSession, status: 'closed' as const, closedAt: '2026-10-09T00:05:00.000Z' };
      const committed = await commitDurableLarkBackgroundClose({
        facade,
        session: closed,
        reason: 'group-idle-close',
      });
      expect(committed.kind).toBe('committed');
      expect(facade.ownsLease('om_root::cli_test')).toBe(false);
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();

      // Re-running after canonical is already closed must not leak or renew a lease.
      const repeated = await commitDurableLarkBackgroundClose({
        facade,
        session: closed,
        reason: 'group-idle-close',
      });
      expect(repeated).toEqual({ kind: 'not_applicable', reason: 'canonical Session is already closed' });
      expect(facade.ownsLease('om_root::cli_test')).toBe(false);
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
      await facade.stop();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases a pre-held lane when a late background close finds a successor canonical Session', async () => {
    const tempBase = join(homedir(), 'temp');
    mkdirSync(tempBase, { recursive: true });
    const dir = mkdtempSync(join(tempBase, 'botmux-bg-close-replaced-'));
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const makeFacade = (ownerId: string) => createDurableSessionFacade({
      store,
      ownerId,
      leaseDurationMs: 1_000,
      keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
    });
    const a = makeFacade('bg-close-old-owner');
    const b = makeFacade('bg-close-successor-owner');
    try {
      const old = session({ sessionId: 'session-old' });
      await admitDurableLarkSession({ facade: a, message: message('om_old'), session: old });
      expect(a.ownsLease('om_root::cli_test')).toBe(true);

      // A is suspended past its lease expiry while B closes the old row, admits
      // a successor, and releases the lane. A's in-memory lane still remembers
      // its old lease when the late local close finally runs.
      now = 5_000;
      const closedOld = { ...old, status: 'closed' as const, closedAt: '2026-10-05T00:05:00.000Z' };
      expect(await commitDurableLarkBackgroundClose({ facade: b, session: closedOld, reason: 'takeover' }))
        .toMatchObject({ kind: 'committed' });
      await admitDurableLarkSession({
        facade: b,
        message: message('om_successor'),
        session: session({ sessionId: 'session-successor' }),
      });
      expect(await b.releaseLease('om_root::cli_test')).toBe(true);

      expect(await commitDurableLarkBackgroundClose({ facade: a, session: closedOld, reason: 'late-close' }))
        .toEqual({ kind: 'not_applicable', reason: 'canonical Session was replaced' });
      expect(a.ownsLease('om_root::cli_test')).toBe(false);
      expect(await store.readSessionLease('om_root::cli_test')).toBeUndefined();
      const acquired = await store.acquireSessionLease({
        sessionKey: 'om_root::cli_test', ownerId: 'bg-close-third-owner', leaseDurationMs: 1_000,
      });
      expect(acquired.kind).toBe('acquired');
      if (acquired.kind === 'acquired') await store.releaseSessionLease(acquired.lease);
    } finally {
      a.terminate();
      b.terminate();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
