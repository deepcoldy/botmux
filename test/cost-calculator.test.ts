/**
 * Unit tests for cost-calculator: getSessionJsonlPath, Claude token aggregation.
 *
 * Run:  pnpm vitest run test/cost-calculator.test.ts
 */
// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';

// ─── Mocks ────────────────────────────────────────────────────────────────

// Mock os.homedir before importing the module under test
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => '/home/testuser',
}));

// Mock fs so we never touch real disk
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const readFileSyncMock = vi.fn(() => '');
  // statSync consults this as its existence oracle, mirroring the real fs:
  // tests flip existence via the imported existsSync mock and statSync follows.
  const existsSyncMock = vi.fn(() => false);
  const fdContent = new Map<number, string>();
  let nextFd = 10_000;
  const statsForContent = (content: string) => ({
    dev: 1,
    ino: 1,
    size: Buffer.byteLength(content, 'utf8'),
    mtimeMs: 1,
    ctimeMs: 1,
    isFile: () => true,
  });
  return {
    ...original,
    closeSync: vi.fn((fd: number) => { fdContent.delete(fd); }),
    existsSync: existsSyncMock,
    fstatSync: vi.fn((fd: number) => statsForContent(fdContent.get(fd) ?? '')),
    lstatSync: vi.fn(() => ({
      isFile: () => true,
      mtimeMs: 0,
    })),
    openSync: vi.fn((path: string) => {
      const fd = nextFd++;
      fdContent.set(fd, String(readFileSyncMock(path, 'utf-8') ?? ''));
      return fd;
    }),
    readFileSync: readFileSyncMock,
    readSync: vi.fn((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      const content = Buffer.from(fdContent.get(fd) ?? '', 'utf8');
      const start = Math.max(0, position ?? 0);
      const slice = content.subarray(start, start + length);
      slice.copy(buffer, offset);
      return slice.length;
    }),
    // Mimic the real fs: statSync throws ENOENT for paths that don't exist.
    // The transcript resolver now gates on statSync().isFile() (not
    // existsSync); a statSync that never throws would make every path "exist".
    statSync: vi.fn((path: string) => {
      if (!existsSyncMock(path)) {
        const err = new Error(`ENOENT: no such file or directory, stat '${path}'`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return statsForContent(String(readFileSyncMock(path, 'utf-8') ?? ''));
    }),
  };
});

// Mock the logger to suppress output
vi.mock('../src/utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// expandHome is imported by cost-calculator from working-dir; provide a simple impl
vi.mock('../src/core/working-dir.js', () => ({
  expandHome: (p: string) => (p.startsWith('~') ? `/home/testuser${p.slice(1)}` : p),
}));

vi.mock('../src/services/codex-transcript.js', () => ({
  findCodexRolloutBySessionId: vi.fn(() => undefined),
  findCodexSessionIdByBotmuxSessionId: vi.fn(() => undefined),
}));

vi.mock('../src/services/traex-transcript.js', () => ({
  findTraexRolloutBySessionId: vi.fn(() => undefined),
  findTraexSessionIdByBotmuxSessionId: vi.fn(() => undefined),
}));

vi.mock('../src/services/pi-transcript.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/pi-transcript.js')>()),
  findPiTranscriptBySessionId: vi.fn(() => undefined),
  piPreviousTranscriptDir: vi.fn(() => undefined),
}));

vi.mock('../src/services/aiden-checkpoints.js', () => ({
  findAidenLatestCheckpointBySessionId: vi.fn(() => undefined),
  findAidenLatestCheckpointByBotmuxSessionId: vi.fn(() => undefined),
}));

vi.mock('../src/services/jsonl-cursor.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/services/jsonl-cursor.js')>();
  return {
    ...original,
    scanJsonlFromOffset: vi.fn((path: string, fromOffset: number, opts?: { onLine?: (line: string, lineStart: number) => void }) => {
      const text = String(vi.mocked(readFileSync)(path, 'utf-8')).slice(Math.max(0, fromOffset));
      let cursor = Math.max(0, fromOffset);
      const lines = text.split('\n');
      const pendingTail = lines.pop() ?? '';
      for (const line of lines) {
        opts?.onLine?.(line, cursor);
        cursor += Buffer.byteLength(line, 'utf8') + 1;
      }
      return { newOffset: cursor, pendingTail };
    }),
  };
});

// Seed/Relay data root resolution goes through the adapter (binary realpath →
// <pkg>/.claude-runtime). Mock it to a deterministic package-local root so the
// path assertion below proves we no longer read from ~/.claude-runtime.
const FORK_DATA_DIR = '/fake/pkg/.claude-runtime';
vi.mock('../src/adapters/cli/registry.js', () => ({
  createCliAdapterSync: vi.fn(() => ({ claudeDataDir: FORK_DATA_DIR })),
}));

// resolveSessionTranscriptPath() 的 codex 分支会查会话库里的实例绑定。
// 本套件整体 mock 了 node:fs，真实 store 会读到合成文件系统；stub 掉它需要的这一个入口。
vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(() => undefined),
}));

import { existsSync, readFileSync, statSync } from 'node:fs';
import { findAidenLatestCheckpointByBotmuxSessionId, findAidenLatestCheckpointBySessionId } from '../src/services/aiden-checkpoints.js';
import { findCodexRolloutBySessionId, findCodexSessionIdByBotmuxSessionId } from '../src/services/codex-transcript.js';
import { findTraexRolloutBySessionId, findTraexSessionIdByBotmuxSessionId } from '../src/services/traex-transcript.js';
import { findPiTranscriptBySessionId } from '../src/services/pi-transcript.js';
import { DEFAULT_USD_CNY, type ResolvedModelPricing } from '../src/services/model-pricing.js';
import {
  getSessionJsonlPath,
  getSessionUsageSnapshot,
  getSessionTokenUsage,
  getSessionUsageRecovery,
  MAX_USAGE_TRANSCRIPT_BYTES,
  __resetSessionUsageCachesForTest,
  type SessionCost,
} from '../src/core/cost-calculator.js';

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Build a JSONL assistant entry with usage info. */
function assistantLine(opts: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreate?: number;
  model?: string;
}): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      model: opts.model ?? 'claude-sonnet-4-20250514',
      usage: {
        input_tokens: opts.input ?? 0,
        output_tokens: opts.output ?? 0,
        cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: opts.cacheCreate ?? 0,
      },
    },
  });
}

/** Build a non-assistant JSONL entry (should be skipped). */
function userLine(text = 'hello'): string {
  return JSON.stringify({ type: 'human', message: { content: text } });
}

/** Read Claude usage through the production entry and select the aggregate
 *  fields covered by this suite, without snapshotting unrelated metadata. */
