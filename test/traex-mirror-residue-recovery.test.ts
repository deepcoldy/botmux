/**
 * Regression tests for issue #4576: a mirror-only crash residue recovered by
 * `seedRegistryFromLegacy` must not block same-domain TRAE starts forever.
 *
 * The residue is simulated exactly as the crash window leaves it: a synthetic
 * `.botmux-relocated:<id>` row in the legacy mirror (worker pid/birth and the
 * original timestamp, but no cliPid/snapshot/release path) and no relocated
 * primary row. Real short-lived child processes stand in for the crashed
 * worker; clock advancement is driven through the explicit `now` seam (the
 * same seam the gate's wait loop uses), which stays deterministic on both the
 * Vitest (Node) and Bun runners.
 *
 * Run:
 *   PATH=/root/.local/share/fnm/aliases/default/bin:$PATH \
 *     ./node_modules/.bin/vitest run --project unit test/traex-mirror-residue-recovery.test.ts
 *   /root/.bun/bin/bun test test/traex-mirror-residue-recovery.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';

import {
  resolveTraexRuntimeDomain,
  type TraexRuntimeDomain,
} from '../src/services/traex-runtime-domain.js';
import {
  abandonTraexRuntime,
  acquireTraexRuntimeStart,
  readTraexRuntimeOccupants,
  reconcileMirrorOnlyResidues,
  releaseTraexRuntime,
  TRAEX_OCCUPANCY_ORPHAN_GRACE_MS,
  type TraexRuntimeOccupant,
} from '../src/services/traex-runtime-registry.js';
import {
  acquireTraexRuntimeLease,
  acquireTraexRuntimeOccupancy,
  precheckTraexRuntime,
  traexMirrorResidueScanRoots,
} from '../src/services/traex-runtime-gate.js';
import {
  findProcessesRunningUnder,
  findProcessesRunningUnderSharedRoots,
  readProcessStartIdentity,
} from '../src/utils/process-identity.js';
import { standaloneSleep } from './helpers/standalone-sleep.js';

const dirs: string[] = [];
const children: ChildProcess[] = [];
const sleepProbe = standaloneSleep();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sharedPublishRoot(path: string): { path: string; layout: 'publish' } {
  return { path, layout: 'publish' };
}

function domainForHome(home: string): TraexRuntimeDomain {
  const resolved = resolveTraexRuntimeDomain(home);
  if (resolved.kind !== 'ready') throw new Error(`domain not ready: ${resolved.kind}`);
  return resolved.domain;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      child.kill('SIGKILL');
      await once(child, 'exit');
    } catch {
      // The process may exit between the check and the kill; cleanup is best effort.
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup; the OS reaps /tmp eventually.
    }
  }
});

/** A real short-lived process that exits on its own: the crashed worker. */
async function spawnDeadWorker(): Promise<{ pid: number; workerStart?: string }> {
  if (!sleepProbe.path) throw new Error('standalone sleep binary unavailable');
  const child = spawn(sleepProbe.path, ['1'], { stdio: 'ignore' });
  children.push(child);
  if (!child.pid) throw new Error('failed to spawn short-lived worker');
  const workerStart = readProcessStartIdentity(child.pid);
  await once(child, 'exit');
  return { pid: child.pid, ...(workerStart ? { workerStart } : {}) };
}

/** A real long-lived process standing in for a worker that is still alive. */
function spawnLiveWorker(): { pid: number; workerStart?: string } {
  if (!sleepProbe.path) throw new Error('standalone sleep binary unavailable');
  const child = spawn(sleepProbe.path, ['30'], { stdio: 'ignore' });
  children.push(child);
  if (!child.pid) throw new Error('failed to spawn live worker');
  const workerStart = readProcessStartIdentity(child.pid);
  return { pid: child.pid, ...(workerStart ? { workerStart } : {}) };
}

/**
 * A shared publish root containing a real executable copy that is currently
 * running from it. The scanner-visibility wait is a positive control: without
 * it a "still blocked" assertion could be a fixture/harness artifact.
 */
