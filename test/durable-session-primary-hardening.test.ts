// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import type {
  DurableCoordinationStore,
  DurableSessionRecord,
  SessionLease,
  WriteSessionResult,
} from '../src/services/durable-coordination.js';
import {
  createDurableSessionFacade,
  type DurableSessionFacade,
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
  commitDurableLarkRemoteSnapshot,
  commitDurableLarkSessionControl,
  commitDurableLarkSessionControlAtomic,
  durablePrimarySessionProjection,
  parseDurablePrimarySessionRecord,
  successorPrimarySessionValue,
} from '../src/services/durable-session-primary.js';

if (!isInsideDir(homedir(), process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run: HOME ${homedir()} is not inside the test fence`);
}

function makeSession(overrides: Partial<Session> = {}): Session {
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
    ...overrides,
  };
}

function makeMessage(messageId: string, overrides: Partial<DurableLarkMessageClaim> = {}): DurableLarkMessageClaim {
  const larkAppId = overrides.larkAppId ?? 'cli_test';
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: `im.message.receive_v1:${larkAppId}:${messageId}`,
    partitionKey: `lark-message-routing:${larkAppId}:oc_chat`,
    larkAppId,
    messageId,
    attempts: 1,
    data: { message: { message_id: messageId } },
    ...overrides,
  };
}

function makeEffort(messageId: string, overrides: Partial<EffortTaskConfirmation> = {}): EffortTaskConfirmation {
  return {
    version: 1,
    messageId,
    inputHash: `hash-${messageId}`,
    effort: 'high',
    cliId: 'codex',
    nativeId: 'native-session-1',
    workerGeneration: 3,
    sessionWorkerGeneration: 3,
    ...overrides,
  };
}

function makeControl(
  operationId: string,
  action: DurableLarkSessionControlClaim['action'],
  overrides: Partial<DurableLarkSessionControlClaim> = {},
): DurableLarkSessionControlClaim {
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
    ...overrides,
  };
}

function makeRuntimeContract(
  sessionId: string,
  revision: number,
  lifecycle: 'running' | 'closed',
): NonNullable<Session['sessionRuntimeContract']> {
  return {
    version: 1,
    session: {
      ref: {
        sessionId,
        larkAppId: 'cli_test',
        scope: 'thread',
        anchorId: 'om_root',
      },
      lifecycle,
      revision,
      generation: 1,
      updatedAt: '2026-10-05T00:05:00.000Z',
    },
    turns: [],
    controls: [],
  } as unknown as NonNullable<Session['sessionRuntimeContract']>;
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
    readSession: vi.fn(async key => records.get(key)),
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

function withSqliteTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const base = join(homedir(), 'temp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function coalescedFacade(record: DurableSessionRecord, coalescedCount = 2): DurableSessionFacade {
  const lease: SessionLease = {
    sessionKey: record.sessionKey,
    ownerId: 'coalesced-owner',
    epoch: 1,
    leaseUntil: 60_000,
  };
  return {
    ownerId: 'coalesced-owner',
    ownsLease: () => true,
    write: vi.fn(async () => ({ kind: 'written' as const, lease, record, coalescedCount })),
    writeExact: vi.fn(async () => ({ kind: 'written' as const, lease, record, coalescedCount })),
    writeExactFromCurrent: vi.fn(async (_key, buildValue) => {
      const nextValue = buildValue(record);
      return {
        kind: 'written' as const,
        lease,
        record: { ...record, revision: record.revision + 1, value: nextValue },
        coalescedCount,
      };
    }),
    releaseLease: vi.fn(async () => true),
    stop: vi.fn(async () => ({ kind: 'stopped' as const, pendingSessionKeys: [], unreleasedSessionKeys: [] })),
    terminate: vi.fn(),
  };
}

describe('durable-session-primary hardening', () => {
  describe('commitDurableLarkRemoteSnapshot lease release and monotonicity', () => {
    it('releases pre-held lease when a delayed remote snapshot encounters a replaced successor session', async () => {
      await withSqliteTempDir('botmux-remote-snap-replaced-', async dir => {
        let now = 100;
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
        const makeFacade = (ownerId: string) => createDurableSessionFacade({
          store,
          ownerId,
          leaseDurationMs: 1_000,
          keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
        });
        const a = makeFacade('owner-a');
        const b = makeFacade('owner-b');
        const key = 'om_root::cli_test';
        try {
          const oldSession = makeSession({
            sessionId: 'session-old',
            remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
          });
          await admitDurableLarkSession({ facade: a, message: makeMessage('om_old'), session: oldSession });
          expect(a.ownsLease(key)).toBe(true);

          // Node A stalls past lease expiry while node B closes the old row, admits
          // a successor, and releases the lane.
          now = 5_000;
          await commitDurableLarkBackgroundClose({
            facade: b,
            session: { ...oldSession, status: 'closed', closedAt: '2026-10-05T00:05:00.000Z' },
            reason: 'takeover-close',
          });
          await admitDurableLarkSession({
            facade: b,
            message: makeMessage('om_successor'),
            session: makeSession({ sessionId: 'session-successor' }),
          });
          expect(await b.releaseLease(key)).toBe(true);

          const res = await commitDurableLarkRemoteSnapshot({
            facade: a,
            session: {
              ...oldSession,
              remoteBackendState: { version: 1, provider: 'demo', generation: 3, remoteSessionId: 'rs-3' },
            },
          });
          expect(res).toEqual({ kind: 'not_applicable', reason: 'canonical Session was replaced' });
          expect(a.ownsLease(key)).toBe(false);
          expect(await store.readSessionLease(key)).toBeUndefined();

          const acquired = await store.acquireSessionLease({
            sessionKey: key,
            ownerId: 'owner-c',
            leaseDurationMs: 1_000,
          });
          expect(acquired.kind).toBe('acquired');
          if (acquired.kind === 'acquired') await store.releaseSessionLease(acquired.lease);
        } finally {
          a.terminate();
          b.terminate();
          await store.close();
        }
      });
    });

    it('releases lease when canonical is missing or closed, but preserves lease when only local generation lags', async () => {
      await withSqliteTempDir('botmux-remote-snap-states-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 1_000 });
        const facade = createDurableSessionFacade({
          store,
          ownerId: 'owner-snap',
          leaseDurationMs: 10_000,
          keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
        });
        const key = 'om_root::cli_test';
        try {
          // 1) Missing canonical record -> release lease
          const missing = await commitDurableLarkRemoteSnapshot({
            facade,
            session: makeSession({
              remoteBackendState: { version: 1, provider: 'demo', generation: 1, remoteSessionId: 'rs-1' },
            }),
          });
          expect(missing).toEqual({ kind: 'not_applicable', reason: 'canonical Session is missing' });
          expect(facade.ownsLease(key)).toBe(false);
          expect(await store.readSessionLease(key)).toBeUndefined();

          // 2) Same active session, lagging local generation -> keep lease alive
          await admitDurableLarkSession({
            facade,
            message: makeMessage('om_gen5'),
            session: makeSession({
              remoteBackendState: { version: 1, provider: 'demo', generation: 5, remoteSessionId: 'rs-5' },
            }),
          });
          expect(facade.ownsLease(key)).toBe(true);
          const lagging = await commitDurableLarkRemoteSnapshot({
            facade,
            session: makeSession({
              remoteBackendState: { version: 1, provider: 'demo', generation: 3, remoteSessionId: 'rs-3' },
            }),
          });
          expect(lagging).toEqual({
            kind: 'not_applicable',
            reason: 'local remote lineage is behind the canonical record',
          });
          expect(facade.ownsLease(key)).toBe(true);
          expect(await store.readSessionLease(key)).toBeDefined();

          // 3) Closed canonical record -> release lease
          await commitDurableLarkSessionControl({
            facade,
            control: makeControl('ctrl-close', 'close'),
            session: makeSession({ status: 'closed', closedAt: '2026-10-05T00:06:00.000Z' }),
            result: { status: 'closed' },
          });
          const closed = await commitDurableLarkRemoteSnapshot({
            facade,
            session: makeSession({
              status: 'active',
              remoteBackendState: { version: 1, provider: 'demo', generation: 6, remoteSessionId: 'rs-6' },
            }),
          });
          expect(closed).toEqual({ kind: 'not_applicable', reason: 'canonical Session is not active' });
          expect(facade.ownsLease(key)).toBe(false);
          expect(await store.readSessionLease(key)).toBeUndefined();
        } finally {
          facade.terminate();
          await store.close();
        }
      });
    });

    it('rejects non-integer or negative remoteBackendState.generation before acquiring a lease', async () => {
      const { store } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-invalid-gen' });
      try {
        for (const badGeneration of [-1, 1.5, Number.NaN]) {
          await expect(commitDurableLarkRemoteSnapshot({
            facade,
            session: makeSession({
              remoteBackendState: {
                version: 1,
                provider: 'demo',
                generation: badGeneration,
                remoteSessionId: 'rs-bad',
              },
            }),
          })).rejects.toThrow(/generation/);
        }
        expect(store.acquireSessionLease).not.toHaveBeenCalled();
        expect(store.writeSession).not.toHaveBeenCalled();
      } finally {
        await facade.stop();
      }
    });

    it('fails closed when remote snapshot write reports unexpected coalescing', async () => {
      const base = makeSession({
        remoteBackendState: { version: 1, provider: 'demo', generation: 1, remoteSessionId: 'rs-1' },
      });
      const projected = durablePrimarySessionProjection(base, makeMessage('om_1'));
      const record: DurableSessionRecord = {
        sessionKey: projected.sessionKey,
        revision: 1,
        value: projected.value,
        updatedAt: 1,
      };
      const facade = coalescedFacade(record, 2);
      await expect(commitDurableLarkRemoteSnapshot({
        facade,
        session: makeSession({
          remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
        }),
      })).rejects.toThrow(/unexpectedly coalesced/);
    });

    it('prevents stale recoveredRemoteTurn from regressing newer or resolved lastFailedTurn and blocks same-ms cross-turn clearing', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-failed-turn' });
      const key = 'om_root::cli_test';
      try {
        // Seed canonical with a resolved failure at T2
        const t1 = '2026-10-05T00:01:00.000Z';
        const t2 = '2026-10-05T00:02:00.000Z';
        const t3 = '2026-10-05T00:03:00.000Z';
        await admitDurableLarkSession({
          facade,
          message: makeMessage('om_root'),
          session: makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
            lastFailedTurn: {
              turnId: 'om_turn_2',
              failedAt: t2,
              status: 'ambiguous',
              userPrompt: 'p2',
              cliInput: 'p2',
              retryCount: 0,
            },
          }),
        });

        // 1) Older recoveredRemoteTurn (T1 < T2) must NOT overwrite newer canonical failure
        await commitDurableLarkRemoteSnapshot({
          facade,
          session: makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
            lastFailedTurn: {
              turnId: 'om_turn_1',
              failedAt: t1,
              status: 'ambiguous',
              userPrompt: 'p1',
              cliInput: 'p1',
              retryCount: 0,
              recoveredRemoteTurn: true,
            },
          }),
        });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn).toMatchObject({
          turnId: 'om_turn_2',
          failedAt: t2,
        });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn?.recoveredRemoteTurn)
          .toBeUndefined();

        // 2) Same (turnId, failedAt) with recoveredRemoteTurn: true must NOT resurrect already-resolved marker
        await commitDurableLarkRemoteSnapshot({
          facade,
          session: makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
            lastFailedTurn: {
              turnId: 'om_turn_2',
              failedAt: t2,
              status: 'ambiguous',
              userPrompt: 'p2',
              cliInput: 'p2',
              retryCount: 0,
              recoveredRemoteTurn: true,
            },
          }),
        });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn?.recoveredRemoteTurn)
          .toBeUndefined();

        // 3) Strictly newer recoveredRemoteTurn (T3 > T2) advances canonical
        await commitDurableLarkRemoteSnapshot({
          facade,
          session: makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 3, remoteSessionId: 'rs-3' },
            lastFailedTurn: {
              turnId: 'om_turn_3',
              failedAt: t3,
              status: 'ambiguous',
              userPrompt: 'p3',
              cliInput: 'p3',
              retryCount: 0,
              recoveredRemoteTurn: true,
            },
          }),
        });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn).toMatchObject({
          turnId: 'om_turn_3',
          failedAt: t3,
          recoveredRemoteTurn: true,
        });

        // 4) Same-millisecond DIFFERENT turnId without recoveredRemoteTurn must NOT clear canonical's marker
        await commitDurableLarkRemoteSnapshot({
          facade,
          session: makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 3, remoteSessionId: 'rs-3' },
            lastFailedTurn: {
              turnId: 'om_unrelated_same_ms',
              failedAt: t3,
              status: 'ambiguous',
              userPrompt: 'other',
              cliInput: 'other',
              retryCount: 0,
            },
          }),
        });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn).toMatchObject({
          turnId: 'om_turn_3',
          failedAt: t3,
          recoveredRemoteTurn: true,
        });
      } finally {
        await facade.stop();
      }
    });
  });

  describe('commitDurableLarkBackgroundClose monotonicity, deduplication, and coalescing', () => {
    it('deduplicates repeated background-close operationId across close -> resume -> close with the same closedAt', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-bg-dedup' });
      const key = 'om_root::cli_test';
      const closedAt = '2026-10-05T00:05:00.000Z';
      try {
        await admitDurableLarkSession({ facade, message: makeMessage('om_1'), session: makeSession() });

        const firstClose = await commitDurableLarkBackgroundClose({
          facade,
          session: makeSession({ status: 'closed', closedAt }),
          reason: 'idle-1',
        });
        expect(firstClose.kind).toBe('committed');

        await commitDurableLarkSessionControl({
          facade,
          control: makeControl('ctrl-resume-1', 'resume'),
          session: makeSession({ status: 'active' }),
          result: { status: 'active' },
        });

        const secondClose = await commitDurableLarkBackgroundClose({
          facade,
          session: makeSession({ status: 'closed', closedAt }),
          reason: 'idle-2',
        });
        expect(secondClose.kind).toBe('committed');

        const parsed = parseDurablePrimarySessionRecord(records.get(key)!);
        const expectedOpId = `trusted-host.background-close:cli_test:session-1:${closedAt}`;
        const matching = parsed.controls.filter(entry => entry.operationId === expectedOpId);
        expect(matching).toHaveLength(1);
        expect(parsed.controls.at(-1)).toMatchObject({
          operationId: expectedOpId,
          action: 'close',
          result: { reason: 'idle-2' },
        });
      } finally {
        await facade.stop();
      }
    });

    it('rejects a stale background close superseded by a newer active sessionRuntimeContract without releasing lease', async () => {
      await withSqliteTempDir('botmux-bg-close-contract-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 1_000 });
        const facade = createDurableSessionFacade({
          store,
          ownerId: 'owner-bg-contract',
          leaseDurationMs: 10_000,
          keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
        });
        const key = 'om_root::cli_test';
        try {
          await admitDurableLarkSession({
            facade,
            message: makeMessage('om_active_contract'),
            session: makeSession({
              status: 'active',
              sessionRuntimeContract: makeRuntimeContract('session-1', 5, 'running'),
              sessionContractRevision: 5,
              sessionLifecycle: 'running',
            }),
          });
          expect(facade.ownsLease(key)).toBe(true);

          const res = await commitDurableLarkBackgroundClose({
            facade,
            session: makeSession({
              status: 'closed',
              closedAt: '2026-10-05T00:05:00.000Z',
              sessionRuntimeContract: makeRuntimeContract('session-1', 2, 'closed'),
              sessionContractRevision: 2,
              sessionLifecycle: 'closed',
            }),
            reason: 'stale-idle-close',
          });

          expect(res).toEqual({
            kind: 'not_applicable',
            reason: 'canonical Session contract superseded background close',
          });
          const canonical = parseDurablePrimarySessionRecord((await store.readSession(key))!);
          expect(canonical.session.status).toBe('active');
          expect(canonical.controls).toEqual([]);
          expect(facade.ownsLease(key)).toBe(true);
          expect(await store.readSessionLease(key)).toBeDefined();
        } finally {
          facade.terminate();
          await store.close();
        }
      });
    });

    it('fails closed when background close write reports unexpected coalescing', async () => {
      const projected = durablePrimarySessionProjection(makeSession(), makeMessage('om_1'));
      const record: DurableSessionRecord = {
        sessionKey: projected.sessionKey,
        revision: 1,
        value: projected.value,
        updatedAt: 1,
      };
      const facade = coalescedFacade(record, 2);
      await expect(commitDurableLarkBackgroundClose({
        facade,
        session: makeSession({ status: 'closed', closedAt: '2026-10-05T00:05:00.000Z' }),
        reason: 'idle',
      })).rejects.toThrow(/unexpectedly coalesced/);
    });
  });

  describe('write-side validation symmetry and atomic control commit', () => {
    it('rejects spoofed eventId, mismatched partitionKey, and invalid status before writing to store', async () => {
      const { store } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-write-sym' });
      try {
        await expect(admitDurableLarkSession({
          facade,
          message: makeMessage('om_1', { eventId: 'im.message.receive_v1:cli_other:om_1' }),
          session: makeSession(),
        })).rejects.toThrow(/mismatched admission identity/);

        await expect(admitDurableLarkSession({
          facade,
          message: makeMessage('om_1', { partitionKey: 'lark-message-routing:cli_other:oc_chat' }),
          session: makeSession(),
        })).rejects.toThrow(/mismatched admission identity/);

        await expect(admitDurableLarkSession({
          facade,
          message: makeMessage('om_1'),
          session: makeSession({ status: 'paused' as unknown as Session['status'] }),
        })).rejects.toThrow(/invalid status/);

        expect(store.writeSession).not.toHaveBeenCalled();
      } finally {
        await facade.stop();
      }
    });

    it('rejects invalid control actions and non-JSON-serializable results before writing', async () => {
      const { store } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-ctrl-sym' });
      try {
        await admitDurableLarkSession({ facade, message: makeMessage('om_1'), session: makeSession() });
        const writesBefore = vi.mocked(store.writeSession).mock.calls.length;

        await expect(commitDurableLarkSessionControl({
          facade,
          control: makeControl('op-bad-action', 'delete_all' as unknown as DurableLarkSessionControlClaim['action']),
          session: makeSession(),
          result: { ok: true },
        })).rejects.toThrow(/invalid control action/);

        await expect(commitDurableLarkSessionControl({
          facade,
          control: makeControl('op-bad-result', 'close'),
          session: makeSession({ status: 'closed' }),
          result: undefined as unknown as never,
        })).rejects.toThrow(/invalid control result/);

        expect(vi.mocked(store.writeSession).mock.calls.length).toBe(writesBefore);
      } finally {
        await facade.stop();
      }
    });

    it('validates lease/revision binding and passes trimmed operationId in commitDurableLarkSessionControlAtomic', async () => {
      const projected = durablePrimarySessionProjection(makeSession(), makeMessage('om_1'));
      const current: DurableSessionRecord = {
        sessionKey: projected.sessionKey,
        revision: 1,
        value: projected.value,
        updatedAt: 100,
      };
      const commitControlOperationCanonical = vi.fn(async () => ({
        kind: 'committed' as const,
        record: { ...current, revision: 2 },
      }));
      const store = { commitControlOperationCanonical } as unknown as DurableCoordinationStore;

      // Cross-session lease rejected
      await expect(commitDurableLarkSessionControlAtomic({
        store,
        lease: { sessionKey: 'om_other::cli_test', ownerId: 'owner-1', epoch: 1, leaseUntil: 99_000 },
        current,
        control: makeControl('op-atomic', 'close'),
        session: makeSession({ status: 'closed' }),
        result: { status: 'closed' },
        outbox: [],
      })).rejects.toThrow(/lease sessionKey/);

      // Invalid epoch rejected
      await expect(commitDurableLarkSessionControlAtomic({
        store,
        lease: { sessionKey: current.sessionKey, ownerId: 'owner-1', epoch: 0, leaseUntil: 99_000 },
        current,
        control: makeControl('op-atomic', 'close'),
        session: makeSession({ status: 'closed' }),
        result: { status: 'closed' },
        outbox: [],
      })).rejects.toThrow(/epoch/);

      // Invalid revision rejected
      await expect(commitDurableLarkSessionControlAtomic({
        store,
        lease: { sessionKey: current.sessionKey, ownerId: 'owner-1', epoch: 1, leaseUntil: 99_000 },
        current: { ...current, revision: 0 },
        control: makeControl('op-atomic', 'close'),
        session: makeSession({ status: 'closed' }),
        result: { status: 'closed' },
        outbox: [],
      })).rejects.toThrow(/revision/);

      expect(commitControlOperationCanonical).not.toHaveBeenCalled();

      // Trimmed operationId propagated identically to store and record value
      await commitDurableLarkSessionControlAtomic({
        store,
        lease: { sessionKey: current.sessionKey, ownerId: 'owner-1', epoch: 2, leaseUntil: 99_000 },
        current,
        control: makeControl('  op-trimmed-1  ', 'close'),
        session: makeSession({ status: 'closed' }),
        result: { status: 'closed' },
        outbox: [],
      });
      expect(commitControlOperationCanonical).toHaveBeenCalledTimes(1);
      const callArg = commitControlOperationCanonical.mock.calls[0]![0];
      expect(callArg.operationId).toBe('op-trimmed-1');
      const parsed = parseDurablePrimarySessionRecord({
        sessionKey: current.sessionKey,
        revision: 2,
        value: callArg.value,
        updatedAt: 200,
      });
      expect(parsed.controls.at(-1)?.operationId).toBe('op-trimmed-1');
    });
  });

  describe('parser, identity, merge, and successor hardening', () => {
    it('rejects split-view records where control and controls.at(-1) share operationId with divergent fields', () => {
      const projected = durablePrimarySessionProjection(makeSession(), makeMessage('om_1'));
      const base = projected.value as Record<string, unknown>;
      const tampered: DurableSessionRecord = {
        sessionKey: projected.sessionKey,
        revision: 2,
        updatedAt: 200,
        value: {
          ...base,
          control: {
            version: 1,
            type: 'botmux.lark.session-control-commit',
            operationId: 'op-same',
            larkAppId: 'cli_test',
            action: 'close',
            sessionId: 'session-1',
            operatorOpenId: 'ou_operator',
            cardMessageId: 'om_card',
            result: { status: 'closed' },
          },
          controls: [{
            version: 1,
            type: 'botmux.lark.session-control-commit',
            operationId: 'op-same',
            larkAppId: 'cli_test',
            action: 'resume',
            sessionId: 'session-1',
            operatorOpenId: 'ou_operator',
            cardMessageId: 'om_card',
            result: { status: 'active' },
          }],
        },
      };
      expect(() => parseDurablePrimarySessionRecord(tampered)).toThrow(/mismatched routing identity/);
    });

    it('rejects untrimmed identity fields and invalid session status on read and write', () => {
      expect(() => durablePrimarySessionProjection(
        makeSession({ larkAppId: ' cli_test ' }),
        makeMessage('om_1'),
      )).toThrow(/whitespace/);

      expect(() => durablePrimarySessionProjection(
        makeSession({ sessionId: ' session-1 ' }),
        makeMessage('om_1'),
      )).toThrow(/whitespace/);

      const projected = durablePrimarySessionProjection(makeSession(), makeMessage('om_1'));
      const rawValue = projected.value as { session: Record<string, unknown> };
      rawValue.session.status = 'unknown_state';
      expect(() => parseDurablePrimarySessionRecord({
        sessionKey: projected.sessionKey,
        revision: 1,
        value: projected.value,
        updatedAt: 1,
      })).toThrow(/invalid status/);
    });

    it('returns undefined in successorPrimarySessionValue for malformed predecessor ids or closed successor contract', () => {
      const projected = durablePrimarySessionProjection(
        makeSession({ status: 'closed', closedAt: '2026-10-05T00:02:00.000Z' }),
        makeMessage('om_1'),
      );
      const closedRecord: DurableSessionRecord = {
        sessionKey: projected.sessionKey,
        revision: 1,
        value: projected.value,
        updatedAt: 1,
      };

      // Corrupt predecessor missing sessionId + malformed proof missing sessionId must safely return undefined
      const corruptPredecessorRecord: DurableSessionRecord = {
        ...closedRecord,
        value: {
          ...(projected.value as Record<string, unknown>),
          session: { status: 'closed' },
        },
      };
      const malformedSuccessor = makeSession({
        sessionId: 'session-2',
        status: 'active',
        durablePrimaryPredecessor: { contractRevision: 0 } as unknown as Session['durablePrimaryPredecessor'],
      });
      expect(successorPrimarySessionValue(corruptPredecessorRecord, malformedSuccessor)).toBeUndefined();

      // Contradictory successor with status='active' but closed runtime contract must return undefined
      const contradictorySuccessor = makeSession({
        sessionId: 'session-2',
        status: 'active',
        durablePrimaryPredecessor: { sessionId: 'session-1', contractRevision: 0 },
        sessionRuntimeContract: makeRuntimeContract('session-2', 1, 'closed'),
      });
      expect(successorPrimarySessionValue(closedRecord, contradictorySuccessor)).toBeUndefined();
    });
  });

  describe('effort task confirmation merge and remote generation preservation on admission', () => {
    it('preserves canonical effort confirmations, terminal state, and higher remoteBackendState.generation on stale admission', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-merge-state' });
      const key = 'om_root::cli_test';
      const effortA = makeEffort('om_effort_a');
      try {
        await admitDurableLarkSession({
          facade,
          message: makeMessage('om_effort_a'),
          session: makeSession({
            codexEffortTaskConfirmations: [effortA],
            remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
          }),
        });
        await commitDurableLarkRemoteSnapshot({
          facade,
          session: makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 5, remoteSessionId: 'rs-5' },
          }),
        });

        // Stale local session: non-terminal effortA + older generation 2
        const staleLocal = makeSession({
          codexEffortTaskConfirmations: [makeEffort('om_effort_a')],
          remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
        });
        const admitted = await admitDurableLarkSession({
          facade,
          message: makeMessage('om_effort_b'),
          session: staleLocal,
        });
        expect(admitted.kind).toBe('committed');

        const persisted = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(persisted.codexEffortTaskConfirmations).toEqual([{ ...effortA, terminal: 'admitted' }]);
        expect(persisted.remoteBackendState).toMatchObject({ generation: 5, remoteSessionId: 'rs-5' });
        expect(staleLocal.codexEffortTaskConfirmations).toEqual([{ ...effortA, terminal: 'admitted' }]);

        // Stale local session omitting confirmations & remoteBackendState completely
        const bareLocal = makeSession();
        await admitDurableLarkSession({
          facade,
          message: makeMessage('om_effort_c'),
          session: bareLocal,
        });
        const persistedAfterBare = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(persistedAfterBare.codexEffortTaskConfirmations).toEqual([{ ...effortA, terminal: 'admitted' }]);
        expect(persistedAfterBare.remoteBackendState).toMatchObject({ generation: 5, remoteSessionId: 'rs-5' });
        expect(bareLocal.codexEffortTaskConfirmations).toEqual([{ ...effortA, terminal: 'admitted' }]);
      } finally {
        await facade.stop();
      }
    });

    it('counts canonical durablePrimaryInputCommits so already-committed effort tasks do not exhaust the 64-item pending cap', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-effort-cap' });
      const key = 'om_root::cli_test';
      try {
        await admitDurableLarkSession({
          facade,
          message: makeMessage('om_seed'),
          session: makeSession({
            codexEffortTaskConfirmations: [makeEffort('om_committed_in_canonical')],
            durablePrimaryInputCommits: [{
              version: 1,
              turnId: 'om_committed_in_canonical',
              workerGeneration: 3,
              dispatchAttempt: 1,
              committedAt: '2026-10-05T00:01:00.000Z',
            }],
          }),
        });

        const sixtyFourPending = Array.from({ length: 64 }, (_, i) => makeEffort(`om_pending_${i}`));
        const localWithoutCommits = makeSession({
          codexEffortTaskConfirmations: sixtyFourPending,
        });
        const checkpoint = await checkpointDurableLarkSession({
          facade,
          message: makeMessage('om_pending_63'),
          session: localWithoutCommits,
        });
        expect(checkpoint.kind).toBe('checkpointed');
        const persisted = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(persisted.codexEffortTaskConfirmations).toHaveLength(64);
      } finally {
        await facade.stop();
      }
    });
  });

  describe('claimDurableLarkActiveSession cross-key boundary', () => {
    it('rejects untrimmed or blank sessionKey before touching the store', async () => {
      const { store } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-claim-key' });
      try {
        for (const badKey of ['', '   ', ' om_root::cli_test', 'om_root::cli_test ']) {
          await expect(claimDurableLarkActiveSession({
            facade,
            sessionKey: badKey,
            expectedSessionId: 'session-1',
            expectedLarkAppId: 'cli_test',
          })).rejects.toThrow(/sessionKey/);
        }
        expect(store.acquireSessionLease).not.toHaveBeenCalled();
        expect(store.readSession).not.toHaveBeenCalled();
        expect(store.writeSession).not.toHaveBeenCalled();
      } finally {
        await facade.stop();
      }
    });

    it('rejects a foreign-key canonical record returned during active session takeover without writing', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-claim-cross' });
      const foreignProjected = durablePrimarySessionProjection(
        makeSession({ rootMessageId: 'om_foreign' }),
        makeMessage('om_foreign_msg'),
      );
      records.set('om_root::cli_test', {
        sessionKey: foreignProjected.sessionKey,
        revision: 1,
        value: foreignProjected.value,
        updatedAt: 100,
      });

      try {
        await expect(claimDurableLarkActiveSession({
          facade,
          sessionKey: 'om_root::cli_test',
          expectedSessionId: 'session-1',
          expectedLarkAppId: 'cli_test',
        })).rejects.toThrow(/key mismatch/);
        expect(store.writeSession).not.toHaveBeenCalled();
      } finally {
        await facade.stop();
      }
    });
  });
});
