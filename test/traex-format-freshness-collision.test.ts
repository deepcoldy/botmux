/**
 * Regression for the coarse-timestamp freshness gap in the traex format
 * compatibility proof. The in-lock `isCurrent()` must not trust stat stamps
 * alone: on a coarse-clock filesystem a same-size rewrite inside one timestamp
 * tick keeps dev/ino/size/mtimeNs/ctimeNs identical, so the predicate re-hashes
 * bytes. The multi-occupant case additionally proves a byte-check result from
 * one occupant is never reused for a later occupant.
 *
 * The stamp lie is injected through the production `__testOnlyStampReader`
 * seam (explicit dependency injection), so this file stays Bun-runnable and is
 * not added to the closed Vitest-only allowlist.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireTraexRuntimeLease, type TraexRuntimeLease } from '../src/services/traex-runtime-gate.js';
import { readTraexRuntimeOccupants } from '../src/services/traex-runtime-registry.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { materializeTraexSnapshot, traexSnapshotFormatStamp } from '../src/services/traex-runtime-snapshot.js';

const roots: string[] = [];
const metadata = { version: 'test', auto_update: true, note: 'two  spaces; quote " and backslash \\' };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bmx-stamp-collision-'));
  roots.push(root);
  const releaseDir = join(root, 'release');
  mkdirSync(releaseDir, { recursive: true });
  // These tests exercise admission and never exec this content fixture.
  writeFileSync(join(releaseDir, 'traex'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3, 4]));
  writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'helper-a');
  const installation = join(releaseDir, 'trae-installation.json');
  writeFileSync(installation, JSON.stringify(metadata));
  const input = {
    traeHome: join(root, 'home'), releaseDir, snapshotsRoot: join(root, 'snapshots'),
    workerPid: process.pid, workerStart: readProcessStartIdentity(process.pid),
    daemonPid: process.pid, daemonStart: readProcessStartIdentity(process.pid), waitMs: 0,
  };
  return { root, releaseDir, installation, input };
}

async function running(input: ReturnType<typeof fixture>['input']): Promise<TraexRuntimeLease> {
  const result = await acquireTraexRuntimeLease(input);
  if (result.kind !== 'granted') throw new Error(`fixture admission failed: ${result.kind}`);
  await result.lease.markRunning(process.pid, readProcessStartIdentity(process.pid));
  return result.lease;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('coarse-stamp collision is closed by in-lock byte re-verification', () => {
  it('admits the formatted variant when stamps and bytes are both real (positive control)', async () => {
    const f = fixture();
    await running(f.input);
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    const next = await acquireTraexRuntimeLease(f.input);
    expect(next.kind).toBe('granted');
  });

  it.each(['running', 'requested'] as const)(
    'blocks a same-length helper rewrite on the %s snapshot when its full stamp is frozen',
    async (side) => {
      const f = fixture();
      const old = await running(f.input);
      writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
      const requested = await materializeTraexSnapshot({
        releaseDir: f.releaseDir,
        snapshotsRoot: join(f.root, 'snapshots'),
      });
      const targetDir = side === 'running' ? old.snapshot.dir : requested.dir;
      const targetFile = side === 'running' ? old.snapshot.helperPath! : requested.helperPath!;
      // Once armed, the seam reports the pre-mutation stamp for the target dir,
      // simulating a coarse clock that cannot see the same-length rewrite.
      let frozenStamp: string | undefined;
      const stampReader = (dir: string): string | undefined =>
        dir === targetDir && frozenStamp !== undefined
          ? frozenStamp
          : traexSnapshotFormatStamp(dir);
      let checks = 0;
      const result = await acquireTraexRuntimeLease({
        ...f.input,
        __testOnlyStampReader: stampReader,
        abort: () => {
          if (++checks === 2) {
            // Capture the pre-mutation stamp, then rewrite the helper with the
            // same byte length but different content.
            frozenStamp = traexSnapshotFormatStamp(targetDir)!;
            writeFileSync(targetFile, 'helper-X');
          }
          return undefined;
        },
      });
      expect(result.kind).toBe('blocked');
      expect(readTraexRuntimeOccupants(old.domain)).toHaveLength(1);
    },
  );

  it('does not reuse a settled byte-check result across two live occupants when the requested snapshot is rewritten between checks', async () => {
    const f = fixture();
    // Two live registrations of the SAME old formatting variant: distinct
    // occupant ids, one content-addressed snapshot dir, both attached to a real
    // live pid so neither is superseded as a starting reservation.
    const old1 = await running(f.input);
    const old2 = await running(f.input);
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    const requested = await materializeTraexSnapshot({
      releaseDir: f.releaseDir,
      snapshotsRoot: join(f.root, 'snapshots'),
    });
    const requestedDir = requested.dir;
    const requestedHelper = requested.helperPath!;
    // Reader call sequence for the requested dir:
    //   1-2: proof capture (entry + post-hash recheck, real stamps)
    //   3  : occupant 1 in-lock freshness check (bytes still unchanged)
    //   4  : occupant 2 in-lock freshness check -> mutate now and freeze stamp
    let bReads = 0;
    let mutated = false;
    let frozenB: string | undefined;
    const stampReader = (dir: string): string | undefined => {
      if (dir === requestedDir) {
        bReads += 1;
        if (bReads === 4 && !mutated) {
          mutated = true;
          frozenB = traexSnapshotFormatStamp(dir)!; // pre-mutation stamp
          writeFileSync(requestedHelper, 'helper-X'); // same length, new bytes
        }
        if (mutated) return frozenB;
      }
      return traexSnapshotFormatStamp(dir);
    };
    const result = await acquireTraexRuntimeLease({
      ...f.input,
      __testOnlyStampReader: stampReader,
    });
    expect(result.kind).toBe('blocked');
    const occupants = readTraexRuntimeOccupants(old1.domain)!;
    expect(occupants).toHaveLength(2);
    expect(old2.domain.registryPath).toBe(old1.domain.registryPath);
  });
});
