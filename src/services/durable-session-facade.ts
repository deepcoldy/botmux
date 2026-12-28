import { randomUUID } from 'node:crypto';
import type {
  DurableJson,
  DurableSessionRecord,
  DurableSessionLeaseStore,
  DurableSessionStateStore,
  SessionLease,
} from './durable-coordination.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';

export type DurableSessionFacadeStore = DurableSessionLeaseStore & DurableSessionStateStore;

export type DurableSessionExactValueBuilder = (
  current: DurableSessionRecord | undefined,
) => DurableJson;

export type DurableSessionFacadeWriteResult =
  | { kind: 'written'; lease: SessionLease; record: DurableSessionRecord; coalescedCount: number }
  | { kind: 'unchanged'; lease: SessionLease; record: DurableSessionRecord; coalescedCount: number }
  | {
      kind: 'occupied';
      ownerId: string;
      epoch: number;
      leaseUntil: number;
      coalescedCount: number;
    }
  | {
      kind: 'conflict';
      current?: DurableSessionRecord;
      coalescedCount: number;
    }
  | { kind: 'stale_lease'; coalescedCount: number }
  | { kind: 'stopped'; coalescedCount: number };

export interface DurableSessionFacadeStopResult {
  kind: 'stopped' | 'timed_out';
  pendingSessionKeys: string[];
  unreleasedSessionKeys: string[];
}

export type DurableSessionLeaseReleaseGuard = (
  lastCommittedSessionId: string | undefined,
  observedRevision: number | null | undefined,
) => boolean;

export interface DurableSessionFacade {
  readonly ownerId: string;
  /** Process-local proof that this facade currently retains the fencing lease
   * for one active Session lane. Callers still re-acquire the lease before a
   * mutation; this only prevents standby replicas from advertising another
   * owner's exact control partition. */
  ownsLease(sessionKey: string): boolean;
  /** Shadow snapshots may collapse queued updates to the newest value. */
  write(sessionKey: string, value: DurableJson): Promise<DurableSessionFacadeWriteResult>;
  /** Admission writes are FIFO and are never merged across distinct events. */
  writeExact(sessionKey: string, value: DurableJson): Promise<DurableSessionFacadeWriteResult>;
  /** Build one exact FIFO value from the leased current record inside the Session lane. */
  writeExactFromCurrent(
    sessionKey: string,
    buildValue: DurableSessionExactValueBuilder,
  ): Promise<DurableSessionFacadeWriteResult>;
  /** Release this facade's current lease in lane order, after checking `when` if supplied.
   * The predicate observes the latest primary sessionId and canonical revision after all
   * already-queued writes, so an older operation cannot release a later lifecycle's lease. */
  releaseLease(sessionKey: string, when?: DurableSessionLeaseReleaseGuard): Promise<boolean>;
  stop(timeoutMs?: number): Promise<DurableSessionFacadeStopResult>;
  terminate(): void;
}

export interface DurableSessionFacadeOptions {
  store: DurableSessionFacadeStore;
  /** 仅供确定性测试；生产默认值包含进程与随机 boot identity。 */
  ownerId?: string;
  leaseDurationMs?: number;
  shutdownMs?: number;
  /** Keep the acquired lease alive while the latest committed value owns a
   * live runtime. Omit for shadow/batch facades that need write-scoped leases. */
  keepLeaseAlive?: (value: DurableJson) => boolean;
  onLeaseLost?: (sessionKey: string, error: Error) => void;
}

interface PendingWriteBase {
  waiters: Array<{
    resolve: (result: DurableSessionFacadeWriteResult) => void;
    reject: (error: unknown) => void;
  }>;
}

type PendingWrite = PendingWriteBase & (
  | { mode: 'coalesced' | 'exact'; value: DurableJson }
  | { mode: 'exact-current'; buildValue: DurableSessionExactValueBuilder }
);

