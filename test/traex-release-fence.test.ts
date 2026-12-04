import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireTraexRuntimeStart, markTraexRuntimeUnknown, readTraexRuntimeOccupants,
  releaseTraexRuntime,
} from '../src/services/traex-runtime-registry.js';
import { acquireTraexRuntimeOccupancy } from '../src/services/traex-runtime-gate.js';
import { resolveTraexRuntimeDomain, type TraexRuntimeDomain } from '../src/services/traex-runtime-domain.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import * as fileLock from '../src/utils/file-flock.js';

const dirs: string[] = [];
const heldLocks: Array<{ unlock: () => void; done: Promise<unknown> }> = [];
const NOW = 1_900_000_000_000;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  // Keep real timers for the real flock helper/I/O; control persisted time.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  for (const held of heldLocks.splice(0)) {
    held.unlock();
    await held.done;
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'traex-release-fence-'));
  dirs.push(dir);
  return dir;
}
function domainFor(traeHome: string) {
  const resolution = resolveTraexRuntimeDomain(traeHome);
  if (resolution.kind !== 'ready') throw Error(resolution.reason);
  return resolution.domain;
}
function birth() {
  const value = readProcessStartIdentity(process.pid);
  if (!value) throw Error('fixture birth identity unavailable');
  return value;
}
// The fixture names this test process with a deliberately stale birth token.
// The real identity comparison proves the old process dead without spawning,
// signalling or scanning any host runtime.
function deadBirth() { return `${birth()}-old-incarnation`; }
async function register(domain: TraexRuntimeDomain, occupantId = 'subject', live = false) {
  const result = await acquireTraexRuntimeStart(domain, {
    occupantId, comboKey: 'fixture-content', force: true,
    workerPid: process.pid, workerStart: birth(), daemonPid: process.pid,
    cliPid: process.pid, cliStart: live ? birth() : deadBirth(), now: Date.now(),
  });
  expect(result.decision).toBe('start');
}
async function fixture(peer = false) {
  const domain = domainFor(home());
  // Register the live peer first: otherwise a later acquire legitimately prunes
  // the fixture's already-dead subject before we get to exercise release.
  if (peer) await register(domain, 'peer', true);
  await register(domain);
  return domain;
}
function mirrorIds(domain: TraexRuntimeDomain): string[] {
  if (!existsSync(domain.legacyRegistryPath)) return [];
  return JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8')).occupants
    .map((row: { occupantId: string }) => row.occupantId);
}
async function hold(path: string) {
  const entered = deferred(), exit = deferred();
  const done = fileLock.withExclusiveFileLockAsync(path, 1000, async () => {
    entered.resolve(); await exit.promise;
  });
  const held = { unlock: exit.resolve, done };
  heldLocks.push(held);
  await entered.promise;
  return held;
}
async function leaseFixture() {
  const traeHome = home();
  const result = await acquireTraexRuntimeOccupancy({
    traeHome, releaseDir: join(traeHome, 'release'),
    workerPid: process.pid, workerStart: birth(), daemonPid: process.pid,
    existingRuntime: true, cliPid: process.pid, cliStart: deadBirth(),
  });
  if (result.kind !== 'granted') throw Error(`fixture lease: ${result.kind}`);
  return result.lease;
}

