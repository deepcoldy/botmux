/**
 * PR2 start gate: physical domain key, cross-process registry, content
 * snapshots and the gate orchestration.
 *
 * Run: bun x vitest run --project unit test/traex-runtime-gate.test.ts
 */
import {
  chmodSync,
  copyFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  resolveTraexRuntimeDomain,
  TRAEX_RUNTIME_LOCK_NAME,
  TRAEX_RUNTIME_METADATA_DIR_NAME,
  TRAEX_RUNTIME_REGISTRY_NAME,
} from '../src/services/traex-runtime-domain.js';
import {
  abandonTraexRuntime,
  acquireTraexRuntimeStart,
  contentCompatible,
  describeTraexRuntimeBlockers,
  traexBlockerSuspendSessionIds,
  occupantLiveness,
  readTraexRuntimeOccupants,
  releaseTraexRuntime,
  markTraexRuntimeDeathUnproven,
  markTraexRuntimeRunning,
  markTraexRuntimeUnknown,
  type TraexRuntimeOccupant,
} from '../src/services/traex-runtime-registry.js';
import { readProcessStartIdentity, findProcessesRunningUnder } from '../src/utils/process-identity.js';
import * as darwinRuntimeDirectory from '../src/utils/darwin-runtime-directory.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import { withExclusiveFileLock, withExclusiveFileLockAsync } from '../src/utils/file-flock.js';
import { standaloneSleep } from './helpers/standalone-sleep.js';
import { resolveInstallIdentity } from '../src/services/cli-install-identity.js';
import {
  captureTraexReleaseIdentity,
  comboKeyFromHashes,
  loadVerifiedTraexSnapshot,
  materializeTraexSnapshot,
  __testOnly_resetTraexSnapshotCache,
} from '../src/services/traex-runtime-snapshot.js';
import {
  acquireTraexRuntimeLease,
  acquireTraexRuntimePeerLease,
  acquireTraexRuntimeOccupancy,
  applyTraexRuntimeOwnershipEnv,
  assertTraexOpaqueLaunchEntry,
  captureTraexRunningContentIdentity,
  computeTraexInstallSignature,
  precheckTraexRuntime,
  traexLaunchUsesSharedRuntimeGate,
} from '../src/services/traex-runtime-gate.js';

const dirs: string[] = [];
const children: ChildProcess[] = [];
const rootIgnoresWritePermissionBits = process.geteuid?.() === 0;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A minimal release layout: `traex`, `traex-code-mode-host`, `trae-installation.json`. */
function release(content: string): string {
  const dir = tempDir('botmux-traex-release-');
  writeFileSync(join(dir, 'traex'), `traex-${content}`);
  writeFileSync(join(dir, 'traex-code-mode-host'), `helper-${content}`);
  writeFileSync(join(dir, 'trae-installation.json'), `{"version":"${content}"}`);
  return dir;
}

function traeHome(): string {
  return tempDir('botmux-traex-home-');
}

const sleepBin = standaloneSleep();
function realRelease(version = 'a'): string {
  const dir = tempDir('botmux-traex-real-release-');
  if (!sleepBin.path) throw new Error('standalone sleep unavailable');
  copyFileSync(sleepBin.path, join(dir, 'traex'));
  chmodSync(join(dir, 'traex'), 0o755);
  writeFileSync(join(dir, 'traex-code-mode-host'), `helper-${version}`);
  writeFileSync(join(dir, 'trae-installation.json'), JSON.stringify({ version }));
  return dir;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}

let bunAvailableCache: boolean | undefined;
/** The registry race test spawns real child processes; the repo is bun-first,
 *  but skip rather than fail on a host without bun. */
function bunAvailable(): boolean {
  if (bunAvailableCache === undefined) {
    try {
      execFileSync('bun', ['--version'], { stdio: 'ignore' });
      bunAvailableCache = true;
    } catch {
      bunAvailableCache = false;
    }
  }
  return bunAvailableCache;
}