function readClaudeCostFields(sessionId: string, cwd: string): SessionCost | null {
  const usage = getSessionTokenUsage({ cliId: 'claude-code', sessionId, cwd, fresh: true });
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheCreateTokens: usage.cacheCreateTokens,
    model: usage.model,
    turns: usage.turns,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────

beforeEach(() => {
  __resetSessionUsageCachesForTest();
  vi.mocked(existsSync).mockReset();
  vi.mocked(readFileSync).mockReset();
  vi.mocked(findCodexRolloutBySessionId).mockReset();
  vi.mocked(findCodexRolloutBySessionId).mockReturnValue(undefined);
  vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReset();
  vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue(undefined);
  vi.mocked(findTraexRolloutBySessionId).mockReset();
  vi.mocked(findTraexRolloutBySessionId).mockReturnValue(undefined);
  vi.mocked(findTraexSessionIdByBotmuxSessionId).mockReset();
  vi.mocked(findTraexSessionIdByBotmuxSessionId).mockReturnValue(undefined);
  vi.mocked(findPiTranscriptBySessionId).mockReset();
  vi.mocked(findPiTranscriptBySessionId).mockReturnValue(undefined);
  vi.mocked(findAidenLatestCheckpointBySessionId).mockReset();
  vi.mocked(findAidenLatestCheckpointBySessionId).mockReturnValue(undefined);
  vi.mocked(findAidenLatestCheckpointByBotmuxSessionId).mockReset();
  vi.mocked(findAidenLatestCheckpointByBotmuxSessionId).mockReturnValue(undefined);
});

// ── getSessionJsonlPath ──────────────────────────────────────────────────

describe('getSessionJsonlPath', () => {
  it('returns the expected path when the jsonl file exists', () => {
    vi.mocked(existsSync).mockReturnValue(true);

    const result = getSessionJsonlPath('abc-123', '/projects/my-app');
    // cwd resolves to /projects/my-app; project key replaces / with -
    const expectedPath = join(
      '/home/testuser',
      '.claude',
      'projects',
      '-projects-my-app',
      'abc-123.jsonl',
    );
    expect(result).toBe(expectedPath);
    expect(statSync).toHaveBeenCalledWith(expectedPath);
  });

  it('returns null when the jsonl file does not exist', () => {
    vi.mocked(existsSync).mockReturnValue(false);

    const result = getSessionJsonlPath('abc-123', '/projects/my-app');
    expect(result).toBeNull();
  });

  it('handles cwd with tilde (expandHome)', () => {
    vi.mocked(existsSync).mockReturnValue(true);

    const result = getSessionJsonlPath('sess-1', '~/code/repo');
    // expandHome turns ~/code/repo -> /home/testuser/code/repo
    // project key: -home-testuser-code-repo
    const expectedPath = join(
      '/home/testuser',
      '.claude',
      'projects',
      '-home-testuser-code-repo',
      'sess-1.jsonl',
    );
    expect(result).toBe(expectedPath);
  });

  it('matches Claude project keys by replacing all non-alnum path chars', () => {
    vi.mocked(existsSync).mockReturnValue(true);

    const result = getSessionJsonlPath('sess-2', '/Users/test/.codex/work_trees/repo');
    const expectedPath = join(
      '/home/testuser',
      '.claude',
      'projects',
      '-Users-test--codex-work-trees-repo',
      'sess-2.jsonl',
    );
    expect(result).toBe(expectedPath);
  });
});

// ── Claude token aggregation ──────────────────────────────────────────────────────

describe('Claude token aggregation', () => {
  /** Arrange: make the path exist and return the given file content. */
  function setupJsonl(content: string) {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(content);
  }

  it('returns null when the jsonl file does not exist', () => {
    vi.mocked(existsSync).mockReturnValue(false);
    expect(readClaudeCostFields('id', '/tmp')).toBeNull();
  });

  it('parses a single assistant turn', () => {
    setupJsonl(assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5, model: 'claude-sonnet-4-20250514' }));

    const cost = readClaudeCostFields('s1', '/tmp')!;
    expect(cost).toEqual<SessionCost>({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheCreateTokens: 5,
      model: 'claude-sonnet-4-20250514',
      turns: 1,
    });
  });

  it('aggregates multiple assistant turns', () => {
    const lines = [
      assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5, model: 'claude-sonnet-4-20250514' }),
      assistantLine({ input: 200, output: 80, cacheRead: 20, cacheCreate: 0 }),
      assistantLine({ input: 300, output: 120, cacheRead: 30, cacheCreate: 15, model: 'claude-opus-4-20250514' }),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s2', '/tmp')!;
    expect(cost.inputTokens).toBe(600);
    expect(cost.outputTokens).toBe(250);
    expect(cost.cacheReadTokens).toBe(60);
    expect(cost.cacheCreateTokens).toBe(20);
    // model is set from the first assistant entry
    expect(cost.model).toBe('claude-sonnet-4-20250514');
    expect(cost.turns).toBe(3);
  });

  it('skips non-assistant entries', () => {
    const lines = [
      userLine('hi'),
      assistantLine({ input: 50, output: 25 }),
      userLine('bye'),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s3', '/tmp')!;
    expect(cost.inputTokens).toBe(50);
    expect(cost.outputTokens).toBe(25);
    expect(cost.turns).toBe(1);
  });

  it('returns null for an empty file', () => {
    setupJsonl('');

    expect(readClaudeCostFields('s4', '/tmp')).toBeNull();
  });

  it('returns null for a file with only blank lines', () => {
    setupJsonl('\n\n  \n');

    expect(readClaudeCostFields('s5', '/tmp')).toBeNull();
  });

  it('skips malformed JSON lines gracefully', () => {
    const lines = [
      'this is not json',
      assistantLine({ input: 100, output: 50 }),
      '{ broken json',
      assistantLine({ input: 200, output: 100 }),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s6', '/tmp')!;
    expect(cost.inputTokens).toBe(300);
    expect(cost.outputTokens).toBe(150);
    expect(cost.turns).toBe(2);
  });

  it('skips assistant entries without usage field', () => {
    const lines = [
      JSON.stringify({ type: 'assistant', message: { model: 'test' } }),
      assistantLine({ input: 50, output: 25 }),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s7', '/tmp')!;
    // First line is type=assistant but has no usage, so skipped
    expect(cost.turns).toBe(1);
    expect(cost.inputTokens).toBe(50);
  });

  it('skips assistant entries without message field', () => {
    const lines = [
      JSON.stringify({ type: 'assistant' }),
      assistantLine({ input: 40, output: 20, model: 'my-model' }),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s8', '/tmp')!;
    expect(cost.turns).toBe(1);
    expect(cost.model).toBe('my-model');
  });

  it('handles missing token fields by defaulting to 0', () => {
    // usage object present but with only partial fields
    const partial = JSON.stringify({
      type: 'assistant',
      message: {
        model: 'partial-model',
        usage: { input_tokens: 42 },
      },
    });
    setupJsonl(partial);

    const cost = readClaudeCostFields('s9', '/tmp')!;
    expect(cost.inputTokens).toBe(42);
    expect(cost.outputTokens).toBe(0);
    expect(cost.cacheReadTokens).toBe(0);
    expect(cost.cacheCreateTokens).toBe(0);
    expect(cost.turns).toBe(1);
  });

  it('uses model from first assistant entry only', () => {
    const lines = [
      assistantLine({ input: 10, output: 5, model: 'first-model' }),
      assistantLine({ input: 10, output: 5, model: 'second-model' }),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s10', '/tmp')!;
    expect(cost.model).toBe('first-model');
  });

  it('picks up model from a later entry if earlier ones lack model', () => {
    const noModel = JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: 10, output_tokens: 5 } },
    });
    const lines = [
      noModel,
      assistantLine({ input: 20, output: 10, model: 'late-model' }),
    ].join('\n');
    setupJsonl(lines);

    const cost = readClaudeCostFields('s11', '/tmp')!;
    // First entry has no model field, so model comes from the second entry
    expect(cost.model).toBe('late-model');
    expect(cost.turns).toBe(2);
  });

  it('returns null when readFileSync throws', () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });

    const cost = readClaudeCostFields('s12', '/tmp');
    expect(cost).toBeNull();
  });

  it('handles trailing newline in JSONL file', () => {
    const content = assistantLine({ input: 10, output: 5 }) + '\n';
    setupJsonl(content);

    const cost = readClaudeCostFields('s13', '/tmp')!;
    expect(cost.turns).toBe(1);
    expect(cost.inputTokens).toBe(10);
  });
});

// ── getSessionTokenUsage ─────────────────────────────────────────────────