async function publishRootWithWriter(): Promise<{ root: string; pid: number }> {
  if (!sleepProbe.path) throw new Error('standalone sleep binary unavailable');
  const root = tempDir('botmux-4576-publish-');
  const exe = join(root, 'traex');
  copyFileSync(sleepProbe.path, exe);
  copyFileSync(sleepProbe.path, join(root, 'traex-code-mode-host'));
  chmodSync(exe, 0o755);
  chmodSync(join(root, 'traex-code-mode-host'), 0o755);
  const child = spawn(exe, ['30'], { stdio: 'ignore' });
  children.push(child);
  if (!child.pid) throw new Error('failed to spawn writer');
  const pid = child.pid;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (findProcessesRunningUnder(root)?.includes(pid)) return { root, pid };
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`writer fixture not visible to the scanner: ${JSON.stringify(findProcessesRunningUnder(root))}`);
}

/** A real writer running from `<snapshotsRoot>/<combo>/traex`, the layout a
 *  materialised TRAE exec actually runs. Waits for the production scanner to
 *  see the pid under the shared snapshot root as a positive control. */
async function publishSnapshotWriter(snapshotsRoot: string, combo: string): Promise<{ pid: number }> {
  if (!sleepProbe.path) throw new Error('standalone sleep binary unavailable');
  const comboDir = join(snapshotsRoot, combo);
  mkdirSync(comboDir, { recursive: true });
  const exe = join(comboDir, 'traex');
  copyFileSync(sleepProbe.path, exe);
  copyFileSync(sleepProbe.path, join(comboDir, 'traex-code-mode-host'));
  chmodSync(exe, 0o755);
  chmodSync(join(comboDir, 'traex-code-mode-host'), 0o755);
  const child = spawn(exe, ['30'], { stdio: 'ignore' });
  children.push(child);
  if (!child.pid) throw new Error('failed to spawn snapshot writer');
  const pid = child.pid;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (findProcessesRunningUnderSharedRoots([{ path: snapshotsRoot, layout: 'publish' }])?.includes(pid)) return { pid };
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`snapshot writer fixture not visible: ${JSON.stringify(findProcessesRunningUnderSharedRoots([{ path: snapshotsRoot, layout: 'publish' }]))}`);
}

interface ResidueSpec {
  id?: string;
  workerPid: number;
  workerStart?: string;
  createdAt: number;
}

/** Write the legacy mirror exactly as the mirror-first crash window leaves it. */
function plantMirrorResidue(domain: TraexRuntimeDomain, spec: ResidueSpec): string {
  const id = spec.id ?? 'orphan-runtime';
  const row = {
    occupantId: `.botmux-relocated:${id}`,
    comboKey: '',
    phase: 'running' as const,
    occupancyOnly: true,
    workerPid: spec.workerPid,
    ...(spec.workerStart ? { workerStart: spec.workerStart } : {}),
    daemonPid: process.pid,
    createdAt: spec.createdAt,
    heartbeatAt: spec.createdAt,
    leaseUntil: spec.createdAt + 60_000,
  };
  writeFileSync(domain.legacyRegistryPath, JSON.stringify({ version: 1, occupants: [row] }));
  return id;
}

/**
 * Simulate the persistence shape an OLDER release leaves for a #4576 residue:
 * the old `seedRegistryFromLegacy` already wrote the marker-less synthesized
 * row into the relocated primary registry, while the legacy mirror still holds
 * the `.botmux-relocated:<id>` row. The new `mirrorOnly` field does not exist
 * in that on-disk state.
 */
function writeOldVersionResidue(
  domain: TraexRuntimeDomain,
  spec: ResidueSpec,
): string {
  const id = spec.id ?? 'orphan-runtime';
  const primaryRow = {
    occupantId: id,
    comboKey: '',
    phase: 'running' as const,
    occupancyOnly: true,
    workerPid: spec.workerPid,
    ...(spec.workerStart ? { workerStart: spec.workerStart } : {}),
    daemonPid: process.pid,
    createdAt: spec.createdAt,
    heartbeatAt: spec.createdAt,
    leaseUntil: spec.createdAt + 60_000,
  };
  writeFileSync(domain.registryPath, JSON.stringify({ version: 1, occupants: [primaryRow] }));
  plantMirrorResidue(domain, spec);
  return id;
}

function markerRow(overrides: Partial<TraexRuntimeOccupant> = {}): TraexRuntimeOccupant {
  return {
    occupantId: 'orphan-runtime',
    comboKey: '',
    phase: 'running',
    workerPid: 2_000_000_000,
    daemonPid: 2_000_000_000,
    createdAt: 0,
    heartbeatAt: 0,
    leaseUntil: 0,
    mirrorOnly: true,
    ...overrides,
  };
}

