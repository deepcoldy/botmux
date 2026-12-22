// Stateful remediation: turns a policy decision into an action, guards it
// with circuit breakers, verifies the result, and produces exactly one report
// per incident. All bookkeeping lives in the watcher's persisted state so a
// supervisor restart neither repeats an action nor loses its report.
import type { BugfixCategory, BugfixIncident, BugfixRemediation } from './protocol.js';
import { RestartNotAllowedError, type RemediationPlan } from './remediation-policy.js';
import type { CodeFixResult } from './code-fix/pipeline.js';
import type { DaemonDescriptorSnapshot } from './liveness.js';

export interface RemediationTask {
  id: string;
  signature: string;
  category: BugfixCategory;
  action: 'restart_bot' | 'code_fix';
  status: 'running' | 'verifying' | 'done';
  startedAt: number;
  botAppId?: string;
  /** When the restart command finished: only a heartbeat after this proves the new process runs. */
  restartedAt?: number;
  verifyUntil?: number;
  /** Snapshot so the report survives signature eviction. */
  incident: BugfixIncident;
  result?: BugfixRemediation;
  reported?: boolean;
}

export interface RemediationState {
  tasks: Record<string, RemediationTask>;
  restarts: { botAppId: string; at: number }[];
  codeFixes: { signature: string; at: number; outcome?: string; url?: string; branch?: string }[];
}

export function emptyRemediationState(): RemediationState {
  return { tasks: {}, restarts: [], codeFixes: [] };
}

export interface RemediatorLimits {
  restartsPerBotWindowMs: number;
  maxRestartsPerBotWindow: number;
  maxRestartsPerHour: number;
  restartVerifyMs: number;
  codeFixDedupeMs: number;
  maxCodeFixesPerDay: number;
}

export const DEFAULT_REMEDIATOR_LIMITS: RemediatorLimits = {
  restartsPerBotWindowMs: 6 * 60 * 60_000,
  maxRestartsPerBotWindow: 2,
  maxRestartsPerHour: 3,
  restartVerifyMs: 3 * 60_000,
  codeFixDedupeMs: 7 * 24 * 60 * 60_000,
  maxCodeFixesPerDay: 2,
};

export interface RemediatorDeps {
  now: () => number;
  restartBot: (botAppId: string) => Promise<void>;
  runCodeFix: (incident: BugfixIncident, signal: AbortSignal) => Promise<CodeFixResult>;
  log: (message: string) => void;
  /** Persist right after an async action settles, so a supervisor restart
   *  before the next tick cannot lose a finished result (e.g. a PR URL). */
  onSettled?: () => void;
}

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export type StartDecision =
  | { started: true }
  | { started: false; remediation: BugfixRemediation };