describe('getSessionTokenUsage', () => {
  function setupJsonl(content: string) {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(content);
  }

  const replyQuery = {
    sessionId: 'turn-demo', cwd: '/tmp', fresh: true,
    replyQuote: { startedAtMs: 100, settings: { enabled: true, currency: 'usd', mode: 'compact', showSessionTotal: true } },
    pricing: { usdCny: 8, overrides: { models: {
      'demo-a': { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 },
      'demo-b': { input: 5, output: 6 },
    } } },
  } as const;

  it('quotes only the current Claude prompt, settling revisions against their original prompt', () => {
    const prompt = JSON.stringify({ type: 'user', timestamp: 100, message: { role: 'user', content: 'example' } });
    const revision = (id: string, input: number, terminal: boolean) => JSON.stringify({
      type: 'assistant', message: { id, model: 'demo-a', stop_reason: terminal ? 'end_turn' : null, usage: { input_tokens: input } },
    });
    setupJsonl([
      revision('prior', 500, false), prompt, revision('current', 300, false),
      revision('prior', 200, true), revision('current', 100, true),
      assistantLine({ model: 'demo-b', output: 20 }),
      assistantLine({ model: 'demo-a', cacheRead: 50, cacheCreate: 10 }),
    ].join('\n'));
    const query = { ...replyQuery, cliId: 'claude-code' as const };
    const quote = getSessionUsageSnapshot(query).replyCost;
    expect(quote).toMatchObject({ input: 160, output: 20, cacheRead: 50 });
    expect(quote?.amount).toBeCloseTo(400 / 1e6, 9);
    expect(quote?.sessionAmount).toBeCloseTo(800 / 1e6, 9);
    expect(getSessionUsageSnapshot({ ...query, replyQuote: undefined }).replyCost).toBeUndefined();
    expect(getSessionUsageSnapshot({ ...query, replyQuote: { ...query.replyQuote, startedAtMs: 101 } }).replyCost).toBeUndefined();
  });

  it('does not price unsettled Claude input or a newer prompt after delayed delivery', () => {
    const query = { ...replyQuery, cliId: 'claude-code' as const, sessionId: 'late-example' };
    const prompt = JSON.stringify({ type: 'user', timestamp: 500, message: { role: 'user', content: 'demo' } });
    const provisional = JSON.stringify({ type: 'assistant', message: {
      id: 'pending', model: 'demo-a', stop_reason: null, usage: { input_tokens: 1200 },
    } });
    setupJsonl([prompt, provisional].join('\n'));
    expect(getSessionUsageSnapshot(query).replyCost).toBeUndefined();
    setupJsonl([prompt, provisional, prompt, assistantLine({ model: 'demo-a', output: 200 })].join('\n'));
    const next = getSessionUsageSnapshot(query).replyCost;
    expect(next?.amount).toBeGreaterThan(0);
    expect(next?.sessionAmount).toBeUndefined();
    setupJsonl([prompt, assistantLine({ model: 'demo-a', output: 200 })].join('\n'));
    expect(getSessionUsageSnapshot({ ...query, replyQuote: { ...query.replyQuote, completedAtMs: 300 } }).replyCost).toBeUndefined();
    expect(getSessionUsageSnapshot(query).replyCost?.output).toBe(200);
  });

  it('keeps token counts but never partially prices a mixed unpriced turn', () => {
    setupJsonl([
      JSON.stringify({ type: 'user', timestamp: 100, message: { role: 'user', content: 'hello' } }),
      assistantLine({ model: 'demo-a', input: 200 }), assistantLine({ model: 'unknown-demo', output: 50 }),
    ].join('\n'));
    const quote = getSessionUsageSnapshot({ ...replyQuery, cliId: 'claude-code' }).replyCost;
    expect(quote).toMatchObject({ input: 200, output: 50 });
    expect(quote).not.toHaveProperty('amount');
    expect(quote).not.toHaveProperty('sessionAmount');
  });

  it('aggregates Pi by model, excluding repeated message IDs and using the selected currency', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/tmp/pi-example.jsonl');
    const row = (id: string, model: string) => JSON.stringify({
      type: 'message', message: { id, model, role: 'assistant', usage: { input: 100, output: 30, cacheRead: 20 } },
    });
    setupJsonl([row('prior', 'demo-b'), JSON.stringify({ type: 'message', message: { role: 'user', timestamp: 110 } }),
      row('a', 'demo-a'), row('a', 'demo-a'), row('b', 'demo-b')].join('\n'));
    const quote = getSessionUsageSnapshot({ ...replyQuery, cliId: 'pi', cliSessionId: 'pi-example',
      replyQuote: { startedAtMs: 100, settings: { ...replyQuery.replyQuote.settings, currency: 'cny' } } }).replyCost;
    expect(quote).toMatchObject({ input: 240, output: 60, cacheRead: 40, currency: 'cny' });
    expect(quote?.amount).toBeCloseTo(1120 * 8 / 1e6, 9);
    expect(quote?.sessionAmount).toBeCloseTo(1900 * 8 / 1e6, 9);
  });

  it('subtracts a known Codex baseline and omits the quote after a counter reset', () => {
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/tmp/demo-rollout.jsonl');
    const sample = (n: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 10 * n, output_tokens: n, cached_input_tokens: 4 * n },
    } } });
    const rows = [JSON.stringify({ type: 'turn_context', payload: { model: 'demo-a' } }), sample(100),
      JSON.stringify({ type: 'event_msg', timestamp: 120, payload: { type: 'user_message' } }), sample(120), sample(130)];
    const query = { ...replyQuery, cliId: 'codex' as const, cliSessionId: 'demo-rollout' };
    setupJsonl(rows.join('\n'));
    const quote = getSessionUsageSnapshot(query).replyCost;
    expect(quote).toMatchObject({ input: 300, output: 30, cacheRead: 120 });
    expect(quote?.amount).toBeCloseTo(600 / 1e6, 9);
    setupJsonl([...rows, sample(2), sample(140)].join('\n'));
    expect(getSessionUsageSnapshot(query).replyCost).toBeUndefined();
  });

  it('reports dashboard token in/out from native Claude usage, including cache input tokens', () => {
    setupJsonl([
      assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5, model: 'claude-sonnet-4-20250514' }),
      assistantLine({ input: 200, output: 80, cacheRead: 20, cacheCreate: 7 }),
    ].join('\n'));

    expect(getSessionTokenUsage({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
    })).toEqual({
      in: 342,
      out: 130,
      inputTokens: 300,
      outputTokens: 130,
      cacheReadTokens: 30,
      cacheCreateTokens: 12,
      turns: 2,
      model: 'claude-sonnet-4-20250514',
    });
  });

  it('reports Claude latest prompt-side context without inventing a window', () => {
    setupJsonl([
      assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5 }),
      assistantLine({ input: 200, output: 80, cacheRead: 20, cacheCreate: 7 }),
    ].join('\n'));

    expect(getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 227 },
      tokens: { in: 342, out: 130 },
    });
  });

  it('keeps the last valid Claude context across an all-zero synthetic record', () => {
    setupJsonl([
      assistantLine({ input: 200, output: 80, cacheRead: 20, cacheCreate: 7 }),
      assistantLine({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }),
    ].join('\n'));

    expect(getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    }).context).toEqual({ usedTokens: 227 });
  });

  it('flags contextCompactResetPending when the latest compact_boundary postdates the last context usage', () => {
    // The post-/compact window: the pre-compact turn's 265,921 is still the
    // last native context measurement, and the compact_boundary marker is the
    // later line. The statusline all-zero frame in this window keeps the same
    // session identity, so aggregation needs this order signal to suppress the
    // stale fallback instead of restoring 265,921.
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      timestamp: '2026-12-01T07:56:29.867Z',
      compactMetadata: { trigger: 'manual' },
    });
    setupJsonl([
      assistantLine({ input: 1_000, output: 123, cacheRead: 264_921 }),
      compactBoundary,
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    });
    // The fold intentionally preserves the last measurement across the marker.
    expect(snap.context).toEqual({ usedTokens: 265_921 });
    expect(snap.contextCompactResetPending).toBe(true);
  });

  it('clears contextCompactResetPending once a post-compact context usage is folded', () => {
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      timestamp: '2026-12-01T07:56:29.867Z',
      compactMetadata: { trigger: 'auto' },
    });
    setupJsonl([
      assistantLine({ input: 1_000, output: 123, cacheRead: 264_921 }),
      compactBoundary,
      assistantLine({ input: 500, output: 40, cacheRead: 46_606 }),
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    });
    expect(snap.context).toEqual({ usedTokens: 47_106 });
    expect(snap.contextCompactResetPending).toBe(false);
  });

  it('leaves contextCompactResetPending false for a transcript without compact boundaries', () => {
    setupJsonl([
      assistantLine({ input: 100, output: 50, cacheRead: 20, cacheCreate: 5 }),
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    });
    expect(snap.contextCompactResetPending).toBe(false);
  });

  it('reports the latest user turn delta (turnTokens) separate from the cumulative total', () => {
    // Turn 1: user + 1 assistant step. Turn 2: user + 2 assistant steps (a
    // tool_use step then the final answer). turnTokens is turn 2's own delta
    // (prompt-side input + cache_create + output, cache_read excluded); tokens
    // is the whole-session cumulative.
    const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } });
    setupJsonl([
      userLine,
      assistantLine({ input: 100, output: 40, cacheRead: 1_000, cacheCreate: 10 }),
      userLine,
      assistantLine({ input: 50, output: 30, cacheRead: 2_000, cacheCreate: 5 }),
      assistantLine({ input: 20, output: 60, cacheRead: 2_100, cacheCreate: 0 }),
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    });
    // Turn 2 delta: in = (50+5) + (20+0) = 75; out = 30 + 60 = 90.
    expect(snap.turnTokens).toEqual({ in: 75, out: 90 });
    // Cumulative in = all input+cacheRead+cacheCreate; out = all output = 130.
    expect(snap.tokens?.out).toBe(130);
    expect(snap.tokens?.in).toBe(100 + 1_000 + 10 + 50 + 2_000 + 5 + 20 + 2_100 + 0);
  });

  it('does not reset the turn delta on a tool_result user line (mid-turn continuation)', () => {
    const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } });
    const toolResultLine = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    });
    setupJsonl([
      userLine,
      assistantLine({ input: 40, output: 20, cacheCreate: 0 }),
      toolResultLine, // must NOT reset the turn accumulator
      assistantLine({ input: 15, output: 25, cacheCreate: 0 }),
    ].join('\n'));

    // Both assistant steps belong to the same user turn → delta spans both.
    expect(getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    }).turnTokens).toEqual({ in: 55, out: 45 });
  });

  it('does not reset the turn delta on meta / compact-summary / slash-wrapper / empty user lines', () => {
    // These are Claude Code's internal machinery, NOT a new human prompt. They
    // must not zero the per-turn delta (that would make "本轮" undercount after
    // /clear, auto-compaction, a slash command, or a sidechain spawn). This
    // reuses the same isMeaningfulUserEvent predicate the bridge turn queue uses.
    const realPrompt = JSON.stringify({ type: 'user', message: { role: 'user', content: 'do it' } });
    const metaLine = JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } });
    const compactLine = JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary' } });
    const sidechainLine = JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'sub-agent' } });
    const slashLine = JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } });
    const emptyLine = JSON.stringify({ type: 'user', message: { role: 'user', content: '' } });
    setupJsonl([
      realPrompt,
      assistantLine({ input: 30, output: 10, cacheCreate: 0 }),
      metaLine, compactLine, sidechainLine, slashLine, emptyLine, // none reset
      assistantLine({ input: 20, output: 40, cacheCreate: 0 }),
    ].join('\n'));

    // Delta spans BOTH assistant steps (in = 30+20 = 50, out = 10+40 = 50).
    expect(getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    }).turnTokens).toEqual({ in: 50, out: 50 });
  });

  it('resets the turn delta on a type-ahead queued_command attachment (real new prompt)', () => {
    // Type-ahead submissions land as `type:'attachment'` queued_command lines,
    // not `type:'user'`. They ARE genuine turn starts and must reset the delta.
    const firstPrompt = JSON.stringify({ type: 'user', message: { role: 'user', content: 'first' } });
    const queued = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'second prompt' } });
    setupJsonl([
      firstPrompt,
      assistantLine({ input: 999, output: 888, cacheCreate: 0 }), // turn 1 — must be excluded
      queued, // ← new turn boundary
      assistantLine({ input: 12, output: 34, cacheCreate: 0 }),
    ].join('\n'));

    // Only turn 2's assistant step counts.
    expect(getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    }).turnTokens).toEqual({ in: 12, out: 34 });
  });

  it('returns null when an Agent CLI has no native token usage available', () => {
    vi.mocked(existsSync).mockReturnValue(false);

    expect(getSessionTokenUsage({
      cliId: 'opencode',
      sessionId: 's1',
      cwd: '/tmp',
    })).toBeNull();
  });

  it('resolves relay usage under the adapter\'s package-local .claude-runtime (not ~/.claude-runtime)', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    setupJsonl(assistantLine({ input: 100, output: 50, model: 'ark/relay-code' }));

    const usage = getSessionTokenUsage({ cliId: 'relay', sessionId: 's1', cwd: '/tmp' });

    expect(usage).toMatchObject({ inputTokens: 100, outputTokens: 50, turns: 1 });
    // The jsonl path must sit under the adapter-derived package root, never the
    // old ~/.claude-runtime fallback that the daemon's unset env produced.
    const readPaths = vi.mocked(readFileSync).mock.calls.map((c) => String(c[0]));
    expect(readPaths.some((p) => p.startsWith(`${FORK_DATA_DIR}/projects/`))).toBe(true);
    expect(readPaths.every((p) => !p.startsWith('/home/testuser/.claude-runtime/'))).toBe(true);
  });

  it('ignores the daemon CLAUDE_CONFIG_DIR for seed/relay, matching the worker (adapter-forced dataDir)', () => {
    // worker.ts spawns seed/relay with spawnEnv={CLAUDE_CONFIG_DIR: <adapter dataDir>},
    // overriding any inherited env — so the transcript is ALWAYS under the package
    // .claude-runtime. The calculator must read that same root, not the daemon's env,
    // else usage reads diverge from where the CLI actually wrote.
    process.env.CLAUDE_CONFIG_DIR = '/explicit/config-dir';
    setupJsonl(assistantLine({ input: 10, output: 5 }));
    try {
      getSessionTokenUsage({ cliId: 'seed', sessionId: 's1', cwd: '/tmp', fresh: true });
      const readPaths = vi.mocked(readFileSync).mock.calls.map((c) => String(c[0]));
      expect(readPaths.some((p) => p.startsWith(`${FORK_DATA_DIR}/projects/`))).toBe(true);
      expect(readPaths.every((p) => !p.startsWith('/explicit/config-dir/'))).toBe(true);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });

  it('reads genius usage through the Claude dialect under its adapter data dir', () => {
    setupJsonl(assistantLine({ input: 100, output: 50 }));
    const usage = getSessionTokenUsage({ cliId: 'genius', sessionId: 's1', cwd: '/tmp', fresh: true });
    expect(usage).toMatchObject({ inputTokens: 100, outputTokens: 50, turns: 1 });
  });

  it('reports Codex token_count totals without double-counting cached input', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl([
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 40,
              output_tokens: 20,
            },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 150,
              cached_input_tokens: 60,
              output_tokens: 30,
            },
          },
        },
      }),
    ].join('\n'));

    expect(getSessionTokenUsage({
      cliId: 'codex',
      sessionId: 'botmux-sid',
    })).toEqual({
      in: 150,
      out: 30,
      inputTokens: 90,
      outputTokens: 30,
      cacheReadTokens: 60,
      cacheCreateTokens: 0,
      turns: 0,
      model: '',
      modelAttributionIncomplete: true,
    });
    expect(findCodexSessionIdByBotmuxSessionId).toHaveBeenCalledWith(
      'botmux-sid',
      { codexHome: expect.any(String) },
    );
    expect(findCodexRolloutBySessionId).toHaveBeenCalledWith(
      'codex-sid',
      { codexHome: expect.any(String) },
    );
  });

  it('keeps Codex latest context usage separate from cumulative Session tokens', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl([
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 3_579_709, cached_input_tokens: 3_404_544, output_tokens: 22_920 },
            last_token_usage: {
              input_tokens: 159_508,
              cached_input_tokens: 158_464,
              output_tokens: 308,
              reasoning_output_tokens: 148,
              total_tokens: 159_816,
            },
            model_context_window: 258_400,
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 3_739_570, cached_input_tokens: 3_563_008, output_tokens: 23_299 },
            last_token_usage: {
              input_tokens: 159_861,
              cached_input_tokens: 158_464,
              output_tokens: 379,
              reasoning_output_tokens: 100,
              total_tokens: 160_240,
            },
            model_context_window: 258_400,
          },
        },
      }),
    ].join('\n'));

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      fresh: true,
    })).toEqual({
      context: { usedTokens: 160_240, windowTokens: 258_400, percentUsed: 62 },
      tokens: {
        in: 3_739_570,
        out: 23_299,
        inputTokens: 176_562,
        outputTokens: 23_299,
        cacheReadTokens: 3_563_008,
        cacheCreateTokens: 0,
        turns: 0,
        model: '',
        modelAttributionIncomplete: true,
      },
      // Codex folds to a cumulative-only snapshot; no per-turn tracking.
      turnTokens: null,
    });
  });

  it('reports Codex context when token_count omits cumulative totals', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 49_978,
            cached_input_tokens: 49_536,
            output_tokens: 274,
            reasoning_output_tokens: 38,
            total_tokens: 50_252,
          },
          model_context_window: 258_400,
        },
      },
    }));

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      fresh: true,
    })).toEqual({
      context: { usedTokens: 50_252, windowTokens: 258_400, percentUsed: 19 },
      tokens: null,
      turnTokens: null,
    });
  });

  it('keeps the last valid Codex context when a later cumulative snapshot omits last usage', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl([
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 100, output_tokens: 10 },
            last_token_usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 },
            model_context_window: 1_000,
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 120, output_tokens: 12 },
          },
        },
      }),
    ].join('\n'));

    expect(getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      fresh: true,
    })).toMatchObject({
      context: { usedTokens: 90, windowTokens: 1_000, percentUsed: 9 },
      tokens: { in: 120, out: 12 },
    });
  });

  it('requires trusted native cliSessionId for Antigravity and refuses workspace fallback', () => {
    expect(getSessionUsageSnapshot({
      cliId: 'antigravity',
      sessionId: 'botmux-sid',
      cwd: '/workspace/unrelated',
      fresh: true,
    })).toEqual({
      context: null,
      tokens: null,
      turnTokens: null,
    });
  });

  it('maps Botmux session ids to TraeX native session ids for usage lookup', () => {
    vi.mocked(findTraexSessionIdByBotmuxSessionId).mockReturnValue('mapped-traex-sid');
    vi.mocked(findTraexRolloutBySessionId).mockReturnValue('/home/testuser/.trae/cli/sessions/2026/06/30/rollout-mapped-traex-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 55, output_tokens: 6 },
        },
      },
    }));

    expect(getSessionTokenUsage({
      cliId: 'traex',
      sessionId: 'botmux-sid',
    })).toMatchObject({
      in: 55,
      out: 6,
    });
    expect(findTraexSessionIdByBotmuxSessionId).toHaveBeenCalledWith('botmux-sid');
    expect(findTraexRolloutBySessionId).toHaveBeenCalledWith('mapped-traex-sid', undefined);
  });

  it('reports TraeX rollouts via the codex fold, capturing the turn_context model', () => {
    vi.mocked(findTraexRolloutBySessionId).mockReturnValue('/home/testuser/.trae/cli/sessions/2026/06/30/rollout-traex-sid.jsonl');
    // Real TRAE rollout shapes: codex-format turn_context carries the model;
    // token_count carries cumulative totals. Under the old 'generic' fold the
    // model was never read and records shipped with model "".
    setupJsonl([
      JSON.stringify({
        type: 'turn_context',
        payload: { turn_id: 't-1', model: 'openrouter-1', model_provider: 'trae' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 52634,
              cached_input_tokens: 12000,
              output_tokens: 307,
            },
          },
        },
      }),
    ].join('\n'));

    expect(getSessionTokenUsage({
      cliId: 'traex',
      sessionId: 'botmux-sid',
      cliSessionId: 'traex-sid',
    })).toEqual({
      in: 52634,
      out: 307,
      inputTokens: 40634,
      outputTokens: 307,
      cacheReadTokens: 12000,
      cacheCreateTokens: 0,
      turns: 0,
      model: 'openrouter-1',
    });
    expect(findTraexRolloutBySessionId).toHaveBeenCalledWith('traex-sid', undefined);
  });

  it('clamps Codex cache buckets to raw input before deriving uncached input', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 50,
            cached_input_tokens: 45,
            cache_creation_input_tokens: 20,
            output_tokens: 7,
          },
        },
      },
    }));

    const usage = getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' });
    expect(usage).toMatchObject({
      in: 50,
      inputTokens: 0,
      cacheReadTokens: 45,
      cacheCreateTokens: 5,
    });
    expect(usage!.inputTokens + usage!.cacheReadTokens + usage!.cacheCreateTokens).toBe(usage!.in);
  });

  it('reports Pi transcript usage in uncached and cache buckets', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-20250514',
        usage: {
          input: 100,
          output: 20,
          cacheRead: 30,
          cacheWrite: 10,
          totalTokens: 160,
        },
      },
    }));

    expect(getSessionTokenUsage({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    })).toEqual({
      in: 140,
      out: 20,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheCreateTokens: 10,
      turns: 1,
      model: 'claude-sonnet-4-20250514',
    });
    expect(findPiTranscriptBySessionId).toHaveBeenCalledWith('pi-sid', '/tmp', undefined, undefined, 'botmux-sid');
  });

  it('reports Pi context usage without window when models.json is unavailable', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-1',
        role: 'assistant',
        model: 'deepseek-v4-flash',
        usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10 },
      },
    }));

    const snapshot = getSessionUsageSnapshot({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    });
    // input 100 + output 20 + cacheRead 30 + cacheWrite 10 = 160 (includes output)
    expect(snapshot.context).toEqual({ usedTokens: 160 });
  });

  it('reports Pi context usage with window and percent from models.json', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    const transcript = JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-1',
        role: 'assistant',
        model: 'deepseek-v4-flash',
        usage: { input: 400, output: 20, cacheRead: 100, cacheWrite: 0 },
      },
    });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      return String(path).endsWith('models.json')
        ? JSON.stringify({
            providers: {
              'team-gateway': {
                models: [{ id: 'deepseek-v4-flash', contextWindow: 1000 }],
              },
            },
          })
        : transcript;
    });

    const snapshot = getSessionUsageSnapshot({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    });
    // input 400 + output 20 + cacheRead 100 = 520 used tokens over a 1000 window → 52%
    expect(snapshot.context).toEqual({ usedTokens: 520, windowTokens: 1000, percentUsed: 52 });
  });

  it('resolves Pi models.json window for provider/variant model id shapes', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    const transcript = JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-1',
        role: 'assistant',
        model: 'team-gateway/deepseek-v4-flash:max',
        usage: { input: 250, output: 20, cacheRead: 0, cacheWrite: 0 },
      },
    });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      return String(path).endsWith('models.json')
        ? JSON.stringify({
            providers: {
              'team-gateway': {
                models: [{ id: 'deepseek-v4-flash', contextWindow: 1000 }],
              },
            },
          })
        : transcript;
    });

    const snapshot = getSessionUsageSnapshot({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    });
    // input 250 + output 20 = 270 over a 1000 window → 27%
    expect(snapshot.context).toEqual({ usedTokens: 270, windowTokens: 1000, percentUsed: 27 });
  });

  it('prefers usage.totalTokens for Pi native context accounting', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    // Mirrors a real Pi 0.84 transcript tail: totalTokens is the authoritative
    // context value; the four-part sum must only be a fallback.
    setupJsonl(JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-tt',
        role: 'assistant',
        model: 'deepseek-v4-flash',
        usage: { input: 11684, output: 33, cacheRead: 0, cacheWrite: 0, totalTokens: 11717 },
      },
    }));

    const snapshot = getSessionUsageSnapshot({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    });
    expect(snapshot.context).toEqual({ usedTokens: 11717 });
  });

  it('resolves Pi context window by transcript provider when bare model id collides', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    const transcript = JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-collide',
        role: 'assistant',
        provider: 'team-gateway',
        model: 'shared-model',
        usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      return String(path).endsWith('models.json')
        ? JSON.stringify({
            providers: {
              'team-gateway': { models: [{ id: 'shared-model', contextWindow: 1000 }] },
              'other-provider': { models: [{ id: 'shared-model', contextWindow: 2000 }] },
            },
          })
        : transcript;
    });

    const snapshot = getSessionUsageSnapshot({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    });
    // provider-qualified hit wins: 100 over team-gateway's 1000 → 10% (not other-provider's 2000)
    expect(snapshot.context).toEqual({ usedTokens: 100, windowTokens: 1000, percentUsed: 10 });
  });

  it('drops ambiguous bare Pi model ids instead of silently picking a provider', () => {
    vi.mocked(findPiTranscriptBySessionId).mockReturnValue('/home/testuser/.pi/agent/sessions/--tmp/2026-08-03_pi-sid.jsonl');
    // No provider recorded in transcript + same bare id with different windows
    // under two providers → must degrade to used-tokens-only, not guess.
    const transcript = JSON.stringify({
      type: 'message',
      message: {
        id: 'pi-msg-ambiguous',
        role: 'assistant',
        model: 'shared-model',
        usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      return String(path).endsWith('models.json')
        ? JSON.stringify({
            providers: {
              'team-gateway': { models: [{ id: 'shared-model', contextWindow: 1000 }] },
              'other-provider': { models: [{ id: 'shared-model', contextWindow: 2000 }] },
            },
          })
        : transcript;
    });

    const snapshot = getSessionUsageSnapshot({
      cliId: 'pi',
      sessionId: 'botmux-sid',
      cliSessionId: 'pi-sid',
      cwd: '/tmp',
    });
    expect(snapshot.context).toEqual({ usedTokens: 100 });
  });

  it('reports CoCo nested response_meta usage without counting agent_end duplicates', () => {
    setupJsonl([
      JSON.stringify({
        message: {
          message: {
            role: 'assistant',
            response_meta: {
              finish_reason: 'tool_calls',
              usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            },
            extra: { _source_model: 'openrouter-2o' },
          },
        },
      }),
      JSON.stringify({
        agent_end: {
          output: {
            response_meta: {
              usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            },
          },
        },
      }),
      JSON.stringify({
        message: {
          message: {
            role: 'assistant',
            response_meta: {
              finish_reason: 'stop',
              usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
            },
            extra: { _source_model: 'openrouter-2o' },
          },
        },
      }),
    ].join('\n'));

    expect(getSessionTokenUsage({
      cliId: 'coco',
      sessionId: 'coco-sid',
    })).toEqual({
      in: 300,
      out: 40,
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      turns: 2,
      model: 'openrouter-2o',
    });
  });

  it('partitions Aiden raw input into bounded uncached/cache buckets while preserving dashboard in', () => {
    vi.mocked(findAidenLatestCheckpointBySessionId).mockReturnValue('/home/testuser/.aiden/checkpoints/ws/aiden-sid/latest-checkpoint.json');
    setupJsonl(JSON.stringify({
      checkpoint: {
        channel_values: {
          messages: [
            {
              type: 'human',
              content: 'hello',
            },
            {
              type: 'ai',
              response_metadata: { model_name: 'aiden-model' },
              usage_metadata: {
                input_tokens: 100,
                output_tokens: 20,
                total_tokens: 120,
                input_token_details: { cache_read: 40, cache_creation: 70 },
              },
            },
            {
              type: 'ai',
              usage_metadata: {
                input_tokens: 150,
                output_tokens: 30,
                total_tokens: 180,
                input_token_details: { cache_read: 60, cache_creation: 20 },
              },
            },
          ],
        },
      },
    }));

    expect(getSessionTokenUsage({
      cliId: 'aiden',
      sessionId: 'aiden-sid',
    })).toEqual({
      in: 250,
      out: 50,
      inputTokens: 70,
      outputTokens: 50,
      cacheReadTokens: 100,
      cacheCreateTokens: 80,
      turns: 2,
      model: 'aiden-model',
    });
    expect(findAidenLatestCheckpointBySessionId).toHaveBeenCalledWith('aiden-sid', undefined, undefined);
  });

  it('Aiden skips human/tool messages even when they carry usage metadata', () => {
    vi.mocked(findAidenLatestCheckpointBySessionId).mockReturnValue('/home/testuser/.aiden/checkpoints/ws/aiden-sid/checkpoint.json');
    setupJsonl(JSON.stringify({
      checkpoint: {
        channel_values: {
          messages: [
            { type: 'human', content: 'hi', usage_metadata: { input_tokens: 999, output_tokens: 999 } },
            { type: 'tool', content: 'result', usage_metadata: { input_tokens: 888, output_tokens: 888 } },
            { type: 'ai', usage_metadata: { input_tokens: 100, output_tokens: 20 } },
          ],
        },
      },
    }));

    expect(getSessionTokenUsage({ cliId: 'aiden', sessionId: 'aiden-sid' })).toEqual({
      in: 100,
      out: 20,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      turns: 1,
      model: '',
    });
  });

  it('falls back to locating Aiden checkpoint by botmux session id', () => {
    vi.mocked(findAidenLatestCheckpointByBotmuxSessionId).mockReturnValue('/home/testuser/.aiden/checkpoints/ws/native-sid/checkpoint.json');
    setupJsonl(JSON.stringify({
      checkpoint: {
        channel_values: {
          messages: [
            { type: 'ai', usage_metadata: { input_tokens: 10, output_tokens: 5 } },
          ],
        },
      },
    }));

    expect(getSessionTokenUsage({
      cliId: 'aiden',
      sessionId: 'botmux-sid',
      cwd: '/workspace/current',
    })?.in).toBe(10);
    expect(findAidenLatestCheckpointBySessionId).toHaveBeenCalledWith('botmux-sid', undefined, '/workspace/current');
    expect(findAidenLatestCheckpointByBotmuxSessionId).toHaveBeenCalledWith('botmux-sid', undefined, '/workspace/current');
  });

  it('Codex only counts token_count snapshots and picks up the rollout model', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl([
      // Should provide model: turn_context carries the active model.
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }),
      // Should NOT count: a stray assistant-message-shaped line in the rollout.
      JSON.stringify({ type: 'response_item', message: { usage: { input_tokens: 999, output_tokens: 999 } } }),
      // Should count (latest snapshot wins): cumulative token_count events.
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 150, cached_input_tokens: 60, output_tokens: 30 } } },
      }),
    ].join('\n'));

    expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' })).toEqual({
      in: 150,
      out: 30,
      inputTokens: 90,
      outputTokens: 30,
      cacheReadTokens: 60,
      cacheCreateTokens: 0,
      turns: 0,
      model: 'gpt-5.3-codex',
    });
  });

  it('CoCo only counts assistant response_meta usage, not stray usage-shaped lines', () => {
    setupJsonl([
      // Should count: assistant message with response_meta.usage.
      JSON.stringify({
        message: {
          message: {
            role: 'assistant',
            response_meta: { usage: { prompt_tokens: 100, completion_tokens: 10 } },
            extra: { _source_model: 'openrouter-2o' },
          },
        },
      }),
      // Should NOT count: telemetry-style event with payload.usage.
      JSON.stringify({ payload: { usage: { prompt_tokens: 999, completion_tokens: 999 } } }),
      // Should NOT count: top-level usage on a non-message event.
      JSON.stringify({ usage: { prompt_tokens: 888, completion_tokens: 888 } }),
      // Should NOT count: tool-role message carrying usage.
      JSON.stringify({
        message: {
          message: {
            role: 'tool',
            response_meta: { usage: { prompt_tokens: 777, completion_tokens: 777 } },
          },
        },
      }),
    ].join('\n'));

    expect(getSessionTokenUsage({ cliId: 'coco', sessionId: 'coco-sid' })).toEqual({
      in: 100,
      out: 10,
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      turns: 1,
      model: 'openrouter-2o',
    });
  });

  it('Claude token aggregation shares the message.id dedup with getSessionTokenUsage', () => {
    const block = (id: string, input: number, output: number) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: input, output_tokens: output },
        },
      });
    setupJsonl([block('msg_a', 100, 50), block('msg_a', 100, 50), block('msg_b', 200, 80)].join('\n'));

    expect(readClaudeCostFields('s1', '/tmp')).toEqual({
      inputTokens: 300,
      outputTokens: 130,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      turns: 2,
      model: 'claude-sonnet-4-20250514',
    });
  });

  it('caches codex rollout path resolution across calls', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1, output_tokens: 1 } } },
    }));

    getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' });
    getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' });

    expect(findCodexSessionIdByBotmuxSessionId).toHaveBeenCalledTimes(1);
    expect(findCodexRolloutBySessionId).toHaveBeenCalledTimes(1);
  });

  it('does not scan Codex history when cliSessionId is already authoritative', () => {
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(
      '/home/testuser/.codex/sessions/rollout-codex-explicit.jsonl',
    );
    setupJsonl(JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 1, output_tokens: 1 } },
      },
    }));

    getSessionTokenUsage({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      cliSessionId: 'codex-explicit',
    });

    expect(findCodexSessionIdByBotmuxSessionId).not.toHaveBeenCalled();
  });

  it('retries a missed codex path lookup only after the retry window', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue(undefined);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(undefined);
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(1_000_000);
      expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' })).toBeNull();
      expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' })).toBeNull();
      expect(findCodexRolloutBySessionId).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_000_000 + 31_000);
      expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' })).toBeNull();
      expect(findCodexRolloutBySessionId).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fresh lookups bypass a cached codex path miss', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue(undefined);
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue(undefined);
    expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' })).toBeNull(); // miss now cached

    // The rollout appears moments later (transcripts are created lazily).
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl(JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 42, output_tokens: 7 } } },
    }));

    // The dashboard path keeps the negative cache…
    expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid' })).toBeNull();
    // …but a fresh (ledger) read must see the newly created transcript.
    expect(getSessionTokenUsage({ cliId: 'codex', sessionId: 'botmux-sid', fresh: true })).toMatchObject({
      in: 42,
      out: 7,
    });
  });

  it('caches the aiden checkpoint lookup briefly', () => {
    vi.mocked(findAidenLatestCheckpointBySessionId).mockReturnValue('/home/testuser/.aiden/checkpoints/ws/aiden-sid/checkpoint.json');
    setupJsonl(JSON.stringify({
      checkpoint: { channel_values: { messages: [{ type: 'ai', usage_metadata: { input_tokens: 1, output_tokens: 1 } }] } },
    }));

    getSessionTokenUsage({ cliId: 'aiden', sessionId: 'aiden-sid' });
    getSessionTokenUsage({ cliId: 'aiden', sessionId: 'aiden-sid' });

    expect(findAidenLatestCheckpointBySessionId).toHaveBeenCalledTimes(1);
  });

  it('fresh aiden lookups bypass the positive hit TTL (checkpoints move per turn)', () => {
    vi.mocked(findAidenLatestCheckpointBySessionId).mockReturnValue('/home/testuser/.aiden/checkpoints/ws/aiden-sid/cp-1.json');
    setupJsonl(JSON.stringify({
      checkpoint: { channel_values: { messages: [{ type: 'ai', usage_metadata: { input_tokens: 1, output_tokens: 1 } }] } },
    }));

    getSessionTokenUsage({ cliId: 'aiden', sessionId: 'aiden-sid' });
    expect(findAidenLatestCheckpointBySessionId).toHaveBeenCalledTimes(1);

    // Ledger (fresh) reads must re-resolve: latest.json points at a NEW
    // checkpoint file every turn, and a 15s-stale path misses the last turn.
    getSessionTokenUsage({ cliId: 'aiden', sessionId: 'aiden-sid', fresh: true });
    expect(findAidenLatestCheckpointBySessionId).toHaveBeenCalledTimes(2);

    // The dashboard (non-fresh) path keeps the TTL cache.
    getSessionTokenUsage({ cliId: 'aiden', sessionId: 'aiden-sid' });
    expect(findAidenLatestCheckpointBySessionId).toHaveBeenCalledTimes(2);
  });

  it('counts a multi-block Claude turn (same message.id) once', () => {
    const block = (id: string, input: number, output: number, cacheRead = 0, cacheCreate = 0) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model: 'claude-sonnet-4-20250514',
          usage: {
            input_tokens: input,
            output_tokens: output,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheCreate,
          },
        },
      });
    // A text block and a tool_use block of the same turn are written as two
    // JSONL lines sharing one message.id and one usage snapshot — count once.
    setupJsonl([
      block('msg_a', 100, 50, 10, 5),
      block('msg_a', 100, 50, 10, 5),
      block('msg_b', 200, 80),
    ].join('\n'));

    expect(getSessionTokenUsage({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
    })).toEqual({
      in: 315,
      out: 130,
      inputTokens: 300,
      outputTokens: 130,
      cacheReadTokens: 10,
      cacheCreateTokens: 5,
      turns: 2,
      model: 'claude-sonnet-4-20250514',
    });
  });

  it('ignores leading zero-usage <synthetic> placeholder when attributing a single real Claude model', () => {
    const lineWithId = (id: string, model: string, input: number, output: number, cacheRead = 0, cacheCreate = 0) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model,
          usage: {
            input_tokens: input,
            output_tokens: output,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheCreate,
          },
        },
      });
    setupJsonl([
      lineWithId('msg_syn_0', '<synthetic>', 0, 0, 0, 0),
      lineWithId('msg_real_1', 'claude-sonnet-4-20250514', 100, 50, 10, 5),
    ].join('\n'));

    expect(readClaudeCostFields('s-syn-single', '/tmp')).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheCreateTokens: 5,
      model: 'claude-sonnet-4-20250514',
      turns: 2,
    });

    const usage = getSessionTokenUsage({
      cliId: 'claude-code',
      sessionId: 's-syn-single',
      cwd: '/tmp',
      fresh: true,
    });
    expect(usage).toEqual({
      in: 115,
      out: 50,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheCreateTokens: 5,
      model: 'claude-sonnet-4-20250514',
      turns: 2,
    });
    expect(usage).not.toHaveProperty('models');
    expect(usage?.modelAttributionIncomplete).toBeUndefined();

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's-syn-single',
      cwd: '/tmp',
      fresh: true,
      pricing: { usdCny: DEFAULT_USD_CNY },
    });
    expect(snap.tokens?.model).toBe('claude-sonnet-4-20250514');
    // (100*3 + 50*15 + 10*0.3 + 5*3.75) / 1e6 * 7.2 = 0.0077166
    expect(snap.costCny).toBeCloseTo(0.0077166, 7);
  });

  it('ignores a leading zero-usage non-synthetic model when attributing the first real usage', () => {
    setupJsonl([
      assistantLine({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-haiku-4' }),
      assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5, model: 'claude-sonnet-4-20250514' }),
    ].join('\n'));

    const usage = getSessionTokenUsage({
      cliId: 'claude-code',
      sessionId: 's-zero-haiku',
      cwd: '/tmp',
      fresh: true,
    });
    expect(usage?.model).toBe('claude-sonnet-4-20250514');
    expect(usage?.modelAttributionIncomplete).toBeUndefined();

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's-zero-haiku',
      cwd: '/tmp',
      fresh: true,
      pricing: { usdCny: DEFAULT_USD_CNY },
    });
    // Must price at claude-sonnet-4 rates ($3/$15/$0.3/$3.75), not claude-haiku-4 ($1/$5/$0.1/$1.25).
    expect(snap.costCny).toBeCloseTo(0.0077166, 7);
  });

  it('excludes leading zero-usage <synthetic> from multi-model breakdowns', () => {
    setupJsonl([
      assistantLine({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: '<synthetic>' }),
      assistantLine({ input: 100, output: 20, model: 'claude-sonnet-4-5' }),
      assistantLine({ input: 200, output: 40, model: 'claude-opus-4-1' }),
    ].join('\n'));

    const usage = getSessionTokenUsage({
      cliId: 'claude-code',
      sessionId: 's-syn-multi',
      cwd: '/tmp',
      fresh: true,
    });
    expect(usage?.model).toBe('claude-sonnet-4-5');
    expect(usage?.modelAttributionIncomplete).toBeUndefined();
    expect(usage?.models).toEqual([
      { model: 'claude-opus-4-1', inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, cacheCreateTokens: 0 },
      { model: 'claude-sonnet-4-5', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 },
    ]);
  });

  it('fails closed without locking <synthetic> when a <synthetic> entry carries positive usage', () => {
    setupJsonl([
      assistantLine({ input: 120, output: 30, model: '<synthetic>' }),
    ].join('\n'));

    const alone = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's-syn-pos-alone',
      cwd: '/tmp',
      fresh: true,
      pricing: { usdCny: DEFAULT_USD_CNY },
    });
    expect(alone.tokens).toMatchObject({
      inputTokens: 120,
      outputTokens: 30,
      model: '',
      modelAttributionIncomplete: true,
    });
    expect(alone.costCny).toBeUndefined();

    __resetSessionUsageCachesForTest();
    setupJsonl([
      assistantLine({ input: 50, output: 10, model: '<synthetic>' }),
      assistantLine({ input: 100, output: 20, model: 'claude-sonnet-4-20250514' }),
    ].join('\n'));

    const mixedSingle = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's-syn-pos-mixed',
      cwd: '/tmp',
      fresh: true,
      pricing: { usdCny: DEFAULT_USD_CNY },
    });
    expect(mixedSingle.tokens).toMatchObject({
      inputTokens: 150,
      outputTokens: 30,
      model: 'claude-sonnet-4-20250514',
      modelAttributionIncomplete: true,
    });
    expect(mixedSingle.tokens?.models?.some(m => m.model === '<synthetic>')).toBeFalsy();
    expect(mixedSingle.costCny).toBeUndefined();

    __resetSessionUsageCachesForTest();
    setupJsonl([
      assistantLine({ input: 50, output: 10, model: '<synthetic>' }),
      assistantLine({ input: 100, output: 20, model: 'claude-sonnet-4-5' }),
      assistantLine({ input: 200, output: 40, model: 'claude-opus-4-1' }),
    ].join('\n'));

    const mixedMulti = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's-syn-pos-multi',
      cwd: '/tmp',
      fresh: true,
      pricing: { usdCny: DEFAULT_USD_CNY },
    });
    expect(mixedMulti.tokens).toMatchObject({
      inputTokens: 350,
      outputTokens: 70,
      model: 'claude-sonnet-4-5',
      modelAttributionIncomplete: true,
    });
    expect(mixedMulti.tokens?.models).toBeUndefined();
    expect(mixedMulti.costCny).toBeUndefined();
  });

  it('does not mark attribution incomplete for a zero-usage entry missing model', () => {
    setupJsonl([
      JSON.stringify({
        type: 'assistant',
        message: { usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }),
      assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5, model: 'claude-sonnet-4-20250514' }),
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's-zero-no-model',
      cwd: '/tmp',
      fresh: true,
      pricing: { usdCny: DEFAULT_USD_CNY },
    });
    expect(snap.tokens?.model).toBe('claude-sonnet-4-20250514');
    expect(snap.tokens?.modelAttributionIncomplete).toBeUndefined();
    expect(snap.costCny).toBeCloseTo(0.0077166, 7);
  });

  it('preserves message.id deduplication alongside <synthetic> entries', () => {
    const block = (id: string, model: string, input: number, output: number, cacheRead = 0, cacheCreate = 0) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model,
          usage: {
            input_tokens: input,
            output_tokens: output,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheCreate,
          },
        },
      });
    setupJsonl([
      block('msg_syn_dup', '<synthetic>', 0, 0),
      block('msg_real_dup', 'claude-sonnet-4-20250514', 100, 50, 10, 5),
      block('msg_real_dup', 'claude-sonnet-4-20250514', 100, 50, 10, 5),
      block('msg_real_2', 'claude-sonnet-4-20250514', 200, 80),
    ].join('\n'));

    expect(getSessionTokenUsage({
      cliId: 'claude-code',
      sessionId: 's-syn-dedup',
      cwd: '/tmp',
      fresh: true,
    })).toEqual({
      in: 315,
      out: 130,
      inputTokens: 300,
      outputTokens: 130,
      cacheReadTokens: 10,
      cacheCreateTokens: 5,
      turns: 3,
      model: 'claude-sonnet-4-20250514',
    });
  });

  it.each(['relay', 'seed'] as const)('skips leading zero-usage <synthetic> for shared Claude-family CLI %s', (cliId) => {
    delete process.env.CLAUDE_CONFIG_DIR;
    setupJsonl([
      assistantLine({ input: 0, output: 0, model: '<synthetic>' }),
      assistantLine({ input: 100, output: 50, model: 'ark/relay-code' }),
    ].join('\n'));

    const usage = getSessionTokenUsage({ cliId, sessionId: `s-${cliId}-syn`, cwd: '/tmp', fresh: true });
    expect(usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      model: 'ark/relay-code',
      turns: 2,
    });
    expect(usage?.modelAttributionIncomplete).toBeUndefined();
    const readPaths = vi.mocked(readFileSync).mock.calls.map((c) => String(c[0]));
    expect(readPaths.some((p) => p.startsWith(`${FORK_DATA_DIR}/projects/`))).toBe(true);
  });

  describe('same message.id placeholder → settlement groups (proxy/Gemini dialect)', () => {
    const claudeMsg = (
      id: string,
      opts: {
        stopReason?: string | null;
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheCreate?: number;
        model?: string;
        sidechain?: boolean;
        timestamp?: string;
      } = {},
    ) => JSON.stringify({
      type: 'assistant',
      ...(opts.timestamp ? { timestamp: opts.timestamp } : {}),
      ...(opts.sidechain ? { isSidechain: true } : {}),
      message: {
        id,
        model: opts.model ?? 'claude-sonnet-4-20250514',
        stop_reason: opts.stopReason === undefined ? 'end_turn' : opts.stopReason,
        usage: {
          input_tokens: opts.input ?? 0,
          output_tokens: opts.output ?? 0,
          cache_read_input_tokens: opts.cacheRead ?? 0,
          cache_creation_input_tokens: opts.cacheCreate ?? 0,
        },
      },
    });

    it('replaces the null-stop_reason placeholder with the terminal settlement totals', () => {
      setupJsonl([
        // message_start-style placeholder: full context counted as input,
        // zero output/cache reads, no terminal stop reason.
        claudeMsg('msg_proxy_1', { stopReason: null, input: 498_000, output: 0 }),
        claudeMsg('msg_proxy_1', { stopReason: null, input: 498_000, output: 0 }),
        // Final settlement line for the SAME id with the correct split.
        claudeMsg('msg_proxy_1', {
          stopReason: 'end_turn',
          input: 2_355,
          output: 12_000,
          cacheRead: 659_332,
        }),
        claudeMsg('msg_other', { input: 100, output: 50, cacheRead: 10 }),
      ].join('\n'));

      const usage = getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-proxy',
        cwd: '/tmp',
        fresh: true,
      });

      // Placeholder 498k must not remain in the totals; the settlement is the
      // only contribution of msg_proxy_1, and the other message is counted once.
      expect(usage).toEqual({
        in: 661_797,
        out: 12_050,
        inputTokens: 2_455,
        outputTokens: 12_050,
        cacheReadTokens: 659_342,
        cacheCreateTokens: 0,
        turns: 2,
        model: 'claude-sonnet-4-20250514',
      });
      expect(usage?.modelAttributionIncomplete).toBeUndefined();
      expect(usage?.models).toBeUndefined();

      const snapshot = getSessionUsageSnapshot({
        cliId: 'claude-code',
        sessionId: 's-proxy',
        cwd: '/tmp',
        fresh: true,
      });
      // The last assistant message (msg_other) owns the live context gauge.
      expect(snapshot.context?.usedTokens).toBe(110);
      // Per-turn delta uses the winning settlement row, not the placeholder.
      expect(snapshot.turnTokens).toEqual({ in: 2_455, out: 12_050 });
    });

    it('restores a ~99% cache hit denominator (card formula: cacheRead / prompt total)', () => {
      setupJsonl([
        claudeMsg('msg_hit', { stopReason: null, input: 498_000, output: 0 }),
        claudeMsg('msg_hit', {
          stopReason: 'end_turn',
          input: 2_355,
          output: 1_000,
          cacheRead: 659_332,
        }),
      ].join('\n'));

      const usage = getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-hit',
        cwd: '/tmp',
        fresh: true,
      })!;
      const promptTotal = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreateTokens;
      const pct = Math.floor((usage.cacheReadTokens * 100) / promptTotal);
      expect(promptTotal).toBe(661_687);
      expect(usage.cacheReadTokens).toBe(659_332);
      expect(pct).toBe(99);
      expect(usage.cacheReadTokens / promptTotal).toBeGreaterThan(0.99);

      const snapshot = getSessionUsageSnapshot({
        cliId: 'claude-code',
        sessionId: 's-hit',
        cwd: '/tmp',
        fresh: true,
      });
      // Context gauge is the settlement's cache-inclusive prompt size, not the
      // placeholder's inflated uncached input.
      expect(snapshot.context?.usedTokens).toBe(661_687);
    });

    it('never downgrades a terminal settlement with a later null-stop_reason row', () => {
      setupJsonl([
        claudeMsg('msg_order', {
          stopReason: 'end_turn',
          input: 2_355,
          output: 12_000,
          cacheRead: 659_332,
        }),
        // A late placeholder/re-emission must be ignored for the same id.
        claudeMsg('msg_order', { stopReason: null, input: 498_000, output: 0 }),
      ].join('\n'));

      expect(getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-order',
        cwd: '/tmp',
        fresh: true,
      })).toMatchObject({
        inputTokens: 2_355,
        outputTokens: 12_000,
        cacheReadTokens: 659_332,
        turns: 1,
      });
    });

    it('uses the later row when both rows share the same stop_reason class', () => {
      setupJsonl([
        // Same terminal class: later complete row wins wholesale.
        claudeMsg('msg_terminal', { stopReason: 'tool_use', input: 100, output: 10 }),
        claudeMsg('msg_terminal', { stopReason: 'end_turn', input: 200, output: 50 }),
        // Same null class: later row wins as well.
        claudeMsg('msg_null', { stopReason: null, input: 100, output: 0 }),
        claudeMsg('msg_null', { stopReason: null, input: 120, output: 0 }),
      ].join('\n'));

      expect(getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-class',
        cwd: '/tmp',
        fresh: true,
      })).toMatchObject({
        inputTokens: 320,
        outputTokens: 50,
        turns: 2,
      });
    });

    it('replaces modelTotals attribution instead of adding the placeholder', () => {
      setupJsonl([
        claudeMsg('msg_a', { stopReason: null, input: 498_000, output: 0, model: 'model-a' }),
        claudeMsg('msg_a', {
          stopReason: 'end_turn', input: 2_355, output: 12_000, cacheRead: 659_332, model: 'model-a',
        }),
        claudeMsg('msg_b', { input: 10, output: 5, model: 'model-b' }),
      ].join('\n'));

      const usage = getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-models',
        cwd: '/tmp',
        fresh: true,
      })!;
      expect(usage.model).toBe('model-a');
      expect(usage.models).toHaveLength(2);
      expect(usage.models).toEqual(expect.arrayContaining([
        expect.objectContaining({
          model: 'model-a', inputTokens: 2_355, outputTokens: 12_000, cacheReadTokens: 659_332,
        }),
        expect.objectContaining({ model: 'model-b', inputTokens: 10, outputTokens: 5 }),
      ]));
      expect(usage.modelAttributionIncomplete).toBeUndefined();
    });

    it('reconciles the first-model latch when a placeholder renames the model on settlement', () => {
      setupJsonl([
        claudeMsg('msg_rename', { stopReason: null, input: 498_000, output: 0, model: 'placeholder-model' }),
        claudeMsg('msg_rename', {
          stopReason: 'end_turn', input: 2_355, output: 1_000, cacheRead: 659_332, model: 'real-model',
        }),
      ].join('\n'));

      const usage = getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-rename',
        cwd: '/tmp',
        fresh: true,
      });
      expect(usage?.model).toBe('real-model');
      expect(usage).toMatchObject({ inputTokens: 2_355, cacheReadTokens: 659_332, turns: 1 });
      expect(usage?.modelAttributionIncomplete).toBeUndefined();
    });

    it('clears unattributed state when a synthetic placeholder is settled with a real model', () => {
      setupJsonl([
        claudeMsg('msg_syn_settle', {
          stopReason: null, input: 498_000, output: 0, model: '<synthetic>',
        }),
        claudeMsg('msg_syn_settle', {
          stopReason: 'end_turn', input: 2_355, output: 1_000, cacheRead: 659_332,
          model: 'claude-sonnet-4-20250514',
        }),
      ].join('\n'));

      const usage = getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-syn-settle',
        cwd: '/tmp',
        fresh: true,
      });
      expect(usage).toMatchObject({
        inputTokens: 2_355,
        outputTokens: 1_000,
        cacheReadTokens: 659_332,
        model: 'claude-sonnet-4-20250514',
        turns: 1,
      });
      expect(usage?.modelAttributionIncomplete).toBeUndefined();
    });

    it('still counts every id-less usage line and leaves sidechain context untouched', () => {
      setupJsonl([
        JSON.stringify({
          type: 'assistant',
          message: { usage: { input_tokens: 100, output_tokens: 10 } },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { usage: { input_tokens: 200, output_tokens: 20 } },
        }),
        claudeMsg('msg_main', { stopReason: 'end_turn', input: 50, output: 5, cacheRead: 900 }),
        claudeMsg('msg_sub', {
          stopReason: 'end_turn', input: 999_999, output: 1, sidechain: true,
        }),
      ].join('\n'));

      const usage = getSessionTokenUsage({
        cliId: 'claude-code',
        sessionId: 's-noid',
        cwd: '/tmp',
        fresh: true,
      });
      // Sidechain usage still folds into cumulative totals (unchanged), but its
      // prompt size must not replace the main conversation context gauge.
      expect(usage).toMatchObject({
        inputTokens: 1_000_349,
        outputTokens: 36,
        cacheReadTokens: 900,
        turns: 4,
      });
      const snapshot = getSessionUsageSnapshot({
        cliId: 'claude-code',
        sessionId: 's-noid',
        cwd: '/tmp',
        fresh: true,
      });
      // Sidechain prompt size must not replace the main conversation gauge.
      expect(snapshot.context?.usedTokens).toBe(950);
    });
  });
});

