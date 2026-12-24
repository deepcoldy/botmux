import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compressedSizeAllowed, dshProjectKey, decompressedSizeAllowed, foldDshUsage, MAX_COMPRESSED, MAX_DECOMPRESSED, readDshUsage } from '../src/services/dsh-usage.js';
import { buildReplyCardFooter } from '../src/im/lark/md-card.js';
import { getSessionUsageSnapshot } from '../src/core/cost-calculator.js';

const paths: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true }); });
const row = (turn: number, step: number, inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) =>
  JSON.stringify({ type: 'assistant/message', data: { turn, step, usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } } }) + '\n';
const id = 'session-test';
function store() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-usage-')); paths.push(home);
  const dir = join(home, 'sessions', '--example-project.v1--', id); mkdirSync(dir, { recursive: true });
  return { home, path: join(dir, 'session.v4.jsonl.zstd') };
}

describe('DSH usage', () => {
  it('sums actual model calls, keeps cache writes separate, and deduplicates a repeated step', () => {
    expect(foldDshUsage(row(1, 1, 7, 2, 13) + row(1, 1, 8, 3, 14) + 'bogus\n' + row(2, 1, 20, 4, 90, 5)))
      .toEqual({ inputTokens: 28, outputTokens: 7, cacheReadTokens: 104, cacheCreateTokens: 5, turns: 2,
        latest: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 90, cacheCreateTokens: 5 } });
    expect(foldDshUsage(row(0, 1, -1, 2))).toBeNull();
  });
  it('reads concatenated frames into the real footer usage snapshot and refreshes after a write', () => {
    const { home, path } = store(); vi.stubEnv('DSH_HOME', home);
    const first = zlib.zstdCompressSync(Buffer.from(row(1, 1, 9, 2, 11)));
    writeFileSync(path, first);
    const query = { cliId: 'dsh' as const, sessionId: 'test', cliSessionId: id, cwd: '/example/project.v1' };
    expect(getSessionUsageSnapshot(query).tokens).toMatchObject({ in: 20, out: 2, cacheReadTokens: 11 });
    writeFileSync(path, Buffer.concat([first, zlib.zstdCompressSync(Buffer.from(row(2, 1, 10, 3, 12, 4)))]));
    expect(getSessionUsageSnapshot(query)).toMatchObject({ context: null, tokens: { in: 46, out: 5, cacheReadTokens: 23, cacheCreateTokens: 4 }, turnTokens: { in: 26, out: 3 } });
    const card = buildReplyCardFooter({ locale: 'en', usage: getSessionUsageSnapshot(query),
      presentation: { footerPreferences: { replyFooterUsage: true, replyFooterTokens: true, replyFooterTemplate: '{tokens} · {cacheHit}' } } });
    expect(card?.content).toContain('Cache hit');
    expect(card?.content).toContain('50%');
    expect(readDshUsage('session-other', query.cwd, { DSH_HOME: home })).toBeNull();
    expect(readDshUsage('../session-test', query.cwd, { DSH_HOME: home })).toBeNull();
  });
  it('renders the latest call input against its matching window, not the cumulative usage', () => {
    const { home, path } = store(); vi.stubEnv('DSH_HOME', home);
    const event = (type: string, data: object) => JSON.stringify({ type, data }) + '\n';
    const sample = (step: number, model = 'flash') => event('assistant/message', {
      turn: 1, step, message: { source: { model } },
      usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 4000, cacheWriteTokens: 500 },
    });
    const initial = event('request/context', { model: 'flash', contextWindow: 10000 }) + sample(1) + sample(2);
    writeFileSync(path, zlib.zstdCompressSync(Buffer.from(initial)));
    const usage = getSessionUsageSnapshot({ cliId: 'dsh', sessionId: 'test', cliSessionId: id, cwd: '/example/project.v1' });
    expect(usage).toMatchObject({ context: { usedTokens: 5500, windowTokens: 10000, percentUsed: 55 }, tokens: { in: 11000 } });
    const footer = buildReplyCardFooter({ locale: 'en', usage: { ...usage, model: 'flash', reasoningEffort: 'high' },
      presentation: { footerPreferences: { replyFooterModel: true, replyFooterUsage: true, replyFooterTemplate: '{model} · {context} · {tokens} · {cacheHit}' } } });
    expect(footer?.content).toContain('flash');
    expect(footer?.content?.toLowerCase()).toContain('high');
    expect(footer?.content).toContain('55%');
    expect(foldDshUsage(initial + sample(3, 'other'))?.context).toEqual({ usedTokens: 5500 });
    expect(foldDshUsage(initial + event('model/selection', { model: 'other' }))?.context).toBeUndefined();
    expect(foldDshUsage(initial + event('compaction/prune', {}))?.context).toBeUndefined();
  });
  it('ignores a broken frame and does not follow a symlink to another session', () => {
    const { home, path } = store();
    writeFileSync(path, 'not compressed');
    expect(readDshUsage(id, '/example/project.v1', { DSH_HOME: home })).toBeNull();
    rmSync(path); const outside = join(home, 'outside.zstd');
    writeFileSync(outside, zlib.zstdCompressSync(Buffer.from(row(1, 1, 3, 2))));
    symlinkSync(outside, path);
    expect(readDshUsage(id, '/example/project.v1', { DSH_HOME: home })).toBeNull();
  });
  it('encodes the project key exactly like the native store, including escapes', () => {
    expect(dshProjectKey('/example/project.v1')).toBe('--example-project.v1--');
    expect(dshProjectKey('/tmp/a b')).toBe('--tmp-a~0020b--');
    expect(dshProjectKey('/Users/张三/proj')).toBe('--Users-~5F20~4E09-proj--');
    // Upstream keeps a trailing separator dash inside the wrapping.
    expect(dshProjectKey('/a/b/')).toBe('--a-b---');
    expect(dshProjectKey('/')).toBe('--root--');
    const key = dshProjectKey(`/${'a'.repeat(300)}`);
    expect(key).toBe(`--${'a'.repeat(251)}--`);
  });
  it('reads a log under a space-containing cwd using the escaped project key', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-space-')); paths.push(home);
    const cwd = '/tmp/a b';
    const dir = join(home, 'sessions', dshProjectKey(cwd), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(row(1, 1, 3, 2))));
    expect(readDshUsage(id, cwd, { DSH_HOME: home })).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });
  it('rejects a compressed log larger than the cap', () => {
    const { home, path } = store();
    const fd = openSync(path, 'w');
    try { ftruncateSync(fd, MAX_COMPRESSED + 1); } finally { closeSync(fd); }
    expect(readDshUsage(id, '/example/project.v1', { DSH_HOME: home })).toBeNull();
  });
  it('rejects a payload whose decompressed size exceeds the cap', () => {
    const { home, path } = store();
    writeFileSync(path, zlib.zstdCompressSync(Buffer.alloc(MAX_DECOMPRESSED + 1)));
    expect(readDshUsage(id, '/example/project.v1', { DSH_HOME: home })).toBeNull();
  });
  it('keeps the cap boundaries inclusive at the limit and exclusive above it', () => {
    expect(compressedSizeAllowed(MAX_COMPRESSED)).toBe(true);
    expect(compressedSizeAllowed(MAX_COMPRESSED + 1)).toBe(false);
    expect(compressedSizeAllowed(0)).toBe(false);
    expect(decompressedSizeAllowed(MAX_DECOMPRESSED)).toBe(true);
    expect(decompressedSizeAllowed(MAX_DECOMPRESSED + 1)).toBe(false);
  });
});
