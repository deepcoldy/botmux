/**
 * Regression for PR #4561 R2 blocking finding (review 6187889480):
 * a content-addressed TRAE snapshot is shared by installs whose release files
 * are byte-identical, but the snapshot manifest records only the FIRST
 * creator's sourceReleaseDir. Following that path's sibling `current` made a
 * session follow another install, causing both a false reclaim authorization
 * (creator upgraded, this session did not) and a missed reclaim (this session
 * upgraded, creator source still resolved).
 *
 * The fixed contract:
 *  - legacy attestations that only name the shared snapshot (no per-session
 *    configured entry) never chase the manifest source's current link; when
 *    that recorded source is gone the observation is `unknown`;
 *  - new-shape attestations carry the session's own configured entry plus its
 *    spawn identity and launch target, so each install is judged against its
 *    own `current` resolution in both upgrade directions.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeTraexSnapshot } from '../src/services/traex-runtime-snapshot.js';
import { resolveInstallIdentity, type ExecutableIdentity } from '../src/services/cli-install-identity.js';
import { observeTraexInstall, __testOnly_resetTraexInstallWatch } from '../src/services/traex-install-watch.js';
import type { DaemonSession } from '../src/core/types.js';

const roots: string[] = [];
function freshRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pr4561-cross-install-')));
  roots.push(root);
  return root;
}
function writeRelease(root: string, install: string, version: string, mainContent: string): string {
  const dir = join(root, install, 'releases', version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'traex'), mainContent);
  writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-shared-bytes');
  writeFileSync(join(dir, 'trae-installation.json'), JSON.stringify({ version }));
  return dir;
}
function selectCurrent(root: string, install: string, targetReleaseDir: string): void {
  const current = join(root, install, 'current');
  try { unlinkSync(current); } catch { /* first selection */ }
  symlinkSync(targetReleaseDir, current);
}
function minimalDs(attestation: Record<string, unknown>): DaemonSession {
  return {
    session: {
      sessionId: 'sid-cross', rootMessageId: 'om_root', chatId: 'oc_cross', title: 'TRAE',
      status: 'active', chatType: 'group', cliId: 'traex', workingDir: '/repo',
    },
    initConfig: { type: 'init', cliId: 'traex', backendType: 'tmux' },
    localProcessAttestation: attestation,
  } as unknown as DaemonSession;
}

async function sharedTwoInstallFixture() {
  const root = freshRoot();
  const aV1 = writeRelease(root, 'installA', 'v1', 'SHARED-V1-MAIN-CONTENT');
  const bV1 = writeRelease(root, 'installB', 'v1', 'SHARED-V1-MAIN-CONTENT'); // byte-identical
  selectCurrent(root, 'installA', aV1);
  selectCurrent(root, 'installB', bV1);
  const snapshotsRoot = join(root, 'snapshots');
  const snapA = await materializeTraexSnapshot({
    releaseDir: aV1, executablePath: join(aV1, 'traex'), snapshotsRoot,
  });
  const snapB = await materializeTraexSnapshot({
    releaseDir: bV1, executablePath: join(bV1, 'traex'), snapshotsRoot,
  });
  expect(snapA.dir).toBe(snapB.dir); // content-addressed reuse across installs
  expect(snapB.manifest.sourceReleaseDir).toBe(aV1); // manifest names first creator A
  const running = resolveInstallIdentity(snapB.traexPath)!;
  const entryA = join(root, 'installA', 'current', 'traex');
  const entryB = join(root, 'installB', 'current', 'traex');
  const spawnA = resolveInstallIdentity(entryA)!;
  const spawnB = resolveInstallIdentity(entryB)!;
  return { root, aV1, bV1, snapshotEntry: snapB.traexPath, running, entryA, entryB, spawnA, spawnB };
}

