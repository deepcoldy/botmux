import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __getQoderSessionsCacheStatsForTest,
  __setQoderSessionsReadHookForTest,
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
  __setQoderSessionsReadHookForTest(undefined);
  clearQoderSessionsCache();
  prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-hardening-'));
  configDir = join(root, 'qoder-config');
  workDir = join(root, 'workspace-a');
  otherDir = join(root, 'workspace-b');
  mkdirSync(join(configDir, 'projects'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  process.env.QODER_CONFIG_DIR = configDir;
});

afterEach(() => {
  __setQoderSessionsReadHookForTest(undefined);
  vi.restoreAllMocks();
  clearQoderSessionsCache();
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('symlink TOCTOU containment hardening', () => {
  it('fails closed and avoids cache poisoning when projectDir is swapped to an external symlink mid-read', async () => {
    const slug = qoderProjectSlug(workDir);
    const projectDir = join(configDir, 'projects', slug);
    const filePath = writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Legitimate session before swap' },
        timestamp: '2026-12-01T10:00:00.000Z',
      },
    ]);

    const outsideDir = join(root, 'outside-project');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, `${UUID_1}.jsonl`),
      [
        JSON.stringify({ type: 'workspace-directories', directories: [workDir] }),
        JSON.stringify({
          type: 'user',
          cwd: workDir,
          message: { role: 'user', content: 'Outside leaked secret' },
          timestamp: '2026-12-01T10:00:00.000Z',
        }),
      ].join('\n') + '\n',
    );

    const backupDir = join(root, 'backup-project');

    // 1. Async discover mid-read parent directory symlink swap -> fail-closed & zero cache entry.
    let discoverSwapped = false;
    __setQoderSessionsReadHookForTest((kind, hookPath) => {
      if (kind !== 'discover' || hookPath !== filePath || discoverSwapped) return;
      discoverSwapped = true;
      renameSync(projectDir, backupDir);
      symlinkSync(outsideDir, projectDir);
    });

    const discovered = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      targetId: UUID_1,
    });
    expect(discoverSwapped).toBe(true);
    expect(discovered).toEqual([]);
    expect(__getQoderSessionsCacheStatsForTest().discoverSize).toBe(0);

    // Restore original real directory.
    unlinkSync(projectDir);
    renameSync(backupDir, projectDir);

    // 2. Sync resume preflight mid-read parent directory symlink swap -> false & zero cache entry.
    let resumeSwapped = false;
    __setQoderSessionsReadHookForTest((kind, hookPath) => {
      if (kind !== 'resume' || hookPath !== filePath || resumeSwapped) return;
      resumeSwapped = true;
      renameSync(projectDir, backupDir);
      symlinkSync(outsideDir, projectDir);
    });

    expect(
      qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir }),
    ).toBe(false);
    expect(resumeSwapped).toBe(true);
    expect(__getQoderSessionsCacheStatsForTest().resumeSize).toBe(0);

    // Restore original real directory.
    unlinkSync(projectDir);
    renameSync(backupDir, projectDir);

    // 3. Sync findQoderSessionJsonlPath mid-read parent directory symlink swap -> null & zero cache entry.
    let findSwapped = false;
    __setQoderSessionsReadHookForTest((kind, hookPath) => {
      if (kind !== 'resume' || hookPath !== filePath || findSwapped) return;
      findSwapped = true;
      renameSync(projectDir, backupDir);
      symlinkSync(outsideDir, projectDir);
    });

    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBeNull();
    expect(findSwapped).toBe(true);
    expect(__getQoderSessionsCacheStatsForTest().resumeSize).toBe(0);
  });

  it('rejects atomic inode replacement between lstat and open in async discovery without caching', async () => {
    const slug = qoderProjectSlug(workDir);
    const filePath = writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Original inode payload' },
        timestamp: '2026-12-01T10:00:00.000Z',
      },
    ]);

    const replacementFile = join(root, 'replacement-inode.jsonl');
    writeFileSync(
      replacementFile,
      [
        JSON.stringify({ type: 'workspace-directories', directories: [workDir] }),
        JSON.stringify({
          type: 'user',
          cwd: workDir,
          message: { role: 'user', content: 'Swapped inode payload' },
          timestamp: '2026-12-01T10:00:00.000Z',
        }),
      ].join('\n') + '\n',
    );

    const origOpen = fsPromises.open.bind(fsPromises);
    let swappedBeforeOpen = false;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (p, flags, mode) => {
      if (!swappedBeforeOpen && String(p) === filePath) {
        swappedBeforeOpen = true;
        renameSync(replacementFile, filePath);
      }
      return origOpen(p, flags, mode);
    });

    const sessions = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      targetId: UUID_1,
    });
    expect(swappedBeforeOpen).toBe(true);
    expect(sessions).toEqual([]);
    expect(__getQoderSessionsCacheStatsForTest().discoverSize).toBe(0);
  });

  it('skips project directories swapped to symlinks before readdir during listing scans', async () => {
    const slug = qoderProjectSlug(workDir);
    const projectDir = join(configDir, 'projects', slug);
    writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Inside project' },
        timestamp: '2026-12-01T10:00:00.000Z',
      },
    ]);

    const outsideDir = join(root, 'outside-listing');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, `${UUID_2}.jsonl`),
      [
        JSON.stringify({ type: 'workspace-directories', directories: [workDir] }),
        JSON.stringify({
          type: 'user',
          cwd: workDir,
          message: { role: 'user', content: 'Escaped listing target' },
          timestamp: '2026-12-01T11:00:00.000Z',
        }),
      ].join('\n') + '\n',
    );

    const projectsRoot = join(configDir, 'projects');
    const origReaddir = fsPromises.readdir.bind(fsPromises);
    let swappedAfterRootList = false;
    let calledReaddirOnSymlinkedProject = false;
    vi.spyOn(fsPromises, 'readdir').mockImplementation((async (
      p: Parameters<typeof fsPromises.readdir>[0],
      opts?: Parameters<typeof fsPromises.readdir>[1],
    ) => {
      if (swappedAfterRootList && String(p) === projectDir) {
        calledReaddirOnSymlinkedProject = true;
      }
      const res = await origReaddir(p, opts as never);
      if (!swappedAfterRootList && String(p) === projectsRoot) {
        swappedAfterRootList = true;
        renameSync(projectDir, join(root, 'moved-orig-project'));
        symlinkSync(outsideDir, projectDir);
      }
      return res;
    }) as typeof fsPromises.readdir);

    const sessions = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(swappedAfterRootList).toBe(true);
    expect(calledReaddirOnSymlinkedProject).toBe(false);
    expect(sessions).toEqual([]);
  });

  it('continues working cleanly when outer configDir sits behind a legitimate symlink prefix', async () => {
    const slug = qoderProjectSlug(workDir);
    const realFilePath = writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Mounted via symlinked prefix' },
        timestamp: '2026-12-02T10:00:00.000Z',
      },
      { type: 'runtime-config', model: 'efficient' },
    ]);

    const linkedConfigDir = join(root, 'config-symlink-prefix');
    symlinkSync(configDir, linkedConfigDir);

    const sessions = await discoverQoderSessions({
      configDir: linkedConfigDir,
      workingDir: workDir,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      cliSessionId: UUID_1,
      cwd: workDir,
      title: 'Mounted via symlinked prefix',
      model: 'efficient',
    });

    // Warm cache hit through the same symlinked outer prefix also succeeds.
    const cachedSessions = await discoverQoderSessions({
      configDir: linkedConfigDir,
      workingDir: workDir,
    });
    expect(cachedSessions).toEqual(sessions);
    expect(__getQoderSessionsCacheStatsForTest().discoverHits).toBe(1);

    expect(
      qoderResumeTargetExists({
        sessionId: UUID_1,
        workingDir: workDir,
        configDir: linkedConfigDir,
      }),
    ).toBe(true);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, linkedConfigDir)).toBe(
      join(linkedConfigDir, 'projects', slug, `${UUID_1}.jsonl`),
    );
    expect(realFilePath).toBeTruthy();
  });
});

