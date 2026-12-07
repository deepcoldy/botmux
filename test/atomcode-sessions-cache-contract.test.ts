import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __getAtomcodeSessionsCacheRetentionForTest,
  __getAtomcodeSessionsCacheStatsForTest,
  __setAtomcodeSessionsNowForTest,
  atomcodeResumeTargetExists,
  discoverAtomcodeSessions,
  resetAtomcodeSessionsCacheForTests,
} from '../src/services/atomcode-sessions.js';

// Intercept the synchronous fs boundaries used by the Tier-1 preflight so the
// coarse-ctime tick and open-error cases can be injected deterministically.
// The factory keeps every real implementation; only the two sync entry points
// become spies that individual tests wrap.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    lstatSync: vi.fn(actual.lstatSync),
    fstatSync: vi.fn(actual.fstatSync),
  };
});

const SESS_1 = '11111111-1111-4111-8111-111111111111';
const SESS_2 = '22222222-2222-4222-8222-222222222222';
const SESS_3 = '33333333-3333-4333-8333-333333333333';
const BUCKET_A = 'bucket-alpha';

let root: string;
let dataDir: string;
let workDir: string;
let otherDir: string;

function makeIndexJson(nativeId: string, cwd: string, name: string): string {
  return JSON.stringify({
    v: 1,
    id: nativeId,
    name,
    user_renamed: true,
    ai_named: false,
    owner: 'native',
    origin: 'manual',
    working_dir: cwd,
    created_at: 1_795_849_900_000,
    updated_at: 1_795_849_905_000,
    message_count: 3,
    turn_stats: [],
  });
}

function makeEventsNdjson(nativeId: string, text: string): string {
  return [
    JSON.stringify({ header: { version: 15, id: nativeId, created_at: 1_795_849_900_000 } }),
    JSON.stringify({ seq: 1, event: { kind: 'user_message', turn: 1, text } }),
  ].join('\n') + '\n';
}

function writeSession(opts: {
  nativeId: string;
  cwd: string;
  indexBody: string;
  eventsBody?: string;
  mtime: Date;
}): { indexPath: string; eventsPath: string } {
  const bucketDir = join(dataDir, 'sessions', BUCKET_A);
  mkdirSync(bucketDir, { recursive: true });
  const indexPath = join(bucketDir, `${opts.nativeId}.index`);
  const eventsPath = join(bucketDir, `${opts.nativeId}.events`);
  writeFileSync(indexPath, opts.indexBody, 'utf8');
  writeFileSync(eventsPath, opts.eventsBody ?? makeEventsNdjson(opts.nativeId, 'Initial prompt'), 'utf8');
  utimesSync(indexPath, opts.mtime, opts.mtime);
  utimesSync(eventsPath, opts.mtime, opts.mtime);
  return { indexPath, eventsPath };
}

/** Same-length in-place overwrite so dev/ino/size stay identical. */
function overwriteInPlace(path: string, body: string): void {
  const fd = openSync(path, 'r+');
  try {
    const buf = Buffer.from(body, 'utf8');
    let off = 0;
    while (off < buf.length) {
      off += writeSync(fd, buf, off, buf.length - off, off);
    }
  } finally {
    closeSync(fd);
  }
}

