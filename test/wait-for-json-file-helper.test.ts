import { describe, it, expect, afterEach, vi } from 'vitest';
import { closeSync, mkdtempSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForFileContent, waitForJsonFile } from './helpers/wait-for-json-file.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'wait-json-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

// 在 fake timer 下排空全部定时器直到目标 promise settle。交给 vi 自己按到期时间
// 调度（runAllTimersAsync 会递归推进并 flush 微任务），不写死 helper 的私有轮询间隔
// DEFAULT_INTERVAL_MS——把它从 20 改成 40 用例同样通过，测试不复制内部节拍。
async function settle(p: Promise<unknown>): Promise<void> {
  await vi.runAllTimersAsync();
  await p; // 此刻 helper 已因成功 resolve 或 deadline/shouldStop 而结束
}

describe('waitForJsonFile', () => {
  it('returns parsed JSON from an already-complete file', async () => {
    const f = join(tmp(), 'ready.json');
    const payload = { ok: true, n: 1 };
    writeFileSync(f, JSON.stringify(payload));
    await expect(waitForJsonFile<typeof payload>(f, { timeoutMs: 200 })).resolves.toEqual(payload);
  });

  it('parses valid falsy JSON values as successful reads', async () => {
    const dir = tmp();
    const cases = [
      ['false.json', 'false', false],
      ['zero.json', '0', 0],
      ['null.json', 'null', null],
    ] as const;
    for (const [name, raw, expected] of cases) {
      const file = join(dir, name);
      writeFileSync(file, raw);
      await expect(waitForJsonFile(file, { timeoutMs: 200 })).resolves.toBe(expected);
    }
  });

  // 回归 #3692：文件被 create/truncate 后 existsSync 立即为真，但内容尚未写完。
  // 直接 read/parse 会在这一刻读到空文件抛 EOF；helper 必须重试到内容完整。
  // 用 fake timer + 推进到 settle，不依赖真实 event-loop 调度顺序或轮询间隔常量。
  it('retries through the create→write window when the file exists empty first (fake timers)', async () => {
    vi.useFakeTimers();
    const f = join(tmp(), 'empty-first.json');
    writeFileSync(f, '');
    const payload = { prompt: '<botmux_routing>', snapshot: 'send' };
    setTimeout(() => writeFileSync(f, JSON.stringify(payload)), 60);
    const done = waitForJsonFile<typeof payload>(f, { timeoutMs: 2_000 });
    await settle(done);
    await expect(done).resolves.toEqual(payload);
  });

  it('retries when the file briefly holds truncated (unclosed) JSON (fake timers)', async () => {
    vi.useFakeTimers();
    const f = join(tmp(), 'truncated.json');
    const full = JSON.stringify({ a: 1, b: 2 });
    writeFileSync(f, full.slice(0, 5));
    setTimeout(() => writeFileSync(f, full), 60);
    const done = waitForJsonFile<{ a: number; b: number }>(f, { timeoutMs: 2_000 });
    await settle(done);
    await expect(done).resolves.toEqual({ a: 1, b: 2 });
  });

  it('waits for delayed file creation and parses complete JSON', async () => {
    const file = join(tmp(), 'delayed.json');
    const timer = setTimeout(() => {
      writeFileSync(file, JSON.stringify({ ready: true, count: 3 }));
    }, 60);
    try {
      const result = await waitForJsonFile<{ ready: boolean; count: number }>(file, {
        timeoutMs: 2_000,
        intervalMs: 15,
      });
      expect(result).toEqual({ ready: true, count: 3 });
    } finally {
      clearTimeout(timer);
    }
  });

  it('recovers across an empty file, partial JSON, then complete JSON', async () => {
    const file = join(tmp(), 'racy.json');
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
      const result = await waitForJsonFile<{ phase: string; ok: boolean }>(file, {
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

  // read/parse 必须先于 shouldStop：生产方已退出但完整结果已落盘时仍要成功，不能丢结果。
  it('returns the complete file even when the producer already exited (shouldStop=true)', async () => {
    const f = join(tmp(), 'complete-then-stop.json');
    const payload = { prompt: '<botmux_routing>', snapshot: 'transcript' };
    writeFileSync(f, JSON.stringify(payload));
    await expect(
      waitForJsonFile<typeof payload>(f, { timeoutMs: 1_000, shouldStop: () => true }),
    ).resolves.toEqual(payload);
  });

  // P2 回归（#3693 二轮）：writer 在 deadline 临近时写完，循环因到期退出后的 final read
  // 必须兜住，不能「抛超时但文件其实已完整」。用 fake timer 推进到 settle，不写死轮询
  // 间隔或推进次数（与 DEFAULT_INTERVAL_MS 解耦）：writer 在 45ms 写完、deadline 50ms 到期，
  // helper 退出 while 后的 final read 命中完整 JSON。
  it('still returns the result when the writer finishes just before the deadline (fake timers)', async () => {
    vi.useFakeTimers();
    const f = join(tmp(), 'deadline-edge.json');
    writeFileSync(f, '');
    const payload = { ok: 1 };
    setTimeout(() => writeFileSync(f, JSON.stringify(payload)), 45);
    const done = waitForJsonFile<typeof payload>(f, { timeoutMs: 50 });
    await settle(done);
    await expect(done).resolves.toEqual(payload);
  });

  it('rejects when the file never appears, distinguishing "never created" in the message', async () => {
    await expect(waitForJsonFile(join(tmp(), 'missing.json'), { timeoutMs: 40 }))
      .rejects.toThrow(/文件始终未创建/);
  });

  it('distinguishes "appeared but never parseable" from "never created"', async () => {
    const f = join(tmp(), 'never-complete.json');
    writeFileSync(f, '');
    await expect(waitForJsonFile(f, { timeoutMs: 60, shouldStop: () => true }))
      .rejects.toThrow(/文件已出现但内容始终无法完整解析/);
  });

  it('fails with byte count, parse error, and lazy diagnostics for an empty file', async () => {
    const file = join(tmp(), 'stuck-empty.json');
    closeSync(openSync(file, 'w'));

    await expect(
      waitForJsonFile(file, {
        timeoutMs: 120,
        intervalMs: 15,
        diagnostics: () => 'worker stderr: exited early',
      }),
    ).rejects.toThrow(
      /等待 120ms 超时[\s\S]*last observed 0 bytes \(""\); parse error: [\s\S]*worker stderr: exited early/,
    );
  });

  it('surfaces content preview, parse error, and static diagnostics for invalid JSON', async () => {
    const file = join(tmp(), 'broken.json');
    writeFileSync(file, '{"broken":');

    await expect(
      waitForJsonFile(file, {
        timeoutMs: 80,
        intervalMs: 15,
        diagnostics: 'static-context-line',
      }),
    ).rejects.toThrow(
      /last observed 10 bytes \("\{\\"broken\\":\"\); parse error: [\s\S]*static-context-line/,
    );
  });

  it('reports <missing> when the file never appears and tolerates throwing diagnostics', async () => {
    const file = join(tmp(), 'never-created.json');

    await expect(
      waitForJsonFile(file, {
        timeoutMs: 60,
        intervalMs: 15,
        diagnostics: () => { throw new Error('diag boom'); },
      }),
    ).rejects.toThrow(/last observed <missing>[\s\S]*<diagnostics failed: diag boom>/);
  });

  it('reports the final missing observation instead of stale partial JSON', async () => {
    const file = join(tmp(), 'removed-before-stop.json');
    writeFileSync(file, '{"partial":');

    await expect(
      waitForJsonFile(file, {
        timeoutMs: 1_000,
        shouldStop: () => {
          rmSync(file);
          return true;
        },
      }),
    ).rejects.toThrow(/last observed <missing>/);
  });

  // P3 回归（#3693 一轮）：用可控 timer 钉住「提前停止」。shouldStop 立即为真时 helper
  // 在第一轮 read 后就 break、根本不该安排轮询 setTimeout——断言 spy 零调用，不依赖
  // 墙钟，CI 调度停顿也不会让它 flake。删掉 shouldStop 守卫后 helper 会走到 sleep，
  // setTimeout 被调用，本用例即咬红。
  it('stops early on shouldStop without scheduling any poll timer (fake timers)', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const f = join(tmp(), 'stopped.json');
    writeFileSync(f, '');
    await expect(waitForJsonFile(f, { timeoutMs: 3_000, shouldStop: () => true }))
      .rejects.toThrow(/读到完整 JSON/);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  // shouldStop 每轮最多调一次，提前停止的失败诊断复用记录值，不重复回调。
  it('invokes shouldStop at most once on the early-stop path', async () => {
    const f = join(tmp(), 'once.json');
    writeFileSync(f, '');
    let calls = 0;
    await expect(waitForJsonFile(f, { timeoutMs: 100, shouldStop: () => { calls++; return true; } }))
      .rejects.toThrow(/读到完整 JSON/);
    expect(calls).toBe(1);
  });

  it('stops early with diagnostics, but final-reads a file written as shouldStop flips', async () => {
    const dir = tmp();
    const missing = join(dir, 'early-stop.json');
    let exited = false;
    const timer = setTimeout(() => { exited = true; }, 40);
    try {
      await expect(
        waitForJsonFile(missing, {
          timeoutMs: 5_000,
          intervalMs: 15,
          shouldStop: () => exited,
          diagnostics: () => 'child exited with code 1',
        }),
      ).rejects.toThrow(/生产方已停止等待[\s\S]*last observed <missing>[\s\S]*child exited with code 1/);
    } finally {
      clearTimeout(timer);
    }

    // Writer finishes right as shouldStop flips to true: final read succeeds.
    const racing = join(dir, 'write-then-exit.json');
    let checks = 0;
    const result = await waitForJsonFile<{ ok: boolean }>(racing, {
      timeoutMs: 2_000,
      intervalMs: 15,
      shouldStop: () => {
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

  // 永久错误（路径是目录）在第一次 read 就抛，根本不安排轮询 sleep。用 fake timers +
  // spy 断言零定时器，替代墙钟 <1000ms，避免 CI 调度停顿误红。
  it('throws immediately on EISDIR without scheduling any poll timer (fake timers)', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const dir = join(tmp(), 'actually-a-directory');
    mkdirSync(dir);
    await expect(waitForJsonFile(dir, { timeoutMs: 2_000 })).rejects.toThrow(/EISDIR|目录|directory/i);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  // ENOTDIR 不经 existsSync 预检（已移除），直接 read 就暴露并立即失败；同样零轮询。
  it('throws immediately on ENOTDIR without scheduling any poll timer (fake timers)', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const blocker = join(tmp(), 'regular-file');
    writeFileSync(blocker, 'x');
    const enotdir = join(blocker, 'child.json');
    await expect(waitForJsonFile(enotdir, { timeoutMs: 2_000 })).rejects.toThrow(/ENOTDIR/);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });
});

describe('waitForFileContent', () => {
  it('waits for non-empty content when no expectation is given', async () => {
    const file = join(tmp(), 'out.txt');
    closeSync(openSync(file, 'w'));
    const timer = setTimeout(() => {
      writeFileSync(file, 'unset');
    }, 50);
    try {
      const content = await waitForFileContent(file, { timeoutMs: 2_000, intervalMs: 15 });
      expect(content).toBe('unset');
    } finally {
      clearTimeout(timer);
    }
  });

  it('waits for exact string match and surfaces last observed on mismatch timeout (zmx shape)', async () => {
    const dir = tmp();
    const ready = join(dir, 'ready');
    writeFileSync(ready, 'partial');
    const timer = setTimeout(() => {
      writeFileSync(ready, 'nonce-123\n');
    }, 50);
    try {
      const matched = await waitForFileContent(ready, 'nonce-123\n', {
        timeoutMs: 2_000,
        intervalMs: 10,
      });
      expect(matched).toBe('nonce-123\n');
    } finally {
      clearTimeout(timer);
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
      /Timed out waiting for .*wrong to equal "expected-value\\n" after 80ms; last observed "unexpected-value"\nextra-diag/,
    );
  });

  it('supports custom predicates and reports <missing> or last observed on timeout', async () => {
    const dir = tmp();
    const log = join(dir, 'stream.txt');
    writeFileSync(log, 'line-1\n');
    const timer = setTimeout(() => {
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
      clearTimeout(timer);
    }

    await expect(
      waitForFileContent(log, text => text.includes('never'), { timeoutMs: 60, intervalMs: 15 }),
    ).rejects.toThrow(/to satisfy content predicate after 60ms; last observed "line-1\\nline-2\\n"/);

    const missing = join(dir, 'absent.txt');
    await expect(
      waitForFileContent(missing, { timeoutMs: 60, intervalMs: 15 }),
    ).rejects.toThrow(/to be non-empty after 60ms; last observed <missing>/);
  });

  it('final-reads content written just before the deadline (fake timers)', async () => {
    vi.useFakeTimers();
    const file = join(tmp(), 'deadline-edge.txt');
    writeFileSync(file, '');
    setTimeout(() => writeFileSync(file, 'ready'), 45);
    const done = waitForFileContent(file, 'ready', { timeoutMs: 50 });
    await settle(done);
    await expect(done).resolves.toBe('ready');
  });
});
