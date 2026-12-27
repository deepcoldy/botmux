import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __getAtomcodeSessionsCacheRetentionForTest,
  __getAtomcodeSessionsCacheStatsForTest,
  __setAtomcodeSessionsNowForTest,
  __setAtomcodeSessionsReadHookForTest,
  atomcodeResumeTargetExists,
  discoverAtomcodeSessions,
  resetAtomcodeSessionsCacheForTests,
} from '../src/services/atomcode-sessions.js';

vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    readSync: vi.fn(actual.readSync),
    lstatSync: vi.fn(actual.lstatSync),
    fstatSync: vi.fn(actual.fstatSync),
  };
});

const SESS_1 = '11111111-1111-4111-8111-111111111111';
const SESS_2 = '22222222-2222-4222-8222-222222222222';
const BUCKET_A = 'bucket-alpha';
const BUCKET_B = 'bucket-beta';

let root: string;
let dataDir: string;
let workDir: string;
let prevAtomcodeHome: string | undefined;

function settledTime(): Date {
  return new Date(Date.now() - 60_000);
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
    message_count: 3,
    turn_stats: [],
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

  const mtime = opts.mtime ?? settledTime();
  utimesSync(indexPath, mtime, mtime);
  utimesSync(eventsPath, mtime, mtime);

  return { bucketDir, indexPath, eventsPath, nativeId, wireId: `acp-${nativeId}` };
}

function referenceTruncateTitle(text: string): string {
  const norm = text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
  if (!norm) return '';
  const chars = Array.from(norm);
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : norm;
}