function readLegacyIds(domain: TraexRuntimeDomain): string[] {
  const legacy = JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8')) as {
    occupants: Array<{ occupantId: string }>;
  };
  return legacy.occupants.map(row => row.occupantId);
}

describe('mirror-only crash residue bounded recovery (#4576)', () => {
  it.skipIf(!sleepProbe.path)(
    'keeps blocking while the residue worker is still alive, even past grace with an empty scan',
    async () => {
      const domain = domainForHome(tempDir('botmux-4576-home-alive-'));
      const worker = spawnLiveWorker();
      const now = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: worker.pid,
        workerStart: worker.workerStart,
        createdAt: now - 60 * 60_000,
      });
      const emptyRoot = tempDir('botmux-4576-empty-alive-');

      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next-start',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now,
        mirrorResidueScanPaths: [sharedPublishRoot(emptyRoot)],
      });

      expect(decision.decision).toBe('blocked');
      if (decision.decision === 'blocked') {
        expect(decision.blockers.map(blocker => blocker.occupantId)).toContain(id);
      }
      const row = readTraexRuntimeOccupants(domain)?.find(occupant => occupant.occupantId === id);
      expect(row).toMatchObject({
        mirrorOnly: true,
        phase: 'running',
        comboKey: '',
        occupancyOnly: true,
      });
      // The old-protocol synthetic barrier is republished on the blocked path.
      expect(readLegacyIds(domain)).toContain(`.botmux-relocated:${id}`);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'keeps blocking when the dead worker is still inside the occupancy grace',
    async () => {
      const domain = domainForHome(tempDir('botmux-4576-home-grace-'));
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        // 29 minutes: one minute inside the 30-minute occupancy grace.
        createdAt: now - (TRAEX_OCCUPANCY_ORPHAN_GRACE_MS - 60_000),
      });

      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next-start',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now,
        mirrorResidueScanPaths: [sharedPublishRoot(tempDir('botmux-4576-empty-grace-'))],
      });

      expect(decision.decision).toBe('blocked');
      if (decision.decision === 'blocked') {
        expect(decision.blockers.map(blocker => blocker.occupantId)).toContain(id);
      }
      expect(readTraexRuntimeOccupants(domain)?.some(occupant => occupant.occupantId === id)).toBe(true);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'advances the clock through the grace and reclaims the residue so the next acquire starts',
    async () => {
      const domain = domainForHome(tempDir('botmux-4576-home-clock-'));
      const dead = await spawnDeadWorker();
      const t0 = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: t0,
      });
      const emptyRoot = tempDir('botmux-4576-empty-clock-');

      // Phase 1: five minutes after the crash, inside the grace -> still blocked.
      const early = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next-early',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now: t0 + 5 * 60_000,
        mirrorResidueScanPaths: [sharedPublishRoot(emptyRoot)],
      });
      expect(early.decision).toBe('blocked');
      if (early.decision === 'blocked') {
        expect(early.blockers.map(blocker => blocker.occupantId)).toContain(id);
      }

      // Phase 2: past the occupancy grace and the shared scan is definitively
      // empty -> this acquire reclaims the residue and grants the new start.
      const late = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next-start',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now: t0 + TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1_000,
        mirrorResidueScanPaths: [sharedPublishRoot(emptyRoot)],
      });
      expect(late.decision).toBe('start');
      if (late.decision === 'start') {
        expect(late.pruned).toContain(id);
      }

      const occupants = readTraexRuntimeOccupants(domain) ?? [];
      expect(occupants.map(occupant => occupant.occupantId)).toEqual(['next-start']);
      expect(occupants[0]).toMatchObject({ comboKey: 'new-content' });
      expect(occupants[0]?.mirrorOnly).toBeUndefined();
      // Both protocol stores converge: the stale synthetic mirror row is gone,
      // the new occupant is mirrored for old workers.
      const legacyIds = readLegacyIds(domain);
      expect(legacyIds).not.toContain(`.botmux-relocated:${id}`);
      expect(legacyIds).toContain('.botmux-relocated:next-start');
    },
  );

  it.skipIf(!sleepProbe.path)(
    'keeps blocking when a real writer process runs under a shared publish root',
    async () => {
      const domain = domainForHome(tempDir('botmux-4576-home-writer-'));
      const dead = await spawnDeadWorker();
      const writer = await publishRootWithWriter();
      const now = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });

      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next-start',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now,
        mirrorResidueScanPaths: [writer.root],
      });

      expect(decision.decision).toBe('blocked');
      if (decision.decision === 'blocked') {
        expect(decision.blockers.map(blocker => blocker.occupantId)).toContain(id);
      }
      expect(readTraexRuntimeOccupants(domain)?.some(occupant => occupant.occupantId === id)).toBe(true);
      // The fixture is genuinely a live writer as seen by the production scanner.
      expect(findProcessesRunningUnder(writer.root)).toContain(writer.pid);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'keeps the #4573 release contract: requireCliGone refuses the pid-less row and abandon clears both stores',
    async () => {
      const domain = domainForHome(tempDir('botmux-4576-home-release-'));
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });

      // Seed the recovered marker row into the primary via a normal blocked
      // acquire (no scan roots supplied -> the residue stays conservative).
      const blocked = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now,
      });
      expect(blocked.decision).toBe('blocked');

      // A PID-less mirror residue is not releasable through the CLI-gone path;
      // that semantics is what the #4573 retry-delete contract relies on for
      // rows that DO carry a CLI identity.
      expect(await releaseTraexRuntime(domain, id, { requireCliGone: true, now })).toBe(false);
      expect(readTraexRuntimeOccupants(domain)?.some(occupant => occupant.occupantId === id)).toBe(true);

      // The explicit owner-abandon path still removes the recovered residue
      // from the primary and the legacy mirror.
      expect(await abandonTraexRuntime(domain, id)).toBe(true);
      expect(readTraexRuntimeOccupants(domain) ?? []).toEqual([]);
      expect(existsSync(domain.legacyRegistryPath)).toBe(false);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'wires shared scan roots through the occupancy gate so an eligible residue is reclaimed end to end',
    async () => {
      const home = tempDir('botmux-4576-gate-home-');
      const publishBase = tempDir('botmux-4576-gate-publish-');
      // Nested versioned release tree so the derived parent root stays inside
      // this test's private temp tree (no broad /tmp scan).
      const releaseDir = join(publishBase, 'releases', '0.219.0-test');
      mkdirSync(releaseDir, { recursive: true });
      writeFileSync(join(releaseDir, 'traex'), 'not-an-executable');
      writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'not-an-executable-helper');
      const domain = domainForHome(home);
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });

      const result = await acquireTraexRuntimeOccupancy({
        traeHome: home,
        releaseDir,
        existingRuntime: true,
        workerPid: process.pid,
        workerStart: readProcessStartIdentity(process.pid),
        daemonPid: process.ppid,
        now: () => now,
        waitMs: 0,
      });

      expect(result.kind).toBe('granted');
      if (result.kind === 'granted') {
        const occupants = readTraexRuntimeOccupants(domain) ?? [];
        expect(occupants.some(occupant => occupant.occupantId === id)).toBe(false);
        await result.lease.abandon();
      }
    },
  );

  it.skipIf(!sleepProbe.path)(
    'wires the shared scan roots through the main lease gate so a residue is reclaimed on the worker spawn path',
    async () => {
      const home = tempDir('botmux-4576-lease-home-');
      const snapshotsRoot = tempDir('botmux-4576-lease-snapshots-');
      const publishBase = tempDir('botmux-4576-lease-publish-');
      // Minimal release layout the lease materialises a snapshot from.
      const releaseDir = join(publishBase, 'releases', '0.219.0-test');
      mkdirSync(releaseDir, { recursive: true });
      writeFileSync(join(releaseDir, 'traex'), 'traex-lease-fixture');
      writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'helper-lease-fixture');
      writeFileSync(join(releaseDir, 'trae-installation.json'), JSON.stringify({ version: '0.219.0-test' }));
      const domain = domainForHome(home);
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = plantMirrorResidue(domain, {
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });

      // waitMs: 0 -> a single attempt; the residue is eligible on the first
      // attempt, so the lease must be granted instead of returning blocked.
      const result = await acquireTraexRuntimeLease({
        traeHome: home,
        releaseDir,
        workerPid: process.pid,
        workerStart: readProcessStartIdentity(process.pid),
        daemonPid: process.ppid,
        snapshotsRoot,
        waitMs: 0,
        pollMs: 50,
        now: () => now,
      });

      expect(result.kind).toBe('granted');
      if (result.kind !== 'granted') {
        // Surface the blocker detail if the wiring regressed.
        throw new Error(`lease not granted: ${JSON.stringify(result)}`);
      }
      const occupants = readTraexRuntimeOccupants(domain) ?? [];
      expect(occupants.some(occupant => occupant.occupantId === id)).toBe(false);
      expect(readLegacyIds(domain)).not.toContain(`.botmux-relocated:${id}`);
      await result.lease.abandon();
    },
  );

  it.skipIf(!sleepProbe.path)(
    'P1: occupancy reclaim scans the shared snapshot root and keeps a residue with a live snapshot writer; a later lease stays blocked',
    async () => {
      const home = tempDir('botmux-4588-p1-home-');
      const snapshotsRoot = tempDir('botmux-4588-p1-snapshots-');
      const publishBase = tempDir('botmux-4588-p1-publish-');
      const oldReleaseDir = join(publishBase, 'releases', '0.218.0-old');
      const newReleaseDir = join(publishBase, 'releases', '0.219.0-new');
      for (const releaseDir of [oldReleaseDir, newReleaseDir]) {
        mkdirSync(releaseDir, { recursive: true });
        writeFileSync(join(releaseDir, 'traex'), `traex-fixture-${releaseDir.endsWith('old') ? 'old' : 'new'}`);
        writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'helper-fixture');
        writeFileSync(join(releaseDir, 'trae-installation.json'), JSON.stringify({ version: releaseDir.endsWith('old') ? '0.218.0' : '0.219.0' }));
      }
      const domain = domainForHome(home);
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = 'residue-p1-snapshot-writer';
      plantMirrorResidue(domain, {
        id,
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });
      // A real writer running from the shared content-addressed snapshot root.
      const writer = await publishSnapshotWriter(snapshotsRoot, 'old-combo-hash');
      expect(findProcessesRunningUnderSharedRoots([{ path: snapshotsRoot, layout: 'publish' }])).toContain(writer.pid);

      // The adopted-runtime occupancy registration may grant via `force` (it
      // registers an already-live CLI), but the mirror-only residue must survive:
      // the snapshot-root scan proves a possible writer.
      const occupancy = await acquireTraexRuntimeOccupancy({
        traeHome: home,
        releaseDir: oldReleaseDir,
        snapshotsRoot,
        existingRuntime: true,
        workerPid: process.pid,
        workerStart: readProcessStartIdentity(process.pid),
        daemonPid: process.ppid,
        now: () => now,
        waitMs: 0,
        pollMs: 50,
      });
      expect(occupancy.kind).toBe('granted');
      const residueRow = (readTraexRuntimeOccupants(domain) ?? []).find(o => o.occupantId === id);
      expect(residueRow).toBeDefined();
      expect(residueRow?.mirrorOnly).toBe(true);
      expect(findProcessesRunningUnderSharedRoots([{ path: snapshotsRoot, layout: 'publish' }])).toContain(writer.pid);
      if (occupancy.kind === 'granted') await occupancy.lease.abandon();

      // After the adopted lease is gone, the main new-exec lease must still be
      // blocked by the retained residue (no parallel-writer放行).
      const lease = await acquireTraexRuntimeLease({
        traeHome: home,
        releaseDir: newReleaseDir,
        workerPid: process.pid,
        workerStart: readProcessStartIdentity(process.pid),
        daemonPid: process.ppid,
        snapshotsRoot,
        waitMs: 0,
        pollMs: 50,
        now: () => now,
      });
      expect(lease.kind).toBe('blocked');
      if (lease.kind === 'blocked') {
        expect(lease.blockers.map(blocker => blocker.occupantId)).toContain(id);
      }
      expect(readTraexRuntimeOccupants(domain)?.some(occupant => occupant.occupantId === id)).toBe(true);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'P1: fixed-path lease scans the explicit snapshot root instead of deriving only the install tree',
    async () => {
      const home = tempDir('botmux-4588-fixed-home-');
      const snapshotsRoot = tempDir('botmux-4588-fixed-snapshots-');
      const publishBase = tempDir('botmux-4588-fixed-publish-');
      const releaseDir = join(publishBase, 'releases', '0.219.0-fixed');
      mkdirSync(releaseDir, { recursive: true });
      const executablePath = join(releaseDir, 'traex');
      writeFileSync(executablePath, 'fixed-main');
      writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'fixed-helper');
      const domain = domainForHome(home);
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = 'residue-fixed-path-snapshot-writer';
      plantMirrorResidue(domain, {
        id,
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });
      const writer = await publishSnapshotWriter(snapshotsRoot, 'live-combo');

      const result = await acquireTraexRuntimeLease({
        traeHome: home,
        releaseDir,
        executablePath,
        fixedPath: true,
        materialize: false,
        snapshotsRoot,
        workerPid: process.pid,
        workerStart: readProcessStartIdentity(process.pid),
        daemonPid: process.ppid,
        now: () => now,
        waitMs: 0,
      });

      expect(result.kind).toBe('blocked');
      if (result.kind === 'blocked') {
        expect(result.blockers.map(blocker => blocker.occupantId)).toContain(id);
      }
      expect(readTraexRuntimeOccupants(domain)?.some(occupant => occupant.occupantId === id)).toBe(true);
      expect(findProcessesRunningUnderSharedRoots([{ path: snapshotsRoot, layout: 'publish' }])).toContain(writer.pid);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'P2: migrates marker-less residues seeded by older releases and reclaims them on the next acquire',
    async () => {
      const domain = domainForHome(tempDir('botmux-4588-p2-upgrade-home-'));
      const dead = await spawnDeadWorker();
      const now = Date.now();
      const id = 'orphan-old-version';
      // The exact dual-store shape an older release leaves after its first seed:
      // marker-less synthesized row in the relocated primary AND the synthetic
      // `.botmux-relocated:` mirror row in the legacy file.
      writeOldVersionResidue(domain, {
        id,
        workerPid: dead.pid,
        workerStart: dead.workerStart,
        createdAt: now - 60 * 60_000,
      });
      const emptyRoot = tempDir('botmux-4588-p2-upgrade-empty-');

      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next-start',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now,
        mirrorResidueScanPaths: [sharedPublishRoot(emptyRoot)],
      });

      expect(decision.decision).toBe('start');
      if (decision.decision === 'start') {
        expect(decision.pruned).toContain(id);
      }
      const occupants = readTraexRuntimeOccupants(domain) ?? [];
      expect(occupants.map(occupant => occupant.occupantId)).toEqual(['next-start']);
      expect(occupants[0]?.mirrorOnly).toBeUndefined();
      const legacyIds = readLegacyIds(domain);
      expect(legacyIds).not.toContain(`.botmux-relocated:${id}`);
      expect(legacyIds).toContain('.botmux-relocated:next-start');
    },
  );

  it.skipIf(!sleepProbe.path)(
    'P2: seed migration tags old-shape primary rows even while the residue stays blocked',
    async () => {
      const domain = domainForHome(tempDir('botmux-4588-p2-tag-home-'));
      const live = spawnLiveWorker();
      const now = Date.now();
      const id = 'orphan-old-live-worker';
      writeOldVersionResidue(domain, {
        id,
        workerPid: live.pid,
        workerStart: live.workerStart,
        createdAt: now - 60 * 60_000,
      });

      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'next',
        comboKey: 'new-content',
        workerPid: process.pid,
        daemonPid: process.pid,
        now,
        mirrorResidueScanPaths: [sharedPublishRoot(tempDir('botmux-4588-p2-tag-empty-'))],
      });

      expect(decision.decision).toBe('blocked');
      const row = readTraexRuntimeOccupants(domain)?.find(occupant => occupant.occupantId === id);
      expect(row).toMatchObject({
        mirrorOnly: true,
        phase: 'running',
        comboKey: '',
        occupancyOnly: true,
      });
      expect(readLegacyIds(domain)).toContain(`.botmux-relocated:${id}`);
    },
  );

  it.skipIf(!sleepProbe.path)(
    'makes the read-only scheduler precheck apply the same residue policy',
    async () => {
      const homeFree = tempDir('botmux-4576-precheck-free-');
      const publishFree = tempDir('botmux-4576-precheck-publish-free-');
      const releaseFree = join(publishFree, 'releases', '1.0.0-test');
      const snapshotsFree = tempDir('botmux-4576-precheck-snap-free-');
      mkdirSync(releaseFree, { recursive: true });
      writeFileSync(join(releaseFree, 'traex'), 'release-main');
      writeFileSync(join(releaseFree, 'traex-code-mode-host'), 'release-helper');
      const freeDomain = domainForHome(homeFree);
      const dead = await spawnDeadWorker();
      const now = Date.now();
      writeFileSync(
        freeDomain.registryPath,
        JSON.stringify({ version: 1, occupants: [markerRow({
          workerPid: dead.pid,
          workerStart: dead.workerStart,
          createdAt: now - 60 * 60_000,
        })] }),
      );

      const free = precheckTraexRuntime({
        traeHome: homeFree,
        releaseDir: releaseFree,
        snapshotsRoot: snapshotsFree,
        now,
      });
      expect(free.state).toBe('free');
      // Precheck is advisory and never persists: the marker row remains until
      // the spawned worker's acquire commits the reclaim.
      expect(readTraexRuntimeOccupants(freeDomain)?.some(occupant => occupant.occupantId === 'orphan-runtime')).toBe(true);

      const homeBlocked = tempDir('botmux-4576-precheck-blocked-');
      const releaseBlocked = join(tempDir('botmux-4576-precheck-publish-blocked-'), 'releases', '1.0.0-test');
      const snapshotsBlocked = tempDir('botmux-4576-precheck-snap-blocked-');
      mkdirSync(releaseBlocked, { recursive: true });
      const blockedDomain = domainForHome(homeBlocked);
      const live = spawnLiveWorker();
      writeFileSync(
        blockedDomain.registryPath,
        JSON.stringify({ version: 1, occupants: [markerRow({
          workerPid: live.pid,
          workerStart: live.workerStart,
          createdAt: now - 60 * 60_000,
        })] }),
      );

      const blocked = precheckTraexRuntime({
        traeHome: homeBlocked,
        releaseDir: releaseBlocked,
        snapshotsRoot: snapshotsBlocked,
        now,
      });
      expect(blocked.state).toBe('blocked');

      // Upgrade shape: a marker-less row an older release already seeded into
      // the primary registry. The read-only precheck tags it in memory with the
      // same conservative policy so the scheduler stops parking the domain; it
      // must not persist the tag or the removal.
      const homeUpgrade = tempDir('botmux-4576-precheck-upgrade-');
      const releaseUpgrade = join(tempDir('botmux-4576-precheck-publish-upgrade-'), 'releases', '1.0.0-test');
      const snapshotsUpgrade = tempDir('botmux-4576-precheck-snap-upgrade-');
      mkdirSync(releaseUpgrade, { recursive: true });
      writeFileSync(join(releaseUpgrade, 'traex'), 'release-main');
      writeFileSync(join(releaseUpgrade, 'traex-code-mode-host'), 'release-helper');
      const upgradeDomain = domainForHome(homeUpgrade);
      const deadUpgrade = await spawnDeadWorker();
      writeFileSync(
        upgradeDomain.registryPath,
        JSON.stringify({ version: 1, occupants: [{
          occupantId: 'orphan-old-version',
          comboKey: '',
          phase: 'running',
          occupancyOnly: true,
          workerPid: deadUpgrade.pid,
          ...(deadUpgrade.workerStart ? { workerStart: deadUpgrade.workerStart } : {}),
          daemonPid: process.pid,
          createdAt: now - 60 * 60_000,
          heartbeatAt: now - 60 * 60_000,
          leaseUntil: now - 59 * 60_000,
        }] }),
      );
      const upgrade = precheckTraexRuntime({
        traeHome: homeUpgrade,
        releaseDir: releaseUpgrade,
        snapshotsRoot: snapshotsUpgrade,
        now,
      });
      expect(upgrade.state).toBe('free');
      const persistedUpgradeRow = readTraexRuntimeOccupants(upgradeDomain)?.find(o => o.occupantId === 'orphan-old-version');
      expect(persistedUpgradeRow?.mirrorOnly).toBeUndefined();
    },
  );
});

