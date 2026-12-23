/** Test carrier only. No validation, config reads, I/O or admission authority. */
export type ExecutionCapacityStartupObservation = Readonly<{
  stage: 'after-execution-concurrency-startup-guard';
  botIndex: number | null;
}>;
let observer: ((metadata: ExecutionCapacityStartupObservation) => void) | undefined;

export function __testOnly_setExecutionCapacityStartupObserver(
  next: ((metadata: ExecutionCapacityStartupObservation) => void) | undefined,
): void {
  observer = next;
}

/** Keep this call AFTER the fresh strict startup validation, before any init.
 * Unarmed production is inert; the observer's return is never used. */
export function observeExecutionCapacityStartup(botIndex?: number): void {
  const armed = observer;
  if (!armed) return;
  armed(Object.freeze({
    stage: 'after-execution-concurrency-startup-guard',
    botIndex: botIndex ?? null,
  }));
}
