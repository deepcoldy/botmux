import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { Session, TrustedCaller } from '../types.js';
import { codexAppRecoveryCaller } from '../services/codex-app-failure.js';
import type { SessionController } from './session-controller.js';
import { inspectRecordedSessionWorker } from './session-worker-identity.js';
import { readLinuxBootIdentity } from '../utils/process-identity.js';

const continuation = '[BOTMUX_RECOVERY] 主机重启中断了上一轮。仅根据当前对话中已确认的请求和已有进度做只读核验并回复。不要重放原指令或重复发送、提交、写入等操作。缺少上下文、结果不确定或需要写操作时，停下并向用户确认。';

// A prepared dispatch alone is ambiguous. Require the native user item inside
// the last still-open turn, including the daemon-issued client message id.
function hasInterruptedTurn(path: string, thread: string, clientId: string): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return false;
    const size = Math.min(stat.size, 4 * 1024 * 1024);
    const bytes = Buffer.alloc(size);
    if (readSync(fd, bytes, 0, size, stat.size - size) !== size || bytes[size - 1] !== 10) return false;
    const lines = bytes.toString().split('\n');
    if (size !== stat.size) lines.shift();
    let turn: string | undefined;
    let matched = false;
    for (const line of lines) {
      if (!line) continue;
      let record;
      try { record = JSON.parse(line); } catch { return false; }
      const { type, payload: p } = record;
      if (!type || !p) return false;
      if (type === 'session_meta' && p.id !== thread) return false;
      if (type === 'response_item' && p.phase === 'final_answer') {
        turn = undefined;
        matched = false;
      }
      if (type !== 'event_msg') continue;
      if (p.type === 'task_started') {
        turn = p.turn_id;
        matched = false;
      } else if (['task_complete', 'turn_aborted', 'task_aborted', 'error'].includes(p.type)
        || p.phase === 'final_answer' || p.item?.phase === 'final_answer') {
        turn = undefined;
        matched = false;
      } else if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
        matched = !!turn && p.turn_id === turn && p.thread_id === thread && p.item.client_id === clientId;
      }
    }
    const after = fstatSync(fd);
    return matched && after.size === stat.size && after.mtimeMs === stat.mtimeMs;
  } finally { closeSync(fd); }
}

export function preparedOwner(s: Session) {
  if (s.cliId !== 'codex-app') return;
  const entry = s.codexAppDispatchLedger?.find(item => item.state === 'prepared');
  if (!entry || !s.workerGeneration || !s.cliSessionId) return;
  const saved = entry.sweptWorker;
  const proof = !s.pid && saved?.generation === s.workerGeneration && saved.thread === s.cliSessionId ? saved : s;
  return { sessionId: s.sessionId, pid: proof.pid, pidProcStart: proof.pidProcStart,
    generation: s.workerGeneration, thread: s.cliSessionId, dispatchId: entry.dispatchId };
}

type Owner = NonNullable<ReturnType<typeof preparedOwner>>;

