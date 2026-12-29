import {
  DurableConfigReadCapacityError,
  type DurableConfigInspection,
} from './durable-config-coordinator.js';

export interface DurableConfigReloadWatcherStatus {
  state: 'starting' | 'in_sync' | 'blocked' | 'error' | 'stopped';
  inspection?: DurableConfigInspection;
  appliedRecordRevision?: number;
  appliedFileSha256?: string;
  appliedAt?: number;
  error?: string;
}

export interface DurableConfigReloadWatcher {
  ready: Promise<void>;
  status(): DurableConfigReloadWatcherStatus;
  checkNow(): Promise<void>;
  stop(): Promise<void>;
  terminate(): void;
}

export interface DurableConfigApplyProof {
  /** Hash of the exact bytes consumed by the apply, not a later pathname read. */
  fileSha256: string;
}

export interface DurableConfigReloadWatcherOptions {
  inspect(): Promise<DurableConfigInspection>;
  apply(inspection: DurableConfigInspection): Promise<DurableConfigApplyProof>;
  initialApplied?: DurableConfigInspection;
  intervalMs?: number;
  /** A single check (inspect + apply) running longer than this is published as
   *  `durable_config_reload_stalled` until it settles. */
  stallAfterMs?: number;
  /** An inspection (read-only) that has not settled after this long is
   *  abandoned and a fresh check may start; its late result is discarded.
   *  A hung apply is never abandoned, because a second apply could overlap its
   *  side effects. Defaults to three times `stallAfterMs`. */
  abandonInspectAfterMs?: number;
  /** Automatic retry cadence while the CAS is blocked or the provider fails.
   *  Explicit `checkNow()` calls bypass this delay. */
  blockedRetryMs?: number;
  now?: () => number;
  onStatus?: (status: DurableConfigReloadWatcherStatus) => void;
  onError?: (error: unknown) => void;
}

function interval(value: number | undefined): number {
  const result = value ?? 500;
  if (!Number.isSafeInteger(result) || result < 100 || result > 60_000) {
    throw new Error('durable config reload intervalMs must be an integer between 100 and 60000');
  }
  return result;
}

function blockedRetryInterval(value: number | undefined, intervalMs: number): number {
  const result = value ?? Math.max(10_000, intervalMs);
  if (!Number.isSafeInteger(result) || result < intervalMs || result > 60_000) {
    throw new Error('durable config reload blockedRetryMs must be an integer between intervalMs and 60000');
  }
  return result;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 512);
}

function appliedIdentity(value: DurableConfigInspection | undefined): {
  revision?: number;
  fileSha256?: string;
} {
  return value?.status === 'in_sync'
    ? { revision: value.recordRevision, fileSha256: value.fileSha256 }
    : {};
}

/**
 * Observe the shared config CAS and hot-apply every newly committed generation.
 *
 * The watcher never repairs drift and never writes configuration. `prepared`,
 * `content_drift`, path mismatch, legacy, and uninitialised states stay blocked
 * until the authoritative mutation/recovery path makes the record `in_sync`.
 */
