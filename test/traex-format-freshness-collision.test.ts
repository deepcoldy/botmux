/**
 * Regression for the R2 freshness gap: the in-lock `isCurrent()` used to compare
 * only dev/ino/size/mtimeNs/ctimeNs. On coarse-timestamp filesystems a
 * same-size rewrite inside one timestamp tick keeps the whole stamp identical,
 * so a rewritten snapshot could pass the final check. This file forces that
 * condition deterministically by freezing the stamp reader for the mutated
 * directory; the gate's in-lock byte re-hash must still reject the start.
 *
 * Vitest-only (vi.mock/importActual are not available in the bun leg, whose
 * selector defers this file); the byte helper itself is covered under both
 * engines in traex-installation-format-compat.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireTraexRuntimeLease } from '../src/services/traex-runtime-gate.js';
import { readTraexRuntimeOccupants } from '../src/services/traex-runtime-registry.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

// Per-directory frozen stamps simulate a coarse clock: once armed for a dir,
// the stamp reader keeps returning the pre-mutation stamp for that dir.
const mockFrozenStamps = new Map<string, string>();
// Optional hook fired after every mocked byte re-verification settles, used by
// the multi-occupant case to mutate the requested snapshot between occupants.
let mockByteCheckHook: ((dir: string, ok: boolean) => void) | undefined;

vi.mock('../src/services/traex-runtime-snapshot.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/traex-runtime-snapshot.js')>(
    '../src/services/traex-runtime-snapshot.js',
  );
  return {
    ...actual,
    traexSnapshotFormatStamp: (dir: string) => mockFrozenStamps.get(dir) ?? actual.traexSnapshotFormatStamp(dir),
    traexSnapshotBytesStillMatch: async (
      dir: string,
      expected: Parameters<typeof actual.traexSnapshotBytesStillMatch>[1],
    ) => {
      const ok = await actual.traexSnapshotBytesStillMatch(dir, expected);
      mockByteCheckHook?.(dir, ok);
      return ok;
    },
  };
});

const roots: string[] = [];
const metadata = { version: 'test', auto_update: true, note: 'two  spaces; quote " and backslash \\' };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bmx-stamp-collision-'));
  roots.push(root);
  const releaseDir = join(root, 'release');
  mkdirSync(releaseDir, { recursive: true });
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

async function running(input: ReturnType<typeof fixture>['input']) {
  const result = await acquireTraexRuntimeLease(input);
  if (result.kind !== 'granted') throw new Error(`fixture admission failed: ${result.kind}`);
  await result.lease.markRunning(process.pid, readProcessStartIdentity(process.pid));
  return result.lease;
}

afterEach(() => {
  mockFrozenStamps.clear();
  mockByteCheckHook = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('coarse-stamp collision is closed by in-lock byte re-verification', () => {
  it('mock delegation keeps the normal formatting admission working (positive control)', async () => {
    const f = fixture();
    await running(f.input);
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    const next = await acquireTraexRuntimeLease(f.input);
    expect(next.kind).toBe('granted');
  });

  it.each(['running', 'requested'] as const)(
    'blocks a same-length helper rewrite on the %s snapshot when its full stamp is frozen',
    async (side) => {
      const actual = await vi.importActual<typeof import('../src/services/traex-runtime-snapshot.js')>(
        '../src/services/traex-runtime-snapshot.js',
      );
      const f = fixture();
      const old = await running(f.input);
      writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
      const requested = await actual.materializeTraexSnapshot({
        releaseDir: f.releaseDir,
        snapshotsRoot: join(f.root, 'snapshots'),
      });
      const targetDir = side === 'running' ? old.snapshot.dir : requested.dir;
      const targetFile = side === 'running' ? old.snapshot.helperPath! : requested.helperPath!;
      let checks = 0;
      const result = await acquireTraexRuntimeLease({
        ...f.input,
        abort: () => {
          if (++checks === 2) {
            // Freeze the stamp at its pre-mutation value, then rewrite the
            // helper with the SAME byte length but different content.
            mockFrozenStamps.set(targetDir, actual.traexSnapshotFormatStamp(targetDir)!);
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
    const actual = await vi.importActual<typeof import('../src/services/traex-runtime-snapshot.js')>(
      '../src/services/traex-runtime-snapshot.js',
    );
    const f = fixture();
    // Two live old registrations of the SAME old formatting variant: distinct
    // occupant ids, same content-addressed snapshot dir, both attached to a
    // real live pid so neither is superseded as a starting reservation.
    const old1 = await running(f.input);
    const old2 = await running(f.input);
    writeFileSync(f.installation, JSON.stringify(metadata, null, 2));
    const requested = await actual.materializeTraexSnapshot({
      releaseDir: f.releaseDir,
      snapshotsRoot: join(f.root, 'snapshots'),
    });
    const requestedDir = requested.dir;
    const requestedHelper = requested.helperPath!;
    let armed = false;
    mockByteCheckHook = (dir, ok) => {
      // Fire once, right after occupant 1's first real byte verification of the
      // requested dir observed the unchanged bytes. Rewrite the helper with the
      // same length and freeze the stamp at its pre-mutation value, so occupant
      // 2's stamp fast-path passes but a fresh byte hash would catch the change.
      if (!armed && dir === requestedDir && ok) {
        armed = true;
        mockFrozenStamps.set(requestedDir, actual.traexSnapshotFormatStamp(requestedDir)!);
        writeFileSync(requestedHelper, 'helper-X');
      }
    };
    const result = await acquireTraexRuntimeLease({ ...f.input });
    expect(result.kind).toBe('blocked');
    const occupants = readTraexRuntimeOccupants(old1.domain)!;
    expect(occupants).toHaveLength(2);
    expect(old2.domain.registryPath).toBe(old1.domain.registryPath);
  });
});
