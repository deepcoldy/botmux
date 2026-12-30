import { AsyncLocalStorage } from 'node:async_hooks';

interface ScenarioScope {
  controller: AbortController;
  resources: Set<{ release: () => Promise<void>; retainOnSuccess: boolean }>;
  finished: boolean;
}
const scopes = new AsyncLocalStorage<ScenarioScope>();
/** Budget for one cleanup operation (a single close/flush/source/destroy). */
export const SCENARIO_CLEANUP_TIMEOUT_MS = 30_000;
/**
 * Worst-case serial lane teardown: the context close bound, the browser
 * graceful-close bound, and the owned-process kill bound, plus scheduling
 * margin. Both the project runner's teardown budget and the case-level
 * half-built-session release must wait for this chain instead of racing a
 * shorter outer deadline while Chromium cleanup continues.
 */
export const LANE_CLEANUP_BUDGET_MS = 3 * SCENARIO_CLEANUP_TIMEOUT_MS;
/**
 * agent.destroy wraps report finalization: flush and source are each bounded
 * serially by SCENARIO_CLEANUP_TIMEOUT_MS, then the native destroy runs under
 * the same outer race. The outer budget must cover the serial sum, or a
 * slow-but-progressing report write (each stage inside its own bound) loses to
 * a shorter outer timer and fails an otherwise passing case.
 */
export const AGENT_DESTROY_TIMEOUT_MS = 3 * SCENARIO_CLEANUP_TIMEOUT_MS;
/**
 * Resources release in parallel. The slowest release is the agent chain above
 * (plus scheduling margin); this outer cap only backs releases that ignore
 * their own per-operation bound.
 */
export const SCENARIO_RESOURCE_CLEANUP_TIMEOUT_MS = 4 * SCENARIO_CLEANUP_TIMEOUT_MS;

/** Bound teardown even when called by the runner outside a scenario scope.
 * The original promise keeps a rejection handler after the deadline. */
export async function boundedCleanup<T>(
  label: string,
  run: () => Promise<T>,
  timeoutMs: number = SCENARIO_CLEANUP_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export function scenarioSignal(): AbortSignal | undefined {
  return scopes.getStore()?.controller.signal;
}

/** Register immediately after acquisition, including a late launch that
 * resolves after cancellation. Resource closure must be idempotent. */
export function registerScenarioResource(close: () => Promise<void>, retainOnSuccess = false): () => void {
  const scope = scopes.getStore();
  if (!scope) return () => {};
  let closing: Promise<void> | undefined;
  const release = () => closing ??= Promise.resolve().then(close).catch(error => {
    console.error('[e2e] Scenario resource cleanup failed:', error);
    throw error;
  });
  const resource = { release, retainOnSuccess };
  scope.resources.add(resource);
  if (scope.controller.signal.aborted || scope.finished) void release().catch(() => {});
  return () => scope.resources.delete(resource);
}

function untilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return run(); })
      .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** A runner timeout must close its browsers before retries or other lanes
 * inherit their memory and chat leases. Phase nodes retain resources on normal
 * return because their following steps share the same case session. */
export async function runWithScenarioLifecycle<T>(signal: AbortSignal | undefined,
  run: () => Promise<T>, retainOnSuccess = false): Promise<T> {
  const controller = new AbortController();
  const scope: ScenarioScope = { controller, resources: new Set(), finished: false };
  const abort = () => controller.abort(signal?.reason);
  const closing = new Map<boolean, Promise<unknown[]>>();
  const close = (includeRetained: boolean): Promise<unknown[]> => {
    const existing = closing.get(includeRetained);
    if (existing) return existing;
    const task = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.allSettled([...scope.resources].filter(resource => includeRetained || !resource.retainOnSuccess).map(resource => resource.release())).then(results =>
            results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)),
          new Promise<unknown[]>(resolve => {
            timer = setTimeout(() => {
              const error = new Error(`Scenario resource cleanup timed out after ${SCENARIO_RESOURCE_CLEANUP_TIMEOUT_MS}ms`);
              console.error('[e2e]', error.message);
              resolve([error]);
            }, SCENARIO_RESOURCE_CLEANUP_TIMEOUT_MS);
          }),
        ]);
      } finally { clearTimeout(timer); }
    })();
    closing.set(includeRetained, task);
    return task;
  };
  const onAbort = () => { void close(true); };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  controller.signal.addEventListener('abort', onAbort, { once: true });
  let succeeded = false;
  try {
    return await scopes.run(scope, async () => {
      const result = await untilAborted(controller.signal, run);
      succeeded = true;
      return result;
    });
  } finally {
    scope.finished = true;
    const failures = !succeeded || !retainOnSuccess ? await close(controller.signal.aborted) : [];
    if (controller.signal.aborted) await close(true);
    scope.resources.clear();
    signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
    // Cancellation during cleanup must not turn a timed-out attempt green.
    if (succeeded) controller.signal.throwIfAborted();
    if (succeeded && failures.length) throw new AggregateError(failures, 'Scenario resource cleanup failed');
  }
}

/** Preserve the timeout declared by the migrated suite; its expiration aborts
 * the entire attempt, so the runner cannot start its retry beside old UI work. */
export async function runScenarioStage(label: string, timeoutMs: number, run: () => Promise<void>): Promise<void> {
  const scope = scopes.getStore();
  if (!scope) throw new Error('Scenario stage requires a lifecycle scope');
  const timer = setTimeout(() => scope.controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  try { await untilAborted(scope.controller.signal, run); }
  finally { clearTimeout(timer); }
}
