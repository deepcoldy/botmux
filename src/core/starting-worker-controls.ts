import type { ChildProcess } from 'node:child_process';

interface HeldControl {
  key?: string;
  /** 重启类 hold：它在 ready 前尚未登记进 restartCoordinator，但会占住重启槽。 */
  restart?: boolean;
  /** 点完之后才发给会话的消息，停止不能撤它们。 */
  later: string[];
  run: (later: string[]) => void;
  lost: () => void;
}

/** 停止要等会话起来才执行，不是马上按 ^C。 */
export function stopWaitsForStart(ds: { startingWorker?: unknown; firstPromptPending?: boolean }): boolean {
  return !!ds.startingWorker || ds.firstPromptPending === true;
}

/** 等会话进程接好终端的上限；和重启等结果的上限一致。 */
export const STARTING_WORKER_CONTROL_WAIT_MS = 40_000;

/**
 * 会话进程从 fork 到报 ready 之间收到的重启和停止。
 *
 * 这几秒它还没登记运行身份：停止会被它拒收；重启会先占住会话的控制操作，让它的登记被拒，从此起不来，
 * 之后的消息也送不进去。所以先记下，ready 后照先后各做一次；没等到 ready 就如实回报没做成。
 */
export class StartingWorkerControls {
  private held: HeldControl[] = [];
  private timer?: NodeJS.Timeout;

  constructor(readonly worker: ChildProcess) {}

  /** `key` 相同、中间又没来新消息的只留一个。共用一个时限，从最后一次点击算起：几次重启共用一张状态卡，不能有的先报失败。 */
  hold(run: (later: string[]) => void, lost: () => void, key?: string, restart = false): void {
    if (key === undefined || !this.held.some(item => item.key === key && item.later.length === 0)) {
      this.held.push({ key, restart, later: [], run, lost });
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.settle('lost'), STARTING_WORKER_CONTROL_WAIT_MS);
    this.timer.unref?.();
  }

  /** 已有一个等 ready 的重启（还没向 worker 发 IPC、restartCoordinator 也看不到它）。 */
  hasHeldRestart(): boolean {
    return this.held.some(item => item.restart);
  }

  noteInput(turnId: string): void {
    for (const item of this.held) item.later.push(turnId);
  }

  settle(outcome: 'ready' | 'lost'): void {
    clearTimeout(this.timer);
    for (const item of this.held.splice(0)) {
      if (outcome === 'ready') item.run(item.later);
      else item.lost();
    }
  }
}
