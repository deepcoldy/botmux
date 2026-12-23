import type { FrozenSessionReplyTarget } from '../types.js';
import { TASK_PROGRESS_TURN_ELEMENT_ID } from '../im/lark/task-progress-element-id.js';
/** Notification-only state machine. No model request, restart or task replay. */
export type ProgressStage = 'input_started' | 'model_output' | 'tool_started' | 'tool_returned';
export interface CliProgressNotice {
  turnId: string;
  attempt?: number;
  caller: string;
  target?: FrozenSessionReplyTarget;
  generation: number;
  progressAt: number;
  stage: ProgressStage;
  /** Claimed before sending: unknown delivery never permits another send. */
  claimed: number;
  messages: string[];
  /** Written before transport; cleared by ACK or a proven pre-transport abort. */
  deliveryPending?: boolean;
  stalled?: boolean;
  fault?: 'disconnected' | 'exited';
  /** Repaint the same alert on a subsequent disconnect, even after recovery. */
  faultMessageId?: string;
  settled?: boolean;
  paused?: boolean;
  dirty?: boolean;
  /** Bounded, durable PATCH budget for each new display state. */
  patchAttempts?: number;
  patchRevision?: number;
}
export interface CliProgressNoticeDeps {
  records: (create?: boolean) => CliProgressNotice[];
  now: () => number;
  persist: () => void;
  /** Receipt ownership survives a live mute. Transport never bypasses allowed. */
  owns?: (r: CliProgressNotice) => boolean;
  allowed: (r: CliProgressNotice) => boolean;
  waiting: (r: CliProgressNotice) => boolean;
  timeout: () => number;
  quiet?: (r: CliProgressNotice, quiet: boolean) => void;
  /** Display-only. Never persist text in the notification receipts. */
  summary?: (r: CliProgressNotice) => string | undefined;
  send: (r: CliProgressNotice, level: number, beforeWrite: () => void, summary?: string) => Promise<string>;
  update: (r: CliProgressNotice, messageId: string, beforeWrite: () => void) => Promise<void>;
  error: (error: unknown) => void;
  warn: (message: string) => void;
}
// Only thrown by our beforeWrite callback, before the Lark API is entered.
class PreTransportAbortError extends Error {}
export class CliProgressNotifier {
  private activePoll?: Promise<void>;
  private quiet = new WeakSet<CliProgressNotice>();
  private closing = false;
  private disposed = false;
  private persistedAt = new Map<string, number>();
  constructor(private readonly deps: CliProgressNoticeDeps) {}
  begin(turnId: string, attempt: number | undefined, caller: string, generation: number, target?: FrozenSessionReplyTarget): void {
    if (this.disposed || this.closing) return;
    const old = this.find(turnId, attempt);
    if (old) { // A repeated ACK/reconnect cannot erase receipts or revive a terminal.
      if (!old.settled) {
        old.generation = generation;
        this.progress(turnId, attempt, generation, 'input_started');
        this.persist();
      }
      return;
    }
    if (this.deps.records().length >= 64) {
      let i = this.deps.records().findIndex(r => r.generation !== generation);
      if (i < 0) i = this.deps.records().findIndex(r => r.settled);
      if (i < 0) {
        this.deps.warn('CLI progress notice capacity exhausted; current receipts retained');
        return; // Never evict a current-generation in-flight receipt.
      }
      const [removed] = this.deps.records().splice(i, 1);
      this.persistedAt.delete(JSON.stringify([removed.turnId, removed.attempt]));
      if (removed.generation !== generation) this.deps.warn('Retired stale CLI progress notice record');
    }
    this.deps.records(true).push({ turnId, attempt, caller, target, generation, progressAt: this.deps.now(),
      stage: 'input_started', claimed: 0, messages: [] });
    this.persist();
  }
  private find(turn: string, attempt?: number) {
    return this.deps.records().find(r => r.turnId === turn && r.attempt === attempt);
  }
  private setQuiet(r: CliProgressNotice, quiet: boolean): void {
    if (!this.deps.quiet || this.quiet.has(r) === quiet || !this.deps.allowed(r)) return;
    if (quiet) this.quiet.add(r);
    else this.quiet.delete(r);
    try { this.deps.quiet(r, quiet); }
    catch (error) { this.deps.error(error); }
  }
  fault(turn: string, attempt: number | undefined, generation: number, fault: NonNullable<CliProgressNotice['fault']>): void {
    const r = this.find(turn, attempt);
    if (this.disposed || this.closing || !r || r.settled || r.generation !== generation || !this.deps.allowed(r)) return;
    if (r.fault === fault) return;
    r.fault = fault;
    if (r.faultMessageId) { r.stalled = true; this.markDirty(r); }
    this.persist();
  }
  reconnected(turn: string, attempt: number | undefined, generation: number): void {
    const r = this.find(turn, attempt);
    if (r?.fault !== 'disconnected') return;
    this.progress(turn, attempt, generation);
  }
  progress(turn: string, attempt: number | undefined, generation: number, stage?: ProgressStage): void {
    if (this.disposed || this.closing) return;
    const r = this.find(turn, attempt);
    if (!r || r.settled || r.generation !== generation) return;
    const changed = (stage !== undefined && r.stage !== stage) || !!r.stalled || !!r.fault;
    const key = JSON.stringify([turn, attempt]);
    const previous = this.persistedAt.get(key) ?? 0;
    r.progressAt = this.deps.now();
    if (stage) r.stage = stage;
    delete r.fault;
    this.setQuiet(r, false);
    if (r.stalled) { r.stalled = false; this.markDirty(r); }
    if (changed || r.progressAt - previous >= 10_000) {
      this.persist(); this.persistedAt.set(key, r.progressAt);
    }
  }
  reply(turn: string, final: boolean): void {
    if (this.disposed || this.closing) return;
    for (const r of this.deps.records().filter(r => r.turnId === turn && !r.settled)) {
      if (final) this.finish(r.turnId, r.attempt);
      else this.progress(r.turnId, r.attempt, r.generation, r.stage);
    }
  }
  finish(turn: string, attempt?: number): void {
    if (this.disposed) return;
    const r = this.find(turn, attempt);
    if (!r || r.settled) return;
    this.quiet.delete(r);
    r.settled = true; r.stalled = false; this.markDirty(r);
    this.persistedAt.delete(JSON.stringify([turn, attempt])); this.persist();
  }
  dispose(): void { this.disposed = true; this.persistedAt.clear(); }
  private persist(): void {
    try { this.deps.persist(); }
    catch (error) {
      // updateSession may replace every session field from its durable row.
      // Stop this lifetime: neither a detached record nor a failed claim may
      // be used by later IPC/ticks. A new owner must re-read durable state.
      this.dispose();
      throw error;
    }
  }
  async close(timeoutMs = 2_000): Promise<void> {
    if (this.disposed) return;
    this.closing = true; // Guard any POST still waiting to enter transport.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (const r of this.deps.records()) {
        if (this.deps.allowed(r)) this.finish(r.turnId, r.attempt);
      }
      await Promise.race([
        (async () => { await this.activePoll; await this.poll(); })(),
        new Promise<void>(resolve => { timer = setTimeout(() => { this.dispose(); resolve(); }, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); this.dispose(); }
  }
  poll(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.activePoll) return this.activePoll;
    const pending = this.runPoll();
    this.activePoll = pending;
    void pending.finally(() => { if (this.activePoll === pending) this.activePoll = undefined; }).catch(() => {});
    return pending;
  }
  private async runPoll(): Promise<void> {
    for (const r of this.deps.records()) {
      if (this.disposed || !this.deps.allowed(r)) continue;
      // Recovery retries must never patch an old card back to an @ warning
      // after a later silence window has already posted a new alert.
      const repaintFault = r.fault && r.stalled && !r.settled ? r.faultMessageId : undefined;
      if (r.dirty && r.messages.length && (!r.stalled || r.settled || repaintFault)) {
        const attempt = (r.patchAttempts ?? 0) + 1;
        if (attempt > 3) { r.dirty = false; this.persist(); }
        else {
          const revision = r.patchRevision ?? 0;
          r.patchAttempts = attempt;
          // Unlike POST, repeating an update to a known message is safe.
          // Keep dirty durable until ACK; a crash must not lose the recovery.
          this.persist();
          let failed = false;
          for (const id of repaintFault ? [repaintFault] : r.messages) {
            if (this.disposed) return;
            try {
              await this.deps.update(r, id, () => {
                this.guard(r);
                if ((r.patchRevision ?? 0) !== revision) throw new Error('superseded progress patch');
              });
            } catch (e) { failed = true; this.deps.error(e); }
          }
          // A terminal/progress event may arrive during the API call. It owns
          // a fresh retry budget and must not be cleared by this old ACK.
          if (this.disposed || !this.deps.allowed(r) || !this.deps.records().includes(r)) return;
          if ((r.patchRevision ?? 0) === revision) r.dirty = failed && attempt < 3;
          this.persist();
        }
      }
      if (r.settled || this.closing || this.disposed) continue;
      if (!r.fault && this.deps.waiting(r)) {
        this.setQuiet(r, false);
        if (!r.paused) { r.paused = true; this.persist(); }
        continue;
      }
      if (r.paused) { r.paused = false; r.progressAt = this.deps.now(); this.persist(); }
      const idle = this.deps.now() - r.progressAt;
      this.setQuiet(r, !r.fault && idle >= 90_000);
      const first = this.deps.timeout();
      const fault = r.fault;
      const level = fault ? 3 : idle >= Math.max(900_000, first * 3) ? 2 : idle >= first ? 1 : 0;
      if (!level || r.deliveryPending || (fault ? r.faultMessageId : level <= r.claimed)) continue;
      const summary = !fault ? this.deps.summary?.(r) : undefined;
      const previousClaim = r.claimed;
      // A confirmed fault has its own receipt. A later quiet window still
      // owns the normal two thresholds after a successful recovery.
      if (!fault) r.claimed = level;
      r.stalled = true; r.deliveryPending = true;
      this.persist(); // Failure here prevents publication.
      const observedAt = r.progressAt;
      let enteredTransport = false;
      try {
        const id = await this.deps.send(r, level, () => {
          try {
            this.guard(r);
            if (this.closing || r.settled || !r.stalled || r.progressAt !== observedAt
              || r.fault !== fault || (!fault && this.deps.waiting(r))
              || (summary && this.deps.summary?.(r) !== summary)) {
              throw new Error('stale progress notification');
            }
          } catch { throw new PreTransportAbortError('CLI progress send cancelled before transport'); }
          // The API gate may retry after an ambiguous network/5xx failure.
          // A later beforeWrite abort cannot prove the earlier attempt unsent.
          enteredTransport = true;
        }, summary);
        if (!this.ownsReceipt(r)) return;
        r.messages.push(id); r.deliveryPending = false;
        if (fault) {
          r.faultMessageId = id;
          // The connection may have recovered and failed again during POST.
          if (r.fault && !r.settled) r.stalled = true;
        }
        // An actual result may race the API acknowledgement; patch, do not resend.
        if (r.settled || !r.stalled || r.progressAt !== observedAt || r.fault !== fault) this.markDirty(r);
        this.persist();
      } catch (e) {
        if (this.disposed) throw e;
        if (!this.ownsReceipt(r)) return;
        if (e instanceof PreTransportAbortError && !enteredTransport) {
          // Definitely no POST: undo only this claim, not a racing progress/
          // terminal event or previous delivery receipts. Waiting starts a
          // fresh quiet window even if it ends before the next tick.
          r.claimed = previousClaim; r.deliveryPending = false; r.stalled = false;
          if (this.deps.waiting(r)) r.paused = true;
          if (r.messages.length && !r.dirty) this.markDirty(r);
          this.persist();
          continue;
        }
        // The transport may have accepted the message before losing its ACK.
        // deliveryPending fences a crash/ACK loss from the pre-send claim.
        // Never escalate after a transport error (including a guard rejection
        // during an API-gate retry). Persistence failure retires this notifier.
        r.claimed = 2; this.persist(); this.deps.error(e);
      }
    }
  }
  private markDirty(r: CliProgressNotice): void {
    r.dirty = true; r.patchAttempts = 0;
    r.patchRevision = (r.patchRevision ?? 0) + 1;
  }
  private ownsReceipt(r: CliProgressNotice): boolean {
    return !this.disposed && (this.deps.owns ?? this.deps.allowed)(r) && this.deps.records().includes(r);
  }
  private guard(r: CliProgressNotice) {
    if (this.disposed || !this.deps.allowed(r) || !this.deps.records().includes(r)) throw new Error('retired progress notification');
  }
}

/** Only the daemon's bounded, public summary is rendered, always as literal text. */
export function cliProgressNoticeCard(r: CliProgressNotice, now: number, level = r.claimed, english = false, summary?: string): string {
  const minutes = Math.max(1, Math.floor((now - r.progressAt) / 60_000));
  const stage = english ? {
    input_started: 'The last signal was the start of input submission.',
    model_output: 'The last signal was model output.',
    tool_started: 'The last signal was a tool call. Its result has yet to arrive.',
    tool_returned: 'A tool returned a result. The overall outcome is still unknown.',
  }[r.stage] : {
    input_started: '上次收到的信号是开始提交本轮输入。',
    model_output: '上次收到的是模型输出。',
    tool_started: '上次进展是调用工具，尚未收到返回结果。',
    tool_returned: '工具已返回结果，任务是否完成仍待确认。',
  }[r.stage];
  const active = r.stalled && !r.settled;
  const fault = active && r.fault;
  const mention = `<at id="${r.caller}"></at>`;
  let title: string;
  let body: string;
  if (!active) {
    title = english ? 'Execution status updated' : '执行状态已更新';
    body = english
      ? (r.settled ? 'Monitoring has ended. Check the task result.' : 'Execution signals have resumed. The task may still be running.')
      : r.settled ? '本轮监测已结束，请以任务结果为准。' : '已重新收到执行信号，任务可能仍在进行。';
  } else if (fault) {
    title = fault === 'disconnected'
      ? (english ? 'Execution connection lost' : '执行连接已断开')
      : (english ? 'Execution process exited' : '执行进程异常退出');
    body = english
      ? `${mention} Check this session and any existing results before resubmitting.\n${stage}`
      : `${mention} 请先检查当前会话和已有结果，避免重复提交。\n${stage}`;
  } else {
    title = level === 2
      ? (english ? 'Check this task' : '请检查任务状态')
      : (english ? 'Waiting for progress' : '等待新的执行进展');
    const elapsed = now - r.progressAt < 60_000
      ? (english ? `${Math.floor((now - r.progressAt) / 1000)} seconds` : `${Math.floor((now - r.progressAt) / 1000)} 秒`)
      : (english ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${minutes} 分钟`);
    body = english
      ? `${mention} No new progress observed for ${elapsed}.\n${stage}\n${level === 2 ? 'Check the terminal and existing results before deciding whether to retry.' : 'The task may still be running. This card will update when progress resumes.'}`
      : `${mention} 已有 ${elapsed} 未收到新进展。\n${stage}\n${level === 2 ? '建议检查终端和已有执行结果，再决定是否需要重试。' : '任务可能仍在运行，有新进展时会更新此卡。'}`;
  }
  const template = !active ? 'grey' : fault ? 'red' : level === 2 ? 'orange' : 'blue';
  return JSON.stringify({ schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: title }, template },
    body: { elements: [{ tag: 'markdown', content: body },
      ...(active && !fault && summary ? [{ tag: 'div', element_id: TASK_PROGRESS_TURN_ELEMENT_ID, text: { tag: 'plain_text', content: summary } }] : []),
    ] } });
}
