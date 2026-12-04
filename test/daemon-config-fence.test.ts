import { describe, expect, it, vi } from 'vitest';
import {
  createDaemonGlobalConfigSnapshotController,
  reloadExactDaemonBotConfig,
  initialAppliedForDurableConfigStartup,
  readWithConfigStartupBudget,
  readRequiredConfigWithBudget,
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
    // Even a ready prime cannot prove that it loaded this exact generation.
    expect(initialAppliedForDurableConfigStartup('global', bootInspection)).toBeUndefined();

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
    expect(initialAppliedForDurableConfigStartup('global', bootInspection)).toBeUndefined();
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

  it('times out a hung global apply without publishing, then recovers on the next apply', async () => {
    let clock = 1_000;
    const readDocument = vi.fn()
      .mockResolvedValueOnce({ raw: { lang: 'zh' }, config: { lang: 'zh' as const } })
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce({ raw: { lang: 'en' }, config: { lang: 'en' as const } });
    const controller = createDaemonGlobalConfigSnapshotController({
      readDocument,
      primeBudgetMs: 5,
      now: () => clock,
    });
    expect(await controller.primeAtStartup('/shared/config.json')).toBe('ready');
    expect(controller.snapshotHooks.read().lang).toBe('zh');

    await expect(controller.applyReload('/shared/config.json'))
      .rejects.toThrow('durable config reload timed out');
    expect(controller.snapshotHooks.read().lang).toBe('zh');
    expect(controller.readFreshness()).toEqual({ state: 'ready', lastGoodAt: 1_000 });

    clock = 2_000;
    expect((await controller.applyReload('/shared/config.json')).lang).toBe('en');
    expect(controller.snapshotHooks.read().lang).toBe('en');
    expect(controller.readFreshness()).toEqual({ state: 'ready', lastGoodAt: 2_000 });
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
    expect(initialAppliedForDurableConfigStartup('group-context', bootInspection)).toBeUndefined();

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

describe('durable config startup gate', () => {
  const inspection = (status: DurableConfigInspection['status']): DurableConfigInspection => ({
    scope: 'global',
    status,
    fileSha256: 'a'.repeat(64),
    recordRevision: 2,
    recordVersion: 3,
    phase: status === 'prepared' ? 'prepared' : 'committed',
    committedSha256: 'a'.repeat(64),
    currentPathSha256: 'b'.repeat(64),
    pathMatches: status !== 'path_mismatch',
  });

  it.each(['prepared', 'content_drift', 'path_mismatch', 'legacy'] as const)(
    'refuses to continue startup with an uncommitted or inconsistent %s snapshot',
    status => {
      expect(() => initialAppliedForDurableConfigStartup('global', inspection(status)))
        .toThrow(`durable config global startup is blocked by ${status}`);
    },
  );

  it('forces an initial apply for in_sync and permits first-time uninitialized bootstrap', () => {
    expect(initialAppliedForDurableConfigStartup('bots', inspection('in_sync'))).toBeUndefined();
    expect(initialAppliedForDurableConfigStartup('bots', inspection('uninitialized'))).toBeUndefined();
  });

  it('bounds a hung group-context startup read and lets the late read become inert', async () => {
    let finish!: (value: { schemaVersion: 1; configs: Record<string, never> }) => void;
    const onTimeout = vi.fn();
    const pending = readWithConfigStartupBudget(
      () => new Promise(resolve => { finish = resolve; }),
      5,
      onTimeout,
    );
    await expect(pending).resolves.toBeUndefined();
    expect(onTimeout).toHaveBeenCalledExactlyOnceWith(5);
    finish({ schemaVersion: 1, configs: {} });
    await Promise.resolve();
  });

  it('rejects a hung first-apply read instead of marking the generation applied', async () => {
    await expect(readRequiredConfigWithBudget(() => new Promise(() => undefined), 5))
      .rejects.toThrow('durable config reload timed out');
  });
});
