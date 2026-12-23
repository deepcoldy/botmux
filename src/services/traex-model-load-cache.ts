import { realpathSync, statSync } from 'node:fs';
import { isCodexReasoningEffort, type CodexReasoningEffort } from './codex-reasoning-effort.js';
import {
  readTraexModelLoadSnapshot,
  type TraexModelLoadSnapshot,
} from './traex-model-load.js';
import { TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS } from './traex-auto-model.js';

/** Catalog membership & supported efforts change rarely; reuse fresh snapshots
 * across sessions for 5 minutes and serve stale snapshots while refreshing in
 * the background up to 30 minutes. */
export const TRAEX_MODEL_CATALOG_FRESH_TTL_MS = 5 * 60_000;
export const TRAEX_MODEL_CATALOG_STALE_TTL_MS = 30 * 60_000;

/** Live load percentages fluctuate quickly; coalesce concurrent reads and reuse
 * a just-completed snapshot only within a short 15-second window. */
export const TRAEX_MODEL_LOAD_FRESH_TTL_MS = 15_000;

export const TRAEX_MODEL_LOAD_CACHE_MAX_ENTRIES = 64;

export type TraexModelLoadPurpose = 'catalog' | 'load';
export type TraexModelLoadSource = 'fresh_cache' | 'stale_cache' | 'live' | 'unavailable';

export interface SerializedTraexModelLoadSnapshot {
  loads: Array<[string, number]>;
  reasoningEfforts: Array<[string, CodexReasoningEffort[]]>;
  catalogModels?: string[];
}

export interface TraexModelLoadCacheReadResult {
  snapshot: TraexModelLoadSnapshot | null;
  source: TraexModelLoadSource;
  unavailableReason?: string;
}

export type TraexModelLoadReader = (input: {
  cliBin: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onUnavailable?: (reason: string) => void;
}) => Promise<TraexModelLoadSnapshot | null>;

export interface TraexModelLoadCacheOptions {
  catalogFreshTtlMs?: number;
  catalogStaleTtlMs?: number;
  loadFreshTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
  reader?: TraexModelLoadReader;
}

export interface TraexModelLoadCacheReadInput {
  cacheKey: string;
  purpose: TraexModelLoadPurpose;
  timeoutMs: number;
  cliBin: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
  onUnavailable?: (reason: string) => void;
}

export function serializeTraexModelLoadSnapshot(
  snapshot: TraexModelLoadSnapshot,
): SerializedTraexModelLoadSnapshot {
  return {
    loads: [...snapshot.loads.entries()],
    reasoningEfforts: [...snapshot.reasoningEfforts.entries()].map(
      ([model, efforts]) => [model, [...efforts]],
    ),
    ...(snapshot.catalogModels ? { catalogModels: [...snapshot.catalogModels] } : {}),
  };
}

export function deserializeTraexModelLoadSnapshot(
  raw: SerializedTraexModelLoadSnapshot | null | undefined,
): TraexModelLoadSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const loads = new Map<string, number>();
  if (Array.isArray(raw.loads)) {
    for (const pair of raw.loads) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [key, value] = pair;
      if (typeof key === 'string' && key && Number.isInteger(value) && value >= 0 && value <= 65_535) {
        loads.set(key, value);
      }
    }
  }
  const reasoningEfforts = new Map<string, readonly CodexReasoningEffort[]>();
  if (Array.isArray(raw.reasoningEfforts)) {
    for (const pair of raw.reasoningEfforts) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [key, list] = pair;
      if (typeof key !== 'string' || !key || !Array.isArray(list)) continue;
      const valid = list.filter((item): item is CodexReasoningEffort => isCodexReasoningEffort(item));
      if (valid.length > 0) reasoningEfforts.set(key, [...new Set(valid)]);
    }
  }
  let catalogModels: ReadonlySet<string> | undefined;
  if (Array.isArray(raw.catalogModels)) {
    const models = new Set<string>();
    for (const item of raw.catalogModels) {
      if (typeof item === 'string' && item.trim()) models.add(item.trim().toLowerCase());
    }
    if (models.size > 0) catalogModels = models;
  }
  return {
    loads,
    reasoningEfforts,
    ...(catalogModels ? { catalogModels } : {}),
  };
}