interface AcquireChildResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run one real child process that resolves the domain and acquires a slot. */
function runAcquireChild(home: string, occupantId: string, comboKey: string): Promise<AcquireChildResult> {
  const helper = fileURLToPath(new URL('./helpers/traex-registry-acquire-child.ts', import.meta.url));
  return new Promise(resolve => {
    const child = spawn('bun', [helper], {
      env: {
        ...process.env,
        TRAEX_TEST_HOME: home,
        TRAEX_TEST_OCCUPANT: occupantId,
        TRAEX_TEST_COMBO: comboKey,
        TRAEX_TEST_WORKER_PID: String(process.pid),
        TRAEX_TEST_DAEMON_PID: String(process.pid),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

beforeEach(() => {
  __testOnly_resetTraexSnapshotCache();
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      child.kill('SIGKILL');
    });
  }
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o755); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe('shared runtime gate launch eligibility', () => {
  it('keeps direct launches coordinated and excludes wrapperCli / forge-traex', () => {
    expect(traexLaunchUsesSharedRuntimeGate({})).toBe(true);
    expect(traexLaunchUsesSharedRuntimeGate({ cliLaunchMode: 'direct' })).toBe(true);
    expect(traexLaunchUsesSharedRuntimeGate({ wrapperCli: 'gateway traex' })).toBe(false);
    expect(traexLaunchUsesSharedRuntimeGate({ cliLaunchMode: 'forge-traex' })).toBe(false);
  });

  it.each(['#!/bin/sh\nexec ./real-cli "$@"\n', '#!/usr/bin/env node\nrequire("./launch.cjs")\n'])(
    'does not snapshot a script launcher as if its bytes identified the native runtime',
    script => {
      const dir = tempDir('botmux-traex-script-entry-');
      const entry = join(dir, 'custom traex');
      const alias = join(dir, 'traex');
      writeFileSync(entry, script, { mode: 0o755 });
      symlinkSync(entry, alias);
      expect(traexLaunchUsesSharedRuntimeGate({}, entry)).toBe(false);
      expect(traexLaunchUsesSharedRuntimeGate({ cliLaunchMode: 'direct' }, alias)).toBe(false);
    },
  );

  it('keeps native, missing, directory and incomplete entries behind the gate', () => {
    const dir = tempDir('botmux-traex-native-entry-');
    const entry = join(dir, 'traex');
    for (const content of [Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from('\x7fELF'), Buffer.from('#'), Buffer.alloc(0)]) {
      writeFileSync(entry, content);
      expect(traexLaunchUsesSharedRuntimeGate({}, entry)).toBe(true);
    }
    expect(traexLaunchUsesSharedRuntimeGate({}, join(dir, 'missing'))).toBe(true);
    expect(traexLaunchUsesSharedRuntimeGate({}, dir)).toBe(true);
    // Eligibility is re-evaluated; a previous script verdict is not cached
    // after the configured entry has changed to a native executable.
    writeFileSync(entry, '#!/bin/sh\n');
    expect(traexLaunchUsesSharedRuntimeGate({}, entry)).toBe(false);
    writeFileSync(entry, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
    expect(traexLaunchUsesSharedRuntimeGate({}, entry)).toBe(true);
  });

  it('rejects a native replacement at the final opaque-launch boundary', () => {
    const dir = tempDir('botmux-traex-final-entry-');
    const entry = join(dir, 'traex');
    writeFileSync(entry, '#!/bin/sh\nexec ./real-cli "$@"\n');
    expect(() => assertTraexOpaqueLaunchEntry(entry)).not.toThrow();
    writeFileSync(entry, Buffer.from('\x7fELF'));
    expect(() => assertTraexOpaqueLaunchEntry(entry)).toThrow(/launch-entry-changed/);
    writeFileSync(entry, '#!/bin/sh\n');
    const alias = join(dir, 'alias');
    symlinkSync(entry, alias);
    expect(() => assertTraexOpaqueLaunchEntry(alias)).not.toThrow();
    unlinkSync(alias);
    writeFileSync(alias, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
    expect(() => assertTraexOpaqueLaunchEntry(alias)).toThrow(/launch-entry-changed/);
  });

  it('refuses the stale native attempt when its entry becomes a script during the wait', async () => {
    const home = traeHome();
    const dir = release('candidate');
    const entry = join(dir, 'traex');
    const snapshotsRoot = tempDir('botmux-traex-changing-entry-');
    const resolution = resolveTraexRuntimeDomain(home);
    expect(resolution.kind).toBe('ready');
    if (resolution.kind !== 'ready') return;
    expect((await acquireTraexRuntimeStart(resolution.domain, {
      occupantId: 'incompatible-old', comboKey: 'old-native', workerPid: process.pid, daemonPid: process.ppid,
    })).decision).toBe('start');
    let waits = 0;
    const result = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, entryPath: entry,
      workerPid: process.pid, daemonPid: process.ppid, snapshotsRoot, waitMs: 1_000, pollMs: 50,
      onBlocked: () => {
        waits++;
        writeFileSync(entry, '#!/bin/sh\nexec ./relative-cli "$@"\n');
      },
    });
    expect(waits).toBe(1);
    expect(result).toMatchObject({ kind: 'error', reason: 'launch-entry-changed' });
    expect(readTraexRuntimeOccupants(resolution.domain)?.map(o => o.occupantId)).toEqual(['incompatible-old']);
    // The next launch can classify the new entry normally, at its original
    // location. This old native attempt must not mint a "script snapshot".
    expect(traexLaunchUsesSharedRuntimeGate({}, entry)).toBe(false);
    const snapshots = readdirSync(snapshotsRoot).filter(name => /^[a-f0-9]{64}$/.test(name));
    expect(snapshots.every(name => !readFileSync(join(snapshotsRoot, name, 'traex'), 'utf8').startsWith('#!'))).toBe(true);
  });

  it('does not grant native occupancy if source recapture produced a script snapshot', async () => {
    const home = traeHome();
    const dir = release('native-before-copy');
    let changed = false;
    const result = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, workerPid: process.pid, daemonPid: process.ppid,
      snapshotsRoot: tempDir('botmux-traex-recapture-'),
      __testOnly_onCaptured: () => {
        if (changed) return;
        changed = true;
        writeFileSync(join(dir, 'traex'), '#!/bin/sh\nexec ./relative-cli "$@"\n');
      },
    });
    expect(changed).toBe(true);
    expect(result).toMatchObject({ kind: 'error', reason: 'launch-entry-changed' });
    const domain = resolveTraexRuntimeDomain(home);
    expect(domain.kind).toBe('ready');
    if (domain.kind === 'ready') expect(readTraexRuntimeOccupants(domain.domain)).toEqual([]);
  });
});

describe('resolveTraexRuntimeDomain', () => {
  it('creates the skills root and returns a stable key before .system exists', () => {
    const home = traeHome();
    const first = resolveTraexRuntimeDomain(home);
    expect(first.kind).toBe('ready');
    if (first.kind !== 'ready') return;
    // Simulate TRAE creating its cache after the key was first observed.
    mkdirSync(join(home, 'skills', '.system'), { recursive: true });
    writeFileSync(join(home, 'skills', '.system', 'marker'), 'b8aa9fda6f08d0ac');
    const second = resolveTraexRuntimeDomain(home);
    expect(second.kind).toBe('ready');
    if (second.kind !== 'ready') return;
    expect(second.domain.domainKey).toBe(first.domain.domainKey);
    expect(second.domain.coordinationRoot).toBe(join(realpathSync(home), TRAEX_RUNTIME_METADATA_DIR_NAME));
    expect(second.domain.lockPath).toBe(join(second.domain.coordinationRoot, `${second.domain.domainKey}.lock`));
    expect(second.domain.registryPath).toBe(join(second.domain.coordinationRoot, `${second.domain.domainKey}.json`));
    // Metadata must not be (re)created inside the watched skills tree.
    expect(existsSync(join(second.domain.skillsDir, TRAEX_RUNTIME_LOCK_NAME))).toBe(false);
    expect(existsSync(join(second.domain.skillsDir, TRAEX_RUNTIME_REGISTRY_NAME))).toBe(false);
  });

  it('collapses two TRAE_HOMEs whose skills symlink to the same physical directory, even with different HOME', () => {
    const parent = tempDir('botmux-traex-shared-parent-');
    const physical = join(parent, 'skills');
    mkdirSync(physical, { recursive: true });
    const homeA = traeHome();
    const homeB = traeHome();
    symlinkSync(physical, join(homeA, 'skills'));
    symlinkSync(physical, join(homeB, 'skills'));
    const previousHome = process.env.HOME;
    try {
      // The relocated root is derived from the physical skills parent, not
      // from homedir(); a different HOME must not split the domain.
      process.env.HOME = homeA;
      const a = resolveTraexRuntimeDomain(homeA);
      process.env.HOME = homeB;
      const b = resolveTraexRuntimeDomain(homeB);
      expect(a.kind).toBe('ready');
      expect(b.kind).toBe('ready');
      if (a.kind !== 'ready' || b.kind !== 'ready') return;
      expect(a.domain.domainKey).toBe(b.domain.domainKey);
      expect(a.domain.coordinationRoot).toBe(join(realpathSync(parent), TRAEX_RUNTIME_METADATA_DIR_NAME));
      expect(a.domain.lockPath).toBe(b.domain.lockPath);
      expect(a.domain.registryPath).toBe(b.domain.registryPath);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('keeps distinct physical skills dirs on distinct registry files under one shared root', () => {
    const parent = tempDir('botmux-traex-multi-parent-');
    const physicalA = join(parent, 'skills-a');
    const physicalB = join(parent, 'skills-b');
    mkdirSync(physicalA, { recursive: true });
    mkdirSync(physicalB, { recursive: true });
    const homeA = traeHome();
    const homeB = traeHome();
    symlinkSync(physicalA, join(homeA, 'skills'));
    symlinkSync(physicalB, join(homeB, 'skills'));
    const a = resolveTraexRuntimeDomain(homeA);
    const b = resolveTraexRuntimeDomain(homeB);
    expect(a.kind).toBe('ready');
    expect(b.kind).toBe('ready');
    if (a.kind !== 'ready' || b.kind !== 'ready') return;
    expect(a.domain.coordinationRoot).toBe(join(realpathSync(parent), TRAEX_RUNTIME_METADATA_DIR_NAME));
    expect(b.domain.coordinationRoot).toBe(a.domain.coordinationRoot);
    expect(a.domain.domainKey).not.toBe(b.domain.domainKey);
    expect(a.domain.registryPath).not.toBe(b.domain.registryPath);
    expect(a.domain.lockPath).not.toBe(b.domain.lockPath);
  });

  it.skipIf(rootIgnoresWritePermissionBits)('stays coordinated when skills is read-only but the metadata root is writable', () => {
    const home = traeHome();
    mkdirSync(join(home, 'skills'), { recursive: true });
    chmodSync(join(home, 'skills'), 0o555);
    try {
      const resolved = resolveTraexRuntimeDomain(home);
      expect(resolved.kind).toBe('ready');
    } finally {
      chmodSync(join(home, 'skills'), 0o755);
    }
  });

  it.skipIf(rootIgnoresWritePermissionBits)('fails closed when the coordination root is not writable', () => {
    const home = traeHome();
    mkdirSync(join(home, 'skills'), { recursive: true });
    const root = join(home, TRAEX_RUNTIME_METADATA_DIR_NAME);
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o555);
    try {
      const resolved = resolveTraexRuntimeDomain(home);
      expect(resolved.kind).toBe('uncoordinated');
      if (resolved.kind === 'uncoordinated') expect(resolved.reason).toBe('registry-root-unavailable');
    } finally {
      chmodSync(root, 0o755);
    }
  });

  it('rejects a symlinked coordination root', () => {
    const home = traeHome();
    const first = resolveTraexRuntimeDomain(home);
    expect(first.kind).toBe('ready');
    if (first.kind !== 'ready') return;
    const root = first.domain.coordinationRoot;
    const target = tempDir('botmux-traex-symlink-target-');
    rmSync(root, { recursive: true, force: true });
    symlinkSync(target, root);
    const resolved = resolveTraexRuntimeDomain(home);
    expect(resolved.kind).toBe('uncoordinated');
    if (resolved.kind === 'uncoordinated') {
      expect(resolved.reason).toBe('identity-unprovable');
      expect(resolved.detail).toContain('symlink');
    }
  });

  it.skipIf(rootIgnoresWritePermissionBits)('rejects a world-writable coordination root', () => {
    const home = traeHome();
    const first = resolveTraexRuntimeDomain(home);
    expect(first.kind).toBe('ready');
    if (first.kind !== 'ready') return;
    chmodSync(first.domain.coordinationRoot, 0o777);
    try {
      const resolved = resolveTraexRuntimeDomain(home);
      expect(resolved.kind).toBe('uncoordinated');
      if (resolved.kind === 'uncoordinated') {
        expect(resolved.reason).toBe('identity-unprovable');
        expect(resolved.detail).toContain('world-writable');
      }
    } finally {
      chmodSync(first.domain.coordinationRoot, 0o700);
    }
  });
});

describe('contentCompatible', () => {
  it('never treats an unknown content identity as compatible', () => {
    expect(contentCompatible('', '')).toBe(false);
    expect(contentCompatible('', 'abc')).toBe(false);
    expect(contentCompatible('abc', 'abc')).toBe(true);
    expect(contentCompatible('abc', 'def')).toBe(false);
  });
});

describe('cohort snapshot loading trust boundary', () => {
  it('loads a real verified snapshot from its direct content-keyed child', async () => {
    const snapshotsRoot = tempDir('botmux-traex-snapshot-root-');
    const snapshot = await materializeTraexSnapshot({ releaseDir: release('cohort'), snapshotsRoot });
    const loaded = await loadVerifiedTraexSnapshot({
      snapshotDir: snapshot.dir, expectedComboKey: snapshot.comboKey, snapshotsRoot,
    });
    expect(loaded?.traexPath).toBe(snapshot.traexPath);
    expect(loaded?.comboKey).toBe(snapshot.comboKey);
  });

  it.each(['direct-path', 'symlink', 'parent-traversal'] as const)(
    'rejects a fully valid snapshot outside the trusted root via %s',
    async mode => {
      const outsideRoot = tempDir('botmux-traex-outside-root-');
      const trustedRoot = tempDir('botmux-traex-trusted-root-');
      const snapshot = await materializeTraexSnapshot({ releaseDir: release('outside'), snapshotsRoot: outsideRoot });
      if (mode === 'symlink') symlinkSync(snapshot.dir, join(trustedRoot, 'snapshot-link'), 'dir');
      const snapshotDir = mode === 'direct-path'
        ? snapshot.dir
        : mode === 'symlink'
          ? join(trustedRoot, 'snapshot-link')
          : join(trustedRoot, '..', basename(outsideRoot), basename(snapshot.dir));
      // Every content proof is valid. ONLY the root/direct-child boundary can
      // reject this candidate, so removing that guard makes this test fail.
      expect(await loadVerifiedTraexSnapshot({
        snapshotDir, expectedComboKey: snapshot.comboKey, snapshotsRoot: trustedRoot,
      })).toBeUndefined();
    },
  );

  it('rejects a valid snapshot whose real directory basename does not match its content key', async () => {
    const snapshotsRoot = tempDir('botmux-traex-snapshot-root-');
    const snapshot = await materializeTraexSnapshot({ releaseDir: release('mislabeled'), snapshotsRoot });
    const mislabeled = join(snapshotsRoot, 'not-the-content-key');
    renameSync(snapshot.dir, mislabeled);
    expect(await loadVerifiedTraexSnapshot({
      snapshotDir: mislabeled, expectedComboKey: snapshot.comboKey, snapshotsRoot,
    })).toBeUndefined();
  });

  it('rejects completion, manifest and same-size byte tampering', async () => {
    for (const mutation of ['complete', 'manifest', 'bytes'] as const) {
      const snapshotsRoot = tempDir('botmux-traex-snapshot-root-');
      const snapshot = await materializeTraexSnapshot({ releaseDir: release(`tamper-${mutation}`), snapshotsRoot });
      if (mutation === 'complete') writeFileSync(join(snapshot.dir, '.complete'), 'wrong');
      if (mutation === 'manifest') {
        const manifestPath = join(snapshot.dir, 'manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifest.comboKey = '0'.repeat(64);
        writeFileSync(manifestPath, JSON.stringify(manifest));
      }
      if (mutation === 'bytes') {
        const executable = join(snapshot.dir, 'traex');
        const original = readFileSync(executable);
        // Same inode and size: only the final SHA-256 proof can catch this.
        writeFileSync(executable, 'x'.repeat(original.length));
      }
      expect(await loadVerifiedTraexSnapshot({
        snapshotDir: snapshot.dir, expectedComboKey: snapshot.comboKey, snapshotsRoot,
      })).toBeUndefined();
    }
  });
});

describe('traex runtime registry', () => {
  function domainFor(home: string) {
    const resolved = resolveTraexRuntimeDomain(home);
    if (resolved.kind !== 'ready') throw new Error('domain not ready');
    return resolved.domain;
  }

  it('allows same-content runtimes to overlap and blocks different content', async () => {
    const domain = domainFor(traeHome());
    const sameA = await acquireTraexRuntimeStart(domain, {
      occupantId: 'a', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    const sameB = await acquireTraexRuntimeStart(domain, {
      occupantId: 'b', comboKey: 'content-a', workerPid: process.ppid, daemonPid: process.ppid,
    });
    expect(sameA.decision).toBe('start');
    expect(sameB.decision).toBe('start');

    const other = await acquireTraexRuntimeStart(domain, {
      occupantId: 'c', comboKey: 'content-b', workerPid: 999_999, daemonPid: 999_999,
    });
    expect(other.decision).toBe('blocked');
    if (other.decision === 'blocked') {
      expect(other.blockers.map((blocker) => blocker.occupantId).sort()).toEqual(['a', 'b']);
    }
    expect(readTraexRuntimeOccupants(domain)?.map((occupant) => occupant.occupantId).sort())
      .toEqual(['a', 'b']);
  });

  it('returns domain-empty after the followed occupant disappears, clears both registries, then retries current content', async () => {
    const domain = domainFor(traeHome());
    const seeded = await acquireTraexRuntimeStart(domain, {
      occupantId: 'dead-follow-target', comboKey: 'content-old', cliPid: 2_000_000_000,
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(seeded.decision).toBe('start');

    const follow = await acquireTraexRuntimeStart(domain, {
      occupantId: 'cohort-follower', comboKey: 'content-old', requireExistingOccupants: true,
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(follow.decision).toBe('domain-empty');
    if (follow.decision === 'domain-empty') expect(follow.pruned).toContain('dead-follow-target');
    // The stale legacy mirror must be cleared in the same critical section;
    // otherwise the next attempt would seed the dead target back into the domain.
    expect(readTraexRuntimeOccupants(domain)).toEqual([]);
    // An empty legacy mirror is represented by unlinking the file (see
    // writeLegacyMirror); either that or an explicit empty array must prevent
    // the next acquire from re-seeding the dead target.
    expect(existsSync(domain.legacyRegistryPath)
      ? JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8')).occupants
      : []).toEqual([]);

    const current = await acquireTraexRuntimeStart(domain, {
      occupantId: 'current-content', comboKey: 'content-current',
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(current.decision).toBe('start');
    expect(readTraexRuntimeOccupants(domain)?.map(occupant => occupant.comboKey)).toEqual(['content-current']);
  });

  it('seeds the relocated registry and keeps a legacy live CLI visible in both generations', async () => {
    const domain = domainFor(traeHome());
    writeFileSync(domain.legacyRegistryPath, JSON.stringify({
      version: 1,
      occupants: [{
        occupantId: 'legacy-a',
        comboKey: 'content-a',
        phase: 'running',
        // Old worker gone; its CLI is still alive — the real-world cleanup case.
        workerPid: 2_000_000_000,
        daemonPid: 2_000_000_000,
        cliPid: process.pid,
        createdAt: Date.now(),
        heartbeatAt: Date.now(),
        leaseUntil: Date.now() + 60_000,
      }],
    }));

    // Different content: the seeded legacy occupant must block this start,
    // proving the seed happened before readRegistry in the same critical section.
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new', comboKey: 'content-b', workerPid: process.ppid, daemonPid: process.ppid,
    });
    expect(decision.decision).toBe('blocked');
    if (decision.decision === 'blocked') {
      expect(decision.blockers.map((blocker) => blocker.occupantId)).toContain('legacy-a');
    }
    expect(existsSync(domain.registryPath)).toBe(true);
    expect(readTraexRuntimeOccupants(domain)?.map((occupant) => occupant.occupantId)).toEqual(['legacy-a']);
    // The live CLI remains visible to both protocol generations.
    expect(existsSync(domain.legacyRegistryPath)).toBe(true);
    expect(existsSync(domain.legacyLockPath)).toBe(true);
  });

  it('keeps and enforces a live legacy occupant written in an old critical section', async () => {
    const domain = domainFor(traeHome());
    // Create the relocated registry first: this exercises the merge path,
    // not only the initial raw-seed path.
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    const oldWrite = await withExclusiveFileLock(domain.legacyLockPath, 1_000, () => {
      writeFileSync(domain.legacyRegistryPath, JSON.stringify({
        version: 1,
        occupants: [{
          occupantId: 'legacy-live',
          comboKey: 'content-b',
          phase: 'running',
          workerPid: process.pid,
          daemonPid: process.pid,
          // The old worker still coordinates even after its CLI is gone.
          cliPid: 2_000_000_000,
          createdAt: Date.now(),
          heartbeatAt: Date.now(),
          leaseUntil: Date.now() + 60_000,
        }],
      }));
    });
    expect(oldWrite.acquired).toBe(true);

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated-2', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('blocked');
    if (decision.decision === 'blocked') {
      expect(decision.blockers.map(blocker => blocker.occupantId)).toContain('legacy-live');
    }
    expect(readTraexRuntimeOccupants(domain)?.map(occupant => occupant.occupantId)).toContain('legacy-live');
    expect(existsSync(domain.legacyRegistryPath)).toBe(true);
    expect(existsSync(domain.legacyLockPath)).toBe(true);
  });

  it('keeps a live CLI blocker after its legacy worker is provably dead', async () => {
    const domain = domainFor(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    writeFileSync(domain.legacyRegistryPath, JSON.stringify({
      version: 1,
      occupants: [{
        occupantId: 'legacy-dead',
        comboKey: 'content-b',
        phase: 'running',
        workerPid: 2_000_000_000,
        daemonPid: 2_000_000_000,
        // Worker death retires old coordination; the live CLI must remain a blocker.
        cliPid: process.pid,
        createdAt: Date.now(),
        heartbeatAt: Date.now(),
        leaseUntil: Date.now() + 60_000,
      }],
    }));
    writeFileSync(domain.legacyLockPath, '');

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated-2', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('blocked');
    if (decision.decision === 'blocked') {
      expect(decision.blockers.map(blocker => blocker.occupantId)).toContain('legacy-dead');
    }
    expect(readTraexRuntimeOccupants(domain)?.map(occupant => occupant.occupantId)).toContain('legacy-dead');
    expect(existsSync(domain.legacyRegistryPath)).toBe(true);
    expect(existsSync(domain.legacyLockPath)).toBe(true);
  });

  it('does not bypass or unlink a legacy lock held before old-worker registration', async () => {
    const domain = domainFor(traeHome());
    writeFileSync(domain.legacyRegistryPath, JSON.stringify({ version: 1, occupants: [] }));
    let markOldEntered!: () => void;
    const oldEntered = new Promise<void>(resolve => { markOldEntered = resolve; });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    const oldHolder = withExclusiveFileLockAsync(domain.legacyLockPath, 1_000, async () => {
      markOldEntered();
      await oldGate;
    });
    await oldEntered;
    try {
      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'new-worker', comboKey: 'new-content', workerPid: process.pid, daemonPid: process.pid,
      });
      expect(decision).toMatchObject({ decision: 'error', reason: 'lock-timeout' });
      expect(existsSync(domain.legacyLockPath)).toBe(true);
      expect(JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8'))).toEqual({ version: 1, occupants: [] });
      const secondOldHolder = await withExclusiveFileLock(domain.legacyLockPath, 100, () => 'entered');
      expect(secondOldHolder.acquired).toBe(false);
      if (!secondOldHolder.acquired) expect(secondOldHolder.reason).toBe('timeout');
    } finally {
      releaseOld();
      await oldHolder;
    }
    expect(existsSync(domain.legacyLockPath)).toBe(true);
  }, 15_000);

  it('publishes a legacy-v1 blocker for a new occupant and removes it on release', async () => {
    const domain = domainFor(traeHome());
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new-worker', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('start');

    // The legacy JSON is a cross-version wire contract, not a snapshot of the
    // relocated registry: old workers must see a valid unknown-content blocker.
    const oldRead = await withExclusiveFileLock(domain.legacyLockPath, 1_000, () => {
      const legacy = JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8')) as {
        version: number;
        occupants: Array<{
          occupantId: string; comboKey: string; phase: string;
          workerPid: number; occupancyOnly?: boolean; cliPid?: number;
        }>;
      };
      expect(legacy.version).toBe(1);
      const mirror = legacy.occupants.find(occupant => occupant.occupantId !== 'new-worker');
      expect(mirror).toMatchObject({
        comboKey: '', phase: 'running', workerPid: process.pid, occupancyOnly: true,
      });
      expect(mirror?.cliPid).toBeUndefined();
      expect(legacy.occupants.every(occupant => contentCompatible(occupant.comboKey, 'content-old'))).toBe(false);
      expect(legacy.occupants.every(occupant => contentCompatible(occupant.comboKey, 'content-new'))).toBe(false);
    });
    expect(oldRead.acquired).toBe(true);

    expect(await abandonTraexRuntime(domain, 'new-worker')).toBe(true);
    expect(existsSync(domain.legacyRegistryPath)).toBe(false);
    expect(existsSync(domain.legacyLockPath)).toBe(true);
  });

  it('does not grant a start when the legacy mirror write fails', async () => {
    const domain = domainFor(traeHome());
    const actualWrite = atomicWrite.atomicWriteFileSync;
    const mirrorFailure = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (path === domain.legacyRegistryPath) throw new Error('injected legacy mirror failure');
      return actualWrite(path, data, options);
    });
    let decision: Awaited<ReturnType<typeof acquireTraexRuntimeStart>>;
    try {
      decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'new-worker', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
      });
    } finally {
      mirrorFailure.mockRestore();
    }
    expect(decision).toMatchObject({ decision: 'error', reason: 'registry-unreadable' });
    expect(existsSync(domain.legacyRegistryPath)).toBe(false);
    expect(readTraexRuntimeOccupants(domain)).toEqual([]);
    expect(await abandonTraexRuntime(domain, 'new-worker')).toBe(true);
  });

  it('holds the legacy flock until an already-live adoption has a legacy blocker', async () => {
    const domain = domainFor(traeHome());
    const actualWrite = atomicWrite.atomicWriteFileSync;
    let markMirrorAttempt!: () => void;
    const mirrorAttempt = new Promise<void>(resolve => { markMirrorAttempt = resolve; });
    const mirrorFailure = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (path === domain.legacyRegistryPath) {
        markMirrorAttempt();
        throw new Error('injected legacy mirror failure');
      }
      return actualWrite(path, data, options);
    });
    const cliStart = readProcessStartIdentity(process.pid);
    const request = {
      occupantId: 'adopted-live', comboKey: '', force: true, occupancyOnly: true,
      workerPid: process.pid, daemonPid: process.pid, cliPid: process.pid,
      ...(cliStart ? { cliStart } : {}),
    } as const;
    const pending = acquireTraexRuntimeStart(domain, request);
    let decision: Awaited<ReturnType<typeof acquireTraexRuntimeStart>>;
    let oldLock: Awaited<ReturnType<typeof withExclusiveFileLock>> | undefined;
    try {
      const first = await Promise.race([
        mirrorAttempt.then(() => ({ kind: 'attempted' } as const)),
        pending.then(result => ({ kind: 'completed' as const, result })),
      ]);
      expect(first.kind).toBe('attempted');
      expect(readTraexRuntimeOccupants(domain)).toEqual([]);
      expect(existsSync(domain.legacyRegistryPath)).toBe(false);
      oldLock = await withExclusiveFileLock(domain.legacyLockPath, 100, () => 'entered');
    } finally {
      mirrorFailure.mockRestore();
      decision = await pending;
    }
    expect(oldLock?.acquired).toBe(false);
    if (oldLock && !oldLock.acquired) expect(oldLock.reason).toBe('timeout');
    expect(decision.decision).toBe('start');
    const legacy = JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8')) as {
      occupants: Array<{ occupantId: string; comboKey: string }>;
    };
    expect(legacy.occupants.some(occupant => occupant.comboKey === '')).toBe(true);
    expect(await abandonTraexRuntime(domain, 'adopted-live')).toBe(true);
  });


  it.skipIf(!sleepBin.path)('releases an adoption mirror wait after the CLI is provably gone', async () => {
    const domain = domainFor(traeHome());
    const cli = spawn(sleepBin.path!, ['30'], { stdio: 'ignore' });
    children.push(cli);
    if (!cli.pid) throw new Error('sleep did not start');
    const cliStart = readProcessStartIdentity(cli.pid);
    const actualWrite = atomicWrite.atomicWriteFileSync;
    let markMirrorAttempt!: () => void;
    const mirrorAttempt = new Promise<void>(resolve => { markMirrorAttempt = resolve; });
    const mirrorFailure = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      if (path === domain.legacyRegistryPath) {
        markMirrorAttempt();
        throw new Error('injected persistent legacy mirror failure');
      }
      return actualWrite(path, data, options);
    });
    const pending = acquireTraexRuntimeStart(domain, {
      occupantId: 'adopted-live', comboKey: '', force: true, occupancyOnly: true,
      workerPid: process.pid, daemonPid: process.pid, cliPid: cli.pid,
      ...(cliStart ? { cliStart } : {}),
    });
    let decision: Awaited<ReturnType<typeof acquireTraexRuntimeStart>>;
    try {
      await mirrorAttempt;
      cli.kill('SIGKILL');
      await once(cli, 'exit');
      decision = await pending;
    } finally {
      mirrorFailure.mockRestore();
      if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
    }
    expect(decision).toMatchObject({ decision: 'error', reason: 'registry-unreadable' });
    expect(readTraexRuntimeOccupants(domain)).toEqual([]);
    const oldLock = await withExclusiveFileLock(domain.legacyLockPath, 1_000, () => 'entered');
    expect(oldLock.acquired).toBe(true);
  });

  it('recovers a surviving legacy mirror as UNKNOWN when the relocated registry is missing', async () => {
    const domain = domainFor(traeHome());
    expect((await acquireTraexRuntimeStart(domain, {
      occupantId: 'new-worker', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    })).decision).toBe('start');
    rmSync(domain.registryPath);

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'next-worker', comboKey: 'content-other', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('blocked');
    if (decision.decision === 'blocked') {
      expect(decision.blockers.map(blocker => blocker.occupantId)).toContain('new-worker');
    }
    expect(readTraexRuntimeOccupants(domain)?.find(occupant => occupant.occupantId === 'new-worker'))
      .toMatchObject({ comboKey: '', occupancyOnly: true });
    expect(existsSync(domain.legacyRegistryPath)).toBe(true);
    expect(await abandonTraexRuntime(domain, 'new-worker')).toBe(true);
    expect(existsSync(domain.legacyRegistryPath)).toBe(false);
  });

  it('fails closed on a corrupt legacy registry even after relocation', async () => {
    const domain = domainFor(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    writeFileSync(domain.legacyRegistryPath, '{broken');
    writeFileSync(domain.legacyLockPath, '');

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated-2', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision).toMatchObject({ decision: 'error', reason: 'registry-corrupt' });
    expect(existsSync(domain.legacyRegistryPath)).toBe(true);
    expect(existsSync(domain.legacyLockPath)).toBe(true);
  });

  it.skipIf(rootIgnoresWritePermissionBits)('keeps an unreadable legacy registry instead of guessing', async () => {
    const domain = domainFor(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'relocated', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    writeFileSync(domain.legacyRegistryPath, JSON.stringify({ version: 1, occupants: [] }));
    chmodSync(domain.legacyRegistryPath, 0o000);
    writeFileSync(domain.legacyLockPath, '');
    try {
      const decision = await acquireTraexRuntimeStart(domain, {
        occupantId: 'relocated-2', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
      });
      expect(decision).toMatchObject({ decision: 'error', reason: 'registry-unreadable' });
      expect(existsSync(domain.legacyRegistryPath)).toBe(true);
      expect(existsSync(domain.legacyLockPath)).toBe(true);
    } finally {
      chmodSync(domain.legacyRegistryPath, 0o600);
    }
  });

  it.each([
    { kind: 'malformed JSON', raw: '{broken' },
    { kind: 'invalid registry shape', raw: JSON.stringify({ version: 1 }) },
  ])('fails closed and preserves a legacy registry with $kind', async ({ raw }) => {
    const domain = domainFor(traeHome());
    writeFileSync(domain.legacyRegistryPath, raw);

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new', comboKey: 'content-b', workerPid: process.ppid, daemonPid: process.ppid,
    });

    expect(decision).toMatchObject({ decision: 'error', reason: 'registry-corrupt' });
    expect(existsSync(domain.registryPath)).toBe(false);
    expect(readFileSync(domain.legacyRegistryPath, 'utf8')).toBe(raw);
  });

  it('fails closed and preserves an unreadable legacy registry', async () => {
    const domain = domainFor(traeHome());
    // readFileSync(directory) fails with EISDIR even for privileged test runs.
    mkdirSync(domain.legacyRegistryPath);

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new', comboKey: 'content-b', workerPid: process.ppid, daemonPid: process.ppid,
    });

    expect(decision).toMatchObject({ decision: 'error', reason: 'registry-unreadable' });
    expect(existsSync(domain.registryPath)).toBe(false);
    expect(statSync(domain.legacyRegistryPath).isDirectory()).toBe(true);
  });

  it('fails closed when legacy copying fails, then retries without losing occupants', async () => {
    const domain = domainFor(traeHome());
    const raw = JSON.stringify({
      version: 1,
      occupants: [{
        occupantId: 'legacy-a',
        comboKey: 'content-a',
        phase: 'running',
        // Old worker gone; its CLI is still alive — the real-world cleanup case.
        workerPid: 2_000_000_000,
        daemonPid: 2_000_000_000,
        cliPid: process.pid,
        createdAt: Date.now(),
        heartbeatAt: Date.now(),
        leaseUntil: Date.now() + 60_000,
      }],
    });
    writeFileSync(domain.legacyRegistryPath, raw);
    const copyFailure = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('injected legacy copy failure'), { code: 'EFBIG' });
    });
    try {
      const failed = await acquireTraexRuntimeStart(domain, {
        occupantId: 'new', comboKey: 'content-b', workerPid: process.ppid, daemonPid: process.ppid,
      });
      expect(failed).toMatchObject({ decision: 'error', reason: 'registry-unreadable' });
      expect(existsSync(domain.registryPath)).toBe(false);
      expect(readFileSync(domain.legacyRegistryPath, 'utf8')).toBe(raw);
    } finally {
      copyFailure.mockRestore();
    }

    // Once the transient fault is gone, the same acquisition must seed first:
    // different content remains blocked by the live legacy occupant.
    const blocked = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new', comboKey: 'content-b', workerPid: process.ppid, daemonPid: process.ppid,
    });
    expect(blocked.decision).toBe('blocked');
    if (blocked.decision === 'blocked') {
      expect(blocked.blockers.map(blocker => blocker.occupantId)).toEqual(['legacy-a']);
    }
    expect(existsSync(domain.legacyRegistryPath)).toBe(true);
    expect(readTraexRuntimeOccupants(domain)?.map(occupant => occupant.occupantId)).toEqual(['legacy-a']);

    // Compatible content may then start, without replacing the migrated row.
    const started = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new', comboKey: 'content-a', workerPid: process.ppid, daemonPid: process.ppid,
    });
    expect(started.decision).toBe('start');
    expect(readTraexRuntimeOccupants(domain)?.map(occupant => occupant.occupantId).sort())
      .toEqual(['legacy-a', 'new']);
  });

  it.skipIf(!bunAvailable())(
    'does not clobber concurrent registrations while seeding the legacy registry',
    async () => {
      const home = traeHome();
      const domain = domainFor(home);
      const childrenCount = 6;
      writeFileSync(domain.legacyRegistryPath, JSON.stringify({
        version: 1,
        occupants: [{
          occupantId: 'legacy-seed',
          comboKey: 'shared-content',
          phase: 'running',
          // Old worker gone; its CLI is still alive, so the occupant stays.
          workerPid: 2_000_000_000,
          daemonPid: 2_000_000_000,
          cliPid: process.pid,
          createdAt: Date.now(),
          heartbeatAt: Date.now(),
          leaseUntil: Date.now() + 60_000,
        }],
      }));

      // Every child shares the legacy content, so each is allowed to register.
      // If a seeder copied the legacy file AFTER another child registered, that
      // child's occupant would disappear; the final registry must contain all.
      const results = await Promise.all(Array.from({ length: childrenCount }, (_, index) => (
        runAcquireChild(home, `child-${index}`, 'shared-content')
      )));
      for (const result of results) {
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain('"decision":"start"');
      }
      const ids = (readTraexRuntimeOccupants(domain) ?? []).map((occupant) => occupant.occupantId).sort();
      expect(ids).toEqual([
        'child-0', 'child-1', 'child-2', 'child-3', 'child-4', 'child-5', 'legacy-seed',
      ]);
      expect(existsSync(domain.legacyRegistryPath)).toBe(true);
      expect(existsSync(domain.legacyLockPath)).toBe(true);
    },
    60_000,
  );

  it('blocks a proven content request while an unknown occupant holds the domain', async () => {
    const domain = domainFor(traeHome());
    // A distinct owner: the same worker superseding its own pre-exec record is
    // a legitimate restart, so the fixture must not reuse this process's pid.
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'unknown', comboKey: '', workerPid: process.ppid, daemonPid: process.ppid,
    });
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('blocked');
  });

  it('prunes only provably dead occupants', async () => {
    const domain = domainFor(traeHome());
    const deadPid = 2_000_000_000;
    const dead = await acquireTraexRuntimeStart(domain, {
      occupantId: 'dead', comboKey: 'content-old', workerPid: deadPid, daemonPid: deadPid,
      now: Date.now() - 120_000,
    });
    expect(dead.decision).toBe('start');
    // Attach a CLI pid the kernel proves gone; without it a `starting` record
    // may still hide a spawned CLI and must keep occupying the domain.
    await markTraexRuntimeRunning(domain, 'dead', { cliPid: deadPid });
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('start');
    expect(readTraexRuntimeOccupants(domain)?.map((occupant) => occupant.occupantId))
      .toEqual(['live']);
  });

  it('keeps a starting record whose CLI was never recorded', async () => {
    const domain = domainFor(traeHome());
    const deadPid = 2_000_000_000;
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'starting-crash', comboKey: 'content-old', workerPid: deadPid, daemonPid: deadPid,
      now: Date.now() - 120_000,
    });
    // The worker may have exec'd a CLI before dying without recording its pid;
    // that cannot be proven gone, so the domain stays occupied (fail closed).
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('blocked');
  });

  it('backfills an unproven record with the running content key and never replaces a proven one', async () => {
    const domain = domainFor(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'opaque', comboKey: '', force: true, occupancyOnly: true,
      workerPid: process.ppid, daemonPid: process.ppid,
    });
    await markTraexRuntimeRunning(domain, 'opaque', { cliPid: process.pid, comboKey: 'content-a', installSignature: 'signature-a' });
    expect(readTraexRuntimeOccupants(domain)?.find(o => o.occupantId === 'opaque'))
      .toMatchObject({ comboKey: 'content-a', installSignature: 'signature-a' });

    // A proven identity is authoritative: a later observation never rewrites it.
    const provenDomain = domainFor(traeHome());
    await acquireTraexRuntimeStart(provenDomain, {
      occupantId: 'proven', comboKey: 'content-b', workerPid: 2_000_000_000, daemonPid: 2_000_000_000,
    });
    await markTraexRuntimeRunning(provenDomain, 'proven', {
      cliPid: process.pid, comboKey: 'content-c', installSignature: 'signature-c',
    });
    const proven = readTraexRuntimeOccupants(provenDomain)?.find(o => o.occupantId === 'proven');
    expect(proven?.comboKey).toBe('content-b');
    expect(proven?.installSignature).toBeUndefined();
  });

  it('inherits the proven content key when the same live CLI is re-registered', async () => {
    const domain = domainFor(traeHome());
    const cliStart = readProcessStartIdentity(process.pid);
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'first', comboKey: 'content-a', installSignature: 'signature-a', force: true, occupancyOnly: true,
      cliPid: process.pid, ...(cliStart ? { cliStart } : {}),
      workerPid: process.ppid, daemonPid: process.ppid,
    });
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'second', comboKey: '', force: true, occupancyOnly: true,
      cliPid: process.pid, ...(cliStart ? { cliStart } : {}),
      workerPid: process.ppid, daemonPid: process.ppid,
    });
    expect(readTraexRuntimeOccupants(domain)?.find(o => o.occupantId === 'second'))
      .toMatchObject({ comboKey: 'content-a', installSignature: 'signature-a' });
  });

  it('restores the scheduler install signature from snapshot provenance after reattach', async () => {
    const home = traeHome();
    const dir = release('a');
    const snapshot = await materializeTraexSnapshot({
      releaseDir: dir,
      snapshotsRoot: tempDir('botmux-traex-snapshots-'),
    });
    const identity = await captureTraexRunningContentIdentity(resolveInstallIdentity(snapshot.traexPath)!);
    expect(identity?.installSignature).toBe(computeTraexInstallSignature(dir));
    const cliStart = readProcessStartIdentity(process.pid);
    const attached = await acquireTraexRuntimeOccupancy({
      traeHome: home,
      releaseDir: dir,
      existingRuntime: true,
      cliPid: process.pid,
      ...(cliStart ? { cliStart } : {}),
      workerPid: process.ppid,
      daemonPid: process.ppid,
    });
    expect(attached.kind).toBe('granted');
    if (attached.kind !== 'granted') return;

    // This is the worker's leaf-backfill contract: the content key and the
    // source signature come from the same verified snapshot manifest.
    await attached.lease.markRunning(process.pid, cliStart, identity);
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir }).state).toBe('compatible');
  });

  it('restores a non-snapshot legacy runtime with its verified install signature', async () => {
    const home = traeHome();
    const dir = release('legacy');
    const identity = await captureTraexRunningContentIdentity(resolveInstallIdentity(join(dir, 'traex'))!);
    expect(identity?.installSignature).toBe(computeTraexInstallSignature(dir));
    const cliStart = readProcessStartIdentity(process.pid);
    const attached = await acquireTraexRuntimeOccupancy({
      traeHome: home,
      releaseDir: dir,
      existingRuntime: true,
      cliPid: process.pid,
      ...(cliStart ? { cliStart } : {}),
      workerPid: process.ppid,
      daemonPid: process.ppid,
    });
    expect(attached.kind).toBe('granted');
    if (attached.kind !== 'granted') return;
    await attached.lease.markRunning(process.pid, cliStart, identity);
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir }).state).toBe('compatible');
  });

  it('keeps an unlinked and replaced running object unknown instead of hashing new bytes', async () => {
    const dir = release('old');
    const executable = join(dir, 'traex');
    const running = resolveInstallIdentity(executable)!;
    unlinkSync(executable);
    writeFileSync(executable, 'new-version');
    expect(await captureTraexRunningContentIdentity(running)).toBeUndefined();
  });

  it('lets a same-content start overlap an opaque runtime after its identity is backfilled', async () => {
    const domain = domainFor(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'opaque', comboKey: '', workerPid: process.ppid, daemonPid: process.ppid,
    });
    await markTraexRuntimeRunning(domain, 'opaque', { cliPid: process.pid, comboKey: 'content-a' });
    const same = await acquireTraexRuntimeStart(domain, {
      occupantId: 'same', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(same.decision).toBe('start');
    const other = await acquireTraexRuntimeStart(domain, {
      occupantId: 'other', comboKey: 'content-b', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(other.decision).toBe('blocked');
  });

  it('releases a starting orphan after the grace only when the snapshot scan is definitely empty', async () => {
    const domain = domainFor(traeHome());
    const deadPid = 2_000_000_000;
    const snapshotDir = release('orphan');
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'orphan', comboKey: 'content-old', snapshotDir,
      workerPid: deadPid, daemonPid: deadPid, now: Date.now() - 11 * 60_000,
    });
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('start');
    expect(readTraexRuntimeOccupants(domain)?.map(o => o.occupantId)).toEqual(['live']);
  });

  it('keeps a starting orphan inside the grace even when nothing runs from it', async () => {
    const domain = domainFor(traeHome());
    const deadPid = 2_000_000_000;
    const snapshotDir = release('orphan');
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'orphan', comboKey: 'content-old', snapshotDir,
      workerPid: deadPid, daemonPid: deadPid, now: Date.now() - 60_000,
    });
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('blocked');
  });

  it('releases an occupancy-only orphan after its longer grace and keeps a live adopted CLI', async () => {
    const orphanDomain = domainFor(traeHome());
    const deadPid = 2_000_000_000;
    const orphanRelease = release('occupancy-orphan');
    await acquireTraexRuntimeStart(orphanDomain, {
      occupantId: 'occ-orphan', comboKey: '', force: true, occupancyOnly: true, traexPath: orphanRelease,
      workerPid: deadPid, daemonPid: deadPid, now: Date.now() - 31 * 60_000,
    });
    const freed = await acquireTraexRuntimeStart(orphanDomain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(freed.decision).toBe('start');
    expect(readTraexRuntimeOccupants(orphanDomain)?.map(o => o.occupantId)).toEqual(['live']);

    const adoptedDomain = domainFor(traeHome());
    const adoptedRelease = tempDir('botmux-traex-occ-');
    await acquireTraexRuntimeStart(adoptedDomain, {
      occupantId: 'adopted', comboKey: 'content-a', force: true, occupancyOnly: true, traexPath: adoptedRelease,
      cliPid: process.pid, workerPid: deadPid, daemonPid: deadPid, now: Date.now() - 31 * 60_000,
    });
    const same = await acquireTraexRuntimeStart(adoptedDomain, {
      occupantId: 'same', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(same.decision).toBe('start');
    expect(readTraexRuntimeOccupants(adoptedDomain)?.map(o => o.occupantId)).toContain('adopted');
  });

  it('releases an opaque new-exec orphan after the release-dir grace and keeps it inside it', async () => {
    const expiredDomain = domainFor(traeHome());
    const deadPid = 2_000_000_000;
    const expiredRelease = release('expired-opaque');
    // Low-level unknown new exec: no snapshot and no content key. Production
    // wrapper/forge launches no longer register such records, but the bounded
    // registry cleanup remains defensive for any record written this way.
    await acquireTraexRuntimeStart(expiredDomain, {
      occupantId: 'opaque-orphan', comboKey: '', traexPath: expiredRelease,
      workerPid: deadPid, daemonPid: deadPid, now: Date.now() - 31 * 60_000,
    });
    const freed = await acquireTraexRuntimeStart(expiredDomain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(freed.decision).toBe('start');
    expect(readTraexRuntimeOccupants(expiredDomain)?.map(o => o.occupantId)).toEqual(['live']);

    const pendingDomain = domainFor(traeHome());
    const pendingRelease = tempDir('botmux-traex-opaque-');
    await acquireTraexRuntimeStart(pendingDomain, {
      occupantId: 'opaque-orphan', comboKey: '', traexPath: pendingRelease,
      workerPid: deadPid, daemonPid: deadPid, now: Date.now() - 20 * 60_000,
    });
    const blocked = await acquireTraexRuntimeStart(pendingDomain, {
      occupantId: 'live', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(blocked.decision).toBe('blocked');
  });

  it('keeps a record whose process birth cannot be proven', async () => {
    const domain = domainFor(traeHome());
    const occupant: TraexRuntimeOccupant = {
      occupantId: 'uncertain',
      comboKey: 'content-old',
      phase: 'running',
      workerPid: 2_000_000_000,
      daemonPid: 2_000_000_000,
      createdAt: 1,
      heartbeatAt: 1,
      leaseUntil: 2,
    };
    // No birth token + a pid that the kernel cannot prove gone => unknown.
    expect(occupantLiveness(occupant, Date.now())).toBe('unknown');
  });

  it('releases a slot explicitly', async () => {
    const domain = domainFor(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'a', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(await releaseTraexRuntime(domain, 'a')).toBe(true);
    expect(readTraexRuntimeOccupants(domain)).toEqual([]);
  });

  it('fails closed on a corrupt registry file', async () => {
    const domain = domainFor(traeHome());
    writeFileSync(domain.registryPath, '{not json');
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'a', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.pid,
    });
    expect(decision.decision).toBe('error');
    if (decision.decision === 'error') expect(decision.reason).toBe('registry-corrupt');
  });
});

describe('traex release snapshots', () => {
  it.each([false, true])('keeps snapshot executables usable without the root symlink (reused=%s)', async (reuse) => {
    const source = release('a');
    writeFileSync(join(source, 'traex-code-mode-host'), '#!/bin/sh\nprintf helper-started');
    const physicalRoot = join(tempDir('botmux-traex-physical-'), 'snapshots');
    const alias = join(tempDir('botmux-traex-alias-'), 'home');
    mkdirSync(physicalRoot);
    symlinkSync(physicalRoot, alias, 'dir');
    if (reuse) await materializeTraexSnapshot({ releaseDir: source, snapshotsRoot: physicalRoot });

    const snapshot = await materializeTraexSnapshot({ releaseDir: source, snapshotsRoot: alias });
    expect(snapshot.reused).toBe(reuse);
    // Linux sandbox binds the physical directory without the host's home alias.
    unlinkSync(alias);
    expect(readFileSync(snapshot.traexPath, 'utf8')).toBe('traex-a');
    expect(readFileSync(snapshot.installationPath!, 'utf8')).toBe('{"version":"a"}');
    expect(execFileSync(snapshot.helperPath!, [], { encoding: 'utf8' })).toBe('helper-started');
  });

  it('derives the combo key from content only and reuses one snapshot per combination', async () => {
    const a1 = release('a');
    const a2 = release('a');
    const root = tempDir('botmux-traex-snapshots-');
    const first = await materializeTraexSnapshot({ releaseDir: a1, snapshotsRoot: root });
    const second = await materializeTraexSnapshot({ releaseDir: a2, snapshotsRoot: root });
    expect(second.dir).toBe(first.dir);
    expect(second.reused).toBe(true);
    expect(first.comboKey).toBe(second.comboKey);
    expect(readFileSync(first.traexPath, 'utf8')).toBe('traex-a');
    expect(first.helperPath && readFileSync(first.helperPath, 'utf8')).toBe('helper-a');
  });

  it('gives different content a different snapshot and directory', async () => {
    const root = tempDir('botmux-traex-snapshots-');
    const oldSnapshot = await materializeTraexSnapshot({ releaseDir: release('old'), snapshotsRoot: root });
    const newSnapshot = await materializeTraexSnapshot({ releaseDir: release('new'), snapshotsRoot: root });
    expect(newSnapshot.comboKey).not.toBe(oldSnapshot.comboKey);
    expect(newSnapshot.dir).not.toBe(oldSnapshot.dir);
    expect(readFileSync(newSnapshot.traexPath, 'utf8')).toBe('traex-new');
  });

  it('rejects content that changes between hash capture and copy (traex + helper)', async () => {
    const dir = release('A');
    const root = tempDir('botmux-traex-snapshots-');
    let switched = false;
    const snapshot = await materializeTraexSnapshot({
      releaseDir: dir,
      snapshotsRoot: root,
      __testOnly_onCaptured: (_identity, attempt) => {
        if (attempt !== 1 || switched) return;
        switched = true;
        writeFileSync(join(dir, 'traex'), 'traex-B');
        writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-B');
        writeFileSync(join(dir, 'trae-installation.json'), '{"version":"B"}');
      },
    });
    // The published snapshot must be the post-switch content under its own key.
    expect(readFileSync(snapshot.traexPath, 'utf8')).toBe('traex-B');
    expect(snapshot.helperPath && readFileSync(snapshot.helperPath, 'utf8')).toBe('helper-B');
    const identityB = await captureTraexReleaseIdentity(dir);
    expect(snapshot.comboKey).toBe(identityB.comboKey);
    // The A identity was never published.
    const identityA = comboKeyFromHashes({
      traex: 'a'.repeat(64), helper: 'b'.repeat(64), installation: 'c'.repeat(64),
    });
    expect(snapshot.comboKey).not.toBe(identityA);
  });

  it('rejects content when only installation.json changes between capture and copy', async () => {
    const dir = release('A');
    const root = tempDir('botmux-traex-snapshots-');
    let switched = false;
    const snapshot = await materializeTraexSnapshot({
      releaseDir: dir,
      snapshotsRoot: root,
      __testOnly_onCaptured: (_identity, attempt) => {
        if (attempt !== 1 || switched) return;
        switched = true;
        writeFileSync(join(dir, 'trae-installation.json'), '{"version":"B"}');
      },
    });
    expect(readFileSync(snapshot.traexPath, 'utf8')).toBe('traex-A');
    expect(snapshot.installationPath && readFileSync(snapshot.installationPath, 'utf8'))
      .toBe('{"version":"B"}');
    expect(snapshot.manifest.installation?.sha256).toBe(
      (await captureTraexReleaseIdentity(dir)).hashes.installation,
    );
  });

  it('refuses a release with no main executable', async () => {
    const dir = tempDir('botmux-traex-release-');
    await expect(materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot: tempDir('botmux-traex-snapshots-') }))
      .rejects.toThrow(/missing its main executable/);
  });
});

describe('acquireTraexRuntimeLease', () => {
  it('grants a lease that publishes the snapshot paths', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const result = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('a'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(result.kind).toBe('granted');
    if (result.kind !== 'granted') return;
    expect(result.lease.snapshot.traexPath).toContain(result.lease.snapshot.comboKey);
    expect(result.lease.snapshot.snapshot).toBe(true);
    // The lease may only be released once the CLI it started is proven gone.
    await result.lease.markRunning(2_000_000_000);
    await result.lease.release();
    const domain = resolveTraexRuntimeDomain(home);
    expect(domain.kind).toBe('ready');
    if (domain.kind === 'ready') expect(readTraexRuntimeOccupants(domain.domain)).toEqual([]);
  });

  it('keeps draining a lease whose CLI is still alive, and abandons a pre-exec lease', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const live = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('a'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(live.kind).toBe('granted');
    if (live.kind !== 'granted') return;
    await live.lease.markRunning(process.pid);
    await expect(live.lease.release()).rejects.toThrow('lease retained for retry');
    const domain = resolveTraexRuntimeDomain(home);
    if (domain.kind !== 'ready') throw new Error('domain not ready');
    const kept = readTraexRuntimeOccupants(domain.domain) ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]?.phase).toBe('draining');
    // A failed spawn has no CLI at all: the owner may explicitly abandon it.
    const failed = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('b'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(failed.kind).toBe('blocked');
    await live.lease.abandon();
    expect(readTraexRuntimeOccupants(domain.domain)).toEqual([]);
  });

  it('freezes an operator-pinned executable while leaving the pinned path untouched', async () => {
    const home = traeHome();
    const pinned = release('pinned');
    const pinnedExe = join(pinned, 'traex');
    const before = readFileSync(pinnedExe, 'utf8');
    const expected = await captureTraexReleaseIdentity(pinned, pinnedExe);
    const result = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: pinned,
      fixedPath: true,
      fixedExecutablePath: pinnedExe,
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot: tempDir('botmux-traex-snapshots-'),
    });
    expect(result.kind).toBe('granted');
    if (result.kind !== 'granted') return;
    // A pinned runtime is still frozen: the gate never lets a later source
    // switch change what this process loads. The operator's config path is not
    // rewritten; only the launch object is a private copy.
    expect(result.lease.snapshot.snapshot).toBe(true);
    expect(result.lease.snapshot.traexPath).not.toBe(pinnedExe);
    expect(result.lease.snapshot.comboKey).toBe(expected.comboKey);
    expect(readFileSync(result.lease.snapshot.traexPath, 'utf8')).toBe(before);
    expect(readFileSync(pinnedExe, 'utf8')).toBe(before);
    await result.lease.abandon();
  });

  it('refuses to start a different content while an incompatible runtime lives', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const first = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('old'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(first.kind).toBe('granted');
    if (first.kind !== 'granted') return;
    // The first runtime really started: attach a live CLI so the second start
    // cannot treat it as this worker's own superseded pre-exec reservation.
    await first.lease.markRunning(process.pid);
    const second = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('new'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(second.kind).toBe('blocked');
    if (second.kind === 'blocked') expect(second.blockers).toHaveLength(1);
    await first.lease.abandon();
  });

  it('follows the verified in-flight snapshot instead of blocking on a newer disk install', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const first = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('old'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(first.kind).toBe('granted');
    if (first.kind !== 'granted') return;
    await first.lease.markRunning(process.pid);
    const followed = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('new'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
      followCohort: true,
    });
    expect(followed.kind).toBe('granted');
    if (followed.kind === 'granted') {
      expect(followed.lease.followedCohort).toBe(true);
      // The follower runs the SAME bytes as the occupant it shares the cache
      // with, and must not inherit the disk install identity (or it would
      // never be reclaimed/upgraded once the domain drains).
      expect(followed.lease.snapshot.comboKey).toBe(first.lease.snapshot.comboKey);
      expect(followed.lease.snapshot.sourceInstallIdentity).toBeUndefined();
      await followed.lease.abandon();
    }
    await first.lease.abandon();
  });

  it('does not follow when the only blocker is unknown', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const adopted = await acquireTraexRuntimeOccupancy({
      traeHome: home,
      releaseDir: release('adopted'),
      workerPid: process.pid,
      daemonPid: process.pid,
      existingRuntime: true,
    });
    expect(adopted.kind).toBe('granted');
    if (adopted.kind !== 'granted') return;
    await adopted.lease.markRunning(process.pid);
    const next = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('next'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
      followCohort: true,
      waitMs: 0,
    });
    expect(next.kind).toBe('blocked');
    await adopted.lease.abandon();
  });

  it('reports both content sides and the distinct sessions that can release the domain', () => {
    const blockers = [{
      occupantId: 'occ-1',
      comboKey: 'a'.repeat(64),
      phase: 'running' as const,
      fixedPath: false,
      pid: 4242,
      sessionId: 'session-xyz',
      larkAppId: 'cli_demo',
    }];
    const detail = describeTraexRuntimeBlockers(blockers, { requestedComboKey: 'b'.repeat(64) });
    expect(detail).toContain('requested content bbbbbbbbbbbb');
    expect(detail).toContain('content aaaaaaaaaaaa');
    expect(detail).toContain('session session-xyz');
    expect(traexBlockerSuspendSessionIds([...blockers, { ...blockers[0], occupantId: 'occ-2' }])).toEqual(['session-xyz']);
    expect(traexBlockerSuspendSessionIds([{ ...blockers[0], sessionId: undefined }])).toEqual([]);
  });

  it.skipIf(rootIgnoresWritePermissionBits)('fails closed when the shared cache cannot be coordinated', async () => {
    const home = traeHome();
    const resolved = resolveTraexRuntimeDomain(home);
    expect(resolved.kind).toBe('ready');
    if (resolved.kind !== 'ready') return;
    // The metadata root, not the skills cache, is what must be writable now.
    chmodSync(resolved.domain.coordinationRoot, 0o555);
    try {
      const result = await acquireTraexRuntimeLease({
        traeHome: home,
        releaseDir: release('a'),
        workerPid: process.pid,
        daemonPid: process.pid,
        snapshotsRoot: tempDir('botmux-traex-snapshots-'),
      });
      expect(result.kind).toBe('error');
      if (result.kind === 'error') expect(result.reason).toBe('uncoordinated');
    } finally {
      chmodSync(resolved.domain.coordinationRoot, 0o755);
    }
  });

  it.skipIf(rootIgnoresWritePermissionBits)('reports an unknown precheck when the domain is uncoordinated', () => {
    const home = traeHome();
    const resolved = resolveTraexRuntimeDomain(home);
    expect(resolved.kind).toBe('ready');
    if (resolved.kind !== 'ready') return;
    chmodSync(resolved.domain.coordinationRoot, 0o555);
    try {
      expect(precheckTraexRuntime({ traeHome: home, releaseDir: release('a') }).state).toBe('unknown');
    } finally {
      chmodSync(resolved.domain.coordinationRoot, 0o755);
    }
  });

  it('prechecks free, compatible and blocked domains from install signatures', async () => {
    const home = traeHome();
    const dir = release('a');
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir }).state).toBe('free');

    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const lease = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, workerPid: process.pid, daemonPid: process.pid, snapshotsRoot,
    });
    expect(lease.kind).toBe('granted');
    if (lease.kind !== 'granted') return;
    // Same release signature => scheduler may start in parallel.
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir, snapshotsRoot }).state).toBe('compatible');
    // A different release signature => the scheduler may still dispatch: the
    // worker follows the verified in-flight content instead of waiting.
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: release('b'), snapshotsRoot }).state).toBe('followable');
    await lease.lease.abandon();
  });

  it('computes a stable install signature and leaves absent files as holes', () => {
    const dir = release('a');
    expect(computeTraexInstallSignature(dir)).toBe(computeTraexInstallSignature(dir));
    const bare = tempDir('botmux-traex-release-');
    writeFileSync(join(bare, 'traex'), 'only-main');
    expect(computeTraexInstallSignature(bare)).toContain('-|-');
  });
});

