import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  promises as fsPromises,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __getAtomcodeSessionsCacheStatsForTest,
  __setAtomcodeSessionsNowForTest,
  __setAtomcodeSessionsReadHookForTest,
  atomcodeResumeTargetExists,
  discoverAtomcodeSessions,
  resetAtomcodeSessionsCacheForTests,
} from '../src/services/atomcode-sessions.js';

const BUCKET_A = 'bucket-alpha';
const BUCKET_B = 'bucket-beta';
const SESS_1 = '11111111-1111-4111-8111-111111111111';
const SESS_2 = '22222222-2222-4222-8222-222222222222';
const SESS_3 = '33333333-3333-4333-8333-333333333333';

let root: string;
let dataDir: string;
let workDir: string;
let otherDir: string;
let prevAtomcodeHome: string | undefined;

/** Fixed past timestamp well beyond STABILITY_HORIZON_MS for settled fixtures. */
function settledTime(offsetMs = 0): Date {
  return new Date(Date.now() - 60_000 + offsetMs);
}

function makeIndexJson(
  nativeId: string,
  cwd: string,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    v: 1,
    id: nativeId,
    name: 'Default index name',
    user_renamed: false,
    ai_named: false,
    owner: 'native',
    origin: 'manual',
    working_dir: cwd,
    created_at: 1_795_849_900_000,
    updated_at: 1_795_849_905_000,
    turn_count: 1,
    message_count: 3,
    turn_stats: [],
    format_version: 15,
    ...overrides,
  });
}

function makeEventsNdjson(
  nativeId: string,
  cwd: string,
  userMessages: readonly string[] = ['Initial user prompt'],
): string {
  const lines: string[] = [
    JSON.stringify({
      header: {
        version: 15,
        id: nativeId,
        created_at: 1_795_849_900_000,
        cwd,
      },
    }),
  ];
  let seq = 1;
  for (const text of userMessages) {
    lines.push(JSON.stringify({
      seq: seq++,
      at: 1_795_849_900_020,
      event: { kind: 'user_message', turn: seq, text },
    }));
  }
  return `${lines.join('\n')}\n`;
}

function writeSession(opts: {
  bucket?: string;
  nativeId?: string;
  workingDir?: string;
  indexOverrides?: Record<string, unknown>;
  indexRaw?: string;
  eventsRaw?: string;
  userMessages?: readonly string[];
  mtime?: Date;
} = {}): { bucketDir: string; indexPath: string; eventsPath: string; nativeId: string; wireId: string } {
  const bucket = opts.bucket ?? BUCKET_A;
  const nativeId = opts.nativeId ?? SESS_1;
  const cwd = opts.workingDir ?? workDir;
  const bucketDir = join(dataDir, 'sessions', bucket);
  mkdirSync(bucketDir, { recursive: true });

  const indexPath = join(bucketDir, `${nativeId}.index`);
  const eventsPath = join(bucketDir, `${nativeId}.events`);

  writeFileSync(
    indexPath,
    opts.indexRaw ?? makeIndexJson(nativeId, cwd, opts.indexOverrides),
    'utf8',
  );
  writeFileSync(
    eventsPath,
    opts.eventsRaw ?? makeEventsNdjson(nativeId, cwd, opts.userMessages),
    'utf8',
  );

  if (opts.mtime) {
    utimesSync(indexPath, opts.mtime, opts.mtime);
    utimesSync(eventsPath, opts.mtime, opts.mtime);
  }

  return { bucketDir, indexPath, eventsPath, nativeId, wireId: `acp-${nativeId}` };
}

