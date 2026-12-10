// Decides, per incident class, whether bugfix-bot repairs on its own or asks a
// human. The rule is: automate only what is deterministic and verifiable;
// anything whose outcome is uncertain, irreversible, or needs a console the
// bot cannot reach goes to a human with one concrete next step.
import type { BugfixCategory } from './protocol.js';
import type { BugfixAutoRemediationConfig } from '../../global-config.js';

export type RemediationAction =
  /** Restart one stalled daemon via the supervisor; verified by a fresh heartbeat. */
  | 'restart_bot'
  /** Isolated-worktree agent fix + robustness gates + automatic PR. */
  | 'code_fix'
  /** Nothing to do locally and nothing for a human to do (FYI). */
  | 'none'
  /** Needs a human decision or a console the bot cannot reach. */
  | 'human';

export interface RemediationPlan {
  action: RemediationAction;
  /** Why a human is needed, or why no action is taken. */
  reason: string;
  /** The single concrete step a human should take (for `human`). */
  humanStep?: string;
}

/** A stack frame (`at fn (path:line:col)` / `at path:line:col`) pointing into
 *  BotMux's own code. Samples are whitespace-collapsed, so frames are matched
 *  inline; a bare `src/x.ts:12` echoed from user text is not a frame. */
const BOTMUX_FRAME = /(?:^|\s)at (?:[\w$.<>[\] ]{1,120} \()?(?:[^\s()]*\/)?(?:dist|src)\/[\w./-]+\.(?:js|ts|mjs):\d+:\d+\)?/;

export function hasBotmuxStackFrame(samples: readonly string[]): boolean {
  return samples.some(sample => BOTMUX_FRAME.test(sample));
}

const HUMAN: Partial<Record<BugfixCategory, { reason: string; step: string }>> = {
  submit_unconfirmed: {
    reason: '无法从外部确定这条输入是否已被执行，自动重发可能导致重复执行。',
    step: '打开该会话的 Web 终端确认输入是否已执行；未执行再重发。',
  },
  permission: {
    reason: '需要在飞书开发者后台开通权限或调整通讯录范围，bugfix-bot 无法代办。',
    step: '按证据中的缺失项到开发者后台开通权限并重新发布应用。',
  },
  host_disk: {
    reason: '磁盘写满的占用方需要人判断能否删除，自动删除不可逆。',
    step: '执行 df -h 与 du -sh ~/.botmux/* 找出占用并清理。',
  },
  fixed_upstream: {
    reason: '已有上游修复，升级属于部署变更，需要选择时机。',
    step: '在低峰期升级 botmux 并重启。',
  },
};

/**
 * Automatic daemon restart is an autonomous process action, so per the merge
 * standard (§3.2c) its switch defaults OFF: an operator must explicitly run
 * `botmux bugfix-bot auto on` (which writes `autoRemediation.enabled = true`).
 * `restartStalledDaemon: false` is a finer-grained kill switch even when the
 * master is on. `auto off` (enabled === false) is the global kill switch that
 * also blocks the independently-opted-in code fix at execution time.
 */
export function restartAutoAllowed(config: BugfixAutoRemediationConfig | undefined): boolean {
  return config?.enabled === true && config.restartStalledDaemon !== false;
}

/** The serialized execution point rejected a restart before any stop/start
 *  command was issued. Remediator uses this type (not error text) to roll back
 *  the pre-allocated circuit-breaker ledger entry. */
export class RestartNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestartNotAllowedError';
  }
}

export function planRemediation(input: {
  category: BugfixCategory;
  samples: readonly string[];
  config: BugfixAutoRemediationConfig | undefined;
}): RemediationPlan {
  const masterOff = input.config?.enabled === false;
  const codeFixReady = !masterOff && input.config?.codeFix?.enabled === true && !!input.config.codeFix.repoDir
    && input.config.codeFix.agentIsolation === 'external'
    && (input.config.codeFix.confinedRunnerCommand?.length ?? 0) > 0
    && (input.config.codeFix.agentCommand?.length ?? 0) > 0;
  switch (input.category) {
    case 'daemon_stalled':
      if (restartAutoAllowed(input.config)) {
        return { action: 'restart_bot', reason: '进程存活但事件循环卡住，重启是确定且可验证的恢复手段。' };
      }
      return { action: 'human', reason: '自动重启未开启（默认关闭，需 `botmux bugfix-bot auto on`）。', humanStep: '执行 botmux stop-bot <name> 后再 start-bot <name>，或运行 botmux bugfix-bot auto on 开启自动重启。' };
    case 'upstream_overload':
      return { action: 'none', reason: '上游模型服务问题，本地无可修复项，已有续跑与切换机制处理。' };
    case 'daemon_crash':
    case 'unhandled_rejection':
    case 'unknown_error': {
      if (!hasBotmuxStackFrame(input.samples)) {
        return { action: 'human', reason: '证据中没有指向 BotMux 代码的堆栈，无法确定缺陷位置。', humanStep: '结合证据与模型诊断排查，必要时补充日志。' };
      }
      if (!codeFixReady) {
        return { action: 'human', reason: '代码级缺陷，但未配置自动修复（仓库与 Agent）。', humanStep: '执行 botmux bugfix-bot autofix enable 配置自动修复，或手动修复。' };
      }
      return { action: 'code_fix', reason: '堆栈指向 BotMux 代码，交给隔离工作树中的 Agent 修复并经门禁验证。' };
    }
    default: {
      const human = HUMAN[input.category];
      return { action: 'human', reason: human?.reason ?? '需要人工判断。', ...(human ? { humanStep: human.step } : {}) };
    }
  }
}
