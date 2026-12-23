import { chmodSync, existsSync, statSync, opendirSync, readFileSync, unlinkSync, type Dir } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';

// The small indexed receipt survives removal of the hot projection. Never
// unlink before a successful FULL commit. On a crash between those operations,
// the original file is authoritative and the next pass retries idempotently.
const archive = (directory: string) => join(directory, 'terminal-v1.sqlite');
// SQLite may leave a zero-byte file between open() and the first CREATE.
// A committed archive has a durable marker. Never treat a truncated archive
// or a nonempty database with a missing table as an empty replay ledger.
function initialized(directory: string): boolean {
  const path = archive(directory);
  if (existsSync(path) && statSync(path).size > 0) return true;
  if (existsSync(path + '.ready')) throw new Error('missing terminal receipt database');
  return false;
}
function use<T>(directory: string, write: boolean, fn: (db: DatabaseSyncLike) => T): T {
  const path = archive(directory);
  if (write) initialized(directory);
  const db = openDatabaseSyncOrThrow(path, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=500');
    if (write) {
      chmodSync(path, 0o600);
      db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS terminal (id TEXT PRIMARY KEY, data BLOB NOT NULL)');
    }
    return fn(db);
  } finally { db.close(); }
}
function unpack(row: unknown): string {
  return inflateRawSync((row as {data: Uint8Array}).data).toString('utf8');
}
export function terminalReceipt(directory: string, id: string): string | undefined {
  if (!initialized(directory)) return;
  return use(directory, false, db => {
    const row = db.prepare('SELECT data FROM terminal WHERE id=?').get(id);
    return row ? unpack(row) : undefined;
  });
}
/** Explicit audit/export only. No active enumeration opens historical rows. */
export function visitTerminalReceipts(directory: string, visit: (id: string, read: () => string) => void): void {
  if (!initialized(directory)) return;
  use(directory, false, db => {
    let after = '';
    const page = db.prepare('SELECT id,data FROM terminal WHERE id>? ORDER BY id LIMIT 64');
    for (;;) {
      const rows = page.all(after) as Array<{id: string}>;
      if (!rows.length) break;
      for (const row of rows) { after = row.id; visit(row.id, () => unpack(row)); }
    }
  });
}
export function readHotRecord(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
const cursors = new Map<string, Dir>();
/** Low-frequency daemon maintenance. Bound visited entries including corrupt
 * and nonterminal files. A partial cursor is disposable across restarts. */
export function compactInternalRecords(directory: string,
  terminal: (id: string, json: string) => string | undefined,
  onError: (path: string, error: unknown) => void, limit = 64): number {
  if (!existsSync(directory)) return 0;
  let moved = 0;
  const dir = cursors.get(directory) ?? opendirSync(directory);
  cursors.set(directory, dir);
  const finish = () => { cursors.delete(directory); dir.closeSync(); };
  try {
    for (let i = 0; i < limit; i++) {
      const file = dir.readSync();
      if (!file) { finish(); break; }
      if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
      const id = file.name.slice(0, -5), path = join(directory, file.name);
      try {
        const initial = readHotRecord(path);
        if (!initial || terminal(id, initial) === undefined) continue;
        withFileLockSync(path, () => {
          const json = readHotRecord(path);
          if (json !== initial) return;
          const receipt = terminal(id, json);
          if (receipt === undefined) return;
          const bytes = deflateRawSync(receipt);
          use(directory, true, db => {
            db.prepare('INSERT OR REPLACE INTO terminal (id,data) VALUES (?,?)').run(id, bytes);
          });
          const marker = archive(directory) + '.ready';
          if (!existsSync(marker)) atomicWriteFileSync(marker, '1', {mode:0o600, durable:true, followTargetSymlink:false});
          unlinkSync(path);
          moved++;
        });
      } catch (error) { onError(path, error); }
    }
  } catch (error) { if (cursors.has(directory)) finish(); throw error; }
  return moved;
}