export class Remediator {
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly deps: RemediatorDeps,
    private limits: RemediatorLimits,
    private readonly signal: AbortSignal,
  ) {}

  /** Apply operator-configurable limits that may change between ticks
   *  (e.g. codeFix.maxPerDay via `bugfix-bot autofix enable`). */
  updateLimits(partial: Partial<RemediatorLimits>): void {
    this.limits = { ...this.limits, ...partial };
  }

  /** A task left `running` by a previous supervisor process can never finish:
   *  report it to a human instead of silently dropping it. */
  recoverInterrupted(state: RemediationState): void {
    for (const task of Object.values(state.tasks)) {
      if (task.status === 'running' && !this.inFlight.has(task.id)) {
        task.status = 'done';
        task.result = {
          action: task.action,
          outcome: 'failed',
          detail: '自动修复进行中 supervisor 重启，任务被中断。',
          humanStep: task.action === 'restart_bot' ? '确认该 Bot 已恢复；未恢复则手动重启。' : '查看是否已生成修复分支，必要时手动处理。',
        };
      }
    }
  }

  /** Try to start the planned action; returns a human/report remediation when it cannot. */
  start(state: RemediationState, plan: RemediationPlan & { action: 'restart_bot' | 'code_fix' }, incident: BugfixIncident, signature: string, now: number): StartDecision {
    state.restarts = state.restarts.filter(entry => now - entry.at < Math.max(this.limits.restartsPerBotWindowMs, HOUR));
    state.codeFixes = state.codeFixes.filter(entry => now - entry.at < Math.max(this.limits.codeFixDedupeMs, DAY));
    const id = `${incident.id.slice(0, 40)}-fix`;
    if (state.tasks[id]) return { started: true };

    if (plan.action === 'restart_bot') {
      const bot = incident.botAppId;
      if (!bot) return { started: false, remediation: human('restart_bot', '无法确定要重启的 Bot。', '查看证据中的 daemon 并手动重启。') };
      const perBot = state.restarts.filter(entry => entry.botAppId === bot && now - entry.at < this.limits.restartsPerBotWindowMs).length;
      const perHour = state.restarts.filter(entry => now - entry.at < HOUR).length;
      if (perBot >= this.limits.maxRestartsPerBotWindow || perHour >= this.limits.maxRestartsPerHour) {
        return { started: false, remediation: human('restart_bot', `自动重启已触发熔断（该 Bot ${perBot} 次 / 本小时 ${perHour} 次），重复卡死说明重启不能解决问题。`, '保留现场，查看该 daemon 的日志与 CPU 占用后处理。') };
      }
      const restartRecord = { botAppId: bot, at: now };
      state.restarts.push(restartRecord);
      const task: RemediationTask = { id, signature, category: incident.category, action: 'restart_bot', status: 'running', startedAt: now, botAppId: bot, incident };
      state.tasks[id] = task;
      this.track(id, this.deps.restartBot(bot).then(() => {
        task.status = 'verifying';
        task.restartedAt = this.deps.now();
        task.verifyUntil = task.restartedAt + this.limits.restartVerifyMs;
      }, error => {
        if (error instanceof RestartNotAllowedError
            || (error as { code?: unknown } | null)?.code === 'RESTART_NOT_STARTED') {
          // These structured rejections happen before any stop/start was
          // issued (including failure to acquire the fleet file lock), so the
          // pre-allocated breaker record must not consume the bot's budget.
          // Timeouts after entering the drain and other failures may have
          // reached the daemon and deliberately retain their record.
          const index = state.restarts.indexOf(restartRecord);
          if (index >= 0) state.restarts.splice(index, 1);
        }
        task.status = 'done';
        task.result = human('restart_bot', `自动重启失败：${error instanceof Error ? error.message : String(error)}`, '手动执行 stop-bot / start-bot。', 'escalated');
      }));
      return { started: true };
    }

    const previous = state.codeFixes.find(entry => entry.signature === signature && now - entry.at < this.limits.codeFixDedupeMs);
    if (previous) {
      return { started: false, remediation: { ...human('code_fix', `该缺陷 ${Math.round((now - previous.at) / HOUR)} 小时前已自动尝试修复（${previous.outcome ?? '进行中'}），不重复发起。`, previous.url ? '审阅并合并已提交的 PR。' : '查看上次的修复分支并人工处理。'), ...(previous.url ? { url: previous.url } : {}), ...(previous.branch ? { branch: previous.branch } : {}) } };
    }
    const today = state.codeFixes.filter(entry => now - entry.at < DAY).length;
    const running = Object.values(state.tasks).some(task => task.action === 'code_fix' && task.status === 'running');
    if (running || today >= this.limits.maxCodeFixesPerDay) {
      return { started: false, remediation: human('code_fix', running ? '已有一个自动修复任务在运行。' : `今日自动修复已达上限（${this.limits.maxCodeFixesPerDay} 次）。`, '稍后会在冷却后再次尝试；紧急时请手动修复。') };
    }
    const record = { signature, at: now } as RemediationState['codeFixes'][number];
    state.codeFixes.push(record);
    const task: RemediationTask = { id, signature, category: incident.category, action: 'code_fix', status: 'running', startedAt: now, incident };
    state.tasks[id] = task;
    this.track(id, this.deps.runCodeFix(incident, this.signal).then(result => {
      record.outcome = result.outcome;
      if (result.url) record.url = result.url;
      if (result.branch) record.branch = result.branch;
      task.status = 'done';
      task.result = codeFixRemediation(result);
    }, error => {
      task.status = 'done';
      task.result = human('code_fix', `修复流水线异常：${error instanceof Error ? error.message : String(error)}`, '查看 supervisor 日志后手动处理。', 'failed');
    }));
    return { started: true };
  }

  /** Advance verifying restarts; returns tasks that are done and not yet reported. */
  poll(state: RemediationState, descriptors: readonly DaemonDescriptorSnapshot[], now: number): RemediationTask[] {
    for (const task of Object.values(state.tasks)) {
      if (task.status !== 'verifying' || task.action !== 'restart_bot') continue;
      const descriptor = descriptors.find(candidate => candidate.larkAppId === task.botAppId);
      if (descriptor?.lastHeartbeat !== undefined && descriptor.lastHeartbeat > (task.restartedAt ?? task.startedAt)) {
        task.status = 'done';
        task.result = { action: 'restart_bot', outcome: 'resolved', detail: `已自动重启卡死的 daemon（${task.botAppId}），心跳已恢复，无需处理。` };
      } else if (task.verifyUntil !== undefined && now > task.verifyUntil) {
        task.status = 'done';
        task.result = human('restart_bot', `已自动重启 ${task.botAppId}，但 ${Math.round(this.limits.restartVerifyMs / 60_000)} 分钟内心跳未恢复。`, '查看该 Bot 的 daemon 日志，确认启动是否失败。', 'escalated');
      }
    }
    return Object.values(state.tasks).filter(task => task.status === 'done' && !task.reported);
  }

  /** Bots with an active restart are not re-flagged by liveness meanwhile. */
  isRestarting(state: RemediationState, botAppId: string): boolean {
    return Object.values(state.tasks).some(task => task.botAppId === botAppId && task.status !== 'done');
  }

  /** Drop reported tasks older than a day. */
  prune(state: RemediationState, now: number): void {
    for (const [id, task] of Object.entries(state.tasks)) {
      if (task.reported && now - task.startedAt > DAY) delete state.tasks[id];
    }
  }

  async settle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  private track(id: string, promise: Promise<void>): void {
    const tracked = promise
      .catch(error => this.deps.log(`remediation ${id} failed: ${String(error)}`))
      .finally(() => {
        this.inFlight.delete(id);
        try { this.deps.onSettled?.(); } catch { /* persistence retried by the next tick */ }
      });
    this.inFlight.set(id, tracked);
  }
}

function human(action: BugfixRemediation['action'], detail: string, humanStep: string, outcome: BugfixRemediation['outcome'] = 'needs_human'): BugfixRemediation {
  return { action, outcome, detail: detail.slice(0, 1_000), humanStep: humanStep.slice(0, 300) };
}

export function codeFixRemediation(result: CodeFixResult): BugfixRemediation {
  const failed = result.gates.filter(gate => !gate.ok).map(gate => `${gate.name}${gate.detail ? `（${gate.detail}）` : ''}`).join('；');
  const detail = `${result.detail}${failed ? ` 未通过：${failed}` : ''}`.slice(0, 1_000);
  const base = {
    action: 'code_fix' as const,
    outcome: result.outcome,
    detail,
    ...(result.url ? { url: result.url } : {}),
    ...(result.branch ? { branch: result.branch.slice(0, 200) } : {}),
  };
  if (result.outcome === 'pr_opened') return { ...base, humanStep: '审阅并合并该 PR。' };
  return { ...base, humanStep: result.branch ? `查看分支 ${result.branch} 中的修复尝试，人工完成或放弃。` : '查看证据后手动修复。' };
}
