import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearQoderSessionsCache,
  discoverQoderSessions,
  findQoderSessionJsonlPath,
  isValidQoderSessionId,
  qoderProjectSlug,
  qoderResumeTargetExists,
  resolveQoderConfigDir,
} from '../src/services/qoder-sessions.js';
import { GOAL_COMMAND_OBJECTIVE } from '../src/workflows/v3/contract.js';

const UUID_1 = '4ef40992-ee6d-47d4-a059-a68cd0e27ad8';
const UUID_2 = 'f870c5e5-310f-4892-a603-21430be03145';
const UUID_3 = 'a1b2c3d4-1111-4222-8333-0123456789ab';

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
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-sessions-'));
  configDir = join(root, 'qoder-config');
  workDir = join(root, 'workspace-a');
  otherDir = join(root, 'workspace-b');
  mkdirSync(join(configDir, 'projects'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  process.env.QODER_CONFIG_DIR = configDir;
});

afterEach(() => {
  clearQoderSessionsCache();
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('resolveQoderConfigDir, qoderProjectSlug, and isValidQoderSessionId', () => {
  it('resolves QODER_CONFIG_DIR with tilde expansion and falls back to ~/.qoder when blank or unset', () => {
    const fakeHome = join(root, 'fake-home');
    expect(resolveQoderConfigDir({ HOME: fakeHome })).toBe(join(fakeHome, '.qoder'));
    expect(resolveQoderConfigDir({ HOME: fakeHome, QODER_CONFIG_DIR: '' })).toBe(join(fakeHome, '.qoder'));
    expect(resolveQoderConfigDir({ HOME: fakeHome, QODER_CONFIG_DIR: '   ' })).toBe(join(fakeHome, '.qoder'));
    expect(resolveQoderConfigDir({ HOME: fakeHome, QODER_CONFIG_DIR: '~/custom-qoder' })).toBe(
      join(fakeHome, 'custom-qoder'),
    );
    expect(resolveQoderConfigDir({ HOME: fakeHome, QODER_CONFIG_DIR: '~' })).toBe(fakeHome);
    expect(resolveQoderConfigDir({ HOME: fakeHome, QODER_CONFIG_DIR: '/var/lib/qoder/' })).toBe(
      '/var/lib/qoder',
    );
  });

  it('encodes project slugs matching qodercli 1.1.103 rules', () => {
    expect(qoderProjectSlug('/data00/home/dev/demo-project')).toBe('-data00-home-dev-demo-project');
    expect(qoderProjectSlug('/data00/home/dev/.cache/project_1')).toBe('-data00-home-dev--cache-project-1');
    expect(qoderProjectSlug('/workspace/my app/')).toBe('-workspace-my-app');
    expect(qoderProjectSlug('/')).toBe('-');
    expect(qoderProjectSlug('///')).toBe('-');
    expect(qoderProjectSlug('')).toBe('');
    expect(qoderProjectSlug('   ')).toBe('');
  });

  it('validates strict safe session IDs and rejects traversal or control characters', () => {
    expect(isValidQoderSessionId(UUID_1)).toBe(true);
    expect(isValidQoderSessionId('sess_01-ABC')).toBe(true);
    expect(isValidQoderSessionId('a'.repeat(128))).toBe(true);

    for (const bad of [
      '',
      ' ',
      ` ${UUID_1}`,
      `${UUID_1} `,
      '.',
      '..',
      '../escape',
      'a/b',
      'a\\b',
      'abc\0def',
      'session.jsonl',
      'id with space',
      'a'.repeat(129),
    ]) {
      expect(isValidQoderSessionId(bad)).toBe(false);
    }
  });
});

describe('findQoderSessionJsonlPath', () => {
  it('finds transcript via direct workingDir slug and canonical realpath symlink slug', () => {
    const realTarget = join(root, 'data00', 'home', 'dev', 'app');
    const symlinkAlias = join(root, 'home-link', 'app');
    mkdirSync(realTarget, { recursive: true });
    mkdirSync(join(root, 'home-link'), { recursive: true });
    symlinkSync(realTarget, symlinkAlias);

    const directPath = writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBe(directPath);

    // Stored under realpath slug, queried via symlink alias
    const realSlugPath = writeJsonl(configDir, qoderProjectSlug(realTarget), UUID_2, [
      { type: 'workspace-directories', directories: [realTarget] },
    ]);
    expect(findQoderSessionJsonlPath(UUID_2, symlinkAlias, configDir)).toBe(realSlugPath);

    // Stored under symlink slug, queried via symlink alias
    const aliasSlugPath = writeJsonl(configDir, qoderProjectSlug(symlinkAlias), UUID_3, [
      { type: 'workspace-directories', directories: [symlinkAlias] },
    ]);
    expect(findQoderSessionJsonlPath(UUID_3, symlinkAlias, configDir)).toBe(aliasSlugPath);
  });

  it('falls back to bounded project scan when workingDir is omitted or stored under another slug', () => {
    const p = writeJsonl(configDir, '-legacy-slug', UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    expect(findQoderSessionJsonlPath(UUID_1, undefined, configDir)).toBe(p);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBe(p);
  });

  it('prefers the transcript matching workingDir when fallback scan sees duplicates', () => {
    writeJsonl(configDir, '-other-bucket-a', UUID_1, [
      { type: 'workspace-directories', directories: [otherDir] },
    ]);
    const matching = writeJsonl(configDir, '-other-bucket-b', UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBe(matching);
  });

  it('rejects traversal IDs, symlinks, and non-regular files', () => {
    const realOutside = join(root, 'outside.jsonl');
    writeFileSync(realOutside, '{"type":"user"}\n');

    const slug = qoderProjectSlug(workDir);
    const projDir = join(configDir, 'projects', slug);
    mkdirSync(projDir, { recursive: true });

    // Symlinked JSONL file
    symlinkSync(realOutside, join(projDir, `${UUID_1}.jsonl`));
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBeNull();

    // Directory masquerading as <id>.jsonl
    mkdirSync(join(projDir, `${UUID_2}.jsonl`));
    expect(findQoderSessionJsonlPath(UUID_2, workDir, configDir)).toBeNull();

    // Symlinked project directory
    const outsideProj = join(root, 'outside-proj');
    mkdirSync(outsideProj, { recursive: true });
    writeFileSync(join(outsideProj, `${UUID_3}.jsonl`), '{"type":"user"}\n');
    symlinkSync(outsideProj, join(configDir, 'projects', '-symlinked-proj'));
    expect(findQoderSessionJsonlPath(UUID_3, undefined, configDir)).toBeNull();

    // Path traversal IDs
    expect(findQoderSessionJsonlPath('../outside', workDir, configDir)).toBeNull();
    expect(findQoderSessionJsonlPath('a/b', workDir, configDir)).toBeNull();
  });

  it('prefers a cwd-verified copy in another slug over a dir-less valid copy in the colliding direct slug', () => {
    // R2 非阻断项：直查 slug 下没有任何 cwd/目录记录的合法小转录（valid_no_dirs 宽松候选）
    // 不得抢占其他 slug 下已验证 cwd 的副本。
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'runtime-config', model: 'auto' },
    ]);
    const verifiedPath = writeJsonl(configDir, '-verified-legacy-bucket', UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Verified copy' } },
    ]);
    expect(findQoderSessionJsonlPath(UUID_1, workDir, configDir)).toBe(verifiedPath);
  });

  it('still returns a dir-less valid direct-slug transcript as the loose fallback when no verified copy exists', () => {
    const loosePath = writeJsonl(configDir, qoderProjectSlug(workDir), UUID_2, [
      { type: 'runtime-config', model: 'auto' },
    ]);
    expect(findQoderSessionJsonlPath(UUID_2, workDir, configDir)).toBe(loosePath);
  });
});

