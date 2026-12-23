/**
 * cliProcessAliveFromBackend 单测：worker 注入给适配器 isSessionBusy 的
 * 「CLI 宿主进程是否存活」探针。
 *
 * Run: npx vitest run --project unit test/cli-backend-liveness.test.ts
 */
import { describe, it, expect } from 'vitest';
import { spawnTsEval } from './helpers/ts-runner.js';
import { cliProcessAliveFromBackend } from '../src/adapters/cli/backend-liveness.js';
import { pidExistsEpermAlive } from '../src/utils/process-alive.js';

function startSleep(ms: number) {
  // 自包含片段（无仓库 import），用 runtime 感知的 spawnTsEval（见
  // test/helpers/ts-runner.ts：Bun 下 `bun -e`，Node 下 `node --input-type=module -e`）。
  return spawnTsEval(`setTimeout(()=>{},${ms})`, {
    stdio: 'ignore',
  });
}

/**
 * 取一个「刚退出、已被运行时回收、且 kill(pid,0) 确定 ESRCH」的真实 PID。
 *
 * 不能写死 2^22 附近的「大 PID」当假死值：长运行自建 runner 的 pid 计数
 * 回绕（kernel.pid_max = 4194304）后，4_194_300 / 4_194_301 恰好被真实进程
 * 占用（同用户可 signal），两条用例因此确定性失败（master CI run
 * 50313068277 job 155197398996 实证）。
 *
 * 做法：spawn 一个真实子进程 → SIGKILL → 等 'exit'（事件触发时运行时已
 * waitpid 回收，PID 释放）→ 用 kill(pid,0) 复核确为 ESRCH。若复核窗口内
 * PID 已被复用（同用户进程占用 / 其他用户 EPERM），换一个新子进程重试。
 * PID 复用的 TOCTOU 窗口无法在 Unix 上彻底消除（生产代码也明确不做复用
 * 检测），但「刚回收 + 立即复核」把窗口压到微秒级，且与本文件既有
 * 「true while alive, false after exit」用例同一已验证模式。
 */
async function freshDeadPid(): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const child = startSleep(30_000);
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    const pid = child.pid!;
    child.kill('SIGKILL');
    await new Promise<void>((resolve, reject) => {
      child.once('exit', () => resolve());
      child.once('error', reject);
    });

    // 'exit' 后通常已回收；轮询兜底僵尸/回收调度窗口，只接受 ESRCH。
    let confirmedEsrch = false;
    for (let i = 0; i < 20; i += 1) {
      let code: string | undefined;
      try {
        process.kill(pid, 0);
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      if (code === 'ESRCH') {
        confirmedEsrch = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (confirmedEsrch) return pid;
  }
  throw new Error('freshDeadPid: 多次尝试后仍无法取得确定 ESRCH 的 PID');
}

describe('cliProcessAliveFromBackend', () => {
  it('returns undefined when the backend or any pid source is missing', () => {
    expect(cliProcessAliveFromBackend(undefined)).toBeUndefined();
    expect(cliProcessAliveFromBackend(null)).toBeUndefined();
    expect(cliProcessAliveFromBackend({})).toBeUndefined();
    expect(cliProcessAliveFromBackend({ getChildPid: () => undefined })).toBeUndefined();
  });

  it('rejects non-process pid values (0 / negative / fractional / NaN)', () => {
    expect(cliProcessAliveFromBackend({ cliPid: 0 })).toBeUndefined();
    expect(cliProcessAliveFromBackend({ cliPid: -1 })).toBeUndefined();
    expect(cliProcessAliveFromBackend({ cliPid: 1.5 })).toBeUndefined();
    expect(cliProcessAliveFromBackend({ cliPid: Number.NaN })).toBeUndefined();
    expect(cliProcessAliveFromBackend({ getChildPid: () => -100 })).toBeUndefined();
  });

  it('returns false for a pid that does not exist (ESRCH)', async () => {
    // 用刚退出并回收的真实子进程 PID，不写死任何可能被回绕分配到的大 PID
    const deadPid = await freshDeadPid();
    expect(cliProcessAliveFromBackend({ cliPid: deadPid })).toBe(false);
  });

  it('tracks a real child process: true while alive, false after exit', async () => {
    const child = startSleep(30_000);
    await new Promise<void>((res) => child.on('spawn', () => res()));
    const pid = child.pid!;
    expect(cliProcessAliveFromBackend({ cliPid: pid })).toBe(true);

    child.kill('SIGKILL');
    await new Promise<void>((res) => child.on('exit', () => res()));
    expect(cliProcessAliveFromBackend({ cliPid: pid })).toBe(false);
  });

  it('uses getChildPid() when cliPid is not bound (tmux pane path)', async () => {
    const child = startSleep(30_000);
    await new Promise<void>((res) => child.on('spawn', () => res()));
    expect(cliProcessAliveFromBackend({ getChildPid: () => child.pid })).toBe(true);
    child.kill('SIGKILL');
    await new Promise<void>((res) => child.on('exit', () => res()));
    expect(cliProcessAliveFromBackend({ getChildPid: () => child.pid })).toBe(false);
  });

  it('prefers the explicitly bound cliPid over getChildPid()', async () => {
    // 绑定一个已退出的 pid，getChildPid 给出生存 pid 时仍以绑定值为准。
    // 正对照：process.ppid 确实存在（EPERM 也算存在），否则 false 可能只是
    // 两个来源都死了，无法证明「cliPid 优先」。
    const deadPid = await freshDeadPid();
    expect(pidExistsEpermAlive(process.ppid)).toBe(true);
    expect(cliProcessAliveFromBackend({
      cliPid: deadPid,
      getChildPid: () => process.ppid,
    })).toBe(false);
  });
});
