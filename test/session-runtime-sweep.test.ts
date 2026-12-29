import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionRuntimeSweeper } from '../src/core/session-runtime-sweep.js';
import { registerRewindBackup, rewindBackupDirForSession, rewindBackupSuffix } from '../src/core/rewind-backup-retention.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-sweep-'));
  roots.push(dir);
  return dir;
}

const row = (sessionId: string, status: 'active' | 'closed') => ({
  sessionId, chatId: 'oc_x', rootMessageId: `om_${sessionId}`, title: sessionId, status,
  createdAt: '2026-10-01T00:00:00.000Z',
});

// The sweeps themselves are stubbed: they default to the real ~/.cache and
// tmpdir() roots, which a test must never touch.
function harness(data: string, own: string[] = [], readSessionTmpIdleMaxDays: () => number | undefined = () => undefined) {
  const sweepScratch = vi.fn(async () => [] as string[]);
  const sweepGateway = vi.fn(async () => [] as string[]);
  const sweepRiffReceipts = vi.fn(async () => [] as string[]);
  const log = { info: vi.fn(), warn: vi.fn() };
  const sweep = createSessionRuntimeSweeper({
    dataDir: data,
    ownActiveSessionIds: () => own,
    liveReferences: async () => new Set(),
    readSessionTmpIdleMaxDays,
    sweepScratch,
    sweepGateway,
    sweepRiffReceipts,
    log,
  });
  return { sweep, sweepScratch, sweepGateway, sweepRiffReceipts, log };
}