describe('qoderResumeTargetExists', () => {
  it('returns undefined in scratch mode or when session id is missing', () => {
    expect(qoderResumeTargetExists({ scratchMode: true, sessionId: UUID_1, configDir })).toBeUndefined();
    expect(qoderResumeTargetExists({ scratchMode: true, sessionId: '../bad', configDir })).toBeUndefined();
    expect(qoderResumeTargetExists({ configDir })).toBeUndefined();
    expect(qoderResumeTargetExists({ sessionId: '', configDir })).toBeUndefined();
    expect(qoderResumeTargetExists({ cliSessionId: '   ', configDir })).toBeUndefined();
  });

  it('returns false for invalid IDs, missing files, empty files, symlinks, and non-regular files', () => {
    expect(qoderResumeTargetExists({ sessionId: '../escape', configDir })).toBe(false);
    expect(qoderResumeTargetExists({ cliSessionId: 'bad/id', sessionId: UUID_1, configDir })).toBe(false);
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(false);

    // 0-byte empty file
    const emptyPath = writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, []);
    writeFileSync(emptyPath, '');
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBe(false);

    // Symlinked file
    const realFile = join(root, 'real.jsonl');
    writeFileSync(realFile, '{"type":"user"}\n');
    symlinkSync(realFile, join(configDir, 'projects', qoderProjectSlug(workDir), `${UUID_2}.jsonl`));
    expect(qoderResumeTargetExists({ sessionId: UUID_2, workingDir: workDir, configDir })).toBe(false);

    // Directory named <id>.jsonl
    mkdirSync(join(configDir, 'projects', qoderProjectSlug(workDir), `${UUID_3}.jsonl`));
    expect(qoderResumeTargetExists({ sessionId: UUID_3, workingDir: workDir, configDir })).toBe(false);
  });

  it('returns true via direct slug, symlinked workingDir slug, or workspace-directories / user.cwd match', () => {
    const symlinkWorkDir = join(root, 'work-a-symlink');
    symlinkSync(workDir, symlinkWorkDir);

    // Direct slug match (preferring cliSessionId over sessionId)
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    expect(
      qoderResumeTargetExists({
        sessionId: 'botmux-fallback-id',
        cliSessionId: UUID_1,
        workingDir: workDir,
        configDir,
      }),
    ).toBe(true);
    expect(
      qoderResumeTargetExists({
        sessionId: UUID_1,
        workingDir: symlinkWorkDir,
        configDir,
      }),
    ).toBe(true);

    // Fallback scan matching via workspace-directories
    writeJsonl(configDir, '-custom-legacy-slug', UUID_2, [
      { type: 'workspace-directories', directories: [otherDir, workDir] },
    ]);
    expect(
      qoderResumeTargetExists({
        sessionId: UUID_2,
        workingDir: symlinkWorkDir,
        configDir,
      }),
    ).toBe(true);

    // Fallback scan matching via user.cwd
    writeJsonl(configDir, '-user-cwd-only-slug', UUID_3, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'hello' } },
    ]);
    expect(
      qoderResumeTargetExists({
        sessionId: UUID_3,
        workingDir: workDir,
        configDir,
      }),
    ).toBe(true);

    // Mismatched workingDir returns false
    expect(
      qoderResumeTargetExists({
        sessionId: UUID_3,
        workingDir: otherDir,
        configDir,
      }),
    ).toBe(false);

    // Without workingDir, any regular non-empty transcript returns true
    expect(qoderResumeTargetExists({ sessionId: UUID_3, configDir })).toBe(true);
  });

  it('returns undefined when projects root is a symlink and false when projects root is missing', () => {
    const missingConfig = join(root, 'no-projects');
    mkdirSync(missingConfig, { recursive: true });
    expect(qoderResumeTargetExists({ sessionId: UUID_1, configDir: missingConfig })).toBe(false);

    const symlinkConfig = join(root, 'symlink-projects-cfg');
    mkdirSync(symlinkConfig, { recursive: true });
    symlinkSync(join(configDir, 'projects'), join(symlinkConfig, 'projects'));
    expect(qoderResumeTargetExists({ sessionId: UUID_1, configDir: symlinkConfig })).toBeUndefined();
  });

  it('returns undefined instead of false when the matching cwd record exists only in the unsampled middle of a huge JSONL', () => {
    // R2 P2-1：同步预检对大于 256 KiB 的文件只采样首尾各 128 KiB。若采样到的目录记录
    // 均不匹配，不能据此返回确定性 false（会让调用方丢弃 cliSessionId 改开 fresh）；
    // 未采样中段仍可能含有匹配 cwd，应保守返回 undefined 交给二级续接保护。
    const slug = qoderProjectSlug(workDir);
    const projDir = join(configDir, 'projects', slug);
    mkdirSync(projDir, { recursive: true });
    const filePath = join(projDir, `${UUID_1}.jsonl`);
    const line = (rec: Record<string, unknown>): string => `${JSON.stringify(rec)}\n`;
    const fillerLine = (i: number): string =>
      line({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: `${i}:${'f'.repeat(8000)}` }] },
      });

    const parts: string[] = [
      line({ type: 'workspace-directories', directories: [otherDir] }),
    ];
    // 约 162 KiB filler：把中段的匹配记录推出 128 KiB 头部采样窗。
    for (let i = 0; i < 20; i++) parts.push(fillerLine(i));
    parts.push(line({ type: 'workspace-directories', directories: [workDir] }));
    // 再约 162 KiB filler：把匹配记录留在 128 KiB 尾部采样窗之前。
    for (let i = 0; i < 20; i++) parts.push(fillerLine(100 + i));
    parts.push(line({ type: 'workspace-directories', directories: [otherDir] }));

    const body = parts.join('');
    writeFileSync(filePath, body);

    // 正对照：匹配 cwd 记录确实在磁盘文件中；文件超过同步全读阈值。
    expect(body).toContain(workDir);
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(256 * 1024);

    // 修复前返回 false（错误降级）；修复后返回 undefined（保守不可判定）。
    expect(qoderResumeTargetExists({ sessionId: UUID_1, workingDir: workDir, configDir })).toBeUndefined();
  });
});

