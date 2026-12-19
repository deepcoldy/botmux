import './helpers/require-fenced-data-dir.js';

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { parseSessionCommandForTest } from '../src/cli/session-command.js';

// Keep the real filesystem and spy on reads so the parser cannot hide a stdin
// read behind an in-memory fixture. Both runners execute the same regression.
// 守的行为：`session start --prompt-file <path>` 的参数解析不得再读取 stdin。
// 旧实现无条件执行 `one(rest, '--prompt') ?? stdinText()`，而 stdinText() 会
// 同步 readFileSync(0)；在 Bun 下 stdin 是保持打开的管道时该调用永久阻塞
// （真实子进程形状的双引擎回归见 session-start-prompt-file.test.ts）。
vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
  };
});

import * as fs from 'node:fs';

afterEach(() => {
  vi.mocked(fs.readFileSync).mockClear();
});

it('does not read stdin (fd 0) when --prompt-file is provided', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-prompt-parse-'));
  const promptFile = join(dir, 'prompt.txt');
  writeFileSync(promptFile, 'prompt body\n', 'utf8');

  const parsed = parseSessionCommandForTest([
    'start', '--headless', '--bot', 'cli_probe',
    '--prompt-file', promptFile, '--json',
  ]);

  expect(parsed.ok).toBe(true);
  if (!parsed.ok || parsed.kind !== 'start') throw new Error(`unexpected parse result: ${JSON.stringify(parsed)}`);
  expect(parsed.promptFile).toBe(promptFile);
  expect(parsed.prompt).toBe('');

  const readCalls = vi.mocked(fs.readFileSync).mock.calls;
  const stdinReads = readCalls.filter(call => call[0] === 0);
  expect(stdinReads).toHaveLength(0);

  // 正对照：mock 保留真实实现，能读到夹具文件且调用被记录。
  expect(fs.readFileSync(promptFile, 'utf8')).toBe('prompt body\n');
  expect(vi.mocked(fs.readFileSync).mock.calls.some(call => call[0] === promptFile)).toBe(true);
});

it('the legacy form without --prompt-file still touches fd 0 via stdinText', () => {
  // 方向相反的正对照：没有 --prompt-file/--prompt 时仍走 stdinText()，
  // 证明上一个用例不是因为 mock 未接线而恒绿。
  parseSessionCommandForTest(['start', '--headless', '--bot', 'cli_probe', '--json']);
  expect(vi.mocked(fs.readFileSync).mock.calls.some(call => call[0] === 0)).toBe(true);
});