describe('session runtime sweep (#1748)', () => {
  it('protects every bot’s active sessions plus this daemon’s unflushed ones', async () => {
    const data = dataDir();
    seedPersistedSessionRows(data, 'appA', { a1: row('a1', 'active'), a2: row('a2', 'closed') });
    seedPersistedSessionRows(data, 'appB', { b1: row('b1', 'active'), b2: row('b2', 'closed') });
    const { sweep, sweepScratch, sweepGateway, sweepRiffReceipts } = harness(data, ['mine-unflushed']);

    await sweep();

    const expected = ['a1', 'b1', 'mine-unflushed'];
    expect([...(sweepScratch.mock.calls[0]?.[1] as Set<string>)].sort()).toEqual(expected);
    expect([...(sweepGateway.mock.calls[0]?.[1] as Set<string>)].sort()).toEqual(expected);
    expect([...(sweepRiffReceipts.mock.calls[0]?.[1] as Set<string>)].sort()).toEqual(expected);
    expect(sweepScratch.mock.calls[0]?.[0]).toBe(data);
  });

  it('applies idle retention opt-in and shutoff to the next round', async () => {
    const data = dataDir();
    let days: number | undefined;
    const { sweep, sweepScratch } = harness(data, [], () => days);

    await sweep();
    expect(sweepScratch.mock.calls[0]?.[2]).toEqual({ liveReferences: expect.any(Function) });
    days = 7;
    await sweep();
    expect(sweepScratch.mock.calls[1]?.[2]).toEqual({ liveReferences: expect.any(Function), idleMaxDays: 7 });
    days = 0;
    await sweep();
    expect(sweepScratch.mock.calls[2]?.[2]).toEqual({ liveReferences: expect.any(Function) });
  });

  it('skips the whole round when one bot’s store cannot be read', async () => {
    const data = dataDir();
    seedPersistedSessionRows(data, 'appB', { b1: row('b1', 'active') });
    mkdirSync(join(data, 'session-stores', 'appA'), { recursive: true });
    writeFileSync(join(data, 'session-stores', 'appA', 'sessions.db'), 'this is not a database');
    const { sweep, sweepScratch, sweepGateway, sweepRiffReceipts, log } = harness(data);

    await sweep();

    expect(sweepScratch).not.toHaveBeenCalled();
    expect(sweepGateway).not.toHaveBeenCalled();
    expect(sweepRiffReceipts).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('continues Gateway and Riff cleanup when scratch reconciliation fails', async () => {
    const data = dataDir();
    const { sweep, sweepScratch, sweepGateway, sweepRiffReceipts, log } = harness(data);
    sweepScratch.mockRejectedValue(new Error('configured disk unavailable'));
    sweepGateway.mockResolvedValue(['gateway-old']);
    sweepRiffReceipts.mockResolvedValue(['riff-old']);

    await sweep();

    expect(sweepGateway).toHaveBeenCalledOnce();
    expect(sweepRiffReceipts).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('configured disk unavailable'));
    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/0 scratch.*1 orphan Gateway.*1 orphan Riff/));
  });

  it('never overlaps a round still in flight', async () => {
    const data = dataDir();
    const { sweep, sweepScratch } = harness(data);
    let release!: () => void;
    sweepScratch.mockImplementationOnce(() => new Promise<string[]>(resolve => { release = () => resolve([]); }));

    const first = sweep();
    await vi.waitFor(() => expect(sweepScratch).toHaveBeenCalledTimes(1));
    await sweep();
    expect(sweepScratch).toHaveBeenCalledTimes(1);
    release();
    await first;
    await sweep();
    expect(sweepScratch).toHaveBeenCalledTimes(2);
  });

  it('coordinates across independent daemon sweepers sharing dataDir so only one sweeps at a time', async () => {
    const data = dataDir();
    let release!: () => void;
    const firstScratch = vi.fn(() => new Promise<string[]>(resolve => { release = () => resolve([]); }));
    const secondScratch = vi.fn(async () => [] as string[]);
    const log = { info: vi.fn(), warn: vi.fn() };
    const sweeperA = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      sweepScratch: firstScratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log,
    });
    const sweeperB = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      sweepScratch: secondScratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log,
    });

    const first = sweeperA();
    await vi.waitFor(() => expect(firstScratch).toHaveBeenCalledTimes(1));
    await sweeperB();
    expect(secondScratch).not.toHaveBeenCalled();

    release();
    await first;
    // With default minIntervalMs = 0, once the lock is released another sweeper may run.
    await sweeperB();
    expect(secondScratch).toHaveBeenCalledTimes(1);
  });

  it('enforces cross-daemon minIntervalMs cooldown, invalidates on config change, and survives clock rollback', async () => {
    const data = dataDir();
    let clock = 1_000_000;
    let days: number | undefined = 0;
    let tmpRoot: string | undefined;
    const scratchA = vi.fn(async () => [] as string[]);
    const scratchB = vi.fn(async () => [] as string[]);
    const make = (sweepScratch: typeof scratchA) => createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => days,
      readSessionTmpRoot: () => tmpRoot,
      minIntervalMs: 25 * 60_000,
      now: () => clock,
      sweepScratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const sweeperA = make(scratchA);
    const sweeperB = make(scratchB);

    await sweeperA();
    expect(scratchA).toHaveBeenCalledTimes(1);

    // Within cooldown with identical config: second daemon skips immediately.
    clock += 10 * 60_000;
    await sweeperB();
    expect(scratchB).toHaveBeenCalledTimes(0);

    // Operator flips sessionTmpIdleMaxDays: runs immediately without waiting out cooldown.
    days = 7;
    await sweeperB();
    expect(scratchB).toHaveBeenCalledTimes(1);

    // Same new config within cooldown: skips again.
    clock += 5 * 60_000;
    await sweeperA();
    expect(scratchA).toHaveBeenCalledTimes(1);

    // Operator switches sessionTmpRoot: invalidates cooldown immediately.
    tmpRoot = '/data00/session-tmp';
    await sweeperA();
    expect(scratchA).toHaveBeenCalledTimes(2);

    // After minIntervalMs elapses: runs normally.
    clock += 25 * 60_000;
    await sweeperB();
    expect(scratchB).toHaveBeenCalledTimes(2);

    // Clock rollback (now < completedAt): must not suppress future sweeps.
    clock -= 60_000;
    await sweeperA();
    expect(scratchA).toHaveBeenCalledTimes(3);
  });

  it('reclaims a crashed dead-PID or stale lock, and never lets a displaced holder delete a successor lock', async () => {
    const data = dataDir();
    let clock = 10_000_000;
    const lockDir = join(data, '.runtime-sweep.lock');
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner'), '999999:dead-token', { mode: 0o600 });

    const scratch = vi.fn(async () => [] as string[]);
    const sweeper = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      isPidAlive: pid => pid !== 999999,
      now: () => clock,
      sweepScratch: scratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });

    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(1);
    expect(existsSync(lockDir)).toBe(false);

    // Stale lock whose holder PID is still reported alive (e.g. hung > lockStaleMs) is also reclaimed.
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner'), '12345:hung-token', { mode: 0o600 });
    const veryOld = new Date(clock - 20 * 60_000);
    utimesSync(lockDir, veryOld, veryOld);
    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(2);

    // Displaced holder must stop before subsequent phases, not delete successor lock, and not write cooldown.
    let releaseFirst!: () => void;
    const displacedScratch = vi.fn(() => new Promise<string[]>(resolve => { releaseFirst = () => resolve([]); }));
    const displacedGateway = vi.fn(async () => [] as string[]);
    const displacedRiff = vi.fn(async () => [] as string[]);
    const displaced = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      minIntervalMs: 25 * 60_000,
      now: () => clock,
      sweepScratch: displacedScratch,
      sweepGateway: displacedGateway,
      sweepRiffReceipts: displacedRiff,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const run = displaced();
    await vi.waitFor(() => expect(displacedScratch).toHaveBeenCalledTimes(1));
    // Simulate a successor reclaiming the lock while the first holder is stalled.
    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner'), '77777:successor-token', { mode: 0o600 });
    releaseFirst();
    await run;

    expect(displacedGateway).not.toHaveBeenCalled();
    expect(displacedRiff).not.toHaveBeenCalled();
    expect(existsSync(lockDir)).toBe(true);
    expect(existsSync(join(data, '.runtime-sweep.last'))).toBe(false);
    rmSync(lockDir, { recursive: true, force: true });
  });

  it('recovers when .runtime-sweep.last contains JSON null or a planted symlink', async () => {
    const data = dataDir();
    const lastFile = join(data, '.runtime-sweep.last');
    writeFileSync(lastFile, 'null\n');
    const scratch = vi.fn(async () => [] as string[]);
    const log = { info: vi.fn(), warn: vi.fn() };
    const sweeper = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      minIntervalMs: 25 * 60_000,
      sweepScratch: scratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log,
    });

    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(lastFile, 'utf8'))).toMatchObject({ completedAt: expect.any(Number) });

    // A symlink at .runtime-sweep.last pointing to valid cooldown JSON must not suppress sweeps
    // and must be replaced atomically without modifying its target.
    const victim = join(data, 'victim.json');
    const victimPayload = JSON.stringify({ completedAt: Date.now(), configKey: JSON.stringify({ idleMaxDays: 0, root: '' }) });
    writeFileSync(victim, victimPayload);
    rmSync(lastFile, { force: true });
    symlinkSync(victim, lastFile);

    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(2);
    expect(readFileSync(victim, 'utf8')).toBe(victimPayload);
  });

  it('scales lock heartbeat to lockStaleMs so a healthy slow sweep keeps its lock', async () => {
    const data = dataDir();
    let releaseA!: () => void;
    const scratchA = vi.fn(() => new Promise<string[]>(resolve => { releaseA = () => resolve([]); }));
    const scratchB = vi.fn(async () => [] as string[]);
    const make = (sweepScratch: typeof scratchA) => createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      lockStaleMs: 120,
      sweepScratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const sweeperA = make(scratchA);
    const sweeperB = make(scratchB);

    const runA = sweeperA();
    await vi.waitFor(() => expect(scratchA).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 220));
    await sweeperB();
    expect(scratchB).not.toHaveBeenCalled();
    releaseA();
    await runA;
  });

  it('uses a shorter retry backoff when a sub-sweep throws and reclaims future-mtime stale locks', async () => {
    const data = dataDir();
    let clock = 50_000_000;
    const lockDir = join(data, '.runtime-sweep.lock');
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner'), '12345:future-lock', { mode: 0o600 });
    const farFuture = new Date(clock + 40 * 60_000);
    utimesSync(lockDir, farFuture, farFuture);

    const scratch = vi.fn()
      .mockRejectedValueOnce(new Error('transient io error'))
      .mockResolvedValueOnce([]);
    const sweeper = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      minIntervalMs: 25 * 60_000,
      now: () => clock,
      isPidAlive: () => true,
      sweepScratch: scratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });

    // Future-mtime lock (+40m > 10m staleMs) is reclaimed immediately.
    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(1);

    // Within 5m error backoff: skipped.
    clock += 2 * 60_000;
    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(1);

    // After 5m error backoff (still well before 25m normal cooldown): retries and succeeds.
    clock += 4 * 60_000;
    await sweeper();
    expect(scratch).toHaveBeenCalledTimes(2);
  });

  it('does not delete a normal successor sweep lock acquired between stale recheck and teardown', async () => {
    const data = dataDir();
    let clock = 80_000_000;
    const lockDir = join(data, '.runtime-sweep.lock');

    let active = 0;
    let maxActive = 0;
    let releaseOld!: () => void;
    let oldEntered!: () => void;
    const oldStarted = new Promise<void>(resolve => { oldEntered = resolve; });

    const makeSweeper = (
      onScratch: () => Promise<string[]>,
      onBeforeStaleTeardown?: () => void,
    ) => createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      now: () => clock,
      onBeforeStaleTeardown,
      sweepScratch: vi.fn(onScratch),
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });

    // Old holder H acquires the real sweep lock.
    const oldSweeper = makeSweeper(async () => {
      oldEntered();
      await new Promise<void>(resolve => { releaseOld = resolve; });
      return [];
    });
    const oldRun = oldSweeper();
    await oldStarted;

    // Advance clock past stale window so reclaimer R sees H's lock as stale.
    clock += 15 * 60_000;

    let releaseSuccessor!: () => void;
    let successorEnteredResolve!: () => void;
    const successorEntered = new Promise<void>(resolve => { successorEnteredResolve = resolve; });
    let successorRun: Promise<void> | undefined;
    let hookRan = false;
    const successorSweeper = makeSweeper(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      successorEnteredResolve();
      await new Promise<void>(resolve => { releaseSuccessor = resolve; });
      active--;
      return [];
    });
    const reclaimerScratch = vi.fn(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      active--;
      return [] as string[];
    });
    const reclaimerSweeper = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      now: () => clock,
      onBeforeStaleTeardown: () => {
        hookRan = true;
        // Between R's stale recheck and teardown, H releases and normal
        // successor S acquires the lock synchronously on the uncontended path.
        rmSync(lockDir, { recursive: true, force: true });
        successorRun = successorSweeper();
      },
      sweepScratch: reclaimerScratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });

    // R executes: its teardown must fail cleanly without touching S's live lock.
    await reclaimerSweeper();
    await successorEntered;
    expect(hookRan).toBe(true);
    expect(reclaimerScratch).not.toHaveBeenCalled();
    expect(existsSync(lockDir)).toBe(true);

    // Third daemon T tries to sweep while S is still active: must see S's intact lock and skip.
    const thirdScratch = vi.fn(async () => [] as string[]);
    const thirdSweeper = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      now: () => clock,
      sweepScratch: thirdScratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await thirdSweeper();
    expect(thirdScratch).not.toHaveBeenCalled();
    expect(maxActive).toBe(1);

    releaseSuccessor();
    releaseOld();
    await Promise.all([oldRun, successorRun]);
    expect(maxActive).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
  });

  it('does not record cooldown when a round is skipped because stores are unreadable', async () => {
    const data = dataDir();
    mkdirSync(join(data, 'session-stores', 'appA'), { recursive: true });
    writeFileSync(join(data, 'session-stores', 'appA', 'sessions.db'), 'not a db');
    const scratch = vi.fn(async () => [] as string[]);
    const sweeper = createSessionRuntimeSweeper({
      dataDir: data,
      ownActiveSessionIds: () => [],
      liveReferences: async () => new Set(),
      readSessionTmpIdleMaxDays: () => undefined,
      minIntervalMs: 25 * 60_000,
      sweepScratch: scratch,
      sweepGateway: vi.fn(async () => []),
      sweepRiffReceipts: vi.fn(async () => []),
      log: { info: vi.fn(), warn: vi.fn() },
    });

    await sweeper();
    expect(scratch).not.toHaveBeenCalled();
    expect(existsSync(join(data, '.runtime-sweep.last'))).toBe(false);
  });

  describe('rewind backups in the data dir (#3572)', () => {
    const DAY = 24 * 60 * 60_000;
    /** A backup a cut made `ageMs` ago into a session's backup directory. */
    function seedBackup(data: string, sessionId: string, ageMs: number): string {
      const dir = rewindBackupDirForSession(data, sessionId);
      mkdirSync(dir, { recursive: true });
      const at = Date.now() - ageMs;
      const path = join(dir, `native.jsonl${rewindBackupSuffix(at, 'removed')}`);
      writeFileSync(path, 'cut bytes');
      utimesSync(path, at / 1000, at / 1000);
      return path;
    }

    it('removes the expired ones of every session, and next to transcripts where a cut registered them, keeping the young ones', async () => {
      const data = dataDir();
      const expired = [seedBackup(data, 'a1', 30 * DAY), seedBackup(data, 'gone', 8 * DAY)];
      const young = [seedBackup(data, 'a1', 2 * DAY), seedBackup(data, 'gone', 10 * 60_000)];
      // A transcript's own directory, registered by a cut that wrote there.
      const projectDir = dataDir();
      const beside = join(projectDir, `native.jsonl${rewindBackupSuffix(Date.now() - 30 * DAY, 'full')}`);
      writeFileSync(beside, 'whole transcript');
      utimesSync(beside, (Date.now() - 30 * DAY) / 1000, (Date.now() - 30 * DAY) / 1000);
      registerRewindBackup(beside, data);
      expired.push(beside);
      const { sweep, log } = harness(data);

      await sweep();

      for (const path of expired) expect(existsSync(path)).toBe(false);
      for (const path of young) expect(existsSync(path)).toBe(true);
      expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/3 rewind backup/));
    });

    it('still prunes them in a round skipped for want of the active sessions', async () => {
      const data = dataDir();
      mkdirSync(join(data, 'session-stores', 'appA'), { recursive: true });
      writeFileSync(join(data, 'session-stores', 'appA', 'sessions.db'), 'this is not a database');
      const expired = seedBackup(data, 'a1', 30 * DAY);
      const { sweep, sweepScratch } = harness(data);

      await sweep();

      expect(sweepScratch).not.toHaveBeenCalled();
      expect(existsSync(expired)).toBe(false);
    });
  });
});