interface SessionLane {
  sessionKey: string;
  pending: PendingWrite[];
  releaseWaiters: Array<{
    when?: DurableSessionLeaseReleaseGuard;
    resolve: (released: boolean) => void;
  }>;
  running?: Promise<void>;
  lease?: SessionLease;
  lastCommittedSessionId?: string;
  observedRevision?: number | null;
  /** A dispatched write threw before its outcome was known. Fence releases until
   * a later successful write reconciles the lane; renewal keeps its existing policy. */
  uncertainWrite?: boolean;
  renewalTimer?: ReturnType<typeof setTimeout>;
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function validateOwnerId(value: string): string {
  const ownerId = value.trim();
  if (!ownerId || ownerId.length > 256) {
    throw new Error('durable session facade ownerId must contain at most 256 non-empty characters');
  }
  return ownerId;
}

function validateSessionKey(value: string): string {
  const sessionKey = value.trim();
  if (!sessionKey || sessionKey.length > 1_024) {
    throw new Error('durable session facade sessionKey must contain at most 1024 non-empty characters');
  }
  return sessionKey;
}

function cloneDurableJson(value: DurableJson): DurableJson {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('durable session value is not JSON-serializable');
  return JSON.parse(encoded) as DurableJson;
}

function cloneDurableSessionRecord(record: DurableSessionRecord): DurableSessionRecord {
  return { ...record, value: cloneDurableJson(record.value) };
}

function sameDurableJson(left: DurableJson, right: DurableJson): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function committedPrimarySessionId(value: DurableJson): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const session = (value as Record<string, unknown>).session;
  if (!session || typeof session !== 'object' || Array.isArray(session)) return undefined;
  const sessionId = (session as Record<string, unknown>).sessionId;
  return typeof sessionId === 'string' ? sessionId : undefined;
}

function sameSessionLease(left: SessionLease | undefined, right: SessionLease): boolean {
  return left?.sessionKey === right.sessionKey
    && left.ownerId === right.ownerId
    && left.epoch === right.epoch;
}

function timeoutPromise(ms: number): { promise: Promise<false>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    promise: new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    }),
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Serialize and coalesce provider-neutral Session state writes by stable key.
 *
 * This facade does not replace botmux's synchronous Session store. It is an
 * asynchronous coordination boundary: one boot-unique owner acquires a
 * fencing lease, reads the durable revision and writes with compare-and-set.
 * Updates queued behind an in-flight write are last-write-wins coalesced, while
 * different session keys may progress independently.
 */
