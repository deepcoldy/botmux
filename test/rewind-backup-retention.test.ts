/**
 * Retention of the backups left by /rewind and the failed-turn rewind (#3572):
 * backups written by the real cut (context-rewind.ts), in both places a cut
 * puts them — next to the transcript, and the daemon data dir's
 * rewind-backups/<sessionId>/ for a transcript in a CLI-writable tree — then
 * pruned by the real retention module on a real filesystem.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { rewindClaudeTranscript, scanClaudeTranscriptCheckpoints, withOpenTranscript } from '../src/core/context-rewind.js';
import * as atomic from '../src/utils/atomic-write.js';
import {
  REWIND_BACKUP_RETENTION,
  parseRewindBackupName,
  pruneRewindBackupDir,
  pruneRewindBackupsBeside,
  rewindBackupDirForSession,
  rewindBackupSuffix,
  registerRewindBackup,
  sweepRewindBackups,
  type RewindBackupKind,
} from '../src/core/rewind-backup-retention.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const { minAgeMs, maxAgeMs, maxPerTranscript } = REWIND_BACKUP_RETENTION;
const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);
const TRANSCRIPT = 'session.jsonl';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = 'botmux-rewind-retention-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A file whose mtime is `mtime` (default: a month before NOW, i.e. old). */
function oldFile(path: string, mtime = NOW - 30 * DAY): string {
  writeFileSync(path, 'x');
  utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

/** A backup as a cut at `createdAt` names it, last written then. */
function seedBackup(dir: string, createdAt: number, kind: RewindBackupKind = 'full', transcript = TRANSCRIPT, mtime = createdAt): string {
  return oldFile(join(dir, `${transcript}${rewindBackupSuffix(createdAt, kind)}`), mtime);
}

const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const turns = (n: number) => Array.from({ length: n }, (_, i) =>
  line({ type: 'user', uuid: `u${i}`, message: { role: 'user', content: `第 ${i} 轮` } })
  + line({ type: 'assistant', uuid: `a${i}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })).join('');

describe('the names a cut gives its backups', () => {
  it('are the ones the retention recognises, with their time and kind, in both places', () => {
    const projectDir = tempDir();
    const transcript = join(projectDir, TRANSCRIPT);
    writeFileSync(transcript, turns(3));
    // /rewind: the whole transcript, next to it.
    const [latest] = scanClaudeTranscriptCheckpoints(transcript, 10);
    const full = rewindClaudeTranscript(transcript, latest!.offset, NOW - 3 * DAY);
    expect(dirname(full.backupPath)).toBe(projectDir);
    expect(parseRewindBackupName(basename(full.backupPath))).toEqual({ transcript: TRANSCRIPT, createdAt: NOW - 3 * DAY, kind: 'full' });

    // Failed-turn rewind of a transcript in a CLI-writable tree: the cut bytes
    // only, in the daemon data dir.
    const dataDir = tempDir();
    const backupDir = rewindBackupDirForSession(dataDir, 'sess-1');
    mkdirSync(backupDir, { recursive: true });
    const removed = withOpenTranscript(transcript, { writableTreeRoot: projectDir, backupDir }, t => {
      const [last] = t.scan(10);
      return t.cut(last!.offset, NOW - 5 * HOUR, { backup: 'removed' });
    });
    expect(dirname(removed.backupPath)).toBe(backupDir);
    expect(parseRewindBackupName(basename(removed.backupPath))).toEqual({ transcript: TRANSCRIPT, createdAt: NOW - 5 * HOUR, kind: 'removed' });
  });

  it('nothing else passes for one', () => {
    for (const name of [
      TRANSCRIPT,
      `${TRANSCRIPT}.botmux-purge-bak-2026-01-01T00-00-00-000Z`,
      `${TRANSCRIPT}.rewind-2026-01-01T00-00-00-000Z.bak.tmp`,
      `${TRANSCRIPT}.rewind-2026-01-01T00-00-00-000Z.removed.bak.orig`,
      `${TRANSCRIPT}.rewind-2026-01-01T00-00-00-000Z.other.bak`,
      `${TRANSCRIPT}.rewind-2026-01-01T00:00:00.000Z.bak`,
      `${TRANSCRIPT}.rewind-garbage.bak`,
      `${TRANSCRIPT}.rewind-2026-13-01T00-00-00-000Z.bak`,
      `${TRANSCRIPT}.rewind-2026-02-30T00-00-00-000Z.bak`,
      'notes.txt.rewind-2026-01-01T00-00-00-000Z.bak',
      '.jsonl.rewind-2026-01-01T00-00-00-000Z.bak',
    ]) expect({ name, parsed: parseRewindBackupName(name) }).toEqual({ name, parsed: undefined });
  });
});

describe('pruneRewindBackupDir', () => {
  it('removes backups past the age limit and keeps the younger ones', async () => {
    const dir = tempDir();
    const expired = [seedBackup(dir, NOW - maxAgeMs - HOUR), seedBackup(dir, NOW - 30 * DAY, 'removed')];
    const kept = [seedBackup(dir, NOW - maxAgeMs + HOUR), seedBackup(dir, NOW - 2 * DAY, 'removed'), seedBackup(dir, NOW - 5 * 60_000)];
    expect((await pruneRewindBackupDir(dir, { now: NOW })).sort()).toEqual(expired.sort());
    for (const path of expired) expect(existsSync(path)).toBe(false);
    for (const path of kept) expect(existsSync(path)).toBe(true);
  });

  it('counts a backup from when it was last written, if that is later than its name says', async () => {
    const dir = tempDir();
    const touched = seedBackup(dir, NOW - 30 * DAY, 'full', TRANSCRIPT, NOW - DAY);
    expect(await pruneRewindBackupDir(dir, { now: NOW })).toEqual([]);
    expect(existsSync(touched)).toBe(true);
  });

  it('keeps the newest backups of each transcript and kind, and removes older ones once past the minimum age', async () => {
    const dir = tempDir();
    const extra = 2;
    // One per hour, from just past the minimum age back.
    const series = (kind: RewindBackupKind, transcript: string) => Array.from({ length: maxPerTranscript + extra },
      (_, i) => seedBackup(dir, NOW - minAgeMs - (i + 1) * HOUR, kind, transcript));
    const removedA = series('removed', TRANSCRIPT);
    const fullA = series('full', TRANSCRIPT);
    const removedB = series('removed', 'other.jsonl');
    const pruned = await pruneRewindBackupDir(dir, { now: NOW });
    // Each group loses exactly its oldest `extra`: a burst of one kind or of
    // one transcript never evicts another's.
    const oldest = (group: string[]) => group.slice(maxPerTranscript);
    expect(pruned.sort()).toEqual([...oldest(removedA), ...oldest(fullA), ...oldest(removedB)].sort());
    for (const group of [removedA, fullA, removedB]) {
      for (const path of group.slice(0, maxPerTranscript)) expect(existsSync(path)).toBe(true);
    }
  });

  it('removes nothing younger than the minimum age, however many there are', async () => {
    const dir = tempDir();
    const burst = Array.from({ length: maxPerTranscript * 2 }, (_, i) =>
      seedBackup(dir, NOW - minAgeMs + (i + 1) * 60_000, 'removed'));
    expect(await pruneRewindBackupDir(dir, { now: NOW })).toEqual([]);
    for (const path of burst) expect(existsSync(path)).toBe(true);
  });

  it('never removes the backup it is told to keep', async () => {
    const dir = tempDir();
    // A clock that went back: the backup just written looks older than all.
    const justWritten = seedBackup(dir, NOW - 30 * DAY, 'removed');
    expect(await pruneRewindBackupDir(dir, { now: NOW, keep: basename(justWritten) })).toEqual([]);
    expect(existsSync(justWritten)).toBe(true);
  });

  it('leaves alone every other file, links named like a backup and what they point to, and subdirectories', async () => {
    const dir = tempDir();
    const outside = tempDir();
    const strangers = [
      TRANSCRIPT,
      `${TRANSCRIPT}.botmux-purge-bak-2026-01-01T00-00-00-000Z`,
      `${TRANSCRIPT}.rewind-2026-01-01T00-00-00-000Z.bak.tmp`,
      `${TRANSCRIPT}.rewind-garbage.bak`,
      `${TRANSCRIPT}.rewind-2026-13-01T00-00-00-000Z.bak`,
      'notes.txt.rewind-2026-01-01T00-00-00-000Z.bak',
      'notes.bak',
    ].map(name => oldFile(join(dir, name)));
    // A link named like an expired backup, to an expired backup elsewhere.
    const target = seedBackup(outside, NOW - 30 * DAY);
    const link = join(dir, `${TRANSCRIPT}${rewindBackupSuffix(NOW - 20 * DAY, 'full')}`);
    symlinkSync(target, link);
    const dangling = join(dir, `${TRANSCRIPT}${rewindBackupSuffix(NOW - 21 * DAY, 'removed')}`);
    symlinkSync(join(outside, 'missing'), dangling);
    // The links themselves as old as their names say.
    for (const path of [link, dangling]) lutimesSync(path, (NOW - 20 * DAY) / 1000, (NOW - 20 * DAY) / 1000);
    // A directory named like a backup, an expired backup inside it.
    const subdir = join(dir, `${TRANSCRIPT}${rewindBackupSuffix(NOW - 22 * DAY, 'full')}`);
    mkdirSync(subdir);
    const nested = seedBackup(subdir, NOW - 30 * DAY);
    const expired = seedBackup(dir, NOW - 30 * DAY);

    expect(await pruneRewindBackupDir(dir, { now: NOW })).toEqual([expired]);
    for (const path of strangers) expect(readFileSync(path, 'utf8')).toBe('x');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(nested)).toBe(true);
  });

  it('touches nothing through a backup directory that is a link', async () => {
    const real = tempDir();
    const expired = seedBackup(real, NOW - 30 * DAY);
    const link = join(tempDir(), 'linked');
    symlinkSync(real, link);
    expect(await pruneRewindBackupDir(link, { now: NOW })).toEqual([]);
    expect(existsSync(expired)).toBe(true);
  });

  it('a backup dated ahead of the clock (written while it ran fast) takes no place among the newest and is not removed', async () => {
    const dir = tempDir();
    const ahead = Array.from({ length: maxPerTranscript }, (_, i) => seedBackup(dir, NOW + (30 + i) * DAY, 'removed'));
    const series = Array.from({ length: maxPerTranscript + 2 }, (_, i) => seedBackup(dir, NOW - minAgeMs - (i + 1) * HOUR, 'removed'));
    expect((await pruneRewindBackupDir(dir, { now: NOW })).sort()).toEqual(series.slice(maxPerTranscript).sort());
    for (const path of [...ahead, ...series.slice(0, maxPerTranscript)]) expect(existsSync(path)).toBe(true);
  });

  for (const withoutProc of [false, true]) {
    it(`removes nothing anywhere else when the directory is swapped for a link after it was opened${withoutProc ? ' (no /proc)' : ''}`, async () => {
      const base = tempDir();
      const dir = join(base, 'backups');
      mkdirSync(dir);
      seedBackup(dir, NOW - 30 * DAY);
      // Same names, elsewhere.
      const elsewhere = join(base, 'elsewhere');
      mkdirSync(elsewhere);
      const victim = seedBackup(elsewhere, NOW - 30 * DAY);
      await pruneRewindBackupDir(dir, {
        now: NOW,
        withoutProc,
        beforeRemove: () => {
          renameSync(dir, join(base, 'moved'));
          symlinkSync(elsewhere, dir);
        },
      });
      expect(existsSync(victim)).toBe(true);
    });
  }

  it('a directory that does not exist is nothing to do', async () => {
    expect(await pruneRewindBackupDir(join(tempDir(), 'missing'), { now: NOW })).toEqual([]);
  });
});

describe('sweepRewindBackups', () => {
  it('prunes every session directory under the data dir, and nothing reached through a link or outside it', async () => {
    const dataDir = tempDir();
    const a = rewindBackupDirForSession(dataDir, 'sess-a');
    const b = rewindBackupDirForSession(dataDir, 'sess-b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const expired = [seedBackup(a, NOW - 30 * DAY), seedBackup(b, NOW - 8 * DAY, 'removed')];
    const fresh = [seedBackup(a, NOW - DAY), seedBackup(b, NOW - 2 * HOUR, 'removed')];
    // A session entry that is a link to another directory of backups.
    const elsewhere = tempDir();
    const linkedAway = seedBackup(elsewhere, NOW - 30 * DAY);
    symlinkSync(elsewhere, rewindBackupDirForSession(dataDir, 'sess-link'));
    // A backup-named file directly under the root (not in a session's directory)
    // and one beside the root.
    const atRoot = seedBackup(dirname(a), NOW - 30 * DAY);
    const besideRoot = seedBackup(dataDir, NOW - 30 * DAY);

    expect((await sweepRewindBackups(dataDir, { now: NOW })).sort()).toEqual(expired.sort());
    for (const path of fresh) expect(existsSync(path)).toBe(true);
    for (const path of [linkedAway, atRoot, besideRoot]) expect(existsSync(path)).toBe(true);
  });

  it('removes a session directory only once it is empty and has not changed for the age limit', async () => {
    const dataDir = tempDir();
    const dirAt = (sessionId: string, changedAt: number) => {
      const dir = rewindBackupDirForSession(dataDir, sessionId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, changedAt / 1000, changedAt / 1000);
      return dir;
    };
    const stale = dirAt('stale', NOW - maxAgeMs - HOUR);
    const recent = dirAt('recent', NOW - DAY);
    const stranger = join(dirAt('stranger', NOW - 30 * DAY), 'notes.txt');
    oldFile(stranger);
    utimesSync(dirname(stranger), (NOW - 30 * DAY) / 1000, (NOW - 30 * DAY) / 1000);
    // Emptied by this round: its directory just changed.
    const emptied = rewindBackupDirForSession(dataDir, 'emptied');
    mkdirSync(emptied, { recursive: true });
    seedBackup(emptied, NOW - 30 * DAY);
    utimesSync(emptied, (NOW - 30 * DAY) / 1000, (NOW - 30 * DAY) / 1000);

    await sweepRewindBackups(dataDir, { now: NOW });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(stranger)).toBe(true);
    expect(readdirSync(emptied)).toEqual([]);
  });

  it('a backup root that is a link, or missing, is left alone', async () => {
    const dataDir = tempDir();
    expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([]);
    const elsewhere = tempDir();
    mkdirSync(join(elsewhere, 'sess-a'));
    const expired = seedBackup(join(elsewhere, 'sess-a'), NOW - 30 * DAY);
    symlinkSync(elsewhere, dirname(rewindBackupDirForSession(dataDir, 'sess-a')));
    expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([]);
    expect(existsSync(expired)).toBe(true);
  });
});

describe('backups next to a transcript, registered when a cut wrote them', () => {
  /** A transcript's directory with a backup a cut wrote there at `createdAt`, registered. */
  function registeredPlace(dataDir: string, createdAt: number) {
    const dir = tempDir();
    const backup = seedBackup(dir, createdAt);
    registerRewindBackup(backup, dataDir);
    return { dir, backup };
  }
  const markers = (dataDir: string) => {
    try { return readdirSync(join(dataDir, 'rewind-backup-places')); } catch { return []; }
  };
  const ageMarkers = (dataDir: string, at: number) => {
    for (const name of markers(dataDir)) utimesSync(join(dataDir, 'rewind-backup-places', name), at / 1000, at / 1000);
  };

  it('are reached by the periodic sweep even if that directory never sees another cut', async () => {
    const dataDir = tempDir();
    const { dir, backup } = registeredPlace(dataDir, NOW - 3 * DAY);
    const young = seedBackup(dir, NOW - DAY, 'removed');
    const stranger = oldFile(join(dir, TRANSCRIPT));
    expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([]);
    // A week later.
    expect(await sweepRewindBackups(dataDir, { now: NOW + 5 * DAY })).toEqual([backup]);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(stranger)).toBe(true);
  });

  it('a directory once registered is let go when it is gone, a link, or holds no backups any more', async () => {
    const dataDir = tempDir();
    const gone = registeredPlace(dataDir, NOW - 3 * DAY);
    rmSync(gone.dir, { recursive: true });
    const linked = registeredPlace(dataDir, NOW - 3 * DAY);
    const target = tempDir();
    const victim = seedBackup(target, NOW - 30 * DAY);
    rmSync(linked.dir, { recursive: true });
    symlinkSync(target, linked.dir);
    const emptied = registeredPlace(dataDir, NOW - 30 * DAY);
    const kept = registeredPlace(dataDir, NOW - DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);

    await sweepRewindBackups(dataDir, { now: NOW });
    expect(existsSync(emptied.backup)).toBe(false);
    expect(existsSync(victim)).toBe(true);
    // Only the place still holding a backup stays registered.
    expect(markers(dataDir)).toHaveLength(1);
    expect(existsSync(kept.backup)).toBe(true);
    await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY });
    expect(existsSync(kept.backup)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps an aged registration when a backup entry cannot be inspected', async () => {
    const dataDir = tempDir();
    const { dir, backup } = registeredPlace(dataDir, NOW - 40 * DAY);
    ageMarkers(dataDir, NOW - 30 * DAY);
    chmodSync(dir, 0o444);
    try {
      expect(readdirSync(dir)).toContain(basename(backup));
      expect(() => lstatSync(backup)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(await pruneRewindBackupDir(dir, { now: NOW })).toEqual([]);
      expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([]);
      expect(markers(dataDir)).toHaveLength(1);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([backup]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('restores a withdrawn registration when the recheck cannot inspect a new backup', async () => {
    const dataDir = tempDir();
    const { dir, backup } = registeredPlace(dataDir, NOW - 40 * DAY);
    rmSync(backup);
    ageMarkers(dataDir, NOW - 30 * DAY);
    try {
      await sweepRewindBackups(dataDir, { now: NOW, afterUnregister: () => {
        seedBackup(dir, NOW - 40 * DAY);
        chmodSync(dir, 0o444);
      } });
      expect(markers(dataDir)).toHaveLength(1);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([backup]);
  });

  it('rediscovers a backup written when a missing registered directory is recreated', async () => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 40 * DAY);
    rmSync(dir, { recursive: true });
    let backup = '';
    await sweepRewindBackups(dataDir, { now: NOW, afterUnregister: () => {
      mkdirSync(dir);
      backup = seedBackup(dir, NOW - 40 * DAY);
    } });
    expect(markers(dataDir)).toHaveLength(1);
    expect(await sweepRewindBackups(dataDir, { now: NOW })).toEqual([backup]);
  });

  it.each([false, true])('recovers an interrupted withdrawal without another cut (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    let fresh = '';
    await sweepRewindBackups(dataDir, {
      now: NOW, withoutProc,
      afterUnregister: () => {
        fresh = seedBackup(dir, NOW, 'removed');
        throw new Error('interrupted before re-registration');
      },
    });
    expect(existsSync(fresh)).toBe(true);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY, withoutProc })).toEqual([fresh]);
    expect(markers(dataDir)).toEqual([]);
  });

  it('retries a failed registration while the new backup is still young', async () => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const [name] = markers(dataDir);
    const marker = join(dataDir, 'rewind-backup-places', name!);
    let fresh = '';
    await sweepRewindBackups(dataDir, {
      now: NOW,
      afterUnregister: () => {
        fresh = seedBackup(dir, NOW, 'removed');
        mkdirSync(marker); // Block the atomic write at its destination.
      },
    });
    rmSync(marker, { recursive: true });
    await sweepRewindBackups(dataDir, { now: NOW + HOUR });
    expect(markers(dataDir)).toEqual([name]);
    expect(readFileSync(marker, 'utf8')).toBe(resolve(dir));
    expect(existsSync(fresh)).toBe(true);
  });

  it.each([false, true])('never finalizes in a replacement registry (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const places = join(dataDir, 'rewind-backup-places');
    const other = tempDir();
    let pending = '';
    await sweepRewindBackups(dataDir, {
      now: NOW, withoutProc,
      afterUnregister: () => {
        seedBackup(dir, NOW, 'removed');
        pending = markers(dataDir)[0]!;
        writeFileSync(join(other, pending), 'keep');
        renameSync(places, join(dataDir, 'moved'));
        symlinkSync(other, places);
      },
    });
    expect(lstatSync(places).isSymbolicLink()).toBe(true);
    expect(readdirSync(other)).toEqual([pending]);
    expect(readFileSync(join(other, pending), 'utf8')).toBe('keep');
  });

  it('a place registered again within the hour stays registered though it holds no backups yet', async () => {
    const dataDir = tempDir();
    const { dir, backup } = registeredPlace(dataDir, NOW - 30 * DAY);
    rmSync(backup);
    expect(readdirSync(dir)).toEqual([]);
    await sweepRewindBackups(dataDir, { now: Date.now() });
    expect(markers(dataDir)).toHaveLength(1);
  });

  it('a cut that writes there while the registration is being withdrawn gets it back', async () => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    let fresh = '';
    await sweepRewindBackups(dataDir, {
      now: NOW,
      // The cut wrote its backup and registered just before the withdrawal.
      afterUnregister: () => { fresh = seedBackup(dir, NOW - 5 * 60_000, 'removed'); },
    });
    expect(markers(dataDir)).toHaveLength(1);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY })).toEqual([fresh]);
  });

  it.skipIf(process.getuid?.() === 0)('a registered directory that cannot be opened stays registered', async () => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - DAY);
    chmodSync(dir, 0o000);
    try {
      await sweepRewindBackups(dataDir, { now: NOW + 30 * DAY });
      expect(markers(dataDir)).toHaveLength(1);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('half-written registrations are cleared after an hour; other files are left alone', async () => {
    const dataDir = tempDir();
    const places = join(dataDir, 'rewind-backup-places');
    mkdirSync(places);
    const hash = 'a'.repeat(64);
    const stale = oldFile(join(places, `${hash}.4242.deadbeef.tmp`), Date.now() - 2 * HOUR);
    const writing = oldFile(join(places, `${hash}.4243.cafebabe.tmp`), Date.now());
    const strangers = [oldFile(join(places, 'notes.txt')), oldFile(join(places, 'other.4242.deadbeef.tmp'))];
    await sweepRewindBackups(dataDir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(writing)).toBe(true);
    for (const path of strangers) expect(existsSync(path)).toBe(true);
  });

  it('a registration whose name does not match where it points is not followed, and left alone', async () => {
    const dataDir = tempDir();
    const elsewhere = tempDir();
    const victim = seedBackup(elsewhere, NOW - 30 * DAY);
    mkdirSync(join(dataDir, 'rewind-backup-places'));
    const forged = join(dataDir, 'rewind-backup-places', '0'.repeat(64));
    writeFileSync(forged, elsewhere);
    await sweepRewindBackups(dataDir, { now: NOW });
    expect(existsSync(victim)).toBe(true);
    expect(existsSync(forged)).toBe(true);
  });

  it('backups in the data dir\'s own directories are not registered', () => {
    const dataDir = tempDir();
    const dir = rewindBackupDirForSession(dataDir, 'sess-a');
    mkdirSync(dir, { recursive: true });
    registerRewindBackup(seedBackup(dir, NOW), dataDir);
    expect(markers(dataDir)).toEqual([]);
  });

  it('registers places durably, syncing newly created parent chain top-down before writePlace and flushing dataDir on subsequent calls', () => {
    const root = tempDir();
    const dataDir = join(root, 'nested', 'data');
    const dir = tempDir();
    const backup = seedBackup(dir, NOW - DAY);
    const events: string[] = [];
    const realSync = atomic.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((filePath, data, options) => {
      events.push(`writePlace:durable=${Boolean(options?.durable)}`);
      return realSync(filePath, data, options);
    });

    registerRewindBackup(backup, dataDir, undefined, {
      syncDirSync: (defaultSync, syncedDir) => {
        events.push(`syncDir:${resolve(syncedDir)}`);
        defaultSync();
      },
    });

    expect(events).toEqual([
      `syncDir:${resolve(root)}`,
      `syncDir:${resolve(root, 'nested')}`,
      `syncDir:${resolve(dataDir)}`,
      'writePlace:durable=true',
    ]);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const [, writtenDir, options] = writeSpy.mock.calls[0]!;
    expect(writtenDir).toBe(resolve(dir));
    expect(options).toEqual(expect.objectContaining({
      mode: 0o600,
      followTargetSymlink: false,
      durable: true,
    }));
    const [markerName] = markers(dataDir);
    expect(markerName).toMatch(/^[0-9a-f]{64}$/);
    const markerPath = join(dataDir, 'rewind-backup-places', markerName!);
    expect(readFileSync(markerPath, 'utf8')).toBe(resolve(dir));
    if (process.platform !== 'win32') expect(statSync(markerPath).mode & 0o777).toBe(0o600);

    // Subsequent registration (places already exists) still persists dirname(places)
    // before writing, covering concurrent first-creation / interrupted retry races.
    events.length = 0;
    registerRewindBackup(backup, dataDir, undefined, {
      syncDirSync: (defaultSync, syncedDir) => {
        events.push(`syncDir:${resolve(syncedDir)}`);
        defaultSync();
      },
    });
    expect(events).toEqual([
      `syncDir:${resolve(dataDir)}`,
      'writePlace:durable=true',
    ]);

    // If parent directory fsync fails, registerRewindBackup logs and aborts before writePlace.
    const logs: string[] = [];
    const beforeCalls = writeSpy.mock.calls.length;
    registerRewindBackup(backup, dataDir, msg => logs.push(msg), {
      syncDirSync: () => { throw new Error('EIO: dataDir sync failed'); },
    });
    expect(writeSpy.mock.calls).toHaveLength(beforeCalls);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('EIO: dataDir sync failed');
  });

  const classifyMarkers = (entries: string[], canonical: string): string => {
    const hasCanonical = entries.includes(canonical);
    const pendingCount = entries.filter(name => name.startsWith(`${canonical}.`) && name.endsWith('.pending')).length;
    if (hasCanonical && pendingCount > 0) return 'canonical+pending';
    if (hasCanonical) return 'canonical-only';
    if (pendingCount > 0) return 'pending-only';
    return 'empty';
  };

  it.each([false, true])('fsyncs places after rename to pending and after unlink when retiring an empty place (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const [canonical] = markers(dataDir);
    const placesDir = join(dataDir, 'rewind-backup-places');
    const events: string[] = [];

    await sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc,
      syncDir: async (defaultSync, syncedDir) => {
        expect(resolve(syncedDir)).toBe(resolve(placesDir));
        events.push(`sync:${classifyMarkers(markers(dataDir), canonical!)}`);
        await defaultSync();
      },
      afterUnregister: () => {
        events.push(`afterUnregister:${classifyMarkers(markers(dataDir), canonical!)}`);
      },
    });

    expect(events).toEqual([
      'sync:pending-only',
      'afterUnregister:pending-only',
      'sync:empty',
    ]);
    expect(markers(dataDir)).toEqual([]);
  });

  it.each([false, true])('enforces rename -> sync -> recheck -> durable writePlace -> unlink -> sync when re-registering (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const [canonical] = markers(dataDir);
    const events: string[] = [];
    let fresh = '';

    const realSync = atomic.atomicWriteFileSync;
    const realAtSync = atomic.atomicWriteFileAtSync;
    vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((filePath, data, options) => {
      events.push(`writePlace:durable=${Boolean(options?.durable)}:${classifyMarkers(markers(dataDir), canonical!)}`);
      return realSync(filePath, data, options);
    });
    vi.spyOn(atomic, 'atomicWriteFileAtSync').mockImplementation((directoryFd, leaf, data, options) => {
      events.push(`writePlace:durable=${Boolean(options?.durable)}:${classifyMarkers(markers(dataDir), canonical!)}`);
      return realAtSync(directoryFd, leaf, data, options);
    });

    await sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc,
      syncDir: async defaultSync => {
        events.push(`sync:${classifyMarkers(markers(dataDir), canonical!)}`);
        await defaultSync();
      },
      afterUnregister: () => {
        events.push(`afterUnregister:${classifyMarkers(markers(dataDir), canonical!)}`);
        fresh = seedBackup(dir, NOW - 5 * 60_000, 'removed');
      },
    });

    expect(events).toEqual([
      'sync:pending-only',
      'afterUnregister:pending-only',
      'writePlace:durable=true:pending-only',
      'sync:canonical-only',
    ]);
    expect(markers(dataDir)).toEqual([canonical]);
    expect(readFileSync(join(dataDir, 'rewind-backup-places', canonical!), 'utf8')).toBe(resolve(dir));
    // Age the newly re-written canonical marker (written at wall-clock Date.now()) back to NOW
    // before simulating the sweep 8 days later.
    ageMarkers(dataDir, NOW);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY, withoutProc })).toEqual([fresh]);
    expect(markers(dataDir)).toEqual([]);
  });

  it.each([false, true])('aborts before recheck or unlink if pending directory fsync fails, isolates sibling places, and recovers on next sweep (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    const first = registeredPlace(dataDir, NOW - 30 * DAY);
    const second = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);

    let failedFirstSync = false;
    const afterUnregisterHits: string[][] = [];
    await sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc,
      syncDir: async defaultSync => {
        if (!failedFirstSync) {
          failedFirstSync = true;
          throw new Error('EIO: simulated pending fsync failure');
        }
        await defaultSync();
      },
      afterUnregister: () => {
        afterUnregisterHits.push(markers(dataDir));
      },
    });

    // Exactly one place succeeded through afterUnregister and unlinked; the failed
    // one stopped right at the pending fsync barrier and preserved its pending record.
    expect(afterUnregisterHits).toHaveLength(1);
    const surviving = markers(dataDir);
    expect(surviving).toHaveLength(1);
    expect(surviving[0]).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{16}\.pending$/);

    const survivingDir = readFileSync(join(dataDir, 'rewind-backup-places', surviving[0]!), 'utf8');
    expect([resolve(first.dir), resolve(second.dir)]).toContain(survivingDir);
    const canonical = surviving[0]!.slice(0, 64);

    // A new backup arrives in the interrupted place before the next sweep.
    const fresh = seedBackup(survivingDir, NOW, 'removed');
    const recoverySyncs: string[] = [];
    await sweepRewindBackups(dataDir, {
      now: NOW + HOUR,
      withoutProc,
      syncDir: async defaultSync => {
        recoverySyncs.push(classifyMarkers(markers(dataDir), canonical));
        await defaultSync();
      },
    });

    expect(markers(dataDir)).toEqual([canonical]);
    expect(recoverySyncs).toEqual(['canonical-only']);
    ageMarkers(dataDir, NOW + HOUR);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY, withoutProc })).toEqual([fresh]);
    expect(markers(dataDir)).toEqual([]);
  });

  it.each([false, true])('keeps pending intact when durable re-registration fails after rename (dir fsync failure), surviving simulated power loss (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const [canonical] = markers(dataDir);
    const canonicalPath = join(dataDir, 'rewind-backup-places', canonical!);
    let fresh = '';

    // Simulate rename succeeding inside atomicWrite* followed by its post-rename
    // directory fsync throwing EIO: unlink(pending) must not run.
    const realSync = atomic.atomicWriteFileSync;
    const realAtSync = atomic.atomicWriteFileAtSync;
    vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce((filePath, data, options) => {
      realSync(filePath, data, options);
      throw new Error('EIO: post-rename dir fsync failed');
    });
    vi.spyOn(atomic, 'atomicWriteFileAtSync').mockImplementationOnce((directoryFd, leaf, data, options) => {
      realAtSync(directoryFd, leaf, data, options);
      throw new Error('EIO: post-rename dir fsync failed');
    });

    await sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc,
      afterUnregister: () => {
        fresh = seedBackup(dir, NOW, 'removed');
      },
    });

    // Both the undurable canonical marker and the already-durable pending marker exist.
    expect(classifyMarkers(markers(dataDir), canonical!)).toBe('canonical+pending');

    // Simulate power loss dropping the undurable canonical marker: pending still survives!
    rmSync(canonicalPath);
    expect(classifyMarkers(markers(dataDir), canonical!)).toBe('pending-only');

    // Next sweep recovers canonical durably, removes pending, and later prunes `fresh`.
    await sweepRewindBackups(dataDir, { now: NOW + HOUR, withoutProc });
    expect(markers(dataDir)).toEqual([canonical]);
    ageMarkers(dataDir, NOW + HOUR);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY, withoutProc })).toEqual([fresh]);
    expect(markers(dataDir)).toEqual([]);

    // Also verify convergence WITHOUT simulated power loss (canonical + pending both remain on disk):
    // a fresh canonical within minAgeMs + a leftover pending in an empty dir removes pending while
    // keeping the protected canonical marker until it ages out.
    const dataDir2 = tempDir();
    const { dir: dir2, backup: expired2 } = registeredPlace(dataDir2, NOW - 30 * DAY);
    rmSync(expired2);
    const [canonical2] = markers(dataDir2);
    writeFileSync(join(dataDir2, 'rewind-backup-places', `${canonical2}.0123456789abcdef.pending`), resolve(dir2));
    ageMarkers(dataDir2, NOW); // fresh relative to NOW (< minAgeMs)
    await sweepRewindBackups(dataDir2, { now: NOW, withoutProc });
    expect(markers(dataDir2)).toEqual([canonical2]);
    await sweepRewindBackups(dataDir2, { now: NOW + 2 * HOUR, withoutProc });
    expect(markers(dataDir2)).toEqual([]);
  });

  it.each([false, true])('retains durable canonical marker and isolates siblings when post-unlink fsync fails (withoutProc=%s)', async withoutProc => {
    const dataDir = tempDir();
    const kept = registeredPlace(dataDir, NOW - 30 * DAY);
    const retired = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const keptCanonical = markers(dataDir).find(name => readFileSync(join(dataDir, 'rewind-backup-places', name), 'utf8') === resolve(kept.dir))!;
    const retiredCanonical = markers(dataDir).find(name => readFileSync(join(dataDir, 'rewind-backup-places', name), 'utf8') === resolve(retired.dir))!;
    let fresh = '';

    let activeKeptPending = false;
    let failedPostUnlink = false;
    await sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc,
      afterUnregister: () => {
        if (activeKeptPending && !fresh) {
          fresh = seedBackup(kept.dir, NOW, 'removed');
        }
      },
      syncDir: async defaultSync => {
        const current = markers(dataDir);
        const keptHasPending = current.some(name => name.startsWith(`${keptCanonical}.`));
        if (!activeKeptPending && keptHasPending) {
          activeKeptPending = true;
          await defaultSync();
          return;
        }
        if (activeKeptPending && !keptHasPending && !failedPostUnlink) {
          activeKeptPending = false;
          failedPostUnlink = true;
          throw new Error('EIO: post-unlink fsync failed');
        }
        await defaultSync();
      },
    });

    expect(failedPostUnlink).toBe(true);
    expect(markers(dataDir)).toEqual([keptCanonical]);
    expect(markers(dataDir)).not.toContain(retiredCanonical);
    ageMarkers(dataDir, NOW);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY, withoutProc })).toEqual([fresh]);
    expect(markers(dataDir)).toEqual([]);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('never loses a freshly backed-up place under overlapping sweeps and concurrent cut (withoutProc=%s, registered=%s)', async (withoutProc, registered) => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const [canonical] = markers(dataDir);

    let enteredAfterUnregister!: () => void;
    const paused = new Promise<void>(resolvePromise => { enteredAfterUnregister = resolvePromise; });
    let resumeFirst!: () => void;
    const gate = new Promise<void>(resolvePromise => { resumeFirst = resolvePromise; });

    let fresh = '';
    const firstSweep = sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc,
      afterUnregister: async () => {
        enteredAfterUnregister();
        await gate;
      },
    });

    await paused;
    // Concurrent cut writes a new backup (and optionally publishes a canonical marker)
    // while sweep #1 is paused after pending fsync.
    fresh = seedBackup(dir, NOW, 'removed');
    if (registered) registerRewindBackup(fresh, dataDir);
    // Overlapping sweep #2 runs concurrently while sweep #1 is still paused.
    const secondSweep = sweepRewindBackups(dataDir, { now: NOW, withoutProc });
    resumeFirst();
    await Promise.all([firstSweep, secondSweep]);

    expect(markers(dataDir)).toEqual([canonical]);
    expect(readFileSync(join(dataDir, 'rewind-backup-places', canonical!), 'utf8')).toBe(resolve(dir));
    // Age the newly re-written canonical marker (written at wall-clock Date.now()) back to NOW
    // before simulating the sweep 8 days later.
    ageMarkers(dataDir, NOW);
    expect(await sweepRewindBackups(dataDir, { now: NOW + 8 * DAY, withoutProc })).toEqual([fresh]);
    expect(markers(dataDir)).toEqual([]);
  });

  it('never unlinks pending in a replacement registry swapped right during writePlace (withoutProc=true)', async () => {
    const dataDir = tempDir();
    const { dir } = registeredPlace(dataDir, NOW - 30 * DAY);
    ageMarkers(dataDir, NOW - 2 * HOUR);
    const places = join(dataDir, 'rewind-backup-places');
    const other = tempDir();
    let pending = '';

    const realSync = atomic.atomicWriteFileSync;
    vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce((filePath, data, options) => {
      realSync(filePath, data, options);
      // Swap the registry directory after writePlace finishes, before unlink(pending).
      writeFileSync(join(other, pending), 'keep-in-other');
      renameSync(places, join(dataDir, 'moved-after-write'));
      symlinkSync(other, places);
    });

    await sweepRewindBackups(dataDir, {
      now: NOW,
      withoutProc: true,
      afterUnregister: () => {
        seedBackup(dir, NOW, 'removed');
        pending = markers(dataDir)[0]!;
      },
    });

    expect(lstatSync(places).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(other, pending), 'utf8')).toBe('keep-in-other');
  });
});

describe('pruneRewindBackupsBeside (after a cut)', () => {
  it('next to the transcript: prunes expired backups, keeps the new one and the transcript, registers the directory', async () => {
    const projectDir = tempDir();
    const dataDir = tempDir();
    const transcript = join(projectDir, TRANSCRIPT);
    writeFileSync(transcript, turns(3));
    const now = Date.now();
    const expired = seedBackup(projectDir, now - 30 * DAY, 'removed');
    const young = seedBackup(projectDir, now - DAY);
    const [latest] = scanClaudeTranscriptCheckpoints(transcript, 10);
    const cut = rewindClaudeTranscript(transcript, latest!.offset);
    const logs: string[] = [];
    await pruneRewindBackupsBeside(cut.backupPath, { dataDir, log: message => logs.push(message) });
    expect(existsSync(expired)).toBe(false);
    expect(readdirSync(projectDir).sort()).toEqual([TRANSCRIPT, basename(young), basename(cut.backupPath)].sort());
    expect(logs).toHaveLength(1);
    const [marker] = readdirSync(join(dataDir, 'rewind-backup-places'));
    expect(readFileSync(join(dataDir, 'rewind-backup-places', marker!), 'utf8')).toBe(resolve(projectDir));
  });

  it.each(['full', 'removed'] as const)('retains the %s backup directory when the cut fails after the backup is written', async kind => {
    const dataDir = tempDir();
    const transcript = join(tempDir(), TRANSCRIPT);
    const original = turns(3);
    writeFileSync(transcript, original);
    const [last] = scanClaudeTranscriptCheckpoints(transcript, 10);
    const now = Date.now();
    const backup = transcript + rewindBackupSuffix(now, kind);
    expect(() => rewindClaudeTranscript(transcript, last!.offset, now, {
      backup: kind,
      onBackupWritten: path => registerRewindBackup(path, dataDir),
      beforeCut: () => { throw new Error('stop before truncate'); },
    })).toThrow('stop before truncate');
    expect(readFileSync(transcript, 'utf8')).toBe(original);
    expect(readFileSync(backup)).toEqual(Buffer.from(original).subarray(kind === 'full' ? 0 : last!.offset));
    expect(await sweepRewindBackups(dataDir, { now: now + 31 * DAY })).toEqual([backup]);
    expect(readFileSync(transcript, 'utf8')).toBe(original);
  });

  it('leaves the backup it settles alone, however old it looks', async () => {
    const projectDir = tempDir();
    const transcript = join(projectDir, TRANSCRIPT);
    writeFileSync(transcript, turns(3));
    const [latest] = scanClaudeTranscriptCheckpoints(transcript, 10);
    // Written by a clock that ran far behind: dated, and last written, a month ago.
    const longAgo = Date.now() - 30 * DAY;
    const cut = rewindClaudeTranscript(transcript, latest!.offset, longAgo);
    utimesSync(cut.backupPath, longAgo / 1000, longAgo / 1000);
    await pruneRewindBackupsBeside(cut.backupPath);
    expect(existsSync(cut.backupPath)).toBe(true);
  });

  it('in the daemon data dir: prunes that session\'s directory only', async () => {
    const base = tempDir();
    const tree = join(base, 'tree');
    mkdirSync(tree);
    const transcript = join(tree, TRANSCRIPT);
    writeFileSync(transcript, turns(3));
    const dataDir = join(base, 'data');
    const backupDir = rewindBackupDirForSession(dataDir, 'sess-a');
    const otherSession = rewindBackupDirForSession(dataDir, 'sess-b');
    mkdirSync(backupDir, { recursive: true });
    mkdirSync(otherSession, { recursive: true });
    const now = Date.now();
    const expired = seedBackup(backupDir, now - 30 * DAY, 'removed');
    const otherExpired = seedBackup(otherSession, now - 30 * DAY, 'removed');
    const cut = withOpenTranscript(transcript, { writableTreeRoot: tree, backupDir }, t => {
      const [last] = t.scan(10);
      return t.cut(last!.offset, now, { backup: 'removed' });
    });
    await pruneRewindBackupsBeside(cut.backupPath, { dataDir });
    expect(existsSync(expired)).toBe(false);
    expect(readdirSync(backupDir)).toEqual([basename(cut.backupPath)]);
    expect(existsSync(otherExpired)).toBe(true);
    expect(readdirSync(tree)).toEqual([TRANSCRIPT]);
    expect(existsSync(join(dataDir, 'rewind-backup-places'))).toBe(false);
  });
});
