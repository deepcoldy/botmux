const THROTTLE_MS = 2_000;
const FULL_CHECK_MS = 60_000;
export const DEFAULT_FAILURE_BACKOFF_BASE_MS = 2_000;
export const DEFAULT_FAILURE_BACKOFF_MAX_MS = 60_000;
const DIRECTORIES = ['queues','turn-sends','group-context','output-delivery-journals','session-stores'];
export interface IndexerClock {
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}
export interface IndexerWatch { close(): void }
export interface IndexerSchedulerOptions {
  clock: IndexerClock;
  now?: () => number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  watch(path: string, changed: (filename?: string) => void, failed: () => void): IndexerWatch | undefined;
  listDirectories?(path: string): readonly string[];
  sync(options: { paths?: readonly string[]; shouldStop: () => boolean }): Promise<unknown>;
  onError(error: unknown): void;
  onSuccess?(): void;
  parentPid: number;
  readParentPid(): number;
  onParentLost(): void;
}

export function computeFailureBackoffMs(
  consecutiveFailures: number,
  baseMs = DEFAULT_FAILURE_BACKOFF_BASE_MS,
  maxMs = DEFAULT_FAILURE_BACKOFF_MAX_MS,
): number {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) return 0;
  const safeBase = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : DEFAULT_FAILURE_BACKOFF_BASE_MS;
  const safeMax = Number.isFinite(maxMs) && maxMs > 0
    ? Math.max(safeBase, maxMs)
    : Math.max(safeBase, DEFAULT_FAILURE_BACKOFF_MAX_MS);
  const exponent = Math.min(consecutiveFailures - 1, 30);
  return Math.min(safeMax, safeBase * (2 ** exponent));
}

