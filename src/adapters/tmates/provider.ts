import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  MAX_REMOTE_RUNNER_PENDING_FINALS, REMOTE_RUNNER_BASE_CAPABILITIES, REMOTE_RUNNER_PROTOCOL, REMOTE_RUNNER_PROTOCOL_VERSION,
  type RemoteRunnerPendingFinal, type RemoteRunnerBackendState, type RemoteRunnerCommand as Command, type RemoteRunnerEvent,
} from '../backend/remote-runner-protocol.js';
import { formProofSchema, observeForm, provenFormAnswer } from './hil.js';
import { digest, TMatesClient, TMatesError, type Run } from './client.js';

const PROVIDER = 'tmates';
const TERMINAL = new Set(['RELEASED', 'KILLED', 'FAILED']);
const BUSY = new Set(['PENDING', 'PREPARE', 'RUNNING', 'EXITING']);
// Leave headroom for the state and envelope in a single 4 MiB ready frame.
const FINAL_BUDGET = 3 * 1024 * 1024;
const receiptsSchema = z.array(z.object({
  turnId: z.string().min(1), messageId: z.string().min(1),
  hash: z.string().length(64), bytes: z.number().int().positive(),
  dispatchAttempt: z.number().int().optional(), runId: z.string().regex(/^[1-9]\d{0,31}$/),
})).max(MAX_REMOTE_RUNNER_PENDING_FINALS);
type Message = NonNullable<NonNullable<Run['data']>['messages']>[number];

function isAnswer(m: Message): m is Message & { content: string } {
  return m.from.length === 1 && m.from[0] === 'MAIN_AGENT' && !m.notice &&
    !m.isError && !m.isTransfer && !m.isServerMessage && !!m.content?.trim();
}

const pendingSchema = z.object({
  turnId: z.string().min(1), dispatchAttempt: z.number().int().optional(),
  startedAtMs: z.number().int(), offset: z.number().int().nonnegative(),
  promptHash: z.string(), stopping: z.boolean(), confirmed: z.boolean(),
  anchor: z.string().optional(), userMessage: z.string().optional(),
  waitingSince: z.number().optional(), stopRequested: z.boolean().optional(),
  // Older snapshots only recorded a position. It is evidence of a human
  // interaction, never evidence that a later message completed it.
  approvalBoundary: z.string().optional(),
  hilSeen: z.boolean().optional(),
  form: formProofSchema.optional(),
});
type Pending = z.infer<typeof pendingSchema>;
type Turn = Extract<Command, { type: 'turn' }>;
type Start = Extract<Command, { type: 'start' | 'resume' }>;
type Payload<T> = T extends unknown ? Omit<T, 'protocol' | 'version'> : never;
type Api = Pick<TMatesClient, 'actor' | 'binding' | 'create' | 'detail' | 'input' | 'awaken' | 'stop' | 'exit'>;

function needsAction(run: Run): boolean {
  return !!run.data?.tunnels?.some(tunnel => tunnel.type !== 'INPUT_TUNNEL');
}

function diagnostic(error: unknown): TMatesError {
  return error instanceof TMatesError ? error : new TMatesError('tmates_invalid', 'Unexpected TMates response or state.');
}

function requireState(condition: unknown): asserts condition {
  if (!condition) throw new TMatesError('tmates_state', 'Incompatible TMates session or provider configuration.');
}

function uniqueHistory(run: Run): Message[] {
  const messages = run.data?.messages ?? [];
  if (new Set(messages.map(m => m.id)).size !== messages.length) {
    throw new TMatesError('tmates_conflict', 'Repeated message IDs in TMates history.');
  }
  return messages;
}

// A status can lag behind input/awaken. Only trust events beyond the
// recorded history boundary that belong to this exact input.
function turnHistory(run: Run, turn: Pending) {
  const messages = run.data?.messages ?? [];
  if (turn.offset && messages[turn.offset - 1]?.id !== turn.anchor) return;
  const fresh = uniqueHistory(run).slice(turn.offset);
  const users = fresh.filter(m => m.from[0] === 'USER');
  const user = users[0];
  if (!user) return;
  if (users.length > 1 || (turn.userMessage && user.id !== turn.userMessage) ||
      digest(user.content?.trim() ?? '') !== turn.promptHash) {
    throw new TMatesError('tmates_conflict', 'Another input changed this TMates run.');
  }
  return { last: fresh.at(-1)!.id, userId: user.id, userCreatedAt: user.createdAt,
    responses: fresh.slice(fresh.indexOf(user) + 1) };
}

