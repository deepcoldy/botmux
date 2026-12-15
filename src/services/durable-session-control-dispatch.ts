import type {
  ControlOperationAttempt,
  DurableControlOperationRecord,
  DurableCoordinationStore,
  DurableJson,
  SessionLease,
} from './durable-coordination.js';
import type { DurableLarkSessionControlClaim } from './durable-lark-session-control.js';
import type {
  DurableSessionControlDispatchContext,
  DurableSessionControlDispatchResult,
} from './durable-session-control-consumer.js';
import {
  DurableSessionControlDeferredError,
  DurableSessionControlOwnerHandoffError,
} from './durable-session-control-errors.js';

export type DurableSessionControlEffectResult =
  | { kind: 'completed'; result: DurableJson }
  | { kind: 'not_applied'; error: string }
  | { kind: 'ambiguous'; error: string };

export type DurableSessionControlReconcileResult =
  | { kind: 'completed'; result: DurableJson; evidence: DurableJson }
  | { kind: 'not_applied'; error: string; evidence: DurableJson }
  | { kind: 'unknown'; error: string };

export interface DurableSessionControlTarget {
  sessionKey: string;
  operationPayload: DurableJson;
  /**
   * Optional durable pre-effect fence armed immediately before
   * `beginControlOperationAttempt` moves a `pending` operation into
   * `attempting`, allowing a crash before the side-effect boundary to be
   * safely proven `not_applied` during reconciliation.
   */
  prepareAttempt?(nextAttempt: number, signal: AbortSignal, lease: SessionLease): Promise<void>;
  execute(signal: AbortSignal, attempt: ControlOperationAttempt): Promise<DurableSessionControlEffectResult>;
  reconcile(
    signal: AbortSignal,
    operation: DurableControlOperationRecord,
  ): Promise<DurableSessionControlReconcileResult>;
  /**
   * 把 completed result 投影到 canonical Session，并持久化任何用户可见输出。
   * 它必须幂等；只有返回后 Inbox 才会 complete。
   */
  commit(result: DurableJson, signal: AbortSignal, lease: SessionLease): Promise<void>;
}

export type DurableSessionControlResolution =
  | { kind: 'target'; target: DurableSessionControlTarget }
  | {
      kind: 'ignored';
      reason: string;
      /**
       * A previous consumer may already have crossed the control-operation
       * boundary before the canonical lifecycle made this event obsolete.
       * Terminal ignores must settle that durable operation as a no-op before
       * the Inbox row can be completed again.
       */
      settleExistingOperation?: {
        result: DurableJson;
        evidence: DurableJson;
      };
    };

export interface DurableSessionControlDispatchOptions {
  store: DurableCoordinationStore;
  /** 必须与 canonical Session facade 使用同一个 boot-unique owner id。 */
  sessionOwnerId: string;
  /** Optional proof that this replica already owns a live Session lease for
   *  `sessionKey`. Used by terminal-ignore cleanup to avoid leaking a newly
   *  acquired lease while never releasing an active session's live lease. */
  ownsSessionLease?(sessionKey: string): boolean;
  resolve(
    control: DurableLarkSessionControlClaim,
    context: DurableSessionControlDispatchContext,
  ): Promise<DurableSessionControlResolution>;
  sessionLeaseDurationMs?: number;
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('durable session control lost inbox ownership');
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim().slice(0, 2_048) || 'control effect failed with an unknown outcome';
}

const sessionControlQueues = new WeakMap<DurableCoordinationStore, Map<string, Promise<void>>>();

/** Different control partitions may share one live Session and facade owner. Serialize
 * lifecycle work per store+anchor so same-owner close/resume cannot interleave their
 * canonical/output stages; distinct processes remain fenced by the Session lease. */
