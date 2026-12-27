import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readJsonFile,
  readNonEmptyFile,
  waitForFileContent,
  waitForJson,
} from './helpers/wait-for-json.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wait-for-json-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('readJsonFile', () => {
  it('returns undefined for missing, empty, or truncated JSON files', () => {
    const dir = makeTempDir();
    const missing = join(dir, 'missing.json');
    const empty = join(dir, 'empty.json');
    const truncated = join(dir, 'truncated.json');

    writeFileSync(empty, '');
    writeFileSync(truncated, '{"ok": tru');

    expect(readJsonFile(missing)).toBeUndefined();
    expect(readJsonFile(empty)).toBeUndefined();
    expect(readJsonFile(truncated)).toBeUndefined();
  });

  it('parses valid JSON including falsy values', () => {
    const dir = makeTempDir();
    const obj = join(dir, 'obj.json');
    const falsy = join(dir, 'false.json');
    const zero = join(dir, 'zero.json');
    const nil = join(dir, 'null.json');

    writeFileSync(obj, JSON.stringify({ status: 0, items: ['a', 'b'] }));
    writeFileSync(falsy, 'false');
    writeFileSync(zero, '0');
    writeFileSync(nil, 'null');

    expect(readJsonFile<{ status: number; items: string[] }>(obj)).toEqual({ status: 0, items: ['a', 'b'] });
    expect(readJsonFile<boolean>(falsy)).toBe(false);
    expect(readJsonFile<number>(zero)).toBe(0);
    expect(readJsonFile<null>(nil)).toBeNull();
  });

  it('rethrows non-ENOENT filesystem errors', () => {
    const dir = makeTempDir();
    const subdir = join(dir, 'subdir');
    mkdirSync(subdir);
    expect(() => readJsonFile(subdir)).toThrow();
  });
});

describe('waitForJson', () => {
  it('waits for delayed file creation and parses complete JSON', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'delayed.json');
    const timer = setTimeout(() => {
      writeFileSync(file, JSON.stringify({ ready: true, count: 3 }));
    }, 60);
    try {
      const result = await waitForJson<{ ready: boolean; count: number }>(file, {
        timeoutMs: 2_000,
        intervalMs: 15,
      });
      expect(result).toEqual({ ready: true, count: 3 });
    } finally {
      clearTimeout(timer);
    }
  });

  it('recovers across truncate-create empty file -> partial JSON -> complete JSON', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'racy.json');
    // Simulate O_TRUNC create before payload bytes land.
    closeSync(openSync(file, 'w'));
    const t1 = setTimeout(() => {
      writeFileSync(file, '{"phase":"half');
    }, 45);
    const t2 = setTimeout(() => {
      writeFileSync(file, JSON.stringify({ phase: 'complete', ok: true }));
    }, 110);
    const diagnostics = vi.fn(() => 'should not be called on success');
    try {
      const result = await waitForJson<{ phase: string; ok: boolean }>(file, {
        timeoutMs: 2_000,
        intervalMs: 15,
        diagnostics,
      });
      expect(result).toEqual({ phase: 'complete', ok: true });
      expect(diagnostics).not.toHaveBeenCalled();
    } finally {
      clearTimeout(t1);
      clearTimeout(t2);
    }
  });

  it('fails in bounded time with byte count, parse error, and diagnostics when an empty file never completes', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'stuck-empty.json');
    closeSync(openSync(file, 'w'));

    const startedAt = Date.now();
    await expect(
      waitForJson(file, {
        timeoutMs: 120,
        intervalMs: 15,
        diagnostics: () => 'worker stderr: exited early',
      }),
    ).rejects.toThrow(
      /Timed out waiting for valid JSON[\s\S]*last observed 0 bytes \(""\); parse error: [\s\S]*worker stderr: exited early/,
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('surfaces last observed byte count, content preview, parse error, and static diagnostics for invalid JSON', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{"broken":');

    await expect(
      waitForJson(file, {
        timeoutMs: 80,
        intervalMs: 15,
        diagnostics: 'static-context-line',
      }),
    ).rejects.toThrow(
      /last observed 10 bytes \("\{\\"broken\\":\"\); parse error: [\s\S]*static-context-line/,
    );
  });

  it('reports <missing> when the file never appears and tolerates throwing diagnostics', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'never-created.json');

    await expect(
      waitForJson(file, {
        timeoutMs: 60,
        intervalMs: 15,
        diagnostics: () => { throw new Error('diag boom'); },
      }),
    ).rejects.toThrow(/last observed <missing>[\s\S]*<diagnostics failed: diag boom>/);
  });

  it('stops early when stopWhen becomes true, but still captures a file written right before stop', async () => {
    const dir = makeTempDir();
    const missing = join(dir, 'early-stop.json');
    let exited = false;
    const t = setTimeout(() => { exited = true; }, 40);
    const startedAt = Date.now();
    try {
      await expect(
        waitForJson(missing, {
          timeoutMs: 5_000,
          intervalMs: 15,
          stopWhen: () => exited,
          diagnostics: () => 'child exited with code 1',
        }),
      ).rejects.toThrow(/Stopped waiting for valid JSON[\s\S]*last observed <missing>[\s\S]*child exited with code 1/);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      clearTimeout(t);
    }

    // Writer finishes right as stopWhen flips to true: final read succeeds.
    const racing = join(dir, 'write-then-exit.json');
    let checks = 0;
    const result = await waitForJson<{ ok: boolean }>(racing, {
      timeoutMs: 2_000,
      intervalMs: 15,
      stopWhen: () => {
        checks++;
        if (checks === 1) {
          writeFileSync(racing, JSON.stringify({ ok: true }));
          return true;
        }
        return false;
      },
    });
    expect(result).toEqual({ ok: true });
  });
});

