import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { candidateErrorKind, collectDshUsageAtRoot, compressedSizeAllowed, dshProjectKey, decompressedSizeAllowed, foldDshUsage, isAbsentPathError, MAX_COMPRESSED, MAX_DECOMPRESSED, readDshUsage, resolvePhysicalRelation } from '../src/services/dsh-usage.js';
import { buildReplyCardFooter } from '../src/im/lark/md-card.js';
import { getSessionUsageSnapshot } from '../src/core/cost-calculator.js';

const paths: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true }); });
const row = (turn: number, step: number, inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) =>
  JSON.stringify({ type: 'assistant/message', data: { turn, step, usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } } }) + '\n';
const id = 'session-test';

function headerLine(sessionId: string, cwd: string | undefined) {
  return JSON.stringify({
    type: 'session', version: 4, id: sessionId, createdAt: 1700000000000,
    isSeeded: false, delegationDepth: 0, ...(cwd ? { cwd } : {}),
  }) + '\n';
}
/** Build a real v4 artifact: immutable session header first, then event lines. */
function sessionLog(events: string, opts: { id?: string; cwd?: string } = {}) {
  return zlib.zstdCompressSync(Buffer.from(headerLine(opts.id ?? id, opts.cwd) + events));
}
function store() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-usage-')); paths.push(home);
  const dir = join(home, 'sessions', '--example-project.v1--', id); mkdirSync(dir, { recursive: true });
  return { home, path: join(dir, 'session.v4.jsonl.zstd') };
}
function writeSessionAt(home: string, projectKey: string, sessionId: string, body: Buffer) {
  const dir = join(home, 'sessions', projectKey, sessionId); mkdirSync(dir, { recursive: true });
  const p = join(dir, 'session.v4.jsonl.zstd'); writeFileSync(p, body); return p;
}

let seq = 1;
const event = (type: string, data: object, explicitSeq?: number) =>
  JSON.stringify({ type, seq: explicitSeq ?? seq++, data }) + '\n';
const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
const messageEvent = (turn: number, step: number, u: ReturnType<typeof usage>, extra: object = {}, explicitSeq?: number) =>
  event('assistant/message', { turn, step, usage: u, ...extra }, explicitSeq);
const attemptEvent = (turn: number, step: number, u: ReturnType<typeof usage>, explicitSeq?: number) =>
  event('assistant/attempt', { turn, step, stream: [{ type: 'chunk', time: 0, chunk: { type: 'usage', usage: u } }] }, explicitSeq);

describe('DSH usage folding', () => {
  it('sums distinct model calls including failed attempts, keeps cache buckets separate', () => {
    const json =
      attemptEvent(1, 1, usage(7, 2)) +
      messageEvent(1, 1, usage(7, 2)) +
      'bogus\n' +
      messageEvent(2, 1, usage(20, 4, 90, 5));
    expect(foldDshUsage(json)).toMatchObject({
      inputTokens: 34, outputTokens: 8, cacheReadTokens: 90, cacheCreateTokens: 5,
      turns: 3, nativeTurns: 2,
      latest: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 90, cacheCreateTokens: 5 },
    });
    expect(foldDshUsage(attemptEvent(1, 1, usage(7, 2)))).toMatchObject({ inputTokens: 7, turns: 1 });
    expect(foldDshUsage('not json\n')).toBeNull();
  });

  it('counts two steps in one native turn as two model calls and sums the latest turn', () => {
    const json = messageEvent(1, 1, usage(10, 1, 12, 4)) + messageEvent(1, 2, usage(10, 1, 12, 4));
    const folded = foldDshUsage(json)!;
    expect(folded.turns).toBe(2);
    expect(folded.nativeTurns).toBe(1);
    expect(folded.latest).toMatchObject({ inputTokens: 20, cacheReadTokens: 24, cacheCreateTokens: 8, outputTokens: 2 });
  });

  it('dedups the same durable seq re-read but not distinct attempts', () => {
    const a = messageEvent(1, 1, usage(5, 1), {}, 100);
    const duplicate = messageEvent(1, 1, usage(5, 1), {}, 100);
    const retry = messageEvent(1, 1, usage(5, 1), {}, 101);
    expect(foldDshUsage(a + duplicate)).toMatchObject({ inputTokens: 5, turns: 1 });
    expect(foldDshUsage(a + duplicate + retry)).toMatchObject({ inputTokens: 10, turns: 2 });
  });

  it('does not carry the previous turn into a latest turn that ended without a call', () => {
    const json =
      event('turn/start', { turn: 1 }, 1) +
      messageEvent(1, 1, usage(7, 2), {}, 2) +
      event('turn/end', { turn: 1, reason: { kind: 'stop' } }, 3) +
      event('turn/start', { turn: 2 }, 4) +
      event('turn/end', { turn: 2, reason: { kind: 'error', failure: { code: 'boom' } } }, 5);
    const folded = foldDshUsage(json)!;
    expect(folded.nativeTurns).toBe(2);
    expect(folded.turns).toBe(1);
    expect(folded.latest).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 });
  });

  it('renders the latest call input against its matching window, not the cumulative usage', () => {
    const eventLine = (type: string, data: object) => JSON.stringify({ type, data }) + '\n';
    const sample = (step: number, model = 'flash') => eventLine('assistant/message', {
      turn: 1, step, message: { source: { model } },
      usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 4000, cacheWriteTokens: 500 },
    });
    const initial = eventLine('request/context', { model: 'flash', contextWindow: 10000 }) + sample(1) + sample(2);
    expect(foldDshUsage(initial)).toMatchObject({ context: { usedTokens: 5500, windowTokens: 10000, percentUsed: 55 } });
    expect(foldDshUsage(initial + sample(3, 'other'))?.context).toEqual({ usedTokens: 5500 });
    expect(foldDshUsage(initial + eventLine('model/selection', { model: 'other' }))?.context).toBeUndefined();
    expect(foldDshUsage(initial + eventLine('compaction/prune', {}))?.context).toBeUndefined();
  });

  it('encodes the project key exactly like the native store, including escapes', () => {
    expect(dshProjectKey('/example/project.v1')).toBe('--example-project.v1--');
    expect(dshProjectKey('/tmp/a b')).toBe('--tmp-a~0020b--');
    expect(dshProjectKey('/Users/张三/proj')).toBe('--Users-~5F20~4E09-proj--');
    expect(dshProjectKey('/a/b/')).toBe('--a-b---');
    expect(dshProjectKey('/')).toBe('--root--');
    const key = dshProjectKey(`/${'a'.repeat(300)}`);
    expect(key).toBe(`--${'a'.repeat(251)}--`);
  });
});

