import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  CARD_ACTION_PROVENANCE_TTL_MS,
  MemoryCardActionProvenanceStore,
  SqliteCardActionProvenanceStore,
} from '../src/core/plugins/card-action-provenance.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

describe('card action provenance store (memory)', () => {
  it('records, reads and refreshes the same owner by message id', () => {
    const store = new MemoryCardActionProvenanceStore();
    const now = Date.now();
    const first = store.record({ messageId: 'om_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send', createdAt: now });
    expect(first).toMatchObject({ conflict: false, refreshed: false });
    expect(store.get('om_1')).toMatchObject({ messageId: 'om_1', pluginId: 'demo', larkAppId: 'cli_a' });

    // A repeated write from the SAME owner refreshes source/timestamp.
    const refresh = store.record({ messageId: 'om_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'plugin-card-response', createdAt: now + 1 });
    expect(refresh).toMatchObject({ conflict: false, refreshed: true });
    expect(store.get('om_1')).toMatchObject({ pluginId: 'demo', source: 'plugin-card-response' });

    // Missing/blank keys are ignored.
    expect(store.record({ messageId: '  ', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' })).toBeUndefined();
    expect(store.get('  ')).toBeUndefined();
    expect(store.get('om_missing')).toBeUndefined();
  });

  it('keeps the first plugin/app owner immutable against a conflicting replay write', () => {
    const store = new MemoryCardActionProvenanceStore();
    store.record({ messageId: 'om_replay', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });

    // A second plugin reusing the ledger-replayed message id must not rebind it.
    const takeover = store.record({ messageId: 'om_replay', larkAppId: 'cli_a', pluginId: 'plugin-b', source: 'cli-send' });
    expect(takeover?.conflict).toBe(true);
    expect(takeover?.refreshed).toBe(false);
    expect(takeover?.record.pluginId).toBe('plugin-a');
    expect(store.get('om_replay')?.pluginId).toBe('plugin-a');

    // A different app claiming the same id is likewise rejected.
    const appTakeover = store.record({ messageId: 'om_replay', larkAppId: 'cli_other', pluginId: 'plugin-a', source: 'cli-send' });
    expect(appTakeover?.conflict).toBe(true);
    expect(store.get('om_replay')).toMatchObject({ larkAppId: 'cli_a', pluginId: 'plugin-a' });
  });

  it('allows an explicit rebind only for a verified replacement-card response', () => {
    const store = new MemoryCardActionProvenanceStore();
    store.record({ messageId: 'om_card', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });

    // An ordinary cross-plugin write (e.g. a premature response write) stays refused.
    const premature = store.record({ messageId: 'om_card', larkAppId: 'cli_a', pluginId: 'plugin-b', source: 'plugin-card-response' });
    expect(premature?.conflict).toBe(true);
    expect(store.get('om_card')?.pluginId).toBe('plugin-a');

    // The gateway passes rebind:true only after a valid card response succeeded.
    const rebound = store.record({
      messageId: 'om_card', larkAppId: 'cli_a', pluginId: 'plugin-b',
      source: 'plugin-card-response', rebind: true,
    });
    expect(rebound).toMatchObject({ conflict: false, refreshed: true });
    expect(store.get('om_card')).toMatchObject({ pluginId: 'plugin-b', source: 'plugin-card-response' });
  });

  it('prunes by TTL and hides expired records on read even before pruning', () => {
    const store = new MemoryCardActionProvenanceStore();
    const now = Date.now();
    store.record({ messageId: 'om_old', larkAppId: 'cli_a', pluginId: 'demo', source: 'plugin-command', createdAt: now - CARD_ACTION_PROVENANCE_TTL_MS - 1000 });
    store.record({ messageId: 'om_fresh', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send', createdAt: now });

    // Read-side TTL enforcement: the expired row is not served.
    expect(store.get('om_old')).toBeUndefined();
    expect(store.get('om_fresh')?.pluginId).toBe('demo');

    // Explicit prune physically removes only older rows.
    expect(store.prune(now, CARD_ACTION_PROVENANCE_TTL_MS)).toBe(1);
    expect(store.get('om_old')).toBeUndefined();
    expect(store.get('om_fresh')).toBeDefined();
  });

  it('runs a throttled write-time prune so the fallback map cannot grow unbounded', () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.parse('2026-12-09T00:00:00.000Z');
      vi.setSystemTime(t0);
      const store = new MemoryCardActionProvenanceStore();
      store.record({
        messageId: 'om_old1', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send',
        createdAt: t0 - CARD_ACTION_PROVENANCE_TTL_MS - 1000,
      });
      // Within the 24h throttle window the write does not sweep; an explicit
      // prune still removes the expired row.
      vi.advanceTimersByTime(60 * 60 * 1000);
      store.record({ messageId: 'om_mid', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' });
      expect(store.prune(t0 + 3600_000, CARD_ACTION_PROVENANCE_TTL_MS)).toBe(1);

      // A second expired row, then crossing the throttle interval: the next
      // record's write-time sweep must physically delete it itself.
      store.record({
        messageId: 'om_old2', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send',
        createdAt: t0 - CARD_ACTION_PROVENANCE_TTL_MS - 1000,
      });
      vi.advanceTimersByTime(25 * 60 * 60 * 1000);
      store.record({ messageId: 'om_new', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' });
      // If the throttled sweep had not run, this explicit prune would return 1.
      expect(store.prune(t0 + 26 * 3600_000, CARD_ACTION_PROVENANCE_TTL_MS)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('card action provenance store (sqlite)', () => {
  let dir: string | undefined;
  let store: SqliteCardActionProvenanceStore | undefined;

  afterEach(() => {
    try { store?.close(); } catch { /* already closed */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('persists records across reopen, enforces the message-id PK and first-owner immutability', () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-'));
    const dbPath = join(dir, 'nested', 'provenance.sqlite');
    store = SqliteCardActionProvenanceStore.open(dbPath);
    expect(store.record({ messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' }))
      .toMatchObject({ conflict: false, refreshed: false });
    store.record({ messageId: 'om_card_2', larkAppId: 'cli_a', pluginId: 'plugin-cmd', source: 'plugin-command' });
    expect(store.get('om_card_1')?.pluginId).toBe('demo');
    store.close();

    // Reopen the same file: records survive and the schema is reused.
    store = SqliteCardActionProvenanceStore.open(dbPath);
    expect(store.get('om_card_1')).toMatchObject({ pluginId: 'demo', source: 'cli-send' });
    expect(store.get('om_card_2')?.source).toBe('plugin-command');

    // Same-owner write refreshes source (e.g. click-response provenance).
    const refresh = store.record({ messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'plugin-card-response' });
    expect(refresh).toMatchObject({ conflict: false, refreshed: true });
    expect(store.get('om_card_1')?.source).toBe('plugin-card-response');

    // A conflicting plugin write on the same message id is rejected atomically.
    const takeover = store.record({ messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'victim', source: 'plugin-card-response' });
    expect(takeover?.conflict).toBe(true);
    expect(takeover?.record.pluginId).toBe('demo');
    expect(store.get('om_card_1')).toMatchObject({ pluginId: 'demo', source: 'plugin-card-response' });

    // An explicit rebind (verified replacement-card response) replaces the owner.
    const rebind = store.record({
      messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'victim',
      source: 'plugin-card-response', rebind: true,
    });
    expect(rebind?.conflict).toBe(false);
    expect(store.get('om_card_1')).toMatchObject({ pluginId: 'victim', source: 'plugin-card-response' });

    // A TTL prune with a far-future reference removes all (recent) rows.
    expect(store.prune(Number.MAX_SAFE_INTEGER, 1)).toBeGreaterThanOrEqual(2);
    expect(store.get('om_card_1')).toBeUndefined();
    expect(store.get('om_card_2')).toBeUndefined();
  });

  it('enforces the TTL on SQLite reads before physical pruning and keeps fresh rows readable', () => {
    // R10 P3 gap: the SQLite `get` expiry guard must be pinned by a test that
    // fails when the guard is removed (the physical row still exists until prune).
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-ttl-'));
    const dbPath = join(dir, 'provenance.sqlite');
    store = SqliteCardActionProvenanceStore.open(dbPath);
    const now = Date.now();
    store.record({
      messageId: 'om_sqlite_expired', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send',
      createdAt: now - CARD_ACTION_PROVENANCE_TTL_MS - 1000,
    });
    store.record({
      messageId: 'om_sqlite_fresh', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send',
      createdAt: now,
    });

    // Expired row is hidden by the read-side guard even though no prune ran.
    expect(store.get('om_sqlite_expired')).toBeUndefined();
    // Fresh row is served normally.
    expect(store.get('om_sqlite_fresh')?.pluginId).toBe('demo');

    // The expired row is still physically present: an explicit prune deletes it
    // (proving the read assertion exercised the TTL guard, not a missing row).
    expect(store.prune(now, CARD_ACTION_PROVENANCE_TTL_MS)).toBe(1);
    expect(store.get('om_sqlite_expired')).toBeUndefined();
    expect(store.get('om_sqlite_fresh')).toBeDefined();
  });

  it('opens an initialized WAL database without blocking when another connection holds a write transaction (#5870)', () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-wal-lock-'));
    const dbPath = join(dir, 'provenance.sqlite');
    const seed = SqliteCardActionProvenanceStore.open(dbPath);
    seed.record({ messageId: 'om_live', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' });
    seed.close();

    // Hold an active SQLite write lock from a second connection. Because the
    // database is already in WAL mode with schema ready and no expired rows,
    // `open()` + initial `prune()` must stay read-only and return immediately
    // without blocking on busy_timeout or throwing SQLITE_BUSY.
    const writer = openDatabaseSyncOrThrow(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    try {
      store = SqliteCardActionProvenanceStore.open(dbPath);
      expect(store.get('om_live')).toMatchObject({ pluginId: 'demo', source: 'cli-send' });
      // No expired rows: prune skips DELETE and does not block on writer's lock.
      expect(store.prune()).toBe(0);
    } finally {
      try { writer.exec('ROLLBACK'); } catch { /* ignore */ }
      try { writer.close(); } catch { /* ignore */ }
    }
  });

  it('skips best-effort startup prune immediately when expired rows exist under an active writer, then prunes once unlocked (#5870)', () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-expired-lock-'));
    const dbPath = join(dir, 'provenance.sqlite');
    const now = Date.now();
    const seed = SqliteCardActionProvenanceStore.open(dbPath);
    seed.record({
      messageId: 'om_expired_lock',
      larkAppId: 'cli_a',
      pluginId: 'demo',
      source: 'cli-send',
      createdAt: now - CARD_ACTION_PROVENANCE_TTL_MS - 60_000,
    });
    seed.record({
      messageId: 'om_fresh_lock',
      larkAppId: 'cli_a',
      pluginId: 'demo',
      source: 'cli-send',
      createdAt: now,
    });
    seed.close();

    const writer = openDatabaseSyncOrThrow(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    try {
      // Expired row makes the startup prune reach its DELETE. It runs under a
      // zero busy budget, so open() must skip the contention immediately rather
      // than wait out the 30s steady-state budget. The generous bound still
      // distinguishes a fail-fast skip (milliseconds) from a 5s/30s wait.
      const startedAt = Date.now();
      store = SqliteCardActionProvenanceStore.open(dbPath);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(store.get('om_fresh_lock')).toMatchObject({ pluginId: 'demo' });
      expect(store.get('om_expired_lock')).toBeUndefined();
      store.close();
      store = undefined;
    } finally {
      try { writer.exec('ROLLBACK'); } catch { /* ignore */ }
      try { writer.close(); } catch { /* ignore */ }
    }

    // Once unlocked, opening physically prunes the expired row.
    store = SqliteCardActionProvenanceStore.open(dbPath);
    const verifyDb = openDatabaseSyncOrThrow(dbPath);
    try {
      const row = verifyDb.prepare(
        `SELECT count(*) AS count FROM card_action_provenance WHERE message_id = 'om_expired_lock'`,
      ).get() as { count?: number } | undefined;
      expect(Number(row?.count ?? -1)).toBe(0);
    } finally {
      verifyDb.close();
    }
  });

  it('rethrows initialization errors so the singleton can fall back to memory (#5870)', () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-corrupt-'));
    const dbPath = join(dir, 'corrupt.sqlite');
    // A file without the SQLite magic header opens lazily but fails on the first
    // page-touching PRAGMA (journal_mode), inside open()'s guarded section.
    // This pins the rethrow (the catch must not swallow); the explicit db.close()
    // in that path is verified by engine-level probes, not by this behavioral test.
    writeFileSync(dbPath, 'not a sqlite database'.repeat(8));
    expect(() => SqliteCardActionProvenanceStore.open(dbPath)).toThrow();
    // The directory is still usable for a fresh store after the failed open.
    store = SqliteCardActionProvenanceStore.open(join(dir, 'fresh.sqlite'));
    expect(store.record({ messageId: 'om_after_corrupt', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' }))
      .toMatchObject({ conflict: false });
  });

  it('restores the 30s busy budget after startup prune so steady-state writes wait for a held writer (#5870)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-restore-'));
    const dbPath = join(dir, 'provenance.sqlite');
    const lockedMarker = join(dir, 'holder-locked');
    const resultFile = join(dir, 'contender-result');
    const env = { ...process.env, PROBE_DIR: dir };

    // Initialize the schema once so the holder opens an already-ready WAL db.
    const seed = SqliteCardActionProvenanceStore.open(dbPath);
    seed.close();

    const outcomeOf = (ch: ReturnType<typeof spawnTsEvalWithRepoImports>) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        let err = '';
        ch.stderr?.on('data', d => { err += String(d); });
        ch.on('close', code => resolve({ code, err }));
        ch.on('error', e => resolve({ code: -1, err: String(e) }));
      });

    // Holder: acquire the write lock and block (Atomics.wait keeps the event
    // loop idle without releasing the transaction) long enough for the contender
    // to start and exercise its steady-state write wait.
    const holderSource = `
      import { writeFileSync } from 'node:fs';
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(${JSON.stringify(dbPath)});
      db.exec('BEGIN IMMEDIATE');
      writeFileSync(${JSON.stringify(lockedMarker)}, '1');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);
      try { db.exec('ROLLBACK'); } catch {}
      db.close();
    `;
    const holder = spawnTsEvalWithRepoImports(holderSource, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const holderDone = outcomeOf(holder);
    try {
      const markerDeadline = Date.now() + 20_000;
      while (!existsSync(lockedMarker) && Date.now() < markerDeadline) {
        await new Promise(r => setTimeout(r, 50));
      }
      expect(existsSync(lockedMarker), 'holder did not acquire the lock').toBe(true);

      // Contender in its own process: open() runs the zero-budget startup prune,
      // then a steady-state record() write must inherit the restored 30s budget.
      const contenderSource = `
        import { renameSync, writeFileSync } from 'node:fs';
        import { SqliteCardActionProvenanceStore } from './src/core/plugins/card-action-provenance.js';
        const t0 = Date.now();
        let result;
        try {
          const s = SqliteCardActionProvenanceStore.open(${JSON.stringify(dbPath)});
          const r = s.record({ messageId: 'om_restore', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' });
          result = { ok: Boolean(r), ms: Date.now() - t0 };
          s.close();
        } catch (e) {
          result = { ok: false, ms: Date.now() - t0, err: String((e && e.message) || e) };
        }
        // The parent reads as soon as the file exists. Publish either outcome in one rename.
        const file = ${JSON.stringify(resultFile)};
        writeFileSync(file + '.tmp', JSON.stringify(result));
        renameSync(file + '.tmp', file);
      `;
      const contender = spawnTsEvalWithRepoImports(contenderSource, { env, stdio: ['ignore', 'ignore', 'pipe'] });
      const contenderDone = outcomeOf(contender);
      const resultDeadline = Date.now() + 30_000;
      while (!existsSync(resultFile) && Date.now() < resultDeadline) {
        await new Promise(r => setTimeout(r, 100));
      }
      expect(existsSync(resultFile), 'contender did not finish').toBe(true);
      const result = JSON.parse(readFileSync(resultFile, 'utf8')) as { ok?: boolean; ms?: number; err?: string };
      expect(result.ok, result.err ?? 'contender write failed').toBe(true);
      // The write had to wait for the holder's ~8s lock. If the finally restore
      // is removed, busy_timeout stays 0 and the contender fails immediately
      // with SQLITE_BUSY (ok:false) rather than waiting.
      expect(result.ms ?? 0).toBeGreaterThan(1000);

      const holderOut = await holderDone;
      expect(holderOut.code, holderOut.err.slice(-800)).toBe(0);
      await contenderDone;
    } finally {
      try { holder.kill(); } catch { /* already exited */ }
    }
  }, 60_000);
});