function sawHil(turn: Pending): boolean {
  return !!(turn.hilSeen || turn.approvalBoundary || turn.form);
}

function unverifiedHil(id: string): TMatesError {
  return new TMatesError('tmates_hil_unverified',
    `Cannot verify the answer after human input. Check TMates #${id} manually before closing the topic. Do not retry the input.`);
}

// An idle session has no pending prompt to match. Its last observed message
// is still needed to distinguish old snapshots from a new, external input.
function idleHistory(run: Run, lastMessage?: string) {
  const history = uniqueHistory(run);
  if (!history.length || !lastMessage) return;
  const index = history.findIndex(message => message.id === lastMessage);
  if (index < 0) return;
  if (history.slice(index + 1).some(message => message.from[0] === 'USER')) {
    throw new TMatesError('tmates_history', 'Another input changed this TMates run.');
  }
  return history;
}

// Polls and control commands share one lane. A stop cannot race the next input,
// and a late detail snapshot can never complete a successor turn.
export class TMatesProvider {
  private state?: RemoteRunnerBackendState;
  private active?: Pending;
  private unresolved?: Pending;
  private finalAck = false;
  private receipts: z.infer<typeof receiptsSchema> = [];
  private closingStep?: 'checking' | 'stop' | 'exit';
  private inputObserved = false;
  private lastTurn?: string;
  private lastMessage?: string;
  private creating = false;
  private binding = '';
  private controlOnly = false;
  private mode: 'initial' | 'ready' | 'detached' | 'closing' | 'closed' = 'initial';
  private lane = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private lastProgress = '';
  private errors = 0;
  private model?: string;
  private effort?: string;

  constructor(private readonly api: Api, private readonly output: (event: RemoteRunnerEvent) => void) {}

  private emit(event: Payload<RemoteRunnerEvent>): void {
    if (!this.disposed) this.output({ protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION, ...event });
  }

  private snapshot(): RemoteRunnerBackendState {
    requireState(this.state);
    return {
      ...this.state,
      providerState: {
        binding: this.binding,
        ...(this.receipts.length ? { receipts: this.receipts.map(r => ({ ...r })) } : {}),
        ...(this.unresolved ? { unresolved: { ...this.unresolved } } : {}),
        ...(this.closingStep ? { closingStep: this.closingStep } : {}),
        ...(this.creating ? { creating: true } : {}),
        ...(this.lastMessage ? { lastMessage: this.lastMessage } : {}),
        ...(this.lastTurn ? { lastTurn: this.lastTurn } : {}),
        ...(this.active ? { pending: { ...this.active } } : {}),
      },
    };
  }

  private publish(): void { this.emit({ type: 'lineage_changed', state: this.snapshot() }); }

  // A host may disappear after saving the final's state but before handing
  // off its text. Recover by exact message identity without storing the text.
  private async recoverFinals(): Promise<RemoteRunnerPendingFinal[]> {
    if (!this.receipts.length || this.controlOnly) return [];
    requireState(this.finalAck);
    const histories = new Map<string, Message[]>();
    await Promise.all([...new Set(this.receipts.map(r => r.runId))].map(async id => {
      const run = await this.api.detail(id);
      const pending = this.active ?? this.unresolved;
      // This can be the only snapshot showing a new question. Save it in
      // ready, without emitting progress or lineage during the handshake.
      if (pending && id === this.state?.agentThreadId && needsAction(run)) this.observe(run, pending);
      histories.set(id, uniqueHistory(run));
    }));
    return this.receipts.map(({ turnId, runId, messageId, hash }) => {
      const reply = histories.get(runId)?.find(m => m.id === messageId);
      if (!reply || !isAnswer(reply) || digest(reply.content) !== hash) {
        throw new TMatesError('tmates_delivery', 'Cannot verify an unacknowledged answer. Check the TMates run.');
      }
      return { turnId, content: reply.content };
    });
  }

