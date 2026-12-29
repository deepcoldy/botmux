import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';

const MAX_ENTRIES = 4096;
const MAX_BYTES = 2 * 1024 * 1024;
export interface OwnerNoteRecord { root: string; path: string; hash: string }

function storePath(stateDir: string, appId: string): string {
  return join(stateDir, `bot-memory-owner-notes-${createHash('sha256').update(appId).digest('hex').slice(0, 16)}.json`);
}

function validRecord(value: unknown): value is OwnerNoteRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.root === 'string' && isAbsolute(item.root) && !item.root.includes('\0')
    && typeof item.path === 'string' && /^inbox\/[^/\0]+\.md$/.test(item.path)
    && typeof item.hash === 'string' && /^[a-f0-9]{64}$/.test(item.hash);
}

export function readOwnerNoteRecords(stateDir: string, appId: string): OwnerNoteRecord[] {
  let fd: number;
  try {
    fd = openSync(storePath(stateDir, appId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('invalid_owner_note_records');
    const bytes = readBoundedFileSync(fd, MAX_BYTES);
    if (!bytes) throw new Error('invalid_owner_note_records');
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_owner_note_records');
    const store = value as { version?: unknown; records?: unknown };
    if (store.version !== 1 || !Array.isArray(store.records) || store.records.length > MAX_ENTRIES
      || !store.records.every(validRecord)) throw new Error('invalid_owner_note_records');
    return store.records;
  } finally { closeSync(fd); }
}

/** Caller holds the wiki lock. */
export function writeOwnerNoteRecords(stateDir: string, appId: string, records: OwnerNoteRecord[]): void {
  if (records.length > MAX_ENTRIES || !records.every(validRecord)) throw new Error('invalid_owner_note_records');
  const data = JSON.stringify({ version: 1, records }) + '\n';
  if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('owner_note_records_full');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(storePath(stateDir, appId), data, { mode: 0o600, durable: true, followTargetSymlink: false });
}