describe.skipIf(process.platform === 'win32')('TRAE release settlement fence', () => {
  it.each(['relocated', 'legacy'] as const)(
    'checks the generation after waiting for the real %s flock',
    async which => {
      const domain = await fixture();
      const before = readTraexRuntimeOccupants(domain);
      const lockPath = which === 'relocated' ? domain.lockPath : domain.legacyLockPath;
      const held = await hold(lockPath);
      const enteredRelease = deferred();
      const actual = fileLock.withExclusiveFileLockAsync;
      vi.spyOn(fileLock, 'withExclusiveFileLockAsync').mockImplementation((path, ms, fn) => {
        if (path === lockPath) enteredRelease.resolve();
        return actual(path, ms, fn);
      });
      let generation = 1;
      const isCurrent = vi.fn(() => generation === 1);
      const onReleased = vi.fn();
      const release = releaseTraexRuntime(domain, 'subject', {
        requireCliGone: true, isCurrent, onReleased,
      });
      await enteredRelease.promise;
      expect(isCurrent).not.toHaveBeenCalled();
      // Operator reattachment/cancellation wins while settlement waits.
      generation = 2; vi.setSystemTime(NOW + 250);
      held.unlock(); await held.done;
      expect(await release).toBe(false);
      expect(isCurrent).toHaveBeenCalled();
      expect(onReleased).not.toHaveBeenCalled();
      expect(readTraexRuntimeOccupants(domain)).toEqual(before);
      expect(mirrorIds(domain)).toContain('.botmux-relocated:subject');
    },
  );

  it('false guard preserves the dead record and mirror without notifying settlement', async () => {
    const domain = await fixture();
    const before = readTraexRuntimeOccupants(domain);
    const onReleased = vi.fn();
    expect(await releaseTraexRuntime(domain, 'subject', {
      requireCliGone: true, isCurrent: () => false, onReleased,
    })).toBe(false);
    expect(readTraexRuntimeOccupants(domain)).toEqual(before);
    expect(mirrorIds(domain)).toContain('.botmux-relocated:subject');
    expect(onReleased).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('calls onReleased only after both durable removals and while both flocks remain held', async () => {
    const domain = await fixture();
    const onReleased = vi.fn(() => {
      expect(readTraexRuntimeOccupants(domain)).toEqual([]);
      expect(mirrorIds(domain)).toEqual([]);
      // Synchronous, nonblocking kernel flock probes finish before callback
      // return. A notification moved after unlock makes these succeed (0).
      for (const path of [domain.lockPath, domain.legacyLockPath]) {
        const result = spawnSync('flock', ['-n', path, 'true'], { stdio: 'ignore' });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
      }
    });
    expect(await releaseTraexRuntime(domain, 'subject', {
      requireCliGone: true, isCurrent: () => true, onReleased,
    })).toBe(true);
    expect(onReleased).toHaveBeenCalledTimes(1);
    for (const path of [domain.lockPath, domain.legacyLockPath]) {
      expect((await fileLock.withExclusiveFileLock(path, 1000, () => true)).acquired).toBe(true);
    }
  });

  it('does not call onReleased when the CLI is still alive', async () => {
    const domain = domainFor(home());
    await register(domain, 'subject', true);
    const onReleased = vi.fn();
    expect(await releaseTraexRuntime(domain, 'subject', {
      requireCliGone: true, isCurrent: () => true, onReleased,
    })).toBe(false);
    expect(readTraexRuntimeOccupants(domain)?.[0].phase).toBe('draining');
    expect(onReleased).not.toHaveBeenCalled();
  });

  it('guards the already-absent record path and acknowledges only current settlement', async () => {
    const domain = domainFor(home());
    const onReleased = vi.fn();
    expect(await releaseTraexRuntime(domain, 'absent', {
      isCurrent: () => false, onReleased,
    })).toBe(false);
    expect(onReleased).not.toHaveBeenCalled();
    expect(await releaseTraexRuntime(domain, 'absent', {
      isCurrent: () => true, onReleased,
    })).toBe(true);
    expect(onReleased).toHaveBeenCalledTimes(1);
  });

  it('primary removal write failure preserves both records; repaired storage permits retry', async () => {
    const domain = await fixture(true);
    const actual = atomicWrite.atomicWriteFileSync;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      const rows = JSON.parse(String(data)).occupants as Array<{ occupantId: string }>;
      if (path === domain.registryPath && !rows.some(row => row.occupantId === 'subject')) {
        throw Error('injected primary removal failure');
      }
      actual(path, data, options);
    });
    const onReleased = vi.fn();
    await expect(releaseTraexRuntime(domain, 'subject', {
      requireCliGone: true, isCurrent: () => true, onReleased,
    })).rejects.toThrow('injected primary removal failure');
    expect(readTraexRuntimeOccupants(domain)?.some(row => row.occupantId === 'subject')).toBe(true);
    expect(mirrorIds(domain)).toContain('.botmux-relocated:subject');
    expect(onReleased).not.toHaveBeenCalled();
    fault.mockRestore();
    expect(await releaseTraexRuntime(domain, 'subject', {
      requireCliGone: true, isCurrent: () => true, onReleased,
    })).toBe(true);
    expect(onReleased).toHaveBeenCalledTimes(1);
  });

  it('mirror removal failure preserves the primary PID so repaired storage can retry', async () => {
    const domain = await fixture(true);
    const actual = atomicWrite.atomicWriteFileSync;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (path === domain.legacyRegistryPath) throw Error('injected mirror removal failure');
      actual(path, data, options);
    });
    const onReleased = vi.fn();
    const options = { requireCliGone: true, isCurrent: () => true, onReleased };
    expect(await releaseTraexRuntime(domain, 'subject', options)).toBe(false);
    expect(readTraexRuntimeOccupants(domain)?.find(row => row.occupantId === 'subject'))
      .toMatchObject({ cliPid: process.pid, cliStart: deadBirth() });
    expect(mirrorIds(domain)).toContain('.botmux-relocated:subject');
    expect(onReleased).not.toHaveBeenCalled();
    fault.mockRestore();
    // The retry uses the retained identity; no fabricated PID/backfill or
    // lossy mirror resurrection is needed.
    expect(await releaseTraexRuntime(domain, 'subject', options)).toBe(true);
    expect(onReleased).toHaveBeenCalledTimes(1);
    expect(mirrorIds(domain)).not.toContain('.botmux-relocated:subject');
  });

  it('lease release rechecks its guard under lock, not only before awaiting the registry', async () => {
    // This case exercises the gate's real backoff after the stale-fence result.
    // Bun fakes setTimeout even with toFake: ['Date'], so use real timers here.
    vi.useRealTimers();
    const lease = await leaseFixture();
    const held = await hold(lease.domain.lockPath);
    const checked = deferred();
    let current = true;
    const onReleased = vi.fn();
    const release = lease.release({
      isCurrent: () => { checked.resolve(); return current; }, onReleased,
    });
    // Attach rejection handler before unblocking the real I/O.
    const outcome = release.then(() => undefined, error => error);
    await checked.promise;
    current = false;
    held.unlock(); await held.done;
    expect(await outcome).toBeInstanceOf(Error);
    expect(readTraexRuntimeOccupants(lease.domain)?.some(row => row.occupantId === lease.occupantId)).toBe(true);
    expect(onReleased).not.toHaveBeenCalled();
  });

  it('lease callback fires after persistent removal and a valid repeated release is idempotent', async () => {
    const lease = await leaseFixture();
    const onReleased = vi.fn(() => {
      expect(readTraexRuntimeOccupants(lease.domain)).toEqual([]);
      expect(mirrorIds(lease.domain)).toEqual([]);
    });
    await lease.release({ isCurrent: () => true, onReleased });
    expect(onReleased).toHaveBeenCalledTimes(1);
    await lease.release({ isCurrent: () => true, onReleased });
    expect(onReleased).toHaveBeenCalledTimes(2);
  });

  it('does not notify an obsolete fence on an already-settled lease', async () => {
    const lease = await leaseFixture();
    await lease.release({ isCurrent: () => true });
    const onReleased = vi.fn();
    await lease.release({ isCurrent: () => false, onReleased }).catch(() => undefined);
    expect(onReleased).not.toHaveBeenCalled();
  });

  it('restores the legacy barrier inside the same locked call after a transient rollback fault', async () => {
    // R4 regression for the first-failure window: mirror-first delete succeeds,
    // primary removal fails, and the first rollback mirror write fails too. The
    // SAME release call must keep retrying the rollback inside its dual-lock
    // critical section, restore the complete legacy barrier, and only then
    // surface the original primary error and unlock.
    vi.useRealTimers(); // the in-lock rollback backoff uses real timers on both runners
    const domain = await fixture(true);
    const actual = atomicWrite.atomicWriteFileSync;
    let primaryRemovalFaults = 1;
    let rollbackFaults = 1;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      const rows = JSON.parse(String(data)).occupants as Array<{ occupantId: string }>;
      if (path === domain.registryPath && !rows.some(row => row.occupantId === 'subject') && primaryRemovalFaults > 0) {
        primaryRemovalFaults -= 1;
        throw Error('injected primary removal failure');
      }
      if (path === domain.legacyRegistryPath && rows.some(row => row.occupantId === '.botmux-relocated:subject') && rollbackFaults > 0) {
        rollbackFaults -= 1;
        throw Error('injected mirror rollback failure');
      }
      return actual(path, data, options);
    });
    const onReleased = vi.fn();
    const options = { requireCliGone: true, isCurrent: () => true, onReleased };
    await expect(releaseTraexRuntime(domain, 'subject', options)).rejects.toThrow('injected primary removal failure');
    expect(readTraexRuntimeOccupants(domain)?.some(row => row.occupantId === 'subject')).toBe(true);
    // The barrier was restored before the call unlocked.
    expect(mirrorIds(domain)).toContain('.botmux-relocated:subject');
    expect(onReleased).not.toHaveBeenCalled();
    fault.mockRestore();

    // With the barrier present, the next call performs the actual removal.
    expect(await releaseTraexRuntime(domain, 'subject', options)).toBe(true);
    expect(onReleased).toHaveBeenCalledTimes(1);
    expect(readTraexRuntimeOccupants(domain)?.some(row => row.occupantId === 'subject')).toBe(false);
    expect(mirrorIds(domain)).not.toContain('.botmux-relocated:subject');
    // The unrelated live peer is untouched.
    expect(readTraexRuntimeOccupants(domain)?.some(row => row.occupantId === 'peer')).toBe(true);
  });

  it('holds the legacy lock and stays fail-closed while rollback cannot restore the barrier', async () => {
    // Persistent rollback fault: the in-call retry loop keeps the dual locks
    // held for its whole repair window, so an old-protocol lock taker cannot
    // enter the legacy registry mid-call. The call eventually rejects (never
    // reports success); after it unlocks, a fresh legacy lock is acquirable and
    // subsequent drift-repair retries stay non-success while the fault persists.
    vi.useRealTimers();
    const domain = await fixture(true);
    const actual = atomicWrite.atomicWriteFileSync;
    const rollbackAttempted = deferred();
    let rollbackAttempts = 0;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      const rows = JSON.parse(String(data)).occupants as Array<{ occupantId: string }>;
      if (path === domain.registryPath && !rows.some(row => row.occupantId === 'subject')) {
        throw Error('injected primary removal failure');
      }
      if (path === domain.legacyRegistryPath && rows.some(row => row.occupantId === '.botmux-relocated:subject')) {
        rollbackAttempts += 1;
        if (rollbackAttempts === 1) rollbackAttempted.resolve();
        throw Error('injected persistent mirror rollback failure');
      }
      return actual(path, data, options);
    });
    const onReleased = vi.fn();
    const options = { requireCliGone: true, isCurrent: () => true, onReleased };
    const releasePromise = releaseTraexRuntime(domain, 'subject', options);
    await rollbackAttempted.promise;
    // The release call is still inside its locked rollback-retry window.
    const lockProbe = await fileLock.withExclusiveFileLockAsync(domain.legacyLockPath, 500, async () => true);
    expect(lockProbe.acquired).toBe(false);

    await expect(releasePromise).rejects.toThrow('rollback could not restore');
    expect(readTraexRuntimeOccupants(domain)?.some(row => row.occupantId === 'subject')).toBe(true);
    expect(onReleased).not.toHaveBeenCalled();

    // Locks are released after the call: a fresh legacy lock acquisition succeeds.
    const afterLock = await fileLock.withExclusiveFileLockAsync(domain.legacyLockPath, 1000, async () => true);
    expect(afterLock.acquired).toBe(true);

    // Subsequent unlocked calls hit drift repair and stay non-success while the
    // rollback write fault persists.
    expect(await releaseTraexRuntime(domain, 'subject', options)).toBe(false);
    expect(onReleased).not.toHaveBeenCalled();
    fault.mockRestore();
  });
});

