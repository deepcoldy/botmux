/**
 * Behavioral security & reliability hardening tests for schedule-store:
 *  1. Regular-file fd-bound reads, symlink/FIFO/directory rejection, size bounds, and mode bits
 *  2. Fd-bound snapshot versioning, transient failure recovery ('unreadable'), single-read listTasksStrict
 *  3. Row-level fault isolation for malformed chatId/chatIds, dangerous key & prototype pollution filtering
 *  4. getTaskOutputDir traversal guards, appendOutputLog symlink/collision/size-cap/pruning bounds
 *
 * Uses real temp directories via SESSION_DATA_DIR — no fs mocks or source-text assertions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '../src/utils/logger.js';
import * as scheduleStore from '../src/services/schedule-store.js';

const BOT_A = 'cli_hardening_bot_a01';
const BOT_B = 'cli_hardening_bot_b02';
const IS_WIN = process.platform === 'win32';

const BASE_TASK = {
  name: 'Hardening check',
  schedule: '0 9 * * *',
  parsed: { kind: 'cron' as const, expr: '0 9 * * *', display: '0 9 * * *' },
  prompt: 'Run check',
  workingDir: '/workspace/project',
  chatId: 'oc_test_chat',
  owner: { kind: 'ownerless' as const },
};

let tempDir: string;

function storeFp(appId: string = BOT_A): string {
  return join(tempDir, 'bots', appId, 'schedules.json');
}

function resetScope(appId: string = BOT_A) {
  scheduleStore.__resetScheduleStoreForTest();
  scheduleStore.setScheduleScope(appId);
  return scheduleStore;
}

function rawTaskRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Task ${id}`,
    schedule: '0 9 * * *',
    parsed: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' },
    prompt: `Prompt ${id}`,
    workingDir: '/workspace/project',
    chatId: 'oc_healthy_chat',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'schedule-store-hardening-'));
  vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
  resetScope(BOT_A);
});

afterEach(() => {
  scheduleStore.__resetScheduleStoreForTest();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('1. symlink, FIFO, directory and size-bound hardening', () => {
  it.skipIf(IS_WIN)('blocks cross-bot schedules.json symlink on strict read, soft read, and writes', () => {
    const store = resetScope(BOT_B);
    const secret = store.createTask({ ...BASE_TASK, id: 'secret_task', prompt: 'TOP_SECRET_PROMPT' });
    expect(secret.id).toBe('secret_task');
    const botBContentBefore = readFileSync(storeFp(BOT_B), 'utf-8');

    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    symlinkSync(storeFp(BOT_B), storeFp(BOT_A));

    resetScope(BOT_A);
    // Strict read fails closed.
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    // Soft read never leaks sibling bot secrets.
    expect(scheduleStore.listTasks(BOT_A)).toEqual([]);
    // Write path fails closed without touching sibling bot's file.
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'attacker_task' })).toThrow();
    expect(readFileSync(storeFp(BOT_B), 'utf-8')).toBe(botBContentBefore);

    // Replacing the symlink with a regular file immediately recovers soft reads.
    rmSync(storeFp(BOT_A));
    writeFileSync(storeFp(BOT_A), JSON.stringify({ legit_task: rawTaskRow('legit_task') }), 'utf-8');
    expect(scheduleStore.listTasks(BOT_A).map(t => t.id)).toEqual(['legit_task']);
  });

  it.skipIf(IS_WIN)('rejects a dangling symlink at schedules.json instead of treating it as missing', () => {
    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    const missingTarget = join(tempDir, 'outside-secret.json');
    symlinkSync(missingTarget, storeFp(BOT_A));

    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'dangling_write' })).toThrow();
    expect(existsSync(missingTarget)).toBe(false);
  });

  it.skipIf(IS_WIN)('rejects symlinked bot directory and symlinked bots root directory', () => {
    resetScope(BOT_B);
    scheduleStore.createTask({ ...BASE_TASK, id: 'victim_task', prompt: 'VICTIM' });
    const victimBefore = readFileSync(storeFp(BOT_B), 'utf-8');

    // Symlinked per-bot directory: bots/BOT_A -> bots/BOT_B
    symlinkSync(dirname(storeFp(BOT_B)), dirname(storeFp(BOT_A)));
    resetScope(BOT_A);
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(() => scheduleStore.listTasks(BOT_A)).toThrow();
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'evil_dir_task' })).toThrow();
    expect(readFileSync(storeFp(BOT_B), 'utf-8')).toBe(victimBefore);

    // Symlinked bots root directory
    const outsideDir = join(tempDir, 'outside-bots');
    mkdirSync(outsideDir, { recursive: true });
    rmSync(join(tempDir, 'bots'), { recursive: true, force: true });
    symlinkSync(outsideDir, join(tempDir, 'bots'));
    resetScope(BOT_A);
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'evil_root_task' })).toThrow();
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  it.skipIf(IS_WIN)('refuses to overwrite a target swapped to a symlink right before rename', () => {
    const task = scheduleStore.createTask({ ...BASE_TASK, id: 'before_swap' });
    const victim = join(tempDir, 'victim.txt');
    writeFileSync(victim, 'DO_NOT_OVERWRITE', 'utf-8');

    scheduleStore.__setScheduleStoreBeforeRenameTestHook(() => {
      rmSync(storeFp(BOT_A));
      symlinkSync(victim, storeFp(BOT_A));
    });
    try {
      expect(() => scheduleStore.updateTask(task.id, { prompt: 'overwritten' })).toThrow();
    } finally {
      scheduleStore.__setScheduleStoreBeforeRenameTestHook(undefined);
    }

    expect(readFileSync(victim, 'utf-8')).toBe('DO_NOT_OVERWRITE');
    expect(lstatSync(storeFp(BOT_A)).isSymbolicLink()).toBe(true);
    expect(readdirSync(dirname(storeFp(BOT_A))).filter(n => n.includes('.tmp.'))).toEqual([]);
  });

  it('rejects a directory placed at the schedules.json path', () => {
    mkdirSync(storeFp(BOT_A), { recursive: true });
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(scheduleStore.listTasks(BOT_A)).toEqual([]);
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'dir_target' })).toThrow();
  });

  it.skipIf(IS_WIN)('rejects a FIFO (named pipe) without hanging on open or read', () => {
    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    const mkfifo = spawnSync('mkfifo', [storeFp(BOT_A)], { encoding: 'utf-8' });
    if (mkfifo.status !== 0) return; // Skip only if mkfifo binary is unavailable

    const start = Date.now();
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(scheduleStore.listTasks(BOT_A)).toEqual([]);
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'fifo_task' })).toThrow();
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it('rejects schedules.json exceeding MAX_SCHEDULES_FILE_BYTES without OOM', () => {
    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    writeFileSync(storeFp(BOT_A), '', 'utf-8');
    truncateSync(storeFp(BOT_A), scheduleStore.MAX_SCHEDULES_FILE_BYTES + 1);

    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(scheduleStore.listTasks(BOT_A)).toEqual([]);
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'oversize_task' })).toThrow();

    // Recovery after replacing oversized file with a valid store.
    writeFileSync(storeFp(BOT_A), JSON.stringify({ ok_task: rawTaskRow('ok_task') }), 'utf-8');
    expect(scheduleStore.listTasks(BOT_A).map(t => t.id)).toEqual(['ok_task']);
  });

  it.skipIf(IS_WIN)('creates bot store directories with 0700 and schedules.json with 0600 permissions', () => {
    scheduleStore.createTask({ ...BASE_TASK, id: 'perm_check' });
    const dirMode = lstatSync(dirname(storeFp(BOT_A))).mode & 0o777;
    const fileMode = lstatSync(storeFp(BOT_A)).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });
});

describe('2. fd-pinned snapshots, transient recovery and single-read listTasksStrict', () => {
  it('recovers immediately after transient corrupt JSON without pinning cache to disk version', () => {
    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    const validPayload = JSON.stringify({ recovered: rawTaskRow('recovered') });
    // Corrupt payload with the EXACT same byte length and mtime as the repaired file.
    const corruptPayload = '{'.repeat(validPayload.length);
    const fixedTime = new Date('2026-06-01T00:00:00.000Z');

    writeFileSync(storeFp(BOT_A), corruptPayload, 'utf-8');
    utimesSync(storeFp(BOT_A), fixedTime, fixedTime);

    const errorSpy = vi.mocked(logger.error);
    errorSpy.mockClear();

    // Soft read returns [] and records 'unreadable' instead of pinning live stat version.
    expect(scheduleStore.listTasks(BOT_A)).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // Calling listTasks again without modifying the file must NOT hit a live-version cache:
    // state.version is 'unreadable', so it retries the read instead of staying pinned.
    expect(scheduleStore.listTasks(BOT_A)).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(2);

    // Strict read and mutations remain fail-closed while corrupt.
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
    expect(() => scheduleStore.createTask({ ...BASE_TASK, id: 'blocked_write' })).toThrow();

    // Overwrite in place keeping identical inode, byte size, and mtime.
    writeFileSync(storeFp(BOT_A), validPayload, 'utf-8');
    utimesSync(storeFp(BOT_A), fixedTime, fixedTime);

    // Must reload instead of serving stale empty cache.
    expect(scheduleStore.listTasks(BOT_A).map(t => t.id)).toEqual(['recovered']);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });

  it('listTasksStrict reads missing store as empty without creating directories and fails closed on corruption', () => {
    expect(existsSync(dirname(storeFp(BOT_A)))).toBe(false);
    expect(scheduleStore.listTasksStrict(BOT_A)).toEqual([]);
    expect(existsSync(dirname(storeFp(BOT_A)))).toBe(false);

    scheduleStore.createTask({ ...BASE_TASK, id: 'strict_one' });
    expect(scheduleStore.listTasksStrict(BOT_A).map(t => t.id)).toEqual(['strict_one']);

    // Corrupting the file makes listTasksStrict throw instead of swallowing the error.
    writeFileSync(storeFp(BOT_A), '<<<corrupt>>>', 'utf-8');
    expect(() => scheduleStore.listTasksStrict(BOT_A)).toThrow();
  });
});

describe('3. row-level fault isolation and prototype pollution defense', () => {
  it('drops only rows with invalid/missing chatId without wiping healthy tasks or bricking writes', () => {
    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    writeFileSync(storeFp(BOT_A), JSON.stringify({
      healthy_1: rawTaskRow('healthy_1', { chatId: 'oc_good_1' }),
      bad_empty_chat: rawTaskRow('bad_empty_chat', { chatId: '' }),
      bad_blank_chat: rawTaskRow('bad_blank_chat', { chatId: '   ', chatIds: [123] }),
      bad_numeric_chat: rawTaskRow('bad_numeric_chat', { chatId: 42 }),
      bad_missing_chat: rawTaskRow('bad_missing_chat', { chatId: undefined }),
      fallback_ok: rawTaskRow('fallback_ok', { chatId: 'oc_fallback', chatIds: ['oc_ok', null] }),
      healthy_2: rawTaskRow('healthy_2', { chatId: 'oc_good_2' }),
    }), 'utf-8');

    const listed = scheduleStore.listTasks(BOT_A);
    expect(listed.map(t => t.id).sort()).toEqual(['fallback_ok', 'healthy_1', 'healthy_2']);
    expect(scheduleStore.getTask('fallback_ok', BOT_A)?.chatId).toBe('oc_fallback');
    expect(scheduleStore.getTask('fallback_ok', BOT_A)?.chatIds).toBeUndefined();

    // Strict read also succeeds with the healthy subset.
    expect(scheduleStore.listTasksStrict(BOT_A).map(t => t.id).sort()).toEqual([
      'fallback_ok',
      'healthy_1',
      'healthy_2',
    ]);

    // Write paths are NOT bricked by the corrupt rows.
    const added = scheduleStore.createTask({ ...BASE_TASK, id: 'new_after_bad' });
    expect(added.id).toBe('new_after_bad');
    expect(scheduleStore.updateTask('healthy_1', { enabled: false })).toBe(true);
    expect(scheduleStore.removeTask('healthy_2')).toBe(true);

    // Persisted disk snapshot now contains only valid tasks.
    const onDisk = JSON.parse(readFileSync(storeFp(BOT_A), 'utf-8'));
    expect(Object.keys(onDisk).sort()).toEqual(['fallback_ok', 'healthy_1', 'new_after_bad']);
  });

  it('rejects prototype-pollution and path-traversal keys, aligns task.id to key, and keeps legacy hyphenated IDs', () => {
    mkdirSync(dirname(storeFp(BOT_A)), { recursive: true });
    // Build raw JSON text explicitly so "__proto__" is an own JSON property.
    const rawJson = `{
      "__proto__": ${JSON.stringify(rawTaskRow('__proto__', { polluted: true }))},
      "constructor": ${JSON.stringify(rawTaskRow('constructor'))},
      "prototype": ${JSON.stringify(rawTaskRow('prototype'))},
      "../escape": ${JSON.stringify(rawTaskRow('../escape'))},
      "a/b": ${JSON.stringify(rawTaskRow('a/b'))},
      "a\\\\b": ${JSON.stringify(rawTaskRow('a\\b'))},
      "null\\u0000byte": ${JSON.stringify(rawTaskRow('null\0byte'))},
      ".": ${JSON.stringify(rawTaskRow('.'))},
      "legacy-hyphen-id": ${JSON.stringify(rawTaskRow('legacy-hyphen-id'))},
      "aligned_key": ${JSON.stringify(rawTaskRow('../mismatched_inner_id'))}
    }`;
    writeFileSync(storeFp(BOT_A), rawJson, 'utf-8');

    const tasks = scheduleStore.listTasksStrict(BOT_A);
    expect(tasks.map(t => t.id).sort()).toEqual(['aligned_key', 'legacy-hyphen-id']);
    expect(scheduleStore.getTask('aligned_key', BOT_A)?.id).toBe('aligned_key');
    expect(scheduleStore.getTask('legacy-hyphen-id', BOT_A)?.id).toBe('legacy-hyphen-id');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // importTasks also blocks dangerous keys and aligns task.id to key.
    scheduleStore.importTasks(BOT_A, [
      ['__proto__', rawTaskRow('__proto__')],
      ['constructor', rawTaskRow('constructor')],
      ['../bad_import', rawTaskRow('../bad_import')],
      ['imported-ok', rawTaskRow('../wrong_inner')],
    ]);
    expect(scheduleStore.getTask('imported-ok', BOT_A)?.id).toBe('imported-ok');
    expect(scheduleStore.listTasksStrict(BOT_A).map(t => t.id).sort()).toEqual([
      'aligned_key',
      'imported-ok',
      'legacy-hyphen-id',
    ]);
  });
});

describe('4. getTaskOutputDir and appendOutputLog hardening', () => {
  it('blocks path traversal, absolute paths, separators, null bytes and overlong IDs in getTaskOutputDir', () => {
    const invalidIds = [
      '',
      '.',
      '..',
      '../escape',
      '../../etc/passwd',
      '/etc/passwd',
      'a/b',
      'a\\b',
      'task\0null',
      'has space',
      'bad.dot',
      'a'.repeat(65),
    ];
    for (const badId of invalidIds) {
      expect(() => scheduleStore.getTaskOutputDir(badId), `expected reject for ${JSON.stringify(badId)}`).toThrow(TypeError);
      expect(() => scheduleStore.appendOutputLog(badId, 'hello'), `expected append reject for ${JSON.stringify(badId)}`).toThrow(TypeError);
    }

    const validIds = ['deadbeef', 'wf3_abc_123', 'legacy-hyphen-1', 'A'.repeat(64)];
    const expectedBase = resolve(join(tempDir, 'data', 'schedules-output'));
    for (const validId of validIds) {
      expect(scheduleStore.getTaskOutputDir(validId)).toBe(join(expectedBase, validId));
    }
  });

  it.skipIf(IS_WIN)('refuses symlinked output root and task output directories and sets 0700/0600 permissions', () => {
    const outside = join(tempDir, 'outside-output');
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(tempDir, 'data'), { recursive: true });
    const outputRoot = join(tempDir, 'data', 'schedules-output');

    // Symlinked schedules-output root
    symlinkSync(outside, outputRoot);
    expect(() => scheduleStore.appendOutputLog('safe_task', 'payload')).toThrow();
    expect(readdirSync(outside)).toEqual([]);

    // Replace root with real dir, symlink task subdir
    rmSync(outputRoot);
    mkdirSync(outputRoot, { recursive: true });
    symlinkSync(outside, join(outputRoot, 'symlink_task'));
    expect(() => scheduleStore.appendOutputLog('symlink_task', 'payload')).toThrow();
    expect(readdirSync(outside)).toEqual([]);

    // Normal task creates 0700 dir and 0600 log file
    const logPath = scheduleStore.appendOutputLog('normal_task', 'hello log');
    expect(lstatSync(dirname(logPath)).mode & 0o777).toBe(0o700);
    expect(lstatSync(logPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(logPath, 'utf-8')).toBe('hello log');
  });

  it('produces unique files on same-millisecond writes without overwriting', () => {
    const writtenPaths: string[] = [];
    for (let i = 0; i < 12; i++) {
      writtenPaths.push(scheduleStore.appendOutputLog('burst_task', `entry-${i}`));
    }
    expect(new Set(writtenPaths).size).toBe(12);
    for (let i = 0; i < 12; i++) {
      expect(readFileSync(writtenPaths[i], 'utf-8')).toBe(`entry-${i}`);
    }
  });

  it('truncates oversized output logs to MAX_OUTPUT_LOG_BYTES with valid UTF-8 and marker', () => {
    // 3-byte UTF-8 character repeated well past 1 MiB to also exercise boundary splitting.
    const bigCjk = '中'.repeat(Math.ceil(scheduleStore.MAX_OUTPUT_LOG_BYTES / 2));
    const logPath = scheduleStore.appendOutputLog('big_task', bigCjk);
    const rawBytes = readFileSync(logPath);
    expect(rawBytes.byteLength).toBeLessThanOrEqual(scheduleStore.MAX_OUTPUT_LOG_BYTES);

    const decoded = rawBytes.toString('utf-8');
    expect(decoded.endsWith('\n...[truncated]\n')).toBe(true);
    expect(decoded).not.toContain('\uFFFD');
  });

  it('prunes older regular .md logs down to MAX_OUTPUT_LOGS_PER_TASK while preserving non-.md files, symlinks and subdirs', () => {
    const taskId = 'prune_task';
    const dir = scheduleStore.getTaskOutputDir(taskId);
    mkdirSync(dir, { recursive: true });

    // Pre-populate 105 older regular .md logs with distinct ascending mtimes.
    const oldFiles: string[] = [];
    const baseMs = Date.UTC(2025, 0, 1, 0, 0, 0);
    for (let i = 0; i < 105; i++) {
      const name = `2025-01-01T00-00-${String(i).padStart(3, '0')}Z-00000000.md`;
      const full = join(dir, name);
      writeFileSync(full, `old-${i}`, 'utf-8');
      const ts = new Date(baseMs + i * 1_000);
      utimesSync(full, ts, ts);
      oldFiles.push(name);
    }

    // Add non-.md file, subdirectory named *.md, and symlink named *.md.
    const nonMd = join(dir, 'keep.txt');
    writeFileSync(nonMd, 'keep-me', 'utf-8');
    const subDirMd = join(dir, 'subdir.md');
    mkdirSync(subDirMd);
    const outsideTarget = join(tempDir, 'outside-target.md');
    writeFileSync(outsideTarget, 'outside-untouched', 'utf-8');
    const symlinkMd = join(dir, '0000-01-01T00-00-00-000Z-link.md');
    if (!IS_WIN) {
      symlinkSync(outsideTarget, symlinkMd);
    }

    const newestPath = scheduleStore.appendOutputLog(taskId, 'newest-log');
    expect(existsSync(newestPath)).toBe(true);
    expect(readFileSync(newestPath, 'utf-8')).toBe('newest-log');

    const remainingRegularMd = readdirSync(dir).filter(name => {
      if (!name.endsWith('.md')) return false;
      const st = lstatSync(join(dir, name));
      return !st.isSymbolicLink() && st.isFile();
    });
    expect(remainingRegularMd).toHaveLength(scheduleStore.MAX_OUTPUT_LOGS_PER_TASK);

    // The 6 oldest regular .md files (0..5) must have been pruned (105 + 1 - 100 = 6).
    for (let i = 0; i < 6; i++) {
      expect(existsSync(join(dir, oldFiles[i]))).toBe(false);
    }
    // Newer pre-existing files (6..104) must remain.
    for (let i = 6; i < 105; i++) {
      expect(existsSync(join(dir, oldFiles[i]))).toBe(true);
    }

    // Non-.md file, subdir.md, and symlink.md (plus its target) are untouched.
    expect(readFileSync(nonMd, 'utf-8')).toBe('keep-me');
    expect(lstatSync(subDirMd).isDirectory()).toBe(true);
    if (!IS_WIN) {
      expect(lstatSync(symlinkMd).isSymbolicLink()).toBe(true);
      expect(readFileSync(outsideTarget, 'utf-8')).toBe('outside-untouched');
    }
  });
});
