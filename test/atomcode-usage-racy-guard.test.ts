import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Vitest-only: these cases replay coarse-timestamp filesystem semantics
// (Apple msdosfs/FAT quantizes mtime and ctime to 2-second DOS ticks with
// ctime == mtime; 1-second granularity filesystems quantize to whole seconds)
// and clock rollback, which real ext4 temp dirs cannot reproduce because the
// kernel keeps nanosecond ctime. Real open/read/write/rename run against a
// temp directory; only stat timestamps and the clock are controlled.
const ctrl = vi.hoisted(() => ({
  pinIndexStats: false,
  pinSessionsDirStats: false,
  fileStampNs: 0n,
  dirStampNs: 0n,
  readSyncCalls: 0,
  sessionsReaddirCalls: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const pinTimestamps = (stats: unknown, stampNs: bigint) => {
    const s = stats as { mtimeNs: bigint; ctimeNs: bigint };
    s.mtimeNs = stampNs;
    s.ctimeNs = stampNs;
    return stats;
  };
  return {
    ...actual,
    lstatSync: ((path: unknown, options?: unknown) => {
      const stats = (actual.lstatSync as any)(path, options);
      if ((options as { bigint?: boolean } | undefined)?.bigint) {
        const p = String(path);
        if (ctrl.pinSessionsDirStats && p.endsWith('/sessions')) {
          return pinTimestamps(stats, ctrl.dirStampNs);
        }
        if (ctrl.pinIndexStats && /\.index$/.test(p)) {
          return pinTimestamps(stats, ctrl.fileStampNs);
        }
      }
      return stats;
    }) as typeof actual.lstatSync,
    fstatSync: ((fd: number, options?: unknown) => {
      const stats = (actual.fstatSync as any)(fd, options);
      if ((options as { bigint?: boolean } | undefined)?.bigint && ctrl.pinIndexStats) {
        return pinTimestamps(stats, ctrl.fileStampNs);
      }
      return stats;
    }) as typeof actual.fstatSync,
    readdirSync: ((path: unknown, options?: unknown) => {
      if (String(path).endsWith('/sessions')) ctrl.sessionsReaddirCalls += 1;
      return (actual.readdirSync as any)(path, options);
    }) as typeof actual.readdirSync,
    readSync: ((...args: unknown[]) => {
      ctrl.readSyncCalls += 1;
      return (actual.readSync as any)(...args);
    }) as typeof actual.readSync,
  };
});

import {
  __resetAtomcodeUsageCacheForTest,
  findAtomcodeSessionIndexPath,
  readAtomcodeUsage,
} from '../src/services/atomcode-usage.js';

const NATIVE_ID = '768dcd96-0438-470a-a4f8-557d90bf450b';
const WIRE_ID = `acp-${NATIVE_ID}`;
const CWDS = '/tmp/atomcode-proj';

/** A fixed instant aligned to `quantumMs` (epoch-ms multiple of the quantum). */
function alignedTime(iso: string, quantumMs: number): number {
  return Math.floor(Date.parse(iso) / quantumMs) * quantumMs;
}

function indexDocument(input: number): Record<string, unknown> {
  return {
    v: 1,
    id: NATIVE_ID,
    working_dir: CWDS,
    turn_stats: [
      {
        turn_id: 1,
        used_tokens: input,
        ctx_window: 10000,
        model_usage: [
          { provider_id: 'p', model_id: 'm1', tokens: { input, output: 10, cached_input: 0 } },
        ],
      },
    ],
  };
}

describe('AtomCode usage cache: coarse timestamp quanta and clock rollback', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-racy-guard-'));
    __resetAtomcodeUsageCacheForTest();
    ctrl.pinIndexStats = false;
    ctrl.pinSessionsDirStats = false;
    ctrl.fileStampNs = 0n;
    ctrl.dirStampNs = 0n;
    ctrl.readSyncCalls = 0;
    ctrl.sessionsReaddirCalls = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetAtomcodeUsageCacheForTest();
    rmSync(root, { recursive: true, force: true });
  });

  it('FAT 2-second quantum: a same-size in-quantum overwrite is re-parsed instead of serving the stale cache', () => {
    // Apple msdosfs floors DOS timestamps to 2-second ticks and sets
    // ctime == mtime, so all five stamp fields can stay identical across an
    // overwrite that happens inside one quantum.
    const t0 = alignedTime('2026-12-02T08:00:00Z', 2000);
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = BigInt(t0) * 1_000_000n; // second-aligned ns, zero sub-second

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    // T0+1.1s: past the old 1050ms coarse window but still inside the 2050ms
    // guard that must cover the 2s FAT tick. The unchanged read ages the entry
    // without dropping the racy digest.
    vi.setSystemTime(t0 + 1100);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    // T0+1.2s: same 2s quantum, same byte length (10 -> 20), content changed.
    vi.setSystemTime(t0 + 1200);
    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const snapshot = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(snapshot?.tokens?.inputTokens).toBe(20);
    // The stale fast path would issue zero file reads; the digest mismatch /
    // full re-parse must read the new bytes.
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('clock rollback after the racy window aged out re-checks racy on the file hit and re-parses', () => {
    // 1-second-granularity FS: the entry ages to racy=false at T0+2.1s (past
    // both 1050ms and 2050ms windows, digest dropped); the clock then rolls
    // back to T0+0.2s and a same-stamp same-size overwrite lands. Trusting the
    // historical racy=false would serve the old snapshot with zero reads.
    const t0 = alignedTime('2026-12-02T09:00:00Z', 1000);
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = BigInt(t0) * 1_000_000n;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    vi.setSystemTime(t0 + 2100);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    vi.setSystemTime(t0 + 200); // backward step back inside the racy window
    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const snapshot = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(snapshot?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('clock rollback makes the directory cache re-scan after an in-quantum bucket rename', () => {
    // The sessions/ directory stamp is quantized the same way. After the
    // cached bucket list ages to non-racy, a clock rollback plus a rename
    // bucket-a -> bucket-b inside one quantum leaves the pinned dir stamp
    // unchanged; reusing the cached list would miss the renamed bucket and
    // resolve to null even though the index exists under bucket-b.
    const t0 = alignedTime('2026-12-02T09:30:00Z', 1000);
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    ctrl.pinSessionsDirStats = true;
    ctrl.dirStampNs = BigInt(t0) * 1_000_000n;

    const sessionsDir = join(root, 'sessions');
    const bucketA = join(sessionsDir, 'bucket-a');
    const bucketB = join(sessionsDir, 'bucket-b');
    mkdirSync(bucketA, { recursive: true });
    const indexPathA = join(bucketA, `${NATIVE_ID}.index`);
    const indexPathB = join(bucketB, `${NATIVE_ID}.index`);
    writeFileSync(indexPathA, JSON.stringify(indexDocument(10)));

    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // Age the directory cache entry to racy=false.
    vi.setSystemTime(t0 + 2100);
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // Roll the clock back and rename the bucket inside the same quantum.
    vi.setSystemTime(t0 + 200);
    renameSync(bucketA, bucketB);
    ctrl.sessionsReaddirCalls = 0;
    const found = findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS);
    expect(found).toBe(indexPathB);
    expect(ctrl.sessionsReaddirCalls).toBeGreaterThan(0);
  });
});
