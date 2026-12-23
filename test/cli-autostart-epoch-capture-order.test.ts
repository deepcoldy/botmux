/**
 * Wiring tripwire for #5070 follow-up (review R1): the macOS autostart
 * launch-target epoch claim must be captured at the EARLIEST point of the
 * start/restart command entry, before any asynchronous preflight.
 *
 * Why a source-order guard instead of a behaviour test: the bug is purely WHEN
 * cli.ts reads the epoch. `cmdStart`/`cmdRestart` are process entry points with
 * long preflight (deployment verification, dependency install, credential
 * probes) that cannot be driven deterministically under both Vitest and Bun
 * without a heavyweight CLI harness. The autostart guard itself is already
 * behaviour-tested (see macos-autostart-refresh-epoch.test.ts); this guard pins
 * the wiring invariant that feeds it a genuinely early claim. Moving the read
 * below the first `await` lets an in-flight old process observe the epoch a
 * newer process advanced to, so the stale-epoch check silently stops firing.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cliPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
const CLAIM_CALL = 'readAutostartLaunchTargetEpoch(CONFIG_DIR)';

function functionBody(source: string, name: string): string {
  const signature = `async function ${name}(`;
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`missing function ${name}`);
  const brace = source.indexOf('{', start);
  if (brace < 0) throw new Error(`missing body for ${name}`);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(brace + 1, i);
    }
  }
  throw new Error(`unbalanced braces for ${name}`);
}

describe('macOS autostart epoch claim is captured before preflight awaits', () => {
  // 源码结构护栏(K3)：只能读 cli.ts 源码顺序——要守的不变量是「epoch 快照先于命令入口的
  // 首个 await」，这是跨进程代际判定成立的前提；纯行为测试无法在双引擎下确定性驱动
  // 部署/依赖/凭证预检的长 await。把读取挪到任一 await 之后该用例即红。
  it('cmdStart captures the epoch before its first await', () => {
    const body = functionBody(readFileSync(cliPath, 'utf8'), 'cmdStart');
    const claimAt = body.indexOf(CLAIM_CALL);
    const firstAwait = body.indexOf('await ');
    expect(claimAt, 'cmdStart must capture the epoch').toBeGreaterThanOrEqual(0);
    expect(firstAwait, 'cmdStart must have an await').toBeGreaterThanOrEqual(0);
    expect(claimAt, 'epoch capture must precede the first await').toBeLessThan(firstAwait);
  });

  // 源码结构护栏(K3)：同 cmdStart，守 cmdRestart 入口的 epoch 快照时序。
  it('cmdRestart captures the epoch before its first await', () => {
    const body = functionBody(readFileSync(cliPath, 'utf8'), 'cmdRestart');
    const claimAt = body.indexOf(CLAIM_CALL);
    const firstAwait = body.indexOf('await ');
    expect(claimAt, 'cmdRestart must capture the epoch').toBeGreaterThanOrEqual(0);
    expect(firstAwait, 'cmdRestart must have an await').toBeGreaterThanOrEqual(0);
    expect(claimAt, 'epoch capture must precede the first await').toBeLessThan(firstAwait);
  });
});