export function startDurableConfigReloadWatcher(
  options: DurableConfigReloadWatcherOptions,
): DurableConfigReloadWatcher {
  const intervalMs = interval(options.intervalMs);
  const blockedRetryMs = blockedRetryInterval(options.blockedRetryMs, intervalMs);
  const stallAfterMs = options.stallAfterMs ?? 60_000;
  const abandonInspectAfterMs = options.abandonInspectAfterMs ?? stallAfterMs * 3;
  const now = options.now ?? Date.now;
  const initial = appliedIdentity(options.initialApplied);
  let appliedRecordRevision = initial.revision;
  let appliedFileSha256 = initial.fileSha256;
  let current: DurableConfigReloadWatcherStatus = {
    state: 'starting',
    ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
    ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
  };
  let stopped = false;
  let running: Promise<void> | undefined;
  // Every check gets a generation; only the latest one may publish or advance
  // the applied identity, so an abandoned inspection that settles late is inert.
  let generation = 0;
  // At most one abandoned inspection may still be pending. Each hung fs read
  // can hold a worker-pool thread on shared storage, so abandoning more would
  // starve the pool instead of recovering.
  let abandonedInspection: Promise<unknown> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let nextAutomaticCheckAt = 0;

  const publish = (next: DurableConfigReloadWatcherStatus): void => {
    current = next;
    try { options.onStatus?.(next); } catch { /* observers cannot alter reload */ }
  };
  const report = (error: unknown): void => {
    try { options.onError?.(error); } catch { /* observers cannot alter reload */ }
  };
  const retryCapacity = (error: unknown): boolean => {
    if (!(error instanceof DurableConfigReadCapacityError)) return false;
    nextAutomaticCheckAt = 0;
    if (current.state === 'starting' && options.initialApplied?.status === 'in_sync'
        && appliedRecordRevision !== undefined && appliedFileSha256 !== undefined) {
      publish({
        state: 'in_sync',
        inspection: options.initialApplied,
        appliedRecordRevision,
        appliedFileSha256,
      });
    }
    return true;
  };

  interface Attempt {
    generation: number;
    phase: 'inspect' | 'apply' | 'done';
    inspecting?: Promise<DurableConfigInspection>;
  }

  const check = async (attempt: Attempt): Promise<void> => {
    if (stopped) return;
    const superseded = (): boolean => attempt.generation !== generation;
    let inspection: DurableConfigInspection;
    try {
      attempt.inspecting = options.inspect();
      inspection = await attempt.inspecting;
    } catch (error) {
      if (superseded() || stopped) return;
      if (retryCapacity(error)) return;
      nextAutomaticCheckAt = now() + blockedRetryMs;
      const message = errorText(error);
      publish({
        state: 'error',
        ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
        ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
        error: message,
      });
      report(error);
      return;
    }
    if (superseded() || stopped) return;
    if (inspection.status !== 'in_sync' || inspection.recordRevision === undefined) {
      nextAutomaticCheckAt = now() + blockedRetryMs;
      publish({
        state: 'blocked',
        inspection,
        ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
        ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
        error: `durable_config_reload_${inspection.status}`,
      });
      return;
    }
    nextAutomaticCheckAt = 0;
    if (inspection.fileSha256 === appliedFileSha256) {
      // Same bytes, possibly under a later revision: a CAS commit that changed
      // nothing (path rebind, reconcile, or a write of identical content).
      // There is nothing to reload; advance the applied revision without
      // repeating apply side effects.
      appliedRecordRevision = inspection.recordRevision;
      publish({
        state: 'in_sync',
        inspection,
        appliedRecordRevision,
        appliedFileSha256,
        ...(current.appliedAt === undefined ? {} : { appliedAt: current.appliedAt }),
      });
      return;
    }
    attempt.phase = 'apply';
    try {
      const proof = await options.apply(inspection);
      if (superseded() || stopped) return;
      if (typeof proof?.fileSha256 !== 'string'
          || !/^[0-9a-f]{64}$/.test(proof.fileSha256)
          || proof.fileSha256 !== inspection.fileSha256) {
        // Only the bytes actually consumed by apply can prove the in-memory
        // generation. A later fresh read would still miss an apply→restore ABA.
        nextAutomaticCheckAt = now() + blockedRetryMs;
        const proofError = 'durable_config_reload_apply_proof_mismatch';
        publish({
          state: 'error',
          inspection,
          ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
          ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
          error: proofError,
        });
        report(new Error(proofError));
        return;
      }
      appliedRecordRevision = inspection.recordRevision;
      appliedFileSha256 = inspection.fileSha256;
      publish({
        state: 'in_sync',
        inspection,
        appliedRecordRevision,
        appliedFileSha256,
        appliedAt: now(),
      });
    } catch (error) {
      if (superseded() || stopped) return;
      if (retryCapacity(error)) return;
      nextAutomaticCheckAt = now() + blockedRetryMs;
      const message = errorText(error);
      publish({
        state: 'error',
        inspection,
        ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
        ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
        error: message,
      });
      report(error);
    }
  };

  const checkNow = (): Promise<void> => {
    if (running) return running;
    generation += 1;
    const attempt: Attempt = { generation, phase: 'inspect' };
    // A hung inspect/apply would otherwise keep publishing its last in_sync
    // status forever, which health checks read as a generation mismatch.
    const stall = setTimeout(() => {
      if (attempt.generation !== generation) return;
      publish({
        state: 'error',
        ...(current.inspection ? { inspection: current.inspection } : {}),
        ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
        ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
        ...(current.appliedAt === undefined ? {} : { appliedAt: current.appliedAt }),
        error: 'durable_config_reload_stalled',
      });
      report(new Error(`durable config reload check has not settled after ${stallAfterMs}ms`));
    }, stallAfterMs);
    stall.unref?.();
    // Without this a single inspection that never returns pins `running`
    // forever: every later tick returns the same promise and the replica never
    // applies another generation until it restarts.
    let abandon: NodeJS.Timeout | undefined;
    const armAbandon = (): void => {
      abandon = setTimeout(abandonIfHung, abandonInspectAfterMs);
      abandon.unref?.();
    };
    const abandonIfHung = (): void => {
      if (attempt.generation !== generation || attempt.phase !== 'inspect') return;
      if (abandonedInspection || !attempt.inspecting) {
        // Wait for the previously abandoned read to drain before giving up on
        // this one too.
        armAbandon();
        return;
      }
      const pending = attempt.inspecting;
      abandonedInspection = pending;
      const release = (): void => {
        if (abandonedInspection === pending) abandonedInspection = undefined;
      };
      pending.then(release, release);
      generation += 1;
      if (running === settled) running = undefined;
      report(new Error(
        `durable config inspection has not settled after ${abandonInspectAfterMs}ms; abandoned it and will retry`,
      ));
    };
    armAbandon();
    const settled: Promise<void> = check(attempt).finally(() => {
      attempt.phase = 'done';
      clearTimeout(stall);
      clearTimeout(abandon);
      if (running === settled) running = undefined;
    });
    running = settled;
    return settled;
  };
  const ready = checkNow();
  timer = setInterval(() => {
    if (nextAutomaticCheckAt > now()) return;
    void checkNow();
  }, intervalMs);
  timer.unref?.();

  return {
    ready,
    status: () => ({ ...current }),
    checkNow,
    stop: async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (running) await running;
      publish({
        state: 'stopped',
        ...(current.inspection ? { inspection: current.inspection } : {}),
        ...(appliedRecordRevision === undefined ? {} : { appliedRecordRevision }),
        ...(appliedFileSha256 === undefined ? {} : { appliedFileSha256 }),
        ...(current.appliedAt === undefined ? {} : { appliedAt: current.appliedAt }),
      });
    },
    terminate: () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