describe('readNonEmptyFile', () => {
  it('returns undefined for missing or empty files and returns text once non-empty', () => {
    const dir = makeTempDir();
    const missing = join(dir, 'missing.txt');
    const empty = join(dir, 'empty.txt');
    const filled = join(dir, 'filled.txt');

    writeFileSync(empty, '');
    writeFileSync(filled, 'hello\n');

    expect(readNonEmptyFile(missing)).toBeUndefined();
    expect(readNonEmptyFile(empty)).toBeUndefined();
    expect(readNonEmptyFile(filled)).toBe('hello\n');
  });

  it('rethrows non-ENOENT filesystem errors', () => {
    const dir = makeTempDir();
    const subdir = join(dir, 'dir');
    mkdirSync(subdir);
    expect(() => readNonEmptyFile(subdir)).toThrow();
  });
});

describe('waitForFileContent', () => {
  it('waits for non-empty content when no expectation is given', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'out.txt');
    closeSync(openSync(file, 'w'));
    const t = setTimeout(() => {
      writeFileSync(file, 'unset');
    }, 50);
    try {
      const content = await waitForFileContent(file, { timeoutMs: 2_000, intervalMs: 15 });
      expect(content).toBe('unset');
    } finally {
      clearTimeout(t);
    }
  });

  it('waits for exact string match and surfaces last observed on mismatch timeout (zmx shape)', async () => {
    const dir = makeTempDir();
    const ready = join(dir, 'ready');
    writeFileSync(ready, 'partial');
    const t = setTimeout(() => {
      writeFileSync(ready, 'nonce-123\n');
    }, 50);
    try {
      const matched = await waitForFileContent(ready, 'nonce-123\n', {
        timeoutMs: 2_000,
        intervalMs: 10,
      });
      expect(matched).toBe('nonce-123\n');
    } finally {
      clearTimeout(t);
    }

    const wrong = join(dir, 'wrong');
    writeFileSync(wrong, 'unexpected-value');
    await expect(
      waitForFileContent(wrong, 'expected-value\n', {
        timeoutMs: 80,
        intervalMs: 10,
        diagnostics: 'extra-diag',
      }),
    ).rejects.toThrow(
      /Timed out waiting for .*wrong to contain "expected-value\\n"; last observed "unexpected-value"\nextra-diag/,
    );
  });

  it('supports custom predicates and reports <missing> or last observed on timeout', async () => {
    const dir = makeTempDir();
    const log = join(dir, 'stream.txt');
    writeFileSync(log, 'line-1\n');
    const t = setTimeout(() => {
      writeFileSync(log, 'line-1\nline-2\n');
    }, 50);
    try {
      const value = await waitForFileContent(
        log,
        text => text.trim().split('\n').length >= 2,
        { timeoutMs: 2_000, intervalMs: 15 },
      );
      expect(value).toBe('line-1\nline-2\n');
    } finally {
      clearTimeout(t);
    }

    await expect(
      waitForFileContent(log, text => text.includes('never'), { timeoutMs: 60, intervalMs: 15 }),
    ).rejects.toThrow(/to satisfy content predicate; last observed "line-1\\nline-2\\n"/);

    const missing = join(dir, 'absent.txt');
    await expect(
      waitForFileContent(missing, { timeoutMs: 60, intervalMs: 15 }),
    ).rejects.toThrow(/to be non-empty; last observed <missing>/);
  });
});
