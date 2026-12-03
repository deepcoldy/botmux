export interface V3ActiveWorkerPermitQueue {
  tryAcquire(): (() => void) | undefined;
  canAcquire(): boolean;
  leaveQueue(): void;
}

export interface V3ActiveWorkerPermits {
  openRun(): V3ActiveWorkerPermitQueue;
}

/** A local cap on ephemeral Worker processes across one daemon's runs.
 * Each permit covers a pending fork or an outer Worker, not detached CLI/tool processes. */
export function createV3ActiveWorkerPermits(limit: number): V3ActiveWorkerPermits {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('v3 active Worker limit must be a positive integer');

  let active = 0;
  const waiting = new Set<symbol>();
  return {
    openRun() {
      const run = Symbol();
      const canAcquire = () => active < limit && (waiting.size === 0 || waiting.values().next().value === run);
      return {
        canAcquire,
        tryAcquire() {
          if (!canAcquire()) {
            waiting.add(run);
            return undefined;
          }
          waiting.delete(run);
          active++;
          let released = false;
          return () => {
            if (released) return;
            released = true;
            active--;
          };
        },
        leaveQueue() {
          waiting.delete(run);
        },
      };
    },
  };
}