  private async start(command: Start): Promise<void> {
    requireState(!this.state);
    const previous = command.type === 'resume' ? command.state : undefined;
    const mode = command.type === 'resume' ? command.resumeMode : undefined;
    requireState(mode !== 'orphan-reconcile');
    this.binding = digest(JSON.stringify([this.api.binding, command.sessionId]));
    if (previous) {
      requireState(previous.provider === PROVIDER && previous.providerState?.binding === this.binding);
      // A rebuild replaces the run, but an earlier handoff can still be pending.
      this.receipts = receiptsSchema.parse(previous.providerState?.receipts ?? []);
      requireState(!previous.agentThreadId || /^[1-9]\d{0,31}$/.test(previous.agentThreadId));
    }
    // A durable close fence must be reconciled by the host through a
    // close-control resume (which drives stop/exit and commits the local row).
    // A normal reattach or an unexpected rebuild must never silently resume the
    // turn or clear the fence; fail the handshake closed so the host restores via
    // close recovery instead of admitting new input.
    const persistedCloseStep = z.enum(['checking', 'stop', 'exit'])
      .optional().parse(previous?.providerState?.closingStep);
    if (persistedCloseStep && mode !== 'close-control') {
      throw new TMatesError('tmates_close_recovery_required', 'TMates close recovery must complete through a close-control resume.');
    }
    if (previous && mode !== 'rebuild') {
      this.state = previous;
      this.lastTurn = z.string().optional().parse(previous.providerState?.lastTurn);
      this.creating = previous.providerState?.creating === true;
      this.lastMessage = z.string().optional().parse(previous.providerState?.lastMessage);
      this.closingStep = z.enum(['checking', 'stop', 'exit']).optional().parse(previous.providerState?.closingStep);
      this.unresolved = pendingSchema.optional().parse(previous.providerState?.unresolved);
      this.active = pendingSchema.optional().parse(previous.providerState?.pending);
      requireState(!this.active || previous.agentThreadId || this.creating);
      requireState(!this.creating || !previous.agentThreadId);
    } else {
      this.state = { provider: PROVIDER, version: 1, generation: (previous?.generation ?? 0) + 1,
        remoteSessionId: randomUUID() };
    }
    this.model = command.model;
    this.effort = command.reasoningEffort;
    this.controlOnly = mode === 'close-control' || !!this.closingStep;
    const pendingFinals = await this.recoverFinals();
    this.mode = this.controlOnly ? 'closing' : 'ready';
    const pending = this.mode === 'ready' ? this.active : undefined;
    // The host may process ready and an immediate failure in a single
    // read. Its ready snapshot must already contain the settled state.
    if (pending && this.creating) this.settle();
    this.emit({ type: 'ready', requestId: command.requestId, state: this.snapshot(),
      ...(pendingFinals.length ? { pendingFinals } : {}),
      ...(pending ? { recoveredTurn: {
        generation: this.state.generation, turnId: pending.turnId, startedAtMs: pending.startedAtMs,
        dispatchAttempt: pending.dispatchAttempt, trustedCaller: this.api.actor,
      } } : {}),
    });
    if (pending) {
      if (this.creating) {
        const { code, message } = this.unknownCreate();
        this.emit({ type: 'failure', turnId: pending.turnId, code, message, status: 'ambiguous', retryable: false });
      } else this.schedule(pending, 0);
    }
  }

  private unknownCreate(): TMatesError {
    return new TMatesError('tmates_create_unknown', 'Creation unconfirmed. Check TMates manually before starting a new session.');
  }

