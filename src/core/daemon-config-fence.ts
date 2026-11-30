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
 * Decide whether the CAS reload watcher may treat `inspectedAtBoot` as already
 * applied in memory. When the initial bounded prime for `global` (or `bots`)
 * did not reach `'ready'` (e.g. transient shared-volume read failure or startup
 * timeout), return `undefined` so the watcher's first tick runs `apply` to
 * populate the in-memory snapshot instead of staying uninitialized.
 */
export function resolveInitialAppliedConfigInspection(
  scope: DurableConfigScope,
  inspectedAtBoot: DurableConfigInspection,
  readiness: {
    botsSnapshotState?: ConfigSnapshotFreshness['state'];
    globalFreshness?: ConfigSnapshotFreshness;
    groupContextSnapshotState?: ConfigSnapshotFreshness['state'];
  },
): DurableConfigInspection | undefined {
  if (scope === 'global' && readiness.globalFreshness?.state !== 'ready') {
    return undefined;
  }
  if (scope === 'bots' && readiness.botsSnapshotState !== undefined && readiness.botsSnapshotState !== 'ready') {
    return undefined;
  }
  if (scope === 'group-context'
      && readiness.groupContextSnapshotState !== undefined
      && readiness.groupContextSnapshotState !== 'ready') {
    return undefined;
  }
  return inspectedAtBoot;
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
  onWatcherStatus(status: { state: string }): void;
}

/**
 * Three-state async read-only snapshot controller for global config in
 * multi-replica mode. Bounds startup priming on shared storage, guards against
 * stale out-of-order reads with a monotonic generation counter, and refreshes
 * `lastGoodAt` whenever the CAS watcher confirms `in_sync`.
 */
export function createDaemonGlobalConfigSnapshotController(input: {
  readDocument: (path: string) => Promise<{ raw: Record<string, unknown>; config: GlobalConfig }>;
  primeBudgetMs?: number;
  now?: () => number;
  onStartupError?: (error: unknown) => void;
  onStartupTimeout?: (budgetMs: number) => void;
}): DaemonGlobalConfigSnapshotController {
  const now = input.now ?? Date.now;
  const primeBudgetMs = input.primeBudgetMs ?? DEFAULT_CONFIG_SNAPSHOT_PRIME_BUDGET_MS;
  let generation = 0;
  let document = { raw: {} as Record<string, unknown>, config: normalizeGlobalConfig({}) };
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
        document = { raw, config: normalizeGlobalConfig(raw) };
        freshness = { state: 'ready', lastGoodAt: now() };
      },
    },
    async applyReload(path: string): Promise<GlobalConfig> {
      const observedGeneration = generation;
      const loaded = await input.readDocument(path);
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