beforeEach(() => {
  __setAtomcodeSessionsReadHookForTest(undefined);
  __setAtomcodeSessionsNowForTest(() => Date.now() + 60_000);
  resetAtomcodeSessionsCacheForTests();
  prevAtomcodeHome = process.env.ATOMCODE_HOME;
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sessions-hardening-'));
  dataDir = join(root, 'atomcode-home');
  workDir = join(root, 'workspace-a');
  mkdirSync(join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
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

describe('Group A: parent-directory symlink TOCTOU hardening', () => {
  it('rejects sync index read and refuses to cache when bucketDir is swapped to an outside symlink mid-read', () => {
    const sess = writeSession({
      nativeId: SESS_1,
      indexOverrides: { user_renamed: true, name: 'Real Bucket Title' },
    });
    const outsideBucket = join(root, 'outside-bucket');
    mkdirSync(outsideBucket, { recursive: true });
    writeFileSync(
      join(outsideBucket, `${SESS_1}.index`),
      makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Outside Title' }),
      'utf8',
    );
    writeFileSync(
      join(outsideBucket, `${SESS_1}.events`),
      makeEventsNdjson(SESS_1, workDir, ['Outside prompt']),
      'utf8',
    );

    const movedOld = join(root, 'moved-old-bucket');
    let swapped = false;
    let lstatBucketCallsAfterSwap = 0;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'index-sync' && hookPath === sess.indexPath && !swapped) {
        swapped = true;
        renameSync(sess.bucketDir, movedOld);
        symlinkSync(outsideBucket, sess.bucketDir);
      }
    });
    const realLstatSync = vi.mocked(nodeFs.lstatSync).getMockImplementation() as (
      p: unknown,
      opts?: unknown,
    ) => unknown;
    vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((p: unknown, opts?: unknown) => {
      if (swapped && String(p) === sess.bucketDir) {
        lstatBucketCallsAfterSwap += 1;
      }
      return realLstatSync(p, opts);
    }) as typeof nodeFs.lstatSync);

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(false);
    expect(swapped).toBe(true);
    // Exactly one post-read parent verification on bucketDir inside readAtomcodeIndexSync;
    // must never proceed to checkAtomcodeEventsHeaderSync.
    expect(lstatBucketCallsAfterSwap).toBe(1);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });
  });

  it('rejects sync events read and refuses to cache when bucketDir is swapped to a symlink mid-read', () => {
    const sess = writeSession({ nativeId: SESS_1 });
    const outsideBucket = join(root, 'outside-bucket-ev');
    mkdirSync(outsideBucket, { recursive: true });
    writeFileSync(
      join(outsideBucket, `${SESS_1}.events`),
      makeEventsNdjson(SESS_1, workDir, ['Outside events']),
      'utf8',
    );

    const movedOld = join(root, 'moved-old-bucket-ev');
    let swapped = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'events-sync' && hookPath === sess.eventsPath && !swapped) {
        swapped = true;
        renameSync(sess.bucketDir, movedOld);
        symlinkSync(outsideBucket, sess.bucketDir);
      }
    });

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(false);
    expect(swapped).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(0);
    // Swapping bucketDir must also evict the earlier cached index under that bucket.
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(0);
  });

  it('stays inconclusive (undefined) and evicts caches when sessionsRoot is swapped to a symlink during sync read', () => {
    const sess = writeSession({ nativeId: SESS_1 });
    const sessionsRoot = join(dataDir, 'sessions');
    const outsideSessions = join(root, 'outside-sessions');
    mkdirSync(join(outsideSessions, BUCKET_A), { recursive: true });
    writeFileSync(
      join(outsideSessions, BUCKET_A, `${SESS_1}.index`),
      makeIndexJson(SESS_1, workDir),
      'utf8',
    );
    writeFileSync(
      join(outsideSessions, BUCKET_A, `${SESS_1}.events`),
      makeEventsNdjson(SESS_1, workDir),
      'utf8',
    );

    const movedSessions = join(root, 'moved-sessions-sync');
    let swapped = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'events-sync' && hookPath === sess.eventsPath && !swapped) {
        swapped = true;
        renameSync(sessionsRoot, movedSessions);
        symlinkSync(outsideSessions, sessionsRoot);
      }
    });

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBeUndefined();
    expect(swapped).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });
  });

  it('fails closed and never caches when bucketDir or sessionsRoot is swapped to a symlink during async index/events reads', async () => {
    // 1. bucketDir swap during index-async
    const sess1 = writeSession({ nativeId: SESS_1 });
    const outsideBucket = join(root, 'outside-async-bucket');
    mkdirSync(outsideBucket, { recursive: true });
    writeFileSync(
      join(outsideBucket, `${SESS_1}.index`),
      makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Escaped Title' }),
      'utf8',
    );
    writeFileSync(
      join(outsideBucket, `${SESS_1}.events`),
      makeEventsNdjson(SESS_1, workDir, ['Escaped prompt']),
      'utf8',
    );

    const movedBucket = join(root, 'moved-async-bucket');
    let swappedIdx = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'index-async' && hookPath === sess1.indexPath && !swappedIdx) {
        swappedIdx = true;
        renameSync(sess1.bucketDir, movedBucket);
        symlinkSync(outsideBucket, sess1.bucketDir);
      }
    });

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
    expect(swappedIdx).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });

    // 2. bucketDir swap during events-async
    resetAtomcodeSessionsCacheForTests();
    rmSync(sess1.bucketDir, { recursive: true, force: true });
    const sess2 = writeSession({ nativeId: SESS_2 });
    const movedBucket2 = join(root, 'moved-async-bucket-2');
    let swappedEv = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'events-async' && hookPath === sess2.eventsPath && !swappedEv) {
        swappedEv = true;
        renameSync(sess2.bucketDir, movedBucket2);
        symlinkSync(outsideBucket, sess2.bucketDir);
      }
    });

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_2}` })).toEqual([]);
    expect(swappedEv).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });

    // 3. sessionsRoot swap during events-async
    resetAtomcodeSessionsCacheForTests();
    rmSync(sess2.bucketDir, { recursive: true, force: true });
    const sess3 = writeSession({ nativeId: SESS_1 });
    const sessionsRoot = join(dataDir, 'sessions');
    const outsideSessions = join(root, 'outside-async-sessions');
    mkdirSync(join(outsideSessions, BUCKET_A), { recursive: true });
    const movedSessions = join(root, 'moved-async-sessions');
    let swappedRoot = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'events-async' && hookPath === sess3.eventsPath && !swappedRoot) {
        swappedRoot = true;
        renameSync(sessionsRoot, movedSessions);
        symlinkSync(outsideSessions, sessionsRoot);
      }
    });

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
    expect(swappedRoot).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });
  });

  it('blocks pre-open bucketDir symlink swap that O_NOFOLLOW alone cannot catch', async () => {
    // Reproduces the real TOCTOU race between pre-open lstat and fs.open():
    // bucketDir is swapped to an outside directory containing a legitimate
    // regular file immediately before fs.open() runs, so O_NOFOLLOW opens the
    // outside file. Post-open parent verification must still reject it and
    // avoid poisoning indexMetaCache.
    const sess = writeSession({
      nativeId: SESS_1,
      indexOverrides: { user_renamed: true, name: 'Legit Inside Title' },
    });
    const outsideBucket = join(root, 'outside-preopen-bucket');
    mkdirSync(outsideBucket, { recursive: true });
    const past = settledTime();
    const outsideIdx = join(outsideBucket, `${SESS_1}.index`);
    const outsideEv = join(outsideBucket, `${SESS_1}.events`);
    writeFileSync(
      outsideIdx,
      makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Attacker Escaped Title' }),
      'utf8',
    );
    writeFileSync(outsideEv, makeEventsNdjson(SESS_1, workDir, ['Attacker prompt']), 'utf8');
    utimesSync(outsideIdx, past, past);
    utimesSync(outsideEv, past, past);

    const movedBucket = join(root, 'moved-preopen-bucket');
    const realOpen = fsPromises.open.bind(fsPromises);
    let swappedBeforeOpen = false;
    vi.spyOn(fsPromises, 'open').mockImplementation((async (p, flags, mode) => {
      if (String(p) === sess.indexPath && !swappedBeforeOpen) {
        swappedBeforeOpen = true;
        renameSync(sess.bucketDir, movedBucket);
        symlinkSync(outsideBucket, sess.bucketDir);
      }
      return realOpen(p, flags, mode);
    }) as typeof fsPromises.open);

    let readCompleted = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'index-async' && hookPath === sess.indexPath) {
        readCompleted = true;
      }
    });

    const rows = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(swappedBeforeOpen).toBe(true);
    expect(rows).toEqual([]);
    // Post-open parent verification in readAtomcodeIndexAsync must abort BEFORE
    // reading the outside file's contents.
    expect(readCompleted).toBe(false);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });
  });
});

describe('Group B: concurrent torn-read preflight conservatism', () => {
  it('returns undefined (inconclusive) instead of false when sync .index read observes torn partial JSON during concurrent rewrite', () => {
    const partialJson = '{"v":1,"id":"' + SESS_1;
    const fullJson = makeIndexJson(SESS_1, workDir, { user_renamed: true, name: 'Rewritten Index' });
    const sess = writeSession({
      nativeId: SESS_1,
      indexRaw: partialJson,
    });

    let rewrote = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'index-sync' && hookPath === sess.indexPath && !rewrote) {
        rewrote = true;
        // Simulate concurrent writer finishing the rewrite on the same inode.
        const fd = nodeFs.openSync(hookPath, 'r+');
        try {
          nodeFs.writeSync(fd, Buffer.from(fullJson, 'utf8'), 0, Buffer.byteLength(fullJson, 'utf8'), 0);
        } finally {
          nodeFs.closeSync(fd);
        }
      }
    });

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBeUndefined();
    expect(rewrote).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest().indexSize).toBe(0);

    // Retry after concurrent writer completes -> definitively true.
    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(true);
  });

  it('returns undefined (inconclusive) instead of false when sync .events read observes an unterminated header during concurrent rewrite', () => {
    const partialHeader = JSON.stringify({
      header: { version: 15, id: SESS_1, created_at: 1_795_849_900_000 },
    }); // missing trailing '\n' while writer is mid-flush
    const sess = writeSession({
      nativeId: SESS_1,
      eventsRaw: partialHeader,
    });

    let finishedWrite = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'events-sync' && hookPath === sess.eventsPath && !finishedWrite) {
        finishedWrite = true;
        appendFileSync(hookPath, '\n');
      }
    });

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBeUndefined();
    expect(finishedWrite).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest().eventsSize).toBe(0);

    // Retry once header line is flushed -> definitively true.
    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(true);
  });

  it('returns undefined (inconclusive) when .index or .events is truncated to 0 bytes right after lstatSync / before readSync', () => {
    const sess = writeSession({ nativeId: SESS_1 });
    const fullIndex = makeIndexJson(SESS_1, workDir);
    const fullEvents = makeEventsNdjson(SESS_1, workDir);

    const realOpen = vi.mocked(nodeFs.openSync).getMockImplementation() as (
      p: unknown,
      flags?: unknown,
      mode?: unknown,
    ) => number;

    // 1. Truncate .index to 0 bytes right before openSync (stBefore.size === 0n).
    let truncatedIdx = false;
    const openSpy = vi.spyOn(nodeFs, 'openSync').mockImplementation(((p: unknown, flags?: unknown, mode?: unknown) => {
      if (!truncatedIdx && String(p) === sess.indexPath) {
        truncatedIdx = true;
        truncateSync(sess.indexPath, 0);
      }
      return realOpen(p, flags, mode);
    }) as typeof nodeFs.openSync);

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBeUndefined();
    expect(truncatedIdx).toBe(true);
    openSpy.mockRestore();

    // Restore .index and simulate truncation right before readSync on .events (bytesReadAny === 0).
    writeFileSync(sess.indexPath, fullIndex, 'utf8');
    utimesSync(sess.indexPath, settledTime(), settledTime());

    const realRead = vi.mocked(nodeFs.readSync).getMockImplementation() as (
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | bigint | null,
    ) => number;
    let truncatedEvOnRead = false;
    let eventsReadCount = 0;
    const readSpy = vi.spyOn(nodeFs, 'readSync').mockImplementation(((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | bigint | null,
    ) => {
      eventsReadCount += 1;
      // Call 1 reads .index, call 2 hits EOF on .index, call 3 is first read on .events.
      if (!truncatedEvOnRead && eventsReadCount === 3) {
        truncatedEvOnRead = true;
        truncateSync(sess.eventsPath, 0);
      }
      return realRead(fd, buffer, offset, length, position);
    }) as typeof nodeFs.readSync);

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBeUndefined();
    expect(truncatedEvOnRead).toBe(true);
    readSpy.mockRestore();

    // Restore .events and verify static corrupt/blank-header files still return deterministic false.
    writeFileSync(sess.eventsPath, '\n', 'utf8');
    utimesSync(sess.eventsPath, settledTime(), settledTime());
    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(false);

    writeFileSync(sess.eventsPath, fullEvents, 'utf8');
    writeFileSync(sess.indexPath, '{corrupt', 'utf8');
    utimesSync(sess.indexPath, settledTime(), settledTime());
    utimesSync(sess.eventsPath, settledTime(), settledTime());
    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(false);
  });

  it('keeps backward-compatible true (uncached) when valid .index/.events receives a benign trailing append during sync read', () => {
    const past = settledTime();
    const sess = writeSession({ nativeId: SESS_1, mtime: past });

    let appendedIdx = false;
    let appendedEv = false;
    __setAtomcodeSessionsReadHookForTest((kind, hookPath) => {
      if (kind === 'index-sync' && hookPath === sess.indexPath && !appendedIdx) {
        appendedIdx = true;
        appendFileSync(hookPath, ' \n');
        utimesSync(hookPath, past, past);
      } else if (kind === 'events-sync' && hookPath === sess.eventsPath && !appendedEv) {
        appendedEv = true;
        appendFileSync(hookPath, `${JSON.stringify({ seq: 99, event: { kind: 'turn_end', turn: 1 } })}\n`);
        utimesSync(hookPath, past, past);
      }
    });

    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(true);
    expect(appendedIdx).toBe(true);
    expect(appendedEv).toBe(true);
    expect(__getAtomcodeSessionsCacheStatsForTest()).toMatchObject({
      indexSize: 0,
      eventsSize: 0,
    });
  });
});

describe('Group C: bounded Phase-1 concurrency and multi-bucket ambiguity fail-closed', () => {
  it('caps in-flight readdir (<= 8) and lstat (<= 16) concurrency in full scan and targeted lookup', async () => {
    const bucketCount = 20;
    const filesPerBucket = 4;
    for (let b = 0; b < bucketCount; b++) {
      const bucket = `bucket-${String(b).padStart(2, '0')}`;
      for (let f = 0; f < filesPerBucket; f++) {
        writeSession({
          bucket,
          nativeId: `sess-b${String(b).padStart(2, '0')}-f${f}`,
          indexOverrides: { updated_at: 1_795_849_900_000 + b * 100 + f },
          userMessages: [`Prompt ${b}-${f}`],
        });
      }
    }

    const sessionsRoot = join(dataDir, 'sessions');
    const realReaddir = fsPromises.readdir.bind(fsPromises);
    const realLstat = fsPromises.lstat.bind(fsPromises);

    let readdirInFlight = 0;
    let maxReaddirInFlight = 0;
    let lstatInFlight = 0;
    let maxLstatInFlight = 0;

    const readdirSpy = vi.spyOn(fsPromises, 'readdir').mockImplementation((async (p, opts) => {
      const isBucketDir = String(p).startsWith(`${sessionsRoot}/`);
      if (isBucketDir) {
        readdirInFlight += 1;
        maxReaddirInFlight = Math.max(maxReaddirInFlight, readdirInFlight);
      }
      try {
        if (isBucketDir) await new Promise((r) => setTimeout(r, 4));
        return await (realReaddir as (...args: unknown[]) => Promise<unknown>)(p, opts);
      } finally {
        if (isBucketDir) readdirInFlight -= 1;
      }
    }) as typeof fsPromises.readdir);

    const lstatSpy = vi.spyOn(fsPromises, 'lstat').mockImplementation((async (p, opts) => {
      const isIndexFile = String(p).endsWith('.index');
      if (isIndexFile) {
        lstatInFlight += 1;
        maxLstatInFlight = Math.max(maxLstatInFlight, lstatInFlight);
      }
      try {
        if (isIndexFile) await new Promise((r) => setTimeout(r, 3));
        return await (realLstat as (...args: unknown[]) => Promise<unknown>)(p, opts);
      } finally {
        if (isIndexFile) lstatInFlight -= 1;
      }
    }) as typeof fsPromises.lstat);

    // Full store scan: 20 buckets x 4 files = 80 index lstats.
    const full = await discoverAtomcodeSessions({ limit: 5, dataDir });
    expect(full).toHaveLength(5);
    expect(maxReaddirInFlight).toBeGreaterThan(1);
    expect(maxReaddirInFlight).toBeLessThanOrEqual(8);
    expect(maxLstatInFlight).toBeGreaterThan(1);
    expect(maxLstatInFlight).toBeLessThanOrEqual(16);

    // Targeted lookup across 20 buckets: bounded lstat concurrency (<= 16), zero bucket readdirs.
    readdirInFlight = 0;
    maxReaddirInFlight = 0;
    lstatInFlight = 0;
    maxLstatInFlight = 0;

    const targeted = await discoverAtomcodeSessions({
      limit: 5,
      dataDir,
      targetId: 'acp-sess-b19-f3',
    });
    expect(targeted).toHaveLength(1);
    expect(targeted[0]!.cliSessionId).toBe('acp-sess-b19-f3');
    expect(maxReaddirInFlight).toBe(0);
    expect(maxLstatInFlight).toBeGreaterThan(1);
    expect(maxLstatInFlight).toBeLessThanOrEqual(16);

    readdirSpy.mockRestore();
    lstatSpy.mockRestore();
  }, 20_000);

  it.each(['EACCES', 'EMFILE'] as const)(
    'fails closed on multi-bucket ambiguity when second bucket lstat throws %s (targetId and full scan)',
    async (errCode) => {
      // Duplicate nativeId in two buckets (ambiguous per AtomCode 5.2.9).
      writeSession({ bucket: BUCKET_A, nativeId: SESS_1, userMessages: ['Ambiguous A'] });
      const dupB = writeSession({ bucket: BUCKET_B, nativeId: SESS_1, userMessages: ['Ambiguous B'] });
      // Unrelated clean session in BUCKET_A must NOT be harmed by SESS_1's failure.
      writeSession({ bucket: BUCKET_A, nativeId: SESS_2, userMessages: ['Clean session'] });

      const realLstat = fsPromises.lstat.bind(fsPromises);
      vi.spyOn(fsPromises, 'lstat').mockImplementation((async (p, opts) => {
        if (String(p) === dupB.indexPath) {
          const err = new Error(`injected ${errCode}`) as NodeJS.ErrnoException;
          err.code = errCode;
          throw err;
        }
        return (realLstat as (...args: unknown[]) => Promise<unknown>)(p, opts);
      }) as typeof fsPromises.lstat);

      // Targeted lookup for SESS_1 must fail closed rather than promote the single visible copy.
      expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);

      // Full scan must drop SESS_1 while keeping the unrelated clean SESS_2.
      const rows = await discoverAtomcodeSessions({ limit: 10, dataDir });
      expect(rows.map((r) => r.cliSessionId)).toEqual([`acp-${SESS_2}`]);
    },
  );

  it('fails closed in Phase 2 when second duplicate bucket index fails open() with EACCES', async () => {
    writeSession({ bucket: BUCKET_A, nativeId: SESS_1, userMessages: ['Dup A'] });
    const dupB = writeSession({ bucket: BUCKET_B, nativeId: SESS_1, userMessages: ['Dup B'] });

    const realOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation((async (p, flags, mode) => {
      if (String(p) === dupB.indexPath) {
        const err = new Error('injected EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return realOpen(p, flags, mode);
    }) as typeof fsPromises.open);

    expect(await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` })).toEqual([]);
    expect(await discoverAtomcodeSessions({ limit: 10, dataDir })).toEqual([]);
  });
});