export function createDurableSessionFacade(
  options: DurableSessionFacadeOptions,
): DurableSessionFacade {
  const ownerId = validateOwnerId(
    options.ownerId ?? `session-facade:${process.pid}:${randomUUID()}`,
  );
  const leaseDurationMs = boundedInteger(
    options.leaseDurationMs ?? 60_000,
    'leaseDurationMs',
    1_000,
    300_000,
  );
  const shutdownMs = boundedInteger(options.shutdownMs ?? 5_000, 'shutdownMs', 0, 300_000);
  const lanes = new Map<string, SessionLane>();
  let accepting = true;
  let terminated = false;
  let stopPromise: Promise<DurableSessionFacadeStopResult> | undefined;
  const leaseRenewalMs = Math.max(250, Math.floor(leaseDurationMs / 3));

  const isStopping = (): boolean => !accepting || terminated;

  const clearLaneRenewal = (lane: SessionLane): void => {
    if (lane.renewalTimer) clearTimeout(lane.renewalTimer);
    lane.renewalTimer = undefined;
  };

  const reportLeaseLoss = (lane: SessionLane, detail: unknown): void => {
    clearLaneRenewal(lane);
    lane.lease = undefined;
    const error = detail instanceof Error
      ? detail
      : new Error(`durable Session lease renewal failed: ${String(detail)}`);
    try { options.onLeaseLost?.(lane.sessionKey, error); } catch { /* observer only */ }
  };

  const armLaneRenewal = (lane: SessionLane, lease: SessionLease): void => {
    clearLaneRenewal(lane);
    if (isStopping() || lane.lease !== lease) return;
    lane.renewalTimer = setTimeout(() => {
      lane.renewalTimer = undefined;
      if (isStopping() || lane.lease !== lease) return;
      void options.store.renewSessionLease({ lease, leaseDurationMs }).then(result => {
        if (isStopping()) return;
        if (lane.lease !== lease) return;
        if (result.kind !== 'applied') {
          reportLeaseLoss(lane, 'stale lease');
          return;
        }
        lane.lease = result.lease;
        armLaneRenewal(lane, result.lease);
      }).catch(error => {
        if (!isStopping() && lane.lease === lease) {
          reportLeaseLoss(lane, error);
        }
      });
    }, leaseRenewalMs);
    lane.renewalTimer.unref?.();
  };

  const releaseLaneLease = async (lane: SessionLane, lease: SessionLease): Promise<boolean> => {
    if (lane.uncertainWrite) return false;
    clearLaneRenewal(lane);
    try {
      const result = await options.store.releaseSessionLease(lease);
      if (result.kind !== 'applied' && result.kind !== 'stale') return false;
      if (sameSessionLease(lane.lease, lease)) lane.lease = undefined;
      return true;
    } catch {
      return false;
    }
  };

  const stopAfterReleasing = async (
    lane: SessionLane,
    lease: SessionLease,
    coalescedCount: number,
  ): Promise<DurableSessionFacadeWriteResult> => {
    await releaseLaneLease(lane, lease);
    return { kind: 'stopped', coalescedCount };
  };

  const performWrite = async (
    lane: SessionLane,
    batch: PendingWrite,
    coalescedCount: number,
  ): Promise<DurableSessionFacadeWriteResult> => {
    if (isStopping()) return { kind: 'stopped', coalescedCount };
    const hadLeaseBeforeBatch = lane.lease !== undefined;
    let acquired;
    try {
      acquired = await options.store.acquireSessionLease({
        sessionKey: lane.sessionKey,
        ownerId,
        leaseDurationMs,
      });
    } catch (error) {
      if (isStopping()) return { kind: 'stopped', coalescedCount };
      throw error;
    }
    if (acquired.kind === 'occupied') {
      clearLaneRenewal(lane);
      lane.lease = undefined;
      if (isStopping()) return { kind: 'stopped', coalescedCount };
      return { ...acquired, coalescedCount };
    }
    lane.lease = acquired.lease;
    if (isStopping()) return await stopAfterReleasing(lane, acquired.lease, coalescedCount);

    let writeDispatched = false;
    try {
      const current = await options.store.readSession(lane.sessionKey);
      if (isStopping()) return await stopAfterReleasing(lane, acquired.lease, coalescedCount);
      lane.observedRevision = current?.revision ?? null;
      const value = batch.mode === 'exact-current'
        ? cloneDurableJson(batch.buildValue(current ? cloneDurableSessionRecord(current) : undefined))
        : batch.value;
      const keepLeaseAlive = options.keepLeaseAlive?.(value) === true;
      if (batch.mode === 'coalesced' && current && sameDurableJson(current.value, value)) {
        lane.lastCommittedSessionId = committedPrimarySessionId(value);
        lane.uncertainWrite = false;
        if (keepLeaseAlive) armLaneRenewal(lane, acquired.lease);
        else clearLaneRenewal(lane);
        return { kind: 'unchanged', lease: acquired.lease, record: current, coalescedCount };
      }
      writeDispatched = true;
      const written = await options.store.writeSession({
        lease: acquired.lease,
        expectedRevision: current?.revision ?? null,
        value,
      });
      if (written.kind === 'written') {
        lane.lastCommittedSessionId = committedPrimarySessionId(value);
        lane.observedRevision = written.record.revision;
        lane.uncertainWrite = false;
      }
      if (isStopping()) return await stopAfterReleasing(lane, acquired.lease, coalescedCount);
      if (written.kind === 'written') {
        if (keepLeaseAlive) armLaneRenewal(lane, acquired.lease);
        else clearLaneRenewal(lane);
        return { kind: 'written', lease: acquired.lease, record: written.record, coalescedCount };
      }
      if (written.kind === 'conflict') {
        if (keepLeaseAlive) armLaneRenewal(lane, acquired.lease);
        else clearLaneRenewal(lane);
        return { kind: 'conflict', current: written.current, coalescedCount };
      }
      if (keepLeaseAlive) {
        reportLeaseLoss(lane, 'lease was stale when committing the Session write');
      } else {
        clearLaneRenewal(lane);
      }
      lane.lease = undefined;
      return { kind: 'stale_lease', coalescedCount };
    } catch (error) {
      if (writeDispatched) lane.uncertainWrite = true;
      if (isStopping()) return await stopAfterReleasing(lane, acquired.lease, coalescedCount);
      if (writeDispatched) {
        // Preserve the existing live-lane renewal policy, but never release an
        // uncertain write. A fresh lease has no timer and may expire naturally.
        if (options.keepLeaseAlive && hadLeaseBeforeBatch) armLaneRenewal(lane, acquired.lease);
        else clearLaneRenewal(lane);
        throw error;
      }
      // Only keep renewing a lease this lane already owned before this batch.
      // A freshly acquired lease whose builder/read threw before any commit
      // must be released immediately instead of locking out peers indefinitely.
      if (options.keepLeaseAlive && hadLeaseBeforeBatch) armLaneRenewal(lane, acquired.lease);
      else await releaseLaneLease(lane, acquired.lease);
      throw error;
    }
  };

  const runLane = async (lane: SessionLane): Promise<void> => {
    while (lane.pending.length > 0 || lane.releaseWaiters.length > 0) {
      if (lane.pending.length > 0) {
        const batch = lane.pending.shift()!;
        let result: DurableSessionFacadeWriteResult;
        try {
          result = await performWrite(lane, batch, batch.waiters.length);
        } catch (error) {
          for (const waiter of batch.waiters) waiter.reject(error);
          continue;
        }
        for (const waiter of batch.waiters) waiter.resolve(result);
        continue;
      }
      const waiters = lane.releaseWaiters.splice(0);
      const lease = lane.lease;
      const shouldRelease = waiters.some(waiter =>
        !waiter.when || waiter.when(lane.lastCommittedSessionId, lane.observedRevision),
      );
      const released = lease
        ? (shouldRelease ? await releaseLaneLease(lane, lease) : false)
        : true;
      for (const waiter of waiters) waiter.resolve(released);
    }
  };

  const startLane = (lane: SessionLane): void => {
    if (lane.running) return;
    lane.running = runLane(lane).finally(() => {
      lane.running = undefined;
      if ((lane.pending.length > 0 || lane.releaseWaiters.length > 0) && !terminated) {
        startLane(lane);
      }
    });
  };

  const releaseLeases = async (
    deadline: number,
  ): Promise<{ timedOut: boolean; unreleased: string[] }> => {
    const entries = [...lanes.values()].flatMap(lane => lane.lease ? [{ lane, lease: lane.lease }] : []);
    if (entries.length === 0) return { timedOut: false, unreleased: [] };
    const releases = Promise.allSettled(entries.map(async ({ lane, lease }) => {
      await releaseLaneLease(lane, lease);
    }));
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining === 0) {
      const settled = await Promise.race([
        releases.then(() => true as const),
        new Promise<false>(resolve => setTimeout(() => resolve(false), 0)),
      ]);
      return {
        timedOut: !settled,
        unreleased: entries
          .filter(({ lane, lease }) => sameSessionLease(lane.lease, lease))
          .map(({ lane }) => lane.sessionKey),
      };
    }
    const timeout = timeoutPromise(remaining);
    const settled = await Promise.race([releases.then(() => true as const), timeout.promise]);
    timeout.cancel();
    return {
      timedOut: !settled,
      unreleased: entries
        .filter(({ lane, lease }) => sameSessionLease(lane.lease, lease))
        .map(({ lane }) => lane.sessionKey),
    };
  };

  return {
    ownerId,
    ownsLease: rawSessionKey => {
      const sessionKey = validateSessionKey(rawSessionKey);
      return !terminated && lanes.get(sessionKey)?.lease !== undefined;
    },
    write: (rawSessionKey, rawValue) => {
      const sessionKey = validateSessionKey(rawSessionKey);
      const value = cloneDurableJson(rawValue);
      if (!accepting || terminated) {
        return Promise.resolve({ kind: 'stopped', coalescedCount: 1 });
      }
      let lane = lanes.get(sessionKey);
      if (!lane) {
        lane = { sessionKey, pending: [], releaseWaiters: [] };
        lanes.set(sessionKey, lane);
      }
      return new Promise<DurableSessionFacadeWriteResult>((resolve, reject) => {
        const tail = lane!.pending.at(-1);
        if (tail?.mode === 'coalesced') {
          tail.value = value;
          tail.waiters.push({ resolve, reject });
        } else {
          lane!.pending.push({ mode: 'coalesced', value, waiters: [{ resolve, reject }] });
        }
        startLane(lane!);
      });
    },
    writeExact: (rawSessionKey, rawValue) => {
      const sessionKey = validateSessionKey(rawSessionKey);
      const value = cloneDurableJson(rawValue);
      if (!accepting || terminated) {
        return Promise.resolve({ kind: 'stopped', coalescedCount: 1 });
      }
      let lane = lanes.get(sessionKey);
      if (!lane) {
        lane = { sessionKey, pending: [], releaseWaiters: [] };
        lanes.set(sessionKey, lane);
      }
      return new Promise<DurableSessionFacadeWriteResult>((resolve, reject) => {
        lane!.pending.push({ mode: 'exact', value, waiters: [{ resolve, reject }] });
        startLane(lane!);
      });
    },
    writeExactFromCurrent: (rawSessionKey, buildValue) => {
      const sessionKey = validateSessionKey(rawSessionKey);
      if (typeof buildValue !== 'function') {
        return Promise.reject(new Error('durable exact Session value builder must be a function'));
      }
      if (!accepting || terminated) {
        return Promise.resolve({ kind: 'stopped', coalescedCount: 1 });
      }
      let lane = lanes.get(sessionKey);
      if (!lane) {
        lane = { sessionKey, pending: [], releaseWaiters: [] };
        lanes.set(sessionKey, lane);
      }
      return new Promise<DurableSessionFacadeWriteResult>((resolve, reject) => {
        lane!.pending.push({ mode: 'exact-current', buildValue, waiters: [{ resolve, reject }] });
        startLane(lane!);
      });
    },
    releaseLease: (rawSessionKey, when) => {
      const sessionKey = validateSessionKey(rawSessionKey);
      if (!accepting || terminated) return Promise.resolve(false);
      let lane = lanes.get(sessionKey);
      if (!lane) {
        lane = { sessionKey, pending: [], releaseWaiters: [] };
        lanes.set(sessionKey, lane);
      }
      return new Promise<boolean>(resolve => {
        lane!.releaseWaiters.push({ when, resolve });
        startLane(lane!);
      });
    },
    stop: (timeoutMs = shutdownMs) => {
      if (stopPromise) return stopPromise;
      const budget = boundedInteger(timeoutMs, 'timeoutMs', 0, 300_000);
      accepting = false;
      stopPromise = (async () => {
        const deadline = Date.now() + budget;
        const running = [...lanes.values()].flatMap(lane => lane.running ? [lane.running] : []);
        let drained = running.length === 0;
        if (!drained && budget > 0) {
          const timeout = timeoutPromise(budget);
          drained = await Promise.race([
            Promise.allSettled(running).then(() => true as const),
            timeout.promise,
          ]);
          timeout.cancel();
        }
        const release = await releaseLeases(deadline);
        const pendingSessionKeys = [...lanes.values()]
          .filter(lane => !!lane.running || lane.pending.length > 0)
          .map(lane => lane.sessionKey);
        return {
          kind: drained && !release.timedOut && release.unreleased.length === 0
            ? 'stopped'
            : 'timed_out',
          pendingSessionKeys,
          unreleasedSessionKeys: release.unreleased,
        };
      })();
      return stopPromise;
    },
    terminate: () => {
      accepting = false;
      terminated = true;
      for (const lane of lanes.values()) {
        clearLaneRenewal(lane);
        const releaseWaiters = lane.releaseWaiters.splice(0);
        for (const waiter of releaseWaiters) waiter.resolve(false);
        const pending = lane.pending.splice(0);
        for (const batch of pending) {
          const result: DurableSessionFacadeWriteResult = {
            kind: 'stopped',
            coalescedCount: batch.waiters.length,
          };
          for (const waiter of batch.waiters) waiter.resolve(result);
        }
      }
    },
  };
}