beforeEach(() => {
  __setAtomcodeSessionsReadHookForTest(undefined);
  // Fixtures pin mtime to the settled past, but ctime is kernel-managed and is
  // "now" for freshly written temp files. The horizon now gates on BOTH clocks,
  // so advance the module clock a fixed margin ahead of real wall time; the
  // dedicated horizon test overrides this clock itself.
  __setAtomcodeSessionsNowForTest(() => Date.now() + 60_000);
  resetAtomcodeSessionsCacheForTests();
  prevAtomcodeHome = process.env.ATOMCODE_HOME;
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sessions-cache-'));
  dataDir = join(root, 'atomcode-home');
  workDir = join(root, 'workspace-a');
  otherDir = join(root, 'workspace-b');
  mkdirSync(join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  process.env.ATOMCODE_HOME = dataDir;
});

afterEach(() => {
  __setAtomcodeSessionsReadHookForTest(undefined);
  __setAtomcodeSessionsNowForTest(undefined);
  vi.restoreAllMocks();
  resetAtomcodeSessionsCacheForTests();
  if (prevAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
  else process.env.ATOMCODE_HOME = prevAtomcodeHome;
  rmSync(root, { recursive: true, force: true });
});

describe('atomcode-sessions stat-cache', () => {
  it('hits cache on settled .index and .events files across repeated discovery, targetId lookups, and reset', async () => {
    const past = settledTime();
    writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      indexOverrides: { updated_at: 1_795_849_910_000, user_renamed: true, name: 'Primary Task' },
      userMessages: ['Primary prompt'],
      mtime: past,
    });
    writeSession({
      bucket: BUCKET_B,
      nativeId: SESS_2,
      workingDir: otherDir,
      indexOverrides: { updated_at: 1_795_849_900_000 },
      userMessages: ['Secondary workspace prompt'],
      mtime: past,
    });
    // BotMux-origin and corrupt index entries should also cache their skip/invalid verdicts.
    writeSession({
      bucket: BUCKET_A,
      nativeId: 'botmux-origin-sess',
      workingDir: workDir,
      userMessages: ['<user_message>BotMux managed</user_message>'],
      mtime: past,
    });
    writeSession({
      bucket: BUCKET_A,
      nativeId: 'corrupt-index-sess',
      indexRaw: '{not-json',
      mtime: past,
    });

    const openSpy = vi.spyOn(fsPromises, 'open');

    // Cold full scan: opens 4 .index files and 3 .events files (corrupt index skips events).
    const first = await discoverAtomcodeSessions({ limit: 20, dataDir });
    expect(first.map((s) => s.cliSessionId)).toEqual([`acp-${SESS_1}`, `acp-${SESS_2}`]);
    expect(openSpy).toHaveBeenCalledTimes(7);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 4,
      indexHits: 0,
      indexMisses: 4,
      eventsSize: 3,
      eventsHits: 0,
      eventsMisses: 3,
    });

    // Warm full scan: zero additional fs.open calls (including skip-cached botmux/corrupt files).
    const second = await discoverAtomcodeSessions({ limit: 20, dataDir });
    expect(second).toEqual(first);
    expect(openSpy).toHaveBeenCalledTimes(7);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 4,
      indexHits: 4,
      indexMisses: 4,
      eventsSize: 3,
      eventsHits: 3,
      eventsMisses: 3,
    });

    // Warm targeted lookup: zero additional fs.open calls.
    const targeted = await discoverAtomcodeSessions({ limit: 20, dataDir, targetId: `acp-${SESS_1}` });
    expect(targeted).toEqual([first[0]]);
    expect(openSpy).toHaveBeenCalledTimes(7);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 5,
      indexMisses: 4,
      eventsHits: 4,
      eventsMisses: 3,
    });

    // Explicit reset clears caches & counters and forces fresh reads on the next call.
    resetAtomcodeSessionsCacheForTests();
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      indexHits: 0,
      indexMisses: 0,
      eventsSize: 0,
      eventsHits: 0,
      eventsMisses: 0,
    });

    const afterReset = await discoverAtomcodeSessions({ limit: 20, dataDir, targetId: `acp-${SESS_1}` });
    expect(afterReset).toEqual([first[0]]);
    expect(openSpy).toHaveBeenCalledTimes(9);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexHits: 0,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 0,
      eventsMisses: 1,
    });
  });

  it('caches sync Tier-1 resume preflight inspections and shares cached entries with async discovery', async () => {
    const past = settledTime();
    writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      userMessages: ['Resume target prompt'],
      mtime: past,
    });

    // Cold sync preflight reads .index and .events once each.
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexHits: 0,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 0,
      eventsMisses: 1,
    });

    // Repeated sync preflight hits both caches.
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexHits: 1,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 1,
      eventsMisses: 1,
    });

    // Different workingDir reuses cached .index summary and rejects without reading .events.
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: otherDir, dataDir })).toBe(false);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 2,
      indexMisses: 1,
      eventsHits: 1,
      eventsMisses: 1,
    });

    // Async discovery after sync preflight hits .index cache, fills adoptResult on .events,
    // and preserves headerStatus for subsequent sync preflights.
    const discovered = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.title).toBe('Resume target prompt');
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 3,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 1,
      eventsMisses: 2,
    });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 4,
      indexMisses: 1,
      eventsHits: 2,
      eventsMisses: 2,
    });

    // Reverse direction: async discovery warms both .index and .events headerStatus for sync preflight!
    resetAtomcodeSessionsCacheForTests();
    const discoveredCold = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(discoveredCold).toHaveLength(1);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexHits: 0,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 0,
      eventsMisses: 1,
    });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 1,
      indexMisses: 1,
      eventsHits: 1,
      eventsMisses: 1,
    });
  });

  it('does NOT cache brand-new files within STABILITY_HORIZON_MS so same-timestamp overwrites return fresh content', async () => {
    const { stabilityHorizonMs } = __getAtomcodeSessionsCacheStatsForTest();
    expect(stabilityHorizonMs).toBeGreaterThanOrEqual(2_000);

    const baseNow = Date.now();
    __setAtomcodeSessionsNowForTest(() => baseNow);

    const indexA = makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Recent-Title-AAA' });
    const indexB = makeIndexJson(SESS_1, otherDir, { user_renamed: true, name: 'Recent-Title-BBB' });
    expect(Buffer.byteLength(indexA, 'utf8')).toBe(Buffer.byteLength(indexB, 'utf8'));

    const eventsA = makeEventsNdjson(SESS_1, workDir, ['Recent-Prompt-111']);
    const eventsB = makeEventsNdjson(SESS_1, otherDir, ['Recent-Prompt-222']);
    expect(Buffer.byteLength(eventsA, 'utf8')).toBe(Buffer.byteLength(eventsB, 'utf8'));

    const recentDate = new Date(baseNow);
    const sess = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      indexRaw: indexA,
      eventsRaw: eventsA,
      mtime: recentDate,
    });

    // First discovery + resume preflight while file mtime is within STABILITY_HORIZON_MS:
    // must NOT store entries in either cache.
    const first = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ cwd: workDir, title: 'Recent-Title-AAA' });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      indexHits: 0,
      indexMisses: 2,
      eventsSize: 0,
      eventsHits: 0,
      eventsMisses: 2,
    });

    // Overwrite both .index and .events in place with identical byte lengths and identical mtime
    // while still within the stability horizon.
    const overwriteInPlace = (filePath: string, body: string): void => {
      const fd = openSync(filePath, 'r+');
      try {
        const buf = Buffer.from(body, 'utf8');
        let off = 0;
        while (off < buf.length) {
          off += writeSync(fd, buf, off, buf.length - off, off);
        }
      } finally {
        closeSync(fd);
      }
      utimesSync(filePath, recentDate, recentDate);
    };
    overwriteInPlace(sess.indexPath, indexB);
    overwriteInPlace(sess.eventsPath, eventsB);

    // Must re-read and observe updated content immediately, still uncached.
    const second = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ cwd: otherDir, title: 'Recent-Title-BBB' });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: otherDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      indexHits: 0,
      eventsSize: 0,
      eventsHits: 0,
    });

    // Future-dated mtime (clock skew) is also rejected from caching.
    const futureDate = new Date(baseNow + 30_000);
    utimesSync(sess.indexPath, futureDate, futureDate);
    utimesSync(sess.eventsPath, futureDate, futureDate);
    await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });

    // Once wall clock advances past STABILITY_HORIZON_MS beyond file mtime (and
    // ctime, which lags baseNow by the elapsed probe time), caching activates.
    utimesSync(sess.indexPath, recentDate, recentDate);
    utimesSync(sess.eventsPath, recentDate, recentDate);
    __setAtomcodeSessionsNowForTest(() => baseNow + stabilityHorizonMs + 5_000);

    const openSpy = vi.spyOn(fsPromises, 'open');
    const settledWarmup = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(settledWarmup).toHaveLength(1);
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      eventsSize: 1,
    });

    const settledHit = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(settledHit).toEqual(settledWarmup);
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 1,
      eventsHits: 1,
    });
  });

  it('invalidates on append, atomic inode swap (same size & mtime), same-inode ctimeNs overwrite, truncation, deletion, and new sibling', async () => {
    const pinnedTime = settledTime();
    const sess = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      indexOverrides: { user_renamed: false, ai_named: false },
      userMessages: ['Initial Prompt AAA'],
      mtime: pinnedTime,
    });

    // Warm both caches.
    const s1 = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(s1[0]!.title).toBe('Initial Prompt AAA');
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);

    // 1. Append to .events (size changes) -> immediate invalidation on next inspection.
    const statsBeforeAppend = __getAtomcodeSessionsCacheStatsForTest();
    appendFileSync(
      sess.eventsPath,
      `${JSON.stringify({ seq: 99, at: 1_795_849_999_000, event: { kind: 'turn_end', turn: 1 } })}\n`,
    );
    utimesSync(sess.eventsPath, pinnedTime, pinnedTime);
    const sAfterAppend = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(sAfterAppend).toHaveLength(1);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsMisses).toBe(statsBeforeAppend.eventsMisses + 1);

    // 2. Atomic inode replacement (different inode, identical byte size & identical pinned mtime!)
    //    for both .index and .events.
    expect(Buffer.byteLength(workDir, 'utf8')).toBe(Buffer.byteLength(otherDir, 'utf8'));
    const idxBody1 = makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Atomic-Idx-11111' });
    const idxBody2 = makeIndexJson(SESS_1, otherDir, { user_renamed: true, name: 'Atomic-Idx-22222' });
    expect(Buffer.byteLength(idxBody1, 'utf8')).toBe(Buffer.byteLength(idxBody2, 'utf8'));

    const evBody1 = makeEventsNdjson(SESS_1, workDir, ['Atomic-Ev-11111']);
    const evBody2 = makeEventsNdjson(SESS_1, otherDir, ['Atomic-Ev-22222']);
    expect(Buffer.byteLength(evBody1, 'utf8')).toBe(Buffer.byteLength(evBody2, 'utf8'));

    writeFileSync(sess.indexPath, idxBody1, 'utf8');
    writeFileSync(sess.eventsPath, evBody1, 'utf8');
    utimesSync(sess.indexPath, pinnedTime, pinnedTime);
    utimesSync(sess.eventsPath, pinnedTime, pinnedTime);
    const beforeIdxIno = lstatSync(sess.indexPath, { bigint: true }).ino;
    const beforeEvIno = lstatSync(sess.eventsPath, { bigint: true }).ino;

    const sAtomic1 = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(sAtomic1[0]).toMatchObject({ cwd: workDir, title: 'Atomic-Idx-11111' });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);

    const tmpIdx = join(root, 'swap.index');
    const tmpEv = join(root, 'swap.events');
    writeFileSync(tmpIdx, idxBody2, 'utf8');
    writeFileSync(tmpEv, evBody2, 'utf8');
    utimesSync(tmpIdx, pinnedTime, pinnedTime);
    utimesSync(tmpEv, pinnedTime, pinnedTime);
    renameSync(tmpIdx, sess.indexPath);
    renameSync(tmpEv, sess.eventsPath);

    expect(lstatSync(sess.indexPath, { bigint: true }).ino).not.toBe(beforeIdxIno);
    expect(lstatSync(sess.eventsPath, { bigint: true }).ino).not.toBe(beforeEvIno);

    const sAtomic2 = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(sAtomic2[0]).toMatchObject({ cwd: otherDir, title: 'Atomic-Idx-22222' });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: otherDir, dataDir })).toBe(true);

    // 3. Same-inode, same-size, same-mtime in-place overwrite -> invalidated via ctimeNs!
    resetAtomcodeSessionsCacheForTests();
    const ipIdxA = makeIndexJson(SESS_1, workDir, { user_renamed: false, ai_named: false });
    const ipIdxB = makeIndexJson(SESS_1, otherDir, { user_renamed: false, ai_named: false });
    expect(Buffer.byteLength(ipIdxA, 'utf8')).toBe(Buffer.byteLength(ipIdxB, 'utf8'));

    const ipEvA = makeEventsNdjson(SESS_1, workDir, ['InPlace-Ev-AAA']);
    const ipEvB = makeEventsNdjson(SESS_1, otherDir, ['InPlace-Ev-BBB']);
    expect(Buffer.byteLength(ipEvA, 'utf8')).toBe(Buffer.byteLength(ipEvB, 'utf8'));

    writeFileSync(sess.indexPath, ipIdxA, 'utf8');
    writeFileSync(sess.eventsPath, ipEvA, 'utf8');
    utimesSync(sess.indexPath, pinnedTime, pinnedTime);
    utimesSync(sess.eventsPath, pinnedTime, pinnedTime);
    const beforeIdxStat = lstatSync(sess.indexPath, { bigint: true });
    const beforeEvStat = lstatSync(sess.eventsPath, { bigint: true });

    // Warm caches and confirm hits.
    const ipCold = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(ipCold[0]).toMatchObject({ cwd: workDir, title: 'InPlace-Ev-AAA' });
    const ipWarm = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(ipWarm).toEqual(ipCold);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);

    const statsBeforeInPlace = __getAtomcodeSessionsCacheStatsForTest();
    expect(statsBeforeInPlace).toMatchObject({
      indexSize: 1,
      indexHits: 2,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 2,
      eventsMisses: 1,
    });

    await new Promise((r) => setTimeout(r, 15));

    const writeSameInode = (filePath: string, body: string): void => {
      const fd = openSync(filePath, 'r+');
      try {
        const buf = Buffer.from(body, 'utf8');
        let off = 0;
        while (off < buf.length) {
          off += writeSync(fd, buf, off, buf.length - off, off);
        }
      } finally {
        closeSync(fd);
      }
      utimesSync(filePath, pinnedTime, pinnedTime);
    };
    writeSameInode(sess.indexPath, ipIdxB);
    writeSameInode(sess.eventsPath, ipEvB);

    let afterIdxStat = lstatSync(sess.indexPath, { bigint: true });
    let afterEvStat = lstatSync(sess.eventsPath, { bigint: true });
    for (
      let attempt = 0;
      attempt < 3 && (afterIdxStat.ctimeNs === beforeIdxStat.ctimeNs || afterEvStat.ctimeNs === beforeEvStat.ctimeNs);
      attempt++
    ) {
      await new Promise((r) => setTimeout(r, 25));
      utimesSync(sess.indexPath, pinnedTime, pinnedTime);
      utimesSync(sess.eventsPath, pinnedTime, pinnedTime);
      afterIdxStat = lstatSync(sess.indexPath, { bigint: true });
      afterEvStat = lstatSync(sess.eventsPath, { bigint: true });
    }

    expect(afterIdxStat.dev).toBe(beforeIdxStat.dev);
    expect(afterIdxStat.ino).toBe(beforeIdxStat.ino);
    expect(afterIdxStat.size).toBe(beforeIdxStat.size);
    expect(afterIdxStat.mtimeNs).toBe(beforeIdxStat.mtimeNs);
    expect(afterEvStat.dev).toBe(beforeEvStat.dev);
    expect(afterEvStat.ino).toBe(beforeEvStat.ino);
    expect(afterEvStat.size).toBe(beforeEvStat.size);
    expect(afterEvStat.mtimeNs).toBe(beforeEvStat.mtimeNs);

    if (afterIdxStat.ctimeNs !== beforeIdxStat.ctimeNs && afterEvStat.ctimeNs !== beforeEvStat.ctimeNs) {
      const refreshed = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
      expect(refreshed[0]).toMatchObject({ cwd: otherDir, title: 'InPlace-Ev-BBB' });
      expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
        indexMisses: statsBeforeInPlace.indexMisses + 1,
        eventsMisses: statsBeforeInPlace.eventsMisses + 1,
      });
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: otherDir, dataDir })).toBe(true);
    }

    // 4. New sibling creation is visible immediately.
    const sess2 = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_2,
      workingDir: workDir,
      indexOverrides: { updated_at: 1_795_849_999_000 },
      userMessages: ['Brand new sibling'],
      mtime: pinnedTime,
    });
    const withSibling = await discoverAtomcodeSessions({ limit: 10, dataDir });
    expect(withSibling.map((s) => s.cliSessionId)).toContain(`acp-${SESS_2}`);

    // 5. Truncating .events to 0 bytes evicts and rejects immediately.
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir })).toBe(true);
    truncateSync(sess2.eventsPath, 0);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_2}` })).toEqual([]);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir })).toBe(false);

    // 6. Deleting .index evicts and rejects immediately.
    const sess3 = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_3,
      workingDir: workDir,
      userMessages: ['To be deleted'],
      mtime: pinnedTime,
    });
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_3}` })).toHaveLength(1);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_3}`, workingDir: workDir, dataDir })).toBe(true);

    unlinkSync(sess3.indexPath);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_3}` })).toEqual([]);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_3}`, workingDir: workDir, dataDir })).toBe(false);
  });

  it('does not cache torn summaries (and evicts stale entries) when concurrent modifications occur between sigBefore and sigAfter', async () => {
    const past = settledTime();
    const sess = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      indexOverrides: { user_renamed: false, ai_named: false },
      userMessages: ['Prompt Before Mid-Read Change'],
      mtime: past,
    });

    // 1. Cold async .events read interrupted by a concurrent append -> must NOT cache torn summary.
    let armedEventsAsync = true;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind !== 'events-async' || hookPath !== sess.eventsPath || !armedEventsAsync) return;
      armedEventsAsync = false;
      appendFileSync(hookPath, `${JSON.stringify({ seq: 50, event: { kind: 'turn_end', turn: 1 } })}\n`);
      // Re-pin mtime to the settled timestamp so the horizon gate stays eligible:
      // this probe must isolate the pre/post-read signature guard, since the append
      // alone would refresh mtime to "now" and let the horizon reject the cache.
      utimesSync(hookPath, past, past);
    });

    const tornDiscover = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(tornDiscover).toHaveLength(1);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      eventsSize: 0,
      eventsMisses: 1,
    });

    // Settle mtime and re-read -> caches cleanly.
    utimesSync(sess.eventsPath, past, past);
    const cleanDiscover = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(cleanDiscover).toHaveLength(1);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexHits: 1,
      eventsSize: 1,
      eventsHits: 0,
      eventsMisses: 2,
    });

    // 2. Warm .index entry is evicted (not left stale) when a subsequent re-read sees sigBefore !== sigAfter.
    writeFileSync(
      sess.indexPath,
      makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Interim Index Name' }),
      'utf8',
    );
    utimesSync(sess.indexPath, past, past);

    let armedIndexAsync = true;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind !== 'index-async' || hookPath !== sess.indexPath || !armedIndexAsync) return;
      armedIndexAsync = false;
      // Append trailing whitespace to the SAME open inode so fstatSync(fd) observes size change!
      appendFileSync(hookPath, '   \n');
      // Keep mtime settled so the decisive rejection is the sigBefore/sigAfter guard.
      utimesSync(hookPath, past, past);
    });

    const tornIdxDiscover = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(tornIdxDiscover[0]!.title).toBe('Interim Index Name');
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(0);

    // 3. Cold sync .index and .events reads interrupted mid-read must NOT cache torn entries.
    resetAtomcodeSessionsCacheForTests();
    const sess2 = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_2,
      workingDir: workDir,
      mtime: past,
    });

    let armedIndexSync = true;
    let armedEventsSync = true;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'index-sync' && hookPath === sess2.indexPath && armedIndexSync) {
        armedIndexSync = false;
        appendFileSync(hookPath, ' \n');
        utimesSync(hookPath, past, past);
      } else if (kind === 'events-sync' && hookPath === sess2.eventsPath && armedEventsSync) {
        armedEventsSync = false;
        appendFileSync(hookPath, `${JSON.stringify({ seq: 9, event: { kind: 'turn_end', turn: 1 } })}\n`);
        utimesSync(hookPath, past, past);
      }
    });

    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      indexMisses: 1,
      eventsSize: 0,
      eventsMisses: 1,
    });

    // Once settled without mid-read writes, sync preflight caches both cleanly and subsequent call hits.
    utimesSync(sess2.indexPath, past, past);
    utimesSync(sess2.eventsPath, past, past);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexMisses: 2,
      eventsSize: 1,
      eventsMisses: 2,
    });
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 1,
      eventsHits: 1,
    });
  });

  it('fails closed with zero stale cache hit when cached .index, .events, bucket dir, sessions root, or FIFO is swapped', async () => {
    const past = settledTime();
    const sess = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      userMessages: ['Sensitive session'],
      mtime: past,
    });

    // Warm both caches on legitimate regular files.
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toHaveLength(1);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      eventsSize: 1,
    });

    // 1. Move .index outside (preserving dev/ino/size/mtimeNs/ctimeNs!) and replace with a symlink.
    const movedIndex = join(root, 'moved-outside.index');
    renameSync(sess.indexPath, movedIndex);
    symlinkSync(movedIndex, sess.indexPath);

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(0);

    // 2. Restore .index, warm caches, then move .events outside and replace with a symlink.
    unlinkSync(sess.indexPath);
    renameSync(movedIndex, sess.indexPath);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toHaveLength(1);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({ indexSize: 1, eventsSize: 1 });

    const movedEvents = join(root, 'moved-outside.events');
    renameSync(sess.eventsPath, movedEvents);
    symlinkSync(movedEvents, sess.eventsPath);

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(0);

    // 3. Restore .events, warm caches, then swap the PARENT bucket dir to a symlink.
    unlinkSync(sess.eventsPath);
    renameSync(movedEvents, sess.eventsPath);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toHaveLength(1);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);

    const outsideBucket = join(root, 'outside-bucket');
    renameSync(sess.bucketDir, outsideBucket);
    symlinkSync(outsideBucket, sess.bucketDir);

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });

    // 4. Restore bucket dir, warm caches, then swap sessions/ root itself to a symlink.
    unlinkSync(sess.bucketDir);
    renameSync(outsideBucket, sess.bucketDir);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toHaveLength(1);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);

    const sessionsRoot = join(dataDir, 'sessions');
    const outsideSessions = join(root, 'outside-sessions');
    renameSync(sessionsRoot, outsideSessions);
    symlinkSync(outsideSessions, sessionsRoot);

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
    expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBeUndefined();
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });

    // 5. Restore sessions/ root and test swapping cached .index and .events with FIFOs (non-win32).
    if (process.platform !== 'win32') {
      unlinkSync(sessionsRoot);
      renameSync(outsideSessions, sessionsRoot);
      expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toHaveLength(1);
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(true);

      unlinkSync(sess.eventsPath);
      execFileSync('mkfifo', [sess.eventsPath]);

      expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
      expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
      expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(0);

      unlinkSync(sess.indexPath);
      execFileSync('mkfifo', [sess.indexPath]);

      expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
      expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir })).toBe(false);
      expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(0);
    }
  });

  it('isolates cached summaries from caller mutations on returned ResumableSession objects', async () => {
    const past = settledTime();
    writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      indexOverrides: { user_renamed: true, name: 'Immutable Title' },
      mtime: past,
    });

    const first = await discoverAtomcodeSessions({ limit: 10, dataDir });
    expect(first).toHaveLength(1);
    const original = { ...first[0]! };

    first[0]!.cliSessionId = 'tampered-id';
    first[0]!.cwd = '/tampered/cwd';
    first[0]!.title = 'Tampered Title';
    first[0]!.lastActivityAt = 1;

    const second = await discoverAtomcodeSessions({ limit: 10, dataDir });
    expect(second).toHaveLength(1);
    expect(second[0]).toEqual(original);
    expect(second[0]).not.toBe(first[0]);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexHits: 1,
      indexMisses: 1,
      eventsHits: 1,
      eventsMisses: 1,
    });
  });

  it('invalidates cache on single-field changes to any signature component (dev, ino, size, mtimeNs, ctimeNs)', async () => {
    const past = settledTime();
    const sess = writeSession({
      bucket: BUCKET_A,
      nativeId: SESS_1,
      workingDir: workDir,
      mtime: past,
    });

    // Warm both indexMetaCache and eventsInspectCache.
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toHaveLength(1);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 1,
      indexHits: 0,
      indexMisses: 1,
      eventsSize: 1,
      eventsHits: 0,
      eventsMisses: 1,
    });

    const realLstat = fsPromises.lstat;
    const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;

    for (const field of fields) {
      const before = __getAtomcodeSessionsCacheStatsForTest();
      const lstatSpy = vi.spyOn(fsPromises, 'lstat');
      lstatSpy.mockImplementation((async (p: unknown, ...rest: unknown[]) => {
        const res = await (realLstat as (...args: unknown[]) => Promise<unknown>)(p, ...rest);
        const pathStr = String(p);
        if (
          (pathStr === sess.indexPath || pathStr === sess.eventsPath)
          && rest[0]
          && typeof rest[0] === 'object'
          && (rest[0] as { bigint?: boolean }).bigint === true
          && res
          && typeof res === 'object'
        ) {
          const base = res as Record<string, unknown>;
          const perturbedVal = (base[field] as bigint) + 1n;
          return new Proxy(base, {
            get(target, prop, receiver) {
              if (prop === field) return perturbedVal;
              const val = Reflect.get(target, prop, receiver);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
        return res;
      }) as typeof fsPromises.lstat);

      try {
        const out = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
        expect(out).toHaveLength(1);
      } finally {
        lstatSpy.mockRestore();
      }

      const after = __getAtomcodeSessionsCacheStatsForTest();
      // Every single field mismatch must trigger a cache miss on BOTH .index and .events.
      expect(after.indexMisses).toBe(before.indexMisses + 1);
      expect(after.eventsMisses).toBe(before.eventsMisses + 1);
      expect(after.indexHits).toBe(before.indexHits);
      expect(after.eventsHits).toBe(before.eventsHits);
    }
  });

  it('enforces bounded LRU eviction caps on both indexMetaCache (1024) and eventsInspectCache (512)', async () => {
    const past = settledTime();
    const bucketDir = join(dataDir, 'sessions', BUCKET_A);
    mkdirSync(bucketDir, { recursive: true });

    const { maxIndexEntries, maxEventsEntries } = __getAtomcodeSessionsCacheStatsForTest();
    expect(maxIndexEntries).toBe(1024);
    expect(maxEventsEntries).toBe(512);

    const totalFiles = maxIndexEntries + 10;
    const eventsBody = makeEventsNdjson('shared-header', workDir, ['LRU events item']);

    for (let i = 0; i < totalFiles; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      const idxPath = join(bucketDir, `${id}.index`);
      const evPath = join(bucketDir, `${id}.events`);
      writeFileSync(idxPath, makeIndexJson(id, workDir), 'utf8');
      utimesSync(idxPath, past, past);
      if (i < maxEventsEntries + 10) {
        writeFileSync(evPath, eventsBody, 'utf8');
        utimesSync(evPath, past, past);
      }
    }

    // 1. Fill eventsInspectCache to exact capacity via sync resume preflight (also populates first 512 index entries).
    for (let i = 0; i < maxEventsEntries; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${id}`, workingDir: workDir, dataDir })).toBe(true);
    }
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(maxEventsEntries);

    // Touch entry 0 so it moves to MRU; entry 1 is now the LRU victim in eventsInspectCache.
    const evHitsBeforeTouch = __getAtomcodeSessionsCacheStatsForTest().eventsHits;
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-lru-sess-0000', workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsHits).toBe(evHitsBeforeTouch + 1);

    // Insert 10 more events entries -> eventsInspectCache stays strictly capped at maxEventsEntries.
    for (let i = maxEventsEntries; i < maxEventsEntries + 10; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      expect(atomcodeResumeTargetExists({ cliSessionId: `acp-${id}`, workingDir: workDir, dataDir })).toBe(true);
    }
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(maxEventsEntries);

    // Entry 0 (touched) must still be an events cache HIT; entry 1 (untouched oldest) was evicted -> MISS!
    const evStatsBeforeCheck = __getAtomcodeSessionsCacheStatsForTest();
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-lru-sess-0000', workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsHits).toBe(evStatsBeforeCheck.eventsHits + 1);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsMisses).toBe(evStatsBeforeCheck.eventsMisses);

    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-lru-sess-0001', workingDir: workDir, dataDir })).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsMisses).toBe(evStatsBeforeCheck.eventsMisses + 1);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(maxEventsEntries);

    // 2. Fill indexMetaCache to exact maxIndexEntries via targeted discovery (entries without .events still cache .index!).
    resetAtomcodeSessionsCacheForTests();
    for (let i = 0; i < maxIndexEntries; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      await discoverAtomcodeSessions({ limit: 5, dataDir, targetId: `acp-${id}` });
    }
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(maxIndexEntries);

    // Touch entry 0 so it moves to MRU; entry 1 is now the LRU victim in indexMetaCache.
    const idxHitsBeforeTouch = __getAtomcodeSessionsCacheStatsForTest().indexHits;
    await discoverAtomcodeSessions({ limit: 5, dataDir, targetId: 'acp-lru-sess-0000' });
    expect(__getAtomcodeSessionsCacheStatsForTest().indexHits).toBe(idxHitsBeforeTouch + 1);

    // Insert 10 more index entries -> indexMetaCache stays strictly capped at maxIndexEntries.
    for (let i = maxIndexEntries; i < totalFiles; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      await discoverAtomcodeSessions({ limit: 5, dataDir, targetId: `acp-${id}` });
    }
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(maxIndexEntries);

    // Entry 0 (touched) must still be an index cache HIT; entry 1 (untouched oldest) was evicted -> MISS!
    const idxStatsBeforeCheck = __getAtomcodeSessionsCacheStatsForTest();
    await discoverAtomcodeSessions({ limit: 5, dataDir, targetId: 'acp-lru-sess-0000' });
    expect(__getAtomcodeSessionsCacheStatsForTest().indexHits).toBe(idxStatsBeforeCheck.indexHits + 1);
    expect(__getAtomcodeSessionsCacheStatsForTest().indexMisses).toBe(idxStatsBeforeCheck.indexMisses);

    await discoverAtomcodeSessions({ limit: 5, dataDir, targetId: 'acp-lru-sess-0001' });
    expect(__getAtomcodeSessionsCacheStatsForTest().indexMisses).toBe(idxStatsBeforeCheck.indexMisses + 1);
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(maxIndexEntries);
  }, 30_000);
});