describe('Group D: streaming truncateTitle memory bound and code-point equivalence', () => {
  it('truncates near-cap (~3.5 MiB) index name and events prompt cleanly without retaining multi-MB strings', async () => {
    const hugeName = `Lead\t\n  ${'N'.repeat(3_500_000)}`;
    const hugePrompt = `  \x00\x1fPrompt\u3000${'P'.repeat(3_500_000)}`;

    writeSession({
      nativeId: SESS_1,
      indexOverrides: { user_renamed: true, name: hugeName, updated_at: 1_795_849_920_000 },
      userMessages: ['Short prompt'],
    });
    writeSession({
      nativeId: SESS_2,
      indexOverrides: { user_renamed: false, ai_named: false, updated_at: 1_795_849_910_000 },
      userMessages: [hugePrompt],
    });

    const t0 = performance.now();
    const rows = await discoverAtomcodeSessions({ limit: 10, dataDir });
    const elapsedMs = performance.now() - t0;

    expect(rows).toHaveLength(2);
    const byId = new Map(rows.map((r) => [r.cliSessionId, r]));
    const title1 = byId.get(`acp-${SESS_1}`)!.title;
    const title2 = byId.get(`acp-${SESS_2}`)!.title;

    expect(Array.from(title1)).toHaveLength(80);
    expect(title1).toBe(`Lead ${'N'.repeat(74)}…`);
    expect(Array.from(title2)).toHaveLength(80);
    expect(title2).toBe(`Prompt ${'P'.repeat(72)}…`);
    expect(elapsedMs).toBeLessThan(5_000);

    const retention = __getAtomcodeSessionsCacheRetentionForTest();
    expect(retention.eventsPromptMaxChars).toBe(80);
  });

  it('matches reference regex+Array.from truncation across whitespace, control chars, exact-80, and emoji boundaries', async () => {
    const cases: Array<{ id: string; raw: string; expectFallback?: boolean }> = [
      { id: 'case-ws-only', raw: '  \t\r\n\x00\x1f\x7f\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff ', expectFallback: true },
      { id: 'case-mixed-ws', raw: '\x00\t  hello\u00a0\u3000\x1f\x7fworld\u2028\ufeff!   ' },
      { id: 'case-exact-80-trailing-ws', raw: `${'a'.repeat(80)}${' '.repeat(50_000)}\t\n` },
      { id: 'case-79-space-81', raw: `${'a'.repeat(79)}   b` },
      { id: 'case-78-space-80-trailing', raw: `${'a'.repeat(78)}   b   \u3000` },
      { id: 'case-emoji-79', raw: `${'a'.repeat(78)}😀tail` },
      { id: 'case-emoji-80', raw: `${'a'.repeat(79)}😀` },
      { id: 'case-emoji-80-plus-1', raw: `${'a'.repeat(79)}😀x` },
      { id: 'case-emoji-81', raw: `${'a'.repeat(80)}😀` },
      { id: 'case-all-emoji', raw: '🚀'.repeat(95) },
    ];

    let ts = 1_795_849_900_000;
    for (const c of cases) {
      ts += 100;
      writeSession({
        nativeId: c.id,
        indexOverrides: { user_renamed: true, name: c.raw, updated_at: ts },
        userMessages: [`Fallback for ${c.id}`],
      });
    }

    const rows = await discoverAtomcodeSessions({ limit: 50, dataDir });
    const byId = new Map(rows.map((r) => [r.cliSessionId, r.title]));

    for (const c of cases) {
      const actual = byId.get(`acp-${c.id}`);
      const expected = c.expectFallback ? `Fallback for ${c.id}` : referenceTruncateTitle(c.raw);
      expect(actual, c.id).toBe(expected);
      // Verify no lone surrogates survive in any output title.
      expect(actual, `${c.id} lone surrogate`).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});
