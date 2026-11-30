/**
 * 多副本共用的一条 `auxiliary_state` 文档：先拿这条 key 的短租约，读当前值，算出新值，
 * 再按读到的版本号 CAS 写回。别的副本正持有租约或抢先写入时，退避后整段重读重算。
 *
 * primary 模式下各副本的数据目录相互独立，需要跨副本共享的辅助状态应放在协调存储里。
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { DurableCoordinationStore, DurableJson } from './durable-coordination.js';

export type DurableAuxDocumentStore = Pick<
  DurableCoordinationStore,
  'acquireSessionLease' | 'releaseSessionLease' | 'readAuxiliaryState' | 'writeAuxiliaryState'
> & Partial<Pick<DurableCoordinationStore, 'renewSessionLease' | 'listAuxiliaryStates'>>;

const LEASE_DURATION_MS = 10_000;
const ATTEMPTS = 10;
const BACKOFF_MS = 100;

/**
 * 同一进程内对同一 `(store, key)` 的更新按 FIFO 串行排队：
 * 协调存储租约允许同一 `ownerId` 同 `epoch` 重入获取并在单次结束时直接释放，若同进程两个协程
 * 并发进入同一 `key` 的租约窗口，先完成的协程在 `finally` 里释放租约会拆掉另一个协程仍在使用的锁。
 * 不同 `key` 与不同 `store` 实例之间完全并行；队列排空后立即回收 Map 条目。
 */
const storeKeyQueues = new WeakMap<DurableAuxDocumentStore, Map<string, Promise<void>>>();

function withInProcessKeyQueue<T>(
  store: DurableAuxDocumentStore,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  let keyQueues = storeKeyQueues.get(store);
  if (!keyQueues) {
    keyQueues = new Map<string, Promise<void>>();
    storeKeyQueues.set(store, keyQueues);
  }
  const previous = keyQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  keyQueues.set(key, tail);
  void tail.finally(() => {
    if (keyQueues!.get(key) === tail) {
      keyQueues!.delete(key);
    }
  });
  return current;
}

/**
 * 协调存储连不上、出错，或一直被别的副本占着，这次没读写成。调用方回可重试的 503，
 * 不能当成「没有这条记录」。
 */
export class DurableStoreUnavailableError extends Error {
  constructor(what: string, reason: string) {
    super(`${what} is temporarily unavailable: ${reason}`);
    this.name = 'DurableStoreUnavailableError';
  }
}

/**
 * 事务提交瞬间核验前置任务 guardKey 的 runToken 已被新执行者接管，立即中止不重试。
 */
export class DurableAuxFencedError extends Error {
  constructor(what: string) {
    super(`${what} write fenced by superseded runToken`);
    this.name = 'DurableAuxFencedError';
  }
}

async function guarded<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof DurableStoreUnavailableError || err instanceof DurableAuxFencedError) throw err;
    throw new DurableStoreUnavailableError(what, (err as Error)?.message ?? String(err));
  }
}

export interface DurableAuxDocumentMutation<T> {
  /** 要写回的新值；省略表示不用写（只读判断）。 */
  write?: DurableJson;
  result: T;
}

function label(key: string): string {
  return key.split('::')[1] ?? 'durable state';
}

export async function readAuxDocument(
  store: DurableAuxDocumentStore,
  key: string,
): Promise<{ value: DurableJson; revision: number; updatedAt: number } | undefined> {
  const record = await guarded(label(key), () => store.readAuxiliaryState(key));
  return record ? { value: record.value, revision: record.revision, updatedAt: record.updatedAt } : undefined;
}

/**
 * `mutate` 与 `beforeWrite` 自己抛的错原样往外抛（业务校验 / fencing 拦截）；协调存储本身的错误统一变成
 * {@link DurableStoreUnavailableError}。
 */
export async function mutateAuxDocument<T>(input: {
  store: DurableAuxDocumentStore;
  ownerId: string;
  key: string;
  mutate: (current: DurableJson | undefined) => DurableAuxDocumentMutation<T>;
  beforeWrite?: () => Promise<void> | void;
  guardKey?: string;
  guardRunToken?: string;
  attempts?: number;
}): Promise<T> {
  return withInProcessKeyQueue(input.store, input.key, async () => {
    const what = label(input.key);
    const attempts = input.attempts ?? ATTEMPTS;
    let reason = 'occupied';
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(BACKOFF_MS * attempt);
      const acquired = await guarded(what, () => input.store.acquireSessionLease({
        sessionKey: input.key,
        ownerId: input.ownerId,
        leaseDurationMs: LEASE_DURATION_MS,
      }));
      if (acquired.kind !== 'acquired') {
        reason = 'occupied';
        continue;
      }
      try {
        const current = await guarded(what, () => input.store.readAuxiliaryState(input.key));
        const next = input.mutate(current?.value);
        if (next.write === undefined) return next.result;
        if (input.beforeWrite) {
          await input.beforeWrite();
        }
        const value = next.write;
        const written = await guarded(what, () => input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: current?.revision ?? null,
          value,
          ...(input.guardKey !== undefined
            ? { guardKey: input.guardKey, guardRunToken: input.guardRunToken }
            : {}),
        }));
        if (written.kind === 'written') return next.result;
        if (written.kind === 'fenced') throw new DurableAuxFencedError(what);
        reason = written.kind;
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    }
    throw new DurableStoreUnavailableError(what, reason);
  });
}
