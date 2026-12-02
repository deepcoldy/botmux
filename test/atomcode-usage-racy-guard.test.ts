import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Vitest-only: these cases replay coarse-timestamp filesystem semantics
// (Apple msdosfs/FAT quantizes mtime and ctime to 2-second DOS ticks with
// ctime == mtime; 1-second granularity filesystems quantize to whole seconds;
// an NFS server's coarse clock may also lag the daemon) and clock rollback,
// which real ext4 temp dirs cannot reproduce because the kernel keeps
// nanosecond ctime. Real open/read/write/rename run against a temp directory;
// only stat timestamps and the clock are controlled.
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
  __setAtomcodeUsageMonotonicClockForTest,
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
    __setAtomcodeUsageMonotonicClockForTest(null);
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

    // T0+1.1s: an unchanged re-read verifies the retained digest and keeps
    // the coarse entry racy (coarse stamps never age out of the digest backstop).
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

  it('clock rollback with a same-stamp overwrite is caught by the retained coarse digest', () => {
    // Coarse 1s stamps stay racy for the entry's whole life. Advance the clock
    // and re-read unchanged bytes (digest verified, snapshot retained), then
    // roll the clock back to T0+0.2s and land a same-stamp same-size overwrite;
    // the digest mismatch must force a re-parse instead of serving stale 10.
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

  it('NFS server coarse clock lagging the daemon: same-stamp overwrite is re-parsed', () => {
    // An NFS server may assign 1-second-quantized timestamps from a clock that
    // lags the daemon by several seconds. The first read then sees a large
    // positive now-minus-ctime delta and the absolute window classifies the
    // fresh coarse file as stable; the coarse stamp must stay racy instead.
    const daemonT0 = alignedTime('2026-12-02T10:00:00Z', 1000);
    const serverStampNs = BigInt(daemonT0 - 5_000) * 1_000_000n;
    vi.useFakeTimers();
    vi.setSystemTime(daemonT0);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = serverStampNs;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    // Same server-side 1s quantum, same byte length (10 -> 20), content changed.
    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const snapshot = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(snapshot?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('NFS server coarse clock lag: directory cache rescans after an in-quantum bucket rename', () => {
    const daemonT0 = alignedTime('2026-12-02T10:30:00Z', 1000);
    const serverDirStampNs = BigInt(daemonT0 - 5_000) * 1_000_000n;
    vi.useFakeTimers();
    vi.setSystemTime(daemonT0);
    ctrl.pinSessionsDirStats = true;
    ctrl.dirStampNs = serverDirStampNs;

    const sessionsDir = join(root, 'sessions');
    const bucketA = join(sessionsDir, 'bucket-a');
    const bucketB = join(sessionsDir, 'bucket-b');
    mkdirSync(bucketA, { recursive: true });
    const indexPathA = join(bucketA, `${NATIVE_ID}.index`);
    const indexPathB = join(bucketB, `${NATIVE_ID}.index`);
    writeFileSync(indexPathA, JSON.stringify(indexDocument(10)));

    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // Rename inside the same server timestamp quantum; the pinned dir stamp
    // is unchanged but the cached bucket list must not be reused.
    renameSync(bucketA, bucketB);
    ctrl.sessionsReaddirCalls = 0;
    const found = findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS);
    expect(found).toBe(indexPathB);
    expect(ctrl.sessionsReaddirCalls).toBeGreaterThan(0);
  });

  it('10ms sub-second quantum with lagging server clock: file same-stamp overwrite is re-parsed', () => {
    // exFAT/FAT-ish 10 ms tick: the stamp carries a 10 ms sub-second residue
    // (not whole-second aligned) while the server clock stays 5 s behind the
    // daemon. Whole-second alignment must not be the trust boundary.
    const daemonT0 = alignedTime('2026-12-02T11:00:00Z', 1000);
    const serverStampNs = BigInt(daemonT0 - 5_000 + 10) * 1_000_000n;
    vi.useFakeTimers();
    vi.setSystemTime(daemonT0);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = serverStampNs;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const snapshot = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(snapshot?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('10ms sub-second quantum with lagging server clock: directory rename rescans', () => {
    const daemonT0 = alignedTime('2026-12-02T11:30:00Z', 1000);
    const serverDirStampNs = BigInt(daemonT0 - 5_000 + 10) * 1_000_000n;
    vi.useFakeTimers();
    vi.setSystemTime(daemonT0);
    ctrl.pinSessionsDirStats = true;
    ctrl.dirStampNs = serverDirStampNs;

    const sessionsDir = join(root, 'sessions');
    const bucketA = join(sessionsDir, 'bucket-a');
    const bucketB = join(sessionsDir, 'bucket-b');
    mkdirSync(bucketA, { recursive: true });
    const indexPathA = join(bucketA, `${NATIVE_ID}.index`);
    const indexPathB = join(bucketB, `${NATIVE_ID}.index`);
    writeFileSync(indexPathA, JSON.stringify(indexDocument(10)));

    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    renameSync(bucketA, bucketB);
    ctrl.sessionsReaddirCalls = 0;
    const found = findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS);
    expect(found).toBe(indexPathB);
    expect(ctrl.sessionsReaddirCalls).toBeGreaterThan(0);
  });

  it('fine (non-quantized) lagged stamp is digest-verified while monotonic age is young', () => {
    // Arbitrary sub-millisecond residue means the coarse-quantum classifier
    // does not fire; the monotonic young-age gate must still force content
    // verification, proving the fix does not depend on quantum enumeration.
    const daemonT0 = alignedTime('2026-12-02T12:00:00Z', 1000);
    const fineLaggedStampNs = BigInt(daemonT0 - 5_000) * 1_000_000n + 123_456_789n;
    let mono = 9_000_000;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    vi.useFakeTimers();
    vi.setSystemTime(daemonT0);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = fineLaggedStampNs;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    // Monotonic clock does not advance between the two reads: the entry is
    // young regardless of the 5 s wall-clock/stamp offset.
    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const snapshot = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(snapshot?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('stable high-precision stamp seals only after a post-horizon verification, then zero-reads', () => {
    // Real nanosecond stats (no pinning) + injectable monotonic clock. The
    // cold entry is unsealed; young hits digest-verify; the FIRST call past
    // the horizon still verifies content and seals the stamp; only the
    // subsequent hit takes the stat-only zero-read path.
    let mono = 7_000_000;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    writeFileSync(indexPath, JSON.stringify(indexDocument(10)));

    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    ctrl.readSyncCalls = 0;
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0); // young: digest verification

    mono += 2_050 + 250; // past the stability horizon
    ctrl.readSyncCalls = 0;
    const postHorizon = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(postHorizon?.tokens?.inputTokens).toBe(10);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0); // first post-horizon: verifies + seals

    ctrl.readSyncCalls = 0;
    const stable = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(stable?.tokens?.inputTokens).toBe(10);
    expect(ctrl.readSyncCalls).toBe(0); // sealed fine stamp: stat-only reuse
  });

  it('sparse same-stamp file overwrite inside the horizon is caught by the first post-horizon verification', () => {
    // R5 blocker 1: overwrite at mono T0+1900 with no read in between; the first
    // call at T0+2100 crosses the horizon. Age alone must not grant stat-only;
    // the post-horizon digest verification must observe the new content.
    const t0 = 10_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    // Fine (non-millisecond-aligned) pinned stamp so the coarse fallback does not fire.
    const fineStampNs = BigInt(Date.parse('2026-12-02T13:00:00Z')) * 1_000_000n + 321_987_654n;
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = fineStampNs;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    mono = t0 + 1_900;
    writeTokens(20); // same pinned stamp, same byte length
    mono = t0 + 2_100; // first call past horizon
    ctrl.readSyncCalls = 0;
    const got = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(got?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('sparse same-stamp bucket rename inside the horizon is caught by the first post-horizon rescan', () => {
    const t0 = 11_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    const fineDirStampNs = BigInt(Date.parse('2026-12-02T13:30:00Z')) * 1_000_000n + 654_321_098n;
    ctrl.pinSessionsDirStats = true;
    ctrl.dirStampNs = fineDirStampNs;

    const sessionsDir = join(root, 'sessions');
    const bucketA = join(sessionsDir, 'bucket-a');
    const bucketB = join(sessionsDir, 'bucket-b');
    mkdirSync(bucketA, { recursive: true });
    const indexPathA = join(bucketA, `${NATIVE_ID}.index`);
    const indexPathB = join(bucketB, `${NATIVE_ID}.index`);
    writeFileSync(indexPathA, JSON.stringify(indexDocument(10)));

    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    mono = t0 + 1_900;
    renameSync(bucketA, bucketB);
    mono = t0 + 2_100;
    ctrl.sessionsReaddirCalls = 0;
    const found = findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS);
    expect(found).toBe(indexPathB);
    expect(ctrl.sessionsReaddirCalls).toBeGreaterThan(0);
  });

  it('directory stat-only hit refreshes wallMs so a partial wall rollback triggers rescan', () => {
    // R5 blocker 2: after a sealed directory stat-only hit the cached wallMs
    // must advance to the last observation; otherwise a wall rollback to a
    // time still above the stale creation wallMs bypasses the rollback gate
    // and a same-stamp rename is missed.
    const wall0 = alignedTime('2026-12-02T14:00:00Z', 1000);
    vi.useFakeTimers();
    vi.setSystemTime(wall0);
    const t0 = 12_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    const fineDirStampNs = BigInt(wall0) * 1_000_000n + 111_222_333n;
    ctrl.pinSessionsDirStats = true;
    ctrl.dirStampNs = fineDirStampNs;

    const sessionsDir = join(root, 'sessions');
    const bucketA = join(sessionsDir, 'bucket-a');
    const bucketB = join(sessionsDir, 'bucket-b');
    mkdirSync(bucketA, { recursive: true });
    const indexPathA = join(bucketA, `${NATIVE_ID}.index`);
    const indexPathB = join(bucketB, `${NATIVE_ID}.index`);
    writeFileSync(indexPathA, JSON.stringify(indexDocument(10)));

    // Cold scan at wall0/mono t0: unsealed entry.
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // First post-horizon call rescans and seals (content unchanged).
    mono = t0 + 3_000;
    vi.setSystemTime(wall0 + 3_000);
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // Next hit at the same clocks: sealed stat-only.
    ctrl.sessionsReaddirCalls = 0;
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);
    expect(ctrl.sessionsReaddirCalls).toBe(0);

    // A later stat-only observation at an advanced wall time must refresh
    // wallMs to that observation.
    vi.setSystemTime(wall0 + 5_000);
    ctrl.sessionsReaddirCalls = 0;
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);
    expect(ctrl.sessionsReaddirCalls).toBe(0);

    // Partial wall rollback to wall0+4000: earlier than the last observed
    // wall0+5000 (so the refreshed wallMs fires the rollback gate), but still
    // later than the stale wallMs wall0+3000 a missing refresh would leave.
    // Plus a same-stamp rename.
    vi.setSystemTime(wall0 + 4_000);
    renameSync(bucketA, bucketB);
    ctrl.sessionsReaddirCalls = 0;
    const found = findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS);
    expect(found).toBe(indexPathB);
    expect(ctrl.sessionsReaddirCalls).toBeGreaterThan(0);
  });

  it('a changed directory stamp does not inherit the old entry seal; new stamp starts unsealed', () => {
    // R6 blocker 1: after the sessions/ stamp changes A -> B, the post-readdir
    // seal must not inherit the OLD entry's verifiedMono (which would seal B
    // immediately). A same-stamp rename under B must then force a rescan.
    const t0 = 13_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    const stampA = BigInt(Date.parse('2026-12-02T15:00:00Z')) * 1_000_000n + 111_111_111n;
    const stampB = BigInt(Date.parse('2026-12-02T15:01:00Z')) * 1_000_000n + 222_222_222n;
    ctrl.pinSessionsDirStats = true;
    ctrl.dirStampNs = stampA;

    const sessionsDir = join(root, 'sessions');
    const bucketA = join(sessionsDir, 'bucket-a');
    const bucketB = join(sessionsDir, 'bucket-b');
    mkdirSync(bucketA, { recursive: true });
    const indexPathA = join(bucketA, `${NATIVE_ID}.index`);
    const indexPathB = join(bucketB, `${NATIVE_ID}.index`);
    writeFileSync(indexPathA, JSON.stringify(indexDocument(10)));

    // Cold scan under stamp A: unsealed.
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // Stamp changes to B after the horizon; the rescan must build an unsealed
    // entry for B (R6 wrongly inherited A's age and sealed B immediately).
    ctrl.dirStampNs = stampB;
    mono = t0 + 3_000;
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS)).toBe(indexPathA);

    // Same stamp B across a rename, shortly after: a sealed B would serve the
    // stale bucket list stat-only and resolve null.
    mono = t0 + 3_100;
    renameSync(bucketA, bucketB);
    ctrl.sessionsReaddirCalls = 0;
    const found = findAtomcodeSessionIndexPath(root, WIRE_ID, CWDS);
    expect(found).toBe(indexPathB);
    expect(ctrl.sessionsReaddirCalls).toBeGreaterThan(0);
  });

  it('a sealed file unseals after a young wall-rollback digest match, so a later overwrite is re-parsed', () => {
    // R6 blocker 2: a sealed entry whose wall clock rolls back triggers a
    // digest verification; if that verification is young (mono age < horizon)
    // the entry must be unsealed, otherwise a subsequent same-stamp overwrite
    // is served stat-only as stale content.
    const wall0 = alignedTime('2026-12-02T16:00:00Z', 1000);
    vi.useFakeTimers();
    vi.setSystemTime(wall0);
    const t0 = 14_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    const fineStamp = BigInt(wall0) * 1_000_000n + 222_333_444n;
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = fineStamp;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    // Post-horizon verification seals the entry.
    mono = t0 + 3_000;
    vi.setSystemTime(wall0 + 3_000);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);
    // Sealed stat-only observation.
    ctrl.readSyncCalls = 0;
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);
    expect(ctrl.readSyncCalls).toBe(0);

    // Partial wall rollback + only 100 ms monotonic advance: digest matches
    // unchanged content but the verification is young -> must unseal.
    mono = t0 + 3_100;
    vi.setSystemTime(wall0 + 2_100);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    // Same new stability period: same-stamp same-size overwrite 10 -> 20.
    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const got = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(got?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('long-sealed file reopens the stability period on any observed wall rollback', () => {
    // R7 blocker 1: after a long sealed/stat-only interval the old stability
    // start is far past the horizon; a wall rollback digest match must reset
    // the period unconditionally instead of re-sealing from the old age.
    const wall0 = alignedTime('2026-12-02T17:00:00Z', 1000);
    vi.useFakeTimers();
    vi.setSystemTime(wall0);
    const t0 = 15_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = BigInt(wall0) * 1_000_000n + 333_444_555n;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    mono = t0 + 3_000;
    vi.setSystemTime(wall0 + 3_000);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10); // seal

    mono = t0 + 10_000;
    vi.setSystemTime(wall0 + 10_000);
    ctrl.readSyncCalls = 0;
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);
    expect(ctrl.readSyncCalls).toBe(0); // long sealed stat-only interval

    mono = t0 + 10_100;
    vi.setSystemTime(wall0 + 9_000); // rollback below high-water wall0+10000
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10); // rollback verify

    writeTokens(20); // same pinned stamp, same size
    ctrl.readSyncCalls = 0;
    const got = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(got?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('non-fresh TTL observations advance the wall high-water for later rollback detection', () => {
    // R7 blocker 2: a fresh:false TTL hit must maintain wallMs high-water; a
    // later partial rollback (below the TTL-observed wall but above the seal
    // wall) must be detected on the next fresh read.
    const wall0 = alignedTime('2026-12-02T18:00:00Z', 1000);
    vi.useFakeTimers();
    vi.setSystemTime(wall0);
    const t0 = 16_000_000;
    let mono = t0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);
    ctrl.pinIndexStats = true;
    ctrl.fileStampNs = BigInt(wall0) * 1_000_000n + 444_555_666n;

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    const writeTokens = (input: number) => writeFileSync(indexPath, JSON.stringify(indexDocument(input)));

    writeTokens(10);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);

    mono = t0 + 3_000;
    vi.setSystemTime(wall0 + 3_000);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10); // seal

    vi.setSystemTime(wall0 + 3_500); // 500 ms TTL observation
    expect(readAtomcodeUsage(indexPath, WIRE_ID, false)?.tokens?.inputTokens).toBe(10);

    vi.setSystemTime(wall0 + 3_400); // partial rollback below TTL high-water
    writeTokens(20);
    ctrl.readSyncCalls = 0;
    const got = readAtomcodeUsage(indexPath, WIRE_ID, true);
    expect(got?.tokens?.inputTokens).toBe(20);
    expect(ctrl.readSyncCalls).toBeGreaterThan(0);
  });

  it('continuous young fresh polling keeps the stability start and eventually zero-reads', () => {
    // R7 performance issue: ordinary young digest checks must not slide the
    // stability start forever. At 1 Hz-style monotonic phases the period
    // reaches the horizon, seals, and the next hit is stat-only (readSync=0).
    let mono = 0;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);

    const bucketDir = join(root, 'sessions', 'bucket01');
    mkdirSync(bucketDir, { recursive: true });
    const indexPath = join(bucketDir, `${NATIVE_ID}.index`);
    writeFileSync(indexPath, JSON.stringify(indexDocument(10)));

    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10); // cold

    for (const m of [1_000, 2_000, 3_000]) {
      mono = m;
      ctrl.readSyncCalls = 0;
      expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);
      expect(ctrl.readSyncCalls).toBeGreaterThan(0); // pre-seal verification
    }

    // The mono=3000 verification sealed the stamp (start=0, age 3000 >= H).
    ctrl.readSyncCalls = 0;
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(10);
    expect(ctrl.readSyncCalls).toBe(0); // sealed stat-only under continuous polling
  });
});