describe.skipIf(process.platform === 'win32')('lease.markUnknown persistence propagation', () => {
  it('persists the observed PID/birth and unknown content on success', async () => {
    const lease = await leaseFixture();
    await expect(lease.markUnknown(process.pid, birth())).resolves.toBeUndefined();
    expect(readTraexRuntimeOccupants(lease.domain)?.[0]).toMatchObject({
      occupantId: lease.occupantId, cliPid: process.pid, cliStart: birth(), comboKey: '',
    });
  });

  it.each(['missing-record', 'corrupt-registry'] as const)('rejects a false result from %s', async scenario => {
    const lease = await leaseFixture();
    writeFileSync(lease.domain.registryPath, scenario === 'missing-record'
      ? JSON.stringify({ version: 1, occupants: [] }) : '{broken');
    const raw = readFileSync(lease.domain.registryPath, 'utf8');
    await expect(lease.markUnknown(process.pid, birth())).rejects.toBeInstanceOf(Error);
    expect(readFileSync(lease.domain.registryPath, 'utf8')).toBe(raw);
  });

  it('propagates a write exception without losing the original PID; retry persists new evidence', async () => {
    const lease = await leaseFixture();
    const before = readTraexRuntimeOccupants(lease.domain);
    const actual = atomicWrite.atomicWriteFileSync;
    const fault = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (path === lease.domain.registryPath) throw Error('injected markUnknown write failure');
      actual(path, data, options);
    });
    await expect(lease.markUnknown(process.pid, birth())).rejects.toThrow('injected markUnknown write failure');
    expect(readTraexRuntimeOccupants(lease.domain)).toEqual(before);
    fault.mockRestore();
    await expect(lease.markUnknown(process.pid, birth())).resolves.toBeUndefined();
    expect(readTraexRuntimeOccupants(lease.domain)?.[0].cliStart).toBe(birth());
  });
});
