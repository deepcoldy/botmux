import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDurableConfigCoordinator, type DurableConfigInspection } from '../src/services/durable-config-coordinator.js';
import { PREPARED_WRITE_GRACE_MS, committedConfigInspector } from '../src/services/durable-config-reload-source.js';
import { startDurableConfigReloadWatcher } from '../src/services/durable-config-reload-watcher.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-config-reload-source-'));
  dirs.push(dir);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ lang: 'zh', secret: 'must-not-leak' }) + '\n');
  const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
  const real = createDurableConfigCoordinator({ store, ownerId: 'reload-source-test' });
  await real.run({ scope: 'global', path, mutation: async _boundPath => undefined });
  const fileReads = vi.fn();
  const coordinator = {
    ...real,
    inspect: async (input: Parameters<typeof real.inspect>[0]) => {
      fileReads();
      return real.inspect(input);
    },
  };
  const write = (lang: string) => coordinator.run({
    scope: 'global',
    path,
    mutation: async _boundPath => {
      const config = JSON.parse(readFileSync(path, 'utf8'));
      config.lang = lang;
      writeFileSync(path, JSON.stringify(config) + '\n');
    },
  });
  return { path, store, real, coordinator, fileReads, write };
}

describe('config reload source', () => {
  it('does not read the shared file while nothing new was committed, and reads it once per commit', async () => {
    const { path, store, coordinator, fileReads, write } = await fixture();
    const initial = await coordinator.inspect({ scope: 'global', path });
    fileReads.mockClear();
    const apply = vi.fn(async (value: DurableConfigInspection) => ({ fileSha256: value.fileSha256 }));
    const watcher = startDurableConfigReloadWatcher({
      initialApplied: initial,
      inspect: committedConfigInspector({ coordinator, scope: 'global', path, initial }),
      apply,
      intervalMs: 60_000,
    });
    await watcher.ready;
    for (let tick = 0; tick < 20; tick += 1) await watcher.checkNow();
    expect(fileReads).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(watcher.status()).toMatchObject({ state: 'in_sync', appliedFileSha256: initial.fileSha256 });

    await write('en');
    for (let tick = 0; tick < 20; tick += 1) await watcher.checkNow();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(fileReads).toHaveBeenCalledTimes(1);
    expect(watcher.status()).toMatchObject({ state: 'in_sync' });
    expect(watcher.status().appliedFileSha256).not.toBe(initial.fileSha256);
    await watcher.stop();
    await store.close();
  });

  it('keeps reading the file until it settles, so a failed read is retried', async () => {
    const { path, store, coordinator, fileReads } = await fixture();
    let failing = true;
    const flaky = {
      ...coordinator,
      inspect: async (input: Parameters<typeof coordinator.inspect>[0]) => {
        if (failing) {
          fileReads();
          throw new Error('durable_config_read_timeout: no answer after 30000ms');
        }
        return coordinator.inspect(input);
      },
    };
    const inspect = committedConfigInspector({ coordinator: flaky, scope: 'global', path });
    await expect(inspect()).rejects.toThrow('durable_config_read_timeout');
    await expect(inspect()).rejects.toThrow('durable_config_read_timeout');
    expect(fileReads).toHaveBeenCalledTimes(2);
    failing = false;
    fileReads.mockClear();
    expect(await inspect()).toMatchObject({ status: 'in_sync' });
    expect(await inspect()).toMatchObject({ status: 'in_sync' });
    expect(fileReads).toHaveBeenCalledTimes(1);
    await store.close();
  });

  it('waits out a write in flight on the applied generation instead of parking on the blocked retry', async () => {
    const applied: DurableConfigInspection = {
      scope: 'bots', status: 'in_sync', fileSha256: 'a'.repeat(64), recordRevision: 4,
      recordVersion: 2, phase: 'committed', committedSha256: 'a'.repeat(64), currentPathSha256: 'f'.repeat(64),
    };
    let clock = 0;
    let phase: 'prepared' | 'committed' = 'prepared';
    const fileReads = vi.fn(async (): Promise<DurableConfigInspection> => ({
      ...applied, status: 'prepared', phase: 'prepared', recordRevision: 5,
    }));
    const inspect = committedConfigInspector({
      coordinator: {
        readCommitted: async () => ({
          scope: 'bots',
          phase,
          recordRevision: phase === 'prepared' ? 5 : 6,
          committedSha256: phase === 'prepared' ? 'a'.repeat(64) : 'b'.repeat(64),
        }),
        inspect: fileReads,
      },
      scope: 'bots',
      path: '/shared/bots.json',
      initial: applied,
      now: () => clock,
    });
    expect(await inspect()).toBe(applied);
    clock += PREPARED_WRITE_GRACE_MS - 1;
    expect(await inspect()).toBe(applied);
    expect(fileReads).not.toHaveBeenCalled();
    clock += 2;
    expect(await inspect()).toMatchObject({ status: 'prepared' });
    expect(fileReads).toHaveBeenCalledTimes(1);
    phase = 'committed';
    fileReads.mockResolvedValueOnce({
      ...applied, fileSha256: 'b'.repeat(64), committedSha256: 'b'.repeat(64), recordRevision: 6,
    });
    expect(await inspect()).toMatchObject({ status: 'in_sync', recordRevision: 6 });
    expect(fileReads).toHaveBeenCalledTimes(2);
  });

  it('reads the committed generation from the coordination store only and never exposes configuration bytes', async () => {
    const { path, store, real } = await fixture();
    rmSync(path);
    const committed = await real.readCommitted({ scope: 'global' });
    expect(committed).toMatchObject({ scope: 'global', phase: 'committed', recordRevision: expect.any(Number) });
    expect(committed.committedSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(committed)).not.toContain('must-not-leak');
    expect(await real.readCommitted({ scope: 'bots' })).toEqual({ scope: 'bots' });
    await store.close();
  });

  it('ignores a late-settling earlier inspect so it cannot overwrite a newer content_drift observation', async () => {
    const staleSync: DurableConfigInspection = {
      scope: 'global',
      status: 'in_sync',
      fileSha256: 'a'.repeat(64),
      recordRevision: 2,
      recordVersion: 2,
      phase: 'committed',
      committedSha256: 'a'.repeat(64),
      currentPathSha256: 'f'.repeat(64),
    };
    const drift: DurableConfigInspection = {
      ...staleSync,
      status: 'content_drift',
      fileSha256: 'b'.repeat(64),
    };
    let resolveFirst!: (value: DurableConfigInspection) => void;
    const inspectMock = vi.fn()
      .mockImplementationOnce(() => new Promise<DurableConfigInspection>(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(drift)
      .mockResolvedValueOnce(drift);
    const inspect = committedConfigInspector({
      coordinator: {
        readCommitted: async () => ({ scope: 'global', phase: 'committed', recordRevision: 2, committedSha256: 'a'.repeat(64) }),
        inspect: inspectMock,
      },
      scope: 'global',
      path: '/shared/config.json',
    });

    const first = inspect();
    await expect(inspect()).resolves.toMatchObject({ status: 'content_drift' });
    resolveFirst(staleSync);
    await first;
    // Next check must still read the file and observe drift rather than caching stale in_sync.
    await expect(inspect()).resolves.toMatchObject({ status: 'content_drift' });
    expect(inspectMock).toHaveBeenCalledTimes(3);
  });
});