beforeEach(() => {
  __setAtomcodeSessionsNowForTest(undefined);
  resetAtomcodeSessionsCacheForTests();
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-cache-contract-'));
  dataDir = join(root, 'atomcode-home');
  workDir = join(root, 'workspace-a');
  otherDir = join(root, 'workspace-b');
  mkdirSync(join(dataDir, 'sessions'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetAtomcodeSessionsCacheForTests();
  rmSync(root, { recursive: true, force: true });
});

describe('atomcode stat-cache stability contract', () => {
  it('does not reuse a stale index summary when ctime is still inside the stability window after a pinned-mtime rewrite', () => {
    // The fixture mtime is pinned far in the past (settled mtime), but its ctime
    // is kernel-now (the file was just written). On a coarse-ctime filesystem a
    // same-size rewrite that keeps the same ctime tick would otherwise keep the
    // whole five-field signature equal while the content/cwd changed.
    const past = new Date(Date.now() - 60_000);
    const bodyA = makeIndexJson(SESS_1, workDir, 'Cwd-A-Title');
    const bodyB = makeIndexJson(SESS_1, otherDir, 'Cwd-B-Title');
    expect(Buffer.byteLength(bodyA, 'utf8')).toBe(Buffer.byteLength(bodyB, 'utf8'));
    const sess = writeSession({ nativeId: SESS_1, cwd: workDir, indexBody: bodyA, mtime: past });

    const realLstat = vi.mocked(nodeFs.lstatSync).getMockImplementation() as (
      p: unknown,
      opts?: unknown,
    ) => import('node:fs').BigIntStats;
    const tick: { armed: boolean; warmCtimeNs: bigint | undefined } = {
      armed: false,
      warmCtimeNs: undefined,
    };
    vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((p: unknown, opts?: { bigint?: boolean }) => {
      const st = realLstat(p, opts as never);
      if (String(p) === sess.indexPath && opts?.bigint === true) {
        if (tick.warmCtimeNs === undefined) {
          tick.warmCtimeNs = st.ctimeNs;
        } else if (tick.armed) {
          // Simulate the coarse ctime tick not advancing after the rewrite.
          return new Proxy(st, {
            get(target, prop, receiver) {
              if (prop === 'ctimeNs') return tick.warmCtimeNs;
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }
      return st;
    }) as typeof nodeFs.lstatSync);

    // Warm Tier-1 preflight against cwd A.
    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(true);
    const warmStats = __getAtomcodeSessionsCacheStatsForTest();
    expect(warmStats.indexMisses).toBe(1);
    const warmHits = warmStats.indexHits;

    // Same-size in-place rewrite to cwd B, restore the old mtime, then make the
    // reported ctime stay on the warm tick.
    overwriteInPlace(sess.indexPath, bodyB);
    utimesSync(sess.indexPath, past, past);
    tick.armed = true;

    const after = __getAtomcodeSessionsCacheStatsForTest();
    const resultForB = atomcodeResumeTargetExists({
      cliSessionId: `acp-${SESS_1}`,
      workingDir: otherDir,
      dataDir,
    });

    // The fresh content (cwd B) must win; the stale cached A summary must not be
    // served as a hit.
    expect(resultForB).toBe(true);
    const finalStats = __getAtomcodeSessionsCacheStatsForTest();
    expect(finalStats.indexHits).toBe(warmHits);
    expect(finalStats.indexMisses).toBe(after.indexMisses + 1);
  });

  it('FAT-style coarse stamps (ctime quantized equal to the re-pinnable mtime) never serve a stale stat-cache hit', () => {
    // 2-second DOS/FAT quantum, aged well past the stability horizon.
    const coarseOldMs = Math.floor((Date.now() - 60_000) / 2000) * 2000;
    const coarseNs = BigInt(coarseOldMs) * 1_000_000n;
    const past = new Date(coarseOldMs);
    const bodyA = makeIndexJson(SESS_1, workDir, 'Fat-A-Title');
    const bodyB = makeIndexJson(SESS_1, otherDir, 'Fat-B-Title');
    expect(Buffer.byteLength(bodyA, 'utf8')).toBe(Buffer.byteLength(bodyB, 'utf8'));
    const sess = writeSession({ nativeId: SESS_1, cwd: workDir, indexBody: bodyA, mtime: past });

    const realLstat = vi.mocked(nodeFs.lstatSync).getMockImplementation() as (...args: unknown[]) => unknown;
    const realFstat = vi.mocked(nodeFs.fstatSync).getMockImplementation() as (...args: unknown[]) => unknown;
    const coarseProxy = (st: unknown) => new Proxy(st as object, {
      get(target, prop, receiver) {
        if (prop === 'mtimeNs' || prop === 'ctimeNs') return coarseNs;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((p: unknown, opts?: { bigint?: boolean }) => {
      const st = realLstat(p, opts) as { ctimeNs: bigint };
      if (String(p) === sess.indexPath && opts?.bigint === true) return coarseProxy(st);
      return st;
    }) as typeof nodeFs.lstatSync);
    vi.spyOn(nodeFs, 'fstatSync').mockImplementation(((fd: number, opts?: { bigint?: boolean }) => {
      const st = realFstat(fd, opts);
      if (opts?.bigint === true) return coarseProxy(st);
      return st;
    }) as typeof nodeFs.fstatSync);

    // Warm Tier-1 preflight against cwd A.
    expect(
      atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_1}`, workingDir: workDir, dataDir }),
    ).toBe(true);
    const warm = __getAtomcodeSessionsCacheStatsForTest();
    expect(warm.indexMisses).toBe(1);
    const warmHits = warm.indexHits;

    // Same-size in-place rewrite to cwd B; the coarse filesystem reports the
    // same quantized mtime/ctime pair after the mtime re-pin.
    overwriteInPlace(sess.indexPath, bodyB);
    utimesSync(sess.indexPath, past, past);

    const resultForB = atomcodeResumeTargetExists({
      cliSessionId: `acp-${SESS_1}`,
      workingDir: otherDir,
      dataDir,
    });
    const finalStats = __getAtomcodeSessionsCacheStatsForTest();

    // The fresh content (cwd B) must win; the coarse-signature stale hit is forbidden.
    expect(resultForB).toBe(true);
    expect(finalStats.indexHits).toBe(warmHits);
    expect(finalStats.indexMisses).toBe(warm.indexMisses + 1);
  });

  it('bounds retained cache strings: prompts to 80 chars, ids to 128, working dirs to 4096', async () => {
    // This test exercises cache retention with ordinary fine-grained stamps;
    // advance the module clock so the freshly written fixtures' kernel ctime
    // (which cannot be pinned backward) passes the dual-clock stability window.
    __setAtomcodeSessionsNowForTest(() => Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);
    const hugePrompt = 'P'.repeat(1_000_000);

    // A. ~1 MiB first user prompt: the cached adopt result must keep only the title.
    writeSession({
      nativeId: SESS_1,
      cwd: workDir,
      indexBody: JSON.stringify({
        v: 1, id: SESS_1, user_renamed: false, ai_named: false,
        owner: 'native', origin: 'manual', working_dir: workDir,
        created_at: 1_795_849_900_000, updated_at: 1_795_849_905_000, message_count: 3,
      }),
      eventsBody: makeEventsNdjson(SESS_1, hugePrompt),
      mtime: past,
    });

    // B. Over-long working_dir (5000 chars): retained summary caps it at 4096.
    const longWd = `${workDir}/${'d'.repeat(5_000)}`;
    writeSession({
      nativeId: SESS_2,
      cwd: longWd,
      indexBody: JSON.stringify({
        v: 1, id: SESS_2, user_renamed: true, name: 'Long Wd',
        owner: 'native', origin: 'manual', working_dir: longWd,
        created_at: 1_795_849_900_000, updated_at: 1_795_849_905_000, message_count: 3,
      }),
      mtime: past,
    });

    // C. Over-long content id (236 chars): beyond the native id grammar ceiling.
    const longId = `${SESS_3}${'x'.repeat(200)}`;
    writeSession({
      nativeId: SESS_3,
      cwd: workDir,
      indexBody: JSON.stringify({
        v: 1, id: longId, user_renamed: true, name: 'Long Id',
        owner: 'native', origin: 'manual', working_dir: workDir,
        created_at: 1_795_849_900_000, updated_at: 1_795_849_905_000, message_count: 3,
      }),
      mtime: past,
    });

    const big = await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_1}` });
    expect(big).toHaveLength(1);
    expect(big[0]!.title).toHaveLength(80);
    expect(big[0]!.title.endsWith('…')).toBe(true);

    await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_2}` });
    await discoverAtomcodeSessions({ limit: 10, dataDir, targetId: `acp-${SESS_3}` });

    const retention = __getAtomcodeSessionsCacheRetentionForTest();
    expect(retention.eventsPromptMaxChars).toBe(80);
    expect(retention.indexWorkingDirMaxChars).toBeLessThanOrEqual(4096);
    expect(retention.indexIdMaxChars).toBeLessThanOrEqual(128);
  });

  it.each(['EMLINK', 'ENXIO', 'EOPNOTSUPP'] as const)(
    'classifies open() %s on a valid index as inconclusive (undefined), not a definitive false',
    (code) => {
      const past = new Date(Date.now() - 60_000);
      const sess = writeSession({
        nativeId: SESS_2,
        cwd: workDir,
        indexBody: makeIndexJson(SESS_2, workDir, 'Err-Code-Title'),
        mtime: past,
      });

      const realOpen = vi.mocked(nodeFs.openSync).getMockImplementation() as (
        p: unknown,
        flags?: unknown,
        mode?: unknown,
      ) => number;
      let injectError = true;
      vi.spyOn(nodeFs, 'openSync').mockImplementation(((p: unknown, flags?: unknown, mode?: unknown) => {
        if (injectError && String(p) === sess.indexPath) {
          injectError = false;
          const err = new Error(`injected ${code}`) as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        }
        return realOpen(p, flags, mode);
      }) as typeof nodeFs.openSync);

      // IO/FS uncertainty must defer to the worker Tier-2 real resume attempt.
      expect(
        atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir }),
      ).toBeUndefined();
      expect(injectError).toBe(false);

      // Injection consumed; the same fixture is conclusively resumable on retry.
      expect(
        atomcodeResumeTargetExists({ cliSessionId: `acp-${SESS_2}`, workingDir: workDir, dataDir }),
      ).toBe(true);
    },
  );
});
