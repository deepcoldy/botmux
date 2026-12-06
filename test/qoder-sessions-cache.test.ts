import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __getQoderSessionsCacheStatsForTest,
  clearQoderSessionsCache,
  discoverQoderSessions,
  findQoderSessionJsonlPath,
  qoderProjectSlug,
  qoderResumeTargetExists,
} from '../src/services/qoder-sessions.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

let root: string;
let configDir: string;
let workDir: string;
let otherDir: string;
let prevQoderConfigDir: string | undefined;

function writeJsonl(
  baseConfigDir: string,
  slug: string,
  sessionId: string,
  records: ReadonlyArray<Record<string, unknown> | string>,
): string {
  const dir = join(baseConfigDir, 'projects', slug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const body = records
    .map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))
    .join('\n');
  writeFileSync(filePath, body.length > 0 ? `${body}\n` : '');
  return filePath;
}

beforeEach(() => {
  clearQoderSessionsCache();
  prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-sessions-cache-'));
  configDir = join(root, 'qoder-config');
  workDir = join(root, 'workspace-a');
  otherDir = join(root, 'workspace-b');
  mkdirSync(join(configDir, 'projects'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  process.env.QODER_CONFIG_DIR = configDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  clearQoderSessionsCache();
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('qoder-sessions stat-cache', () => {
  it('avoids re-opening unchanged JSONL files across repeated full scans, targetId lookups, and workingDir filters', async () => {
    const slug = qoderProjectSlug(workDir);
    writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Primary session' }, timestamp: '2026-12-02T10:00:00.000Z' },
      { type: 'runtime-config', model: 'efficient', timestamp: 1_796_200_000_000 },
    ]);
    writeJsonl(configDir, qoderProjectSlug(otherDir), UUID_2, [
      { type: 'workspace-directories', directories: [otherDir] },
      { type: 'user', cwd: otherDir, message: { role: 'user', content: 'Other workspace task' }, timestamp: '2026-12-02T09:00:00.000Z' },
    ]);
    // BotMux-origin and corrupt transcripts should also cache their skip outcome.
    writeJsonl(configDir, slug, 'botmux-origin-sess', [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: '<user_message>BotMux managed</user_message>' } },
    ]);
    writeJsonl(configDir, slug, 'corrupt-sess', ['{not-json']);

    const openSpy = vi.spyOn(fsPromises, 'open');

    // Cold full scan: opens each of the 4 regular non-empty JSONL files once.
    const first = await discoverQoderSessions({ configDir });
    expect(first.map((s) => s.cliSessionId)).toEqual([UUID_1, UUID_2]);
    expect(openSpy).toHaveBeenCalledTimes(4);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 4,
      discoverHits: 0,
      discoverMisses: 4,
    });

    // Warm full scan: zero additional fs.open calls (including skip-cached botmux/corrupt files).
    const second = await discoverQoderSessions({ configDir });
    expect(second).toEqual(first);
    expect(openSpy).toHaveBeenCalledTimes(4);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 4,
      discoverHits: 4,
      discoverMisses: 4,
    });

    // Warm targeted lookup: zero additional fs.open calls.
    const targeted = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 });
    expect(targeted).toEqual([first[0]]);
    expect(openSpy).toHaveBeenCalledTimes(4);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverHits: 5,
      discoverMisses: 4,
    });

    // Warm cross-workingDir filter: still reuses cached recordedDirs with zero fs.open calls.
    const otherOnly = await discoverQoderSessions({ configDir, workingDir: otherDir });
    expect(otherOnly.map((s) => s.cliSessionId)).toEqual([UUID_2]);
    expect(openSpy).toHaveBeenCalledTimes(4);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverHits: 9,
      discoverMisses: 4,
    });

    // Explicit clear forces fresh reads on the next call.
    clearQoderSessionsCache();
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 0,
      discoverHits: 0,
      discoverMisses: 0,
    });
    const afterClear = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 });
    expect(afterClear).toEqual([first[0]]);
    expect(openSpy).toHaveBeenCalledTimes(5);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 1,
      discoverHits: 0,
      discoverMisses: 1,
    });
  });

  it('caches sync resume preflight inspections across qoderResumeTargetExists and findQoderSessionJsonlPath', () => {
    const slug = qoderProjectSlug(workDir);
    const filePath = writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Resume target' } },
    ]);

    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      resumeSize: 1,
      resumeHits: 0,
      resumeMisses: 1,
    });

    // Same query hits cache.
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      resumeSize: 1,
      resumeHits: 1,
      resumeMisses: 1,
    });

    // Different workingDir reuses cached recordedDirs and still returns accurate false.
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: otherDir, configDir })).toBe(false);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      resumeSize: 1,
      resumeHits: 2,
      resumeMisses: 1,
    });

    // findQoderSessionJsonlPath shares the same sync inspection cache.
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBe(filePath);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      resumeSize: 1,
      resumeHits: 3,
      resumeMisses: 1,
    });
  });

  it('invalidates immediately on append, atomic inode replacement (same size & mtime), truncation, deletion, and new sibling creation', async () => {
    const slug = qoderProjectSlug(workDir);
    const filePath = writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Initial title A' }, timestamp: '2026-12-01T00:00:00.000Z' },
      { type: 'runtime-config', model: 'auto' },
    ]);

    const s1 = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(s1).toHaveLength(1);
    expect(s1[0]).toMatchObject({ title: 'Initial title A', model: 'auto' });
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);

    // 1. Append new metadata (size changes) -> immediate cache miss and fresh metadata.
    appendFileSync(
      filePath,
      `${JSON.stringify({ type: 'ai-title', aiTitle: 'Appended AI Title' })}\n${JSON.stringify({ type: 'runtime-config', model: 'ultimate' })}\n`,
    );
    const s2 = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(s2).toHaveLength(1);
    expect(s2[0]).toMatchObject({ title: 'Appended AI Title', model: 'ultimate' });
    expect(__getQoderSessionsCacheStatsForTest().discoverMisses).toBe(2);

    // 2. Atomic replacement (different inode, forced identical byte length & identical mtime!).
    const originalBody = `${JSON.stringify({ type: 'workspace-directories', directories: [workDir] })}\n${JSON.stringify({ type: 'user', cwd: workDir, message: { role: 'user', content: 'Atomic-11111' }, timestamp: '2026-12-01T00:00:00.000Z' })}\n`;
    const replacedBody = `${JSON.stringify({ type: 'workspace-directories', directories: [workDir] })}\n${JSON.stringify({ type: 'user', cwd: workDir, message: { role: 'user', content: 'Atomic-22222' }, timestamp: '2026-12-01T00:00:00.000Z' })}\n`;
    expect(Buffer.byteLength(originalBody)).toBe(Buffer.byteLength(replacedBody));

    writeFileSync(filePath, originalBody);
    const pinnedTime = new Date('2026-12-01T12:00:00.000Z');
    utimesSync(filePath, pinnedTime, pinnedTime);
    const beforeIno = lstatSync(filePath, { bigint: true }).ino;

    const s3 = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 });
    expect(s3[0]!.title).toBe('Atomic-11111');

    const tmpPath = join(root, 'atomic-swap.jsonl');
    writeFileSync(tmpPath, replacedBody);
    utimesSync(tmpPath, pinnedTime, pinnedTime);
    renameSync(tmpPath, filePath);
    const afterIno = lstatSync(filePath, { bigint: true }).ino;
    expect(afterIno).not.toBe(beforeIno);

    const s4 = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 });
    expect(s4[0]!.title).toBe('Atomic-22222');

    // Also verify atomic replacement to another workspace invalidates resumeInspectCache.
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);
    const otherTmp = join(root, 'atomic-other.jsonl');
    writeFileSync(
      otherTmp,
      `${JSON.stringify({ type: 'workspace-directories', directories: [otherDir] })}\n`,
    );
    utimesSync(otherTmp, pinnedTime, pinnedTime);
    renameSync(otherTmp, filePath);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(false);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: otherDir, configDir })).toBe(true);

    // 3. Creating a brand-new sibling session in the same project dir is seen immediately (even in the same tick).
    writeJsonl(configDir, slug, UUID_2, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Brand new sibling' }, timestamp: '2026-12-03T00:00:00.000Z' },
    ]);
    const withSibling = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(withSibling.map((s) => s.cliSessionId)).toEqual([UUID_2]);

    // 4. Truncation to 0 bytes evicts and rejects immediately.
    const siblingPath = join(configDir, 'projects', slug, `${UUID_2}.jsonl`);
    expect(qoderResumeTargetExists({ sessionId: UUID_2, workingDir: workDir, configDir })).toBe(true);
    truncateSync(siblingPath, 0);
    expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toEqual([]);
    expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_2 })).toEqual([]);
    expect(qoderResumeTargetExists({ sessionId: UUID_2, workingDir: workDir, configDir })).toBe(false);

    // 5. Deletion evicts and rejects immediately.
    writeJsonl(configDir, slug, UUID_3, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'To be deleted' }, timestamp: '2026-12-03T01:00:00.000Z' },
    ]);
    expect((await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_3 })).length).toBe(1);
    expect(qoderResumeTargetExists({ sessionId: UUID_3, workingDir: workDir, configDir })).toBe(true);

    unlinkSync(join(configDir, 'projects', slug, `${UUID_3}.jsonl`));
    expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_3 })).toEqual([]);
    expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toEqual([]);
    expect(qoderResumeTargetExists({ sessionId: UUID_3, workingDir: workDir, configDir })).toBe(false);
  });

  it('fails closed with zero stale cache hit when a cached regular file or parent dir is swapped to a symlink or FIFO', async () => {
    const slug = qoderProjectSlug(workDir);
    const filePath = writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Sensitive session' }, timestamp: '2026-12-02T10:00:00.000Z' },
    ]);

    // Warm both discoverMetaCache and resumeInspectCache on the legitimate regular file.
    expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toHaveLength(1);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 1,
      resumeSize: 1,
    });

    // Move the exact same file outside (preserving dev/ino/size/mtimeNs) and replace with a symlink!
    const movedOutside = join(root, 'moved-outside.jsonl');
    renameSync(filePath, movedOutside);
    symlinkSync(movedOutside, filePath);

    expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toEqual([]);
    expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 })).toEqual([]);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(false);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBeNull();
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 0,
      resumeSize: 0,
    });

    // Restore regular file, warm caches again, then swap the PARENT project dir to a symlink.
    unlinkSync(filePath);
    renameSync(movedOutside, filePath);
    expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toHaveLength(1);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);

    const projectDir = join(configDir, 'projects', slug);
    const outsideProjectDir = join(root, 'outside-project-dir');
    renameSync(projectDir, outsideProjectDir);
    symlinkSync(outsideProjectDir, projectDir);

    expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toEqual([]);
    expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 })).toEqual([]);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(false);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBeNull();
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverSize: 0,
      resumeSize: 0,
    });

    // Restore real project dir and test swapping a cached regular file with a FIFO (non-win32).
    if (process.platform !== 'win32') {
      unlinkSync(projectDir);
      renameSync(outsideProjectDir, projectDir);
      expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 })).toHaveLength(1);
      expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(true);

      unlinkSync(filePath);
      execFileSync('mkfifo', [filePath]);

      expect(await discoverQoderSessions({ configDir, workingDir: workDir })).toEqual([]);
      expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 })).toEqual([]);
      expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(false);
      expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBeNull();
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        discoverSize: 0,
        resumeSize: 0,
      });
    }
  });

  it('isolates cached entries from caller mutations on returned QoderResumableSession objects', async () => {
    const slug = qoderProjectSlug(workDir);
    writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Original Immutable Title' }, timestamp: '2026-12-02T10:00:00.000Z' },
      { type: 'runtime-config', model: 'performance' },
    ]);

    const first = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(first).toHaveLength(1);
    const original = { ...first[0]! };

    // Mutate every field on the returned object.
    first[0]!.cliSessionId = 'tampered-id';
    first[0]!.cwd = '/tampered/cwd';
    first[0]!.title = 'Tampered Title';
    first[0]!.lastActivityAt = 1;
    first[0]!.model = 'tampered-model';

    // Subsequent cache-hit call must return pristine unmutated data.
    const second = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(second).toHaveLength(1);
    expect(second[0]).toEqual(original);
    expect(second[0]).not.toBe(first[0]);
    expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
      discoverHits: 1,
      discoverMisses: 1,
    });
  });

  it('bounds both discoverMetaCache and resumeInspectCache with LRU eviction', async () => {
    const slug = qoderProjectSlug(workDir);
    const dir = join(configDir, 'projects', slug);
    mkdirSync(dir, { recursive: true });

    const { maxDiscoverEntries, maxResumeEntries } = __getQoderSessionsCacheStatsForTest();
    const totalFiles = maxDiscoverEntries + 10;
    const payload = `${JSON.stringify({ type: 'workspace-directories', directories: [workDir] })}\n${JSON.stringify({ type: 'user', cwd: workDir, message: { role: 'user', content: 'LRU item' }, timestamp: '2026-12-02T00:00:00.000Z' })}\n`;

    for (let i = 0; i < totalFiles; i++) {
      writeFileSync(join(dir, `lru-sess-${String(i).padStart(4, '0')}.jsonl`), payload);
    }

    // Fill discoverMetaCache to exact capacity via targeted lookups of the first `maxDiscoverEntries` files.
    for (let i = 0; i < maxDiscoverEntries; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      const found = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: id });
      expect(found).toHaveLength(1);
    }
    expect(__getQoderSessionsCacheStatsForTest().discoverSize).toBe(maxDiscoverEntries);

    // Touch entry 0 so it moves to MRU; entry 1 is now the LRU victim.
    const hitsBeforeTouch = __getQoderSessionsCacheStatsForTest().discoverHits;
    await discoverQoderSessions({ configDir, workingDir: workDir, targetId: 'lru-sess-0000' });
    expect(__getQoderSessionsCacheStatsForTest().discoverHits).toBe(hitsBeforeTouch + 1);

    // Insert 10 more entries -> cache stays strictly capped at maxDiscoverEntries.
    for (let i = maxDiscoverEntries; i < totalFiles; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      const found = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: id });
      expect(found).toHaveLength(1);
    }
    expect(__getQoderSessionsCacheStatsForTest().discoverSize).toBe(maxDiscoverEntries);

    // Entry 0 (touched) must still be a cache hit; entry 1 (untouched oldest) was evicted -> miss!
    const statsBeforeCheck = __getQoderSessionsCacheStatsForTest();
    await discoverQoderSessions({ configDir, workingDir: workDir, targetId: 'lru-sess-0000' });
    expect(__getQoderSessionsCacheStatsForTest().discoverHits).toBe(statsBeforeCheck.discoverHits + 1);
    expect(__getQoderSessionsCacheStatsForTest().discoverMisses).toBe(statsBeforeCheck.discoverMisses);

    await discoverQoderSessions({ configDir, workingDir: workDir, targetId: 'lru-sess-0001' });
    expect(__getQoderSessionsCacheStatsForTest().discoverMisses).toBe(statsBeforeCheck.discoverMisses + 1);
    expect(__getQoderSessionsCacheStatsForTest().discoverSize).toBe(maxDiscoverEntries);

    // Verify resumeInspectCache is also strictly bounded at maxResumeEntries.
    for (let i = 0; i < maxResumeEntries + 10; i++) {
      const id = `lru-sess-${String(i).padStart(4, '0')}`;
      expect(qoderResumeTargetExists({ sessionId: id, workingDir: workDir, configDir })).toBe(true);
    }
    expect(__getQoderSessionsCacheStatsForTest().resumeSize).toBe(maxResumeEntries);
  }, 30_000);
});