afterEach(() => {
  __testOnly_resetTraexInstallWatch();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('shared content snapshot across two installs', () => {
  it('legacy evidence-less session stays unknown when the manifest creator source is deleted', async () => {
    const f = await sharedTwoInstallFixture();
    // Session B is a legacy attestation: its entry is the shared snapshot path
    // and it has no per-session configured-entry identity.
    const legacyB = minimalDs({
      backendType: 'tmux', credentialIsolated: false,
      cliExe: f.running, cliInstallEntry: f.snapshotEntry,
      cliInstallAtSpawn: f.running, cliSpawnGeneration: 1,
    });
    __testOnly_resetTraexInstallWatch();
    const before = observeTraexInstall(legacyB, 'traex', Date.now());
    expect(['current', 'unknown']).toContain(before.state);

    // Only the manifest creator install A upgrades and removes its old source.
    const aV2 = writeRelease(f.root, 'installA', 'v2', 'A-ONLY-V2-DIFFERENT');
    selectCurrent(f.root, 'installA', aV2);
    rmSync(f.aV1, { recursive: true, force: true });
    __testOnly_resetTraexInstallWatch();
    const after = observeTraexInstall(legacyB, 'traex', Date.now());
    // The dangerous head returned 'stale' here and would reclaim unchanged B.
    expect(after.state).toBe('unknown');
  });

  it('per-session attestations judge each install correctly when only A upgrades', async () => {
    const f = await sharedTwoInstallFixture();
    const dsA = minimalDs({
      backendType: 'tmux', credentialIsolated: false,
      cliExe: f.running, cliInstallEntry: f.entryA,
      cliInstallAtSpawn: f.spawnA, cliLaunchTargetIdentity: f.running, cliSpawnGeneration: 1,
    });
    const dsB = minimalDs({
      backendType: 'tmux', credentialIsolated: false,
      cliExe: f.running, cliInstallEntry: f.entryB,
      cliInstallAtSpawn: f.spawnB, cliLaunchTargetIdentity: f.running, cliSpawnGeneration: 1,
    });
    __testOnly_resetTraexInstallWatch();
    expect(observeTraexInstall(dsA, 'traex', Date.now()).state).toBe('current');
    expect(observeTraexInstall(dsB, 'traex', Date.now()).state).toBe('current');

    const aV2 = writeRelease(f.root, 'installA', 'v2', 'A-ONLY-V2-DIFFERENT');
    selectCurrent(f.root, 'installA', aV2);
    rmSync(f.aV1, { recursive: true, force: true });
    __testOnly_resetTraexInstallWatch();
    expect(observeTraexInstall(dsA, 'traex', Date.now()).state).toBe('stale');
    expect(observeTraexInstall(dsB, 'traex', Date.now()).state).toBe('current');
  });

  it('per-session attestations judge each install correctly when only B upgrades', async () => {
    const f = await sharedTwoInstallFixture();
    const dsA = minimalDs({
      backendType: 'tmux', credentialIsolated: false,
      cliExe: f.running, cliInstallEntry: f.entryA,
      cliInstallAtSpawn: f.spawnA, cliLaunchTargetIdentity: f.running, cliSpawnGeneration: 1,
    });
    const dsB = minimalDs({
      backendType: 'tmux', credentialIsolated: false,
      cliExe: f.running, cliInstallEntry: f.entryB,
      cliInstallAtSpawn: f.spawnB, cliLaunchTargetIdentity: f.running, cliSpawnGeneration: 1,
    });
    const bV2 = writeRelease(f.root, 'installB', 'v2', 'B-ONLY-V2-DIFFERENT');
    selectCurrent(f.root, 'installB', bV2);
    rmSync(f.bV1, { recursive: true, force: true });
    __testOnly_resetTraexInstallWatch();
    expect(observeTraexInstall(dsA, 'traex', Date.now()).state).toBe('current');
    expect(observeTraexInstall(dsB, 'traex', Date.now()).state).toBe('stale');
  });
});
