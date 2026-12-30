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
import { createDurableLarkCanonicalDispatch } from '../src/services/durable-lark-canonical-dispatch.js';
import { appendDurablePrimaryInputCommit } from '../src/services/durable-primary-turn-admission.js';
import { clearRecoveredRemoteTurnMarker, markRetryAttempt } from '../src/services/failed-turn-retry.js';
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
  synchronizeClaimedRemoteSession,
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

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

async function expectCommittedCloseFollowedByActiveWriteToKeepLease(sameSessionResume: boolean): Promise<void> {
  await withSqliteTempDir('botmux-close-release-later-write-', async dir => {
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 1_000 });
    const makeFacade = (ownerId: string) => createDurableSessionFacade({
      store,
      ownerId,
      leaseDurationMs: 10_000,
      keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
    });
    const a = makeFacade('owner-a');
    const b = makeFacade('owner-b');
    const key = 'om_root::cli_test';
    const nextSessionId = sameSessionResume ? 'session-old' : 'session-successor';
    try {
      const oldSession = makeSession({ sessionId: 'session-old' });
      await admitDurableLarkSession({ facade: a, message: makeMessage('om_old'), session: oldSession });
      const writeStarted = deferred<void>();
      const releaseWrite = deferred<void>();
      const originalWrite = store.writeSession.bind(store);
      let blockCloseWrite = true;
      vi.spyOn(store, 'writeSession').mockImplementation(async input => {
        const value = input.value as { session?: { sessionId?: string; status?: string } };
        if (blockCloseWrite && value.session?.sessionId === 'session-old' && value.session.status === 'closed') {
          blockCloseWrite = false;
          writeStarted.resolve();
          await releaseWrite.promise;
        }
        return originalWrite(input);
      });

      const closePromise = commitDurableLarkBackgroundClose({
        facade: a,
        session: { ...oldSession, status: 'closed', closedAt: '2026-10-05T00:05:00.000Z' },
        reason: 'takeover-close',
      });
      await writeStarted.promise;
      const activeWritePromise = admitDurableLarkSession({
        facade: a,
        message: makeMessage(sameSessionResume ? 'om_resume' : 'om_successor'),
        session: makeSession({ sessionId: nextSessionId }),
      });
      releaseWrite.resolve();
      const [close, activeWrite] = await Promise.all([closePromise, activeWritePromise]);
      expect(close.kind).toBe('committed');
      expect(activeWrite.kind).toBe('committed');

      const canonical = parseDurablePrimarySessionRecord((await store.readSession(key))!).session;
      expect(canonical).toMatchObject({ sessionId: nextSessionId, status: 'active' });
      expect(a.ownsLease(key)).toBe(true);
      const peerClaim = await claimDurableLarkActiveSession({
        facade: b,
        sessionKey: key,
        expectedSessionId: nextSessionId,
        expectedLarkAppId: 'cli_test',
      });
      expect(peerClaim).toMatchObject({ kind: 'occupied', ownerId: 'owner-a' });
    } finally {
      vi.restoreAllMocks();
      a.terminate();
      b.terminate();
      await store.close();
    }
  });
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

    it('keeps a same-facade successor lease when a delayed old-session snapshot is not applicable', async () => {
      await withSqliteTempDir('botmux-remote-snap-same-facade-successor-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 1_000 });
        const makeFacade = (ownerId: string) => createDurableSessionFacade({
          store,
          ownerId,
          leaseDurationMs: 10_000,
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
          await commitDurableLarkBackgroundClose({
            facade: a,
            session: { ...oldSession, status: 'closed', closedAt: '2026-10-05T00:05:00.000Z' },
            reason: 'takeover-close',
          });
          const successor = makeSession({ sessionId: 'session-successor' });
          await admitDurableLarkSession({ facade: a, message: makeMessage('om_successor'), session: successor });
          expect(a.ownsLease(key)).toBe(true);

          const res = await commitDurableLarkRemoteSnapshot({
            facade: a,
            session: {
              ...oldSession,
              remoteBackendState: { version: 1, provider: 'demo', generation: 3, remoteSessionId: 'rs-3' },
            },
          });
          expect(res).toEqual({ kind: 'not_applicable', reason: 'canonical Session was replaced' });
          expect(a.ownsLease(key)).toBe(true);
          expect(await store.readSessionLease(key)).toMatchObject({ ownerId: 'owner-a' });

          const peerClaim = await claimDurableLarkActiveSession({
            facade: b,
            sessionKey: key,
            expectedSessionId: successor.sessionId,
            expectedLarkAppId: successor.larkAppId,
          });
          expect(peerClaim).toMatchObject({ kind: 'occupied', ownerId: 'owner-a' });
        } finally {
          a.terminate();
          b.terminate();
          await store.close();
        }
      });
    });

    it('keeps a same-session resumed lease when a delayed snapshot is followed by resume', async () => {
      await withSqliteTempDir('botmux-remote-snap-resume-race-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 1_000 });
        const makeFacade = (ownerId: string) => createDurableSessionFacade({
          store,
          ownerId,
          leaseDurationMs: 10_000,
          keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
        });
        const a = makeFacade('owner-a');
        const b = makeFacade('owner-b');
        const key = 'om_root::cli_test';
        try {
          const oldSession = makeSession({
            remoteBackendState: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
          });
          await admitDurableLarkSession({ facade: a, message: makeMessage('om_old'), session: oldSession });
          await commitDurableLarkBackgroundClose({
            facade: a,
            session: { ...oldSession, status: 'closed', closedAt: '2026-10-05T00:05:00.000Z' },
            reason: 'takeover-close',
          });

          const readStarted = deferred<void>();
          const releaseRead = deferred<void>();
          const originalRead = store.readSession.bind(store);
          let blockSnapshotRead = true;
          vi.spyOn(store, 'readSession').mockImplementation(async requestedKey => {
            if (blockSnapshotRead && requestedKey === key) {
              blockSnapshotRead = false;
              readStarted.resolve();
              await releaseRead.promise;
            }
            return originalRead(requestedKey);
          });
          const snapshotPromise = commitDurableLarkRemoteSnapshot({ facade: a, session: oldSession });
          await readStarted.promise;
          const resumePromise = admitDurableLarkSession({
            facade: a,
            message: makeMessage('om_resume'),
            session: makeSession(),
          });
          releaseRead.resolve();
          const [snapshot, resume] = await Promise.all([snapshotPromise, resumePromise]);
          expect(snapshot).toEqual({ kind: 'not_applicable', reason: 'canonical Session is not active' });
          expect(resume.kind).toBe('committed');

          const canonical = parseDurablePrimarySessionRecord((await store.readSession(key))!).session;
          expect(canonical).toMatchObject({ sessionId: oldSession.sessionId, status: 'active' });
          expect(a.ownsLease(key)).toBe(true);
          const peerClaim = await claimDurableLarkActiveSession({
            facade: b,
            sessionKey: key,
            expectedSessionId: oldSession.sessionId,
            expectedLarkAppId: oldSession.larkAppId,
          });
          expect(peerClaim).toMatchObject({ kind: 'occupied', ownerId: 'owner-a' });
        } finally {
          vi.restoreAllMocks();
          a.terminate();
          b.terminate();
          await store.close();
        }
      });
    });

    it('keeps a successor lease when its admission is queued behind a committed background close', async () => {
      await expectCommittedCloseFollowedByActiveWriteToKeepLease(false);
    });

    it('keeps a resumed lease when it is queued behind a committed background close', async () => {
      await expectCommittedCloseFollowedByActiveWriteToKeepLease(true);
    });

    it('withholds obsolete release after a successor write commits with an unknown outcome', async () => {
      await withSqliteTempDir('botmux-unknown-successor-write-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => 1_000 });
        const makeFacade = (ownerId: string) => createDurableSessionFacade({
          store,
          ownerId,
          leaseDurationMs: 10_000,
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
          await commitDurableLarkSessionControl({
            facade: a,
            control: makeControl('ctrl-close-old', 'close', { sessionId: 'session-old' }),
            session: { ...oldSession, status: 'closed', closedAt: '2026-10-05T00:05:00.000Z' },
            result: { status: 'closed' },
          });

          const successor = makeSession({ sessionId: 'session-successor' });
          const originalWrite = store.writeSession.bind(store);
          let failSuccessorWrite = true;
          vi.spyOn(store, 'writeSession').mockImplementation(async input => {
            const result = await originalWrite(input);
            const value = input.value as { session?: { sessionId?: string } };
            if (failSuccessorWrite && value.session?.sessionId === 'session-successor') {
              failSuccessorWrite = false;
              throw new Error('provider outcome unknown after commit');
            }
            return result;
          });
          await expect(admitDurableLarkSession({
            facade: a,
            message: makeMessage('om_successor_unknown'),
            session: successor,
          })).rejects.toThrow('provider outcome unknown after commit');
          expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session)
            .toMatchObject({ sessionId: 'session-successor', status: 'active' });
          expect(a.ownsLease(key)).toBe(true);

          const snapshot = await commitDurableLarkRemoteSnapshot({ facade: a, session: oldSession });
          expect(snapshot).toEqual({ kind: 'not_applicable', reason: 'canonical Session was replaced' });
          expect(a.ownsLease(key)).toBe(true);
          expect(await store.readSessionLease(key)).toMatchObject({ ownerId: 'owner-a' });
          const peerClaim = await claimDurableLarkActiveSession({
            facade: b,
            sessionKey: key,
            expectedSessionId: successor.sessionId,
            expectedLarkAppId: successor.larkAppId,
          });
          expect(peerClaim).toMatchObject({ kind: 'occupied', ownerId: 'owner-a' });

          const reconciled = await admitDurableLarkSession({
            facade: a,
            message: makeMessage('om_reconciled_successor'),
            session: successor,
          });
          expect(reconciled.kind).toBe('committed');
          await expect(a.releaseLease(key)).resolves.toBe(true);
        } finally {
          vi.restoreAllMocks();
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
      const remoteBackendState = { version: 1, provider: 'demo', generation: 5, remoteSessionId: 'rs-5' } as const;
      const projected = durablePrimarySessionProjection(makeSession({ remoteBackendState }), makeMessage('om_1'));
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
      expect(parsed.session.remoteBackendState).toEqual(remoteBackendState);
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

  describe('remote backend lineage across full Session writes', () => {
    const remote = { version: 1, provider: 'demo', generation: 5, remoteSessionId: 'rs-5' } as const;
    const key = 'om_root::cli_test';
    const stale = { ...remote, generation: 2, remoteSessionId: 'rs-2' };

    function remoteFields(generation: number) {
      return {
        remoteRunnerUsage: { generation, snapshot: { context: null, tokens: { in: generation, out: 1 } } },
        openTodos: {
          total: 1, done: 0, remaining: 1, hasInProgress: false,
          items: [{ status: 'pending', text: 'plan-' + generation }],
        },
        activeTurnOwners: [{
          turnId: 'owner-' + generation, recordedAtMs: generation,
          caller: { requestLarkAppId: 'cli_test', requestUserOpenId: 'ou_user', senderType: 'user' },
        }],
        lastFailedTurn: {
          turnId: 'failed-' + generation, userPrompt: 'prompt', cliInput: 'cli', status: 'ambiguous',
          failedAt: '2026-10-05T00:02:00.000Z', retryCount: 0, recoveredRemoteTurn: true,
        },
      } satisfies Partial<Session>;
    }

    it.each(['stale', 'omitted', 'unbound', 'conflict', 'invalid', 'newer', 'cleared'] as const)(
      'keeps remote usage, todos and recovery data with their binding across checkpoint mode %s',
      async mode => {
        await withSqliteTempDir('botmux-checkpoint-recovery-', async dir => {
          const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
          const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
          try {
            const seed = makeSession({ backendType: 'remote-runner', remoteBackendState: remote, ...remoteFields(5) });
            await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: seed });
            const incoming = {
              stale: { remoteBackendState: stale, ...remoteFields(2) },
              omitted: { remoteBackendState: stale },
              unbound: {},
              conflict: { remoteBackendState: { ...remote, remoteSessionId: 'other' }, ...remoteFields(2) },
              invalid: { remoteBackendState: { ...remote, generation: 5.5 }, ...remoteFields(2) },
              newer: { remoteBackendState: { ...remote, generation: 6, remoteSessionId: 'rs-6' }, ...remoteFields(6) },
              cleared: { remoteBackendState: { ...remote, generation: 6, remoteSessionId: undefined } },
            }[mode];
            const message = makeMessage('om_pending');
            const effort = makeEffort(message.messageId);
            const session = makeSession({ backendType: 'remote-runner', ...incoming, codexEffortTaskConfirmations: [effort] });
            expect((await checkpointDurableLarkSession({ facade, message, session })).kind).toBe('checkpointed');
            const saved = parseDurablePrimarySessionRecord((await store.readSession(key))!).session;
            const expected = mode === 'newer' || mode === 'cleared' ? session : seed;
            expect(saved.codexEffortTaskConfirmations).toEqual([effort]);
            expect(saved.remoteBackendState).toEqual(expected.remoteBackendState);
            expect(saved.remoteRunnerUsage).toEqual(expected.remoteRunnerUsage);
            expect(saved.openTodos).toEqual(expected.openTodos);
            expect(saved.activeTurnOwners).toEqual(expected.activeTurnOwners);
            expect(saved.lastFailedTurn).toEqual(expected.lastFailedTurn);
          } finally {
            await facade.stop();
            await store.close();
          }
        });
      },
    );

    it.each(['newer', 'resolved', 'older', 'same-time-other', 'invalid-time', 'stale-marker', 'older-ordinary'] as const)(
      'reconciles %s failure evidence on canonical dispatch from an older remote generation',
      async mode => {
        await withSqliteTempDir('botmux-admission-failure-', async dir => {
          const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
          const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
          try {
            const failure = remoteFields(5).lastFailedTurn;
            const localFailure = { ...failure };
            const seed = makeSession({ backendType: 'remote-runner', remoteBackendState: remote, lastFailedTurn: failure });
            if (mode === 'stale-marker' || mode === 'older-ordinary') clearRecoveredRemoteTurnMarker(seed);
            if (mode === 'resolved') markRetryAttempt(seed, new Date('2026-10-05T00:02:30.000Z'));
            await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: seed });
            const msg = makeMessage('om_new');
            const times = {
              newer: '2026-10-05T00:03:00.000Z',
              older: '2026-10-05T00:01:00.000Z',
              'older-ordinary': '2026-10-05T00:01:00.000Z',
              'same-time-other': failure.failedAt,
              'invalid-time': 'not-a-time',
            };
            const ordinary = mode === 'resolved' || mode === 'stale-marker'
              ? undefined : { ...failure, turnId: 'local', recoveredRemoteTurn: undefined, failedAt: times[mode] };
            const local = makeSession({
              backendType: 'remote-runner', remoteBackendState: stale, lastFailedTurn: ordinary ?? localFailure,
            });
            const dispatch = createDurableLarkCanonicalDispatch({
              facade, store,
              handle: async () => {
                const commit = appendDurablePrimaryInputCommit([], {
                  turnId: msg.messageId, workerGeneration: 1, committedAt: '2026-10-05T00:04:00.000Z',
                }, 64);
                if (mode === 'resolved') expect(clearRecoveredRemoteTurnMarker(local)).toBe(true);
                local.durablePrimaryInputCommits = commit.history;
                return { kind: 'admitted', session: local };
              },
            });
            const result = await dispatch(msg, {
              claim: {
                event: { eventId: msg.eventId, partitionKey: msg.partitionKey, payload: {}, visibleAt: 1, createdAt: 1 },
                workerId: 'worker', claimEpoch: 1, claimUntil: 60_000, attempts: 1,
              },
              signal: new AbortController().signal,
            });
            expect(result.kind).toBe('committed');
            const saved = parseDurablePrimarySessionRecord((await store.readSession(key))!).session;
            expect(saved.remoteBackendState).toEqual(remote);
            expect(saved.durablePrimaryInputCommits?.map(item => item.turnId)).toEqual(['om_new']);
            if (mode === 'resolved') clearRecoveredRemoteTurnMarker(seed);
            const expected = mode === 'newer' ? local.lastFailedTurn : seed.lastFailedTurn;
            expect(saved.lastFailedTurn).toEqual(expected);
            if (mode === 'resolved') {
              // Retrying this admission after an ambiguous commit must not refund a later /retry.
              await admitDurableLarkSession({ facade, message: msg, session: local });
              expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session.lastFailedTurn)
                .toEqual(expected);
              // A late incomplete checkpoint cannot erase the /retry record after the orphan bit clears.
              await checkpointDurableLarkSession({
                facade, message: makeMessage('om_late'),
                session: makeSession({ backendType: 'remote-runner', remoteBackendState: stale }),
              });
              expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session.lastFailedTurn)
                .toEqual(expected);
              // A genuinely newer attempt can still advance the same record.
              const retried = { ...local, lastFailedTurn: { ...expected! } };
              markRetryAttempt(retried, new Date('2026-10-05T00:05:00.000Z'));
              await checkpointDurableLarkSession({ facade, message: makeMessage('om_retry'), session: retried });
              expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session.lastFailedTurn)
                .toEqual(retried.lastFailedTurn);

              // A replay with the same count cannot move the retry stamp back.
              const olderStamp = {
                ...retried,
                lastFailedTurn: { ...retried.lastFailedTurn!, lastRetryAt: '2026-10-05T00:02:30.000Z' },
              };
              await checkpointDurableLarkSession({ facade, message: makeMessage('om_older_stamp'), session: olderStamp });
              expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session.lastFailedTurn)
                .toEqual(retried.lastFailedTurn);

              // A newer stamp cannot hide a retry-count rollback either.
              const lowerCount = {
                ...retried,
                lastFailedTurn: {
                  ...retried.lastFailedTurn!,
                  retryCount: retried.lastFailedTurn!.retryCount - 1,
                  lastRetryAt: '2026-10-05T00:06:00.000Z',
                },
              };
              await checkpointDurableLarkSession({ facade, message: makeMessage('om_lower_count'), session: lowerCount });
              expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session.lastFailedTurn)
                .toEqual(retried.lastFailedTurn);
            }
          } finally {
            await facade.stop();
            await store.close();
          }
        });
      },
    );

    it('does not resurrect cleared remote data or suppress an ordinary local failure', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        await admitDurableLarkSession({
          facade, message: makeMessage('om_seed'), session: makeSession({ remoteBackendState: remote }),
        });
        const message = makeMessage('om_pending');
        const session = makeSession({ remoteBackendState: stale, ...remoteFields(2) });
        await checkpointDurableLarkSession({ facade, message, session });
        const saved = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(saved.remoteBackendState).toEqual(remote);
        expect(saved.remoteRunnerUsage).toBeUndefined();
        expect(saved.openTodos).toBeUndefined();
        expect(saved.activeTurnOwners).toBeUndefined();
        expect(saved.lastFailedTurn).toBeUndefined();

        const ordinary = { ...remoteFields(2).lastFailedTurn, turnId: 'local', recoveredRemoteTurn: undefined };
        await checkpointDurableLarkSession({ facade, message, session: { ...session, lastFailedTurn: ordinary } });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn?.turnId).toBe('local');
      } finally {
        await facade.stop();
      }
    });

    it.each([
      undefined, stale,
      { ...remote, generation: 5.5 },
      { ...remote, remoteSessionId: undefined },
      { ...remote, remoteSessionId: 'different' },
    ])('keeps the canonical backend through checkpoint and admission with %j', async incoming => {
      await withSqliteTempDir('botmux-checkpoint-lineage-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
        const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
        try {
          await admitDurableLarkSession({
            facade, message: makeMessage('om_seed'), session: makeSession({ remoteBackendState: remote }),
          });
          const message = makeMessage('om_pending');
          const effort = makeEffort(message.messageId);
          const session = makeSession({ remoteBackendState: incoming, codexEffortTaskConfirmations: [effort] });
          expect((await checkpointDurableLarkSession({ facade, message, session })).kind).toBe('checkpointed');
          const saved = parseDurablePrimarySessionRecord((await store.readSession(key))!);
          expect(saved.admission.messageId).toBe('om_seed');
          expect(saved.session.codexEffortTaskConfirmations).toEqual([effort]);
          expect(saved.session.remoteBackendState).toEqual(remote);
          expect((await admitDurableLarkSession({ facade, message, session })).kind).toBe('committed');
          const admitted = parseDurablePrimarySessionRecord((await store.readSession(key))!);
          expect(admitted.admission.messageId).toBe(message.messageId);
          expect(admitted.session.remoteBackendState).toEqual(remote);
          expect(admitted.session.codexEffortTaskConfirmations).toEqual([{ ...effort, terminal: 'admitted' }]);
        } finally {
          await facade.stop();
          await store.close();
        }
      });
    });

    it.each([undefined, 'different'])('rejects a same-generation remote-only snapshot with id %s without losing the lease', async remoteSessionId => {
      await withSqliteTempDir('botmux-conflicting-remote-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
        const facade = createDurableSessionFacade({
          store, ownerId: 'owner',
          keepLeaseAlive: value => (value as { session?: { status?: string } })?.session?.status === 'active',
        });
        try {
          await admitDurableLarkSession({
            facade, message: makeMessage('om_seed'), session: makeSession({ remoteBackendState: remote }),
          });
          expect(facade.ownsLease(key)).toBe(true);
          const before = await store.readSession(key);
          const result = await commitDurableLarkRemoteSnapshot({
            facade, session: makeSession({ remoteBackendState: { ...remote, remoteSessionId } }),
          });
          expect(result.kind).toBe('not_applicable');
          expect(await store.readSession(key)).toEqual(before);
          expect(facade.ownsLease(key)).toBe(true);
        } finally {
          await facade.stop();
          await store.close();
        }
      });
    });

    it.each(['checkpoint', 'admission', 'control', 'background'] as const)(
      'keeps a newer same-generation handoff across a stale %s',
      async path => {
        await withSqliteTempDir('botmux-same-generation-', async dir => {
          const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
          const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
          try {
            const local = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
            await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: local });
            const newer = remoteFields(6);
            newer.remoteRunnerUsage.generation = remote.generation;
            newer.lastFailedTurn.failedAt = '2026-10-05T00:03:00.000Z';
            const handoff = makeSession({ remoteBackendState: remote, ...newer });
            expect((await commitDurableLarkRemoteSnapshot({ facade, session: handoff })).kind).toBe('committed');

            const message = makeMessage('om_next');
            local.remoteBackendState = { ...remote, agentThreadId: 'updated' };
            if (path === 'checkpoint') {
              expect((await checkpointDurableLarkSession({ facade, message, session: local })).kind).toBe('checkpointed');
            } else if (path === 'admission') {
              expect((await admitDurableLarkSession({ facade, message, session: local })).kind).toBe('committed');
            } else {
              local.status = 'closed';
              const written = path === 'control'
                ? await commitDurableLarkSessionControl({
                  facade, session: local, control: makeControl('ctrl-close', 'close'), result: { status: 'closed' },
                })
                : await commitDurableLarkBackgroundClose({ facade, session: local, reason: 'idle' });
              expect(written.kind).toBe('committed');
            }
            const saved = parseDurablePrimarySessionRecord((await store.readSession(key))!);
            expect(saved.session).toMatchObject({ ...newer, remoteBackendState: local.remoteBackendState, status: local.status });
            expect(saved.admission.messageId).toBe(path === 'admission' ? 'om_next' : 'om_seed');
          } finally {
            await facade.stop();
            await store.close();
          }
        });
      },
    );

    it('does not let an incomplete same-generation checkpoint erase evidence or reintroduce it after a drain', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const fields = remoteFields(5);
        const seed = makeSession({ remoteBackendState: remote, ...fields });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: seed });
        const message = makeMessage('om_next');
        const partial = makeSession({ remoteBackendState: remote });
        await checkpointDurableLarkSession({ facade, message, session: partial });
        expect(read()).toMatchObject(fields);

        const drained = makeSession({ remoteBackendState: remote, activeTurnOwners: [] });
        await commitDurableLarkRemoteSnapshot({ facade, session: drained });
        await checkpointDurableLarkSession({ facade, message, session: seed });
        const saved = read();
        expect(saved.remoteRunnerUsage).toBeUndefined();
        expect(saved.openTodos).toBeUndefined();
        expect(saved.activeTurnOwners).toBeUndefined();
        expect(saved.lastFailedTurn).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('orders same-generation checkpoints from a live owner even when the first is still pending', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      const started = deferred<void>();
      const release = deferred<void>();
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        const original = store.writeSession.bind(store);
        vi.mocked(store.writeSession).mockImplementationOnce(async input => {
          started.resolve();
          await release.promise;
          return original(input);
        });
        const input = { facade, message: makeMessage('om_pending'), session: live };
        live.openTodos = remoteFields(7).openTodos;
        const first = checkpointDurableLarkSession(input);
        await started.promise;
        live.openTodos = remoteFields(8).openTodos;
        live.activeTurnOwners = [];
        const second = checkpointDurableLarkSession(input);
        release.resolve();
        await Promise.all([first, second]);
        expect(read().openTodos).toEqual(live.openTodos);
        expect(read().activeTurnOwners ?? []).toEqual([]);
      } finally {
        release.resolve();
        await facade.stop();
      }
    });

    it('accepts same-generation progress from a claimed owner but keeps unrelated fields updated by another write', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const seed = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: seed });
        const claimed = await claimDurableLarkActiveSession({
          facade, sessionKey: key, expectedSessionId: seed.sessionId, expectedLarkAppId: 'cli_test',
        });
        if (claimed.kind !== 'claimed') throw new Error(claimed.kind);
        const detached = { ...seed, openTodos: remoteFields(6).openTodos };
        await commitDurableLarkRemoteSnapshot({ facade, session: detached });
        const local = claimed.session;
        local.remoteRunnerUsage!.snapshot.tokens!.in = 3;
        const input = { facade, message: makeMessage('om_next'), session: local };
        await checkpointDurableLarkSession(input);
        expect(read().remoteRunnerUsage).toEqual(local.remoteRunnerUsage);
        expect(read().openTodos).toEqual(detached.openTodos);
        await admitDurableLarkSession(input);
        expect(read().openTodos).toEqual(detached.openTodos);
      } finally {
        await facade.stop();
      }
    });

    it('retains genuine live progress when the re-claimed canonical baseline is unchanged', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        const claimed = await claimDurableLarkActiveSession({
          facade, sessionKey: key, expectedSessionId: live.sessionId, expectedLarkAppId: 'cli_test',
        });
        if (claimed.kind !== 'claimed') throw new Error(claimed.kind);
        const nextUsage = { ...remoteFields(6).remoteRunnerUsage, generation: remote.generation };
        live.remoteRunnerUsage = nextUsage;
        expect(synchronizeClaimedRemoteSession(live, claimed.session)).toBe(false);
        expect(live.remoteRunnerUsage).toEqual(nextUsage);
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_next'), session: live });
        expect(read().remoteRunnerUsage).toEqual(nextUsage);
      } finally {
        await facade.stop();
      }
    });

    it.each(['admission', 'before', 'after', 'cancel'] as const)(
      'continues same-generation progress after an interrupted write (%s)',
      async phase => {
        const { store, records } = fakeStore();
        const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
        const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
        try {
          const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
          if (phase !== 'admission') {
            await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
          }
          let cancelled = false;
          const original = store.writeSession.bind(store);
          vi.mocked(store.writeSession).mockImplementationOnce(async input => {
            if (phase === 'before') throw new Error('interrupted before write');
            const result = await original(input);
            if (phase === 'admission' || phase === 'after') throw new Error('interrupted after write');
            cancelled = true;
            return result;
          });
          live.openTodos = remoteFields(6).openTodos;
          const request = { facade, message: makeMessage('om_pending'), session: live };
          const interrupted = phase === 'admission' ? admitDurableLarkSession(request) : checkpointDurableLarkSession({
            ...request,
            assertCurrent() { if (cancelled) throw new Error('interrupted by user'); },
          });
          await expect(interrupted).rejects.toThrow(/interrupted/);
          expect(read().openTodos).toEqual(remoteFields(phase === 'before' ? 5 : 6).openTodos);

          live.openTodos = remoteFields(7).openTodos;
          await checkpointDurableLarkSession(request);
          expect(read().openTodos).toEqual(live.openTodos);
        } finally {
          await facade.stop();
        }
      },
    );

    it.each(['control', 'background'] as const)('records same-generation terminal data on a live %s close', async path => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        live.openTodos = remoteFields(6).openTodos;
        live.activeTurnOwners = [];
        live.status = 'closed';
        if (path === 'control') {
          await commitDurableLarkSessionControl({
            facade, session: live, control: makeControl('ctrl-close', 'close'), result: { status: 'closed' },
          });
        } else {
          await commitDurableLarkBackgroundClose({ facade, session: live, reason: 'idle' });
        }
        const saved = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(saved.status).toBe('closed');
        expect(saved.openTodos).toEqual(live.openTodos);
        expect(saved.activeTurnOwners ?? []).toEqual([]);
      } finally {
        await facade.stop();
      }
    });

    it('merges a proven same-generation owner without rolling back an unrelated retry or dropping its owner', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        const local = structuredClone(live);
        markRetryAttempt(live, new Date('2026-10-05T00:05:00.000Z'));
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_retry'), session: live });
        const owner = remoteFields(6).activeTurnOwners[0]!;
        local.activeTurnOwners = [owner, ...remoteFields(7).activeTurnOwners];
        local.durablePrimaryInputCommits = appendDurablePrimaryInputCommit([], {
          turnId: owner.turnId, workerGeneration: 1, committedAt: '2026-10-05T00:06:00.000Z',
        }, 64).history;
        await admitDurableLarkSession({ facade, message: makeMessage(owner.turnId), session: local });
        const saved = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(saved.activeTurnOwners).toEqual([...live.activeTurnOwners!, owner]);
        expect(saved.lastFailedTurn?.retryCount).toBe(1);
        expect(saved.lastFailedTurn).toEqual(live.lastFailedTurn);
      } finally {
        await facade.stop();
      }
    });

    it('cannot restore a retired same-generation owner or replay old failure evidence', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        const request = { facade, message: makeMessage('om_pending'), session: live };
        await admitDurableLarkSession(request);
        const older = structuredClone(live);
        live.activeTurnOwners = [];
        live.lastFailedTurn = { ...remoteFields(6).lastFailedTurn, failedAt: '2026-10-05T00:04:00.000Z' };
        clearRecoveredRemoteTurnMarker(live);
        await checkpointDurableLarkSession(request);
        const resolved = structuredClone(live);
        expect(read().lastFailedTurn).toEqual(resolved.lastFailedTurn);
        live.activeTurnOwners = older.activeTurnOwners;
        live.lastFailedTurn = older.lastFailedTurn;
        await checkpointDurableLarkSession(request);
        expect(read().activeTurnOwners ?? []).toEqual([]);
        expect(read().lastFailedTurn).toEqual(resolved.lastFailedTurn);
        const replay = structuredClone(resolved);
        await checkpointDurableLarkSession({ ...request, session: resolved });
        delete resolved.lastFailedTurn;
        await checkpointDurableLarkSession({ ...request, session: resolved });
        expect(read().lastFailedTurn).toBeUndefined();
        await checkpointDurableLarkSession({ ...request, session: replay });
        expect(read().lastFailedTurn).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('rejects a same-generation usage report from a different usage generation', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        live.remoteRunnerUsage = {
          generation: 6, snapshot: { context: null, tokens: { in: 99, out: 1 } },
        };
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_next'), session: live });
        const saved = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(saved.remoteRunnerUsage).toEqual(remoteFields(5).remoteRunnerUsage);
      } finally {
        await facade.stop();
      }
    });

    it('clears todos omitted after the observed list reached remaining zero', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        live.openTodos = {
          total: 1, done: 1, remaining: 0, hasInProgress: false, items: [],
        };
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_zero'), session: live });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.openTodos?.remaining).toBe(0);
        // worker-pool clears the completed list instead of keeping the zero-remaining object.
        live.openTodos = undefined;
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_clear'), session: live });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.openTodos).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('continues every remote field after a committed remote snapshot loses its receipt', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const initial = remoteFields(5);
        const live = makeSession({ remoteBackendState: remote, ...initial });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        const second = remoteFields(6);
        second.remoteRunnerUsage.generation = remote.generation;
        second.lastFailedTurn.failedAt = '2026-10-05T00:03:00.000Z';
        live.remoteRunnerUsage = second.remoteRunnerUsage;
        live.openTodos = second.openTodos;
        live.activeTurnOwners = [...initial.activeTurnOwners, ...second.activeTurnOwners];
        live.lastFailedTurn = second.lastFailedTurn;
        const original = store.writeSession.bind(store);
        vi.mocked(store.writeSession).mockImplementationOnce(async input => {
          await original(input);
          throw new Error('remote snapshot receipt lost after commit');
        });
        await expect(commitDurableLarkRemoteSnapshot({ facade, session: live })).rejects.toThrow(/receipt lost/);
        expect(read().remoteRunnerUsage).toEqual(second.remoteRunnerUsage);

        const third = remoteFields(7);
        third.remoteRunnerUsage.generation = remote.generation;
        live.remoteRunnerUsage = third.remoteRunnerUsage;
        live.openTodos = third.openTodos;
        live.activeTurnOwners = initial.activeTurnOwners;
        delete live.lastFailedTurn;
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_third'), session: live });
        expect(read()).toMatchObject({
          remoteRunnerUsage: third.remoteRunnerUsage,
          openTodos: third.openTodos,
          activeTurnOwners: initial.activeTurnOwners,
        });
        expect(read().lastFailedTurn).toBeUndefined();

        const fourth = remoteFields(8);
        fourth.remoteRunnerUsage.generation = remote.generation;
        live.remoteRunnerUsage = fourth.remoteRunnerUsage;
        live.openTodos = fourth.openTodos;
        live.activeTurnOwners = [];
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_fourth'), session: live });
        expect(read().remoteRunnerUsage).toEqual(fourth.remoteRunnerUsage);
        expect(read().openTodos).toEqual(fourth.openTodos);
        expect(read().activeTurnOwners ?? []).toEqual([]);
        expect(read().lastFailedTurn).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('accepts the first recovery-marker upgrade for an observed scheduled failure', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        live.lastFailedTurn!.turnId = 'schedule:task:12345678-1234-1234-1234-123456789012';
        const { recoveredRemoteTurn: _initiallyAbsent, ...ordinaryFailure } = live.lastFailedTurn!;
        live.lastFailedTurn = ordinaryFailure;
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        // recordFailedTurnTerminal preserves failedAt for this scheduled evidence upgrade.
        live.lastFailedTurn = { ...live.lastFailedTurn!, recoveredRemoteTurn: true };
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_recovered'), session: live });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn?.recoveredRemoteTurn).toBe(true);
      } finally {
        await facade.stop();
      }
    });

    it('keeps retry count and cooldown monotonic on the observed lane', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        clearRecoveredRemoteTurnMarker(live);
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        markRetryAttempt(live, new Date('2026-10-05T00:05:00.000Z'));
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_retry'), session: live });
        expect(read().lastFailedTurn).toMatchObject({ retryCount: 1, lastRetryAt: '2026-10-05T00:05:00.000Z' });

        live.lastFailedTurn = { ...live.lastFailedTurn!, retryCount: 0 };
        delete live.lastFailedTurn.lastRetryAt;
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_stale_retry'), session: live });
        expect(read().lastFailedTurn).toMatchObject({ retryCount: 1, lastRetryAt: '2026-10-05T00:05:00.000Z' });

        live.lastFailedTurn = structuredClone(read().lastFailedTurn);
        markRetryAttempt(live, new Date('2026-10-05T00:06:00.000Z'));
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_new_retry'), session: live });
        expect(read().lastFailedTurn).toMatchObject({ retryCount: 2, lastRetryAt: '2026-10-05T00:06:00.000Z' });
      } finally {
        await facade.stop();
      }
    });

    it('keeps a recovered marker for an unproven stale copy but allows provider-commit resolution', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const live = makeSession({ remoteBackendState: remote });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        live.lastFailedTurn = { ...remoteFields(5).lastFailedTurn };
        clearRecoveredRemoteTurnMarker(live);
        const recovered = structuredClone(live);
        recovered.lastFailedTurn!.recoveredRemoteTurn = true;
        await commitDurableLarkRemoteSnapshot({ facade, session: recovered });
        expect(read().lastFailedTurn?.recoveredRemoteTurn).toBe(true);

        await checkpointDurableLarkSession({ facade, message: makeMessage('om_stale'), session: live });
        expect(read().lastFailedTurn?.recoveredRemoteTurn).toBe(true);

        const resolved = structuredClone(live);
        resolved.durablePrimaryInputCommits = appendDurablePrimaryInputCommit([], {
          turnId: 'om_resolve', workerGeneration: 1, committedAt: '2026-10-05T00:06:00.000Z',
        }, 64).history;
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_resolve'), session: resolved });
        expect(read().lastFailedTurn?.recoveredRemoteTurn).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('does not replay a recovery marker that was cleared before its first canonical write', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      const read = () => parseDurablePrimarySessionRecord(records.get(key)!).session;
      try {
        const live = makeSession({ remoteBackendState: remote });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        live.lastFailedTurn = { ...remoteFields(5).lastFailedTurn };
        expect(clearRecoveredRemoteTurnMarker(live)).toBe(true);
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_clear'), session: live });
        expect(read().lastFailedTurn?.recoveredRemoteTurn).toBeUndefined();

        live.lastFailedTurn = { ...remoteFields(5).lastFailedTurn };
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_replay'), session: live });
        expect(read().lastFailedTurn?.recoveredRemoteTurn).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('does not reintroduce a recovered marker on the observed lane after it was cleared', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        clearRecoveredRemoteTurnMarker(live);
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_clear'), session: live });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.lastFailedTurn?.recoveredRemoteTurn)
          .toBeUndefined();
        // A late recovery replay on the same object re-marks the identical failure record.
        live.lastFailedTurn = { ...live.lastFailedTurn!, recoveredRemoteTurn: true };
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_replay'), session: live });
        const saved = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(saved.lastFailedTurn?.recoveredRemoteTurn).toBeUndefined();
      } finally {
        await facade.stop();
      }
    });

    it('keeps canonical owners when the observed snapshot omits the owner list', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        const live = makeSession({ remoteBackendState: remote, ...remoteFields(5) });
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: live });
        const owners = live.activeTurnOwners;
        live.activeTurnOwners = undefined;
        await checkpointDurableLarkSession({ facade, message: makeMessage('om_omit'), session: live });
        const saved = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(saved.activeTurnOwners).toEqual(owners);
      } finally {
        await facade.stop();
      }
    });

    it('allows an initial binding and metadata updates within one generation', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        await admitDurableLarkSession({
          facade, message: makeMessage('om_seed'),
          session: makeSession({ remoteBackendState: { ...remote, remoteSessionId: undefined } }),
        });
        for (const state of [remote, { ...remote, agentThreadId: 'updated' }]) {
          await checkpointDurableLarkSession({
            facade, message: makeMessage('om_pending'), session: makeSession({ remoteBackendState: state }),
          });
          expect(parseDurablePrimarySessionRecord(records.get(key)!).session.remoteBackendState).toEqual(state);
        }
      } finally {
        await facade.stop();
      }
    });

    it('allows a newer generation to clear a terminalized remote session', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
      try {
        await admitDurableLarkSession({
          facade, message: makeMessage('om_seed'), session: makeSession({ remoteBackendState: remote }),
        });
        const cleared = { version: 1, provider: 'demo', generation: 6 } as const;
        await commitDurableLarkSessionControl({
          facade, session: makeSession({ status: 'closed', remoteBackendState: cleared }),
          control: makeControl('op-retire', 'terminalize_orphan'), result: { status: 'closed' },
        });
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.remoteBackendState).toEqual(cleared);
      } finally {
        await facade.stop();
      }
    });

    it.each(['control', 'background'] as const)('retains the remote generation on a stale %s close but not for a successor', async path => {
      await withSqliteTempDir('botmux-close-lineage-', async dir => {
        const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
        const facade = createDurableSessionFacade({ store, ownerId: 'owner' });
        try {
          await admitDurableLarkSession({
            facade, message: makeMessage('om_seed'), session: makeSession({ remoteBackendState: remote }),
          });
          const session = makeSession({ status: 'closed', remoteBackendState: stale });
          const closed = path === 'background'
            ? await commitDurableLarkBackgroundClose({ facade, session, reason: 'idle' })
            : await commitDurableLarkSessionControl({
              facade, session, control: makeControl('op-close', 'close'), result: { status: 'closed' },
            });
          expect(closed.kind).toBe('committed');
          const saved = parseDurablePrimarySessionRecord((await store.readSession(key))!);
          expect(saved.session.status).toBe('closed');
          expect(saved.session.remoteBackendState).toEqual(remote);
          const successor = makeSession({ sessionId: 'session-2' });
          await admitDurableLarkSession({ facade, message: makeMessage('om_next'), session: successor });
          expect(parseDurablePrimarySessionRecord((await store.readSession(key))!).session.remoteBackendState).toBeUndefined();
        } finally {
          await facade.stop();
          await store.close();
        }
      });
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

    it('settles a canonical-only pending confirmation for the current admission and writes it back', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-canonical-current-effort' });
      const key = 'om_root::cli_test';
      const messageId = 'om_canonical_only_current';
      try {
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: makeSession() });
        await checkpointDurableLarkSession({
          facade,
          message: makeMessage(messageId),
          session: makeSession({ codexEffortTaskConfirmations: [makeEffort(messageId)] }),
        });

        const staleLocal = makeSession();
        const admitted = await admitDurableLarkSession({
          facade,
          message: makeMessage(messageId),
          session: staleLocal,
        });
        expect(admitted.kind).toBe('committed');
        const expected = [{ ...makeEffort(messageId), terminal: 'admitted' }];
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.codexEffortTaskConfirmations)
          .toEqual(expected);
        expect(staleLocal.codexEffortTaskConfirmations).toEqual(expected);
      } finally {
        await facade.stop();
      }
    });

    it('materializes confirmation terminal state from an existing provider commit', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-committed-confirmation-terminal' });
      const key = 'om_root::cli_test';
      const turnId = 'om_committed_but_nonterminal';
      try {
        await admitDurableLarkSession({
          facade,
          message: makeMessage('om_seed'),
          session: makeSession({
            codexEffortTaskConfirmations: [makeEffort(turnId)],
            durablePrimaryInputCommits: [{
              version: 1,
              turnId,
              workerGeneration: 3,
              dispatchAttempt: 1,
              committedAt: '2026-10-05T00:01:00.000Z',
            }],
          }),
        });
        const local = makeSession();
        const checkpoint = await checkpointDurableLarkSession({
          facade,
          message: makeMessage('om_after_commit'),
          session: local,
        });
        expect(checkpoint.kind).toBe('checkpointed');
        const persisted = parseDurablePrimarySessionRecord(records.get(key)!).session;
        expect(persisted.codexEffortTaskConfirmations).toEqual([{ ...makeEffort(turnId), terminal: 'admitted' }]);
        expect(persisted.durablePrimaryInputCommits).toEqual([
          expect.objectContaining({ turnId }),
        ]);
        expect(local.codexEffortTaskConfirmations).toEqual(persisted.codexEffortTaskConfirmations);
        expect(local.durablePrimaryInputCommits).toEqual(persisted.durablePrimaryInputCommits);
      } finally {
        await facade.stop();
      }
    });

    it('preserves provider commits reported while a checkpoint write is resolving', async () => {
      const { store, records } = fakeStore();
      const facade = createDurableSessionFacade({ store, ownerId: 'owner-late-provider-commit' });
      const key = 'om_root::cli_test';
      const lateProof = {
        version: 1 as const,
        turnId: 'om_late_provider_commit',
        workerGeneration: 4,
        dispatchAttempt: 2,
        committedAt: '2026-10-05T00:02:00.000Z',
      };
      try {
        await admitDurableLarkSession({ facade, message: makeMessage('om_seed'), session: makeSession() });
        const local = makeSession();
        const originalWrite = vi.mocked(store.writeSession).getMockImplementation()!;
        let injected = false;
        vi.mocked(store.writeSession).mockImplementation(async input => {
          const result = await originalWrite(input);
          if (!injected) {
            injected = true;
            local.durablePrimaryInputCommits = [lateProof];
          }
          return result;
        });

        const first = await checkpointDurableLarkSession({
          facade,
          message: makeMessage('om_before_late_commit'),
          session: local,
        });
        expect(first.kind).toBe('checkpointed');
        expect(injected).toBe(true);
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.durablePrimaryInputCommits).toBeUndefined();
        expect(local.durablePrimaryInputCommits).toEqual([lateProof]);

        const second = await checkpointDurableLarkSession({
          facade,
          message: makeMessage('om_after_late_commit'),
          session: local,
        });
        expect(second.kind).toBe('checkpointed');
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.durablePrimaryInputCommits)
          .toEqual([lateProof]);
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
        expect(persisted.codexEffortTaskConfirmations?.some(item => item.messageId === 'om_committed_in_canonical')).toBe(false);
        expect(persisted.durablePrimaryInputCommits).toEqual([
          expect.objectContaining({ turnId: 'om_committed_in_canonical' }),
        ]);
        expect(localWithoutCommits.durablePrimaryInputCommits).toEqual(persisted.durablePrimaryInputCommits);

        const admissionLocal = makeSession();
        const admitted = await admitDurableLarkSession({
          facade,
          message: makeMessage('om_after_capacity_checkpoint'),
          session: admissionLocal,
        });
        expect(admitted.kind).toBe('committed');
        expect(admissionLocal.durablePrimaryInputCommits).toEqual(persisted.durablePrimaryInputCommits);
        expect(parseDurablePrimarySessionRecord(records.get(key)!).session.durablePrimaryInputCommits)
          .toEqual(persisted.durablePrimaryInputCommits);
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