/** Scheduling has no filesystem, process or real-clock dependencies. */
export function createIndexerScheduler(options: IndexerSchedulerOptions): { start(): void; stop(): Promise<void> } {
  const now = options.now ?? (() => Date.now());
  const rawBase = options.backoffBaseMs ?? DEFAULT_FAILURE_BACKOFF_BASE_MS;
  const backoffBaseMs = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : DEFAULT_FAILURE_BACKOFF_BASE_MS;
  const rawMax = options.backoffMaxMs ?? DEFAULT_FAILURE_BACKOFF_MAX_MS;
  const backoffMaxMs = Number.isFinite(rawMax) && rawMax > 0
    ? Math.max(backoffBaseMs, rawMax)
    : Math.max(backoffBaseMs, DEFAULT_FAILURE_BACKOFF_MAX_MS);
  let stopping = false;
  let started = false;
  let running = false;
  let full = false;
  let consecutiveFailures = 0;
  let backoffDelayMs = 0;
  let lastFailureAt = Number.NEGATIVE_INFINITY;
  let backoffUntil = Number.NEGATIVE_INFINITY;
  const paths = new Set<string>();
  const watches = new Map<string,IndexerWatch>();
  let throttle: ReturnType<typeof setTimeout> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> = Promise.resolve();
  const pending = () => full || paths.size > 0;
  const remainingBackoffMs = (): number => {
    if (consecutiveFailures <= 0 || backoffDelayMs <= 0) return 0;
    const current = now();
    if (current < lastFailureAt) {
      lastFailureAt = current;
      backoffUntil = current + backoffDelayMs;
      return backoffDelayMs;
    }
    return Math.max(0, backoffUntil - current);
  };
  const nextScheduleDelayMs = (): number => {
    const remaining = remainingBackoffMs();
    return remaining > 0 ? Math.max(THROTTLE_MS, remaining) : THROTTLE_MS;
  };
  const scheduleDrain = () => {
    if (stopping || running || throttle !== undefined) return;
    throttle = options.clock.setTimeout(() => {
      throttle = undefined; drain();
    }, nextScheduleDelayMs());
  };
  const shutdown = () => {
    stopping = true;
    if (throttle !== undefined) { options.clock.clearTimeout(throttle); throttle = undefined; }
    if (fallback !== undefined) { options.clock.clearTimeout(fallback); fallback = undefined; }
    for (const watcher of watches.values()) watcher.close();
    watches.clear();
  };
  const request = (path?: string) => {
    if (stopping) return;
    if (path === undefined) { full = true; paths.clear(); } else if (!full) paths.add(path);
    scheduleDrain();
  };
  function attach(): void {
    if (stopping) return;
    const appIds = (options.listDirectories?.('session-stores') ?? [])
      .filter(name => /^[A-Za-z0-9_-]+$/.test(name));
    const sessionStores = appIds.map(appId => `session-stores/${appId}`);
    const activeSessionStores = new Set(sessionStores);
    for (const [directory, watcher] of watches) {
      if (directory.startsWith('session-stores/') && !activeSessionStores.has(directory)) {
        watcher.close(); watches.delete(directory);
      }
    }
    for (const directory of ['',...DIRECTORIES,...sessionStores]) {
      if (watches.has(directory)) continue;
      const watcher = options.watch(directory, filename => {
        if (!directory) {
          if (filename && DIRECTORIES.includes(filename)) {
            watches.get(filename)?.close(); watches.delete(filename);
            attach(); request();
          }
          return;
        }
        if (directory === 'session-stores') {
          if (filename === undefined) request();
          else if (/^[A-Za-z0-9_-]+$/.test(filename)) {
            const appDirectory = `session-stores/${filename}`;
            watches.get(appDirectory)?.close(); watches.delete(appDirectory);
            attach(); request();
          }
          return;
        }
        if (directory.startsWith('session-stores/')) {
          const name = filename?.replace(/-(wal|shm)$/,'');
          if (name === undefined) request();
          else if (name === 'sessions.db') request(`${directory}/sessions.db`);
          return;
        }
        const name = filename?.replace(/-(wal|shm)$/,'');
        const extension = directory === 'group-context' ? 'sqlite' : directory === 'output-delivery-journals' ? 'db' : 'jsonl';
        if (name === undefined) request();
        else if (new RegExp(`^[A-Za-z0-9_-]+\\.${extension}$`).test(name)) request(`${directory}/${name}`);
      }, () => {
        watches.get(directory)?.close(); watches.delete(directory); request();
      });
      if (watcher) watches.set(directory,watcher);
    }
  }
  function drain(): void {
    if (running || stopping || !pending()) return;
    if (throttle !== undefined) { options.clock.clearTimeout(throttle); throttle = undefined; }
    running = true;
    active = (async () => {
      try {
        if (!stopping && pending()) {
          if (options.readParentPid() !== options.parentPid) { shutdown(); options.onParentLost(); return; }
          const selected = full ? undefined : [...paths];
          full = false; paths.clear();
          let succeeded = false;
          try {
            await options.sync({ paths: selected,shouldStop: () => stopping });
            succeeded = true;
          } catch (error) {
            consecutiveFailures += 1;
            backoffDelayMs = computeFailureBackoffMs(consecutiveFailures,backoffBaseMs,backoffMaxMs);
            lastFailureAt = now();
            backoffUntil = lastFailureAt + backoffDelayMs;
            options.onError(error);
          }
          // A sync interrupted at a shutdown checkpoint resolves normally.
          if (succeeded && !stopping) {
            consecutiveFailures = 0;
            backoffDelayMs = 0;
            lastFailureAt = Number.NEGATIVE_INFINITY;
            backoffUntil = Number.NEGATIVE_INFINITY;
            options.onSuccess?.();
          }
          attach();
        }
      } finally {
        running = false;
        if (!stopping && pending()) {
          scheduleDrain();
        }
      }
    })();
  }
  const tick = () => {
    if (stopping) return;
    attach(); request();
    if (!stopping) fallback = options.clock.setTimeout(tick,FULL_CHECK_MS);
  };
  return {
    start() {
      if (started || stopping) return;
      started = true; attach(); full = true; drain();
      if (!stopping) fallback = options.clock.setTimeout(tick,FULL_CHECK_MS);
    },
    async stop() {
      shutdown(); await active;
    },
  };
}