  private async turn(command: Turn): Promise<void> {
    const caller = command.trustedCaller;
    // Synthetic owner-batch and Super-Agent turns can carry a human owner.
    // Require a human Lark/card turn as well as the host-attested caller.
    // `retry-*` is the failure-card Retry/Continue/Edit lane and `cct_*` a
    // signed card click; both carry the attested original human caller below.
    const cardRetryLane = command.turnId.startsWith('retry-') || command.turnId.startsWith('cct_');
    const humanTurnId = command.turnId.startsWith('om_') || cardRetryLane;
    // The host tags a failure-card retry with source=failed_turn_recovery while
    // preserving the exact attested human principal. That single recovery source
    // is allowed only on the card/retry lanes; scheduled/internal sources such
    // as schedule_creator stay rejected.
    const recoverySourceAllowed = cardRetryLane && caller?.source === 'failed_turn_recovery';
    const sourceAllowed = caller?.source === undefined || recoverySourceAllowed;
    if (!humanTurnId || caller?.senderType !== 'user' || !sourceAllowed ||
        caller.taskContinuation || caller.taskId || caller.botOwner ||
        caller.requestLarkAppId !== this.api.actor.requestLarkAppId ||
        caller.requestUserOpenId !== this.api.actor.requestUserOpenId) {
      throw new TMatesError('tmates_caller', 'This TMates profile only accepts its configured human caller.');
    }
    if (this.creating) throw this.unknownCreate();
    requireState(this.state && this.mode === 'ready' && !this.active && !this.closingStep && command.turnId !== this.lastTurn);
    if (this.receipts.length >= MAX_REMOTE_RUNNER_PENDING_FINALS || this.receipts.some(r => r.turnId === command.turnId)) {
      throw new TMatesError('tmates_delivery', 'Waiting for the host to confirm delivery of previous answers.');
    }
    // An echo proves receipt of an input, not the outcome of an approval.
    // This also fences the host's retry and continue buttons after restart.
    if (this.unresolved && sawHil(this.unresolved) && this.state.agentThreadId) {
      throw unverifiedHil(this.state.agentThreadId);
    }
    const content = command.content.trim();
    requireState(content);
    const runId = this.state.agentThreadId;
    const turn: Pending = {
      turnId: command.turnId, dispatchAttempt: command.dispatchAttempt, startedAtMs: Date.now(),
      promptHash: digest(content), offset: 0, stopping: false, confirmed: false,
    };
    this.emit({ type: 'status', requestId: command.requestId, status: 'busy' });
    this.active = turn;
    this.inputObserved = false;
    this.lastProgress = '';
    this.errors = 0;
    let writing = false;
    try {
      if (runId) {
        const run = await this.api.detail(runId);
        if (this.disposed) return;
        if (this.unresolved && needsAction(run)) {
          // fail() publishes this evidence after discarding the unsent turn.
          this.unresolved.hilSeen = true;
          const prior = turnHistory(run, this.unresolved);
          if (prior) this.unresolved.userMessage = prior.userId;
          throw unverifiedHil(runId);
        }
        if (run.error || run.data?.errors?.length || run.queuedInputs?.length || !['WAITING', 'SLEEPING'].includes(run.displayStatus) || needsAction(run)) {
          throw new TMatesError('tmates_unavailable', 'Check the existing TMates run for pending work or approval.');
        }
        // A late echo for a timed-out write must not be mistaken for a
        // subsequent identical question. Reconcile it before taking an offset.
        if (this.unresolved) {
          const prior = turnHistory(run, this.unresolved);
          if (!prior) throw new TMatesError('tmates_input_unknown', 'Previous input unconfirmed. Check TMates before continuing.');
          this.lastMessage = prior.last;
          this.unresolved = undefined;
        }
        const history = idleHistory(run, this.lastMessage);
        if (!history) {
          throw new TMatesError('tmates_history', 'Missing TMates history. Check the run before continuing.');
        }
        turn.offset = history.length;
        turn.anchor = history.at(-1)!.id;
        this.publish();
        writing = true;
        if (run.displayStatus === 'SLEEPING') await this.api.awaken(runId, content);
        else await this.api.input(runId, content, run.data?.tunnels?.at(-1)?.id);
      } else {
        this.creating = true;
        this.publish();
        writing = true;
        this.state.agentThreadId = await this.api.create(content, this.model, this.effort);
        this.creating = false;
      }
      turn.confirmed = true;
      this.publish();
      this.schedule(turn, 0);
    } catch (error) {
      // Never retry an unconfirmed write, even if the gateway timed out.
      if (!writing || diagnostic(error).rejected) {
        this.creating = false;
        this.fail(error, 'failed');
      } else if (this.creating) {
        this.fail(this.unknownCreate(), 'ambiguous');
      } else {
        // An echo in the existing history can still confirm input/awaken.
        this.schedule(turn, 0);
      }
    }
  }

