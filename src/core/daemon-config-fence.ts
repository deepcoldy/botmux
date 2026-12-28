import type { BotConfig } from '../bot-registry.js';
import { normalizeGlobalConfig, type GlobalConfig } from '../global-config.js';
import type { DurableConfigInspection, DurableConfigScope } from '../services/durable-config-coordinator.js';

export const DEFAULT_CONFIG_SNAPSHOT_PRIME_BUDGET_MS = 1_000;

export interface ConfigSnapshotFreshness {
  state: 'uninitialized' | 'ready' | 'failed';
  lastGoodAt?: number;
}

/**
 * An explicit PM2 daemon may never retain a pre-bootstrap config snapshot.
 * Re-read its original raw bots.json slot immediately before registration and
 * reject removal, pending state, or an App ID replacement as a fatal drift.
 */
export function reloadExactDaemonBotConfig(
  index: number,
  originalAppId: string,
  loadAtIndex: (index: number) => BotConfig,
): BotConfig {
  const reloaded = loadAtIndex(index);
  if (reloaded.larkAppId !== originalAppId) {
    throw new Error(`BOTMUX_BOT_INDEX=${index} target drifted during profile bootstrap`);
  }
  return reloaded;
}

/**
 * Validate the first CAS observation and decide what the watcher may regard as
 * already applied. Boot inspection is never proof of the in-memory document:
 * another replica may commit after bots/global/group-context were loaded. An
 * in_sync generation therefore always starts with `initialApplied=undefined`,
 * forcing one idempotent apply. A prepared/drifting file must not be served
 * while the daemon continues startup with an uncommitted snapshot.
 */
export function initialAppliedForDurableConfigStartup(
  scope: DurableConfigScope,
  inspectedAtBoot: DurableConfigInspection,
): DurableConfigInspection | undefined {
  if (inspectedAtBoot.status !== 'in_sync' && inspectedAtBoot.status !== 'uninitialized') {
    throw new Error(
      `durable config ${scope} startup is blocked by ${inspectedAtBoot.status}; `
      + 'finish or recover the authoritative CAS mutation before starting this replica',
    );
  }
  return undefined;
}

/** Bound one startup read without allowing its late result to publish state. */
export async function readWithConfigStartupBudget<T>(
  read: () => Promise<T>,
  budgetMs: number = DEFAULT_CONFIG_SNAPSHOT_PRIME_BUDGET_MS,
  onTimeout?: (budgetMs: number) => void,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          onTimeout?.(budgetMs);
          resolve(undefined);
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A reload cannot mark an inspection applied when its read times out. */
export async function readRequiredConfigWithBudget<T>(
  read: () => Promise<T>,
  budgetMs: number = DEFAULT_CONFIG_SNAPSHOT_PRIME_BUDGET_MS,
): Promise<T> {
  const value = await readWithConfigStartupBudget(read, budgetMs);
  if (value === undefined) throw new Error('durable config reload timed out');
  return value;
}

export interface DaemonGlobalConfigSnapshotController {
  primeAtStartup(path: string): Promise<'ready' | 'failed' | 'timed_out'>;
  readFreshness(): ConfigSnapshotFreshness;
  snapshotHooks: {
    read: () => GlobalConfig;
    readRaw: () => Record<string, unknown>;
    publish: (raw: Record<string, unknown>) => void;
  };
  applyReload(path: string): Promise<GlobalConfig>;
  /** Hash of the exact text backing the currently published document. */
  readDocumentFileSha256(): string | undefined;
  onWatcherStatus(status: { state: string }): void;
}

/**
 * Three-state async read-only snapshot controller for global config in
 * multi-replica mode. Bounds startup priming on shared storage, guards against
 * stale out-of-order reads with a monotonic generation counter, and refreshes
 * `lastGoodAt` whenever the CAS watcher confirms `in_sync`.
 */
export function createDaemonGlobalConfigSnapshotController(input: {
  readDocument: (path: string) => Promise<{ raw: Record<string, unknown>; config: GlobalConfig; fileSha256: string }>;
  primeBudgetMs?: number;
  now?: () => number;
  onStartupError?: (error: unknown) => void;
  onStartupTimeout?: (budgetMs: number) => void;
}): DaemonGlobalConfigSnapshotController {
  const now = input.now ?? Date.now;
  const primeBudgetMs = input.primeBudgetMs ?? DEFAULT_CONFIG_SNAPSHOT_PRIME_BUDGET_MS;
  let generation = 0;
  let document: {
    raw: Record<string, unknown>;
    config: GlobalConfig;
    fileSha256?: string;
  } = { raw: {}, config: normalizeGlobalConfig({}) };
  let freshness: ConfigSnapshotFreshness = { state: 'uninitialized' };

  return {
    async primeAtStartup(path: string): Promise<'ready' | 'failed' | 'timed_out'> {
      const observedGeneration = generation;
      let settled = false;
      const loadTask = input.readDocument(path)
        .then(loaded => {
          if (generation === observedGeneration) {
            document = loaded;
            freshness = { state: 'ready', lastGoodAt: now() };
          }
          return 'ready' as const;
        })
        .catch(error => {
          input.onStartupError?.(error);
          if (generation === observedGeneration && freshness.lastGoodAt === undefined) {
            freshness = { state: 'failed' };
          }
          return 'failed' as const;
        })
        .finally(() => {
          settled = true;
        });

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          loadTask,
          new Promise<'timed_out'>(resolveBudget => {
            timer = setTimeout(() => {
              if (!settled) {
                input.onStartupTimeout?.(primeBudgetMs);
              }
              resolveBudget('timed_out');
            }, primeBudgetMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    readFreshness: () => ({ ...freshness }),
    snapshotHooks: {
      read: () => document.config,
      readRaw: () => document.raw,
      publish: raw => {
        generation += 1;
        document = { raw, config: normalizeGlobalConfig(raw), fileSha256: undefined };
        freshness = { state: 'ready', lastGoodAt: now() };
      },
    },
    readDocumentFileSha256: () => document.fileSha256,
    async applyReload(path: string): Promise<GlobalConfig> {
      const observedGeneration = generation;
      const loaded = await readRequiredConfigWithBudget(
        () => input.readDocument(path),
        primeBudgetMs,
      );
      if (generation !== observedGeneration) {
        return document.config;
      }
      generation += 1;
      document = loaded;
      freshness = { state: 'ready', lastGoodAt: now() };
      return loaded.config;
    },
    onWatcherStatus(status: { state: string }): void {
      if (status.state === 'in_sync' && freshness.state === 'ready' && freshness.lastGoodAt !== undefined) {
        freshness = { state: 'ready', lastGoodAt: now() };
      }
    },
  };
}
