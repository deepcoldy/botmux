import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { mergeOutputReplay, validateOutputSnapshot, isOutputJournalAppId, type OutputSnapshot } from './universal-output-handoff.js';

/** Independent of transcript format, local/remote backend and native queue.
 * No eviction: a failed write must retain the producer's original owner. */
export class WorkerOutputJournal {
  static exists(dataDir: string, appId: string, sessionId: string): boolean {
    return isOutputJournalAppId(appId) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)
      && existsSync(join(dataDir, 'worker-final-outputs', appId, sessionId));
  }
  /** True when the last readPending() of this directory found no entries and
   * the directory has not changed since (creating, renaming or unlinking an
   * entry bumps the directory's mtime/ctime). Lets the periodic cold-session
   * scan skip the open+readdir of empty journals with a single lstat. */
  static knownEmpty(dataDir: string, appId: string, sessionId: string): boolean {
    if (!isOutputJournalAppId(appId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) return false;
    const directory = join(dataDir, 'worker-final-outputs', appId, sessionId);
    const seen = emptyDirectoryStamps.get(directory);
    if (!seen) return false;
    // A backward wall-clock step can make a new entry reuse the same coarse
    // timestamp key. Fail closed and re-read instead of trusting the match.
    if (journalClock() < seen.scannedAt) return false;
    // Timestamp keys are only a change hint: never trust one indefinitely.
    // The monotonic cap bounds a false-negative to one revalidation window even
    // if the wall clock recovers past scannedAt (e.g. after a rollback).
    if (journalMonotonicClock() - seen.cachedAt > EMPTY_STAMP_MAX_AGE_MS) return false;
    return seen.key === directoryStamp(directory)?.key;
  }
  readonly directory: string;
  constructor(dataDir: string, readonly appId: string, readonly sessionId: string) {
    if (!isOutputJournalAppId(appId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) throw new Error('invalid_output_journal_identity');
    this.directory = join(dataDir, 'worker-final-outputs', appId, sessionId);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (lstatSync(this.directory).isSymbolicLink()) throw new Error('unsafe_output_journal');
  }
  private path(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid_output_journal_id');
    return join(this.directory, `${id}.json`);
  }
  save(snapshot: OutputSnapshot): void {
    let value = validateOutputSnapshot(this.appId, snapshot);
    if (value.output.sessionId !== this.sessionId) throw new Error('output_journal_session_mismatch');
    const path = this.path(value.id);
    withFileLockSync(path, () => {
      if (existsSync(path)) {
        const previous = this.read(path);
        value = mergeOutputReplay(previous, value);
      }
      atomicWriteFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600, durable: true, followTargetSymlink: false });
    });
  }
  remove(snapshot: OutputSnapshot): void {
    const path = this.path(snapshot.id);
    withFileLockSync(path, () => {
      if (!existsSync(path)) return;
      if (this.read(path).fingerprint !== snapshot.fingerprint) throw new Error('output_journal_receipt_mismatch');
      rmSync(path);
    });
  }
  readPending(): OutputSnapshot[] {
    const pending: OutputSnapshot[] = [];
    const scannedAt = journalClock();
    const stamp = directoryStamp(this.directory);
    let entries = 0;
    for (const name of readdirSync(this.directory)) {
      entries++;
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        pending.push(this.read(join(this.directory, name)));
      } catch (error) {
        // The handoff ACK/consumer path removes records concurrently. A record
        // listed by readdir but unlinked before read (lstat/read ENOENT) is no
        // longer pending — skip it instead of failing the whole enumeration
        // (CI load turned this TOCTOU into a flaky doubao-export poll failure,
        // 2026-12-02 run 46771059920 test (1/3)). Every other failure
        // (unsafe symlink, bad JSON, invalid snapshot) must still surface.
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
      }
    }
    // Directory timestamps can be coarse (Linux uses the jiffy clock): an entry
    // created in the same tick as the last change would not move mtime. Only
    // remember stamps that were already settled when we listed the directory,
    // so any later change necessarily lands on a newer timestamp.
    if (entries === 0 && stamp !== undefined && scannedAt - stamp.mtimeMs > EMPTY_STAMP_SETTLE_MS) {
      emptyDirectoryStamps.set(this.directory, {
        key: stamp.key,
        scannedAt,
        cachedAt: journalMonotonicClock(),
      });
    }
    else emptyDirectoryStamps.delete(this.directory);
    return pending.sort((a, b) => a.createdAt - b.createdAt);
  }
  private read(path: string): OutputSnapshot {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe_output_journal_record');
    return validateOutputSnapshot(this.appId, JSON.parse(readFileSync(path, 'utf8')));
  }
}

interface EmptyStampEntry {
  key: string;
  /** Wall-clock ms when the caching read ran; a backward step invalidates trust. */
  scannedAt: number;
  /** Monotonic ms when the caching read ran; bounds how long one key is trusted. */
  cachedAt: number;
}

const emptyDirectoryStamps = new Map<string, EmptyStampEntry>();
const EMPTY_STAMP_SETTLE_MS = 2_000;
// Safety bound for the timestamp-key hint: even with a stable clock, re-read an
// empty journal at least this often so a key reuse can never skip recovery
// indefinitely. The 5s pump keeps the lstat-only fast path for most ticks.
const EMPTY_STAMP_MAX_AGE_MS = 60_000;
let journalClock: () => number = Date.now;
let journalMonotonicClock: () => number = () => performance.now();

function directoryStamp(directory: string): { key: string; mtimeMs: number } | undefined {
  try {
    const stat = lstatSync(directory, { bigint: true });
    if (!stat.isDirectory()) return undefined;
    return {
      key: `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`,
      mtimeMs: Math.max(Number(stat.mtimeNs / 1_000_000n), Number(stat.ctimeNs / 1_000_000n)),
    };
  } catch {
    return undefined;
  }
}

/** Test hook: forget every remembered empty-journal stamp and reset clocks. */
export function _resetWorkerOutputJournalEmptyCacheForTest(
  clock: () => number = Date.now,
  monotonicClock: () => number = () => performance.now(),
): void {
  emptyDirectoryStamps.clear();
  journalClock = clock;
  journalMonotonicClock = monotonicClock;
}
