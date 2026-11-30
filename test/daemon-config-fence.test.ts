import { describe, expect, it, vi } from 'vitest';
import {
  createDaemonGlobalConfigSnapshotController,
  reloadExactDaemonBotConfig,
  resolveInitialAppliedConfigInspection,
} from '../src/core/daemon-config-fence.js';
import type { DurableConfigInspection } from '../src/services/durable-config-coordinator.js';

describe('explicit daemon final raw-index fence', () => {
  it('always reloads the raw slot after profile bootstrap', () => {
    const latest = {
      larkAppId: 'cli_exact',
      larkAppSecret: 'latest-secret',
      cliId: 'traex' as const,
    };
    const loadAtIndex = vi.fn(() => latest);

    expect(reloadExactDaemonBotConfig(4, 'cli_exact', loadAtIndex)).toBe(latest);
    expect(loadAtIndex).toHaveBeenCalledExactlyOnceWith(4);
  });

  it('rejects an App replacement instead of registering stale config', () => {
    expect(() => reloadExactDaemonBotConfig(4, 'cli_original', () => ({
      larkAppId: 'cli_replaced',
      larkAppSecret: 'other-secret',
      cliId: 'traex',
    }))).toThrow('BOTMUX_BOT_INDEX=4 target drifted during profile bootstrap');
  });

  it('propagates a pending or missing raw slot as a fatal final reload error', () => {
    expect(() => reloadExactDaemonBotConfig(4, 'cli_original', () => {
      throw new Error('Bot config [4] activation pending');
    })).toThrow('activation pending');
  });
});

describe('daemon global config snapshot controller', () => {
  it('primes cleanly within budget, refreshes freshness on watcher in_sync, and guards stale startup reads', async () => {
    let clock = 1_000;
    let resolveSlowPrime!: (value: { raw: Record<string, unknown>; config: { lang?: 'en' | 'zh' } }) => void;
    const readDocument = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveSlowPrime = resolve; }))
      .mockResolvedValueOnce({ raw: { lang: 'en' }, config: { lang: 'en' as const } });

    const onStartupTimeout = vi.fn();
    const controller = createDaemonGlobalConfigSnapshotController({
      readDocument,
      primeBudgetMs: 20,
      now: () => clock,
      onStartupTimeout,
    });

    const outcome = await controller.primeAtStartup('/shared/config.json');
    expect(outcome).toBe('timed_out');
    expect(onStartupTimeout).toHaveBeenCalledWith(20);
    expect(controller.readFreshness()).toEqual({ state: 'uninitialized' });

    const bootInspection: DurableConfigInspection = {
      scope: 'global',
      status: 'in_sync',
      fileSha256: 'a'.repeat(64),
      recordRevision: 1,
      recordVersion: 2,
      phase: 'committed',
      committedSha256: 'a'.repeat(64),
      currentPathSha256: 'b'.repeat(64),
      pathMatches: true,
    };
    // Because prime did not reach 'ready', watcher must NOT skip initial apply.
    expect(resolveInitialAppliedConfigInspection('global', bootInspection, {
      globalFreshness: controller.readFreshness(),
    })).toBeUndefined();

    // Watcher applies a newer generation; late startup prime must NOT roll it back.
    clock = 2_000;
    await controller.applyReload('/shared/config.json');
    expect(controller.snapshotHooks.read().lang).toBe('en');
    expect(controller.readFreshness()).toEqual({ state: 'ready', lastGoodAt: 2_000 });

    resolveSlowPrime({ raw: { lang: 'zh' }, config: { lang: 'zh' } });
    await Promise.resolve();
    expect(controller.snapshotHooks.read().lang).toBe('en');

    clock = 3_500;
    controller.onWatcherStatus({ state: 'in_sync' });
    expect(controller.readFreshness()).toEqual({ state: 'ready', lastGoodAt: 3_500 });
    expect(resolveInitialAppliedConfigInspection('global', bootInspection, {
      globalFreshness: controller.readFreshness(),
    })).toBe(bootInspection);
  });

  it('transitions to failed when startup prime errors before any ready snapshot', async () => {
    const onStartupError = vi.fn();
    const controller = createDaemonGlobalConfigSnapshotController({
      readDocument: async () => { throw new Error('EIO'); },
      onStartupError,
    });
    expect(await controller.primeAtStartup('/shared/config.json')).toBe('failed');
    expect(onStartupError).toHaveBeenCalledOnce();
    expect(controller.readFreshness()).toEqual({ state: 'failed' });
  });

  it('does not skip initial group-context apply when startup read failed and guards applyReload against concurrent local publish', async () => {
    const bootInspection: DurableConfigInspection = {
      scope: 'group-context',
      status: 'in_sync',
      fileSha256: 'a'.repeat(64),
      recordRevision: 1,
      recordVersion: 2,
      phase: 'committed',
      committedSha256: 'a'.repeat(64),
      currentPathSha256: 'b'.repeat(64),
      pathMatches: true,
    };
    expect(resolveInitialAppliedConfigInspection('group-context', bootInspection, {
      groupContextSnapshotState: 'failed',
    })).toBeUndefined();
    expect(resolveInitialAppliedConfigInspection('group-context', bootInspection, {
      groupContextSnapshotState: 'ready',
    })).toBe(bootInspection);

    let resolveReload!: (value: { raw: Record<string, unknown>; config: { lang?: 'en' | 'zh' } }) => void;
    const controller = createDaemonGlobalConfigSnapshotController({
      readDocument: () => new Promise(resolve => { resolveReload = resolve; }),
    });
    const reloading = controller.applyReload('/shared/config.json');
    // Concurrent same-process publish lands while applyReload is reading disk.
    controller.snapshotHooks.publish({ lang: 'en' });
    resolveReload({ raw: { lang: 'zh' }, config: { lang: 'zh' } });
    const returned = await reloading;
    expect(returned.lang).toBe('en');
    expect(controller.snapshotHooks.read().lang).toBe('en');
  });
});
