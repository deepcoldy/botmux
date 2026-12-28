// Must stay the first import: this file intercepts node:fs for deterministic
// concurrency and FD-leak verification, so refuse to run outside the data-dir fence.
import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsHooks = {
  trackFds: false,
  openedFds: new Set<number>(),
  onFstatReturn: undefined as undefined | ((fd: number, stat: unknown, options?: unknown) => void),
  onReadReturn: undefined as undefined | ((fd: number, bytesRead: number) => void),
};

vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  return {
    ...actual,
    openSync(
      path: import('node:fs').PathLike,
      flags: import('node:fs').OpenMode,
      mode?: import('node:fs').Mode,
    ): number {
      const fd = actual.openSync(path, flags, mode);
      if (fsHooks.trackFds) fsHooks.openedFds.add(fd);
      return fd;
    },
    closeSync(fd: number): void {
      if (fsHooks.trackFds) fsHooks.openedFds.delete(fd);
      return actual.closeSync(fd);
    },
    fstatSync(fd: number, options?: unknown): unknown {
      const st = actual.fstatSync(fd, options as never);
      fsHooks.onFstatReturn?.(fd, st, options);
      return st;
    },
    readSync(
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: import('node:fs').ReadPosition | null,
    ): number {
      const bytesRead = actual.readSync(fd, buffer, offset, length, position);
      fsHooks.onReadReturn?.(fd, bytesRead);
      return bytesRead;
    },
  };
});

import {
  __resetQoderUsageCacheForTest,
  findQoderSessionJsonlPath,
  openQoderJsonlNoSymlinks,
  parseQoderUsageJsonl,
  readQoderUsage,
  readQoderUsageWithMtime,
} from '../src/services/qoder-usage.js';
import {
  mergeQoderLiveUsage,
  mergeQoderLiveUsageWithSnapshot,
} from '../src/services/qoder-live-notifications.js';

const SESSION_ID = 'a1b2c3d4-5e6f-4a7b-8c9d-0123456789ef';

let root: string;

function assistantLine(id: string, usage: Record<string, unknown>, model = 'fast'): string {
  return JSON.stringify({
    type: 'assistant',
    message: { id, role: 'assistant', model, usage },
  }) + '\n';
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-hardening-'));
  __resetQoderUsageCacheForTest();
});

afterEach(() => {
  fsHooks.trackFds = false;
  fsHooks.openedFds.clear();
  fsHooks.onFstatReturn = undefined;
  fsHooks.onReadReturn = undefined;
  vi.useRealTimers();
  __resetQoderUsageCacheForTest();
  rmSync(root, { recursive: true, force: true });
});