export function reconcilePreparedWorker(s: Session, controller: SessionController, owner: Owner,
  deps: { live: boolean; inspect?: typeof inspectRecordedSessionWorker; boot?: string;
    allowed(caller: TrustedCaller): boolean; rollout(): string | undefined; persist(): void },
): TrustedCaller | undefined {
  const current = preparedOwner(s);
  if (!current || current.sessionId !== owner.sessionId || current.generation !== owner.generation
    || (current.pid !== undefined && (current.pid !== owner.pid || current.pidProcStart !== owner.pidProcStart))
    || current.thread !== owner.thread || current.dispatchId !== owner.dispatchId
    || s.status !== 'active' || s.adoptedFrom || s.principalLane || s.suspendedColdResume
    || !['hc', 'tmux'].includes(s.backendType ?? '') || !owner.pid || owner.pid <= 1
    || !owner.pidProcStart?.match(/^[a-f0-9-]{36}:\d+$/)) return;
  const { store, ref } = controller;
  const contract = store.read(ref);
  if (contract?.worker?.generation !== owner.generation || contract.activeOperationId
    || contract.lifecycle !== 'active') return;
  if (deps.live) {
    // No new authority: the replacement must still prove physical + native identity.
    const inspection = (deps.inspect ?? inspectRecordedSessionWorker)(owner);
    if (contract.workerOnline && ['gone', 'reused'].includes(inspection.status)) controller.workerLost(contract.worker);
    return;
  }
  const boot = deps.boot ?? readLinuxBootIdentity();
  const ledger = s.codexAppDispatchLedger!;
  const [entry] = ledger;
  const id = entry.turnId;
  const rec = s.ordinaryTurnRecovery;
  const caller = rec?.retryInputs?.[id]?.trustedCaller;
  if (!boot || owner.pidProcStart.startsWith(boot + ':') || ledger.length !== 1
    || entry.dispatchAttempt !== undefined || entry.queuedActivationToken || entry.crossChatOrigin
    || entry.vcMeetingImTurnOrigin || entry.deliverySink !== 'lark' || entry.requesterIsBot !== false
    || entry.codexAppInput?.clientUserMessageId !== id || entry.codexAppInput.steerTargetTurnId
    || (entry.replyTurnId && entry.replyTurnId !== id) || !entry.replyTarget
    || s.queued || s.queuedActivationPending || s.queuedActivationTail?.length || s.readonlyTaskContinuation
    || s.deferredScheduleRun || s.vcMeetingReceiver || s.externalTriggerTopicless || s.workspaceRetirement
    || s.xpiSharedCwdAdmissionGroupId || s.pendingSharedResumeImport || s.cancelledActivationTurnIds?.includes(id)
    || s.durablePrimaryInputCommits?.some(commit => commit.turnId === id)
    || rec?.status !== 'running' || rec.continuationsStarted !== 0 || rec.currentTurnId !== id
    || rec.cancelledByTurnId || rec.queuedLogicalTurnIds?.length || rec.silentLogicalTurnIds?.includes(id)
    || rec.logicalTurnId !== id || s.lastCliInputTurnId !== id || s.lastTurn?.turnId === id
    || !s.replyTargets?.[id] || !s.turnReplyContexts?.[id]
    || caller?.senderType !== 'user' || caller.source !== undefined || caller.requestLarkAppId !== s.larkAppId
    || !caller.requestUserOpenId || caller.requestUserOpenId !== entry.requesterOpenId
    || codexAppRecoveryCaller(s, ref.appId, id)?.requestUserOpenId !== caller.requestUserOpenId) return;
  // Inspect EVERY dispatch attempt of the turn: executions(ref, id) defaults
  // dispatchAttempt to undefined and would hide numeric retries whose output or
  // delivery already settled the turn. Any second attempt rejects the claim.
  const executions = store.executionsForTurn(ref, id);
  const [execution] = executions;
  if (executions.length !== 1 || execution.ref.dispatchAttempt !== undefined || !['submitting', 'accepted', 'running', 'reconciling'].includes(execution.phase)
    || execution.terminal || execution.output || execution.deliveries.length || execution.cancelRequested
    || store.latestCancel(ref, execution.ref.executionId) || !deps.allowed(caller)) return;
  const path = deps.rollout();
  if (!path || !hasInterruptedTurn(path, owner.thread, id)) return;

  // Claim and queue in a single session row. A second restore sees accepted
  // and uses ordinary FIFO recovery, never a second continuation.
  const rid = 'bmx-recovery-' + randomUUID();
  const previous = { codexAppDispatchLedger: ledger, ordinaryTurnRecovery: rec,
    turnReplyContexts: s.turnReplyContexts, replyTargets: s.replyTargets };
  s.codexAppDispatchLedger = [{ ...entry, sweptWorker: undefined, state: 'accepted', turnId: rid, dispatchId: randomUUID(),
    replyTurnId: entry.replyTurnId ? rid : undefined, codexAppSteerable: undefined, codexAppReceiveSteer: undefined, codexAppSubstituteKey: undefined,
    content: continuation, codexAppInput: { text: continuation, clientUserMessageId: rid } }];
  s.ordinaryTurnRecovery = { ...rec, currentTurnId: rid, continuationsStarted: 1, dispatchedAt: Date.now() };
  s.turnReplyContexts = { ...s.turnReplyContexts, [rid]: s.turnReplyContexts[id] };
  s.replyTargets = { ...s.replyTargets, [rid]: s.replyTargets[id] };
  try { deps.persist(); }
  catch (error) { Object.assign(s, previous); throw error; }
  return caller;
}