describe('runtime registry lifecycle regressions', () => {
  function testDomain(home: string) {
    const resolution = resolveTraexRuntimeDomain(home);
    if (resolution.kind !== 'ready') throw new Error('domain unavailable');
    return resolution.domain;
  }

  it('keeps no-PID starting and recovers legacy draining within the orphan grace', async () => {
    const home = traeHome();
    const domain = testDomain(home);
    const snapshotDir = release('empty-writer-inventory');
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'starting', comboKey: 'content-old', snapshotDir,
      workerPid: 2_000_000_000, daemonPid: 2_000_000_000, now: Date.now() - 11 * 60_000,
    });
    expect(await releaseTraexRuntime(domain, 'starting', { requireCliGone: true })).toBe(false);
    expect(readTraexRuntimeOccupants(domain)?.[0]?.phase).toBe('starting');
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: snapshotDir }).state).toBe('free');

    const legacyHome = traeHome();
    const legacyDomain = testDomain(legacyHome);
    const legacyRelease = release('legacy-draining');
    await acquireTraexRuntimeStart(legacyDomain, {
      occupantId: 'legacy-draining', comboKey: '', force: true, occupancyOnly: true,
      traexPath: legacyRelease, workerPid: 2_000_000_000, daemonPid: 2_000_000_000,
      now: Date.now() - 31 * 60_000,
    });
    const registryPath = legacyDomain.registryPath;
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    registry.occupants[0].phase = 'draining';
    writeFileSync(registryPath, JSON.stringify(registry));
    expect(precheckTraexRuntime({ traeHome: legacyHome, releaseDir: legacyRelease }).state).toBe('free');
  });

  it('uses the custom executable identity for precheck and lease registration', async () => {
    const home = traeHome();
    const dir = release('custom');
    const executablePath = join(dir, 'custom-traex');
    writeFileSync(executablePath, 'custom-main');
    const signature = computeTraexInstallSignature(dir, executablePath);
    const identity = await captureTraexReleaseIdentity(dir, executablePath);
    expect(signature).toBe(identity.sourceSignature);
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const lease = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, executablePath,
      workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(lease.kind).toBe('granted');
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir, executablePath, snapshotsRoot }).state).toBe('compatible');
    writeFileSync(executablePath, 'changed-main');
    // The scheduler may dispatch: the worker follows the running content.
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir, executablePath, snapshotsRoot }).state).toBe('followable');
  });

  it('refreshes the source signature when reusing a snapshot after an atomic same-content replacement', async () => {
    const dir = release('a');
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const first = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(first.kind).toBe('granted');
    if (first.kind !== 'granted') return;
    const oldSignature = readTraexRuntimeOccupants(first.lease.domain)?.[0]?.installSignature;
    await first.lease.abandon();

    renameSync(join(dir, 'traex'), join(dir, 'traex.previous'));
    writeFileSync(join(dir, 'traex'), 'traex-a');
    const second = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, workerPid: process.ppid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(second.kind).toBe('granted');
    if (second.kind !== 'granted') return;
    expect(second.lease.snapshot.reused).toBe(true);
    const currentSignature = computeTraexInstallSignature(dir, join(dir, 'traex'));
    expect(currentSignature).not.toBe(oldSignature);
    expect(readTraexRuntimeOccupants(second.lease.domain)?.[0]?.installSignature).toBe(currentSignature);
    expect(precheckTraexRuntime({ traeHome: home, releaseDir: dir }).state).toBe('compatible');
  });

  it('uses the POSIX process-group probe on non-Linux platforms instead of permanent unknown', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    // This case simulates Darwin on a Linux host; the private-directory probe
    // shells out to macOS-only `ls -e`. It tests process-group liveness, not
    // directory privacy, so let domain resolution through.
    const privacy = vi.spyOn(darwinRuntimeDirectory, 'isPrivateDarwinRuntimeDirectory').mockReturnValue(true);
    try {
      const domain = testDomain(traeHome());
      await acquireTraexRuntimeStart(domain, {
        occupantId: 'live-group', comboKey: 'content-a', cliPid: process.pid,
        workerPid: process.pid, daemonPid: process.pid,
      });
      await markTraexRuntimeDeathUnproven(domain, 'live-group', process.pid);
      expect(occupantLiveness(readTraexRuntimeOccupants(domain)![0])).toBe('alive');
      await acquireTraexRuntimeStart(domain, {
        occupantId: 'dead-group', comboKey: 'content-a', cliPid: 2_000_000_000,
        workerPid: process.pid, daemonPid: process.pid,
      });
      await markTraexRuntimeDeathUnproven(domain, 'dead-group', 2_000_000_000);
      expect(occupantLiveness(readTraexRuntimeOccupants(domain)!.find(entry => entry.occupantId === 'dead-group')!)).toBe('dead');
    } finally {
      platform.mockRestore();
      privacy.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'linux')('treats a zombie-only process group as dead', async () => {
    const domain = testDomain(traeHome());
    const python = String.raw`
import ctypes, os, time
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0: raise OSError(ctypes.get_errno(), 'prctl')
r, w = os.pipe()
leader = os.fork()
if leader == 0:
    os.close(r)
    os.setpgid(0, 0)
    child_r, child_w = os.pipe()
    zombie = os.fork()
    if zombie == 0:
        os.close(child_r)
        os.write(child_w, b'x')
        os.close(child_w)
        os._exit(0)
    os.close(child_w)
    os.read(child_r, 1)
    os.close(child_r)
    os.write(w, (str(zombie) + '\n').encode())
    os.close(w)
    os._exit(0)
os.close(w)
with os.fdopen(r, 'r') as pipe:
    zombie = int(pipe.readline().strip())
time.sleep(0.2)
print(f'{leader} {zombie}', flush=True)
time.sleep(60)
`;
    const helper = spawn('python3', ['-I', '-c', python], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const [line] = await once(helper.stdout, 'data');
      const [leader, zombie] = String(line).trim().split(/\s+/).map(Number);
      await acquireTraexRuntimeStart(domain, {
        occupantId: 'zombie-group', comboKey: 'content-a', cliPid: leader,
        workerPid: process.pid, daemonPid: process.pid,
      });
      await markTraexRuntimeDeathUnproven(domain, 'zombie-group', leader);
      const stat = readFileSync(`/proc/${zombie}/stat`, 'utf8');
      expect(stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')).toBe(true);
      expect(occupantLiveness(readTraexRuntimeOccupants(domain)![0])).toBe('dead');
    } finally {
      helper.kill('SIGKILL');
      await once(helper, 'exit').catch(() => undefined);
    }
  });

  it.skipIf(process.platform !== 'linux')('uses zombie state for a leaf on non-Linux POSIX instead of trusting its birth timestamp', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    // Simulates Darwin on a Linux host; the macOS-only `ls -e` privacy probe is
    // irrelevant to this zombie-state case.
    const privacy = vi.spyOn(darwinRuntimeDirectory, 'isPrivateDarwinRuntimeDirectory').mockReturnValue(true);
    const python = String.raw`
import ctypes, os, time
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0: raise OSError(ctypes.get_errno(), 'prctl')
r, w = os.pipe()
leader = os.fork()
if leader == 0:
    os.close(r)
    os.setpgid(0, 0)
    child_r, child_w = os.pipe()
    zombie = os.fork()
    if zombie == 0:
        os.close(child_r)
        os.write(child_w, b'x')
        os.close(child_w)
        os._exit(0)
    os.close(child_w)
    os.read(child_r, 1)
    os.close(child_r)
    os.write(w, (str(zombie) + '\n').encode())
    os.close(w)
    os._exit(0)
os.close(w)
with os.fdopen(r, 'r') as pipe:
    zombie = int(pipe.readline().strip())
time.sleep(0.2)
print(f'{leader} {zombie}', flush=True)
time.sleep(60)
`;
    const helper = spawn('python3', ['-I', '-c', python], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const [line] = await once(helper.stdout, 'data');
      const [leader, zombie] = String(line).trim().split(/\s+/).map(Number);
      const domain = testDomain(traeHome());
      await acquireTraexRuntimeStart(domain, {
        occupantId: 'zombie-leaf', comboKey: 'content-a', cliPid: leader,
        workerPid: process.pid, daemonPid: process.pid,
      });
      const stat = readFileSync(`/proc/${zombie}/stat`, 'utf8');
      expect(stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')).toBe(true);
      expect(occupantLiveness(readTraexRuntimeOccupants(domain)![0])).toBe('dead');
    } finally {
      helper.kill('SIGKILL');
      await once(helper, 'exit').catch(() => undefined);
      platform.mockRestore();
      privacy.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps death-unproven process groups blocked until every descendant exits', async () => {
    const domain = testDomain(traeHome());
    const leader = spawn('/bin/sh', ['-c', 'sleep 60 & exit 0'], { detached: true, stdio: 'ignore' });
    const pid = leader.pid!;
    const cliStart = readProcessStartIdentity(pid);
    let snapshotChild: ChildProcess | undefined;
    try {
      await acquireTraexRuntimeStart(domain, {
        occupantId: 'rpc-leaf', comboKey: 'content-a', cliPid: pid, ...(cliStart ? { cliStart } : {}),
        workerPid: process.pid, daemonPid: process.pid,
      });
      if (leader.exitCode === null) await new Promise<void>(resolve => leader.once('exit', () => resolve()));
      await markTraexRuntimeDeathUnproven(domain, 'rpc-leaf', pid);
      const blocked = await acquireTraexRuntimeStart(domain, {
        occupantId: 'incompatible', comboKey: 'content-b', workerPid: process.pid, daemonPid: process.pid,
      });
      expect(blocked.decision).toBe('blocked');
      expect(readTraexRuntimeOccupants(domain)?.[0]?.deathUnproven).toBe(true);
      const snapshotDir = realRelease('escaped-helper');
      snapshotChild = spawn(join(snapshotDir, 'traex'), ['60'], { stdio: 'ignore' });
      children.push(snapshotChild);
      await markTraexRuntimeRunning(domain, 'rpc-leaf', { cliPid: pid, ...(cliStart ? { cliStart } : {}), snapshotDir });
      process.kill(-pid, 'SIGKILL');
      await new Promise(resolve => setTimeout(resolve, 50));
      const detachedWriterBlocked = await acquireTraexRuntimeStart(domain, {
        occupantId: 'detached-writer-blocked', comboKey: 'content-b', workerPid: process.pid, daemonPid: process.pid,
      });
      expect(detachedWriterBlocked.decision).toBe('blocked');
      await exited(snapshotChild);
      await vi.waitFor(() => expect(findProcessesRunningUnder(snapshotDir)?.length).toBe(0), { timeout: 5_000 });
      const after = await acquireTraexRuntimeStart(domain, {
        occupantId: 'after-group-exit', comboKey: 'content-b', workerPid: process.pid, daemonPid: process.pid,
      });
      expect(after.decision).toBe('start');
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
      try { snapshotChild?.kill('SIGKILL'); } catch { /* helper already gone */ }
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps PID-less adopted occupancy closed when actual process identity is unproven', async () => {
    const dir = realRelease('adopt-no-pid');
    const occupancy = await acquireTraexRuntimeOccupancy({
      traeHome: traeHome(), releaseDir: dir, workerPid: process.pid, daemonPid: process.pid,
      existingRuntime: true,
    });
    expect(occupancy.kind).toBe('granted');
    if (occupancy.kind !== 'granted') return;
    const child = spawn(join(dir, 'traex'), ['60'], { stdio: 'ignore' });
    children.push(child);
    await new Promise(resolve => setTimeout(resolve, 50));
    await expect(occupancy.lease.release()).rejects.toThrow('lease retained for retry');
    expect(readTraexRuntimeOccupants(occupancy.lease.domain)?.map(entry => entry.occupantId)).toEqual([occupancy.lease.occupantId]);
    await exited(child);
    await expect(occupancy.lease.release()).rejects.toThrow('lease retained for retry');
    expect(readTraexRuntimeOccupants(occupancy.lease.domain)?.map(entry => entry.occupantId)).toEqual([occupancy.lease.occupantId]);
    await abandonTraexRuntime(occupancy.lease.domain, occupancy.lease.occupantId);
  });

  it('refuses a peer lease when the parent never attached a running CLI', async () => {
    const app = await acquireTraexRuntimeLease({
      traeHome: traeHome(), releaseDir: release('a'), workerPid: process.pid, daemonPid: process.pid,
    });
    expect(app.kind).toBe('granted');
    if (app.kind !== 'granted') return;
    const peer = await acquireTraexRuntimePeerLease(app.lease, {
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(peer.kind).toBe('error');
    if (peer.kind === 'error') expect(peer.reason).toBe('uncoordinated');
    expect(readTraexRuntimeOccupants(app.lease.domain)?.map(entry => entry.occupantId)).toEqual([app.lease.occupantId]);
    await app.lease.abandon();
  });

  it.each(['app-server', 'viewer'] as const)('keeps independent RPC peer occupants when the %s exits first', async firstExit => {
    const app = await acquireTraexRuntimeLease({
      traeHome: traeHome(), releaseDir: release('a'), workerPid: process.pid, daemonPid: process.pid,
    });
    expect(app.kind).toBe('granted');
    if (app.kind !== 'granted') return;
    await app.lease.markRunning(process.pid);
    const viewer = await acquireTraexRuntimePeerLease(app.lease, {
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(viewer.kind).toBe('granted');
    if (viewer.kind !== 'granted') return;
    await viewer.lease.markRunning(process.ppid);
    expect(viewer.lease.occupantId).not.toBe(app.lease.occupantId);
    expect(viewer.lease.snapshot.comboKey).toBe(app.lease.snapshot.comboKey);
    expect(viewer.lease.installSignature).toBe(app.lease.installSignature);
    const occupants = readTraexRuntimeOccupants(app.lease.domain) ?? [];
    expect(occupants.find(entry => entry.occupantId === app.lease.occupantId)?.cliPid).toBe(process.pid);
    expect(occupants.find(entry => entry.occupantId === viewer.lease.occupantId)?.cliPid).toBe(process.ppid);

    const first = firstExit === 'app-server' ? app.lease : viewer.lease;
    const survivor = firstExit === 'app-server' ? viewer.lease : app.lease;
    await abandonTraexRuntime(app.lease.domain, first.occupantId);
    const blocked = await acquireTraexRuntimeStart(app.lease.domain, {
      occupantId: 'incompatible-after-peer-exit', comboKey: 'content-b',
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(blocked.decision).toBe('blocked');
    expect(readTraexRuntimeOccupants(app.lease.domain)?.map(entry => entry.occupantId)).toEqual([survivor.occupantId]);
    await abandonTraexRuntime(app.lease.domain, survivor.occupantId);
  });

  it.each([
    [undefined, undefined, 'blocked'],
    ['worker-birth', undefined, 'blocked'],
    [undefined, 'worker-birth', 'blocked'],
    ['worker-birth', 'worker-birth', 'start'],
  ] as const)('requires paired worker birth tokens for same-owner supersession (%s, %s)', async (oldBirth, newBirth, expected) => {
    const domain = testDomain(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'old-start', comboKey: 'content-old', workerPid: process.pid, daemonPid: process.pid,
      ...(oldBirth ? { workerStart: oldBirth } : {}),
    });
    const replacement = await acquireTraexRuntimeStart(domain, {
      occupantId: 'new-start', comboKey: 'content-new', workerPid: process.pid, daemonPid: process.pid,
      ...(newBirth ? { workerStart: newBirth } : {}),
    });
    expect(replacement.decision).toBe(expected);
  });

  it('does not supersede a running unknown occupant or inherit identity without birth proof', async () => {
    const domain = testDomain(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'old', comboKey: 'content-a', cliPid: process.pid, cliStart: 'birth-a',
      workerPid: process.pid, workerStart: 'worker-birth', daemonPid: process.pid,
    });
    await markTraexRuntimeUnknown(domain, 'old', { cliPid: process.pid });
    expect(readTraexRuntimeOccupants(domain)?.[0]?.phase).toBe('running');

    const replacement = await acquireTraexRuntimeStart(domain, {
      occupantId: 'replacement', comboKey: 'content-b',
      workerPid: process.pid, workerStart: 'worker-birth', daemonPid: process.pid,
    });
    expect(replacement.decision).toBe('blocked');

    const inherited = await acquireTraexRuntimeStart(domain, {
      occupantId: 'inherit-without-birth', comboKey: '', cliPid: process.pid,
      workerPid: process.pid, workerStart: 'worker-birth', daemonPid: process.pid,
    });
    expect(inherited.decision).toBe('blocked');
  });

  it('records the final source signature after an in-place upgrade during materialization', async () => {
    const dir = release('a');
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const result = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
      __testOnly_onCaptured: (_identity, attempt) => {
        if (attempt === 1) writeFileSync(join(dir, 'traex'), 'traex-b-longer');
      },
    });
    expect(result.kind).toBe('granted');
    if (result.kind !== 'granted') return;
    const expected = computeTraexInstallSignature(dir, join(dir, 'traex'));
    expect(readTraexRuntimeOccupants(result.lease.domain)?.[0]?.installSignature).toBe(expected);
    expect(result.lease.snapshot.manifest?.sourceSignature).toBe(expected);
  });

  it('revalidates a release whose source changes between stat and content hashing', async () => {
    const dir = release('a');
    const identity = await captureTraexReleaseIdentity(dir, undefined, {
      onBeforeHash: () => { writeFileSync(join(dir, 'traex'), 'traex-b-longer'); },
    });
    const expected = computeTraexInstallSignature(dir, join(dir, 'traex'));
    expect(identity.sourceSignature).toBe(expected);
    expect(identity.comboKey).toBe(comboKeyFromHashes(identity.hashes));
    expect(identity.sourceSignature).not.toBeUndefined();
  });

  it.each(['traex-code-mode-host', 'trae-installation.json'])('revalidates an optional release file added during hashing: %s', async file => {
    const dir = release('a');
    rmSync(join(dir, file));
    const identity = await captureTraexReleaseIdentity(dir, undefined, {
      onBeforeHash: () => { writeFileSync(join(dir, file), 'added-during-hash'); },
    });
    expect(identity.sourceSignature).toBe(computeTraexInstallSignature(dir, join(dir, 'traex')));
    if (file === 'traex-code-mode-host') expect(identity.hashes.helper).toBeDefined();
    else expect(identity.hashes.installation).toBeDefined();
  });

  it('pairs a reused snapshot with the signature from the same capture after an A-to-B source race', async () => {
    const dir = release('a');
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    writeFileSync(join(dir, 'traex'), 'traex-b-longer');
    await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });

    writeFileSync(join(dir, 'traex'), 'a');
    const stale = computeTraexInstallSignature(dir, join(dir, 'traex'));
    const result = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: dir, workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
      __testOnly_onCaptured: (_identity, attempt) => {
        if (attempt === 1) writeFileSync(join(dir, 'traex'), 'traex-b-longer');
      },
    });
    expect(result.kind).toBe('granted');
    if (result.kind !== 'granted') return;
    const expected = computeTraexInstallSignature(dir, join(dir, 'traex'));
    expect(result.lease.snapshot.reused).toBe(true);
    expect(result.lease.snapshot.sourceSignature).toBe(expected);
    const registered = readTraexRuntimeOccupants(result.lease.domain)?.[0]?.installSignature;
    expect(registered).toBe(expected);
    expect(registered).not.toBe(stale);
  });

  it('clears a stale cliStart whenever a new attach lacks a birth token, even for the same PID', async () => {
    const domain = testDomain(traeHome());
    await acquireTraexRuntimeStart(domain, {
      occupantId: 'pid-change', comboKey: 'content-a', cliPid: 2_000_000_000, cliStart: 'stale-birth',
      workerPid: process.pid, daemonPid: process.pid,
    });
    await markTraexRuntimeRunning(domain, 'pid-change', { cliPid: process.pid });
    let occupant = readTraexRuntimeOccupants(domain)![0];
    expect(occupant.cliStart).toBeUndefined();
    expect(occupantLiveness(occupant)).toBe('alive');

    await markTraexRuntimeUnknown(domain, 'pid-change', { cliPid: process.pid });
    occupant = readTraexRuntimeOccupants(domain)![0];
    expect(occupant.cliStart).toBeUndefined();
    expect(occupantLiveness(occupant)).toBe('alive');

    await markTraexRuntimeRunning(domain, 'pid-change', { cliPid: process.pid, cliStart: 'new-birth' });
    expect(readTraexRuntimeOccupants(domain)![0].cliStart).toBe('new-birth');
    // The PID may have been reused since that token was captured. A later
    // attach without fresh birth evidence must not keep the old identity.
    await markTraexRuntimeRunning(domain, 'pid-change', { cliPid: process.pid });
    occupant = readTraexRuntimeOccupants(domain)![0];
    expect(occupant.cliStart).toBeUndefined();
    expect(occupantLiveness(occupant)).toBe('alive');
  });

  it('publishes a first snapshot even when the platform has no /proc writer scan', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const snapshot = await materializeTraexSnapshot({
        releaseDir: release('a'), snapshotsRoot: tempDir('botmux-traex-snapshots-'),
      });
      expect(snapshot.manifest.verified).toBe(true);
      expect(readFileSync(snapshot.traexPath, 'utf8')).toBe('traex-a');
    } finally {
      platform.mockRestore();
    }
  });

  it.each(['complete', 'manifest', 'drift', 'helper'] as const)('republishes a corrupted snapshot after %s', async mode => {
    const dir = release('a');
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const snapshot = await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });
    if (mode === 'complete') unlinkSync(join(snapshot.dir, '.complete'));
    else if (mode === 'manifest') writeFileSync(join(snapshot.dir, 'manifest.json'), '{broken');
    else if (mode === 'drift') writeFileSync(snapshot.traexPath, 'drifted-content-longer');
    else unlinkSync(snapshot.helperPath!);
    const repaired = await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });
    expect(readFileSync(repaired.traexPath, 'utf8')).toBe('traex-a');
    expect(repaired.manifest.verified).toBe(true);
  });

  it.skipIf(!sleepBin.path)('blocks snapshot repair while a writer lives and resumes after exit', async () => {
    const dir = realRelease();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const snapshot = await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });
    writeFileSync(join(snapshot.dir, 'manifest.json'), '{broken');
    const child = spawn(snapshot.traexPath, ['60']);
    children.push(child);
    await new Promise(resolve => setTimeout(resolve, 25));
    await expect(materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot }))
      .rejects.toThrow('live writer');
    await exited(child);
    const repaired = await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });
    expect(repaired.manifest.verified).toBe(true);
  });

  it.skipIf(!sleepBin.path)('restores a quarantined snapshot when an outstanding lease execs during repair', async () => {
    const dir = realRelease();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const snapshot = await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });
    const originalSize = statSync(snapshot.traexPath).size;
    appendFileSync(snapshot.traexPath, 'DRIFTED-OLD-IMAGE');
    let child: ChildProcess | undefined;
    await expect(materializeTraexSnapshot({
      releaseDir: dir,
      snapshotsRoot,
      __testOnly_beforeQuarantine: async () => {
        // This lease was admitted before the repair. It execs after the first
        // live-writer scan but before finalDir is quarantined.
        child = spawn(snapshot.traexPath, ['60']);
        children.push(child);
        for (let i = 0; i < 200; i++) {
          if ((findProcessesRunningUnder(snapshot.dir) ?? []).includes(child.pid!)) break;
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(findProcessesRunningUnder(snapshot.dir)).toContain(child.pid);
      },
    })).rejects.toThrow('exec during quarantine');
    expect(existsSync(snapshot.dir)).toBe(true);
    expect(findProcessesRunningUnder(snapshot.dir)).toContain(child!.pid);
    expect(child!.exitCode).toBeNull();
    await exited(child!);
    const repaired = await materializeTraexSnapshot({ releaseDir: dir, snapshotsRoot });
    expect(statSync(repaired.traexPath).size).toBe(originalSize);
    expect(repaired.manifest.verified).toBe(true);
  });

  it.skipIf(!sleepBin.path)('scans deleted directories for live and deleted executables', async () => {
    const snapshot = await materializeTraexSnapshot({
      releaseDir: realRelease(), snapshotsRoot: tempDir('botmux-traex-snapshots-'),
    });
    const child = spawn(snapshot.traexPath, ['60']);
    children.push(child);
    await new Promise(resolve => setTimeout(resolve, 25));
    rmSync(snapshot.dir, { recursive: true, force: true });
    if (process.platform === 'darwin') {
      // Without persisted privacy for the vanished directory, even a
      // UID-complete inventory cannot authorize a definitive empty result.
      expect(findProcessesRunningUnder(snapshot.dir)).toBeUndefined();
      expect(findProcessesRunningUnder(join(snapshot.dir, 'missing'))).toBeUndefined();
    } else {
      expect(findProcessesRunningUnder(snapshot.dir)).toContain(child.pid);
      expect(findProcessesRunningUnder(join(snapshot.dir, 'missing'))).toEqual([]);
    }
    await exited(child);
  });
});