async function serializeSessionLifecycle<T>(
  store: DurableCoordinationStore,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  let queues = sessionControlQueues.get(store);
  if (!queues) {
    queues = new Map();
    sessionControlQueues.set(store, queues);
  }
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  queues.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/**
 * 将 owner-routed Inbox claim 与稳定 control operation 状态机连接起来。
 *
 * resolve 完成权限、目标和所有本地 preflight；beginControlOperationAttempt 是唯一
 * 副作用边界。operation completed 但 canonical commit 未完成时，后续 owner 只重做
 * commit，不会重放 provider effect。ambiguous 必须先通过 target.reconcile 对账。
 */
export function createDurableSessionControlDispatch(
  options: DurableSessionControlDispatchOptions,
): (
  control: DurableLarkSessionControlClaim,
  context: DurableSessionControlDispatchContext,
) => Promise<DurableSessionControlDispatchResult> {
  const ownerId = options.sessionOwnerId.trim();
  if (!ownerId || ownerId.length > 256) {
    throw new Error('durable session control sessionOwnerId must be bounded non-empty text');
  }
  const leaseDurationMs = boundedInteger(
    options.sessionLeaseDurationMs ?? 60_000,
    'sessionLeaseDurationMs',
    1_000,
    300_000,
  );

  const settleTerminalIgnore = async (
    control: DurableLarkSessionControlClaim,
    resolution: Extract<DurableSessionControlResolution, { kind: 'ignored' }>,
  ): Promise<void> => {
    if (!resolution.settleExistingOperation) return;
    let record = await options.store.readControlOperation(control.operationId);
    if (!record || record.state === 'completed') return;
    const alreadyOwned = options.ownsSessionLease?.(record.sessionKey) === true;
    const acquired = await options.store.acquireSessionLease({
      sessionKey: record.sessionKey,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind === 'occupied') {
      throw new DurableSessionControlOwnerHandoffError(
        `durable session control Session is occupied by ${acquired.ownerId}`,
      );
    }
    try {
      record = await options.store.readControlOperation(control.operationId);
      if (!record || record.state === 'completed') return;
      if (record.sessionKey !== acquired.lease.sessionKey) {
        throw new Error(`durable session control operation moved ${control.operationId}`);
      }
      if (record.state === 'pending' || record.state === 'attempting') {
        const begun = await options.store.beginControlOperationAttempt({
          lease: acquired.lease,
          operationId: control.operationId,
        });
        if (begun.kind === 'applied') {
          const completed = await options.store.completeControlOperationAttempt({
            attempt: begun.attempt,
            result: resolution.settleExistingOperation.result,
          });
          if (completed.kind === 'applied') return;
        } else if (begun.kind === 'not_pending') {
          record = begun.record;
        } else {
          throw new Error(
            `durable terminal ignore could not begin ${control.operationId}: ${begun.kind}`,
          );
        }
        record = await options.store.readControlOperation(control.operationId) ?? record;
        if (record.state === 'completed') return;
        if (record.state === 'attempting') {
          throw new Error(`durable terminal ignore attempt is still owned ${control.operationId}`);
        }
      }
      if (record.state === 'ambiguous') {
        const reconciled = await options.store.reconcileControlOperation({
          lease: acquired.lease,
          operationId: control.operationId,
          expectedAttempt: record.attempts,
          outcome: {
            kind: 'completed',
            result: resolution.settleExistingOperation.result,
            evidence: resolution.settleExistingOperation.evidence,
          },
        });
        if (reconciled.kind === 'applied' || (await options.store.readControlOperation(
          control.operationId,
        ))?.state === 'completed') return;
      }
      throw new Error(`durable terminal ignore settlement lost ${control.operationId}`);
    } finally {
      if (!alreadyOwned) {
        await options.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    }
  };

  const dispatch = async (
    control: DurableLarkSessionControlClaim,
    context: DurableSessionControlDispatchContext,
  ): Promise<DurableSessionControlDispatchResult> => {
    if (context.signal.aborted) throw abortError(context.signal);
    const resolved = await options.resolve(control, context);
    if (context.signal.aborted) throw abortError(context.signal);
    if (resolved.kind === 'ignored') {
      const reason = resolved.reason.trim();
      if (!reason || reason.length > 512) {
        throw new Error('durable session control ignored result requires a bounded reason');
      }
      await settleTerminalIgnore(control, resolved);
      return { kind: 'ignored', reason };
    }
    const target = resolved.target;
    const acquired = await options.store.acquireSessionLease({
      sessionKey: target.sessionKey,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind === 'occupied') {
      throw new DurableSessionControlOwnerHandoffError(
        `durable session control Session is occupied by ${acquired.ownerId}`,
        { sessionKey: target.sessionKey, ownerId: acquired.ownerId },
      );
    }
    const inserted = await options.store.enqueueControlOperation({
      lease: acquired.lease,
      operation: {
        operationId: control.operationId,
        sessionKey: target.sessionKey,
        payload: target.operationPayload,
        createdAt: context.claim.event.createdAt,
      },
    });
    if (inserted.kind === 'conflict') {
      throw new Error(`durable session control operation conflict ${control.operationId}`);
    }
    if (inserted.kind === 'stale_lease') {
      throw new Error(`durable session control lost Session lease ${target.sessionKey}`);
    }

    let record = await options.store.readControlOperation(control.operationId);
    if (!record) throw new Error(`durable session control operation disappeared ${control.operationId}`);

    const reconcile = async (
      ambiguous: DurableControlOperationRecord,
    ): Promise<DurableControlOperationRecord> => {
      const reconciled = await target.reconcile(context.signal, ambiguous);
      if (context.signal.aborted) throw abortError(context.signal);
      if (reconciled.kind === 'unknown') throw new Error(reconciled.error);
      const mutation = await options.store.reconcileControlOperation({
        lease: acquired.lease,
        operationId: control.operationId,
        expectedAttempt: ambiguous.attempts,
        outcome: reconciled.kind === 'completed'
          ? {
              kind: 'completed',
              result: reconciled.result,
              evidence: reconciled.evidence,
            }
          : {
              kind: 'not_applied',
              error: reconciled.error,
              evidence: reconciled.evidence,
            },
      });
      if (mutation.kind !== 'applied') {
        throw new Error(`durable session control reconciliation lost ${control.operationId}`);
      }
      if (mutation.record.state === 'pending') {
        const message = 'durable session control backend proved not-applied; retrying safely';
        throw control.action === 'terminalize_orphan'
          ? new DurableSessionControlDeferredError(message)
          : new Error(message);
      }
      return mutation.record;
    };

    if (record.state === 'ambiguous') record = await reconcile(record);
    // An `attempting` row left behind by a previous lease owner/epoch must go
    // through beginControlOperationAttempt so the store can atomically fence
    // the stale attempt into `ambiguous` for reconciliation, while a still-live
    // same-owner/same-epoch attempt remains `attempting` and throws below.
    if (record.state === 'pending' || record.state === 'attempting') {
      if (record.state === 'pending' && target.prepareAttempt) {
        await target.prepareAttempt(record.attempts + 1, context.signal, acquired.lease);
        if (context.signal.aborted) throw abortError(context.signal);
      }
      const begun = await options.store.beginControlOperationAttempt({
        lease: acquired.lease,
        operationId: control.operationId,
      });
      if (begun.kind === 'not_pending') {
        record = begun.record.state === 'ambiguous'
          ? await reconcile(begun.record)
          : begun.record;
      } else if (begun.kind !== 'applied') {
        throw new Error(`durable session control could not begin ${control.operationId}: ${begun.kind}`);
      } else {
        let effect: DurableSessionControlEffectResult;
        try {
          effect = await target.execute(context.signal, begun.attempt);
        } catch (error) {
          await options.store.markControlOperationAmbiguous({
            attempt: begun.attempt,
            error: errorText(error),
          });
          throw error;
        }
        if (effect.kind === 'not_applied') {
          const retried = await options.store.retryControlOperationAttempt({
            attempt: begun.attempt,
            error: effect.error,
          });
          if (retried.kind !== 'applied') {
            throw new Error(`durable session control safe retry lost ${control.operationId}`);
          }
          throw control.action === 'terminalize_orphan'
            ? new DurableSessionControlDeferredError(effect.error)
            : new Error(effect.error);
        }
        if (effect.kind === 'ambiguous') {
          const ambiguous = await options.store.markControlOperationAmbiguous({
            attempt: begun.attempt,
            error: effect.error,
          });
          if (ambiguous.kind !== 'applied') {
            throw new Error(`durable session control ambiguity lost ${control.operationId}`);
          }
          throw new Error(effect.error);
        }
        const completed = await options.store.completeControlOperationAttempt({
          attempt: begun.attempt,
          result: effect.result,
        });
        if (completed.kind !== 'applied') {
          throw new Error(`durable session control completion lost ${control.operationId}`);
        }
        record = completed.record;
      }
    }
    if (record.state === 'attempting') {
      throw new Error(`durable session control attempt is still owned ${control.operationId}`);
    }
    if (record.state !== 'completed' || record.result === undefined) {
      throw new Error(`durable session control is not completed ${control.operationId}`);
    }
    if (context.signal.aborted) throw abortError(context.signal);
    await target.commit(record.result, context.signal, acquired.lease);
    if (context.signal.aborted) throw abortError(context.signal);
    return { kind: 'settled' };
  };
  return async (control, context) => {
    if (control.action !== 'close' && control.action !== 'resume') {
      return dispatch(control, context);
    }
    return serializeSessionLifecycle(
      options.store,
      `${control.larkAppId}\0${control.rootId}`,
      () => dispatch(control, context),
    );
  };
}