describe('qoder-usage hardening: secure open path normalization and regular-file boundary', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects unnormalized dot/dotdot segments targeting symlinked project dirs or symlinked projects root',
    () => {
      const outside = join(root, 'outside');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'sess.jsonl'), assistantLine('m_out', { credits: 9.99 }));

      // 1. Symlinked project dir accessed via `/./sess.jsonl` and `/nested/../sess.jsonl`
      const config1 = join(root, 'config-sym-proj');
      mkdirSync(join(config1, 'projects'), { recursive: true });
      symlinkSync(outside, join(config1, 'projects', '-sym'));

      expect(() => openQoderJsonlNoSymlinks(`${join(config1, 'projects', '-sym')}/./sess.jsonl`)).toThrow();
      expect(() => openQoderJsonlNoSymlinks(`${join(config1, 'projects', '-sym')}/nested/../sess.jsonl`)).toThrow();

      // 2. Symlinked projects/ root accessed via `projects/sub/./sess.jsonl`
      const config2 = join(root, 'config-sym-projects-root');
      const realProjects = join(root, 'real-projects');
      mkdirSync(join(realProjects, 'sub'), { recursive: true });
      writeFileSync(join(realProjects, 'sub', 'sess.jsonl'), assistantLine('m_out2', { credits: 8.88 }));
      mkdirSync(config2, { recursive: true });
      symlinkSync(realProjects, join(config2, 'projects'));

      expect(() => openQoderJsonlNoSymlinks(`${join(config2, 'projects', 'sub')}/./sess.jsonl`)).toThrow();

      // 3. Positive control: legitimate directory with `/./` and symlinked $HOME above configDir
      const realHome = join(root, 'real-home');
      const linkHome = join(root, 'link-home');
      const legitimateDir = join(realHome, '.qoder', 'projects', '-real-proj');
      mkdirSync(legitimateDir, { recursive: true });
      writeFileSync(join(legitimateDir, 'sess.jsonl'), assistantLine('m_ok', { credits: 0.25 }));
      symlinkSync(realHome, linkHome);

      const fd = openQoderJsonlNoSymlinks(`${join(linkHome, '.qoder', 'projects', '-real-proj')}/./sess.jsonl`);
      try {
        expect(readFileSync(fd, 'utf8')).toContain('m_ok');
      } finally {
        closeSync(fd);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed on empty, NUL-byte, and filesystem-root paths across direct and writableTreeRoot opens',
    () => {
      const treeRoot = join(root, 'writable-tree');
      const validDir = join(treeRoot, 'bot', 'qoder', 'projects', '-proj');
      mkdirSync(validDir, { recursive: true });
      const validFile = join(validDir, 'sess.jsonl');
      writeFileSync(validFile, assistantLine('m1', { credits: 0.42 }));

      for (const badPath of ['', '/', `${validFile}\0.jsonl`, `${join(validDir, 'a\0b')}/sess.jsonl`]) {
        expect(() => openQoderJsonlNoSymlinks(badPath)).toThrow();
        expect(readQoderUsageWithMtime(badPath, { fresh: true })).toBeNull();
      }

      for (const badRoot of ['', `${treeRoot}\0bad`]) {
        expect(() => openQoderJsonlNoSymlinks(validFile, badRoot)).toThrow();
        expect(readQoderUsageWithMtime(validFile, { fresh: true, writableTreeRoot: badRoot })).toBeNull();
      }

      // Relative / unnormalized writableTreeRoot resolves consistently and still rejects symlinks below it
      const unnormalizedRoot = join(treeRoot, '.', 'bot', '..');
      const relativeRoot = relative(process.cwd(), treeRoot);
      for (const rootArg of [unnormalizedRoot, relativeRoot]) {
        const fd = openQoderJsonlNoSymlinks(`${validDir}/./sess.jsonl`, rootArg);
        try {
          expect(readFileSync(fd, 'utf8')).toContain('m1');
        } finally {
          closeSync(fd);
        }
      }

      const outsideDir = join(root, 'outside-tree');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'sess.jsonl'), assistantLine('m_ext', { credits: 5.0 }));
      symlinkSync(outsideDir, join(treeRoot, 'bot', 'qoder', 'projects', '-escaped'));
      expect(() => openQoderJsonlNoSymlinks(
        `${join(treeRoot, 'bot', 'qoder', 'projects', '-escaped')}/./sess.jsonl`,
        unnormalizedRoot,
      )).toThrow();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects FIFOs and directories in openQoderJsonlNoSymlinks without leaking file descriptors',
    () => {
      const treeRoot = join(root, 'tree');
      const projDir = join(treeRoot, 'config', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });

      const fifoPath = join(projDir, 'fifo.jsonl');
      execFileSync('mkfifo', [fifoPath]);

      const dirAsJsonl = join(projDir, 'dir.jsonl');
      mkdirSync(dirAsJsonl);

      fsHooks.trackFds = true;
      fsHooks.openedFds.clear();

      expect(() => openQoderJsonlNoSymlinks(fifoPath)).toThrow();
      expect(fsHooks.openedFds.size).toBe(0);

      expect(() => openQoderJsonlNoSymlinks(fifoPath, treeRoot)).toThrow();
      expect(fsHooks.openedFds.size).toBe(0);

      expect(() => openQoderJsonlNoSymlinks(dirAsJsonl)).toThrow();
      expect(fsHooks.openedFds.size).toBe(0);

      expect(() => openQoderJsonlNoSymlinks(dirAsJsonl, treeRoot)).toThrow();
      expect(fsHooks.openedFds.size).toBe(0);
    },
  );
});

