import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerOutputJournal, _resetWorkerOutputJournalEmptyCacheForTest } from '../src/services/worker-output-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

const app = 'cli_cold_scan';
const sid = 'session-cold-1';

let clockOffset = 0;
/** Let the filesystem clock tick past the last change (coarse directory timestamps). */
const tick = () => new Promise(resolve => setTimeout(resolve, 30));
/** Pretend a minute has passed since the directory last changed (a settled stamp). */
function age(): void {
  clockOffset += 60_000;
}

describe('WorkerOutputJournal.knownEmpty', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cold-journal-')); clockOffset = 0; _resetWorkerOutputJournalEmptyCacheForTest(() => Date.now() + clockOffset); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); _resetWorkerOutputJournalEmptyCacheForTest(); });

  it('is false until an empty read of a settled directory, then true while unchanged', () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    age();
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
    expect(journal.readPending()).toEqual([]);
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(true);
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(true);
  });

  it('does not trust a directory that changed moments before the read (coarse timestamps)', () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    expect(journal.readPending()).toEqual([]);
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
  });

  it('turns false as soon as an entry appears or disappears', async () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    age();
    journal.readPending();
    await tick();
    writeFileSync(join(journal.directory, 'incoming.tmp'), '{}');
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
    journal.readPending();
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
    await tick();
    unlinkSync(join(journal.directory, 'incoming.tmp'));
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
    age();
    journal.readPending();
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(true);
  });

  it('is false when the directory was removed and recreated', async () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    age();
    journal.readPending();
    await tick();
    rmSync(journal.directory, { recursive: true });
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
    mkdirSync(journal.directory, { recursive: true });
    writeFileSync(join(journal.directory, 'incoming.tmp'), '{}');
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
  });

  it('rejects invalid identities', () => {
    expect(WorkerOutputJournal.knownEmpty(dir, '../x', sid)).toBe(false);
    expect(WorkerOutputJournal.knownEmpty(dir, app, '../x')).toBe(false);
  });
});

describe('recoverColdImReplies empty-journal fast path', () => {
  function run(opts: { knownEmpty: boolean; unsettled: boolean }) {
    const constructed = vi.fn();
    class FakeJournal {
      static exists = () => true;
      static knownEmpty = () => opts.knownEmpty;
      constructor() { constructed(); }
      readPending() { return []; }
    }
    const recover = loadWorkerPoolFunction<(ds: unknown) => Promise<void>>('recoverColdImReplies', {
      config: { session: { dataDir: '/unused' } }, WorkerOutputJournal: FakeJournal,
      outputDeliveryJournal: () => ({ hasUnsettled: () => opts.unsettled, pending: () => [] }),
      isSessionTransferring: () => false,
      controllerForSession: () => undefined, logger: { warn: vi.fn() }, tag: () => 't',
      OutputDeliveryCoordinator: class { deliver() {} },
    });
    const ds = { worker: null, larkAppId: app, session: { sessionId: sid, status: 'active' } };
    return { recover: () => recover(ds), constructed };
  }

  it('does not open the producer journal when it is known empty and nothing is unsettled', async () => {
    const t = run({ knownEmpty: true, unsettled: false });
    await t.recover();
    expect(t.constructed).not.toHaveBeenCalled();
  });

  it('still opens it when the delivery journal has unsettled records', async () => {
    const t = run({ knownEmpty: true, unsettled: true });
    await t.recover();
    expect(t.constructed).toHaveBeenCalledTimes(1);
  });

  it('still opens it when the directory changed since the last empty read', async () => {
    const t = run({ knownEmpty: false, unsettled: false });
    await t.recover();
    expect(t.constructed).toHaveBeenCalledTimes(1);
  });
});

describe('empty-stamp cache clock safety (clock rollback)', () => {
  let dir: string;
  let wall: number;
  let mono: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cold-journal-clock-'));
    // Wall clock starts a minute ahead of the real filesystem stamp so the
    // settle condition accepts the cache entry without waiting 2s.
    wall = Date.now() + 60_000;
    mono = 1_000_000;
    _resetWorkerOutputJournalEmptyCacheForTest(() => wall, () => mono);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); _resetWorkerOutputJournalEmptyCacheForTest(); });

  it('fails closed when the wall clock steps backward past the cached scan time', () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    journal.readPending();
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(true);
    // Roll the wall clock back well before scannedAt; the directory key is
    // still identical (no mutation), exactly the post-rollback collision state.
    wall -= 120_000;
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
  });

  it('recovers a published record after the rollback forces a full read', () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    journal.readPending();
    wall -= 120_000;
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
    const snapshot = outputSnapshot(app, {
      sessionId: sid, turnId: 'rollback-turn', lastUuid: 'rollback-uuid', content: 'final', kind: 'im',
    } as never);
    journal.save(snapshot);
    // The caller's full readPending must surface the record and drop the cache.
    const pending = journal.readPending();
    expect(pending.map(item => item.id)).toContain(snapshot.id);
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
  });

  it('keeps trusting a fresh stamp within the monotonic age cap', () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    journal.readPending();
    mono += 30_000;
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(true);
  });

  it('revalidates after the monotonic age cap even if wall clock recovered', () => {
    const journal = new WorkerOutputJournal(dir, app, sid);
    journal.readPending();
    const armedWall = wall;
    // Roll back then let the wall clock advance past scannedAt again (the
    // 5s-pump phase where a wall-only guard stops firing), while monotonic
    // time runs past the bounded trust window.
    wall = armedWall - 120_000;
    wall = armedWall + 10_000;
    mono += 120_000;
    expect(WorkerOutputJournal.knownEmpty(dir, app, sid)).toBe(false);
  });
});