describe('cached metadata bounds and event-loop protection', () => {
  it('caps recordedDirs per session while preserving primary user.cwd and truncating oversized model strings', async () => {
    const slug = qoderProjectSlug(workDir);
    // Keep total JSONL under SYNC_CWD_FULL_READ_BYTES (256 KiB) so both async discover
    // and sync resume preflight parse all 5,000 entries without truncation.
    const fakeDirs = Array.from({ length: 5_000 }, (_, i) => `/d/${i}`);
    // Put target workDir at index 100 (beyond the 64-entry recordedDirs ceiling) in file 1,
    // with user.cwd pointing to fakeDirs[0].
    fakeDirs[100] = workDir;
    const hugeModel = `🚀${'m'.repeat(50 * 1024)}`;

    writeJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: fakeDirs },
      {
        type: 'user',
        cwd: fakeDirs[0],
        message: { role: 'user', content: 'Flooded directories session' },
        timestamp: '2026-12-03T10:00:00.000Z',
      },
      { type: 'runtime-config', model: hugeModel },
    ]);

    // Unfiltered discovery succeeds and truncates model cleanly to <= 128 code points.
    const all = await discoverQoderSessions({ configDir, targetId: UUID_1 });
    expect(all).toHaveLength(1);
    expect(all[0]!.model).toBeDefined();
    expect(Array.from(all[0]!.model!).length).toBe(128);
    expect(all[0]!.model).toBe(all[0]!.model!.toWellFormed());

    // Entries within the 64-entry cap match both discovery and sync resume preflight.
    expect(
      await discoverQoderSessions({ configDir, workingDir: fakeDirs[0], targetId: UUID_1 }),
    ).toHaveLength(1);
    expect(
      await discoverQoderSessions({ configDir, workingDir: fakeDirs[63], targetId: UUID_1 }),
    ).toHaveLength(1);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_1, workingDir: fakeDirs[63], configDir }),
    ).toBe(true);

    // Entry at index 100 (beyond the 64-entry cap) is dropped rather than stored unboundedly.
    expect(
      await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 }),
    ).toEqual([]);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir }),
    ).toBe(false);

    // File 2: even when workspace-directories has 5,000 unrelated dirs, a legitimate primary
    // user.cwd is still preserved in the bounded recordedDirs set.
    const otherFakeDirs = Array.from({ length: 5_000 }, (_, i) => `/n/${i}`);
    writeJsonl(configDir, slug, UUID_2, [
      { type: 'workspace-directories', directories: otherFakeDirs },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Primary cwd preserved under flood' },
        timestamp: '2026-12-03T11:00:00.000Z',
      },
    ]);

    expect(
      await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_2 }),
    ).toHaveLength(1);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_2, workingDir: workDir, configDir }),
    ).toBe(true);

    // Repeated warm-cache queries with a non-matching workingDir reuse cache hits smoothly.
    for (let i = 0; i < 20; i++) {
      expect(
        await discoverQoderSessions({ configDir, workingDir: otherDir, targetId: UUID_1 }),
      ).toEqual([]);
      expect(
        qoderResumeTargetExists({ sessionId: UUID_1, workingDir: otherDir, configDir }),
      ).toBe(false);
    }
    expect(__getQoderSessionsCacheStatsForTest().discoverHits).toBeGreaterThanOrEqual(20);
    expect(__getQoderSessionsCacheStatsForTest().resumeHits).toBeGreaterThanOrEqual(20);
  });

  it('rejects pathologically long cwd/workspace-directories entries exceeding MAX_DIR_PATH_LENGTH', async () => {
    const slug = qoderProjectSlug(workDir);
    const oversizedDir = `/${'a'.repeat(5_000)}`;
    writeJsonl(configDir, slug, UUID_3, [
      { type: 'workspace-directories', directories: [oversizedDir] },
      {
        type: 'user',
        cwd: oversizedDir,
        message: { role: 'user', content: 'Oversized path session' },
        timestamp: '2026-12-03T12:00:00.000Z',
      },
    ]);

    expect(await discoverQoderSessions({ configDir, targetId: UUID_3 })).toEqual([]);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_3, workingDir: oversizedDir, configDir }),
    ).toBe(false);
  });
});