describe('runtime ownership and process identity', () => {
  it('stamps coordinated leases and clears stale ownership for private/occupancy leases', async () => {
    const home = traeHome();
    const coordinated = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: release('a'), workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot: tempDir('botmux-traex-snapshots-'),
    });
    expect(coordinated.kind).toBe('granted');
    if (coordinated.kind !== 'granted') return;
    const env: NodeJS.ProcessEnv = {
      BOTMUX_TRAEX_OCCUPANT_ID: 'stale-occupant', BOTMUX_TRAEX_DOMAIN_KEY: 'stale-domain',
    };
    applyTraexRuntimeOwnershipEnv(env, coordinated.lease);
    expect(env).toMatchObject({
      BOTMUX_TRAEX_OCCUPANT_ID: coordinated.lease.occupantId,
      BOTMUX_TRAEX_DOMAIN_KEY: coordinated.lease.domain.domainKey,
    });

    const privateLease = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: release('a'), coordinate: false,
      workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot: tempDir('botmux-traex-snapshots-'),
    });
    expect(privateLease.kind).toBe('granted');
    if (privateLease.kind !== 'granted') return;
    applyTraexRuntimeOwnershipEnv(env, privateLease.lease);
    expect(env.BOTMUX_TRAEX_OCCUPANT_ID).toBe(`private-${privateLease.lease.occupantId}`);
    expect(env.BOTMUX_TRAEX_DOMAIN_KEY).toBe('private');

    const occupancy = await acquireTraexRuntimeOccupancy({
      traeHome: home, releaseDir: release('a'), existingRuntime: true,
      workerPid: process.pid, daemonPid: process.pid,
    });
    expect(occupancy.kind).toBe('granted');
    if (occupancy.kind !== 'granted') return;
    env.BOTMUX_TRAEX_OCCUPANT_ID = 'stale-occupant';
    env.BOTMUX_TRAEX_DOMAIN_KEY = 'stale-domain';
    applyTraexRuntimeOwnershipEnv(env, occupancy.lease);
    expect(env.BOTMUX_TRAEX_OCCUPANT_ID).toBeUndefined();
    expect(env.BOTMUX_TRAEX_DOMAIN_KEY).toBeUndefined();
  });

  it.skipIf(!sleepBin.path)('isolates live writers by occupant and domain instead of snapshot path', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const first = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease(), workerPid: 2_000_000_000, daemonPid: process.pid,
      snapshotsRoot, now: () => Date.now() - 11 * 60_000,
    });
    expect(first.kind).toBe('granted');
    if (first.kind !== 'granted') return;
    const own = spawn(first.lease.snapshot.traexPath, ['60'], {
      env: {
        ...process.env,
        BOTMUX_TRAEX_OCCUPANT_ID: first.lease.occupantId,
        BOTMUX_TRAEX_DOMAIN_KEY: first.lease.domain.domainKey,
      },
    });
    const other = spawn(first.lease.snapshot.traexPath, ['60'], {
      env: {
        ...process.env,
        BOTMUX_TRAEX_OCCUPANT_ID: 'other-occupant', BOTMUX_TRAEX_DOMAIN_KEY: 'other-domain',
      },
    });
    children.push(own, other);
    await new Promise(resolve => setTimeout(resolve, 25));
    const next = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease('b'), workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(next.kind).toBe('blocked');

    await exited(own);
    const admitted = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease('b'), workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(other.exitCode).toBeNull();
    expect(admitted.kind).toBe('granted');
  });

  it.skipIf(!sleepBin.path)('excludes explicitly private scratch writers from a coordinated domain', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const first = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease(), workerPid: 2_000_000_000, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(first.kind).toBe('granted');
    if (first.kind !== 'granted') return;
    const privateLease = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease(), coordinate: false,
      workerPid: 2_000_000_001, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(privateLease.kind).toBe('granted');
    if (privateLease.kind !== 'granted') return;
    const own = spawn(first.lease.snapshot.traexPath, ['60'], {
      env: {
        ...process.env,
        BOTMUX_TRAEX_OCCUPANT_ID: first.lease.occupantId,
        BOTMUX_TRAEX_DOMAIN_KEY: first.lease.domain.domainKey,
      },
    });
    const scratch = spawn(privateLease.lease.snapshot.traexPath, ['60'], {
      env: {
        ...process.env,
        BOTMUX_TRAEX_OCCUPANT_ID: `private-${privateLease.lease.occupantId}`,
        BOTMUX_TRAEX_DOMAIN_KEY: 'private',
      },
    });
    children.push(own, scratch);
    await new Promise(resolve => setTimeout(resolve, 25));
    await first.lease.markRunning(own.pid!, readProcessStartIdentity(own.pid!));

    await exited(own);
    const admitted = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease('b'), workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(scratch.exitCode).toBeNull();
    expect(admitted.kind).toBe('granted');
  });

  it.skipIf(!sleepBin.path)('keeps writers whose descendants scrubbed ownership markers', async () => {
    const home = traeHome();
    const snapshotsRoot = tempDir('botmux-traex-snapshots-');
    const first = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease(), workerPid: 2_000_000_000, daemonPid: process.pid,
      snapshotsRoot, now: () => Date.now() - 11 * 60_000,
    });
    expect(first.kind).toBe('granted');
    if (first.kind !== 'granted') return;
    const child = spawn(first.lease.snapshot.traexPath, ['60'], {
      env: { PATH: process.env.PATH ?? '', HOME: home },
    });
    children.push(child);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(findProcessesRunningUnder(first.lease.snapshot.dir, {
      occupantId: first.lease.occupantId,
      domainKey: first.lease.domain.domainKey,
    })).toContain(child.pid);
    const next = await acquireTraexRuntimeLease({
      traeHome: home, releaseDir: realRelease('b'), workerPid: process.pid, daemonPid: process.pid,
      snapshotsRoot,
    });
    expect(next.kind).toBe('blocked');
  });
});