export function cloneTraexModelLoadSnapshot(snapshot: TraexModelLoadSnapshot): TraexModelLoadSnapshot {
  return {
    loads: new Map(snapshot.loads),
    reasoningEfforts: new Map(
      [...snapshot.reasoningEfforts.entries()].map(([k, v]) => [k, [...v]]),
    ),
    ...(snapshot.catalogModels ? { catalogModels: new Set(snapshot.catalogModels) } : {}),
  };
}

/** Fingerprint the concrete TraeX executable so an on-disk CLI upgrade
 * invalidates stale catalog snapshots automatically. */
export function traexExecutableFingerprint(cliBin: string): string {
  try {
    const resolved = realpathSync(cliBin);
    const stat = statSync(resolved);
    return `${resolved}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return `${cliBin}:unstat`;
  }
}

interface CacheEntry {
  snapshot: TraexModelLoadSnapshot;
  atMs: number;
}

interface Waiter {
  resolve: (result: TraexModelLoadCacheReadResult) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  onUnavailable?: (reason: string) => void;
}

interface InFlightEntry {
  cacheKey: string;
  abort: AbortController;
  waiters: Set<Waiter>;
  background: boolean;
  deadlineMs: number;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  unavailableReason?: string;
}

/**
 * Daemon-level TraeX model catalog & load cache with cross-session in-flight
 * coalescing and stale-while-revalidate background refresh.
 *
 * Isolation & safety guarantees:
 * - Callers supply a host-derived `cacheKey` (bot config/env + executable);
 *   entries never leak across different accounts, envs, or CLI binaries.
 * - Only complete, nonempty snapshots (`catalogModels.size > 0`) are cached;
 *   timeouts and failures never overwrite a previously good snapshot.
 * - Multiple sessions waiting on the same key share one `app-server` helper.
 *   One waiter timing out or aborting never cancels another waiter; once all
 *   waiters detach (and no background refresh owns it), the helper is aborted.
 */
export class TraexModelLoadCache {
  private readonly catalogFreshTtlMs: number;
  private readonly catalogStaleTtlMs: number;
  private readonly loadFreshTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly reader: TraexModelLoadReader;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private disposed = false;

  constructor(options: TraexModelLoadCacheOptions = {}) {
    this.catalogFreshTtlMs = options.catalogFreshTtlMs ?? TRAEX_MODEL_CATALOG_FRESH_TTL_MS;
    this.catalogStaleTtlMs = options.catalogStaleTtlMs ?? TRAEX_MODEL_CATALOG_STALE_TTL_MS;
    this.loadFreshTtlMs = options.loadFreshTtlMs ?? TRAEX_MODEL_LOAD_FRESH_TTL_MS;
    this.maxEntries = options.maxEntries ?? TRAEX_MODEL_LOAD_CACHE_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
    // Resolve the imported reader only for an actual read. Constructing the
    // daemon singleton must not dereference it in hosts whose tests partially
    // mock the model-load module without this unrelated export.
    this.reader = options.reader ?? (input => readTraexModelLoadSnapshot(input));
  }

  read(input: TraexModelLoadCacheReadInput): Promise<TraexModelLoadCacheReadResult> {
    if (this.disposed || input.signal?.aborted) {
      const reason = this.disposed ? 'cache disposed' : 'aborted';
      input.onUnavailable?.(reason);
      return Promise.resolve({ snapshot: null, source: 'unavailable', unavailableReason: reason });
    }

    const nowMs = this.now();
    const cached = this.cache.get(input.cacheKey);
    if (cached) {
      const age = nowMs - cached.atMs;
      if (input.purpose === 'catalog') {
        if (age >= 0 && age < this.catalogFreshTtlMs) {
          this.touchCache(input.cacheKey, cached);
          return Promise.resolve({
            snapshot: cloneTraexModelLoadSnapshot(cached.snapshot),
            source: 'fresh_cache',
          });
        }
        if (age >= 0 && age < this.catalogStaleTtlMs) {
          this.touchCache(input.cacheKey, cached);
          // Revalidate silently in the background without blocking this launch.
          this.ensureInFlight(input, true);
          return Promise.resolve({
            snapshot: cloneTraexModelLoadSnapshot(cached.snapshot),
            source: 'stale_cache',
          });
        }
      } else if (age >= 0 && age < this.loadFreshTtlMs) {
        this.touchCache(input.cacheKey, cached);
        return Promise.resolve({
          snapshot: cloneTraexModelLoadSnapshot(cached.snapshot),
          source: 'fresh_cache',
        });
      }
    }

    const flight = this.ensureInFlight(input, false);
    return new Promise<TraexModelLoadCacheReadResult>(resolve => {
      const timeoutMs = Math.max(1, Math.floor(input.timeoutMs));
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const reason = `timed out after ${timeoutMs}ms`;
          this.detachWaiter(flight, waiter, reason);
        }, timeoutMs),
        signal: input.signal,
        onUnavailable: input.onUnavailable,
      };
      waiter.timer.unref?.();
      if (input.signal) {
        const onAbort = () => this.detachWaiter(flight, waiter, 'aborted');
        waiter.onAbort = onAbort;
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
      flight.waiters.add(waiter);
    });
  }

  invalidate(cacheKey?: string): void {
    if (cacheKey === undefined) this.cache.clear();
    else this.cache.delete(cacheKey);
  }

  dispose(): void {
    this.disposed = true;
    for (const flight of [...this.inFlight.values()]) {
      if (flight.deadlineTimer) clearTimeout(flight.deadlineTimer);
      for (const waiter of [...flight.waiters]) {
        this.cleanupWaiter(waiter);
        waiter.onUnavailable?.('cache disposed');
        waiter.resolve({ snapshot: null, source: 'unavailable', unavailableReason: 'cache disposed' });
      }
      flight.waiters.clear();
      flight.background = false;
      flight.abort.abort();
    }
    this.inFlight.clear();
    this.cache.clear();
  }

  private touchCache(cacheKey: string, entry: CacheEntry): void {
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, entry);
  }

  private storeCache(cacheKey: string, snapshot: TraexModelLoadSnapshot): void {
    if (this.disposed) return;
    if (!snapshot.catalogModels || snapshot.catalogModels.size === 0) return;
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, { snapshot: cloneTraexModelLoadSnapshot(snapshot), atMs: this.now() });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private ensureInFlight(input: TraexModelLoadCacheReadInput, background: boolean): InFlightEntry {
    const timeoutMs = Math.max(1, Math.floor(input.timeoutMs));
    const requestedDeadline = this.now() + timeoutMs;
    const existing = this.inFlight.get(input.cacheKey);
    if (existing) {
      // An aborted flight's helper is already terminally signaled; its
      // settlement callback may not have removed the map entry yet (the abort
      // and the next read can be dispatched in the same IPC batch). Joining
      // it would attach this fresh request to a dying reader and resolve it
      // with a misleading abort failure instead of starting a new read. Drop
      // the stale entry and start a fresh flight. The old flight's
      // settleFlight still resolves its own waiters, and its identity check
      // prevents it from deleting the new entry.
      if (existing.abort.signal.aborted) {
        this.inFlight.delete(input.cacheKey);
      } else {
        if (background) existing.background = true;
        if (requestedDeadline > existing.deadlineMs) {
          this.armFlightDeadline(existing, requestedDeadline);
        }
        return existing;
      }
    }

    const abort = new AbortController();
    const flight: InFlightEntry = {
      cacheKey: input.cacheKey,
      abort,
      waiters: new Set(),
      background,
      deadlineMs: requestedDeadline,
    };
    this.inFlight.set(input.cacheKey, flight);
    this.armFlightDeadline(flight, requestedDeadline);

    // Let `flight.abort` enforce the dynamic multi-waiter deadline while keeping
    // a hard upper bound on the underlying reader itself.
    const readerUpperBoundMs = Math.max(TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS, timeoutMs) + 5_000;
    let promise: Promise<TraexModelLoadSnapshot | null>;
    try {
      promise = Promise.resolve(this.reader({
        cliBin: input.cliBin,
        env: input.env,
        cwd: input.cwd,
        timeoutMs: readerUpperBoundMs,
        signal: abort.signal,
        onUnavailable: reason => {
          if (!flight.unavailableReason) flight.unavailableReason = reason;
        },
      }));
    } catch (error) {
      promise = Promise.reject(error);
    }
    void promise.then(
      snapshot => this.settleFlight(flight, snapshot, background ? input.onUnavailable : undefined),
      error => {
        if (!flight.unavailableReason) flight.unavailableReason = String(error);
        this.settleFlight(flight, null, background ? input.onUnavailable : undefined);
      },
    );

    return flight;
  }

  private armFlightDeadline(flight: InFlightEntry, deadlineMs: number): void {
    flight.deadlineMs = deadlineMs;
    if (flight.deadlineTimer) clearTimeout(flight.deadlineTimer);
    const delayMs = Math.max(1, deadlineMs - this.now());
    flight.deadlineTimer = setTimeout(() => {
      if (this.inFlight.get(flight.cacheKey) !== flight) return;
      if (!flight.unavailableReason) flight.unavailableReason = `timed out after ${delayMs}ms`;
      flight.abort.abort();
    }, delayMs);
    flight.deadlineTimer.unref?.();
  }

  private cleanupWaiter(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  private detachWaiter(flight: InFlightEntry, waiter: Waiter, reason: string): void {
    if (!flight.waiters.delete(waiter)) return;
    this.cleanupWaiter(waiter);
    waiter.onUnavailable?.(reason);
    waiter.resolve({ snapshot: null, source: 'unavailable', unavailableReason: reason });
    if (flight.waiters.size === 0 && !flight.background && this.inFlight.get(flight.cacheKey) === flight) {
      if (!flight.unavailableReason) flight.unavailableReason = reason;
      flight.abort.abort();
    }
  }

  private settleFlight(
    flight: InFlightEntry,
    snapshot: TraexModelLoadSnapshot | null,
    onBackgroundUnavailable?: (reason: string) => void,
  ): void {
    if (flight.deadlineTimer) {
      clearTimeout(flight.deadlineTimer);
      flight.deadlineTimer = undefined;
    }
    const registered = this.inFlight.get(flight.cacheKey) === flight;
    if (registered) {
      this.inFlight.delete(flight.cacheKey);
    }
    // Once an aborted flight has been replaced, its reader may still settle
    // late. Never let that obsolete result overwrite the replacement's newer
    // snapshot (and do not cache a result that completed only after abort).
    if (snapshot && registered && !flight.abort.signal.aborted) {
      this.storeCache(flight.cacheKey, snapshot);
    }
    const waiters = [...flight.waiters];
    flight.waiters.clear();
    const reason = flight.unavailableReason ?? 'unavailable';
    if (!snapshot && waiters.length === 0 && flight.background) {
      onBackgroundUnavailable?.(reason);
    }
    for (const waiter of waiters) {
      this.cleanupWaiter(waiter);
      if (snapshot) {
        waiter.resolve({ snapshot: cloneTraexModelLoadSnapshot(snapshot), source: 'live' });
      } else {
        waiter.onUnavailable?.(reason);
        waiter.resolve({ snapshot: null, source: 'unavailable', unavailableReason: reason });
      }
    }
  }
}