describe('discoverQoderSessions', () => {
  it('discovers both interactive TUI and ACP transcripts with title precedence, model, and sort order', async () => {
    // TUI session: ai-title overrides first user message; runtime-config updated at tail
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto', reasoningEffort: null, contextWindow: null, timestamp: 1_700_000_001_000 },
      { type: 'user', isMeta: true, cwd: workDir, message: { role: 'user', content: 'System caveat' }, timestamp: '2026-12-01T10:00:00.000Z' },
      { type: 'user', cwd: workDir, message: { role: 'user', content: '<command-name>/status</command-name>' }, timestamp: '2026-12-01T10:00:01.000Z' },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Inspect parser edge cases' }, timestamp: '2026-12-01T10:00:02.000Z' },
      { type: 'assistant', cwd: workDir, message: { role: 'assistant', model: 'efficient', content: [] }, timestamp: '2026-12-01T10:00:05.000Z' },
      { type: 'ai-title', aiTitle: 'Parser Edge Cases Audit' },
      { type: 'runtime-config', model: 'efficient', reasoningEffort: null, contextWindow: null, timestamp: 1_700_000_009_000 },
    ]);

    // ACP session: content blocks array, workspace-directories only (no user.cwd), assistant.message.model
    writeJsonl(configDir, qoderProjectSlug(otherDir), UUID_2, [
      { type: 'workspace-directories', directories: [otherDir] },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'image', url: 'data:image/png;base64,AAA' },
            { type: 'text', text: 'Refactor ACP transport layer' },
          ],
        },
        timestamp: '2026-12-02T08:00:00.000Z',
      },
      {
        type: 'assistant',
        message: { role: 'assistant', model: 'ultimate', content: [{ type: 'text', text: 'Done' }] },
        timestamp: '2026-12-02T08:01:00.000Z',
      },
    ]);

    // Custom title beats ai-title
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_3, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Original prompt' }, timestamp: '2026-12-01T05:00:00.000Z' },
      { type: 'ai-title', aiTitle: 'Auto Title' },
      { type: 'custom-title', customTitle: 'Manually Renamed Session' },
    ]);

    const sessions = await discoverQoderSessions({ configDir });
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toEqual({
      cliSessionId: UUID_2,
      cwd: otherDir,
      title: 'Refactor ACP transport layer',
      lastActivityAt: Date.parse('2026-12-02T08:01:00.000Z'),
      model: 'ultimate',
    });
    expect(sessions[1]).toEqual({
      cliSessionId: UUID_1,
      cwd: workDir,
      title: 'Parser Edge Cases Audit',
      lastActivityAt: Date.parse('2026-12-01T10:00:05.000Z'),
      model: 'efficient',
    });
    expect(sessions[2]).toEqual({
      cliSessionId: UUID_3,
      cwd: workDir,
      title: 'Manually Renamed Session',
      lastActivityAt: Date.parse('2026-12-01T05:00:00.000Z'),
    });
  });

  it('extracts head cwd/prompt and tail ai-title/model/timestamp from large (>512 KiB) JSONL files', async () => {
    const bigPayload = 'x'.repeat(8 * 1024);
    const lines: Array<Record<string, unknown>> = [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto', timestamp: 1_700_000_000_000 },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Initial head prompt' }, timestamp: '2026-12-01T00:00:00.000Z' },
    ];
    // Push > 650 KiB of middle records so head + tail slices do not overlap.
    for (let i = 0; i < 85; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: `${i}:${bigPayload}` }] },
      });
    }
    lines.push({ type: 'ai-title', aiTitle: 'Tail Extracted Title' });
    lines.push({ type: 'runtime-config', model: 'performance', timestamp: 1_796_200_000_000 });

    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, lines);

    const sessions = await discoverQoderSessions({ configDir });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      cliSessionId: UUID_1,
      cwd: workDir,
      title: 'Tail Extracted Title',
      lastActivityAt: 1_796_200_000_000,
      model: 'performance',
    });
  });

  it('supports targeted targetId fast-path even when older than limit, and rejects invalid/excluded targetId', async () => {
    const oldFile = writeJsonl(configDir, qoderProjectSlug(workDir), 'old-target-session', [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Old archived task' }, timestamp: '2025-01-01T00:00:00.000Z' },
    ]);
    const oldTime = new Date('2025-01-01T00:00:00.000Z');
    utimesSync(oldFile, oldTime, oldTime);

    for (let i = 0; i < 5; i++) {
      writeJsonl(configDir, qoderProjectSlug(workDir), `newer-session-${i}`, [
        { type: 'workspace-directories', directories: [workDir] },
        { type: 'user', cwd: workDir, message: { role: 'user', content: `New task ${i}` }, timestamp: `2026-12-02T0${i}:00:00.000Z` },
      ]);
    }

    // Listing capped to 1 hides old-target-session
    const capped = await discoverQoderSessions({ configDir, limit: 1 });
    expect(capped).toHaveLength(1);
    expect(capped[0]!.cliSessionId).toBe('newer-session-4');

    // Targeted fast-path finds old-target-session with workingDir (zero readdir) and without workingDir
    const directHit = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      targetId: 'old-target-session',
      limit: 1,
    });
    expect(directHit).toHaveLength(1);
    expect(directHit[0]!.cliSessionId).toBe('old-target-session');

    const crossSlugHit = await discoverQoderSessions({
      configDir,
      targetId: 'old-target-session',
      limit: 1,
    });
    expect(crossSlugHit).toHaveLength(1);
    expect(crossSlugHit[0]!.cliSessionId).toBe('old-target-session');

    // Invalid or excluded targetId returns []
    expect(await discoverQoderSessions({ configDir, targetId: '../escape' })).toEqual([]);
    expect(await discoverQoderSessions({ configDir, targetId: '' })).toEqual([]);
    expect(
      await discoverQoderSessions({
        configDir,
        targetId: 'old-target-session',
        exclude: new Set(['old-target-session']),
      }),
    ).toEqual([]);
  });

  it('filters by workingDir across symlink aliases and workspace-directories, deduplicates by sessionId, and skips unsafe/corrupt/botmux files', async () => {
    const symlinkWorkDir = join(root, 'work-a-alias');
    symlinkSync(workDir, symlinkWorkDir);

    // Duplicate sessionId across two slugs: keep the fresher timestamp
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Older copy' }, timestamp: '2026-12-01T00:00:00.000Z' },
    ]);
    writeJsonl(configDir, '-alias-dup-slug', UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Fresher copy' }, timestamp: '2026-12-02T00:00:00.000Z' },
    ]);

    // Session in unrelated dir (should be filtered out when workingDir=symlinkWorkDir)
    writeJsonl(configDir, qoderProjectSlug(otherDir), UUID_2, [
      { type: 'workspace-directories', directories: [otherDir] },
      { type: 'user', cwd: otherDir, message: { role: 'user', content: 'Other workspace task' }, timestamp: '2026-12-02T01:00:00.000Z' },
    ]);

    // BotMux-origin session (envelope) -> skipped
    writeJsonl(configDir, qoderProjectSlug(workDir), 'botmux-envelope-sess', [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: '<user_message>Managed turn</user_message>' } },
    ]);

    // BotMux v3 goal objective -> skipped
    writeJsonl(configDir, qoderProjectSlug(workDir), 'botmux-goal-sess', [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: GOAL_COMMAND_OBJECTIVE } },
    ]);

    // Corrupt / empty / no-title / no-cwd / symlink / subdirectory files -> all skipped safely
    writeFileSync(join(configDir, 'projects', qoderProjectSlug(workDir), 'empty-sess.jsonl'), '');
    writeJsonl(configDir, qoderProjectSlug(workDir), 'corrupt-sess', ['not json at all', '{broken']);
    writeJsonl(configDir, qoderProjectSlug(workDir), 'no-title-sess', [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto' },
    ]);
    writeJsonl(configDir, qoderProjectSlug(workDir), 'no-cwd-sess', [
      { type: 'user', message: { role: 'user', content: 'Missing cwd everywhere' } },
    ]);
    // Subdirectory matching sessionId (real Qoder creates <sessionId>/ dirs beside <sessionId>.jsonl)
    mkdirSync(join(configDir, 'projects', qoderProjectSlug(workDir), UUID_1), { recursive: true });
    // Symlinked JSONL
    const externalJsonl = join(root, 'external.jsonl');
    writeFileSync(
      externalJsonl,
      `${JSON.stringify({ type: 'workspace-directories', directories: [workDir] })}\n${JSON.stringify({
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: 'Should not follow symlink' },
      })}\n`,
    );
    symlinkSync(externalJsonl, join(configDir, 'projects', qoderProjectSlug(workDir), 'symlink-sess.jsonl'));

    const filtered = await discoverQoderSessions({
      configDir,
      workingDir: symlinkWorkDir,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.cliSessionId).toBe(UUID_1);
    expect(filtered[0]!.title).toBe('Fresher copy');
  });

  it('falls back to file mtime when no record timestamp exists and truncates long Unicode titles cleanly', async () => {
    const emojiPrompt = '🚀'.repeat(90);
    const p = writeJsonl(configDir, qoderProjectSlug(workDir), 'emoji-sess', [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: emojiPrompt } },
    ]);
    const fixedTime = new Date('2026-06-15T12:00:00.000Z');
    utimesSync(p, fixedTime, fixedTime);

    const sessions = await discoverQoderSessions({ configDir });
    expect(sessions).toHaveLength(1);
    const title = sessions[0]!.title;
    expect(Array.from(title).length).toBe(80);
    expect(title.endsWith('…')).toBe(true);
    // Ensure no lone UTF-16 surrogates remain
    expect(title).toBe(title.toWellFormed());
    expect(sessions[0]!.lastActivityAt).toBe(fixedTime.getTime());
  });

  it('rejects lossy slug collisions across discoverQoderSessions, qoderResumeTargetExists, and findQoderSessionJsonlPath', async () => {
    const dirUnderscore = join(root, 'foo_bar');
    const dirSlash = join(root, 'foo', 'bar');
    mkdirSync(dirUnderscore, { recursive: true });
    mkdirSync(dirSlash, { recursive: true });
    // Confirm both paths produce the exact same Qoder project slug.
    expect(qoderProjectSlug(dirUnderscore)).toBe(qoderProjectSlug(dirSlash));

    // Transcript stored under the colliding slug belongs to dirUnderscore, not dirSlash.
    writeJsonl(configDir, qoderProjectSlug(dirUnderscore), UUID_1, [
      { type: 'workspace-directories', directories: [dirUnderscore] },
      { type: 'user', cwd: dirUnderscore, message: { role: 'user', content: 'Underscore workspace task' }, timestamp: '2026-12-01T10:00:00.000Z' },
    ]);

    expect(
      qoderResumeTargetExists({ sessionId: UUID_1, workingDir: dirUnderscore, configDir }),
    ).toBe(true);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_1, workingDir: dirSlash, configDir }),
    ).toBe(false);

    expect(await discoverQoderSessions({ configDir, workingDir: dirUnderscore })).toHaveLength(1);
    expect(await discoverQoderSessions({ configDir, workingDir: dirSlash })).toEqual([]);
    expect(await discoverQoderSessions({ configDir, workingDir: dirSlash, targetId: UUID_1 })).toEqual([]);

    // When a true match for dirSlash lives in another bucket, findQoderSessionJsonlPath prefers it over the colliding slug.
    const trueSlashPath = writeJsonl(configDir, '-legacy-slash-bucket', UUID_1, [
      { type: 'workspace-directories', directories: [dirSlash] },
      { type: 'user', cwd: dirSlash, message: { role: 'user', content: 'Slash workspace task' }, timestamp: '2026-12-01T11:00:00.000Z' },
    ]);
    expect(findQoderSessionJsonlPath(UUID_1, dirSlash, configDir)).toBe(trueSlashPath);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_1, workingDir: dirSlash, configDir }),
    ).toBe(true);
  });

  it('keeps targetId fast-path consistent with full scan on duplicates, corrupt direct-slug files, and fractional limits', async () => {
    // Older copy under direct slug; fresher copy under another slug for the same workingDir.
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Older direct copy' }, timestamp: '2026-12-01T00:00:00.000Z' },
    ]);
    writeJsonl(configDir, '-alias-fresher-slug', UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Fresher fallback copy' }, timestamp: '2026-12-02T00:00:00.000Z' },
    ]);

    const fullList = await discoverQoderSessions({ configDir, workingDir: workDir });
    const targeted = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_1 });
    expect(fullList).toHaveLength(1);
    expect(targeted).toEqual(fullList);
    expect(targeted[0]!.title).toBe('Fresher fallback copy');

    // Corrupt copy under direct slug; valid copy under another slug.
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_2, ['{not-valid-json']);
    writeJsonl(configDir, '-alias-valid-slug', UUID_2, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Valid copy in alt slug' }, timestamp: '2026-12-02T01:00:00.000Z' },
    ]);
    const targetedRecovered = await discoverQoderSessions({ configDir, workingDir: workDir, targetId: UUID_2 });
    expect(targetedRecovered).toHaveLength(1);
    expect(targetedRecovered[0]!.title).toBe('Valid copy in alt slug');

    // Fractional limit < 1 yields [] cleanly.
    expect(await discoverQoderSessions({ configDir, limit: 0.5 })).toEqual([]);
  });

  it('handles oversized (>256 KiB) head user prompts, oversized trailing lines, and multi-byte UTF-8 slice boundaries safely', async () => {
    // Case 1: Large BotMux-origin first prompt (>300 KiB) in a >600 KiB file must NOT leak into /adopt.
    const bigBotmuxBody = '中'.repeat(110_000); // ~330 KiB UTF-8
    writeJsonl(configDir, qoderProjectSlug(workDir), 'big-botmux-head', [
      { type: 'workspace-directories', directories: [workDir] },
      {
        type: 'user',
        cwd: workDir,
        message: { role: 'user', content: `<user_message>${bigBotmuxBody}</user_message>` },
        timestamp: '2026-12-02T00:00:00.000Z',
      },
      {
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: 'x'.repeat(300_000) }] },
      },
      { type: 'ai-title', aiTitle: 'Should Remain Hidden' },
    ]);

    // Case 2: Large external session with multi-byte UTF-8 around slice boundaries AND an oversized (>600 KiB) final assistant line after ai-title.
    const utf8Filler = '🚀测试'.repeat(3_000); // ~30 KiB per line (multi-byte UTF-8)
    const lines: Array<Record<string, unknown>> = [
      { type: 'workspace-directories', directories: [workDir] },
      {
        type: 'user',
        cwd: workDir,
        message: {
          role: 'user',
          content: [
            { type: 'image', url: `data:image/png;base64,${'A'.repeat(300_000)}` },
            { type: 'text', text: 'External oversized first turn' },
          ],
        },
        timestamp: '2026-12-02T01:00:00.000Z',
      },
    ];
    for (let i = 0; i < 30; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: `${i}:${utf8Filler}` }] },
      });
    }
    lines.push({ type: 'ai-title', aiTitle: 'Preserved Before Huge Tail Line' });
    lines.push({ type: 'runtime-config', model: 'ultimate', timestamp: 1_796_300_000_000 });
    lines.push({
      type: 'assistant',
      message: { role: 'assistant', model: 'ultimate', content: [{ type: 'text', text: '🎉'.repeat(160_000) }] }, // ~640 KiB final line (> 512 KiB default tail)
    });
    writeJsonl(configDir, qoderProjectSlug(workDir), 'big-external-tail', lines);

    const sessions = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      cliSessionId: 'big-external-tail',
      cwd: workDir,
      title: 'Preserved Before Huge Tail Line',
      lastActivityAt: 1_796_300_000_000,
      model: 'ultimate',
    });
  });

  it('rejects corrupt direct-slug transcripts, falls back from blank cliSessionId/configDir, and never blocks on FIFOs', async () => {
    // Blank cliSessionId falls back to sessionId; blank configDir falls back to dataDir.
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    expect(
      qoderResumeTargetExists({
        cliSessionId: '   ',
        sessionId: UUID_1,
        workingDir: workDir,
        configDir: '   ',
        dataDir: configDir,
      }),
    ).toBe(true);

    // Corrupt / whitespace-only JSONL under direct slug or without workingDir returns false.
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_2, ['   ', '{not-json']);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_2, workingDir: workDir, configDir }),
    ).toBe(false);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_2, configDir }),
    ).toBe(false);

    // Single huge line >256 KiB in sync preflight returns undefined (conservative inconclusive) rather than false.
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_3, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'A'.repeat(300_000) } },
    ]);
    expect(
      qoderResumeTargetExists({ sessionId: UUID_3, workingDir: workDir, configDir }),
    ).toBeUndefined();

    // Multiple matching fallback copies in findQoderSessionJsonlPath: newest mtime wins deterministically.
    const olderMatch = writeJsonl(configDir, '-fallback-older', 'dup-locate-id', [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    const newerMatch = writeJsonl(configDir, '-fallback-newer', 'dup-locate-id', [
      { type: 'workspace-directories', directories: [workDir] },
    ]);
    utimesSync(olderMatch, new Date('2025-01-01T00:00:00.000Z'), new Date('2025-01-01T00:00:00.000Z'));
    utimesSync(newerMatch, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-01T00:00:00.000Z'));
    expect(findQoderSessionJsonlPath('dup-locate-id', workDir, configDir)).toBe(newerMatch);

    // FIFO (named pipe) with no writer must never block and must be rejected everywhere.
    if (process.platform !== 'win32') {
      const fifoPath = join(configDir, 'projects', qoderProjectSlug(workDir), 'fifo-sess.jsonl');
      execFileSync('mkfifo', [fifoPath]);
      expect(findQoderSessionJsonlPath('fifo-sess', workDir, configDir)).toBeNull();
      expect(qoderResumeTargetExists({ sessionId: 'fifo-sess', workingDir: workDir, configDir })).toBe(false);
      expect(await discoverQoderSessions({ configDir, workingDir: workDir, targetId: 'fifo-sess' })).toEqual([]);
    }
  });

  it('applies the exclude set in listing mode before the limit truncation', async () => {
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Older live session' }, timestamp: '2026-12-01T00:00:00.000Z' },
    ]);
    writeJsonl(configDir, qoderProjectSlug(workDir), UUID_2, [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Newer live session' }, timestamp: '2026-12-02T00:00:00.000Z' },
    ]);

    const all = await discoverQoderSessions({ configDir });
    expect(all.map((s) => s.cliSessionId).sort()).toEqual([UUID_1, UUID_2].sort());

    const excluded = await discoverQoderSessions({ configDir, exclude: new Set([UUID_2]) });
    expect(excluded.map((s) => s.cliSessionId)).toEqual([UUID_1]);

    // Exclusion is applied before the limit slice: dropping the newest id lets the older one surface under limit=1.
    const excludedWithLimit = await discoverQoderSessions({
      configDir,
      limit: 1,
      exclude: new Set([UUID_2]),
    });
    expect(excludedWithLimit.map((s) => s.cliSessionId)).toEqual([UUID_1]);

    // Without exclusion the limit still keeps the newest session.
    const limited = await discoverQoderSessions({ configDir, limit: 1 });
    expect(limited.map((s) => s.cliSessionId)).toEqual([UUID_2]);
  });

  it('recovers tail metadata via adaptive tail expansion when an oversized final line fills the default window', async () => {
    const tailTimestamp = 1_796_400_000_000;
    const filler = 'f'.repeat(8_000);
    const lines: Array<Record<string, unknown>> = [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto', timestamp: 1_700_000_000_000 },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Head first prompt' }, timestamp: '2026-12-01T00:00:00.000Z' },
    ];
    // Over 256 KiB of complete filler lines: the head window ends inside the filler, so the
    // metadata records below sit outside the head slice, while the first prompt/cwd are already
    // found and head adaptive expansion therefore stays inactive.
    for (let i = 0; i < 40; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: `${i}:${filler}` }] },
      });
    }
    lines.push({ type: 'ai-title', aiTitle: 'Adaptive Tail Title' });
    lines.push({ type: 'runtime-config', model: 'performance', timestamp: tailTimestamp });
    // Single oversized trailing record (>512 KiB) with no model/timestamp of its own: the
    // default tail window then contains no complete JSON record, so adaptive tail expansion
    // must recover title/model/timestamp from the preceding metadata lines.
    lines.push({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: '🎉'.repeat(180_000) }] },
    });

    writeJsonl(configDir, qoderProjectSlug(workDir), 'big-tail-adaptive', lines);

    const sessions = await discoverQoderSessions({ configDir, workingDir: workDir });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      cliSessionId: 'big-tail-adaptive',
      cwd: workDir,
      title: 'Adaptive Tail Title',
      lastActivityAt: tailTimestamp,
      model: 'performance',
    });
  });

  it('expands the tail window when an oversized trailing line is followed by a small record, recovering preceding metadata', async () => {
    // R2 P2-2：默认 512 KiB 尾窗被约 720 KiB 的超长 assistant 行占据、但末尾还有一条
    // 小 usage 记录时，旧逻辑因 parsedTailCount>0 抑制自适应扩展，超长记录之前的
    // ai-title / runtime-config（新模型、新时间戳）全部丢失，回退成头部旧提示。
    const newTimestamp = 1_796_500_000_000;
    const filler = 'g'.repeat(8_000);
    const lines: Array<Record<string, unknown>> = [
      { type: 'workspace-directories', directories: [workDir] },
      { type: 'runtime-config', model: 'auto', timestamp: 1_700_000_000_000 },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Head first prompt' }, timestamp: '2026-12-01T00:00:00.000Z' },
    ];
    // 超过 256 KiB 的完整 filler：元数据记录落在头部窗之外，而首条用户提示与 cwd
    // 已在头部找到，头部自适应扩展不会触发。
    for (let i = 0; i < 40; i++) {
      lines.push({
        type: 'assistant',
        message: { role: 'assistant', model: 'auto', content: [{ type: 'text', text: `${i}:${filler}` }] },
      });
    }
    lines.push({ type: 'ai-title', aiTitle: 'R3 Recovered Title' });
    lines.push({ type: 'runtime-config', model: 'performance', timestamp: newTimestamp });
    // 约 720 KiB 的单行超长记录，自身不带 model/timestamp，避免覆盖元数据。
    lines.push({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: '🎉'.repeat(180_000) }] },
    });
    // 超长记录之后的一条小记录：使默认尾窗解析数 > 0。
    lines.push({ type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } });

    writeJsonl(configDir, qoderProjectSlug(workDir), 'big-tail-small-tail-record', lines);

    const sessions = await discoverQoderSessions({
      configDir,
      workingDir: workDir,
      targetId: 'big-tail-small-tail-record',
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toEqual({
      cliSessionId: 'big-tail-small-tail-record',
      cwd: workDir,
      title: 'R3 Recovered Title',
      lastActivityAt: newTimestamp,
      model: 'performance',
    });
  });
});