describe('qoder-usage hardening: concurrent read stat/content/measuredAtMs consistency', () => {
  it.skipIf(process.platform === 'win32')(
    'does not stamp post-fstat concurrent append mtime onto an empty-file fast-path snapshot',
    () => {
      const projDir = join(root, 'c-empty', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      writeFileSync(filePath, '', 'utf8');
      const t1 = new Date('2026-06-01T10:00:00.000Z');
      const t2 = new Date('2026-06-01T10:00:20.000Z');
      utimesSync(filePath, t1, t1);

      let appended = false;
      fsHooks.onFstatReturn = (_fd, st, options) => {
        const isBigInt = typeof options === 'object' && options !== null && (options as { bigint?: boolean }).bigint === true;
        if (!appended && isBigInt && (st as { size: bigint }).size === 0n) {
          appended = true;
          appendFileSync(filePath, assistantLine('m_late', { credits: 0.88, context_usage_ratio: 0.4 }), 'utf8');
          utimesSync(filePath, t2, t2);
        }
      };

      const first = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(appended).toBe(true);
      expect(first).not.toBeNull();
      expect(first!.snapshot.credits).toBeUndefined();
      expect(first!.snapshot.context).toBeNull();
      expect(first!.measuredAtMs).toBe(t1.getTime());

      // Next fresh read must observe the size/mtime change and parse the appended turn.
      const second = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(second?.snapshot.credits).toBe(0.88);
      expect(second?.snapshot.context).toEqual({ usedTokens: 0, percentUsed: 40 });
      expect(second?.measuredAtMs).toBe(t2.getTime());
    },
  );

  it.skipIf(process.platform === 'win32')(
    'retries to a stable snapshot when a concurrent append lands after EOF',
    () => {
      const projDir = join(root, 'c-post-eof', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      writeFileSync(filePath, assistantLine('m1', { credits: 0.11, context_usage_ratio: 0.1 }), 'utf8');
      const t1 = new Date('2026-06-01T11:00:00.000Z');
      const t2 = new Date('2026-06-01T11:00:30.000Z');
      utimesSync(filePath, t1, t1);

      let appendedAfterEof = false;
      fsHooks.onReadReturn = (_fd, bytesRead) => {
        if (!appendedAfterEof && bytesRead === 0) {
          appendedAfterEof = true;
          appendFileSync(filePath, assistantLine('m2', { credits: 0.77, context_usage_ratio: 0.55 }), 'utf8');
          utimesSync(filePath, t2, t2);
        }
      };

      const first = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(appendedAfterEof).toBe(true);
      expect(first?.snapshot.credits).toBe(0.88);
      expect(first?.snapshot.context).toEqual({ usedTokens: 0, percentUsed: 55 });
      expect(first?.measuredAtMs).toBe(t2.getTime());

      // The retry caches the stable post-append signature, so even a fresh hit
      // does not read again or regress its observation timestamp.
      let readCalls = 0;
      fsHooks.onReadReturn = () => { readCalls += 1; };
      const second = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(readCalls).toBe(0);
      expect(second?.snapshot.credits).toBe(0.88);
      expect(second?.snapshot.context).toEqual({ usedTokens: 0, percentUsed: 55 });
      expect(second?.measuredAtMs).toBe(t2.getTime());
    },
  );

  it.skipIf(process.platform === 'win32')(
    're-reads a same-size rewrite at EOF instead of pinning old content to the new stat',
    () => {
      const projDir = join(root, 'c-same-size-rewrite', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      const before = assistantLine('m1', { credits: 0.11, context_usage_ratio: 0.1 });
      const after = assistantLine('m2', { credits: 0.22, context_usage_ratio: 0.2 });
      expect(Buffer.byteLength(before)).toBe(Buffer.byteLength(after));
      writeFileSync(filePath, before, 'utf8');
      const t1 = new Date('2026-06-01T11:10:00.000Z');
      const t2 = new Date('2026-06-01T11:10:30.000Z');
      utimesSync(filePath, t1, t1);

      let rewritten = false;
      fsHooks.onReadReturn = (_fd, bytesRead) => {
        if (!rewritten && bytesRead === 0) {
          rewritten = true;
          writeFileSync(filePath, after, 'utf8');
          utimesSync(filePath, t2, t2);
        }
      };

      const first = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(rewritten).toBe(true);
      expect(first?.snapshot.credits).toBe(0.22);
      expect(first?.snapshot.context).toEqual({ usedTokens: 0, percentUsed: 20 });
      expect(first?.measuredAtMs).toBe(t2.getTime());

      let readCalls = 0;
      fsHooks.onReadReturn = () => { readCalls += 1; };
      const second = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(readCalls).toBe(0);
      expect(second?.snapshot.credits).toBe(0.22);
      expect(second?.measuredAtMs).toBe(t2.getTime());
    },
  );

  it.skipIf(process.platform === 'win32')(
    'retries a mid-read append consumed before another post-EOF append, preserving JSONL/live ordering',
    () => {
      const projDir = join(root, 'c-combined-append', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      writeFileSync(filePath, assistantLine('m1', {
        input_tokens: 100, output_tokens: 10, credits: 0.11, context_usage_ratio: 0.1,
      }), 'utf8');
      const t1 = Date.parse('2026-06-01T11:20:00.000Z');
      const t2 = t1 + 20_000;
      const t3 = t1 + 30_000;
      utimesSync(filePath, t1 / 1000, t1 / 1000);

      let appendedMidRead = false;
      let appendedAfterEof = false;
      fsHooks.onReadReturn = (_fd, bytesRead) => {
        if (!appendedMidRead && bytesRead > 0) {
          appendedMidRead = true;
          appendFileSync(filePath, assistantLine('m2', {
            input_tokens: 200, output_tokens: 20, credits: 0.33, context_usage_ratio: 0.2,
          }), 'utf8');
          utimesSync(filePath, t2 / 1000, t2 / 1000);
        } else if (appendedMidRead && !appendedAfterEof && bytesRead === 0) {
          appendedAfterEof = true;
          appendFileSync(filePath, assistantLine('m3', {
            input_tokens: 300, output_tokens: 30, credits: 0.77, context_usage_ratio: 0.3,
          }), 'utf8');
          utimesSync(filePath, t3 / 1000, t3 / 1000);
        }
      };

      const first = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(appendedMidRead && appendedAfterEof).toBe(true);
      expect(first?.snapshot.credits).toBe(1.21);
      expect(first?.snapshot.context).toEqual({ usedTokens: 300, percentUsed: 30 });
      expect(first?.measuredAtMs).toBe(t3);

      // A live sample older than the consumed B write must not override the
      // stable JSONL snapshot merely because an earlier attempt began at t1.
      const live = mergeQoderLiveUsage(
        undefined,
        'native-session',
        { used: 150, size: 1000 },
        t1 + 10_000,
      );
      const merged = mergeQoderLiveUsageWithSnapshot(
        first!.snapshot,
        live,
        'native-session',
        first!.measuredAtMs,
      );
      expect(merged.context).toEqual({ usedTokens: 300, percentUsed: 30 });

      let readCalls = 0;
      fsHooks.onReadReturn = () => { readCalls += 1; };
      const second = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(readCalls).toBe(0);
      expect(second?.snapshot.credits).toBe(1.21);
      expect(second?.measuredAtMs).toBe(t3);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed without leaking descriptors when a file never reaches a stable read',
    () => {
      const projDir = join(root, 'c-continuous-writes', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      writeFileSync(filePath, assistantLine('m0', { credits: 0.01 }), 'utf8');
      let eofCount = 0;
      fsHooks.trackFds = true;
      fsHooks.openedFds.clear();
      fsHooks.onReadReturn = (_fd, bytesRead) => {
        if (bytesRead !== 0) return;
        eofCount += 1;
        appendFileSync(filePath, assistantLine(`m${eofCount}`, { credits: eofCount / 100 }), 'utf8');
      };

      expect(readQoderUsageWithMtime(filePath, { fresh: true })).toBeNull();
      // More than one EOF proves the unstable attempt was retried; returning at
      // all proves the retry loop is bounded without pinning its exact budget.
      expect(eofCount).toBeGreaterThan(1);
      expect(fsHooks.openedFds.size).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'retains a compatible last-stable cache after retry exhaustion so older live usage cannot override it',
    () => {
      const projDir = join(root, 'c-cached-continuous-writes', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      const cachedAt = Date.parse('2026-06-01T11:30:00.000Z');
      writeFileSync(filePath, assistantLine('m0', {
        input_tokens: 300, output_tokens: 30, context_usage_ratio: 0.3,
      }), 'utf8');
      utimesSync(filePath, cachedAt / 1000, cachedAt / 1000);
      const initial = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(initial?.snapshot.context).toEqual({ usedTokens: 300, percentUsed: 30 });
      expect(initial?.measuredAtMs).toBe(cachedAt);

      // Move the path signature away from the stable cache, then keep every
      // non-empty read unstable until the bounded retry budget is exhausted.
      appendFileSync(filePath, assistantLine('m1', {
        input_tokens: 400, output_tokens: 40, context_usage_ratio: 0.4,
      }), 'utf8');
      utimesSync(filePath, (cachedAt + 1000) / 1000, (cachedAt + 1000) / 1000);
      let eofCount = 0;
      fsHooks.trackFds = true;
      fsHooks.openedFds.clear();
      fsHooks.onReadReturn = (_fd, bytesRead) => {
        if (bytesRead !== 0) return;
        eofCount += 1;
        appendFileSync(filePath, assistantLine(`m-live-${eofCount}`, {
          input_tokens: 400, output_tokens: 40, context_usage_ratio: 0.4,
        }), 'utf8');
        const writtenAt = cachedAt + (eofCount + 1) * 1000;
        utimesSync(filePath, writtenAt / 1000, writtenAt / 1000);
      };

      const fallback = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(eofCount).toBeGreaterThan(1);
      expect(fallback?.snapshot.context).toEqual({ usedTokens: 300, percentUsed: 30 });
      expect(fallback?.measuredAtMs).toBe(cachedAt);
      expect(fsHooks.openedFds.size).toBe(0);

      const live = mergeQoderLiveUsage(
        undefined,
        'native-session',
        { used: 150, size: 1000 },
        cachedAt - 10_000,
      );
      const merged = mergeQoderLiveUsageWithSnapshot(
        fallback!.snapshot,
        live,
        'native-session',
        fallback!.measuredAtMs,
      );
      expect(merged.context).toEqual({ usedTokens: 300, percentUsed: 30 });

      // The fallback is not a new watermark: once writes stop, a fresh lookup
      // reparses and advances to the actual stable content.
      fsHooks.onReadReturn = undefined;
      const recovered = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(recovered?.snapshot.context).toEqual({ usedTokens: 400, percentUsed: 40 });
      expect(recovered?.measuredAtMs).toBeGreaterThan(cachedAt);
      expect(fsHooks.openedFds.size).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'caches a fully consumed mid-read append at its stable post-read stat without mtime regression',
    () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

      const projDir = join(root, 'c-mid-read', 'projects', '-proj');
      mkdirSync(projDir, { recursive: true });
      const filePath = join(projDir, `${SESSION_ID}.jsonl`);
      writeFileSync(filePath, assistantLine('m1', { credits: 0.11, context_usage_ratio: 0.1 }), 'utf8');
      const t1 = new Date('2026-06-01T12:00:00.000Z');
      const t2 = new Date('2026-06-01T12:00:15.000Z');
      const t3 = new Date('2026-06-01T12:00:25.000Z');
      utimesSync(filePath, t1, t1);

      let appendedMidRead = false;
      fsHooks.onReadReturn = (_fd, bytesRead) => {
        if (!appendedMidRead && bytesRead > 0) {
          appendedMidRead = true;
          appendFileSync(filePath, assistantLine('m2', { credits: 0.33, context_usage_ratio: 0.35 }), 'utf8');
          utimesSync(filePath, t2, t2);
        }
      };

      const first = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(appendedMidRead).toBe(true);
      expect(first?.snapshot.credits).toBe(0.44);
      expect(first?.measuredAtMs).toBe(t2.getTime());

      // Unchanged hit (even with fresh: true) preserves t2 without re-reading.
      let readCalls = 0;
      fsHooks.onReadReturn = () => { readCalls += 1; };
      const unchanged = readQoderUsageWithMtime(filePath, { fresh: true });
      expect(readCalls).toBe(0);
      expect(unchanged?.snapshot.credits).toBe(0.44);
      expect(unchanged?.measuredAtMs).toBe(t2.getTime());

      // Throttled hit after a further growth must still report t2 (never regressing to t1).
      appendFileSync(filePath, assistantLine('m3', { credits: 0.05 }), 'utf8');
      utimesSync(filePath, t3, t3);
      vi.advanceTimersByTime(300);
      const throttled = readQoderUsageWithMtime(filePath, { fresh: false });
      expect(throttled?.snapshot.credits).toBe(0.44);
      expect(throttled?.measuredAtMs).toBe(t2.getTime());
    },
  );
});

describe('qoder-usage hardening: wall-clock rollback TTL invalidation', () => {
  it('invalidates usage throttle cache immediately when system wall-clock jumps backward', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-07-01T10:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const projDir = join(root, 'clock-usage', 'projects', '-proj');
    mkdirSync(projDir, { recursive: true });
    const filePath = join(projDir, `${SESSION_ID}.jsonl`);
    writeFileSync(filePath, assistantLine('m1', { credits: 0.25, context_usage_ratio: 0.1 }), 'utf8');

    expect(readQoderUsage(filePath, false)?.credits).toBe(0.25);

    // Wall clock steps backward by 60 seconds and new usage arrives.
    vi.setSystemTime(t0 - 60_000);
    appendFileSync(filePath, assistantLine('m2', { credits: 0.5, context_usage_ratio: 0.3 }), 'utf8');

    const afterRollback = readQoderUsage(filePath, false);
    expect(afterRollback?.credits).toBe(0.75);
    expect(afterRollback?.context).toEqual({ usedTokens: 0, percentUsed: 30 });

    // Cache re-anchored to the rolled-back clock: normal throttle applies again within 1s.
    appendFileSync(filePath, assistantLine('m3', { credits: 0.25 }), 'utf8');
    vi.advanceTimersByTime(400);
    expect(readQoderUsage(filePath, false)?.credits).toBe(0.75);
    vi.advanceTimersByTime(700);
    expect(readQoderUsage(filePath, false)?.credits).toBe(1);
  });

  it('invalidates negative session-path miss cache immediately when system wall-clock jumps backward', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-07-01T10:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const configDir = join(root, 'clock-miss');
    const existingProj = join(configDir, 'projects', '-existing');
    mkdirSync(existingProj, { recursive: true });

    // Initial miss populates negative sessionPathCache anchored at t0.
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBeNull();

    // Wall clock steps backward by 60 seconds and the session file is created inside
    // the already-existing project directory (projects/ dir signature stays unchanged).
    vi.setSystemTime(t0 - 60_000);
    const created = join(existingProj, `${SESSION_ID}.jsonl`);
    writeFileSync(created, assistantLine('m1', { credits: 0.3 }), 'utf8');

    // Non-fresh lookup must not remain pinned to null for 61 seconds.
    expect(findQoderSessionJsonlPath(configDir, SESSION_ID)).toBe(created);
  });
});

describe('qoder-usage hardening: numeric overflow fail-closed contracts', () => {
  it('fails closed on unsafe single-field token counts (> MAX_SAFE_INTEGER or Infinity)', () => {
    // 1. Unsafe input_tokens must NOT fabricate in:0 or ratio-only context
    const unsafeInput = parseQoderUsageJsonl(
      '{"type":"assistant","message":{"id":"m1","model":"byok","usage":{"input_tokens":9007199254740992,"output_tokens":100,"context_usage_ratio":0.5}}}',
    );
    expect(unsafeInput.tokens).toBeNull();
    expect(unsafeInput.turnTokens).toBeNull();
    expect(unsafeInput.context).toBeNull();

    // 2. +Infinity from JSON.parse(1e309) on cache_read_input_tokens fails closed and
    //    must not revive an earlier valid context measurement
    const infCacheRead = parseQoderUsageJsonl([
      assistantLine('m_prev', { input_tokens: 500, output_tokens: 20, context_usage_ratio: 0.2 }, 'byok').trim(),
      '{"type":"assistant","message":{"id":"m_bad","model":"byok","usage":{"cache_read_input_tokens":1e309,"output_tokens":10,"context_usage_ratio":0.6}}}',
    ].join('\n'));
    expect(infCacheRead.tokens).toBeNull();
    expect(infCacheRead.turnTokens).toBeNull();
    expect(infCacheRead.context).toBeNull();

    // 3. Unsafe cache_creation_input_tokens fails closed for both tokens and context
    const unsafeCacheCreate = parseQoderUsageJsonl(
      '{"type":"assistant","message":{"id":"m2","model":"byok","usage":{"cache_creation_input_tokens":1e20,"input_tokens":10,"context_usage_ratio":0.3}}}',
    );
    expect(unsafeCacheCreate.tokens).toBeNull();
    expect(unsafeCacheCreate.turnTokens).toBeNull();
    expect(unsafeCacheCreate.context).toBeNull();

    // 4. Unsafe output_tokens fails closed for tokens/turnTokens while keeping valid context
    const unsafeOutput = parseQoderUsageJsonl(
      '{"type":"assistant","message":{"id":"m3","model":"byok","usage":{"input_tokens":100,"output_tokens":9007199254740992,"context_usage_ratio":0.25}}}',
    );
    expect(unsafeOutput.tokens).toBeNull();
    expect(unsafeOutput.turnTokens).toBeNull();
    expect(unsafeOutput.context).toEqual({ usedTokens: 100, percentUsed: 25 });

    // 5. Alias union preserves contextOverflow across merged records
    const mergedOverflow = parseQoderUsageJsonl([
      '{"type":"assistant","message":{"id":"m_alias","model":"byok","usage":{"input_tokens":9007199254740992}}}',
      '{"type":"assistant","message":{"model":"byok","usage":{"request_id":"r_alias","input_tokens":100,"context_usage_ratio":0.4}}}',
      '{"type":"assistant","message":{"id":"m_alias","model":"byok","usage":{"request_id":"r_alias","output_tokens":5}}}',
    ].join('\n'));
    expect(mergedOverflow.tokens).toBeNull();
    expect(mergedOverflow.context).toBeNull();
  });

  it('fails closed on +Infinity and precision-losing credits unless explicitly cleared as non-billable', () => {
    // 1. +Infinity credits (1e309) in Turn 2 must fail-closed the whole session credits
    const infCredits = parseQoderUsageJsonl([
      assistantLine('m1', { credits: 0.5, billable: true }).trim(),
      '{"type":"assistant","message":{"id":"m2","model":"fast","usage":{"credits":1e309,"billable":true}}}',
    ].join('\n'));
    expect(infCredits.credits).toBeUndefined();

    // 2. Large finite credits (>= 1e16 or exceeding safe micro-credits) fail closed
    const hugeFinite = parseQoderUsageJsonl([
      assistantLine('m1', { credits: 0.5, billable: true }).trim(),
      assistantLine('m2', { credits: 1e16, billable: true }).trim(),
    ].join('\n'));
    expect(hugeFinite.credits).toBeUndefined();

    // 3. Two individually safe credit values whose sum exceeds safe micro-credits fail closed
    const sumOverflow = parseQoderUsageJsonl([
      assistantLine('m1', { credits: 5e9, billable: true }).trim(),
      assistantLine('m2', { credits: 5e9, billable: true }).trim(),
    ].join('\n'));
    expect(sumOverflow.credits).toBeUndefined();

    // 4. Explicit billable: false on the overflowing message prevents poisoning valid turns
    const nonBillableInf = parseQoderUsageJsonl([
      assistantLine('m1', { credits: 0.5, billable: true }).trim(),
      '{"type":"assistant","message":{"id":"m2","model":"fast","usage":{"credits":1e309,"billable":false}}}',
    ].join('\n'));
    expect(nonBillableInf.credits).toBe(0.5);

    // 5. Subsequent billable: false clears earlier creditsOverflow on the same message
    const clearedByNonBillable = parseQoderUsageJsonl([
      assistantLine('m1', { credits: 0.5, billable: true }).trim(),
      '{"type":"assistant","message":{"id":"m2","model":"fast","usage":{"credits":1e309,"billable":true}}}',
      '{"type":"assistant","message":{"id":"m2","model":"fast","usage":{"billable":false}}}',
    ].join('\n'));
    expect(clearedByNonBillable.credits).toBe(0.5);

    // 6. Alias union preserves latest creditsOverflow across merged records
    const mergedCreditsOverflow = parseQoderUsageJsonl([
      '{"type":"assistant","message":{"id":"mc1","model":"fast","usage":{"credits":0.2,"billable":true}}}',
      '{"type":"assistant","message":{"model":"fast","usage":{"request_id":"rc1","credits":1e309,"billable":true}}}',
      '{"type":"assistant","message":{"id":"mc1","model":"fast","usage":{"request_id":"rc1","credits":0}}}',
    ].join('\n'));
    expect(mergedCreditsOverflow.credits).toBeUndefined();
  });
});

describe('qoder-usage hardening: meaningful user event turn-boundary detection', () => {
  it('does not reset turnTokens on whitespace-only, empty, malformed, or mixed-whitespace interrupt user arrays', () => {
    const nonTurnArrays: unknown[][] = [
      [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: '   \n\t  ' }],
      [{ type: 'text', text: '' }],
      [{ type: 'text', text: '   ' }],
      [null, {}, { type: 'unknown', value: 123 }],
      ['   '],
      ['[Request interrupted by user]'],
      ['<command-name>/model</command-name>'],
      [{ type: 'resource_link', uri: '   ', name: 'invalid.ts' }],
      [{ type: 'resource', resource: { uri: '', text: 'missing authority' } }],
      [
        { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
        { type: 'text', text: '   ' },
        { type: 'text', text: '[Request interrupted by user for tool use]' },
      ],
    ];

    for (const content of nonTurnArrays) {
      const snap = parseQoderUsageJsonl([
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'real human prompt' } }),
        assistantLine('m1', { input_tokens: 100, output_tokens: 10 }, 'byok').trim(),
        JSON.stringify({ type: 'user', message: { role: 'user', content } }),
      ].join('\n'));
      expect(snap.turnTokens).toEqual({ in: 100, out: 10 });
    }
  });

  it('starts a new turn for substantive text, string, image, document, and resource user content arrays', () => {
    const substantiveArrays: unknown[][] = [
      [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: 'Follow-up human question' }],
      ['Direct string item in array'],
      [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
      [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }],
      [{ type: 'resource_link', uri: 'file:///tmp/a.ts', name: 'a.ts' }],
      [{ type: 'resource', resource: { uri: 'file:///tmp/b.ts', text: 'export const x = 1;' } }],
      [{ type: 'resource_link', uri: '   ', name: 'invalid.ts' }, { type: 'text', text: 'Valid follow-up' }],
      [{ type: 'resource', resource: { uri: '', text: '' } }, 'Valid string after invalid resource'],
    ];

    for (const content of substantiveArrays) {
      const snap = parseQoderUsageJsonl([
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'initial prompt' } }),
        assistantLine('m1', { input_tokens: 100, output_tokens: 10 }, 'byok').trim(),
        JSON.stringify({ type: 'user', message: { role: 'user', content } }),
      ].join('\n'));
      expect(snap.turnTokens).toBeNull();
      expect(snap.tokens?.inputTokens).toBe(100);
    }
  });
});
