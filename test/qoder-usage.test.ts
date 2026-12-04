import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __qoderUsageCacheSizesForTest,
  __resetQoderUsageCacheForTest,
  defaultQoderConfigDir,
  findQoderSessionJsonlPath,
  MAX_QODER_JSONL_BYTES,
  normalizeQoderSessionId,
  parseQoderUsageJsonl,
  qoderProjectSlug,
  readQoderSessionUsage,
  readQoderUsage,
} from '../src/services/qoder-usage.js';

const SESSION_ID = 'f3c8e9a1-4b2d-4c1a-9e8f-123456789abc';

let root: string;

function writeJsonl(
  lines: Array<Record<string, unknown> | string>,
  opts: { configDir?: string; slug?: string; sessionId?: string } = {},
): string {
  const dir = join(opts.configDir ?? root, 'projects', opts.slug ?? '-tmp-qoder-proj');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${opts.sessionId ?? SESSION_ID}.jsonl`);
  const content = lines
    .map(line => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n') + '\n';
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-usage-'));
  __resetQoderUsageCacheForTest();
});

afterEach(() => {
  vi.useRealTimers();
  __resetQoderUsageCacheForTest();
  rmSync(root, { recursive: true, force: true });
});

describe('qoder-usage: slug, session ID, and config dir helpers', () => {
  it('computes empirically verified qodercli project slugs', () => {
    expect(qoderProjectSlug('/data00/home/alice/my-project'))
      .toBe('-data00-home-alice-my-project');
    expect(qoderProjectSlug('/data00/home/alice/.cache/botmux/sub_dir'))
      .toBe('-data00-home-alice--cache-botmux-sub-dir');
    expect(qoderProjectSlug('')).toBe('');
    expect(qoderProjectSlug('   ')).toBe('');
  });

  it('canonicalizes symlinked cwd via realpathSync', () => {
    const realDir = join(root, 'real_workspace');
    const linkDir = join(root, 'link-workspace');
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    expect(qoderProjectSlug(linkDir)).toBe(qoderProjectSlug(realDir));
  });

  it('validates and normalizes session IDs fail-closed', () => {
    expect(normalizeQoderSessionId(SESSION_ID)).toBe(SESSION_ID);
    expect(normalizeQoderSessionId(`  ${SESSION_ID}  `)).toBe(SESSION_ID);
    expect(normalizeQoderSessionId('sess_01-ABC')).toBe('sess_01-ABC');

    for (const bad of [
      undefined,
      '',
      '   ',
      '.',
      '..',
      '../escape',
      'a/b',
      'a\\b',
      'id with space',
      'id.jsonl',
      'id\0null',
      'a'.repeat(129),
    ]) {
      expect(normalizeQoderSessionId(bad)).toBeNull();
    }
  });

  it('resolves defaultQoderConfigDir from QODER_CONFIG_DIR or ~/.qoder', () => {
    expect(defaultQoderConfigDir({})).toBe(join(homedir(), '.qoder'));
    expect(defaultQoderConfigDir({ QODER_CONFIG_DIR: '  ' })).toBe(join(homedir(), '.qoder'));
    expect(defaultQoderConfigDir({ QODER_CONFIG_DIR: '/custom/qoder' })).toBe('/custom/qoder');
    expect(defaultQoderConfigDir({ QODER_CONFIG_DIR: '~/.qoder-alt' }))
      .toBe(join(homedir(), '.qoder-alt'));
  });
});

describe('qoder-usage: hosted subscription model parsing (exposeTokenCounts: false)', () => {
  it('deduplicates multi-block assistant lines and returns ratio-only context + credits', () => {
    const jsonl = [
      { type: 'runtime-config', model: 'fast', reasoningEffort: 'high', contextWindow: 200000 },
      { type: 'user', message: { role: 'user', content: 'Explain this repo' } },
      // Thinking block: same message.id, stop_reason: null, no credits/context_usage_ratio
      {
        type: 'assistant',
        message: {
          id: 'msg_01',
          role: 'assistant',
          model: 'auto',
          stop_reason: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
      // Final text block: same message.id, authoritative credits & context_usage_ratio
      {
        type: 'assistant',
        message: {
          id: 'msg_01',
          role: 'assistant',
          model: 'auto',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            request_id: 'req_01',
            credits: 0.49,
            original_credits: 0.49,
            billable: true,
            context_usage_ratio: 0.11402,
          },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.tokens).toBeNull();
    expect(snap.turnTokens).toBeNull();
    expect(snap.context).toEqual({ usedTokens: 0, percentUsed: 11 });
    expect(snap.credits).toBe(0.49);
    expect(snap.model).toBe('fast');
    expect(snap.reasoningEffort).toBe('high');
  });

  it('accumulates credits across distinct turns without float drift and takes latest ratio', () => {
    const jsonl = [
      { type: 'runtime-config', model: 'efficient', reasoningEffort: null, contextWindow: null },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'efficient',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.1,
            billable: true,
            context_usage_ratio: 0.08,
          },
        },
      },
      // Duplicate emission of msg_1 with same credits — must NOT double-count
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'efficient',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.1,
            billable: true,
            context_usage_ratio: 0.08,
          },
        },
      },
      // Non-billable message — excluded from credits
      {
        type: 'assistant',
        message: {
          id: 'msg_free',
          role: 'assistant',
          model: 'efficient',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.99,
            billable: false,
            context_usage_ratio: 0.12,
          },
        },
      },
      // Second billable message (0.1 + 0.2 = 0.3, no 0.30000000000000004 drift)
      {
        type: 'assistant',
        message: {
          id: 'msg_2',
          role: 'assistant',
          model: 'efficient',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.2,
            billable: true,
            context_usage_ratio: 0.236,
          },
        },
      },
      // Trailing thinking-only line without ratio must NOT erase latest context
      {
        type: 'assistant',
        message: {
          id: 'msg_3',
          role: 'assistant',
          model: 'efficient',
          stop_reason: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.tokens).toBeNull();
    expect(snap.credits).toBe(0.3);
    expect(snap.context).toEqual({ usedTokens: 0, percentUsed: 24 });
    expect(snap.model).toBe('efficient');
    expect(snap.reasoningEffort).toBeUndefined();
  });

  it('deduplicates by request_id when message.id is absent and clamps ratio to [0, 100]', () => {
    const jsonl = [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'fast',
          usage: { request_id: 'req_dup', credits: 0.2, context_usage_ratio: 0.5 },
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'fast',
          usage: { request_id: 'req_dup', credits: 0.35, context_usage_ratio: 1.15 },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.credits).toBe(0.35);
    expect(snap.context).toEqual({ usedTokens: 0, percentUsed: 100 });
    expect(snap.model).toBe('fast');
  });

  it('omits credits when zero/absent, skips sidechains, and tolerates truncated trailing lines', () => {
    const jsonl = [
      JSON.stringify({ type: 'runtime-config', model: 'fast', reasoningEffort: 'medium' }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        message: {
          id: 'msg_side',
          model: 'subagent-model',
          usage: { input_tokens: 5000, output_tokens: 500, credits: 2.5, context_usage_ratio: 0.9 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_main',
          model: 'fast',
          usage: { input_tokens: 0, output_tokens: 0, credits: 0, context_usage_ratio: 0.05 },
        },
      }),
      '{"type":"assistant","message":{"id":"msg_partial","usage":{"cre',
    ].join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.tokens).toBeNull();
    expect(snap.credits).toBeUndefined();
    expect(snap.context).toEqual({ usedTokens: 0, percentUsed: 5 });
    expect(snap.model).toBe('fast');
    expect(snap.reasoningEffort).toBe('medium');
  });
});

describe('qoder-usage: BYOK / custom model parsing (exposeTokenCounts: true)', () => {
  it('computes cumulative tokens, per-turn deltas across tool results, and context window', () => {
    const jsonl = [
      { type: 'runtime-config', model: 'claude-sonnet-4', reasoningEffort: 'high', contextWindow: 200000 },
      // Turn 1
      { type: 'user', message: { role: 'user', content: 'First question' } },
      {
        type: 'assistant',
        message: {
          id: 'msg_t1',
          role: 'assistant',
          model: 'claude-sonnet-4',
          stop_reason: null,
          usage: { input_tokens: 1000, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 4000 },
        },
      },
      // Same message.id final record with higher output_tokens — must NOT double-count
      {
        type: 'assistant',
        message: {
          id: 'msg_t1',
          role: 'assistant',
          model: 'claude-sonnet-4',
          stop_reason: 'end_turn',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 4000 },
        },
      },
      // Turn 2 (multi-step tool call within same user turn)
      { type: 'user', message: { role: 'user', content: 'Run tests' } },
      {
        type: 'assistant',
        message: {
          id: 'msg_t2a',
          role: 'assistant',
          model: 'claude-sonnet-4',
          stop_reason: 'tool_use',
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 },
        },
      },
      // Tool result is a user event, NOT a new user turn boundary
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_t2b',
          role: 'assistant',
          model: 'claude-sonnet-4',
          stop_reason: 'end_turn',
          usage: { input_tokens: 400, output_tokens: 150, cache_read_input_tokens: 6000, cache_creation_input_tokens: 100 },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.credits).toBeUndefined();
    expect(snap.model).toBe('claude-sonnet-4');
    expect(snap.reasoningEffort).toBe('high');
    expect(snap.tokens).toEqual({
      inputTokens: 1900,
      outputTokens: 450,
      cacheReadTokens: 11000,
      cacheCreateTokens: 4400,
      in: 17300,
      out: 450,
      model: 'claude-sonnet-4',
      turns: 3,
      models: [
        {
          model: 'claude-sonnet-4',
          inputTokens: 1900,
          outputTokens: 450,
          cacheReadTokens: 11000,
          cacheCreateTokens: 4400,
        },
      ],
    });
    // Latest turn (Turn 2: msg_t2a + msg_t2b): input+cacheCreate = (500+300)+(400+100)=1300, out = 100+150=250
    expect(snap.turnTokens).toEqual({ in: 1300, out: 250 });
    // Latest context (msg_t2b): 400 + 6000 + 100 = 6500 / 200000 = 3.25% -> 3%
    expect(snap.context).toEqual({
      usedTokens: 6500,
      windowTokens: 200000,
      percentUsed: 3,
    });
  });

  it('prefers explicit context_usage_ratio over computed ratio on BYOK when both exist', () => {
    const jsonl = [
      { type: 'runtime-config', model: 'gpt-4o', contextWindow: 128000 },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          model: 'gpt-4o',
          usage: {
            input_tokens: 10000,
            output_tokens: 500,
            context_usage_ratio: 0.194,
          },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.context).toEqual({
      usedTokens: 10000,
      windowTokens: 128000,
      percentUsed: 19,
    });
  });

  it('omits windowTokens and percentUsed on BYOK when neither contextWindow nor ratio is reported', () => {
    const jsonl = [
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          model: 'custom-llm',
          usage: { input_tokens: 2400, output_tokens: 300 },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.context).toEqual({ usedTokens: 2400 });
    expect(snap.tokens?.in).toBe(2400);
    expect(snap.tokens?.out).toBe(300);
  });
});

describe('qoder-usage: discovery, stat-caching, and fresh throttle semantics', () => {
  it('finds JSONL via cwd slug (including symlinked cwd) and via fallback scan', () => {
    const workDir = join(root, 'work_dir');
    const linkWorkDir = join(root, 'work-link');
    mkdirSync(workDir, { recursive: true });
    symlinkSync(workDir, linkWorkDir);

    const slug = qoderProjectSlug(workDir);
    const configDir = join(root, 'qoder-home');
    const filePath = writeJsonl(
      [
        { type: 'runtime-config', model: 'fast', reasoningEffort: 'high' },
        {
          type: 'assistant',
          message: {
            id: 'm1',
            model: 'fast',
            usage: { credits: 0.42, context_usage_ratio: 0.15 },
          },
        },
      ],
      { configDir, slug },
    );

    // Direct via real cwd
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, workDir)).toBe(filePath);
    // Direct via symlinked cwd
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, linkWorkDir)).toBe(filePath);
    // Fallback scan with no cwd or mismatched cwd
    __resetQoderUsageCacheForTest();
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBe(filePath);
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, '/nonexistent/other/dir')).toBe(filePath);

    // End-to-end helper
    const snap = readQoderSessionUsage({ configDir, sessionId: SESSION_ID, cwd: workDir });
    expect(snap).toMatchObject({
      context: { usedTokens: 0, percentUsed: 15 },
      tokens: null,
      credits: 0.42,
      model: 'fast',
      reasoningEffort: 'high',
    });
  });

  it('refreshes directory-mtime cache when a new project subdir appears', () => {
    const configDir = join(root, 'qoder-home');
    mkdirSync(join(configDir, 'projects', '-existing'), { recursive: true });

    // Initial miss caches directory listing
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBeNull();

    // Create a new project subdir with the session JSONL
    const created = writeJsonl(
      [{ type: 'runtime-config', model: 'fast' }],
      { configDir, slug: '-brand-new-proj' },
    );

    // fresh: true bypasses miss throttle and discovers the new project dir
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, undefined, { fresh: true })).toBe(created);
  });

  it('short-circuits on unchanged stat even when fresh:true, and respects throttle on changes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));

    const filePath = writeJsonl([
      {
        type: 'assistant',
        message: { id: 'm1', model: 'fast', usage: { credits: 0.25, context_usage_ratio: 0.1 } },
      },
    ]);

    const first = readQoderUsage(filePath, false);
    expect(first?.credits).toBe(0.25);
    expect(first?.context).toEqual({ usedTokens: 0, percentUsed: 10 });

    // Mutating returned snapshot must NOT poison cache
    first!.credits = 999;
    const second = readQoderUsage(filePath, true);
    expect(second?.credits).toBe(0.25);

    // Append a second turn within the throttle window
    appendFileSync(
      filePath,
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm2', model: 'fast', usage: { credits: 0.35, context_usage_ratio: 0.22 } },
      }) + '\n',
      'utf8',
    );

    // Non-fresh within throttle window returns cached snapshot
    vi.advanceTimersByTime(500);
    const throttled = readQoderUsage(filePath, false);
    expect(throttled?.credits).toBe(0.25);

    // fresh: true bypasses throttle and reparses the grown file
    const refreshed = readQoderUsage(filePath, true);
    expect(refreshed?.credits).toBe(0.6);
    expect(refreshed?.context).toEqual({ usedTokens: 0, percentUsed: 22 });

    // Append a third turn and advance past throttle window: non-fresh now reparses
    appendFileSync(
      filePath,
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm3', model: 'fast', usage: { credits: 0.15, context_usage_ratio: 0.31 } },
      }) + '\n',
      'utf8',
    );
    vi.advanceTimersByTime(1_500);
    const afterTtl = readQoderUsage(filePath, false);
    expect(afterTtl?.credits).toBe(0.75);
    expect(afterTtl?.context).toEqual({ usedTokens: 0, percentUsed: 31 });

    // Atomic replacement (new inode) reparses immediately even within throttle window
    const replacement = `${filePath}.tmp`;
    writeFileSync(
      replacement,
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm_new', model: 'fast', usage: { credits: 0.09, context_usage_ratio: 0.04 } },
      }) + '\n',
      'utf8',
    );
    renameSync(replacement, filePath);
    const replaced = readQoderUsage(filePath, false);
    expect(replaced?.credits).toBe(0.09);
    expect(replaced?.context).toEqual({ usedTokens: 0, percentUsed: 4 });

    // Deleted file returns null and evicts cache
    unlinkSync(filePath);
    expect(readQoderUsage(filePath, false)).toBeNull();
  });

  it('picks newest mtime when duplicate session files exist across project dirs', () => {
    const configDir = join(root, 'qoder-home');
    const older = writeJsonl([{ type: 'runtime-config', model: 'old' }], { configDir, slug: '-proj-a' });
    const newer = writeJsonl([{ type: 'runtime-config', model: 'new' }], { configDir, slug: '-proj-b' });
    const tOld = new Date('2026-01-01T00:00:00.000Z');
    const tNew = new Date('2026-06-01T00:00:00.000Z');
    utimesSync(older, tOld, tOld);
    utimesSync(newer, tNew, tNew);

    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBe(newer);
  });
});

describe('qoder-usage: security boundaries (symlinks, FIFO, oversized files)', () => {
  it('rejects symlinked JSONL leaves, symlinked project dirs, and symlinked projects root', () => {
    const outsideFile = join(root, 'outside.jsonl');
    writeFileSync(
      outsideFile,
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm1', usage: { credits: 1.0, context_usage_ratio: 0.5 } },
      }) + '\n',
    );

    // 1. Leaf symlink
    const config1 = join(root, 'c1');
    const slugDir1 = join(config1, 'projects', '-proj');
    mkdirSync(slugDir1, { recursive: true });
    const leafLink = join(slugDir1, `${SESSION_ID}.jsonl`);
    symlinkSync(outsideFile, leafLink);
    expect(findQoderSessionJsonlPath(config1, SESSION_ID)).toBeNull();
    expect(readQoderUsage(leafLink, true)).toBeNull();

    // 2. Symlinked project slug dir
    const config2 = join(root, 'c2');
    const realBucket = join(root, 'real-bucket');
    mkdirSync(realBucket, { recursive: true });
    writeFileSync(join(realBucket, `${SESSION_ID}.jsonl`), JSON.stringify({ type: 'runtime-config', model: 'x' }) + '\n');
    mkdirSync(join(config2, 'projects'), { recursive: true });
    symlinkSync(realBucket, join(config2, 'projects', '-proj'));
    expect(findQoderSessionJsonlPath(config2, SESSION_ID)).toBeNull();
    expect(readQoderUsage(join(config2, 'projects', '-proj', `${SESSION_ID}.jsonl`), true)).toBeNull();

    // 3. Symlinked projects/ root
    const config3 = join(root, 'c3');
    const realProjects = join(root, 'real-projects');
    mkdirSync(join(realProjects, '-proj'), { recursive: true });
    writeFileSync(join(realProjects, '-proj', `${SESSION_ID}.jsonl`), JSON.stringify({ type: 'runtime-config', model: 'x' }) + '\n');
    mkdirSync(config3, { recursive: true });
    symlinkSync(realProjects, join(config3, 'projects'));
    expect(findQoderSessionJsonlPath(config3, SESSION_ID)).toBeNull();
    expect(readQoderUsage(join(config3, 'projects', '-proj', `${SESSION_ID}.jsonl`), true)).toBeNull();
  });

  it('permits a symlinked parent directory above configDir (e.g. symlinked $HOME)', () => {
    const realHome = join(root, 'real-home');
    const linkHome = join(root, 'link-home');
    const realConfigDir = join(realHome, '.qoder');
    writeJsonl(
      [
        {
          type: 'assistant',
          message: { id: 'm1', model: 'fast', usage: { credits: 0.77, context_usage_ratio: 0.33 } },
        },
      ],
      { configDir: realConfigDir, slug: '-proj' },
    );
    symlinkSync(realHome, linkHome);

    const viaSymlinkedHome = join(linkHome, '.qoder');
    const found = findQoderSessionJsonlPath(viaSymlinkedHome, SESSION_ID);
    expect(found).toBe(join(viaSymlinkedHome, 'projects', '-proj', `${SESSION_ID}.jsonl`));
    const snap = readQoderUsage(found!, true);
    expect(snap?.credits).toBe(0.77);
    expect(snap?.context).toEqual({ usedTokens: 0, percentUsed: 33 });
  });

  it('rejects a FIFO without blocking', () => {
    const configDir = join(root, 'fifo-config');
    const slugDir = join(configDir, 'projects', '-proj');
    mkdirSync(slugDir, { recursive: true });
    const fifoPath = join(slugDir, `${SESSION_ID}.jsonl`);
    execFileSync('mkfifo', [fifoPath]);

    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBeNull();
    expect(readQoderUsage(fifoPath, true)).toBeNull();
  });

  it('rejects oversized JSONL files exceeding MAX_QODER_JSONL_BYTES', () => {
    const filePath = writeJsonl([{ type: 'runtime-config', model: 'fast' }]);
    truncateSync(filePath, MAX_QODER_JSONL_BYTES + 1);

    expect(readQoderUsage(filePath, true)).toBeNull();
  });

  it('normalizes .. segments before parent-dir symlink validation', () => {
    const configDir = join(root, 'dotdot-config');
    const outsideDir = join(root, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      join(outsideDir, `${SESSION_ID}.jsonl`),
      JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { credits: 1.0 } } }) + '\n',
    );
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    symlinkSync(outsideDir, join(configDir, 'projects', '-sym'));

    // Traversal through a symlinked project dir with `..` still resolves cleanly.
    const crafted = join(configDir, 'projects', '-sym', '..', '-sym', `${SESSION_ID}.jsonl`);
    expect(readQoderUsage(crafted, true)).toBeNull();
  });
});

describe('qoder-usage: red-team fidelity, edge cases, and cache bounds', () => {
  it('handles billable omitted vs true vs false, trailing zero-credit block, and huge credit overflow', () => {
    const jsonl = [
      // billable omitted -> counted
      {
        type: 'assistant',
        message: {
          id: 'm_omitted',
          model: 'auto',
          usage: { credits: 0.25, context_usage_ratio: 0.05 },
        },
      },
      // billable: true followed by same-id placeholder block with credits: 0 -> keeps 0.50
      {
        type: 'assistant',
        message: {
          id: 'm_billed',
          model: 'auto',
          usage: { credits: 0.5, original_credits: 0.5, billable: true, context_usage_ratio: 0.1 },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'm_billed',
          model: 'auto',
          usage: { input_tokens: 0, output_tokens: 0, credits: 0 },
        },
      },
      // billable: false with positive credits/original_credits -> excluded (0 billed)
      {
        type: 'assistant',
        message: {
          id: 'm_unbilled',
          model: 'efficient',
          usage: { credits: 0.211532857, original_credits: 0.211532857, billable: false, context_usage_ratio: 0.11713 },
        },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.credits).toBe(0.75);
    expect(snap.context).toEqual({ usedTokens: 0, percentUsed: 12 });

    // Overflowing credits (1e305 * 1e6 -> Infinity) must never leak Infinity
    const overflowSnap = parseQoderUsageJsonl(JSON.stringify({
      type: 'assistant',
      message: { id: 'm_huge', model: 'auto', usage: { credits: 1e305, billable: true } },
    }));
    expect(overflowSnap.credits).toBeUndefined();
  });

  it('handles context_usage_ratio edge cases (0, 1.0, >1, negative/NaN/Infinity, undefined later line)', () => {
    // 0 -> fresh 0%
    expect(parseQoderUsageJsonl(JSON.stringify({
      type: 'assistant',
      message: { id: 'm0', model: 'auto', usage: { context_usage_ratio: 0 } },
    })).context).toEqual({ usedTokens: 0, percentUsed: 0 });

    // 1.0 -> 100%
    expect(parseQoderUsageJsonl(JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', model: 'auto', usage: { context_usage_ratio: 1.0 } },
    })).context).toEqual({ usedTokens: 0, percentUsed: 100 });

    // Valid ratio must NOT be overwritten by negative, non-numeric, or undefined in same turn or later turn
    const jsonl = [
      {
        type: 'assistant',
        message: { id: 'm_turn', model: 'auto', usage: { context_usage_ratio: 0.11402 } },
      },
      {
        type: 'assistant',
        message: { id: 'm_turn', model: 'auto', usage: { context_usage_ratio: -0.5 } },
      },
      {
        type: 'assistant',
        message: { id: 'm_turn', model: 'auto', usage: { context_usage_ratio: 'NaN' } },
      },
      {
        type: 'assistant',
        message: { id: 'm_turn', model: 'auto', usage: { input_tokens: 0, output_tokens: 0 } },
      },
      {
        type: 'assistant',
        message: { id: 'm_next', model: 'auto', usage: { input_tokens: 0, output_tokens: 0 } },
      },
    ].map(l => JSON.stringify(l)).join('\n');

    expect(parseQoderUsageJsonl(jsonl).context).toEqual({ usedTokens: 0, percentUsed: 11 });
  });

  it('ignores Qoder slash-command user wrappers for turnTokens and snapshots per-turn contextWindow', () => {
    const jsonl = [
      { type: 'runtime-config', model: 'claude-sonnet-4', contextWindow: 200000 },
      { type: 'user', message: { role: 'user', content: 'Explain this module' } },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 10000, output_tokens: 400, cache_creation_input_tokens: 2000 },
        },
      },
      // Real qodercli emits /model as a user event without isMeta: true, followed by runtime-config switch
      { type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>...</local-command-caveat>' } },
      { type: 'user', message: { role: 'user', content: '<command-message>model</command-message>\n<command-name>/model</command-name>' } },
      { type: 'runtime-config', model: 'efficient', reasoningEffort: null, contextWindow: null },
      { type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-stdout>Model set to Efficient</local-command-stdout>' } },
    ].map(l => JSON.stringify(l)).join('\n');

    const snap = parseQoderUsageJsonl(jsonl);
    expect(snap.turnTokens).toEqual({ in: 12000, out: 400 });
    expect(snap.context).toEqual({ usedTokens: 12000, windowTokens: 200000, percentUsed: 6 });
    expect(snap.model).toBe('efficient');
  });

  it('matches symlinked cwd against BOTH realpathSync slug and raw lexical slug', () => {
    const realDir = join(root, 'data00', 'home', 'alice', 'proj');
    const linkDir = join(root, 'home-link', 'proj');
    mkdirSync(realDir, { recursive: true });
    mkdirSync(join(root, 'home-link'), { recursive: true });
    symlinkSync(realDir, linkDir);

    // Case A: stored under raw lexical cwd slug (e.g., -...-home-link-proj)
    const lexicalSlug = linkDir.replace(/[^a-zA-Z0-9-]/g, '-');
    const configLex = join(root, 'qoder-lex');
    const lexFile = writeJsonl(
      [{ type: 'assistant', message: { id: 'm1', usage: { credits: 0.33, context_usage_ratio: 0.2 } } }],
      { configDir: configLex, slug: lexicalSlug },
    );
    expect(findQoderSessionJsonlPath(configLex, SESSION_ID, linkDir)).toBe(lexFile);
    expect(readQoderSessionUsage({ configDir: configLex, sessionId: SESSION_ID, cwd: linkDir })?.credits).toBe(0.33);

    // Case B: stored under realpathSync(cwd) slug
    const realSlug = qoderProjectSlug(realDir);
    const configReal = join(root, 'qoder-real');
    const realFile = writeJsonl(
      [{ type: 'assistant', message: { id: 'm1', usage: { credits: 0.44, context_usage_ratio: 0.3 } } }],
      { configDir: configReal, slug: realSlug },
    );
    expect(findQoderSessionJsonlPath(configReal, SESSION_ID, linkDir)).toBe(realFile);
    expect(readQoderSessionUsage({ configDir: configReal, sessionId: SESSION_ID, cwd: linkDir })?.credits).toBe(0.44);
  });

  it('invalidates stat-cache on in-place same-size edit (via ctimeNs) and on truncation', async () => {
    const line1 = JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', model: 'fast', usage: { credits: 0.11, context_usage_ratio: 0.11 } },
    }) + '\n';
    const line2 = JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', model: 'fast', usage: { credits: 0.22, context_usage_ratio: 0.22 } },
    }) + '\n';
    expect(Buffer.byteLength(line1)).toBe(Buffer.byteLength(line2));

    const filePath = writeJsonl([]);
    writeFileSync(filePath, line1, 'utf8');
    const pinnedMtime = new Date('2026-01-01T00:00:00.000Z');
    utimesSync(filePath, pinnedMtime, pinnedMtime);

    const first = readQoderUsage(filePath, true);
    expect(first?.credits).toBe(0.11);
    expect(first?.context).toEqual({ usedTokens: 0, percentUsed: 11 });

    // Wait >1 coarse kernel tick, overwrite in-place with identical byte length,
    // and pin mtime back to the exact same timestamp -> only ctimeNs changes.
    await new Promise(resolve => setTimeout(resolve, 20));
    writeFileSync(filePath, line2, 'utf8');
    utimesSync(filePath, pinnedMtime, pinnedMtime);

    const afterSameSizeEdit = readQoderUsage(filePath, true);
    expect(afterSameSizeEdit?.credits).toBe(0.22);
    expect(afterSameSizeEdit?.context).toEqual({ usedTokens: 0, percentUsed: 22 });

    // Truncate in-place -> bypasses throttle even when fresh: false
    truncateSync(filePath, 0);
    const afterTruncate = readQoderUsage(filePath, false);
    expect(afterTruncate?.credits).toBeUndefined();
    expect(afterTruncate?.context).toBeNull();
  });

  it('enforces bounded cache eviction over hundreds of sessions', () => {
    const configDir = join(root, 'qoder-many');
    for (let i = 0; i < 160; i++) {
      const sid = `sess-${String(i).padStart(4, '0')}`;
      const p = writeJsonl(
        [{ type: 'assistant', message: { id: `m_${i}`, usage: { credits: 0.1, context_usage_ratio: 0.05 } } }],
        { configDir, slug: `-proj-${i % 80}`, sessionId: sid },
      );
      expect(readQoderUsage(p, false)?.credits).toBe(0.1);
    }
    const sizes = __qoderUsageCacheSizesForTest();
    expect(sizes.usage).toBeLessThanOrEqual(128);
    expect(sizes.projectsDir).toBeLessThanOrEqual(64);
    expect(sizes.sessionPath).toBeLessThanOrEqual(256);
  });
});

describe('qoder-usage: adversarial state and discovery regressions', () => {
  it('unions message/request aliases in either discovery order without double-counting', () => {
    const event = (
      messageId: string | undefined,
      requestId: string | undefined,
    ) => ({
      type: 'assistant',
      message: {
        ...(messageId ? { id: messageId } : {}),
        model: 'hosted',
        usage: {
          ...(requestId ? { request_id: requestId } : {}),
          input_tokens: 100,
          output_tokens: 10,
          credits: 0.2,
          context_usage_ratio: 0.1,
        },
      },
    });
    const orders = [
      [
        event(undefined, 'r1'),
        event('m1', 'r1'),
        event('m1', undefined),
      ],
      [
        event('m1', undefined),
        event(undefined, 'r1'),
        event('m1', 'r1'),
      ],
    ];

    for (const events of orders) {
      const snap = parseQoderUsageJsonl(events.map(line => JSON.stringify(line)).join('\n'));
      expect(snap.credits).toBe(0.2);
      expect(snap.tokens).toMatchObject({
        inputTokens: 100,
        outputTokens: 10,
        in: 100,
        out: 10,
        turns: 1,
      });
      expect(snap.turnTokens).toEqual({ in: 100, out: 10 });
      expect(snap.context).toEqual({ usedTokens: 100, percentUsed: 10 });
    }
  });

  it('keeps an explicitly non-billable message excluded until an explicit true', () => {
    const event = (id: string, billable: boolean | undefined) => ({
      type: 'assistant',
      message: {
        id,
        model: 'hosted',
        usage: {
          credits: 0.99,
          ...(billable === undefined ? {} : { billable }),
        },
      },
    });
    const snap = parseQoderUsageJsonl([
      event('free', false),
      event('free', undefined),
      event('reclassified', false),
      event('reclassified', true),
    ].map(line => JSON.stringify(line)).join('\n'));

    expect(snap.credits).toBe(0.99);
  });

  it('attributes model-less records to the runtime model active at their creation', () => {
    const snap = parseQoderUsageJsonl([
      { type: 'runtime-config', model: 'model-a', contextWindow: 1000 },
      { type: 'user', message: { role: 'user', content: 'first' } },
      {
        type: 'assistant',
        message: { id: 'a', usage: { input_tokens: 100, output_tokens: 10 } },
      },
      { type: 'runtime-config', model: 'model-b', contextWindow: 1000 },
      { type: 'user', message: { role: 'user', content: 'second' } },
      {
        type: 'assistant',
        message: { id: 'b', usage: { input_tokens: 200, output_tokens: 20 } },
      },
    ].map(line => JSON.stringify(line)).join('\n'));

    expect(snap.tokens?.models).toEqual([
      {
        model: 'model-a',
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
      {
        model: 'model-b',
        inputTokens: 200,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
    ]);
    expect(snap.tokens?.model).toBe('model-b');
    expect(snap.turnTokens).toEqual({ in: 200, out: 20 });
  });

  it('does not pair a stale native ratio with later token maxima', () => {
    const event = (inputTokens: number, ratio?: number) => ({
      type: 'assistant',
      message: {
        id: 'm1',
        model: 'byok',
        usage: {
          input_tokens: inputTokens,
          ...(ratio === undefined ? {} : { context_usage_ratio: ratio }),
        },
      },
    });
    const withWindow = parseQoderUsageJsonl([
      { type: 'runtime-config', model: 'byok', contextWindow: 1000 },
      event(100, 0.1),
      event(200),
    ].map(line => JSON.stringify(line)).join('\n'));
    expect(withWindow.context).toEqual({
      usedTokens: 200,
      windowTokens: 1000,
      percentUsed: 20,
    });

    const withoutWindow = parseQoderUsageJsonl([
      event(100, 0.1),
      event(200),
    ].map(line => JSON.stringify(line)).join('\n'));
    expect(withoutWindow.context).toEqual({ usedTokens: 200 });

    const unsafeTokens = parseQoderUsageJsonl(JSON.stringify({
      type: 'assistant',
      message: {
        id: 'overflow',
        usage: {
          input_tokens: Number.MAX_SAFE_INTEGER,
          cache_read_input_tokens: 1,
          context_usage_ratio: 0.5,
        },
      },
    }));
    expect(unsafeTokens.context).toBeNull();
  });

  it('ignores synthetic local-command, notification, and mixed interrupt user events', () => {
    const variants: Array<Record<string, unknown>> = [
      { content: '<local-command-stderr>failed</local-command-stderr>' },
      { content: '<command-args>fast</command-args>' },
      { content: '<task-notification>done</task-notification>' },
      {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          { type: 'text', text: '[Request interrupted by user for tool use]' },
        ],
      },
      {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          { type: 'text', text: '<local-command-stderr>failed</local-command-stderr>' },
        ],
      },
      // Positive control: an actual human follow-up is a new turn.
      { content: 'next question', meaningful: true },
    ];

    for (const variant of variants) {
      const snap = parseQoderUsageJsonl([
        { type: 'user', message: { role: 'user', content: 'real prompt' } },
        {
          type: 'assistant',
          message: {
            id: 'm1',
            model: 'byok',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        },
        { type: 'user', message: { role: 'user', content: variant.content } },
      ].map(line => JSON.stringify(line)).join('\n'));
      expect(snap.turnTokens).toEqual(
        variant.meaningful ? null : { in: 100, out: 10 },
      );
      expect(snap.tokens?.inputTokens).toBe(100);
    }
  });

  it('uses the supplied environment HOME for default and tilde config paths', () => {
    const isolatedHome = join(root, 'isolated-home');
    expect(defaultQoderConfigDir({ HOME: isolatedHome }))
      .toBe(join(isolatedHome, '.qoder'));
    expect(defaultQoderConfigDir({
      HOME: isolatedHome,
      QODER_CONFIG_DIR: '~/.qoder-alt',
    })).toBe(join(isolatedHome, '.qoder-alt'));
    expect(defaultQoderConfigDir({
      HOME: '   ',
      USERPROFILE: isolatedHome,
      QODER_CONFIG_DIR: '~',
    })).toBe(isolatedHome);
  });

  it('chooses the newest of realpath and lexical direct candidates on every lookup', () => {
    const realWorkDir = join(root, 'real-workspace');
    const linkWorkDir = join(root, 'link-workspace');
    mkdirSync(realWorkDir, { recursive: true });
    symlinkSync(realWorkDir, linkWorkDir);
    const configDir = join(root, 'qoder-direct-duplicates');
    const realSlug = qoderProjectSlug(realWorkDir);
    const lexicalSlug = linkWorkDir.replace(/[^a-zA-Z0-9-]/g, '-');
    const realFile = writeJsonl(
      [{ type: 'runtime-config', model: 'real' }],
      { configDir, slug: realSlug },
    );
    const lexicalFile = writeJsonl(
      [{ type: 'runtime-config', model: 'lexical' }],
      { configDir, slug: lexicalSlug },
    );
    utimesSync(realFile, new Date('2026-01-01'), new Date('2026-01-01'));
    utimesSync(lexicalFile, new Date('2026-06-01'), new Date('2026-06-01'));

    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, linkWorkDir, { fresh: true }))
      .toBe(lexicalFile);

    utimesSync(realFile, new Date('2026-09-01'), new Date('2026-09-01'));
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, linkWorkDir, { fresh: true }))
      .toBe(realFile);
  });

  it('fresh discovery compares a cached positive path after a duplicate becomes newer', () => {
    const configDir = join(root, 'qoder-fresh-duplicates');
    const older = writeJsonl(
      [{ type: 'assistant', message: { id: 'old', usage: { credits: 0.1 } } }],
      { configDir, slug: 'real' },
    );
    const initiallyNewer = writeJsonl(
      [{ type: 'assistant', message: { id: 'new', usage: { credits: 0.2 } } }],
      { configDir, slug: 'lexical' },
    );
    utimesSync(older, new Date('2026-01-01'), new Date('2026-01-01'));
    utimesSync(initiallyNewer, new Date('2026-06-01'), new Date('2026-06-01'));
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBe(initiallyNewer);

    writeFileSync(older, JSON.stringify({
      type: 'assistant',
      message: { id: 'active', usage: { credits: 0.9 } },
    }) + '\n');
    utimesSync(older, new Date('2026-09-01'), new Date('2026-09-01'));
    // Non-fresh callers may keep the verified path; an exact fresh snapshot must not.
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBe(initiallyNewer);
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID, undefined, { fresh: true }))
      .toBe(older);
    expect(readQoderSessionUsage({ configDir, sessionId: SESSION_ID, fresh: true })?.credits)
      .toBe(0.9);
  });
});
