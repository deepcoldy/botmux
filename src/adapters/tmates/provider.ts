import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  REMOTE_RUNNER_BASE_CAPABILITIES, REMOTE_RUNNER_PROTOCOL, REMOTE_RUNNER_PROTOCOL_VERSION,
  type RemoteRunnerBackendState, type RemoteRunnerCommand as Command, type RemoteRunnerEvent,
} from '../backend/remote-runner-protocol.js';
import { digest, TMatesClient, TMatesError, type Run } from './client.js';

const PROVIDER = 'tmates';
const CLOSED = new Set(['RELEASED', 'KILLED', 'FAILED', 'SLEEPING']);
const BUSY = new Set(['PENDING', 'PREPARE', 'RUNNING', 'EXITING']);
const pendingSchema = z.object({
  turnId: z.string().min(1), dispatchAttempt: z.number().int().optional(),
  startedAtMs: z.number().int(), offset: z.number().int().nonnegative(),
  promptHash: z.string(), stopping: z.boolean(), confirmed: z.boolean(),
  anchor: z.string().optional(),
  waitingSince: z.number().optional(), stopRequested: z.boolean().optional(),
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

// A status can lag behind input/awaken. Only trust events beyond the
// recorded history boundary that belong to this exact input.
function turnHistory(run: Run, turn: Pending) {
  const messages = run.data?.messages ?? [];
  if (turn.offset && messages[turn.offset - 1]?.id !== turn.anchor) return;
  const fresh = messages.slice(turn.offset);
  const users = fresh.filter(m => m.from[0] === 'USER');
  if (users.length > 1 || (users.length && digest(users[0].content?.trim() ?? '') !== turn.promptHash)) {
    throw new TMatesError('tmates_conflict', 'Another input changed this TMates run.');
  }
  if (users.length) return { last: messages.at(-1)!.id, responses: fresh.slice(fresh.indexOf(users[0]) + 1) };
}

// Polls and control commands share one lane. A stop cannot race the next input,
// and a late detail snapshot can never complete a successor turn.
export class TMatesProvider {
  private state?: RemoteRunnerBackendState;
  private active?: Pending;
  private unresolved?: Pending;
  private closingStep?: 'stop' | 'exit';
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

  private start(command: Start): void {
    requireState(!this.state);
    const previous = command.type === 'resume' ? command.state : undefined;
    const mode = command.type === 'resume' ? command.resumeMode : undefined;
    requireState(mode !== 'orphan-reconcile');
    this.binding = digest(JSON.stringify([this.api.binding, command.sessionId]));
    if (previous) {
      requireState(previous.provider === PROVIDER && previous.providerState?.binding === this.binding);
      requireState(!previous.agentThreadId || /^[1-9]\d{0,31}$/.test(previous.agentThreadId));
    }
    if (previous && mode !== 'rebuild') {
      this.state = previous;
      this.lastTurn = z.string().optional().parse(previous.providerState?.lastTurn);
      this.creating = previous.providerState?.creating === true;
      this.lastMessage = z.string().optional().parse(previous.providerState?.lastMessage);
      this.closingStep = z.enum(['stop', 'exit']).optional().parse(previous.providerState?.closingStep);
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
    this.controlOnly = mode === 'close-control';
    this.mode = this.controlOnly ? 'closing' : 'ready';
    const pending = this.mode === 'ready' ? this.active : undefined;
    // The host may process ready and an immediate failure in a single
    // read. Its ready snapshot must already contain the settled state.
    if (pending && this.creating) this.settle();
    this.emit({ type: 'ready', requestId: command.requestId, state: this.snapshot(),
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
    if (caller?.senderType !== 'user' || caller.source !== undefined || caller.taskContinuation || caller.taskId ||
        caller.botOwner ||
        caller.requestLarkAppId !== this.api.actor.requestLarkAppId ||
        caller.requestUserOpenId !== this.api.actor.requestUserOpenId) {
      throw new TMatesError('tmates_caller', 'This TMates profile only accepts its configured human caller.');
    }
    if (this.creating) throw this.unknownCreate();
    requireState(this.state && this.mode === 'ready' && !this.active && !this.closingStep && command.turnId !== this.lastTurn);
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
        const history = run.data?.messages;
        const last = history?.findIndex(m => m.id === this.lastMessage) ?? -1;
        if (!history?.length || (this.lastMessage && (last < 0 || history.slice(last + 1).some(m => m.from[0] === 'USER')))) {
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

  private async poll(turn: Pending): Promise<void> {
    const id = this.state?.agentThreadId;
    requireState(id);
    const run = await this.api.detail(id);
    this.errors = 0;
    const status = run.displayStatus;
    const age = Date.now() - turn.startedAtMs;
    const waiting = status === 'WAITING' || status === 'SLEEPING' || status === 'RELEASED';
    if (run.error || run.data?.errors?.length || (!BUSY.has(status) && !waiting)) {
      if (turn.stopping && status === 'KILLED') this.stopped();
      else this.fail(new TMatesError('tmates_run_failed', `Check TMates run ${id} for errors.`), 'failed');
      return;
    }
    if (status !== this.lastProgress) {
      this.emit({ type: 'progress', turnId: turn.turnId, content: `TMates #${id} · ${status}\n` });
      this.lastProgress = status;
    }
    // WAITING may still be a stale snapshot from the previous turn, or a HIL
    // prompt. Neither proves this input was answered. Check the boundary and
    // user echo, including when an identical question was asked twice.
    const history = turnHistory(run, turn);
    this.inputObserved = !!history;
    const previousWait = turn.waitingSince;
    if (waiting && !run.queuedInputs?.length) turn.waitingSince ??= Date.now();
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
      if (needsAction(run)) {
        this.finish(`TMates #${id} requires human input. Review the request in TMates before continuing.`);
        return;
      }
      const reply = history.responses.reverse()
        .find(m => m.from.length === 1 && m.from[0] === 'MAIN_AGENT' && !m.notice && m.content?.trim());
      if (reply?.content) {
        if (Buffer.byteLength(JSON.stringify(reply.content)) > 3 * 1024 * 1024) {
          throw new TMatesError('tmates_size', 'Read the oversized answer in TMates.');
        }
        this.finish(reply.content);
        return;
      }
    }
    if (age > 2 * 60 * 60_000 || (!turn.confirmed && age > 90_000) ||
        (turn.waitingSince !== undefined && Date.now() - turn.waitingSince > 120_000)) {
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

  private finish(content: string): void {
    const turnId = this.settle();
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
      // stop and exit are asynchronous. Never repeat a write on stale reads,
      // nor report closed while the sandbox is still being archived.
      const deadline = Date.now() + 55_000;
      const pending = this.active ?? this.unresolved;
      for (;;) {
        const run = await this.api.detail(id);
        const status = run.displayStatus;
        const current = !pending || !!turnHistory(run, pending);
        const idle = !run.queuedInputs?.length;
        if (CLOSED.has(status) && idle && (status !== 'SLEEPING' || current)) break;
        if (this.disposed || Date.now() >= deadline) {
          throw new TMatesError('tmates_close_pending', 'TMates has not confirmed close. Retry after the run settles.');
        }
        const stop = status === 'RUNNING' && !this.closingStep && !pending?.stopRequested;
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
        this.emit({ type: 'hello', requestId, provider: PROVIDER,
          capabilities: [...REMOTE_RUNNER_BASE_CAPABILITIES, 'terminal_input', 'turn_recovery'] });
        return;
      case 'start':
      case 'resume': this.start(command); return;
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