describe('reconcileMirrorOnlyResidues policy', () => {
  it('reclaims only when worker is provably dead, grace elapsed and every scan is empty', () => {
    const now = TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1;
    const row = markerRow({ createdAt: 0 });

    const result = reconcileMirrorOnlyResidues([row], now, ['/shared/traex-snapshots'], () => []);
    expect(result.reclaimed).toEqual(['orphan-runtime']);
    expect(result.occupants).toEqual([]);
  });

  it('keeps the row when a scan finds a writer or cannot prove emptiness', () => {
    const now = TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1;
    const row = markerRow();

    expect(reconcileMirrorOnlyResidues([row], now, ['/root'], () => undefined).reclaimed).toEqual([]);
    expect(
      reconcileMirrorOnlyResidues([row], now, ['/a', '/b'], dir => (dir === '/a' ? [] : undefined)).reclaimed,
    ).toEqual([]);
    expect(reconcileMirrorOnlyResidues([row], now, ['/root'], () => [4242]).reclaimed).toEqual([]);
  });

  it('keeps the row when no usable scan root is supplied', () => {
    const row = markerRow();
    expect(reconcileMirrorOnlyResidues([row], TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1).reclaimed).toEqual([]);
  });

  it('pins the grace boundary and conservative worker verdicts', () => {
    const row = markerRow({ createdAt: 0 });
    // Exactly one millisecond before the grace boundary: still inside.
    expect(
      reconcileMirrorOnlyResidues([row], TRAEX_OCCUPANCY_ORPHAN_GRACE_MS - 1, ['/root'], () => []).reclaimed,
    ).toEqual([]);
    // At the boundary the elapsed time satisfies `>= grace`.
    expect(
      reconcileMirrorOnlyResidues([row], TRAEX_OCCUPANCY_ORPHAN_GRACE_MS, ['/root'], () => []).reclaimed,
    ).toEqual(['orphan-runtime']);
    // pid <= 1 is deliberately `unknown` (no process probe), never `dead`.
    const unknownWorker = markerRow({ occupantId: 'unknown-worker', workerPid: 1 });
    expect(
      reconcileMirrorOnlyResidues([unknownWorker], TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1, ['/root'], () => []).reclaimed,
    ).toEqual([]);
  });

  it('leaves ordinary rows and marker rows that gained a CLI identity on other paths', () => {
    const ordinary = markerRow();
    delete (ordinary as Partial<TraexRuntimeOccupant>).mirrorOnly;
    expect(
      reconcileMirrorOnlyResidues([ordinary], TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1, ['/root'], () => []).reclaimed,
    ).toEqual([]);

    const withCli = markerRow({ cliPid: 4242, cliStart: 'birth' });
    const result = reconcileMirrorOnlyResidues(
      [withCli],
      TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1,
      ['/root'],
      () => [],
    );
    expect(result.reclaimed).toEqual([]);
    expect(result.occupants).toContain(withCli);
  });

  it('builds deduplicated layout-aware snapshot and release scan roots', () => {
    expect(traexMirrorResidueScanRoots({
      snapshotDir: '/Users/alice/.botmux/traex-snapshots/0123456789abcdef',
      releaseDir: '/Users/alice/.local/share/traex/releases/0.219.0-x86_64-unknown-linux-musl',
    })).toEqual([
      { path: '/Users/alice/.botmux/traex-snapshots', layout: 'publish' },
      { path: '/Users/alice/.local/share/traex/releases/0.219.0-x86_64-unknown-linux-musl', layout: 'release' },
      { path: '/Users/alice/.local/share/traex/releases', layout: 'publish' },
    ]);
    expect(traexMirrorResidueScanRoots({ releaseDir: '/Users/alice/.trae/current' })).toEqual([
      { path: '/Users/alice/.trae/current', layout: 'release' },
      { path: '/Users/alice/.trae', layout: 'publish' },
    ]);
    // Snapshot dir equal to the release dir: the shared parent is deduplicated,
    // while the leaf keeps its explicit release role.
    expect(traexMirrorResidueScanRoots({
      snapshotDir: '/Users/alice/snapshots/combo',
      releaseDir: '/Users/alice/snapshots/combo',
    })).toEqual([
      { path: '/Users/alice/snapshots', layout: 'publish' },
      { path: '/Users/alice/snapshots/combo', layout: 'release' },
    ]);
  });
});