describe('bounded async scan concurrency and directory/limit/budget caps', () => {
  it('keeps peak in-flight fs.promises.lstat concurrency strictly <= 16 across many projects and files', async () => {
    const projectCount = 24;
    const filesPerProject = 8;
    const totalExpected = projectCount * filesPerProject;

    for (let p = 0; p < projectCount; p++) {
      const projWorkDir = join(root, `proj-work-${p}`);
      const slug = `-proj-bucket-${String(p).padStart(2, '0')}`;
      for (let f = 0; f < filesPerProject; f++) {
        writeJsonl(configDir, slug, `sess-p${p}-f${f}`, [
          { type: 'workspace-directories', directories: [projWorkDir] },
          {
            type: 'user',
            cwd: projWorkDir,
            message: { role: 'user', content: `Task p${p} f${f}` },
            timestamp: 1_796_000_000_000 + p * 100 + f,
          },
        ]);
      }
    }

    const origLstat = fsPromises.lstat.bind(fsPromises);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(fsPromises, 'lstat').mockImplementation((async (
      p: Parameters<typeof fsPromises.lstat>[0],
      opts?: Parameters<typeof fsPromises.lstat>[1],
    ) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 2));
        return await origLstat(p, opts as never);
      } finally {
        inFlight -= 1;
      }
    }) as typeof fsPromises.lstat);

    const sessions = await discoverQoderSessions({ configDir, limit: 300 });
    expect(sessions).toHaveLength(totalExpected);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);
  }, 30_000);

  it('clamps excessive limit to 500 and bounds targetId inspection budget to 200', async () => {
    // 1. Create 520 sessions in one project dir -> limit: 1_000_000 must clamp to 500.
    const slug = qoderProjectSlug(workDir);
    const dir = join(configDir, 'projects', slug);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 520; i++) {
      const body = [
        JSON.stringify({ type: 'workspace-directories', directories: [workDir] }),
        JSON.stringify({
          type: 'user',
          cwd: workDir,
          message: { role: 'user', content: `Limit item ${i}` },
          timestamp: 1_796_100_000_000 + i,
        }),
      ].join('\n') + '\n';
      writeFileSync(join(dir, `limit-sess-${String(i).padStart(4, '0')}.jsonl`), body);
    }

    const clamped = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      limit: 1_000_000,
    });
    expect(clamped).toHaveLength(500);

    // 2. Create 210 project dirs sharing the same targetId -> inspect budget caps fs.open at 200.
    clearQoderSessionsCache();
    const targetConfigDir = join(root, 'target-cap-config');
    mkdirSync(join(targetConfigDir, 'projects'), { recursive: true });
    const targetBody = [
      JSON.stringify({ type: 'workspace-directories', directories: [workDir] }),
      JSON.stringify({
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Shared targetId copy' },
        timestamp: '2026-12-04T10:00:00.000Z',
      }),
    ].join('\n') + '\n';

    for (let i = 0; i < 210; i++) {
      const pDir = join(targetConfigDir, 'projects', `-dup-proj-${String(i).padStart(3, '0')}`);
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, `${UUID_1}.jsonl`), targetBody);
    }

    const openSpy = vi.spyOn(fsPromises, 'open');
    const found = await discoverQoderSessions({
      configDir: targetConfigDir,
      targetId: UUID_1,
    });
    expect(found).toHaveLength(1);
    expect(openSpy.mock.calls.length).toBeLessThanOrEqual(200);
  }, 30_000);

  it('prioritizes direct workingDir slugs ahead of MAX_ASYNC_PROJECT_DIRS_SCAN so active workspaces are never starved', async () => {
    const crowdedConfig = join(root, 'crowded-config');
    const projectsRoot = join(crowdedConfig, 'projects');
    mkdirSync(projectsRoot, { recursive: true });

    // Create 2,050 unrelated empty project directories (> MAX_ASYNC_PROJECT_DIRS_SCAN = 2,000).
    for (let i = 0; i < 2_050; i++) {
      mkdirSync(join(projectsRoot, `-aaa-unrelated-${String(i).padStart(4, '0')}`));
    }

    const lateWorkDir = join(root, 'zzz-target-workspace');
    mkdirSync(lateWorkDir, { recursive: true });
    writeJsonl(crowdedConfig, qoderProjectSlug(lateWorkDir), UUID_1, [
      { type: 'workspace-directories', directories: [lateWorkDir] },
      {
        type: 'user',
        cwd: lateWorkDir,
        message: { role: 'user', content: 'Must not be starved' },
        timestamp: '2026-12-05T10:00:00.000Z',
      },
    ]);

    const listed = await discoverQoderSessions({
      configDir: crowdedConfig,
      workingDir: lateWorkDir,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      cliSessionId: UUID_1,
      cwd: lateWorkDir,
      title: 'Must not be starved',
    });

    const targeted = await discoverQoderSessions({
      configDir: crowdedConfig,
      workingDir: lateWorkDir,
      targetId: UUID_1,
    });
    expect(targeted).toHaveLength(1);
    expect(targeted[0]!.cliSessionId).toBe(UUID_1);
  }, 30_000);
});