describe('usage recovery checkpoints', () => {
  it.each(['codex', 'traex'] as const)('recovers %s dates and model switches only from an exact baseline', cliId => {
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/tmp/recovery.jsonl');
    vi.mocked(findTraexRolloutBySessionId).mockReturnValue('/tmp/recovery.jsonl');
    const query = { cliId, sessionId: 'bot', cliSessionId: 'native' };
    const checkpoint = (input: number, timestamp: string) => JSON.stringify({ timestamp,
      type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: input, output_tokens: 0, cached_input_tokens: 0,
      } } } });
    const snapshot = (input: number) => ({ in: input, out: 0, inputTokens: input, outputTokens: 0,
      cacheReadTokens: 0, cacheCreateTokens: 0, model: 'b', turns: 0 });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue([
      JSON.stringify({ type: 'turn_context', payload: { model: 'a' } }),
      checkpoint(100, '2026-01-01T10:00:00Z'),
      checkpoint(150, '2026-01-01T23:00:00Z'),
      JSON.stringify({ type: 'turn_context', payload: { model: 'b' } }),
      checkpoint(200, '2026-01-02T01:00:00Z'), '',
    ].join('\n'));
    expect(getSessionUsageRecovery(query, snapshot(100), snapshot(200))?.map(p =>
      [p.at.toISOString(), p.usage.model, p.usage.inputTokens])).toEqual([
        ['2026-01-01T23:00:00.000Z', 'a', 150], ['2026-01-02T01:00:00.000Z', 'b', 200],
      ]);
    expect(getSessionUsageRecovery(query, snapshot(125), snapshot(200))).toBeNull();
    expect(getSessionUsageRecovery(query, snapshot(100), snapshot(250))).toBeNull();
    vi.mocked(readFileSync).mockReturnValue([
      JSON.stringify({ type: 'turn_context', payload: { model: 'a' } }),
      checkpoint(100, '2026-01-02T10:00:00Z'), checkpoint(200, '2026-01-01T23:00:00Z'), '',
    ].join('\n'));
    expect(getSessionUsageRecovery(query, snapshot(100), snapshot(200))).toBeNull();
  });

  it('returns only a proven prefix when recovery reaches the shared transcript scan budget', () => {
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/tmp/recovery.jsonl');
    const query = { cliId: 'codex' as const, sessionId: 'bot', cliSessionId: 'native' };
    const checkpoint = (input: number, timestamp: string) => JSON.stringify({ timestamp,
      type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: input, output_tokens: 0, cached_input_tokens: 0,
      } } } });
    const snapshot = (input: number) => ({ in: input, out: 0, inputTokens: input, outputTokens: 0,
      cacheReadTokens: 0, cacheCreateTokens: 0, model: 'a', turns: 0 });
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue([
      JSON.stringify({ type: 'turn_context', payload: { model: 'a' } }),
      checkpoint(100, '2026-01-01T10:00:00Z'),
      checkpoint(150, '2026-01-01T11:00:00Z'), '',
    ].join('\n'));
    const defaultStat = vi.mocked(statSync).getMockImplementation()!;
    try {
      vi.mocked(statSync).mockImplementation((path: any) => {
        const stat = defaultStat(path);
        return path === '/tmp/recovery.jsonl'
          ? { ...stat, size: MAX_USAGE_TRANSCRIPT_BYTES + 1 } as any
          : stat;
      });
      // The enlarged stat forces a capped read. Only the complete checkpoint
      // inside that window may be returned, and byte provenance stays internal.
      const recovered = getSessionUsageRecovery(query, snapshot(100), snapshot(150));
      expect(recovered?.map(point => point.usage.inputTokens)).toEqual([150]);
      expect(JSON.stringify(recovered)).not.toContain('nativeOffset');
    } finally {
      vi.mocked(statSync).mockImplementation(defaultStat);
    }
  });
});