  private schedule(turn: Pending, delay = 3000): void {
    clearTimeout(this.timer);
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.lane = this.lane.then(async () => {
        if (this.disposed || this.active !== turn || this.mode !== 'ready') return;
        try {
          await this.poll(turn);
        } catch (error) {
          if (diagnostic(error).transient && ++this.errors <= 3) this.schedule(turn, 3000 * this.errors);
          else this.fail(error, 'ambiguous');
        }
      });
    }, delay);
  }

  // The first echo may be observed on an error or by a close worker.
  // Persist it before trusting another snapshot or issuing a control write.
  private observe(run: Run, turn: Pending) {
    const approval = needsAction(run);
    const first = approval && !sawHil(turn);
    const previous = turn.form;
    if (approval) turn.hilSeen = true;
    const userBefore = turn.userMessage;
    try {
      const history = turnHistory(run, turn);
      if (history) turn.userMessage = history.userId;
      if (approval) turn.form = observeForm(run, history?.userCreatedAt, previous, first);
      if (!history) return;
      const candidates = history.responses.filter(isAnswer);
      const reply = sawHil(turn)
        ? provenFormAnswer(run, turn.form, history.userCreatedAt, candidates)
        : candidates.at(-1);
      if (reply === null) turn.form = undefined;
      return { last: history.last, reply };
    } catch (error) {
      // Even a conflicting interrupt recheck can be our only glimpse of HIL.
      turn.form = undefined;
      throw error;
    } finally {
      // Publish only after invalidating conflicting evidence. A restart
      // between two snapshots must not restore a previously rejected answer.
      const firstEcho = userBefore !== turn.userMessage;
      if (this.mode !== 'initial' && (first || firstEcho || previous !== turn.form)) this.publish();
      if (first && this.mode === 'ready') {
        this.emit({ type: 'progress', turnId: turn.turnId,
          content: `TMates #${run.id} requires human input. Review the request in TMates.\n` });
      }
    }
  }

  private async poll(turn: Pending): Promise<void> {
    const id = this.state?.agentThreadId;
    requireState(id);
    const run = await this.api.detail(id, !!turn.form);
    this.errors = 0;
    const status = run.displayStatus;
    const age = Date.now() - turn.startedAtMs;
    const history = this.observe(run, turn);
    const waiting = status === 'WAITING' || status === 'SLEEPING' || status === 'RELEASED';
    if (run.error || run.data?.errors?.length || (!BUSY.has(status) && !waiting)) {
      if (turn.stopRequested && status === 'KILLED') this.stopped();
      else {
        // Keep the input proof even on a failed turn. A later close or retry
        // must not take ownership of work submitted elsewhere.
        this.unresolved = turn;
        this.fail(new TMatesError('tmates_run_failed', `Check TMates run ${id} for errors.`), 'failed');
      }
      return;
    }
    if (status !== this.lastProgress) {
      this.emit({ type: 'progress', turnId: turn.turnId, content: `TMates #${id} · ${status}\n` });
      this.lastProgress = status;
    }
    // WAITING may still be a stale snapshot from the previous turn, or a HIL
    // prompt. Neither proves this input was answered. Check the boundary and
    // user echo, including when an identical question was asked twice.
    this.inputObserved = !!history;
    const previousWait = turn.waitingSince;
    const approval = needsAction(run);
    if (waiting && !approval && !run.queuedInputs?.length) turn.waitingSince ??= Date.now();
    else turn.waitingSince = undefined;
    const confirmed = turn.confirmed || this.inputObserved;
    if (confirmed !== turn.confirmed || previousWait !== turn.waitingSince) {
      turn.confirmed = confirmed;
      this.publish();
    }
    if (turn.waitingSince !== undefined && history) {
      this.lastMessage = history.last;
      if (turn.stopping) {
        this.stopped();
        return;
      }
      if (turn.stopRequested) {
        // A lost stop receipt leaves any text seen before the interruption
        // inconclusive. It must not become a completed answer after restart.
        throw new TMatesError('tmates_stop_unknown', 'Check stop status in TMates.');
      }
      // The service can briefly show WAITING with the old text and no
      // tunnels after form submission, even if we missed the form itself.
      const ready = status !== 'WAITING' || run.data?.tunnels?.some(t => t.type === 'INPUT_TUNNEL' && t.id);
      const { reply } = history;
      if (ready && reply) {
        this.finish(reply.id, reply.content);
        return;
      }
    }
    if (age > 2 * 60 * 60_000 || (!turn.confirmed && age > 90_000) ||
        (turn.waitingSince !== undefined && Date.now() - turn.waitingSince > 120_000)) {
      if (sawHil(turn)) throw unverifiedHil(id);
      throw new TMatesError('tmates_timeout', `Check TMates #${id} before retrying. The remote task may still be running.`);
    }
    this.schedule(turn);
  }

  private settle(): string {
    requireState(this.active);
    this.lastTurn = this.active.turnId;
    this.active = undefined;
    clearTimeout(this.timer);
    return this.lastTurn;
  }

  private finish(messageId: string, content: string): void {
    const bytes = Buffer.byteLength(JSON.stringify(content));
    if (this.receipts.reduce((total, r) => total + r.bytes, bytes) > FINAL_BUDGET) {
      throw new TMatesError('tmates_size', 'Read the oversized answer in TMates.');
    }
    const runId = this.state?.agentThreadId;
    requireState(runId && this.active);
    const { dispatchAttempt } = this.active;
    const turnId = this.settle();
    if (this.finalAck) this.receipts.push({ turnId, dispatchAttempt, runId, messageId, hash: digest(content), bytes });
    this.emit({ type: 'final', turnId, content, state: this.snapshot() });
  }

  private fail(error: unknown, status: 'ambiguous' | 'failed' | 'cancelled'): void {
    const { code, message } = diagnostic(error);
    if (status === 'ambiguous' && !this.creating) this.unresolved = this.active;
    const turnId = this.settle();
    this.publish();
    this.emit({ type: 'failure', turnId, code, message, status, retryable: false });
  }

  private stopped(): void {
    this.fail(new TMatesError('tmates_stopped', 'TMates turn stopped.'), 'cancelled');
  }

  private async close(): Promise<void> {
    // An uncertain cancel fences host admission. A queued detail poll must
    // not publish a normal turn result after close has taken ownership.
    this.mode = 'closing';
    clearTimeout(this.timer);
    if (this.creating) throw this.unknownCreate();
    const id = this.state?.agentThreadId;
    if (id) {
      if (!this.closingStep) {
        this.closingStep = 'checking';
        this.publish();
      }
      // stop and exit are asynchronous. Never repeat a write on stale reads,
      // nor report closed while the sandbox is still being archived.
      const deadline = Date.now() + 55_000;
      const pending = this.active ?? this.unresolved;
      for (;;) {
        const run = await this.api.detail(id);
        const status = run.displayStatus;
        const idle = !run.queuedInputs?.length;
        // Permanent terminal states need no control write or history proof.
        // SLEEPING is different: it can predate a successful awaken.
        if (idle && TERMINAL.has(status)) break;
        const current = pending ? this.observe(run, pending) : idleHistory(run, this.lastMessage);
        if (idle && status === 'SLEEPING' && current) break;
        if (this.disposed || Date.now() >= deadline) {
          throw new TMatesError('tmates_close_pending', 'TMates has not confirmed close. Retry after the run settles.');
        }
        // A completed turn cannot own a later RUNNING snapshot.
        const stop: boolean = status === 'RUNNING' && idle && this.closingStep === 'checking' && !!pending && !pending.stopRequested;
        const exit = status === 'WAITING' && this.closingStep !== 'exit' && idle;
        if (current && (stop || exit)) {
          const previous = this.closingStep;
          this.closingStep = stop ? 'stop' : 'exit';
          this.publish();
          try {
            if (stop) await this.api.stop(id);
            else await this.api.exit(id);
          } catch (error) {
            if (diagnostic(error).rejected) {
              this.closingStep = previous;
              this.publish();
            }
            throw error;
          }
        }
        await new Promise<void>(resolve => setTimeout(resolve, 1500));
      }
    }
    this.unresolved = undefined;
    this.closingStep = undefined;
    if (this.active) {
      if (this.controlOnly) this.settle();
      else this.stopped();
    }
    this.mode = 'closed';
  }

  private async handle(command: Command): Promise<void> {
    const { requestId } = command;
    switch (command.type) {
      case 'hello':
        this.finalAck = command.requiredCapabilities.includes('final_ack') || !!command.optionalCapabilities?.includes('final_ack');
        this.emit({ type: 'hello', requestId, provider: PROVIDER,
          capabilities: [...REMOTE_RUNNER_BASE_CAPABILITIES, 'terminal_input', 'turn_recovery',
            ...(this.finalAck ? ['final_ack' as const] : [])] });
        return;
      case 'start':
      case 'resume': return this.start(command);
      case 'final_ack':
        requireState(this.finalAck && this.state);
        if (this.receipts.some(r => r.turnId === command.turnId)) {
          this.receipts = this.receipts.filter(r => r.turnId !== command.turnId);
          this.publish();
        }
        break;
      case 'turn': return this.turn(command);
      case 'terminal_input':
        if (command.data !== '\x03' || command.generation !== this.state?.generation || !this.active) {
          throw new TMatesError('terminal_input_no_active_turn', 'Only interruption of a live TMates turn is supported.');
        }
        if (this.mode !== 'ready' || this.closingStep) throw new TMatesError('tmates_closing', 'Closing the TMates run.');
        if (!this.active.stopping) {
          if (this.active.stopRequested) throw new TMatesError('tmates_stop_unknown', 'Check stop status in TMates.');
          if (!this.state.agentThreadId || !this.inputObserved || this.lastProgress !== 'RUNNING') {
            throw new TMatesError('terminal_input_not_ready', 'TMates is not running yet.');
          }
          // The previous poll might refer to work which was already replaced
          // from another client. Never send Ctrl-C based only on cached state.
          const run = await this.api.detail(this.state.agentThreadId);
          if (this.disposed) return;
          const history = this.observe(run, this.active);
          if (run.displayStatus !== 'RUNNING' || run.queuedInputs?.length || needsAction(run) || !history) {
            throw new TMatesError('terminal_input_not_ready', 'TMates is not running this turn.');
          }
          this.active.stopRequested = true;
          this.publish();
          try {
            await this.api.stop(this.state.agentThreadId);
          } catch (error) {
            if (!diagnostic(error).rejected) throw new TMatesError('tmates_stop_unknown', 'Check stop status in TMates.');
            this.active.stopRequested = false;
            this.publish();
            throw error;
          }
          this.active.stopping = true;
          this.publish();
        }
        break;
      case 'cancel': await this.close(); break;
      case 'detach':
        requireState(this.mode === 'ready' && !this.active);
        this.mode = 'detached';
        break;
      case 'reattach':
        requireState(this.mode === 'detached');
        this.mode = 'ready';
        break;
      case 'status': break;
      default: throw new TMatesError('tmates_unsupported', 'Unsupported TMates command.');
    }
    this.emit({ type: 'status', status: this.mode === 'closing' ? 'error' : this.active ? 'busy' : this.mode === 'initial' ? 'starting' : this.mode,
      requestId, state: this.snapshot() });
  }

  accept(command: Command): Promise<void> {
    this.lane = this.lane.then(async () => {
      if (this.disposed) return;
      try { await this.handle(command); }
      catch (error) {
        const { code, message } = diagnostic(error);
        this.emit({ type: 'failure', requestId: command.requestId, code, message,
          status: command.type === 'cancel' || code === 'tmates_stop_unknown' ? 'ambiguous' : 'failed',
          retryable: code === 'terminal_input_not_ready' });
      }
    });
    return this.lane;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}