describe('single-buffer slice reads and single-pass tail JSON parsing', () => {
  it('parses each normal large-file (>512 KiB) tail record exactly once without double JSON.parse', async () => {
    const slug = qoderProjectSlug(workDir);
    const filler = 'x'.repeat(8 * 1024);
    const lines: Array<Record<string, unknown>> = [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto', timestamp: 1_700_000_000_000 },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Large file head prompt' },
        timestamp: '2026-12-01T00:00:00.000Z',
      },
    ];
    for (let i = 0; i < 85; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: `${i}:${filler}` }] },
      });
    }
    const tailTitleSentinel = 'Tail-Single-Parse-Sentinel-Title';
    lines.push({ type: 'ai-title', aiTitle: tailTitleSentinel });
    lines.push({ type: 'runtime-config', model: 'performance', timestamp: 1_796_600_000_000 });

    writeJsonl(configDir, slug, UUID_1, lines);

    const origParse = JSON.parse;
    let tailSentinelParses = 0;
    vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (typeof text === 'string' && text.includes(tailTitleSentinel)) {
        tailSentinelParses += 1;
      }
      return origParse(text, reviver);
    });

    const sessions = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      targetId: UUID_1,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      cliSessionId: UUID_1,
      cwd: workDir,
      title: tailTitleSentinel,
      lastActivityAt: 1_796_600_000_000,
      model: 'performance',
    });
    expect(tailSentinelParses).toBe(1);
  });

  it('skips initial tail JSON parsing when frontCutSpan triggers 2 MiB adaptive expansion and still recovers metadata', async () => {
    const slug = qoderProjectSlug(workDir);
    const filler = 'g'.repeat(8_000);
    const tailTimestamp = 1_796_700_000_000;
    const trailingSentinel = 'trailing-usage-skip-initial-parse-sentinel';
    const lines: Array<Record<string, unknown>> = [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto', timestamp: 1_700_000_000_000 },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Adaptive head prompt' },
        timestamp: '2026-12-01T00:00:00.000Z',
      },
    ];
    for (let i = 0; i < 40; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: `${i}:${filler}` }] },
      });
    }
    lines.push({ type: 'ai-title', aiTitle: 'Expanded Tail Recovered Title' });
    lines.push({ type: 'runtime-config', model: 'ultimate', timestamp: tailTimestamp });
    // Oversized ~720 KiB line dominating the 512 KiB default tail window.
    lines.push({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: '🎉'.repeat(180_000) }] },
    });
    // Small trailing record after the huge line.
    lines.push({ type: 'usage', note: trailingSentinel, usage: { inputTokens: 3, outputTokens: 4 } });

    writeJsonl(configDir, slug, UUID_2, lines);

    const origParse = JSON.parse;
    let trailingSentinelParses = 0;
    vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (typeof text === 'string' && text.includes(trailingSentinel)) {
        trailingSentinelParses += 1;
      }
      return origParse(text, reviver);
    });

    const sessions = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      targetId: UUID_2,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      cliSessionId: UUID_2,
      cwd: workDir,
      title: 'Expanded Tail Recovered Title',
      lastActivityAt: tailTimestamp,
      model: 'ultimate',
    });
    // Must be parsed exactly once (in the 2 MiB expanded window), never wasted in the discarded initial tail window.
    expect(trailingSentinelParses).toBe(1);
  });

  it('reads exact fileSize in sync resume preflight up to the 256 KiB full-read boundary', () => {
    const slug = qoderProjectSlug(workDir);
    // Construct a file at ~255 KiB (just under SYNC_CWD_FULL_READ_BYTES = 256 KiB) with workDir at the very end.
    const filler = 'z'.repeat(10_000);
    const lines: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 24; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: `${i}:${filler}` }] },
      });
    }
    lines.push({ type: 'workspace-directories', directories: [workDir] });
    const filePath = writeJsonl(configDir, slug, UUID_3, lines);
    expect(filePath).toBeTruthy();

    expect(
      qoderResumeTargetExists({ sessionId: UUID_3, workingDir: workDir, configDir }),
    ).toBe(true);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_3, workingDir: otherDir, configDir }),
    ).toBe(false);
  });
});
