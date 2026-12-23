import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

function runNativeBun(scenario: string, body: string): void {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sqlite-bun-close-')));
  const source = `
    import assert from 'node:assert/strict';
    import { readdirSync, readlinkSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { join } from 'node:path';
    import { Database } from 'bun:sqlite';
    import { openDatabaseSync, openDatabaseSyncNow, openDatabaseSyncOrThrow } from ${JSON.stringify(join(process.cwd(), 'src/services/sqlite-compat.ts'))};
    assert.equal(typeof Bun, 'object');
    const directory = ${JSON.stringify(directory)};
    const databasePath = join(directory, 'group-secretary-tasks.sqlite');
    const paths = [databasePath, databasePath + '-wal', databasePath + '-shm'];
    function handles() {
      const counts = Object.fromEntries(paths.map(path => [path, 0]));
      if (process.platform === 'linux') {
        for (const descriptor of readdirSync('/proc/self/fd')) {
          try {
            const path = readlinkSync('/proc/self/fd/' + descriptor);
            if (Object.hasOwn(counts, path)) counts[path]++;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
      } else {
        const output = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(process.pid), '-Ffn'], { encoding: 'utf8' });
        let descriptor = '';
        for (const line of output.split('\\n')) {
          if (line.startsWith('f')) descriptor = line.slice(1);
          if (line.startsWith('n') && /^\\d+$/.test(descriptor)) {
            const path = line.slice(1);
            if (Object.hasOwn(counts, path)) counts[path]++;
          }
        }
      }
      return counts;
    }
    function report(details) {
      console.log(JSON.stringify({ scenario: ${JSON.stringify(scenario)}, runtime: 'bun', version: Bun.version,
        executable: process.execPath, ...details }));
    }
    ${body}
  `;
  try {
    const child = spawnSyncBunTsEvalWithRepoImports(source, {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, HOME: directory, USERPROFILE: directory, SESSION_DATA_DIR: directory },
    });
    if (child.stdout) console.log(String(child.stdout).trim());
    expect(child.error).toBeUndefined();
    expect(child.status, String(child.stderr)).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('native Bun SQLite close', () => {
  it('detects a retained open database descriptor before checking release', () => {
    runNativeBun('negative-control', `
      const baseline = handles();
      const database = new Database(databasePath);
      database.exec('PRAGMA journal_mode=WAL; CREATE TABLE probe(value INTEGER)');
      const statement = database.prepare('SELECT * FROM probe');
      statement.all();
      const retained = handles();
      assert.ok(paths.every(path => retained[path] > baseline[path]));
      assert.throws(() => assert.deepEqual(retained, baseline));
      statement.finalize();
      database.close(true);
      const released = handles();
      report({ baseline, retained, released });
      assert.deepEqual(released, baseline);
    `);
  });

  it('preserves statement reuse, transactions, read-only opens and failure contracts across open APIs', () => {
    runNativeBun('compatibility-contracts', `
      const baseline = handles();
      const statements = [];
      for (const open of [openDatabaseSyncOrThrow, openDatabaseSyncNow, openDatabaseSync]) {
        const database = await open(databasePath);
        assert.ok(database);
        database.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS probe(value INTEGER UNIQUE)');
        const insert = database.prepare('INSERT INTO probe VALUES(?)');
        const select = database.prepare('SELECT value FROM probe ORDER BY value');
        statements.push(insert, select);
        database.exec('BEGIN IMMEDIATE');
        assert.equal(Number(insert.run(1).changes), 1);
        assert.ok(Number(insert.run(2).lastInsertRowid) > 0);
        database.exec('COMMIT');
        assert.deepEqual(select.all(), [{ value: 1 }, { value: 2 }]);
        assert.deepEqual(select.get(), { value: 1 });
        assert.equal(database.prepare('SELECT value FROM probe WHERE value = -1').get(), undefined);
        database.exec('BEGIN IMMEDIATE');
        insert.run(3);
        assert.throws(() => insert.run(1));
        database.exec('ROLLBACK');
        assert.deepEqual(select.all(), [{ value: 1 }, { value: 2 }]);
        database.exec('DELETE FROM probe; BEGIN IMMEDIATE');
        insert.run(4);
        database.close();
        assert.throws(() => select.all());
        assert.throws(() => insert.run(5));
        assert.throws(() => database.prepare('SELECT 1'));
        database.close();
        const readonly = await open(databasePath, { readOnly: true });
        assert.ok(readonly);
        const read = readonly.prepare('SELECT value FROM probe');
        statements.push(read);
        assert.deepEqual(read.all(), []);
        assert.throws(() => readonly.prepare('INSERT INTO probe VALUES(5)').run());
        readonly.close();
        assert.throws(() => read.get());
      }
      const missing = join(directory, 'absent', 'database.sqlite');
      assert.equal(openDatabaseSyncNow(missing), null);
      assert.throws(() => openDatabaseSyncOrThrow(missing));
      await assert.rejects(openDatabaseSync(missing));
      const released = handles();
      report({ retainedStatements: statements.length, baseline, released });
      assert.deepEqual(released, baseline);
    `);
  }, 90_000);
});
