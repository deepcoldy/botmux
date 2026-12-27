/**
 * Security & durability hardening tests for bridge-turn-journal:
 *   1. Leaf symlink read isolation, non-regular file protection, and file-size bounds
 *   2. Exact partitioning of retained (including scheduled) vs ordinary entries during bounded pruning
 *   3. Preservation of unacknowledged pinned obligations against explicit-undefined overwrites and exact ACK cleanup
 *   4. Rejection of malformed offsetAtMark / empty/NUL identity poison pills and bounded optional nested metadata
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES,
  acknowledgeBridgeFinalOutput,
  acknowledgeBridgeTurnNotice,
  appendBridgeTurnJournalEntry,
  clearBridgeTurnJournal,
  planBridgeTurnRecovery,
  readBridgeTurnJournal,
  removeBridgeTurnJournalEntry,
  selectRestorableBridgeTurns,
  stageBridgeFinalOutput,
  stageBridgeTurnNotice,
  writeBridgeTurnJournal,
  type BridgeTurnJournalEntry,
} from '../src/services/bridge-turn-journal.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import { logger } from '../src/utils/logger.js';

function makeEntry(overrides: Partial<BridgeTurnJournalEntry> = {}): BridgeTurnJournalEntry {
  return {
    turnId: 'om_turn_1',
    markTimeMs: 1_700_000_000_000,
    jsonlPath: '/tmp/session.jsonl',
    offsetAtMark: 0,
    ...overrides,
  };
}

describe('bridge-turn-journal hardening', () => {
  let dir: string;
  let journalPath: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-turn-journal-hardening-'));
    journalPath = join(dir, 'turn-marks', 'session.json');
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('1. symlink isolation, non-regular files, and file-size bounds', () => {
    it('blocks reading a symlinked journal and stops cross-session pinned obligation poisoning on write', () => {
      const victimPath = join(dir, 'victim', 'session.json');
      const victimSnapshot = finalOutputSnapshot('cli_victim', {
        sessionId: 'session_victim',
        turnId: 'om_victim_turn',
        lastUuid: 'victim-uuid',
        content: 'confidential victim reply',
      });
      const victimNoticeId = 'a'.repeat(32);
      appendBridgeTurnJournalEntry(victimPath, makeEntry({
        turnId: 'om_victim_turn',
        handoffVersion: 1,
        jsonlPath: '/tmp/victim.jsonl',
      }));
      stageBridgeFinalOutput(victimPath, victimSnapshot);
      stageBridgeTurnNotice(victimPath, {
        turnId: 'om_victim_turn',
        noticeId: victimNoticeId,
        message: 'confidential victim notice',
        createdAtMs: 1_700_000_000_500,
      });
      const victimRawBefore = readFileSync(victimPath, 'utf8');

      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      symlinkSync(victimPath, journalPath);

      // Reading through the leaf symlink must refuse to follow it.
      expect(readBridgeTurnJournal(journalPath)).toEqual([]);
      expect(warnSpy).toHaveBeenCalled();

      // Writing through the symlink path must NOT absorb the victim's pinned
      // obligations and must atomically replace the symlink with a regular file.
      const ownEntry = makeEntry({ turnId: 'om_own_turn', jsonlPath: '/tmp/own.jsonl', offsetAtMark: 64 });
      writeBridgeTurnJournal(journalPath, [ownEntry]);

      const st = lstatSync(journalPath);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.isFile()).toBe(true);
      if (process.platform !== 'win32') {
        expect(st.mode & 0o777).toBe(0o600);
      }
      expect(readBridgeTurnJournal(journalPath)).toEqual([ownEntry]);
      // Victim file must remain completely untouched.
      expect(readFileSync(victimPath, 'utf8')).toBe(victimRawBefore);
    });

    it('never quarantines a symlink target pointing at non-JSON content', () => {
      const targetPath = join(dir, 'outside-secret.txt');
      writeFileSync(targetPath, 'not-json-external-content');
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      symlinkSync(targetPath, journalPath);

      expect(readBridgeTurnJournal(journalPath)).toEqual([]);
      expect(lstatSync(journalPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(targetPath, 'utf8')).toBe('not-json-external-content');
      const quarantined = readdirSync(join(dir, 'turn-marks')).filter(name => name.includes('.corrupt-'));
      expect(quarantined).toEqual([]);
    });

    it('handles dangling symlinks safely and unlinks only the symlink on clear', () => {
      const targetPath = join(dir, 'other.json');
      writeFileSync(targetPath, JSON.stringify({ version: 1, pending: [makeEntry({ turnId: 'om_keep' })] }));
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      symlinkSync(targetPath, journalPath);

      clearBridgeTurnJournal(journalPath);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(targetPath)).toBe(true);
      expect(readBridgeTurnJournal(targetPath).map(e => e.turnId)).toEqual(['om_keep']);

      const danglingPath = join(dir, 'turn-marks', 'dangling.json');
      symlinkSync(join(dir, 'does-not-exist.json'), danglingPath);
      expect(readBridgeTurnJournal(danglingPath)).toEqual([]);
      clearBridgeTurnJournal(danglingPath);
      expect(() => lstatSync(danglingPath)).toThrow();
    });

    it('still permits reading and writing when an ancestor directory is a symlink', () => {
      const realParent = join(dir, 'real-parent');
      const linkParent = join(dir, 'link-parent');
      mkdirSync(realParent, { recursive: true });
      symlinkSync(realParent, linkParent);

      const nestedPath = join(linkParent, 'turn-marks', 'session.json');
      const item = makeEntry({ turnId: 'om_via_ancestor_link', offsetAtMark: 128 });
      writeBridgeTurnJournal(nestedPath, [item]);
      expect(readBridgeTurnJournal(nestedPath)).toEqual([item]);
      if (process.platform !== 'win32') {
        expect(statSync(join(realParent, 'turn-marks')).mode & 0o077).toBe(0);
      }
    });

    it('rejects oversized journal files without quarantining them', () => {
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      const padding = 'x'.repeat(BRIDGE_TURN_JOURNAL_MAX_FILE_BYTES + 128);
      writeFileSync(journalPath, `{"version":1,"pending":[{"turnId":"om_big","markTimeMs":1,"jsonlPath":"/tmp/a","offsetAtMark":0,"contentNormalized":"${padding}"}]}`);

      expect(readBridgeTurnJournal(journalPath)).toEqual([]);
      expect(existsSync(journalPath)).toBe(true);
      const quarantined = readdirSync(join(dir, 'turn-marks')).filter(name => name.includes('.corrupt-'));
      expect(quarantined).toEqual([]);
    });

    it('handles a directory at the journal path without throwing or deleting it', () => {
      mkdirSync(journalPath, { recursive: true });
      const markerInside = join(journalPath, 'keep.txt');
      writeFileSync(markerInside, 'stay');

      expect(readBridgeTurnJournal(journalPath)).toEqual([]);
      expect(() => removeBridgeTurnJournalEntry(journalPath, 'om_turn_1')).not.toThrow();
      expect(() => clearBridgeTurnJournal(journalPath)).not.toThrow();
      expect(lstatSync(journalPath).isDirectory()).toBe(true);
      expect(readFileSync(markerInside, 'utf8')).toBe('stay');
    });

    it('refuses a FIFO named pipe without blocking the event loop on POSIX', () => {
      if (process.platform === 'win32') return;
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      const fifoPath = join(dir, 'turn-marks', 'pipe.json');
      const res = spawnSync('mkfifo', [fifoPath]);
      if (res.status !== 0) return;

      const started = Date.now();
      expect(readBridgeTurnJournal(fifoPath)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(lstatSync(fifoPath).isFIFO()).toBe(true);
    });
  });

  describe('2. bounded pruning with scheduledFire / scheduledFrontier entries', () => {
    it('keeps all 32 entries when 16 ordinary turns coexist with 16 scheduled entries', () => {
      const ordinary = Array.from({ length: 16 }, (_, i) => makeEntry({
        turnId: `om_ord_${i}`,
        markTimeMs: 1_000 + i,
        offsetAtMark: i * 10,
      }));
      const scheduled: BridgeTurnJournalEntry[] = [
        makeEntry({
          turnId: 'scheduled-recovery-frontier',
          markTimeMs: 2_000,
          scheduledFrontier: { activeDaemonTaskIds: ['cid/task-0'] },
        }),
        ...Array.from({ length: 15 }, (_, i) => makeEntry({
          turnId: `scheduled-cid/task-${i}@step-${i}`,
          markTimeMs: 2_001 + i,
          scheduledFire: { fireId: `cid/task-${i}@step-${i}`, taskId: `cid/task-${i}` },
        })),
      ];

      writeBridgeTurnJournal(journalPath, [...ordinary, ...scheduled]);
      const loaded = readBridgeTurnJournal(journalPath);
      expect(loaded).toHaveLength(32);
      expect(loaded.filter(e => e.turnId.startsWith('om_ord_')).map(e => e.turnId))
        .toEqual(ordinary.map(e => e.turnId));
      expect(loaded.filter(e => e.scheduledFire || e.scheduledFrontier)).toHaveLength(16);
    });

    it('sheds only the oldest ordinary turns when ordinary + scheduled exceed 32', () => {
      const ordinary = Array.from({ length: 20 }, (_, i) => makeEntry({
        turnId: `om_ord_${i}`,
        markTimeMs: 1_000 + i,
        offsetAtMark: i * 10,
      }));
      const scheduled = Array.from({ length: 16 }, (_, i) => makeEntry({
        turnId: `scheduled-fire-${i}`,
        markTimeMs: 2_000 + i,
        scheduledFire: { fireId: `fire-${i}`, taskId: `task-${i}` },
      }));

      writeBridgeTurnJournal(journalPath, [...ordinary, ...scheduled]);
      const loaded = readBridgeTurnJournal(journalPath);
      expect(loaded).toHaveLength(32);
      expect(loaded.filter(e => e.turnId.startsWith('om_ord_')).map(e => e.turnId))
        .toEqual(ordinary.slice(4).map(e => e.turnId));
      expect(loaded.filter(e => e.scheduledFire !== undefined).map(e => e.turnId))
        .toEqual(scheduled.map(e => e.turnId));
    });

    it('still enforces backpressure when retained scheduled entries alone exceed the cap', () => {
      const tooManyScheduled = Array.from({ length: 33 }, (_, i) => makeEntry({
        turnId: `scheduled-fire-${i}`,
        markTimeMs: 2_000 + i,
        scheduledFire: { fireId: `fire-${i}` },
      }));
      expect(() => writeBridgeTurnJournal(journalPath, tooManyScheduled))
        .toThrow('final_output_handoff_backpressure');
    });
  });

  describe('3. pinned obligation protection and exact ACK semantics', () => {
    it('preserves unacknowledged pendingFinal and pendingNotice when caller writes explicit undefined keys', () => {
      const turnId = 'om_pinned_turn';
      const snapshot = finalOutputSnapshot('cli_app', {
        sessionId: 'session_1',
        turnId,
        lastUuid: 'uuid-1',
        content: 'important answer',
      });
      const noticeId = 'd'.repeat(32);

      appendBridgeTurnJournalEntry(journalPath, makeEntry({ turnId, handoffVersion: 1 }));
      stageBridgeFinalOutput(journalPath, snapshot);
      stageBridgeTurnNotice(journalPath, {
        turnId,
        noticeId,
        message: 'delivery warning',
        createdAtMs: 1_700_000_000_200,
      });

      // Simulate a caller passing an updated mark with explicit undefined keys.
      const overwriteAttempt: BridgeTurnJournalEntry = {
        ...makeEntry({ turnId, offsetAtMark: 256 }),
        handoffVersion: undefined,
        pendingFinal: undefined,
        pendingNotice: undefined,
      };
      writeBridgeTurnJournal(journalPath, [overwriteAttempt]);

      const afterWrite = readBridgeTurnJournal(journalPath);
      expect(afterWrite).toHaveLength(1);
      expect(afterWrite[0]?.handoffVersion).toBe(1);
      expect(afterWrite[0]?.pendingFinal).toEqual(snapshot);
      expect(afterWrite[0]?.pendingNotice).toEqual({
        noticeId,
        message: 'delivery warning',
        createdAtMs: 1_700_000_000_200,
      });

      // appendBridgeTurnJournalEntry with explicit undefined keys must also preserve both obligations.
      appendBridgeTurnJournalEntry(journalPath, {
        ...makeEntry({ turnId, offsetAtMark: 512 }),
        pendingFinal: undefined,
        pendingNotice: undefined,
      });
      const afterAppend = readBridgeTurnJournal(journalPath);
      expect(afterAppend[0]?.pendingFinal).toEqual(snapshot);
      expect(afterAppend[0]?.pendingNotice?.noticeId).toBe(noticeId);
    });

    it('settles notice on a combined entry without acknowledging its pendingFinal, and removes file on final ACK', () => {
      const turnId = 'om_combo_ack';
      const snapshot = finalOutputSnapshot('cli_app', {
        sessionId: 'session_1',
        turnId,
        lastUuid: 'uuid-combo',
        content: 'combined reply',
      });
      const noticeId = 'e'.repeat(32);

      appendBridgeTurnJournalEntry(journalPath, makeEntry({ turnId, handoffVersion: 1 }));
      stageBridgeFinalOutput(journalPath, snapshot);
      stageBridgeTurnNotice(journalPath, {
        turnId,
        noticeId,
        message: 'combined notice',
        createdAtMs: 1_700_000_000_300,
      });

      acknowledgeBridgeTurnNotice(journalPath, turnId, noticeId);
      const afterNoticeAck = readBridgeTurnJournal(journalPath);
      expect(afterNoticeAck).toHaveLength(1);
      expect(afterNoticeAck[0]?.pendingNotice).toBeUndefined();
      expect(afterNoticeAck[0]?.pendingFinal).toEqual(snapshot);

      // A subsequent write with explicit pendingFinal: undefined must still keep pendingFinal pinned.
      writeBridgeTurnJournal(journalPath, [{ ...makeEntry({ turnId }), pendingFinal: undefined }]);
      expect(readBridgeTurnJournal(journalPath)[0]?.pendingFinal).toEqual(snapshot);

      // Exact final ACK deletes the now-empty journal file cleanly.
      acknowledgeBridgeFinalOutput(journalPath, snapshot);
      expect(readBridgeTurnJournal(journalPath)).toEqual([]);
      expect(existsSync(journalPath)).toBe(false);
    });
  });

  describe('4. offsetAtMark poison-pill filtering and bounded optional nested collections', () => {
    it('drops poisoned offsetAtMark and invalid identity rows so valid turns still recover', () => {
      const now = 1_700_000_010_000;
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      const raw = `{"version":1,"pending":[`
        + `{"turnId":"om_neg_offset","markTimeMs":${now - 3_000},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":-1},`
        + `{"turnId":"om_float_offset","markTimeMs":${now - 2_500},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":12.5},`
        + `{"turnId":"om_unsafe_offset","markTimeMs":${now - 2_400},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":9007199254740993},`
        + `{"turnId":"","markTimeMs":${now - 2_300},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":0},`
        + `{"turnId":"om_empty_path","markTimeMs":${now - 2_200},"jsonlPath":"","offsetAtMark":0},`
        + `{"turnId":"om_nul\\u0000id","markTimeMs":${now - 2_100},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":0},`
        + `{"turnId":"om_nul_path","markTimeMs":${now - 2_050},"jsonlPath":"/tmp/a\\u0000b.jsonl","offsetAtMark":0},`
        + `{"turnId":"om_good_1","markTimeMs":${now - 2_000},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":128},`
        + `{"turnId":"om_good_2","markTimeMs":${now - 1_000},"jsonlPath":"/tmp/session.jsonl","offsetAtMark":512}`
        + `]}`;
      writeFileSync(journalPath, raw);

      const loaded = readBridgeTurnJournal(journalPath);
      expect(loaded.map(e => e.turnId)).toEqual(['om_good_1', 'om_good_2']);

      const restorable = selectRestorableBridgeTurns(loaded, {
        currentJsonlPath: '/tmp/session.jsonl',
        nowMs: now,
      });
      expect(restorable.map(e => e.turnId)).toEqual(['om_good_1', 'om_good_2']);
      expect(planBridgeTurnRecovery(restorable, 1_024)).toEqual({
        kind: 'recover',
        fromOffset: 128,
        recoveryBytes: 896,
      });
    });

    it('drops oversized optional nested metadata without losing the main pending turn', () => {
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      const oversizedDoubao = makeEntry({
        turnId: 'om_big_doubao',
        doubaoExport: {
          trajectoryOffset: 10,
          calls: Array.from({ length: 1025 }, (_, i) => ({ id: `call-${i}` })),
        },
      });
      const oversizedFrontier = makeEntry({
        turnId: 'om_big_frontier',
        scheduledFrontier: {
          activeDaemonTaskIds: Array.from({ length: 513 }, (_, i) => `cid/task-${i}`),
        },
      });
      const oversizedTimers = makeEntry({
        turnId: 'om_big_timers',
        scheduledFrontier: {
          oneShotScheduleTimers: Array.from({ length: 513 }, (_, i) => ({ taskId: `cid/timer-${i}` })),
        },
      });
      const oversizedCursorSteps = makeEntry({
        turnId: 'om_big_cursor_steps',
        antigravityCursor: {
          transcriptPath: '/tmp/t.jsonl',
          transcriptFileIdentity: '1:2',
          transcriptConsumedSteps: Array.from({ length: 65 }, (_, i) => ({
            type: `TYPE_${i}`,
            ranges: [{ start: 0, end: 1 }],
          })),
        },
      });
      const oversizedCursorIds = makeEntry({
        turnId: 'om_big_cursor_ids',
        antigravityCursor: {
          transcriptPath: '/tmp/t.jsonl',
          transcriptFileIdentity: '1:2',
          transcriptConsumedRecordIds: Object.fromEntries(
            Array.from({ length: 4097 }, (_, i) => [i.toString(16).padStart(64, '0'), 1]),
          ),
        },
      });
      const oversizedMerged = makeEntry({
        turnId: 'om_big_merged',
        mergedExecution: {
          sourceTurnId: 'om_src',
          supersededTurnIds: Array.from({ length: 257 }, (_, i) => `om_sup_${i}`),
        },
      });

      writeFileSync(journalPath, JSON.stringify({
        version: 1,
        pending: [
          oversizedDoubao,
          oversizedFrontier,
          oversizedTimers,
          oversizedCursorSteps,
          oversizedCursorIds,
          oversizedMerged,
        ],
      }));

      const loaded = readBridgeTurnJournal(journalPath);
      expect(loaded.map(e => e.turnId)).toEqual([
        'om_big_doubao',
        'om_big_frontier',
        'om_big_timers',
        'om_big_cursor_steps',
        'om_big_cursor_ids',
        'om_big_merged',
      ]);
      expect(loaded[0]?.doubaoExport).toBeUndefined();
      expect(loaded[1]?.scheduledFrontier).toBeUndefined();
      expect(loaded[2]?.scheduledFrontier).toBeUndefined();
      expect(loaded[3]?.antigravityCursor).toBeUndefined();
      expect(loaded[4]?.antigravityCursor).toBeUndefined();
      expect(loaded[5]?.mergedExecution).toBeUndefined();
    });
  });
});