describe('DSH usage reader identity and location', () => {
  it('reads concatenated frames into the real footer snapshot and refreshes after a write', () => {
    const { home, path } = store(); vi.stubEnv('DSH_HOME', home);
    const header = headerLine(id, '/example/project.v1');
    const first = zlib.zstdCompressSync(Buffer.from(header + row(1, 1, 9, 2, 11)));
    writeFileSync(path, first);
    const query = { cliId: 'dsh' as const, sessionId: 'test', cliSessionId: id, cwd: '/example/project.v1' };
    expect(getSessionUsageSnapshot(query).tokens).toMatchObject({ in: 20, out: 2, cacheReadTokens: 11 });
    const secondFrame = zlib.zstdCompressSync(Buffer.from(row(2, 1, 10, 3, 12, 4)));
    writeFileSync(path, Buffer.concat([first, secondFrame]));
    // Shared "this turn" convention: input + cache creation, excluding cache reads.
    expect(getSessionUsageSnapshot(query)).toMatchObject({ context: null, tokens: { in: 46, out: 5, cacheReadTokens: 23, cacheCreateTokens: 4 }, turnTokens: { in: 14, out: 3 } });
    const card = buildReplyCardFooter({ locale: 'en', usage: getSessionUsageSnapshot(query),
      presentation: { footerPreferences: { replyFooterUsage: true, replyFooterTokens: true, replyFooterTemplate: '{tokens} · {cacheHit}' } } });
    expect(card?.content).toContain('Cache hit');
    expect(card?.content).toContain('50%');
    expect(readDshUsage('session-other', '/example/project.v1', { DSH_HOME: home })).toBeNull();
    expect(readDshUsage('../session-test', '/example/project.v1', { DSH_HOME: home })).toBeNull();
  });

  it('renders context and model through the real footer from a header-backed log', () => {
    const { home, path } = store(); vi.stubEnv('DSH_HOME', home);
    const eventLine = (type: string, data: object) => JSON.stringify({ type, data }) + '\n';
    const sample = (step: number, model = 'flash') => eventLine('assistant/message', {
      turn: 1, step, message: { source: { model } },
      usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 4000, cacheWriteTokens: 500 },
    });
    const body = headerLine(id, '/example/project.v1')
      + eventLine('request/context', { model: 'flash', contextWindow: 10000 }) + sample(1) + sample(2);
    writeFileSync(path, zlib.zstdCompressSync(Buffer.from(body)));
    const usage = getSessionUsageSnapshot({ cliId: 'dsh', sessionId: 'test', cliSessionId: id, cwd: '/example/project.v1' });
    expect(usage).toMatchObject({ context: { usedTokens: 5500, windowTokens: 10000, percentUsed: 55 }, tokens: { in: 11000 } });
    const footer = buildReplyCardFooter({ locale: 'en', usage: { ...usage, model: 'flash', reasoningEffort: 'high' },
      presentation: { footerPreferences: { replyFooterModel: true, replyFooterUsage: true, replyFooterTemplate: '{model} · {context} · {tokens} · {cacheHit}' } } });
    expect(footer?.content).toContain('flash');
    expect(footer?.content?.toLowerCase()).toContain('high');
    expect(footer?.content).toContain('55%');
  });

  it('keeps reading the same native session after /cd moved the cwd to another directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-cd-')); paths.push(home);
    const oldCwd = '/srv/old-project';
    writeSessionAt(home, dshProjectKey(oldCwd), id, sessionLog(row(1, 1, 7, 2), { cwd: oldCwd }));
    expect(readDshUsage(id, '/srv/new-project', { DSH_HOME: home })).toMatchObject({ inputTokens: 7, outputTokens: 2 });
  });

  it('rejects a log whose header id does not match the requested native id', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-badid-')); paths.push(home);
    // Content belongs to session-other but is parked under session-requested.
    writeSessionAt(home, '--proj--', 'session-requested', sessionLog(row(1, 1, 19, 4), { id: 'session-other', cwd: '/proj' }));
    expect(readDshUsage('session-requested', '/proj', { DSH_HOME: home })).toBeNull();
  });

  it('rejects a log whose header cwd canonical path differs from its storage directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-badpath-')); paths.push(home);
    writeSessionAt(home, '--wrong-project--', id, sessionLog(row(1, 1, 19, 4), { id, cwd: '/right-project' }));
    expect(readDshUsage(id, '/wrong-project', { DSH_HOME: home })).toBeNull();
  });

  it('rejects a log carrying an unsupported header format version', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-badver-')); paths.push(home);
    const oldHeader = JSON.stringify({ type: 'session', version: 3, id, createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: '/proj' }) + '\n';
    writeSessionAt(home, '--proj--', id, zlib.zstdCompressSync(Buffer.from(oldHeader + row(1, 1, 19, 4))));
    expect(readDshUsage(id, '/proj', { DSH_HOME: home })).toBeNull();
  });

  it('fails closed when the same native id has two identity-valid copies', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-dup-')); paths.push(home);
    writeSessionAt(home, '--aaa--', 'session-dup', sessionLog(row(1, 1, 11, 1), { id: 'session-dup', cwd: '/aaa' }));
    writeSessionAt(home, '--bbb--', 'session-dup', sessionLog(row(1, 1, 22, 2), { id: 'session-dup', cwd: '/bbb' }));
    expect(readDshUsage('session-dup', undefined, { DSH_HOME: home })).toBeNull();
  });

  it('re-scans for a second copy added after the first positive read instead of pinning a location', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-dupcache-')); paths.push(home);
    writeSessionAt(home, '--aaa--', 'session-dup2', sessionLog(row(1, 1, 11, 1), { id: 'session-dup2', cwd: '/aaa' }));
    expect(readDshUsage('session-dup2', '/aaa', { DSH_HOME: home })).toMatchObject({ inputTokens: 11 });
    writeSessionAt(home, '--bbb--', 'session-dup2', sessionLog(row(1, 1, 22, 2), { id: 'session-dup2', cwd: '/bbb' }));
    expect(readDshUsage('session-dup2', '/aaa', { DSH_HOME: home })).toBeNull();
  });

  it('ignores zero-byte decoys and still reads the unique valid copy', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-decoys-')); paths.push(home);
    for (const k of ['--z1--', '--z2--', '--z3--']) {
      const dir = join(home, 'sessions', k, id); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(0));
    }
    writeSessionAt(home, '--real--', id, sessionLog(row(1, 1, 5, 1), { cwd: '/real' }));
    expect(readDshUsage(id, '/real', { DSH_HOME: home })).toMatchObject({ inputTokens: 5 });
  });

  it('does not let a decodable-but-empty lexical candidate shadow the canonical realpath copy', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-symlink-')); paths.push(home);
    const realCwd = join(home, 'real-project'); mkdirSync(realCwd, { recursive: true });
    const linkCwd = join(home, 'link-project'); symlinkSync(realCwd, linkCwd);
    writeSessionAt(home, dshProjectKey(realCwd), id, sessionLog(row(1, 1, 3, 2), { cwd: realCwd }));
    // Non-empty valid Zstandard frame that decompresses to empty: no header.
    const lexDir = join(home, 'sessions', dshProjectKey(linkCwd), id); mkdirSync(lexDir, { recursive: true });
    writeFileSync(join(lexDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.alloc(0)));
    expect(readDshUsage(id, linkCwd, { DSH_HOME: home })).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it('accepts a relative DSH_HOME resolved against the session cwd like the runner does', () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-usage-rel-')); paths.push(base);
    writeSessionAt(join(base, '.dsh-rel'), '--proj--', id, sessionLog(row(1, 1, 8, 2), { cwd: '/proj' }));
    expect(readDshUsage(id, base, { DSH_HOME: '.dsh-rel' })).toMatchObject({ inputTokens: 8, outputTokens: 2 });
  });

  it('fails closed on a relative DSH_HOME when no absolute session cwd is available', () => {
    // No cwd base means the runner's spawn-cwd resolution cannot be reproduced;
    // it must not guess the daemon process cwd.
    expect(readDshUsage(id, undefined, { DSH_HOME: 'dsh-home-without-base' })).toBeNull();
    expect(readDshUsage(id, 'relative/cwd', { DSH_HOME: 'dsh-home' })).toBeNull();
  });

  it('still reads a single copy when DSH_HOME is absolute and cwd is absent', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-nocwd-')); paths.push(home);
    writeSessionAt(home, '--proj--', id, sessionLog(row(1, 1, 6, 1), { cwd: '/proj' }));
    expect(readDshUsage(id, undefined, { DSH_HOME: home })).toMatchObject({ inputTokens: 6 });
  });

  it('fails closed when the project-directory cap truncates enumeration', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-capdir-')); paths.push(home);
    writeSessionAt(home, '--aaa--', 'session-cap', sessionLog(row(1, 1, 11, 1), { id: 'session-cap', cwd: '/aaa' }));
    writeSessionAt(home, '--bbb--', 'session-cap', sessionLog(row(1, 1, 22, 2), { id: 'session-cap', cwd: '/bbb' }));
    const scan = collectDshUsageAtRoot(realpathSync(join(home, 'sessions')), 'session-cap', undefined, { maxProjectDirs: 1, maxReadFiles: 64, maxTotalBytes: 256 * 1024 * 1024 });
    expect(scan.truncated).toBe(true);
    expect(scan.usage).toBeNull();
  });

  it('fails closed when the cumulative byte budget skips a later valid copy', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-capbytes-')); paths.push(home);
    const first = writeSessionAt(home, '--aaa--', 'session-bytecap', sessionLog(row(1, 1, 11, 1), { id: 'session-bytecap', cwd: '/aaa' }));
    writeSessionAt(home, '--bbb--', 'session-bytecap', sessionLog(row(1, 1, 22, 2), { id: 'session-bytecap', cwd: '/bbb' }));
    const firstSize = statSync(first).size;
    const scan = collectDshUsageAtRoot(realpathSync(join(home, 'sessions')), 'session-bytecap', undefined, {
      maxProjectDirs: 64, maxReadFiles: 64, maxTotalBytes: firstSize + 10,
    });
    expect(scan.truncated).toBe(true);
    expect(scan.usage).toBeNull();
  });

  it('marks enumeration truncated when the sessions root cannot be read', () => {
    // A regular file where the sessions directory should be makes readdirSync fail.
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-readdir-')); paths.push(home);
    const fileRoot = join(home, 'sessions');
    writeFileSync(fileRoot, 'not a directory');
    const scan = collectDshUsageAtRoot(fileRoot, id, undefined, { maxProjectDirs: 64, maxReadFiles: 64, maxTotalBytes: 256 * 1024 * 1024 });
    expect(scan.truncated).toBe(true);
    expect(scan.usage).toBeNull();
  });

  it('fails closed when a same-id copy exceeds the decompression output cap', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-decap-')); paths.push(home);
    writeSessionAt(home, '--aaa--', 'session-decap', sessionLog(row(1, 1, 11, 1), { id: 'session-decap', cwd: '/aaa' }));
    // Highly compressible >96MiB payload: tiny compressed artifact, decompress throws ERR_BUFFER_TOO_LARGE.
    const bombDir = join(home, 'sessions', '--bbb--', 'session-decap'); mkdirSync(bombDir, { recursive: true });
    writeFileSync(join(bombDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.alloc(MAX_DECOMPRESSED + 1)));
    expect(readDshUsage('session-decap', undefined, { DSH_HOME: home })).toBeNull();
  });

  it('fails closed when the session directory is a symlink alias that cannot be proven unique', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-diralias-')); paths.push(home);
    writeSessionAt(home, '--real--', 'session-alias', sessionLog(row(1, 1, 11, 1), { id: 'session-alias', cwd: '/real' }));
    symlinkSync(join(home, 'sessions', '--real--'), join(home, 'sessions', '--link--'));
    // cwd '/link' derives the '--link--' project key, reaching the symlinked session dir.
    const scan = collectDshUsageAtRoot(realpathSync(join(home, 'sessions')), 'session-alias', '/link', {
      maxProjectDirs: 64, maxReadFiles: 64, maxTotalBytes: 256 * 1024 * 1024,
    });
    expect(scan.truncated).toBe(true);
    expect(scan.usage).toBeNull();
  });

  it('includes a directory symlink discovered only by root enumeration and fails closed', () => {
    // Kimi probe: the alias project dir is a symlink and is NOT supplied as a
    // cwd seed. readdir Dirent.isDirectory() is false for symlinks, so it must
    // still be enumerated and classified bound rather than skipped.
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-enumalias-')); paths.push(home);
    writeSessionAt(home, '--real--', 'session-enumalias', sessionLog(row(1, 1, 11, 1), { id: 'session-enumalias', cwd: '/real' }));
    symlinkSync(join(home, 'sessions', '--real--'), join(home, 'sessions', '--link--'));
    const scan = collectDshUsageAtRoot(realpathSync(join(home, 'sessions')), 'session-enumalias', undefined, {
      maxProjectDirs: 64, maxReadFiles: 64, maxTotalBytes: 256 * 1024 * 1024,
    });
    expect(scan.truncated).toBe(true);
    expect(scan.usage).toBeNull();
    // The public reader must likewise refuse rather than return the real copy.
    expect(readDshUsage('session-enumalias', undefined, { DSH_HOME: home })).toBeNull();
  });

  it('classifies realpath/open errno: absence is ignorable, any I/O failure is bound', () => {
    // Both the inner realpath catch and the outer open/read catch share this
    // decision. Only true absence codes are ignored; EACCES/EPERM/EIO and
    // unknown I/O must fail closed so an unreadable duplicate cannot hide.
    for (const code of ['ENOENT', 'ENOTDIR', 'ELOOP']) {
      expect(isAbsentPathError({ code })).toBe(true);
      expect(candidateErrorKind({ code })).toBe('ignored');
    }
    for (const code of ['EACCES', 'EPERM', 'EIO', 'EUNKNOWN']) {
      expect(isAbsentPathError({ code })).toBe(false);
      expect(candidateErrorKind({ code })).toBe('bound');
    }
    expect(isAbsentPathError(null)).toBe(false);
    expect(candidateErrorKind(null)).toBe('bound');
  });

  it('resolves physical identity as same/different without swallowing I/O denial', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-phys-')); paths.push(home);
    const real = join(home, 'real.log'); writeFileSync(real, 'x');
    expect(resolvePhysicalRelation(real, real)).toBe('same');
    expect(resolvePhysicalRelation(real, join(home, 'missing.log'))).toBe('different');
  });

  it('includes non-directory / DT_UNKNOWN-ish root entries without dropping real project dirs', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-unknown-')); paths.push(home);
    writeSessionAt(home, '--real--', 'session-unknown', sessionLog(row(1, 1, 11, 1), { id: 'session-unknown', cwd: '/real' }));
    // A regular file at the root: with no d_type filter it is handed to realpath
    // and classified absent (ENOTDIR), not allowed to break discovery.
    writeFileSync(join(home, 'sessions', 'stray-file'), 'not a project dir');
    expect(readDshUsage('session-unknown', undefined, { DSH_HOME: home })).toMatchObject({ inputTokens: 11 });
  });

  it('reads a log under a space-containing cwd using the escaped project key', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-usage-space-')); paths.push(home);
    const cwd = '/tmp/a b';
    writeSessionAt(home, dshProjectKey(cwd), id, sessionLog(row(1, 1, 3, 2), { cwd }));
    expect(readDshUsage(id, cwd, { DSH_HOME: home })).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });

  it('ignores a broken frame and does not follow a symlink to another session', () => {
    const { home, path } = store();
    writeFileSync(path, 'not compressed');
    expect(readDshUsage(id, '/example/project.v1', { DSH_HOME: home })).toBeNull();
    rmSync(path); const outside = join(home, 'outside.zstd');
    writeFileSync(outside, sessionLog(row(1, 1, 3, 2), { cwd: '/elsewhere' }));
    symlinkSync(outside, path);
    expect(readDshUsage(id, '/example/project.v1', { DSH_HOME: home })).toBeNull();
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