describe('getSessionUsageSnapshot costCny pricing', () => {
  const pricing: ResolvedModelPricing = { usdCny: DEFAULT_USD_CNY };
  const setupJsonl = (content: string): void => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(content);
  };

  it('fills costCny on the cumulative Claude totals when pricing is supplied and the model is priced', () => {
    setupJsonl([
      assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5 }),
      assistantLine({ input: 200, output: 80, cacheRead: 20, cacheCreate: 0 }),
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
      pricing,
    });

    expect(snap.tokens).toMatchObject({ inputTokens: 300, outputTokens: 130 });
    expect(snap.costCny).toBeCloseTo(0.0207198, 6);
  });

  it('omits costCny when no pricing is supplied', () => {
    setupJsonl(assistantLine({ input: 100, output: 50, cacheRead: 10, cacheCreate: 5 }));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
    });

    expect(snap.tokens).not.toBeNull();
    expect(snap.costCny).toBeUndefined();
  });

  it('omits costCny when the model is unpriced (fail-closed, no guess)', () => {
    setupJsonl(assistantLine({ input: 100, output: 50, model: 'grok-3' }));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
      pricing,
    });

    expect(snap.tokens).toMatchObject({ model: 'grok-3' });
    expect(snap.costCny).toBeUndefined();
  });

  it('omits costCny when the transcript has no usage', () => {
    setupJsonl(userLine('hi'));

    const snap = getSessionUsageSnapshot({
      cliId: 'claude-code',
      sessionId: 's1',
      cwd: '/tmp',
      fresh: true,
      pricing,
    });

    expect(snap.tokens).toBeNull();
    expect(snap.costCny).toBeUndefined();
  });

  it('prices the cumulative Codex token_count snapshot under the resolved model', () => {
    vi.mocked(findCodexSessionIdByBotmuxSessionId).mockReturnValue('codex-sid');
    vi.mocked(findCodexRolloutBySessionId).mockReturnValue('/home/testuser/.codex/sessions/rollout-codex-sid.jsonl');
    setupJsonl([
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.1-codex' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 },
          },
        },
      }),
    ].join('\n'));

    const snap = getSessionUsageSnapshot({
      cliId: 'codex',
      sessionId: 'botmux-sid',
      fresh: true,
      pricing,
    });

    expect(snap.tokens).toMatchObject({
      inputTokens: 60,
      outputTokens: 20,
      cacheReadTokens: 40,
      model: 'gpt-5.1-codex',
    });
    expect(snap.costCny).toBeCloseTo(0.003168, 6);
  });
});
