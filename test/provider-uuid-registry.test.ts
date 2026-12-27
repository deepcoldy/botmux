import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import {
  MemoryProviderUuidRegistry,
  PROVIDER_UUID_REGISTRY_TTL_MS,
  SqliteProviderUuidRegistry,
  __testOnly_setProviderUuidRegistryHooks,
  buildProviderLineageKey,
  isCorruptSqliteOpenError,
  lineageKeyForRenderedContent,
} from '../src/services/provider-uuid-registry.js';
import {
  buildLegacyTurnRequestIdentity,
  buildTurnRequestIdentity,
  type TurnRequestIdentityInput,
} from '../src/core/turn-request-identity.js';

const baseIdentity = (pluginCardActionId?: string): TurnRequestIdentityInput => ({
  content: 'final answer body',
  destination: { mode: 'lark-im', larkAppId: 'cli_a', sessionId: 'sess-1', chatId: 'oc_1' },
  addressing: { mentions: [], replyTargetSenderOpenId: 'ou_owner' },
  presentation: { voice: false, slash: false },
  controls: { followThreadMode: 'off' },
  attachments: [],
  ...(pluginCardActionId ? { pluginCardActionId } : {}),
});

describe('provider UUID lineage key (version-independent, plugin-aware)', () => {
  it('is stable across identity schema v1/v2 serializations of the same structured input', () => {
    const input = baseIdentity('plugin-a');
    // The ledger key coordinate is folded into the core by the caller.
    const coreFromInput = { ledgerId: 'abc123', identity: input };
    const keyFromStructured = buildProviderLineageKey(coreFromInput);

    // The v2 serialized string (what cli passes as renderedContent) parses back
    // to the same semantic core after stripping the schema version tag.
    const v2 = buildTurnRequestIdentity(input);
    const keyFromV2String = lineageKeyForRenderedContent('abc123', v2);
    expect(keyFromV2String).toBe(keyFromStructured);

    // The v1 legacy serialization strips the plugin dimension AND pins version 1;
    // the structured-input key still carries the plugin attribution, so the
    // production cli path (which passes identityInput) keeps the true lineage.
    const v1 = buildLegacyTurnRequestIdentity(input);
    expect(v1).not.toBe(v2);
    const keyFromV1String = lineageKeyForRenderedContent('abc123', v1);
    expect(keyFromV1String).not.toBe(keyFromStructured);
  });

  it('distinguishes plugin A/B requests that differ only in pluginCardActionId', () => {
    const keyA = buildProviderLineageKey({ ledgerId: 'abc123', identity: baseIdentity('plugin-a') });
    const keyB = buildProviderLineageKey({ ledgerId: 'abc123', identity: baseIdentity('plugin-b') });
    const keyPlain = buildProviderLineageKey({ ledgerId: 'abc123', identity: baseIdentity() });
    expect(keyA).toMatch(/^[0-9a-f]{64}$/);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyPlain);
  });

  it('binds the ledger coordinates and semantic content into the key', () => {
    const k1 = buildProviderLineageKey({ ledgerId: 'L1', identity: baseIdentity('plugin-a') });
    const k2 = buildProviderLineageKey({ ledgerId: 'L2', identity: baseIdentity('plugin-a') });
    const changedContent = buildProviderLineageKey({
      ledgerId: 'L1',
      identity: { ...baseIdentity('plugin-a'), content: 'different body' },
    });
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(changedContent);
  });

  it('falls back to a content-bound key for non-identity JSON/plain strings', () => {
    const key = lineageKeyForRenderedContent('L1', 'plain bridge payload');
    const keyOther = lineageKeyForRenderedContent('L1', 'plain bridge payload');
    const keyDiff = lineageKeyForRenderedContent('L1', 'other payload');
    expect(key).toBe(keyOther);
    expect(key).not.toBe(keyDiff);
    // A JSON array (worker bridge content) is not an identity envelope.
    const arrKey = lineageKeyForRenderedContent('L1', JSON.stringify(['target', 'interactive', 'card']));
    expect(arrKey).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('isCorruptSqliteOpenError (quarantine scoping, Kimi 6252471190 P2-1)', () => {
  it('recognizes genuine corruption signatures', () => {
    expect(isCorruptSqliteOpenError(new Error('file is not a database'))).toBe(true);
    expect(isCorruptSqliteOpenError(new Error('SQLITE_NOTADB: file is not a database'))).toBe(true);
    expect(isCorruptSqliteOpenError(new Error('SQLITE_CORRUPT: database disk image is malformed'))).toBe(true);
  });

  it('does not classify permission/busy/path/IO errors as corruption', () => {
    expect(isCorruptSqliteOpenError(new Error('unable to open database file'))).toBe(false);
    expect(isCorruptSqliteOpenError(new Error('EACCES: permission denied, open'))).toBe(false);
    expect(isCorruptSqliteOpenError(new Error('SQLITE_BUSY: database is locked'))).toBe(false);
    expect(isCorruptSqliteOpenError(new Error('disk I/O error'))).toBe(false);
    expect(isCorruptSqliteOpenError(undefined)).toBe(false);
    expect(isCorruptSqliteOpenError('plain string error')).toBe(false);
  });
});

describe('MemoryProviderUuidRegistry', () => {
  it('bindOrGet is atomic first-writer-wins and get returns the authoritative binding', () => {
    const store = new MemoryProviderUuidRegistry();
    const first = store.bindOrGet({ lineageKey: 'k1', providerUuid: 'bts_first', ledgerId: 'L1' });
    expect(first).toMatchObject({ lineageKey: 'k1', providerUuid: 'bts_first' });

    // A concurrent/later bind with a different candidate must NOT replace it.
    const second = store.bindOrGet({ lineageKey: 'k1', providerUuid: 'bts_second', ledgerId: 'L1' });
    expect(second.providerUuid).toBe('bts_first');
    expect(store.get('k1')?.providerUuid).toBe('bts_first');

    // A fresh lineage gets its own UUID.
    const other = store.bindOrGet({ lineageKey: 'k2', providerUuid: 'bts_other' });
    expect(other.providerUuid).toBe('bts_other');
    expect(store.get('k2')?.providerUuid).toBe('bts_other');
  });

  it('hides expired bindings on read and prunes them', () => {
    const store = new MemoryProviderUuidRegistry();
    const now = Date.now();
    store.bindOrGet({ lineageKey: 'old', providerUuid: 'bts_old', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 1000 });
    store.bindOrGet({ lineageKey: 'new', providerUuid: 'bts_new', createdAt: now });
    expect(store.get('old', now)).toBeUndefined();
    expect(store.get('new', now)?.providerUuid).toBe('bts_new');
    expect(store.prune(now)).toBe(1);
    expect(store.get('old', now)).toBeUndefined();
  });

  it('refreshes an expired binding on bindOrGet instead of returning the stale UUID (#4949 R3)', () => {
    const store = new MemoryProviderUuidRegistry();
    const now = Date.now();
    store.bindOrGet({ lineageKey: 'old', providerUuid: 'bts_old', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 1000 });
    // A late re-bind of the same lineage after TTL must mint/persist the new UUID.
    const rebound = store.bindOrGet({ lineageKey: 'old', providerUuid: 'bts_new', createdAt: now });
    expect(rebound.providerUuid).toBe('bts_new');
    expect(store.get('old', now)?.providerUuid).toBe('bts_new');
    // A live row still wins first-writer-wins and is not overwritten.
    store.bindOrGet({ lineageKey: 'live', providerUuid: 'bts_live', createdAt: now });
    const race = store.bindOrGet({ lineageKey: 'live', providerUuid: 'bts_later', createdAt: now });
    expect(race.providerUuid).toBe('bts_live');
  });
});

describe('SqliteProviderUuidRegistry', () => {
  let dir: string;
  const stores: SqliteProviderUuidRegistry[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pr4872-uuid-reg-'));
  });
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists bindings across instances (new process restart) and keeps first writer', () => {
    const dbPath = join(dir, 'provider-uuid-registry.sqlite');
    const first = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(first);
    const bound = first.bindOrGet({ lineageKey: 'lineage-1', providerUuid: 'bts_persisted_1', ledgerId: 'L1' });
    expect(bound.providerUuid).toBe('bts_persisted_1');
    first.close();
    stores.pop();

    // Reopen the same DB file (simulates a retry in a new CLI process after
    // the ledger record was deleted).
    const second = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(second);
    expect(second.get('lineage-1')?.providerUuid).toBe('bts_persisted_1');

    // A competing candidate for the same lineage loses to the persisted UUID.
    const race = second.bindOrGet({ lineageKey: 'lineage-1', providerUuid: 'bts_competing' });
    expect(race.providerUuid).toBe('bts_persisted_1');
    expect(second.get('lineage-1')?.providerUuid).toBe('bts_persisted_1');

    // Distinct lineage (plugin B) gets its own row/UUID.
    const b = second.bindOrGet({ lineageKey: 'lineage-b', providerUuid: 'bts_plugin_b' });
    expect(b.providerUuid).toBe('bts_plugin_b');
  });

  it('prunes expired rows from SQLite', () => {
    const store = SqliteProviderUuidRegistry.open(join(dir, 'reg.sqlite'));
    stores.push(store);
    const now = Date.now();
    store.bindOrGet({ lineageKey: 'old', providerUuid: 'bts_old', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 5000 });
    store.bindOrGet({ lineageKey: 'fresh', providerUuid: 'bts_fresh', createdAt: now });
    expect(store.get('old', now)).toBeUndefined();
    const removed = store.prune(now, PROVIDER_UUID_REGISTRY_TTL_MS);
    expect(removed).toBe(1);
    expect(store.get('fresh', now)?.providerUuid).toBe('bts_fresh');
  });

  it('SQLite bindOrGet refreshes an expired row atomically and keeps first-writer-wins for live rows (#4949 R3)', () => {
    const store = SqliteProviderUuidRegistry.open(join(dir, 'expired-bind.sqlite'));
    stores.push(store);
    const now = Date.now();
    // Seed an expired row directly (as if a contention-skipped startup prune left it).
    store.bindOrGet({ lineageKey: 'old', providerUuid: 'bts_old', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 1000 });
    const rebound = store.bindOrGet({ lineageKey: 'old', providerUuid: 'bts_new' });
    expect(rebound.providerUuid).toBe('bts_new');
    expect(store.get('old')?.providerUuid).toBe('bts_new');

    // A live row must not be overwritten by a competing candidate.
    store.bindOrGet({ lineageKey: 'live', providerUuid: 'bts_live' });
    const race = store.bindOrGet({ lineageKey: 'live', providerUuid: 'bts_later' });
    expect(race.providerUuid).toBe('bts_live');
    expect(store.get('live')?.providerUuid).toBe('bts_live');
  });

  it('does not quarantine/rename the path on a non-corruption open failure (directory path)', async () => {
    // P2-1: pointing the DB path at an existing directory fails to open with a
    // path error that is NOT corruption; open() must rethrow without renaming
    // anything (the directory stays in place and no .corrupt- marker appears).
    const dirPath = dir;
    // open() is synchronous and rethrows the non-corruption path error.
    expect(() => SqliteProviderUuidRegistry.open(dirPath)).toThrow();
    expect(existsSync(dirPath)).toBe(true);
    expect(readdirSync(dir).some(name => name.includes('.corrupt-'))).toBe(false);
  });

  it('survives the peer-rename ENOENT window between failed open and the file-kind gate', () => {
    // Deterministic replica of the race that killed one child in the 6-process
    // storm on a loaded self-hosted runner (CI run 48294813953, bun shard
    // 1/3: child exited 1 with "file is not a database" rethrown). The elected
    // recovery peer has renamed the corrupt main file away but not yet
    // recreated it. A pre-lock stat saw ENOENT and rethrew; the recovery must
    // instead take the lock and recreate a healthy registry.
    const dbPath = join(dir, 'catch-window.sqlite');
    writeFileSync(dbPath, 'not a sqlite database '.repeat(64));
    let hookCalls = 0;
    __testOnly_setProviderUuidRegistryHooks({
      afterCorruptOpenCatch: p => {
        hookCalls += 1;
        renameSync(p, `${p}.corrupt-peer`);
      },
    });
    let store: SqliteProviderUuidRegistry | undefined;
    try {
      store = SqliteProviderUuidRegistry.open(dbPath);
      store.bindOrGet({ lineageKey: 'window-lineage', providerUuid: 'bts_window_seed', ledgerId: 'L' });
    } finally {
      __testOnly_setProviderUuidRegistryHooks(undefined);
      store?.close();
    }
    expect(hookCalls).toBe(1);
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}.corrupt-peer`)).toBe(true);

    const reopened = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(reopened);
    try {
      expect(reopened.get('window-lineage')?.providerUuid).toBe('bts_window_seed');
    } finally {
      reopened.close();
      stores.pop();
    }
  });

  it('converges distinct candidates when a recovery renames main while another process creates (two-process split)', async () => {
    // Deterministic replica of a deeper recovery interleaving found by an
    // independent two-process probe: the recoverer renames the corrupt main DB and
    // pauses BEFORE moving -wal/-shm; a lock-free opener materializes a fresh
    // DB and binds a different candidate; the recoverer then renames the
    // opener's live WAL/SHM, so the two senders mint different UUIDs for one
    // lineage. With every open serialized by the quarantine mutex the opener
    // cannot create during the pause, so both candidates converge.
    const dbPath = join(dir, 'split.sqlite');
    writeFileSync(dbPath, 'not a sqlite database '.repeat(64));
    const f = (name: string) => join(dir, name);
    const waitForFile = async (name: string, timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (!existsSync(f(name))) {
        if (Date.now() > deadline) return false;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      return true;
    };
    const outcomeOf = (ch: ReturnType<typeof spawnTsEvalWithRepoImports>) => new Promise<{ code: number | null; err: string }>(resolve => {
      let err = '';
      ch.stderr?.on('data', d => { err += String(d); });
      ch.on('close', code => resolve({ code, err }));
      ch.on('error', e => resolve({ code: -1, err: String(e) }));
    });

    const holderSource = `
      import { writeFileSync, existsSync } from 'node:fs';
      import { join } from 'node:path';
      import { SqliteProviderUuidRegistry, __testOnly_setProviderUuidRegistryHooks } from './src/services/provider-uuid-registry.js';
      const dir = process.env.PROBE_DIR;
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      __testOnly_setProviderUuidRegistryHooks({
        afterMainRename: () => {
          writeFileSync(join(dir, 'holder-window'), '1');
          const deadline = Date.now() + 20000;
          while (Date.now() < deadline && !existsSync(join(dir, 'release-holder'))) sleep(50);
        },
      });
      const store = SqliteProviderUuidRegistry.open(join(dir, 'split.sqlite'));
      const binding = store.bindOrGet({ lineageKey: 'split-lineage', providerUuid: 'bts_holder', ledgerId: 'L' });
      writeFileSync(join(dir, 'holder-result'), binding.providerUuid);
      const exitDeadline = Date.now() + 20000;
      while (Date.now() < exitDeadline && !existsSync(join(dir, 'holder-exit'))) sleep(50);
      store.close();
    `;
    const openerSource = `
      import { writeFileSync, existsSync } from 'node:fs';
      import { join } from 'node:path';
      import { SqliteProviderUuidRegistry } from './src/services/provider-uuid-registry.js';
      const dir = process.env.PROBE_DIR;
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      writeFileSync(join(dir, 'opener-start'), '1');
      const store = SqliteProviderUuidRegistry.open(join(dir, 'split.sqlite'));
      const binding = store.bindOrGet({ lineageKey: 'split-lineage', providerUuid: 'bts_opener', ledgerId: 'L' });
      writeFileSync(join(dir, 'opener-result'), binding.providerUuid);
      const exitDeadline = Date.now() + 20000;
      while (Date.now() < exitDeadline && !existsSync(join(dir, 'opener-exit'))) sleep(50);
      store.close();
    `;

    const env = { ...process.env, PROBE_DIR: dir };
    const holder = spawnTsEvalWithRepoImports(holderSource, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const holderDone = outcomeOf(holder);
    expect(await waitForFile('holder-window', 20_000)).toBe(true);

    const opener = spawnTsEvalWithRepoImports(openerSource, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const openerDone = outcomeOf(opener);
    expect(await waitForFile('opener-start', 20_000)).toBe(true);

    // On a lock-free fast path the already-booted opener creates and binds
    // within milliseconds while the holder is paused. On the fixed code the
    // opener blocks on the mutex and produces no result yet; either way we
    // release the holder after this short bounded window.
    await waitForFile('opener-result', 1_500);
    writeFileSync(f('release-holder'), '1');

    expect(await waitForFile('opener-result', 20_000)).toBe(true);
    expect(await waitForFile('holder-result', 20_000)).toBe(true);
    const holderUuid = readFileSync(f('holder-result'), 'utf8').trim();
    const openerUuid = readFileSync(f('opener-result'), 'utf8').trim();

    // Release the live connections so both children exit cleanly.
    writeFileSync(f('opener-exit'), '1');
    writeFileSync(f('holder-exit'), '1');
    const [holderOut, openerOut] = await Promise.all([holderDone, openerDone]);
    expect(holderOut.code, holderOut.err.slice(-800)).toBe(0);
    expect(openerOut.code, openerOut.err.slice(-800)).toBe(0);

    expect(['bts_holder', 'bts_opener']).toContain(holderUuid);
    // The split bug returned two different UUIDs; the mutex fix must converge.
    expect(openerUuid).toBe(holderUuid);

    const reopened = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(reopened);
    try {
      expect(reopened.get('split-lineage')?.providerUuid).toBe(holderUuid);
    } finally {
      reopened.close();
      stores.pop();
    }
  }, 60_000);

  it('serializes concurrent corrupt-DB recovery across processes (P3 lock regression)', async () => {
    // Kimi P3 (review 6253286726): without the cross-process quarantine lock
    // a storm of openers races renames/recreate and surfaces BUSY/IO errors.
    // Six real child processes open the same corrupt registry concurrently;
    // the locked recovery must let every child succeed on the converged DB.
    const dbPath = join(dir, 'concurrent-corrupt.sqlite');
    writeFileSync(dbPath, 'not a sqlite database '.repeat(64));
    const childSource = `
      import { SqliteProviderUuidRegistry } from './src/services/provider-uuid-registry.js';
      const store = SqliteProviderUuidRegistry.open(${JSON.stringify(dbPath)});
      try {
        store.bindOrGet({ lineageKey: 'concurrent-lineage', providerUuid: 'bts_concurrent_seed', ledgerId: 'L' });
      } finally {
        store.close();
      }
      console.log('CHILD_OK');
    `;
    const children = Array.from({ length: 6 }, () => spawnTsEvalWithRepoImports(childSource, {
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
    const outcomes = await Promise.all(children.map(ch => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
      let out = '';
      let err = '';
      ch.stdout?.on('data', d => { out += String(d); });
      ch.stderr?.on('data', d => { err += String(d); });
      ch.on('close', code => resolve({ code, out, err }));
      ch.on('error', e => resolve({ code: -1, out: '', err: String(e) }));
    })));
    for (const r of outcomes) {
      expect(r.code, r.err.slice(-500)).toBe(0);
      expect(r.out).toContain('CHILD_OK');
    }
    const reopened = SqliteProviderUuidRegistry.open(dbPath);
    try {
      expect(reopened.get('concurrent-lineage')?.providerUuid).toBe('bts_concurrent_seed');
    } finally {
      reopened.close();
    }
  }, 120_000);

  it('opens an already-initialized WAL registry without contending on an active writer lock (#4949)', () => {
    const dbPath = join(dir, 'busy-writer.sqlite');
    const initial = SqliteProviderUuidRegistry.open(dbPath);
    initial.bindOrGet({ lineageKey: 'live-lineage', providerUuid: 'bts_live_1', ledgerId: 'L' });
    initial.close();

    // Hold a real SQLite write transaction on another connection so any
    // unnecessary write lock during openHealthy (journal_mode=WAL / DDL / empty prune)
    // would block or throw SQLITE_BUSY.
    const writer = openDatabaseSyncOrThrow(dbPath);
    writer.exec('BEGIN IMMEDIATE');
    try {
      const started = Date.now();
      const reader = SqliteProviderUuidRegistry.open(dbPath);
      try {
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(reader.get('live-lineage')?.providerUuid).toBe('bts_live_1');
      } finally {
        reader.close();
      }
    } finally {
      try { writer.exec('ROLLBACK'); } catch { /* ignore */ }
      writer.close();
    }
  });

  it('startup prune does not hold the quarantine lock behind a long writer, so queued openers never time out (#4949 R2)', async () => {
    // Review of #5867 R2: when an expired row exists the startup prune DELETE
    // inherited the 30s steady-state busy timeout and blocked INSIDE the
    // cross-process quarantine lock. The first opener held the lock ~30s, so
    // openers queued behind it hit their own 30s lock-acquisition budget and
    // exited with FILE_LOCK_TIMEOUT. The startup prune is best-effort and must
    // use a zero budget: it skips immediately on contention and the TTL read
    // filter keeps expired rows unserved until a later sweep.
    const dbPath = join(dir, 'prune-lock-queue.sqlite');
    const seed = SqliteProviderUuidRegistry.open(dbPath);
    seed.bindOrGet({
      lineageKey: 'expired-lineage',
      providerUuid: 'bts_expired',
      ledgerId: 'L',
      createdAt: Date.now() - PROVIDER_UUID_REGISTRY_TTL_MS - 1000,
    });
    seed.close();

    // Independent holder keeps a real write transaction for longer than the
    // 30s quarantine-lock budget. Killed as soon as the openers settle, so the
    // fixed-code run does not wait the full hold.
    const holderSource = `
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(${JSON.stringify(dbPath)});
      db.exec('PRAGMA busy_timeout=0;');
      db.exec('BEGIN IMMEDIATE');
      console.log('HOLDER_READY');
      setTimeout(() => {
        try { db.exec('ROLLBACK'); } catch {}
        try { db.close(); } catch {}
        process.exit(0);
      }, 45_000);
    `;
    const holder = spawnTsEvalWithRepoImports(holderSource, { stdio: ['ignore', 'pipe', 'pipe'] });
    let holderOut = '';
    let holderErr = '';
    holder.stdout?.on('data', d => { holderOut += String(d); });
    holder.stderr?.on('data', d => { holderErr += String(d); });
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 15_000;
      const tick = () => {
        if (holderOut.includes('HOLDER_READY')) return resolve();
        if (Date.now() > deadline) return reject(new Error(`holder did not become ready: ${holderErr.slice(-500)}`));
        setTimeout(tick, 50);
      };
      tick();
    });

    const openerSource = `
      import { SqliteProviderUuidRegistry } from './src/services/provider-uuid-registry.js';
      try {
        const store = SqliteProviderUuidRegistry.open(${JSON.stringify(dbPath)});
        store.close();
        console.log('OPENER_OK');
        process.exit(0);
      } catch (e) {
        console.error('OPENER_FAIL', (e && e.code) ? e.code : '', (e && e.message) ? e.message : String(e));
        process.exit(1);
      }
    `;
    const runOpener = (): Promise<{ code: number | null; out: string; err: string }> => new Promise((resolve) => {
      const ch = spawnTsEvalWithRepoImports(openerSource, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      ch.stdout?.on('data', d => { out += String(d); });
      ch.stderr?.on('data', d => { err += String(d); });
      ch.on('close', code => resolve({ code, out, err }));
      ch.on('error', e => resolve({ code: -1, out: '', err: String(e) }));
    });

    try {
      // Let opener 1 acquire the quarantine lock and enter its startup prune
      // before the queue forms, matching the cross-process recovery topology.
      const first = runOpener();
      await new Promise(r => setTimeout(r, 2_000));
      const queued = [runOpener(), runOpener()];
      const outcomes = await Promise.all([first, ...queued]);
      for (const o of outcomes) {
        expect(o.code, o.err.slice(-800)).toBe(0);
        expect(o.out).toContain('OPENER_OK');
        expect(o.err).not.toContain('FILE_LOCK_TIMEOUT');
      }
    } finally {
      holder.kill('SIGTERM');
    }
  }, 90_000);

  const startTimedWriterHolder = (dbPath: string, holdMs: number) => {
    const source = `
      import { openDatabaseSyncOrThrow } from './src/services/sqlite-compat.js';
      const db = openDatabaseSyncOrThrow(${JSON.stringify(dbPath)});
      db.exec('PRAGMA busy_timeout=0;');
      db.exec('BEGIN IMMEDIATE');
      console.log('HOLDER_READY');
      setTimeout(() => {
        try { db.exec('ROLLBACK'); } catch {}
        try { db.close(); } catch {}
        process.exit(0);
      }, ${holdMs});
    `;
    const proc = spawnTsEvalWithRepoImports(source, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout?.on('data', d => { out += String(d); });
    proc.stderr?.on('data', d => { err += String(d); });
    const ready = new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 15_000;
      const tick = () => {
        if (out.includes('HOLDER_READY')) return resolve();
        if (Date.now() > deadline) return reject(new Error(`holder not ready: ${err.slice(-400)}`));
        setTimeout(tick, 50);
      };
      tick();
    });
    const exited = new Promise<number | null>(resolve => proc.on('close', code => resolve(code)));
    return { proc, ready, exited, getErr: () => err };
  };

  it('bindOrGet returns the fresh UUID after a contention-skipped startup prune leaves an expired row (#4949 R3)', async () => {
    const dbPath = join(dir, 'expired-prune-skip.sqlite');
    const seed = SqliteProviderUuidRegistry.open(dbPath);
    seed.bindOrGet({
      lineageKey: 'expired-lineage',
      providerUuid: 'bts_old',
      ledgerId: 'L',
      createdAt: Date.now() - PROVIDER_UUID_REGISTRY_TTL_MS - 1000,
    });
    seed.close();

    const holder = startTimedWriterHolder(dbPath, 1_500);
    await holder.ready;
    // Open while the writer holds the lock: the zero-budget startup prune skips
    // and leaves the expired row.
    const opened = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(opened);
    await holder.exited; // lock released
    try {
      const binding = opened.bindOrGet({ lineageKey: 'expired-lineage', providerUuid: 'bts_new', ledgerId: 'L' });
      expect(binding.providerUuid).toBe('bts_new');
      expect(opened.get('expired-lineage')?.providerUuid).toBe('bts_new');
    } finally {
      opened.close();
      const i = stores.indexOf(opened);
      if (i >= 0) stores.splice(i, 1);
    }
  }, 30_000);

  it('restores the 30s busy budget after the zero-budget startup prune so later binds wait on a writer (#4949 R3)', async () => {
    const dbPath = join(dir, 'busy-restore.sqlite');
    // Pre-create the schema so the opener takes the read-only fast path while
    // the holder owns the write lock; the subsequent bind is the first write
    // and is what must honor the restored budget.
    const boot = SqliteProviderUuidRegistry.open(dbPath);
    boot.close();
    const holder = startTimedWriterHolder(dbPath, 3_000);
    await holder.ready;
    const registry = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(registry);
    const started = Date.now();
    try {
      // This bind needs the write lock the holder still owns; the restored 30s
      // budget must make it wait for release rather than fail with SQLITE_BUSY.
      const binding = registry.bindOrGet({ lineageKey: 'k', providerUuid: 'bts_waited', ledgerId: 'L' });
      const elapsed = Date.now() - started;
      expect(binding.providerUuid).toBe('bts_waited');
      expect(elapsed).toBeGreaterThan(1_000);
    } finally {
      registry.close();
      const i = stores.indexOf(registry);
      if (i >= 0) stores.splice(i, 1);
      holder.proc.kill('SIGTERM');
    }
  }, 30_000);

  it('aligns Memory and SQLite bindOrGet/get expiry semantics on non-positive createdAt and exact TTL boundary (#4949 R3)', () => {
    const dbPath = join(dir, 'ttl-parity.sqlite');
    const sqlite = SqliteProviderUuidRegistry.open(dbPath);
    stores.push(sqlite);
    const memory = new MemoryProviderUuidRegistry();
    const now = Date.now();

    for (const [label, store] of [['memory', memory], ['sqlite', sqlite]] as const) {
      // Non-positive timestamps (0 and -1) are treated as non-expiring by
      // isProviderUuidBindingExpired: both get() and bindOrGet() must preserve
      // the existing binding.
      for (const nonPositive of [0, -1]) {
        const key = `non-positive-${nonPositive}`;
        store.bindOrGet({ lineageKey: key, providerUuid: 'bts_old', ledgerId: 'L', createdAt: nonPositive });
        expect(store.get(key, now)?.providerUuid, `${label} get(${nonPositive})`).toBe('bts_old');
        const kept = store.bindOrGet({ lineageKey: key, providerUuid: 'bts_new', ledgerId: 'L', createdAt: now });
        expect(kept.providerUuid, `${label} bindOrGet(${nonPositive})`).toBe('bts_old');
        expect(store.get(key, now)?.providerUuid, `${label} post-bind get(${nonPositive})`).toBe('bts_old');
      }

      // Exact TTL boundary (now - createdAt === TTL): still live -> keep existing.
      const exactKey = 'exact-ttl';
      store.bindOrGet({
        lineageKey: exactKey,
        providerUuid: 'bts_exact',
        ledgerId: 'L',
        createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS,
      });
      expect(store.get(exactKey, now)?.providerUuid, `${label} get(exact TTL)`).toBe('bts_exact');
      const keptExact = store.bindOrGet({
        lineageKey: exactKey,
        providerUuid: 'bts_exact_new',
        ledgerId: 'L',
        createdAt: now,
      });
      expect(keptExact.providerUuid, `${label} bindOrGet(exact TTL)`).toBe('bts_exact');

      // 1ms past TTL (now - createdAt === TTL + 1): expired -> refresh atomically.
      const expiredKey = 'expired-ttl-plus-1';
      store.bindOrGet({
        lineageKey: expiredKey,
        providerUuid: 'bts_stale',
        ledgerId: 'L',
        createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 1,
      });
      expect(store.get(expiredKey, now), `${label} get(TTL+1ms)`).toBeUndefined();
      const refreshed = store.bindOrGet({
        lineageKey: expiredKey,
        providerUuid: 'bts_fresh',
        ledgerId: 'L',
        createdAt: now,
      });
      expect(refreshed.providerUuid, `${label} bindOrGet(TTL+1ms)`).toBe('bts_fresh');
      expect(store.get(expiredKey, now)?.providerUuid, `${label} post-refresh get(TTL+1ms)`).toBe('bts_fresh');
    }
  });

  it('prune keeps non-positive timestamps aligned with Memory and the expiry guard (#4949 R4 follow-up)', () => {
    const now = Date.now();
    for (const ts of [0, -1]) {
      const key = `prune-non-positive-${ts}`;
      const sqlite = SqliteProviderUuidRegistry.open(join(dir, `prune-zero-${ts}.sqlite`));
      const memory = new MemoryProviderUuidRegistry();
      for (const store of [sqlite, memory]) {
        store.bindOrGet({ lineageKey: key, providerUuid: 'bts_old', ledgerId: 'L', createdAt: ts });
      }
      expect(sqlite.prune(now, PROVIDER_UUID_REGISTRY_TTL_MS)).toBe(0);
      expect(memory.prune(now, PROVIDER_UUID_REGISTRY_TTL_MS)).toBe(0);
      expect(sqlite.get(key, now)?.providerUuid).toBe('bts_old');
      expect(memory.get(key, now)?.providerUuid).toBe('bts_old');
      sqlite.close();
    }
    // A genuinely expired positive row is still swept.
    const fresh = SqliteProviderUuidRegistry.open(join(dir, 'prune-positive.sqlite'));
    fresh.bindOrGet({ lineageKey: 'old-pos', providerUuid: 'bts_old', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 1 });
    expect(fresh.prune(now, PROVIDER_UUID_REGISTRY_TTL_MS)).toBe(1);
    fresh.close();
  });

  it('pins the PRUNE DELETE guard with a mixed table so removing only that guard bites (#4949 R5)', () => {
    // Kimi R5: with the HAS_EXPIRED probe guarded but the DELETE guard removed,
    // a table holding ONLY non-positive rows short-circuits and the mutation
    // escapes. Putting non-positive and positive-expired rows in ONE store makes
    // the probe proceed to the DELETE; the DELETE must remove exactly the one
    // positive-expired row and retain the 0/-1/at-TTL rows.
    const now = Date.now();
    const store = SqliteProviderUuidRegistry.open(join(dir, 'prune-mixed.sqlite'));
    stores.push(store);
    store.bindOrGet({ lineageKey: 'zero', providerUuid: 'u0', createdAt: 0 });
    store.bindOrGet({ lineageKey: 'neg', providerUuid: 'un', createdAt: -1 });
    store.bindOrGet({ lineageKey: 'at-ttl', providerUuid: 'ueq', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS });
    store.bindOrGet({ lineageKey: 'expired', providerUuid: 'uold', createdAt: now - PROVIDER_UUID_REGISTRY_TTL_MS - 1000 });

    expect(store.prune(now, PROVIDER_UUID_REGISTRY_TTL_MS)).toBe(1);
    expect(store.get('expired', now)).toBeUndefined();
    expect(store.get('zero', now)?.providerUuid).toBe('u0');
    expect(store.get('neg', now)?.providerUuid).toBe('un');
    expect(store.get('at-ttl', now)?.providerUuid).toBe('ueq');
  });
});
