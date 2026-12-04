import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { withFileLock } from '../../utils/file-lock.js';
import {
  fleetCommandPath, fleetCommandResultsPath, fleetStatePath, fleetSupervisorStillRunning,
  signalFleetReconcile, submitFleetMemberCommand, type FleetMemberSubmission,
} from '../../core/fleet-runtime.js';
import { readFleetCommandResult, withdrawFleetCommand, type FleetCommandResult, type FleetMemberCommandOp } from '../../core/fleet-command-queue.js';
import { listDingtalkFleetConnections } from '../../im/dingtalk/config/fleet-members.js';
import { canonicalDingtalkPath, dingtalkRoot } from '../../im/dingtalk/config/discovery.js';
import { setDingtalkDesiredState } from '../../im/dingtalk/config/fleet-desired-state.js';
import { readDingtalkRuntime, inspectDingtalkRuntime } from '../../im/dingtalk/config/runtime.js';
import { DINGTALK_GATEWAY_KILL_TIMEOUT_MS } from '../../im/dingtalk/config/gateway-budgets.js';

export interface DingtalkLifecycleDeps {
  submit(op: FleetMemberCommandOp, member: string): FleetMemberSubmission;
  result(id: string): FleetCommandResult | undefined;
  withdraw(id: string): boolean;
  alive(ticket: Extract<FleetMemberSubmission, {ok: true}>): boolean;
  reconcile(): boolean;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  now(): number;
  sleep(ms: number): Promise<void>;
  inspectRuntime?: typeof inspectDingtalkRuntime;
}
export type DingtalkLifecycleReason =
  | 'not_found' | 'unmanaged_instance' | 'fleet_down'
  | 'stop_unconfirmed' | 'start_unconfirmed' | 'unconfirmed';
export interface DingtalkLifecycleResult {
  ok: boolean;
  message: string;
  member?: string;
  reason?: DingtalkLifecycleReason;
}
export function productionDingtalkLifecycleDeps(): DingtalkLifecycleDeps {
  return {
    submit: (op, name) => submitFleetMemberCommand(op, name, {
      idFactory: () => randomBytes(16).toString('hex'), nowIso: () => new Date().toISOString(),
    }),
    result: id => readFleetCommandResult(fleetCommandResultsPath(), id),
    withdraw: id => withdrawFleetCommand(fleetCommandPath(), id),
    alive: ticket => fleetSupervisorStillRunning(ticket.supervisor),
    reconcile: () => signalFleetReconcile(),
    withLock: fn => withFileLock(join(dirname(fleetStatePath()), 'pm2-fleet-mutation'), fn),
    now: Date.now, sleep: ms => new Promise(done => setTimeout(done, ms)),
  };
}
export async function runDingtalkLifecycle(input: {
  op: 'start' | 'stop' | 'restart'; target: string; root?: string;
}, deps = productionDingtalkLifecycleDeps()): Promise<DingtalkLifecycleResult> {
  const root = input.root ?? dingtalkRoot();
  const connections = listDingtalkFleetConnections(root);
  const matches = connections.filter(item => item.configId === input.target || item.memberName === input.target
    || item.file === canonicalDingtalkPath(input.target));
  if (matches.length !== 1) return { ok: false, reason: 'not_found', message: '未找到唯一的已登记钉钉连接。' };
  const connection = matches[0], member = connection.memberName;
  const runtime = readDingtalkRuntime(join(dirname(connection.file), 'runtime.json'), root);
  if (runtime && !runtime.supervised && (deps.inspectRuntime ?? inspectDingtalkRuntime)(runtime).status !== 'stale') {
    return { ok: false, member, reason: 'unmanaged_instance', message: '该机器人有非 fleet 实例；请在原终端停止，不会强杀或接管。' };
  }
  const desired = input.op === 'stop' ? 'stopped' : 'running';
  const submit = (op: FleetMemberCommandOp, writeIntent: boolean) => deps.withLock(async () => {
    if (writeIntent) await setDingtalkDesiredState(connection.configId, desired, root);
    return deps.submit(op, member);
  });
  const wait = async (ticket: FleetMemberSubmission): Promise<boolean> => {
    if (!ticket.ok) return false;
    const deadline = deps.now() + DINGTALK_GATEWAY_KILL_TIMEOUT_MS + 10_000;
    while (deps.now() < deadline && deps.alive(ticket)) {
      const result = deps.result(ticket.id);
      if (result) return result.ok;
      await deps.sleep(200);
    }
    deps.withdraw(ticket.id);
    return deps.result(ticket.id)?.ok ?? false;
  };
  try {
    if (input.op === 'restart' && connection.desired === 'running') {
      const stopped = await submit('stop-member', false);
      if (!await wait(stopped)) return {
        ok: false, member, reason: stopped.ok ? 'stop_unconfirmed' : 'fleet_down',
        message: '重启的停止阶段未确认；期望状态仍为运行。',
      };
      const started = await submit('start-member', false);
      if (!await wait(started)) return {
        ok: false, member, reason: started.ok ? 'start_unconfirmed' : 'fleet_down',
        message: '重启的启动阶段未确认。',
      };
    } else {
      const ticket = await submit(input.op === 'stop' ? 'stop-member' : 'start-member', true);
      if (!ticket.ok) return {
        ok: input.op === 'stop', member, reason: 'fleet_down',
        message: input.op === 'stop' ? '停止意图已保存；fleet 当前未运行。' : '运行意图已保存；请先在宿主执行 botmux start。',
      };
      if (!await wait(ticket)) return { ok: false, member, reason: 'unconfirmed', message: 'fleet 操作未确认；期望状态已保留，请检查 status。' };
    }
    return { ok: true, member, message: 'fleet 操作已处理；连接是否通过钉钉认证请查看 dingtalk status。' };
  } finally { deps.reconcile(); }
}
