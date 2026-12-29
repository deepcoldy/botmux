import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialAppliedForDurableConfigStartup } from '../src/core/daemon-config-fence.js';
import { createDurableConfigCoordinator } from '../src/services/durable-config-coordinator.js';
import { committedConfigInspector } from '../src/services/durable-config-reload-source.js';
import { startDurableConfigReloadWatcher } from '../src/services/durable-config-reload-watcher.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `botmux-${label}-`));
  dirs.push(dir);
  const path = join(dir, 'config.json');
  const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
  const coordinator = createDurableConfigCoordinator({ store, ownerId: `${label}-owner` });
  return { dir, path, store, coordinator };
}

describe('durable config startup with real CAS storage', () => {
  it('rejects a file whose writer crashed between prepared write and final commit', async () => {
    const { path, store, coordinator } = fixture('config-startup-prepared');
    writeFileSync(path, '{"lang":"zh"}\n');
    await coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined });

    const originalWrite = store.writeAuxiliaryState.bind(store);
    let writes = 0;
    vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async input => {
      writes += 1;
      if (writes === 2) throw new Error('simulated commit loss');
      return originalWrite(input);
    });
    await expect(coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => { writeFileSync(path, '{"lang":"en"}\n'); },
    })).rejects.toThrow('simulated commit loss');
    const inspected = await coordinator.inspect({ scope: 'global', path });
    expect(inspected).toMatchObject({ status: 'prepared', phase: 'prepared' });
    expect(readFileSync(path, 'utf8')).toContain('en');
    expect(() => initialAppliedForDurableConfigStartup('global', inspected))
      .toThrow('durable config global startup is blocked by prepared');
    await store.close();
  });

  it('applies once when the in-memory document predates the boot inspection generation', async () => {
    const { path, store, coordinator } = fixture('config-startup-generation');
    writeFileSync(path, '{"lang":"zh"}\n');
    await coordinator.run({ scope: 'global', path, mutation: async _boundPath => undefined });
    const memory = { lang: readFileSync(path, 'utf8') };

    // Another replica commits after this replica loaded its memory snapshot but
    // before its boot inspection ran.
    await coordinator.run({
      scope: 'global',
      path,
      mutation: async _boundPath => { writeFileSync(path, '{"lang":"en"}\n'); },
    });
    const inspectedAtBoot = await coordinator.inspect({ scope: 'global', path });
    expect(inspectedAtBoot).toMatchObject({ status: 'in_sync' });
    const initialApplied = initialAppliedForDurableConfigStartup('global', inspectedAtBoot);
    const apply = vi.fn(async () => {
      const raw = readFileSync(path, 'utf8');
      memory.lang = raw;
      return { fileSha256: createHash('sha256').update(raw).digest('hex') };
    });
    const watcher = startDurableConfigReloadWatcher({
      initialApplied,
      intervalMs: 60_000,
      inspect: committedConfigInspector({
        coordinator,
        scope: 'global',
        path,
        initial: inspectedAtBoot,
      }),
      apply,
    });
    await watcher.ready;
    expect(apply).toHaveBeenCalledExactlyOnceWith(inspectedAtBoot);
    expect(memory.lang).toBe('{"lang":"en"}\n');
    expect(watcher.status()).toMatchObject({ state: 'in_sync' });
    await watcher.stop();
    await store.close();
  });
});
