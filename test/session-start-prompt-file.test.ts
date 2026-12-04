import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { spawnTsScript } from './helpers/ts-runner.js';

// 行为回归：`botmux session start --headless --prompt-file <path>` 在非交互
// 子进程里曾无条件调用 stdinText() -> readFileSync(0)。当调用方的 stdin 是
// 一个保持打开、迟迟不 EOF 的管道（宿主脚本/守护进程派生）时，进程会永久
// 阻塞在参数解析阶段。这里用一条故意不 end() 的 stdin 管道复现该形状：
// 修复后解析阶段不再读 stdin，进程应在秒级内进入后续启动路径并退出；
// 守卫被摘掉时本用例会在截止时间后杀掉子进程并失败。
it('session start --prompt-file exits promptly while stdin stays open without EOF', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-session-prompt-file-'));
  const promptFile = join(dir, 'prompt.txt');
  writeFileSync(promptFile, '回归探针：请忽略。\n', 'utf8');

  const child = spawnTsScript('src/cli.ts', [
    'session',
    'start',
    '--headless',
    '--bot',
    'cli_regression_probe',
    '--prompt-file',
    promptFile,
    '--json',
  ], {
    env: { ...process.env },
    stdio: 'pipe',
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  let spawnError: Error | undefined;
  child.on('error', (error) => { spawnError = error; });
  // 关键：不调用 child.stdin.end()，模拟保持打开的管道。

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), 15_000);
  });
  const closed = once(child, 'close').then(([code, signal]) => ({ kind: 'close' as const, code, signal }));

  const outcome = await Promise.race([closed, deadline]);
  clearTimeout(timer);

  if (outcome === 'timeout') {
    child.kill('SIGKILL');
    throw new Error(
      `session start --prompt-file hung while stdin stayed open (spawnError=${spawnError?.message ?? 'none'}). `
      + `stdout=${stdout.slice(0, 400)} stderr=${stderr.slice(0, 800)}`,
    );
  }

  child.stdin?.destroy();
  // 进程是自行退出的（拿到了退出码），而不是被截止时间杀掉。假 bot 在围栏
  // HOME 中不存在，后续 headless 启动快速失败，退出码非 0；本用例守的是
  // “不在解析阶段挂起”，不断言具体失败原因。
  expect(outcome.code).not.toBeNull();
  expect(outcome.code).not.toBe(0);
}, 30_000);
