import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { logger } from '../../utils/logger.js';
import { stripAnsiForLog } from '../../utils/crash-log.js';
import {
  createProviderStderrForwarder,
  type ProviderStderrForwarder,
} from '../../services/provider-stderr-forwarder.js';
import type {
  ActiveTurnInterruptResult,
  ActiveTurnInterruptTarget,
  BackendTurnFailure,
  BackendTurnInput,
  BackendTurnSubmission,
  RemoteRunnerTurnHostContext,
  SessionAbortDestroyResult,
  SessionBackend,
  SessionDestroyResult,
  SessionShutdownDetachResult,
  SpawnOpts,
} from './types.js';
import {
  MAX_REMOTE_RUNNER_LINE_BYTES,
  MAX_REMOTE_RUNNER_STARTUP_RETRY_REARMS,
  REMOTE_RUNNER_BASE_CAPABILITIES,
  REMOTE_RUNNER_HOST_OPTIONAL_CAPABILITIES,
  REMOTE_RUNNER_SANDBOX_RESUME_RETRY_STAGE,
  REMOTE_RUNNER_SANDBOX_RETRY_STAGE,
  encodeRemoteRunnerCommand,
  normalizeRemoteRunnerBackendState,
  normalizeRemoteRunnerSteerSenderOpenId,
  normalizeRemoteRunnerUsageReport,
  parseRemoteRunnerEventLine,
  projectRemoteRunnerTrustedCaller,
  remoteRunnerCommand,
  remoteRunnerOutboundUsesHostFiles,
  type RemoteRunnerBackendState,
  type RemoteRunnerCapability,
  type RemoteRunnerCommand,
  type RemoteRunnerEvent,
  type RemoteRunnerOrphanVerdict,
  type RemoteRunnerOutboundMessage,
  type RemoteRunnerOutboundMessageResult,
  type RemoteRunnerPendingFinal,
  type RemoteRunnerRecoveredTurn,
  type RemoteRunnerSessionToolOperation,
  type RemoteRunnerSessionToolResult,
  type RemoteRunnerTerminalHistorySnapshot,
  type RemoteRunnerTurnCotEntry,
  type RemoteRunnerTurnTodos,
  type RemoteRunnerUsageReport,
  type RemoteRunnerTrustedCaller,
} from './remote-runner-protocol.js';
import {
  REMOTE_RUNNER_MAX_HANDSHAKE_TIMEOUT_MS,
  REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS,
  type RemoteRunnerConfig,
} from './remote-runner-config.js';
import { sessionChildEnvWithInject } from '../../core/session-env.js';
import { isUnconfirmedOutboundDeliveryFailure } from '../../services/bridge-fallback-gate.js';

type PendingRequest = {
  command: RemoteRunnerCommand;
  accept: (event: RemoteRunnerEvent) => boolean;
  resolve: (event: RemoteRunnerEvent) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type RemoteRunnerFailureEvent = Extract<RemoteRunnerEvent, { type: 'failure' }>;

/** Provider answers that mean the input was provably not applied because the
 * terminal cannot take it right now (as opposed to a transport failure). */
const REJECTED_TERMINAL_INPUT_CODES = new Set([
  'terminal_input_not_applied',
  'terminal_input_not_ready',
  'terminal_input_no_active_turn',
]);

/** Preserve the provider's structured failure classification across the
 * request Promise boundary. A plain Error loses whether an operation was
 * provably not applied and therefore safe to retry. */
class RemoteRunnerRequestError extends Error {
  constructor(readonly event: RemoteRunnerFailureEvent) {
    super(`${event.code}: ${event.message}`);
    this.name = 'RemoteRunnerRequestError';
  }
}

type OutboundOperation = {
  fingerprint: string;
  result: Promise<RemoteRunnerOutboundMessageResult>;
};

type SessionToolOperation = {
  fingerprint: string;
  result: Promise<RemoteRunnerSessionToolResult>;
};

/** A provider that has not natively started the turn yet is asked again at
 * this pace until the caller's stop deadline. */
const ACTIVE_TURN_INTERRUPT_RETRY_MS = 1_000;
/** Slack between the chat platform clock that stamps a stop message and this
 * host's clock, plus ingest latency of the message that started the turn. A
 * turn submitted later than this after the stop was issued is a successor. */
const ACTIVE_TURN_INTERRUPT_ISSUE_GRACE_MS = 2_000;
const MAX_SESSION_TOOLS_PER_TURN = 30;
const MAX_DEFERRED_RECOVERED_EVENTS = 128;

function boundedTimeout(value: number | undefined, fallback: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value! < 100 || value! > maximum) return fallback;
  return value!;
}

/**
 * Convert text newlines to the PTY contract expected by xterm without
 * disturbing standalone carriage returns used for in-place progress redraws.
 * `previousEndsWithCr` covers a CRLF pair split across two progress events.
 */
function normalizeIncrementalTerminalNewlines(
  value: string,
  previousEndsWithCr: boolean,
): string {
  const normalized = value.replace(/\r?\n/g, '\r\n');
  return previousEndsWithCr && value.startsWith('\n')
    ? normalized.slice(1)
    : normalized;
}

/**
 * Provider-neutral, JSONL-speaking remote execution backend.
 *
 * The child is a control-plane provider, not the model CLI itself. It owns the
 * remote compute/session APIs and must implement the public protocol. BotMux
 * owns trusted turn attribution, lifecycle fencing, persistence callbacks and
 * user-visible rendering; provider stdout is never treated as an implicit
 * terminal stream.
 */
export class RemoteRunnerBackend implements SessionBackend {
  private readonly requiredCapabilities: readonly RemoteRunnerCapability[];
  private readonly handshakeTimeoutMs: number;
  private readonly operationTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = '';
  private outputBuffer = '';
  private stderrBytes = 0;
  private stderrForwarder: ProviderStderrForwarder | null = null;
  private provider: string | null = null;
  private readonly providerCapabilities = new Set<string>();
  private state: RemoteRunnerBackendState | undefined;
  private terminalSnapshot = '';
  private activeTurnHasTerminalFrame = false;
  private terminalGeneration = -1;
  private terminalSequence = -1;
  private terminalCols: number | null = null;
  private terminalRows: number | null = null;
  private activeTurnId: string | null = null;
  private activeTurnInstanceId = 0;
  private activeTurnDispatchAttempt: number | undefined = undefined;
  private activeTurnHostContext: RemoteRunnerTurnHostContext = {};
  private activeTurnAccepted = false;
  private activeTurnAcceptedCb: (() => void) | null = null;
  private terminalInputRejectedCb: ((code: string) => void) | null = null;
  /** Host clock when the active turn was handed to submitTurn; null for a turn
   * recovered from an earlier host generation (it predates this process). */
  private activeTurnSubmittedAtMs: number | null = null;
  /** interruptActiveTurn callers waiting for the active turn to be accepted or
   * to end; woken on either edge and re-check state themselves. */
  private readonly activeTurnEdgeWaiters = new Set<() => void>();
  /** Stop calls and their actual terminal_input wire requests. A new final-
   * owning turn must not cross either fence: the provider's Ctrl-C command has
   * no target turn, so a late receipt/application otherwise lands on a successor. */
  private readonly pendingTurnStopFences = new Set<Promise<void>>();
  private readonly enforceFinalBindingCommit: boolean;
  private ready = false;
  private killed = false;
  private closing = false;
  private closeInFlight: Promise<SessionDestroyResult> | null = null;
  private closePrepared = false;
  private closeOutcomeUncertain = false;
  private shutdownDetaching = false;
  private shutdownDetachRemoteFencePossible = false;
  private shutdownDetachPrepared = false;
  private shutdownDetachEpoch = 0;
  private cancelShutdownDrain: (() => void) | null = null;
  private activeTurnRequestId: string | null = null;
  private exitEmitted = false;
  private startupPromise: Promise<void> | null = null;
  private turnSettled: Promise<void> = Promise.resolve();
  private settleTurn: (() => void) | null = null;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly outboundOperations = new Map<string, OutboundOperation>();
  /** Exact active turn, backend generation, and dispatch attempt whose
   * negotiated final outbound message has already been confirmed delivered by
   * the host transport. Cleared when the turn finishes or if a later outbound
   * message in the same turn is rejected or ends unknown. */
  private finalOutboundDelivered: {
    turnId: string;
    generation: number;
    dispatchAttempt: number | undefined;
    messageId: string;
  } | null = null;
  private readonly outboundResultWrites = new Map<number, number>();
  private readonly sessionToolOperations = new Map<string, SessionToolOperation>();
  private sessionToolOperationCount = 0;
  private readonly hostResultWrites = new Map<number, number>();
  private dataCb: ((data: string) => void) | null = null;
  private screenResyncCb: ((snapshot: string) => void) | null = null;
  private exitCb: ((code: number | null, signal: string | null) => void) | null = null;
  private taskDoneCb: (() => void) | null = null;
  private turnFinalCb: ((
    text: string,
    turnId?: string,
    hostContext?: RemoteRunnerTurnHostContext,
    unresolvedCredentialErrors?: string[],
  ) => void) | null = null;
  private turnFailureCb: ((failure: BackendTurnFailure) => void) | null = null;
  private recoveredTurn: RemoteRunnerRecoveredTurn | null = null;
  private orphanVerdictCb?: (verdict: RemoteRunnerOrphanVerdict) => void;
  private recoveredTurnHostContextPending = false;
  private deferredRecoveredEvents: RemoteRunnerEvent[] = [];
  private turnRecoveredCb: ((turn: RemoteRunnerRecoveredTurn) => void) | null = null;
  private pendingFinalCb: ((final: RemoteRunnerPendingFinal) => void) | null = null;
  /** Unconfirmed finals from the last `ready`, held until a callback takes them. */
  private undeliveredPendingFinals: RemoteRunnerPendingFinal[] = [];
  private outboundMessageCb: ((
    message: RemoteRunnerOutboundMessage,
    hostContext: RemoteRunnerTurnHostContext,
  ) => Promise<RemoteRunnerOutboundMessageResult>) | null = null;
  private sessionToolCb: ((operation: RemoteRunnerSessionToolOperation, hostContext?: RemoteRunnerTurnHostContext) => Promise<RemoteRunnerSessionToolResult>) | null = null;
  private readyCb: (() => void) | null = null;
  private stateCb: ((state: RemoteRunnerBackendState) => void) | null = null;
  private usageCb: ((usage: RemoteRunnerUsageReport) => void) | null = null;
  private accessUrlCb: ((url: string) => void) | null = null;
  private startupProgressCb: ((stage: string) => void) | null = null;
  private turnNoticeCb: ((notice: string) => void) | null = null;
  private externalAuthorizationCb: ((turnId: string) => void) | null = null;
  private turnCotCb?: (turnId: string, entries: RemoteRunnerTurnCotEntry[], dispatchAttempt?: number) => void;
  private publicProcessEntries: RemoteRunnerTurnCotEntry[] = [];
  private turnActivityCb: ((kind: string) => void) | null = null;
  private turnTodosCb: ((todos: RemoteRunnerTurnTodos) => void) | null = null;
  private terminalHistoryCb: ((history: RemoteRunnerTerminalHistorySnapshot) => void) | null = null;
  private terminalHistorySnapshot: RemoteRunnerTerminalHistorySnapshot | null = null;
  /** Deadline restarts granted to one startup on a retry stage. */
  private startupRetryRearms: { owner: string; count: number } | null = null;

  constructor(
    private readonly config: RemoteRunnerConfig,
    private readonly sessionId: string,
    initialState?: RemoteRunnerBackendState,
  ) {
    this.enforceFinalBindingCommit = (config.delegatedSlashCommands?.length ?? 0) > 0;
    this.requiredCapabilities = config.requiredCapabilities ?? REMOTE_RUNNER_BASE_CAPABILITIES;
    this.handshakeTimeoutMs = boundedTimeout(
      config.handshakeTimeoutMs,
      15_000,
      REMOTE_RUNNER_MAX_HANDSHAKE_TIMEOUT_MS,
    );
    this.operationTimeoutMs = boundedTimeout(
      config.operationTimeoutMs,
      30_000,
      REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS,
    );
    if (initialState) {
      const normalized = normalizeRemoteRunnerBackendState(initialState);
      if (!normalized) throw new Error('remote runner initial state is invalid');
      if (config.expectedProvider && normalized.provider !== config.expectedProvider) {
        throw new Error(`remote runner state provider ${normalized.provider} does not match ${config.expectedProvider}`);
      }
      this.state = normalized;
    }
  }

  spawn(bin: string, args: string[], opts: SpawnOpts): void {
    if (this.child) throw new Error('remote runner backend already spawned');
    if (this.killed) throw new Error('remote runner backend is closed');
    const child = spawnProcess(bin, args, {
      cwd: opts.cwd,
      env: sessionChildEnvWithInject(opts),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.stderrForwarder = createProviderStderrForwarder({
      onLine: line => logger.warn(`[remote-runner:${this.sessionId.slice(0, 8)}] provider stderr: ${line}`),
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (this.killed) return;
      const text = String(chunk);
      this.stderrBytes = Math.min(
        MAX_REMOTE_RUNNER_LINE_BYTES,
        this.stderrBytes + Buffer.byteLength(text, 'utf8'),
      );
      this.stderrForwarder?.push(text);
    });
    child.stdout.on('data', chunk => this.consumeStdout(String(chunk)));
    // A provider that stops reading (crashed, closed stdin) makes the next
    // write fail asynchronously with EPIPE. Each write callback already rejects
    // its own command and its caller decides the outcome, but the stream also
    // emits 'error'; unhandled, that is thrown at process level. Only record it
    // here so the failure is not escalated past the command that hit it.
    child.stdin.on('error', error => {
      logger.warn(`[remote-runner] provider stdin error: ${error.message}`);
    });
    child.on('error', error => this.failProtocol(`provider process error: ${error.message}`));
    child.on('exit', (code, signal) => {
      this.stderrForwarder?.flush();
      this.stderrForwarder = null;
      this.child = null;
      this.ready = false;
      const expected = this.killed || this.closePrepared || this.shutdownDetachPrepared;
      if (!expected && this.activeTurnId) {
        this.emitTurnFailure({
          turnId: this.activeTurnId,
          code: 'provider_exited',
          message: 'Remote runner provider exited before the turn reached a terminal state.',
          status: 'ambiguous',
          retryable: false,
        });
      } else if (this.activeTurnId) {
        this.finishActiveTurn();
      }
      const cancelDrain = this.cancelShutdownDrain;
      this.cancelShutdownDrain = null;
      cancelDrain?.();
      this.rejectPending(new Error('remote runner provider exited'));
      this.emitExit(code, signal);
    });
    this.startupPromise = this.initialize(opts);
    void this.startupPromise.catch(error => this.failProtocol(error.message));
  }

  /** Whether a follow-up can be steered right now: `ready` once the provider
   * acknowledged the active turn, `pending` while it is still being submitted,
   * `none` when no turn is active any more. */
  activeTurnSteerReadiness(): 'ready' | 'pending' | 'none' {
    if (!this.activeTurnId) return 'none';
    return this.activeTurnAccepted ? 'ready' : 'pending';
  }

  hasActiveTurnTerminalFrame(): boolean {
    return this.activeTurnHasTerminalFrame;
  }

  /** Fires when the provider acknowledges the active turn (busy ack or a
   * recovered turn), i.e. when a held steer becomes deliverable. */
  onActiveTurnAccepted(cb: () => void): void {
    this.activeTurnAcceptedCb = cb;
  }

  /** Fires when the provider refuses terminal input as not applicable right now. */
  onTerminalInputRejected(cb: (code: string) => void): void {
    this.terminalInputRejectedCb = cb;
  }

  /** What the provider negotiated for an in-flight turn. Only meaningful after
   * hello; the worker reports it to the daemon when the provider is ready. */
  activeTurnControls(): { steer: boolean; interrupt: boolean } {
    return {
      steer: !this.killed && this.ready && this.providerCapabilities.has('turn_steer'),
      interrupt: !this.killed && this.ready && this.providerCapabilities.has('terminal_input'),
    };
  }

  write(data: string): boolean {
    if (this.killed || !this.ready || !this.child || !this.providerCapabilities.has('terminal_input')) return false;
    if (!data || Buffer.byteLength(data, 'utf8') > MAX_REMOTE_RUNNER_LINE_BYTES) return false;
    const generation = this.state?.generation;
    if (generation === undefined) return false;
    const requestId = this.requestId('terminal-input');
    void this.request(
      remoteRunnerCommand('terminal_input', { requestId, generation, data }),
      event => event.type === 'status',
      this.operationTimeoutMs,
    ).catch(error => {
      logger.warn(`[remote-runner] terminal input was not acknowledged: ${error instanceof Error ? error.message : error}`);
      const code = error instanceof RemoteRunnerRequestError ? error.event.code : undefined;
      if (code && REJECTED_TERMINAL_INPUT_CODES.has(code)) this.terminalInputRejectedCb?.(code);
    });
    return true;
  }

  /**
   * Ctrl-C the active turn and report what the provider proved, instead of the
   * fire-and-forget `write('\x03')`. A turn that is not acknowledged yet, or
   * that the provider has not natively started, cannot take Ctrl-C (prompt
   * submission would swallow it); keep asking until `deadlineMs`.
   */
  async interruptActiveTurn(
    deadlineMs: number,
    target: ActiveTurnInterruptTarget = {},
  ): Promise<ActiveTurnInterruptResult> {
    const turnId = this.activeTurnId;
    if (!turnId || (target.expectedTurnId !== undefined && target.expectedTurnId !== turnId)) {
      return { outcome: 'no_active_turn' };
    }
    if (target.issuedAtMs !== undefined && this.activeTurnSubmittedAtMs !== null
        && this.activeTurnSubmittedAtMs > target.issuedAtMs + ACTIVE_TURN_INTERRUPT_ISSUE_GRACE_MS) {
      logger.info(`[remote-runner] stop issued before turn ${turnId.substring(0, 12)} was submitted; leaving it running`);
      return { outcome: 'no_active_turn' };
    }
    if (!this.providerCapabilities.has('terminal_input')) return { outcome: 'unknown', turnId };
    let releaseFence!: () => void;
    const fence = new Promise<void>(resolve => { releaseFence = resolve; });
    this.pendingTurnStopFences.add(fence);
    try {
      while (this.activeTurnId === turnId && !this.activeTurnAccepted) {
        if (Date.now() >= deadlineMs) return { outcome: 'not_ready', turnId };
        await this.waitForActiveTurnEdge(deadlineMs);
      }
      for (;;) {
        if (this.activeTurnId !== turnId) return { outcome: 'no_active_turn', turnId };
        const generation = this.state?.generation;
        if (!this.ready || !this.child || this.killed || generation === undefined) {
          return { outcome: 'unknown', turnId };
        }
        const requestId = this.requestId('terminal-input');
        // Keep the normal operation timeout so a late receipt is still consumed
        // as its answer rather than as a protocol violation; only this caller
        // stops waiting at its deadline.
        const receipt = this.request(
          remoteRunnerCommand('terminal_input', { requestId, generation, data: '\x03' }),
          event => event.type === 'status',
          this.operationTimeoutMs,
        );
        this.trackTurnStopWire(receipt);
        try {
          await this.withTimeout(
            receipt,
            Math.max(1, deadlineMs - Date.now()),
            'remote runner terminal_input receipt missed the stop deadline',
          );
          return { outcome: 'sent', turnId };
        } catch (error) {
          const failure = error instanceof RemoteRunnerRequestError ? error.event : null;
          if (failure?.code === 'terminal_input_no_active_turn') return { outcome: 'no_active_turn', turnId };
          // `not_applied` is what providers without the not_ready split answer
          // while the turn is still starting; both prove Ctrl-C was not sent.
          const notYet = failure !== null && failure.status !== 'ambiguous' && failure.retryable
            && (failure.code === 'terminal_input_not_ready' || failure.code === 'terminal_input_not_applied');
          if (!notYet) {
            logger.warn(`[remote-runner] stop of turn ${turnId.substring(0, 12)} is unconfirmed: ${error instanceof Error ? error.message : String(error)}`);
            return { outcome: 'unknown', turnId };
          }
          if (deadlineMs - Date.now() <= ACTIVE_TURN_INTERRUPT_RETRY_MS) return { outcome: 'not_ready', turnId };
          await this.waitForActiveTurnEdge(Date.now() + ACTIVE_TURN_INTERRUPT_RETRY_MS);
        }
      }
    } finally {
      this.pendingTurnStopFences.delete(fence);
      releaseFence();
    }
  }

  /** Track the provider request itself, not only the caller's shorter stop
   * deadline. withTimeout may return `unknown` while the request remains able
   * to reach the provider; its wire fence stays until response/request timeout. */
  private trackTurnStopWire(receipt: Promise<RemoteRunnerEvent>): void {
    const fence = receipt.then(() => undefined, (error: unknown) => {
      // A local operation timeout only stops listening; it cannot prove the
      // already-written Ctrl-C was never applied. Retire this provider generation
      // before any successor can be admitted. The same holds for an explicitly
      // ambiguous provider answer. Definitive non-ambiguous failures are safe.
      if (!(error instanceof RemoteRunnerRequestError) || error.event.status === 'ambiguous') {
        this.failProtocol(
          `remote runner stop wire did not reach a definitive outcome: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    this.pendingTurnStopFences.add(fence);
    void fence.then(() => {
      this.pendingTurnStopFences.delete(fence);
    });
  }

  private async waitForTurnStopFences(): Promise<void> {
    while (this.pendingTurnStopFences.size > 0) {
      await Promise.all([...this.pendingTurnStopFences]);
    }
  }

  /** Resolve when the active turn is accepted or ends, or at `deadlineMs`. */
  private waitForActiveTurnEdge(deadlineMs: number): Promise<void> {
    return new Promise(resolve => {
      const wake = (): void => {
        clearTimeout(timer);
        this.activeTurnEdgeWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(0, deadlineMs - Date.now()));
      timer.unref?.();
      this.activeTurnEdgeWaiters.add(wake);
    });
  }

  private wakeActiveTurnEdgeWaiters(): void {
    for (const wake of [...this.activeTurnEdgeWaiters]) wake();
  }

  async submitTurn(input: BackendTurnInput): Promise<BackendTurnSubmission> {
    // Stamped before startup: a turn handed over while the provider is still
    // starting was submitted when the user sent it, not when startup finished.
    const submittedAtMs = Date.now();
    try {
      if (!this.startupPromise) throw new Error('remote runner has not spawned');
      await this.startupPromise;
    } catch (error) {
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: error instanceof Error ? error.message : String(error),
      };
    }
    // A terminal_input Ctrl-C carries no target turn. Do not let a new final-
    // owning turn enter the provider while any stop call — or its late wire
    // request after a caller-side timeout — can still apply to the wrong turn.
    // Steers are different: they explicitly target the already-active turn.
    if (!input.activeTurnSteer) await this.waitForTurnStopFences();
    if (!this.child
        || this.killed
        || this.closing
        || this.closePrepared
        || this.closeOutcomeUncertain
        || this.shutdownDetaching
        || this.shutdownDetachRemoteFencePossible
        || this.shutdownDetachPrepared
        || !this.ready) {
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: 'remote runner is not accepting turns',
      };
    }
    if (input.activeTurnSteer) {
      return this.submitActiveTurnSteer(input);
    }
    if (this.activeTurnId) {
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: `remote runner turn ${this.activeTurnId} is still active`,
      };
    }
    let trustedCaller: RemoteRunnerTrustedCaller | undefined;
    try {
      trustedCaller = input.trustedCaller
        ? projectRemoteRunnerTrustedCaller(input.trustedCaller as typeof input.trustedCaller & Record<string, unknown>)
        : undefined;
    } catch (error) {
      // Projection is pre-dispatch validation, not an ambiguous pipe write.
      // Keep this provider generation available for a corrected successor.
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: error instanceof Error ? error.message : String(error),
      };
    }
    this.activeTurnInstanceId++;
    const capturedInstanceId = this.activeTurnInstanceId;
    this.activeTurnId = input.turnId;
    this.activeTurnDispatchAttempt = input.dispatchAttempt;
    this.activeTurnSubmittedAtMs = submittedAtMs;
    this.activeTurnHostContext = { ...(input.linkRefMode ? { linkRefMode: input.linkRefMode } : {}),
      ...(input.sessionOrigin ? { sessionOrigin: structuredClone(input.sessionOrigin) } : {}) };
    this.activeTurnAccepted = false;
    this.outboundOperations.clear();
    this.finalOutboundDelivered = null;
    this.outboundResultWrites.clear();
    this.sessionToolOperations.clear();
    this.sessionToolOperationCount = 0;
    this.hostResultWrites.clear();
    this.turnSettled = new Promise<void>(resolve => { this.settleTurn = resolve; });
    const requestId = this.requestId('turn');
    this.activeTurnRequestId = requestId;
    try {
      const acknowledgement = await this.request(remoteRunnerCommand('turn', {
        requestId,
        turnId: input.turnId,
        content: input.content,
        ...(input.dispatchAttempt !== undefined ? { dispatchAttempt: input.dispatchAttempt } : {}),
        ...(trustedCaller ? { trustedCaller } : {}),
      }), event => event.type === 'status' && event.status === 'busy', this.operationTimeoutMs);
      if (acknowledgement.type === 'failure') {
        const failure: BackendTurnFailure = {
          turnId: acknowledgement.turnId ?? input.turnId,
          code: acknowledgement.code,
          message: acknowledgement.message,
          status: acknowledgement.status,
          retryable: acknowledgement.retryable,
        };
        // Let submitTurn resolve first so the worker records the accepted
        // delivery before the terminal callback closes the same logical turn.
        setImmediate(() => {
          if (!this.killed
              && this.activeTurnInstanceId === capturedInstanceId
              && this.activeTurnId === failure.turnId) {
            this.emitTurnFailure(failure);
          }
        });
      }
      return { submitted: true };
    } catch (error) {
      if (this.activeTurnRequestId === requestId) this.activeTurnRequestId = null;
      const reason = error instanceof Error ? error.message : String(error);
      // Once the command entered the provider pipe, a missing ACK cannot prove
      // that execution did not start. Retire this provider generation and emit
      // an exact ambiguous terminal before any successor can be admitted.
      this.failProtocol(`turn acknowledgement failed: ${reason}`);
      return {
        submitted: false,
        submissionDisposition: 'dirty_unknown',
        failureReason: reason,
      };
    }
  }

  private async submitActiveTurnSteer(input: BackendTurnInput): Promise<BackendTurnSubmission> {
    const activeTurnId = this.activeTurnId;
    const generation = this.state?.generation;
    if (!activeTurnId || !this.activeTurnAccepted || generation === undefined) {
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: 'remote runner has no acknowledged active turn to steer',
      };
    }
    if (!this.providerCapabilities.has('turn_steer')) {
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: 'remote runner provider does not support active-turn steer',
      };
    }
    let trustedCaller: RemoteRunnerTrustedCaller | undefined;
    try {
      trustedCaller = input.trustedCaller
        ? projectRemoteRunnerTrustedCaller(input.trustedCaller as typeof input.trustedCaller & Record<string, unknown>)
        : undefined;
    } catch (error) {
      return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: error instanceof Error ? error.message : String(error),
      };
    }

    const requestId = this.requestId('turn-steer');
    // Only a provider that advertised `turn_steer_sender` gets it: an older one
    // may reject a turn_steer field it does not recognize.
    const steerSenderOpenId = this.providerCapabilities.has('turn_steer_sender')
      ? normalizeRemoteRunnerSteerSenderOpenId(input.steerSenderOpenId)
      : undefined;
    try {
      await this.request(remoteRunnerCommand('turn_steer', {
        requestId,
        turnId: activeTurnId,
        steerId: input.turnId,
        generation,
        content: input.content,
        ...(input.dispatchAttempt !== undefined ? { dispatchAttempt: input.dispatchAttempt } : {}),
        ...(trustedCaller ? { trustedCaller } : {}),
        ...(steerSenderOpenId ? { steerSenderOpenId } : {}),
      }), event => event.type === 'status' && event.status === 'busy', this.operationTimeoutMs);
      return { submitted: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof RemoteRunnerRequestError && error.event.status !== 'ambiguous') {
        return {
          submitted: false,
          submissionDisposition: 'untouched',
          failureReason: reason,
        };
      }
      if (error instanceof RemoteRunnerRequestError
        && this.providerCapabilities.has('turn_steer_unknown_survivable')) {
        // The provider keeps the active turn running and settles this steer
        // itself when the turn ends: an unconfirmed steer costs only this one
        // input, which goes back to the daemon without killing the provider.
        logger.warn(`[remote-runner] turn steer outcome unconfirmed; handing the input back: ${reason}`);
        return {
          submitted: false,
          submissionDisposition: 'untouched',
          failureReason: reason,
        };
      }
      // A timeout or provider-declared ambiguous result cannot prove whether the
      // steer reached the model. Retire the whole provider generation so neither
      // this subordinate input nor a successor can be replayed automatically.
      this.failProtocol(`turn steer acknowledgement failed: ${reason}`);
      return {
        submitted: false,
        submissionDisposition: 'dirty_unknown',
        failureReason: reason,
      };
    }
  }

  resize(cols: number, rows: number): void {
    if (this.killed || !this.ready || !this.child || !this.providerCapabilities.has('terminal_resize')) return;
    if (!Number.isSafeInteger(cols) || cols < 1 || cols > 1000
        || !Number.isSafeInteger(rows) || rows < 1 || rows > 1000) return;
    const generation = this.state?.generation;
    if (generation === undefined) return;
    const requestId = this.requestId('terminal-resize');
    void this.request(
      remoteRunnerCommand('terminal_resize', { requestId, generation, cols, rows }),
      event => event.type === 'status',
      this.operationTimeoutMs,
    ).catch(error => {
      logger.warn(`[remote-runner] terminal resize was not acknowledged: ${error instanceof Error ? error.message : error}`);
    });
  }

  onData(cb: (data: string) => void): void { this.dataCb = cb; }
  onScreenResync(cb: (snapshot: string) => void): void {
    this.screenResyncCb = cb;
    if (this.terminalSnapshot) {
      queueMicrotask(() => {
        if (this.screenResyncCb === cb) cb(this.terminalSnapshot);
      });
    }
  }
  onExit(cb: (code: number | null, signal: string | null) => void): void { this.exitCb = cb; }
  onTaskDone(cb: () => void): void { this.taskDoneCb = cb; }
  onTurnFinal(cb: (
    text: string,
    turnId?: string,
    hostContext?: RemoteRunnerTurnHostContext,
    unresolvedCredentialErrors?: string[],
  ) => void): void { this.turnFinalCb = cb; }
  onTurnFailure(cb: (failure: BackendTurnFailure) => void): void { this.turnFailureCb = cb; }
  onTurnRecovered(cb: (turn: RemoteRunnerRecoveredTurn) => void): void {
    this.turnRecoveredCb = cb;
    if (this.recoveredTurn) {
      const recovered = this.recoveredTurn;
      queueMicrotask(() => {
        if (this.turnRecoveredCb === cb && this.recoveredTurn === recovered) cb(recovered);
      });
    }
  }
  onPendingFinal(cb: (final: RemoteRunnerPendingFinal) => void): void {
    this.pendingFinalCb = cb;
    this.flushPendingFinals();
  }
  async acknowledgeFinal(turnId: string): Promise<boolean> {
    if (this.killed || !this.ready || !this.child || !this.providerCapabilities.has('final_ack')) return false;
    try {
      await this.request(
        remoteRunnerCommand('final_ack', { requestId: this.requestId('final-ack'), turnId }),
        event => event.type === 'status',
        this.handshakeTimeoutMs,
      );
      return true;
    } catch {
      return false;
    }
  }
  private flushPendingFinals(): void {
    const cb = this.pendingFinalCb;
    if (this.killed || !cb || this.undeliveredPendingFinals.length === 0) return;
    const finals = this.undeliveredPendingFinals;
    this.undeliveredPendingFinals = [];
    queueMicrotask(() => {
      if (this.killed || this.pendingFinalCb !== cb) return;
      for (const final of finals) {
        if (this.killed) break;
        cb(final);
      }
    });
  }
  setRecoveredTurnHostContext(
    turnId: string,
    context: RemoteRunnerTurnHostContext,
    beforeReplay?: () => void,
  ): boolean {
    if (this.killed
      || !this.recoveredTurnHostContextPending
      || this.recoveredTurn?.turnId !== turnId
      || this.activeTurnId !== turnId) return false;
    this.activeTurnHostContext = structuredClone(context);
    this.recoveredTurnHostContextPending = false;
    beforeReplay?.();
    if (this.killed || this.activeTurnId !== turnId) return false;
    // Cumulative display snapshots share one slot outside the bounded business
    // queue. Publish the latest one before a deferred final can settle the turn.
    if (this.publicProcessEntries.length) {
      this.turnCotCb?.(turnId, this.publicProcessEntries, this.activeTurnDispatchAttempt);
      if (this.killed || this.activeTurnId !== turnId) return true;
    }
    const deferred = this.deferredRecoveredEvents.splice(0);
    for (const event of deferred) {
      if (this.killed || !this.activeTurnId) break;
      this.handleEvent(event);
      if (this.killed) break;
    }
    return true;
  }
  onOutboundMessage(
    cb: (
      message: RemoteRunnerOutboundMessage,
      hostContext: RemoteRunnerTurnHostContext,
    ) => Promise<RemoteRunnerOutboundMessageResult>,
  ): void { this.outboundMessageCb = cb; }
  onSessionTool(
    cb: (operation: RemoteRunnerSessionToolOperation, hostContext?: RemoteRunnerTurnHostContext) => Promise<RemoteRunnerSessionToolResult>,
  ): void { this.sessionToolCb = cb; }
  onReady(cb: () => void): void {
    this.readyCb = cb;
    if (this.ready && !this.killed) {
      queueMicrotask(() => {
        if (!this.killed && this.ready && this.readyCb === cb) cb();
      });
    }
  }
  async waitUntilReady(): Promise<void> {
    if (!this.startupPromise) throw new Error('remote runner has not spawned');
    await this.startupPromise;
    if (!this.ready || !this.child || this.killed) {
      throw new Error('remote runner provider exited before startup completed');
    }
  }
  onBackendState(cb: (state: RemoteRunnerBackendState) => void): void {
    this.stateCb = cb;
    if (this.state) queueMicrotask(() => cb(this.state!));
  }
  onOrphanReconciliationVerdict(cb: (verdict: RemoteRunnerOrphanVerdict) => void): void {
    this.orphanVerdictCb = cb;
  }
  onUsageSnapshot(cb: (usage: RemoteRunnerUsageReport) => void): void {
    this.usageCb = cb;
  }
  onAccessUrl(cb: (url: string) => void): void { this.accessUrlCb = cb; }
  onStartupProgress(cb: (stage: string) => void): void {
    this.startupProgressCb = cb;
  }
  reportsStartupProgress(): boolean { return this.providerCapabilities.has('startup_progress'); }
  onTurnNotice(cb: (notice: string) => void): void {
    this.turnNoticeCb = cb;
  }
  onExternalAuthorizationRequested(cb: (turnId: string) => void): void {
    this.externalAuthorizationCb = cb;
  }
  onTurnCot(cb: (turnId: string, entries: RemoteRunnerTurnCotEntry[], dispatchAttempt?: number) => void): void {
    this.turnCotCb = cb;
  }

  onTurnActivity(cb: (kind: string) => void): void {
    this.turnActivityCb = cb;
  }
  onTurnTodos(cb: (todos: RemoteRunnerTurnTodos) => void): void {
    this.turnTodosCb = cb;
  }
  onTerminalHistory(cb: (history: RemoteRunnerTerminalHistorySnapshot) => void): void {
    this.terminalHistoryCb = cb;
    if (this.terminalHistorySnapshot) {
      const latest = this.terminalHistorySnapshot;
      queueMicrotask(() => {
        if (this.terminalHistoryCb === cb) cb(latest);
      });
    }
  }
  getTerminalHistory(): RemoteRunnerTerminalHistorySnapshot | null {
    return this.terminalHistorySnapshot;
  }

  captureCurrentScreen(): string { return this.terminalSnapshot || this.outputBuffer; }
  getPaneSize(): { cols: number; rows: number } | null {
    return this.terminalCols && this.terminalRows
      ? { cols: this.terminalCols, rows: this.terminalRows }
      : null;
  }
  getChildPid(): number | null { return this.child?.pid ?? null; }
  getBackendState(): RemoteRunnerBackendState | undefined { return this.state; }

  kill(): void {
    if (this.killed) return;
    this.teardownProcessAndState('remote runner backend killed');
  }

  async destroySession(): Promise<SessionDestroyResult> {
    if (this.closePrepared) return { ok: true };
    if (this.shutdownDetaching || this.shutdownDetachRemoteFencePossible || this.shutdownDetachPrepared) {
      return {
        ok: false,
        error: 'shutdown_detach_in_progress',
        recovery: 'retryable',
        admission: 'fenced',
      };
    }
    // The worker's restart teardown and an explicit close IPC can overlap. Share
    // one cancel request and outcome so the second caller cannot observe a
    // retryable failure and roll admission back while the first cancel is still
    // outstanding.
    if (this.closeInFlight) return this.closeInFlight;
    this.closing = true;
    const close = this.performDestroySession();
    this.closeInFlight = close;
    try {
      return await close;
    } finally {
      this.closeInFlight = null;
    }
  }

  private async performDestroySession(): Promise<SessionDestroyResult> {
    try {
      if (!this.startupPromise) throw new Error('remote runner has not spawned');
      await this.startupPromise;
      if (this.killed || !this.child) throw new Error('remote runner provider is unavailable');
      const event = await this.request(
        remoteRunnerCommand('cancel', { requestId: this.requestId('cancel') }),
        candidate => candidate.type === 'status' && candidate.status === 'closed',
        this.operationTimeoutMs,
      );
      if (event.type !== 'status' || event.status !== 'closed') throw new Error('provider did not confirm close');
      if (event.state && !this.applyState(event.state)) {
        throw new Error('provider returned invalid state while closing');
      }
      if (this.killed) throw new Error('remote runner backend is closed');
      this.closePrepared = true;
      return { ok: true };
    } catch (error) {
      if (error instanceof RemoteRunnerRequestError
          && error.event.status === 'failed'
          && error.event.retryable
          && !this.closeOutcomeUncertain) {
        this.closing = false;
        return {
          ok: false,
          error: error.message,
          recovery: 'retryable',
          admission: 'restorable',
        };
      }
      this.closeOutcomeUncertain = true;
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        recovery: 'uncertain',
        admission: 'fenced',
      };
    }
  }

  async abortDestroySession(): Promise<SessionAbortDestroyResult> {
    if (this.killed
        || this.closeInFlight
        || this.closePrepared
        || this.closeOutcomeUncertain
        || this.shutdownDetaching
        || this.shutdownDetachRemoteFencePossible
        || this.shutdownDetachPrepared
        || !this.child) {
      return { admissionRestored: false, reason: 'remote runner close outcome is not reversible' };
    }
    this.closing = false;
    return { admissionRestored: this.ready };
  }

  commitDestroySession(): void { this.kill(); }

  private shutdownOperationTimeoutMs(override: number | undefined): number {
    if (override === undefined) return this.operationTimeoutMs;
    if (!Number.isSafeInteger(override) || override < 100) {
      throw new Error('remote runner shutdown operation timeout is invalid');
    }
    return Math.min(this.operationTimeoutMs, override);
  }

  async prepareShutdownDetach(
    drainTimeoutMs?: number,
    operationTimeoutMs?: number,
  ): Promise<SessionShutdownDetachResult> {
    let detachTimeoutMs: number;
    try {
      detachTimeoutMs = this.shutdownOperationTimeoutMs(operationTimeoutMs);
    } catch (error) {
      return {
        ok: false,
        taskId: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (this.killed) {
      return { ok: false, taskId: null, error: 'provider process is unavailable' };
    }
    if (this.closing || this.closeInFlight || this.closePrepared || this.closeOutcomeUncertain) {
      return { ok: false, taskId: null, error: 'remote runner close is in progress' };
    }
    if (this.shutdownDetachPrepared) {
      return { ok: true, taskId: null };
    }
    const epoch = ++this.shutdownDetachEpoch;
    const prevCancelDrain = this.cancelShutdownDrain;
    this.cancelShutdownDrain = null;
    prevCancelDrain?.();
    this.shutdownDetaching = true;
    const isStillCurrent = (): boolean => (
      epoch === this.shutdownDetachEpoch
      && this.shutdownDetaching
      && !this.killed
      && !!this.child
    );
    try {
      if (!this.startupPromise) throw new Error('remote runner has not spawned');
      await this.startupPromise;
      if (!isStillCurrent()) {
        if (!this.killed && (epoch !== this.shutdownDetachEpoch || !this.shutdownDetaching)) {
          return { ok: false, taskId: null, error: 'shutdown_detach_aborted' };
        }
        throw new Error('provider process is unavailable');
      }
      if (!this.providerCapabilities.has('detach')
          || !this.providerCapabilities.has('reattach')) {
        if (epoch === this.shutdownDetachEpoch) {
          this.shutdownDetaching = false;
        }
        return {
          ok: false,
          taskId: null,
          error: 'remote runner does not support transactional detach',
        };
      }
      let cancelDrain: (() => void) | null = null;
      const drainCancelled = new Promise<never>((_resolve, reject) => {
        cancelDrain = (): void => {
          if (this.cancelShutdownDrain === cancelDrain) this.cancelShutdownDrain = null;
          reject(new Error(
            !this.killed && (epoch !== this.shutdownDetachEpoch || !this.shutdownDetaching)
              ? 'shutdown_detach_aborted'
              : 'provider process is unavailable',
          ));
        };
        this.cancelShutdownDrain = cancelDrain;
      });
      drainCancelled.catch(() => undefined);
      try {
        await this.withTimeout(
          Promise.race([this.turnSettled, drainCancelled]),
          drainTimeoutMs ?? this.operationTimeoutMs,
          'active turn did not settle before detach',
        );
      } finally {
        if (this.cancelShutdownDrain === cancelDrain) {
          this.cancelShutdownDrain = null;
        }
      }
      if (!isStillCurrent()) {
        if (!this.killed && (epoch !== this.shutdownDetachEpoch || !this.shutdownDetaching)) {
          return { ok: false, taskId: null, error: 'shutdown_detach_aborted' };
        }
        throw new Error('provider process is unavailable');
      }
      // From this point a transport failure cannot prove whether the provider
      // installed its detach fence. abortShutdownDetach must positively
      // reattach before local admission can be restored.
      this.shutdownDetachRemoteFencePossible = true;
      const event = await this.request(
        remoteRunnerCommand('detach', { requestId: this.requestId('detach') }),
        candidate => candidate.type === 'status' && candidate.status === 'detached',
        detachTimeoutMs,
      );
      if (!isStillCurrent()) {
        if (!this.killed && (epoch !== this.shutdownDetachEpoch || !this.shutdownDetaching)) {
          return { ok: false, taskId: null, error: 'shutdown_detach_aborted' };
        }
        throw new Error('provider process is unavailable');
      }
      if (event.type !== 'status' || event.status !== 'detached') throw new Error('provider did not confirm detach');
      if (event.state && !this.applyState(event.state)) {
        throw new Error('provider returned invalid state while detaching');
      }
      if (!isStillCurrent()) {
        if (!this.killed && (epoch !== this.shutdownDetachEpoch || !this.shutdownDetaching)) {
          return { ok: false, taskId: null, error: 'shutdown_detach_aborted' };
        }
        throw new Error('provider process is unavailable');
      }
      this.shutdownDetachPrepared = true;
      // The generic shutdown coordinator's taskId field is legacy Riff/Mojo
      // lineage.  Remote Runner lineage travels only through backendState, so
      // never alias agentThreadId into Session.riffParentTaskId.
      return { ok: true, taskId: null };
    } catch (error) {
      if (!this.shutdownDetachRemoteFencePossible && epoch === this.shutdownDetachEpoch) {
        this.shutdownDetaching = false;
      }
      if (!this.killed && (epoch !== this.shutdownDetachEpoch
          || (error instanceof Error && error.message === 'shutdown_detach_aborted'))) {
        return { ok: false, taskId: null, error: 'shutdown_detach_aborted' };
      }
      return {
        ok: false,
        taskId: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async abortShutdownDetach(operationTimeoutMs?: number): Promise<SessionShutdownDetachResult> {
    const epoch = ++this.shutdownDetachEpoch;
    const cancelDrain = this.cancelShutdownDrain;
    this.cancelShutdownDrain = null;
    cancelDrain?.();
    if (!this.child || this.killed || this.closing || this.closePrepared || this.closeOutcomeUncertain) {
      return { ok: false, taskId: null, error: 'provider process is unavailable' };
    }
    if (!this.shutdownDetachRemoteFencePossible) {
      this.shutdownDetachPrepared = false;
      this.shutdownDetaching = false;
      return { ok: true, taskId: null };
    }
    try {
      const event = await this.request(
        remoteRunnerCommand('reattach', { requestId: this.requestId('reattach') }),
        candidate => candidate.type === 'status' && candidate.status === 'ready',
        this.shutdownOperationTimeoutMs(operationTimeoutMs),
      );
      if (event.type !== 'status' || event.status !== 'ready') {
        throw new Error('provider did not confirm reattach');
      }
      if (event.state && !this.applyState(event.state)) {
        throw new Error('provider returned invalid state while reattaching');
      }
      if (!this.child
          || this.killed
          || this.closing
          || this.closePrepared
          || this.closeOutcomeUncertain
          || epoch !== this.shutdownDetachEpoch) {
        return { ok: false, taskId: null, error: 'provider process is unavailable' };
      }
      this.shutdownDetachPrepared = false;
      this.shutdownDetachRemoteFencePossible = false;
      this.shutdownDetaching = false;
      return { ok: true, taskId: null };
    } catch (error) {
      return {
        ok: false,
        taskId: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  commitShutdownDetach(): void { this.kill(); }

  private async initialize(opts: SpawnOpts): Promise<void> {
    if (this.killed) return;
    const helloId = this.requestId('hello');
    const hello = await this.request(
      remoteRunnerCommand('hello', {
        requestId: helloId,
        sessionId: this.sessionId,
        requiredCapabilities: [...this.requiredCapabilities],
        optionalCapabilities: REMOTE_RUNNER_HOST_OPTIONAL_CAPABILITIES
          .filter(capability => !this.requiredCapabilities.includes(capability)),
      }),
      event => event.type === 'hello',
      this.handshakeTimeoutMs,
    );
    if (this.killed) return;
    if (hello.type !== 'hello') throw new Error('remote runner hello response is invalid');
    if (this.config.expectedProvider && hello.provider !== this.config.expectedProvider) {
      throw new Error(`remote runner provider ${hello.provider} does not match ${this.config.expectedProvider}`);
    }
    const missing = this.requiredCapabilities.filter(capability => !hello.capabilities.includes(capability));
    if (missing.length > 0) throw new Error(`remote runner is missing required capabilities: ${missing.join(', ')}`);
    this.providerCapabilities.clear();
    for (const capability of hello.capabilities) this.providerCapabilities.add(capability);
    if (this.state && this.state.provider !== hello.provider) {
      throw new Error(`remote runner state provider ${this.state.provider} does not match handshake ${hello.provider}`);
    }
    this.provider = hello.provider;

    const requestId = this.requestId(this.state ? 'resume' : 'start');
    const command = this.state
      ? remoteRunnerCommand('resume', {
          requestId,
          sessionId: this.sessionId,
          cwd: opts.cwd,
          state: this.state,
          ...(opts.remoteResumeMode ? { resumeMode: opts.remoteResumeMode } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.modelBackendVariant ? { modelBackendVariant: opts.modelBackendVariant } : {}),
          ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        })
      : remoteRunnerCommand('start', {
          requestId,
          sessionId: this.sessionId,
          cwd: opts.cwd,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.modelBackendVariant ? { modelBackendVariant: opts.modelBackendVariant } : {}),
          ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        });
    const ready = await this.request(
      command,
      event => event.type === 'ready',
      this.handshakeTimeoutMs,
    );
    if (this.killed) return;
    if (ready.type !== 'ready') throw new Error('remote runner did not become ready');
    const orphanVerdict = opts.remoteResumeMode === 'orphan-reconcile'
        && this.providerCapabilities.has('orphan_reconciliation_verdict')
      ? ready.orphanReconciliation
      : undefined;
    if (orphanVerdict) {
      // Not an orphan: the provider kept this exact lineage (alive, or dormant
      // but resumable). Report the verdict before publishing readiness so the
      // control that requested the proof can settle instead of retrying.
      if (this.state
          && (ready.state.provider !== this.state.provider
            || ready.state.generation !== this.state.generation)) {
        throw new Error('remote runner orphan verdict changed the backend lineage');
      }
      this.orphanVerdictCb?.(orphanVerdict);
      if (this.killed) return;
    } else if (opts.remoteResumeMode === 'orphan-reconcile'
        && this.state
        && (ready.state.provider !== this.state.provider
          || ready.state.generation <= this.state.generation
          || !!ready.state.remoteSessionId)) {
      throw new Error('remote runner orphan reconciliation did not prove a missing remote generation');
    }
    // Rebuild resume state was validated and applied in handleEvent before its
    // same-chunk terminal events could be observed. Other start/resume modes
    // retain the existing initialize-time state transition.
    if ((command.type !== 'resume' || command.resumeMode !== 'rebuild')
        && !this.applyState(ready.state, true)) throw new Error('remote runner ready state is invalid');
    if (this.killed) return;
    this.ready = true;
    if (ready.pendingFinals) {
      if (!this.providerCapabilities.has('final_ack')) {
        throw new Error('remote runner offered pending finals without advertising final_ack');
      }
      this.undeliveredPendingFinals = [...ready.pendingFinals];
      this.flushPendingFinals();
    }
    this.readyCb?.();
  }

  private consumeStdout(chunk: string): void {
    if (this.killed) return;
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > MAX_REMOTE_RUNNER_LINE_BYTES) {
      this.failProtocol('remote runner emitted an oversized or unterminated event');
      return;
    }
    for (;;) {
      if (this.killed) return;
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      const event = parseRemoteRunnerEventLine(line, true);
      if (event === 'invalid_turn_cot') {
        logger.warn('[remote-runner] dropped invalid public process snapshot');
        continue;
      }
      if (!event) {
        this.failProtocol('remote runner emitted an invalid protocol event');
        return;
      }
      this.handleEvent(event);
      if (this.killed) return;
    }
  }

  private handleEvent(event: RemoteRunnerEvent): void {
    if (this.killed) return;
    if (this.recoveredTurnHostContextPending
      && 'turnId' in event
      && event.turnId === this.activeTurnId
      && ['progress', 'outbound_message', 'session_tool', 'turn_notice', 'external_actor_authorization_requested', 'turn_activity', 'turn_todos', 'final', 'failure'].includes(event.type)) {
      if (this.deferredRecoveredEvents.length >= MAX_DEFERRED_RECOVERED_EVENTS) {
        this.failProtocol('remote runner emitted too many events before recovered host context was restored');
        return;
      }
      this.deferredRecoveredEvents.push(event);
      return;
    }
    if (event.type === 'lineage_changed') {
      this.applyState(event.state);
      return;
    }
    if (event.type === 'turn_notice') {
      // Display-only and only about the turn running now; a late one is dropped.
      if (!this.providerCapabilities.has('turn_notice')) return;
      if (event.turnId !== this.activeTurnId || !this.activeTurnAccepted) return;
      this.turnNoticeCb?.(event.notice);
      return;
    }
    if (event.type === 'external_actor_authorization_requested') {
      if (!this.providerCapabilities.has('external_actor_authorization')) return;
      if (event.turnId !== this.activeTurnId || !this.activeTurnAccepted) return;
      this.externalAuthorizationCb?.(event.turnId);
      return;
    }
    if (event.type === 'turn_cot') {
      if (!this.providerCapabilities.has('turn_cot') || !this.activeTurnAccepted
          || event.turnId !== this.activeTurnId || event.dispatchAttempt !== this.activeTurnDispatchAttempt) return;
      const prior = this.publicProcessEntries;
      if (event.entries.length <= prior.length
          || !prior.every((entry, i) => isDeepStrictEqual(entry, event.entries[i]))) return;
      this.publicProcessEntries = event.entries;
      if (!this.recoveredTurnHostContextPending) {
        this.turnCotCb?.(event.turnId, event.entries, event.dispatchAttempt);
      }
      return;
    }
    if (event.type === 'turn_activity') {
      // Display-only: only the running, accepted turn's tool calls.
      if (!this.providerCapabilities.has('turn_activity')) return;
      if (event.turnId !== this.activeTurnId || !this.activeTurnAccepted) return;
      this.turnActivityCb?.(event.kind);
      return;
    }
    if (event.type === 'turn_todos') {
      // Display-only: latest plan/TODO snapshot for the running, accepted turn.
      if (!this.providerCapabilities.has('turn_todos')) return;
      if (event.turnId !== this.activeTurnId || !this.activeTurnAccepted) return;
      this.turnTodosCb?.(event.todos);
      return;
    }
    if (event.type === 'access_url') {
      this.accessUrlCb?.(event.url);
      return;
    }
    if (event.type === 'startup_progress') {
      // Display-only: a late or misdirected milestone is dropped rather than
      // failing the protocol. It is honored only while startup is genuinely in
      // progress — a start/resume request is pending, or the named turn has not
      // received its busy acknowledgement yet.
      const startupPending = event.turnId
        ? event.turnId === this.activeTurnId && !this.activeTurnAccepted
        : [...this.pendingRequests.values()].some(pending =>
          pending.command.type === 'start' || pending.command.type === 'resume');
      if (!startupPending || !this.providerCapabilities.has('startup_progress')) return;
      if ((event.stage === REMOTE_RUNNER_SANDBOX_RETRY_STAGE
          && this.providerCapabilities.has('startup_progress_retry'))
        || (event.stage === REMOTE_RUNNER_SANDBOX_RESUME_RETRY_STAGE
          && this.providerCapabilities.has('startup_progress_resume_retry'))) {
        this.rearmStartupForRetry(event.turnId);
      }
      this.startupProgressCb?.(event.stage);
      return;
    }
    if (event.type === 'terminal_screen') {
      const currentGeneration = this.state?.generation;
      if (currentGeneration !== undefined && event.generation < currentGeneration) return;
      if (currentGeneration !== undefined && event.generation > currentGeneration) {
        this.failProtocol('remote runner terminal screen is ahead of durable state generation');
        return;
      }
      if (event.generation < this.terminalGeneration
          || (event.generation === this.terminalGeneration && event.sequence <= this.terminalSequence)) return;
      this.terminalGeneration = event.generation;
      this.terminalSequence = event.sequence;
      this.terminalCols = event.cols;
      this.terminalRows = event.rows;
      // `tmux capture-pane -p` returns LF-separated rows.  A PTY normally
      // delivers CRLF; feeding bare LF into xterm keeps the previous column and
      // renders a diagonal/stair-step screen.  Normalize complete snapshots at
      // this transport boundary so the existing local terminal renderer sees
      // the same newline contract for local and remote tmux.
      const snapshot = event.snapshot
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\n$/, '')
        .replace(/\n/g, '\r\n');
      this.terminalSnapshot = snapshot;
      this.activeTurnHasTerminalFrame = this.activeTurnId !== null && stripAnsiForLog(snapshot).length > 0;
      this.outputBuffer = snapshot;
      // terminal_screen is an authoritative full viewport, not another PTY
      // byte delta.  Appending successive screens to onData makes the worker's
      // replay buffer retain one stale TUI frame per poll; after a refresh,
      // scrolling then reveals a stack of duplicated full-screen UIs.  Route
      // it through the SessionBackend snapshot/rebase channel instead.  Plain
      // progress events remain incremental onData output.
      this.screenResyncCb?.(snapshot);
      return;
    }
    if (event.type === 'terminal_history') {
      if (!this.providerCapabilities.has('terminal_history')) return;
      const currentGeneration = this.state?.generation;
      if (currentGeneration !== undefined && event.generation < currentGeneration) return;
      if (currentGeneration !== undefined && event.generation > currentGeneration) {
        this.failProtocol('remote runner terminal history is ahead of durable state generation');
        return;
      }
      if (this.terminalHistorySnapshot && event.generation < this.terminalHistorySnapshot.generation) return;
      const snapshot: RemoteRunnerTerminalHistorySnapshot = {
        generation: event.generation,
        cols: event.cols,
        rows: event.rows,
        capturedAtMs: event.capturedAtMs,
        gzipBase64: event.gzipBase64,
      };
      this.terminalHistorySnapshot = snapshot;
      this.terminalHistoryCb?.(snapshot);
      return;
    }
    if (event.type === 'progress') {
      if (!this.acceptAcknowledgedTurn(event.turnId)) return;
      // Providers send structured progress text rather than PTY bytes and may
      // therefore use ordinary LF-separated lines. xterm treats LF as
      // line-feed only (the cursor keeps its current column), producing a
      // diagonal/stair-step display. Normalize at this provider-neutral
      // terminal boundary while preserving existing CRLF and bare CR redraws.
      const content = normalizeIncrementalTerminalNewlines(
        event.content,
        this.outputBuffer.endsWith('\r'),
      );
      this.outputBuffer = `${this.outputBuffer}${content}`.slice(-MAX_REMOTE_RUNNER_LINE_BYTES);
      this.dataCb?.(content);
      return;
    }
    if (event.type === 'outbound_message') {
      this.handleOutboundMessage(event);
      return;
    }
    if (event.type === 'session_tool') {
      this.handleSessionTool(event);
      return;
    }
    if (event.type === 'final') {
      if (!this.acceptAcknowledgedTurn(event.turnId)) return;
      if ((this.hostResultWrites.get(this.activeTurnInstanceId) ?? 0) > 0) {
        this.failProtocol('remote runner emitted final before a host operation result was returned');
        return;
      }
      // Validate the entire final before publishing either durable state or usage.
      // A malformed usage report must not leave a failed turn partially bound.
      const usage = event.usage ? normalizeRemoteRunnerUsageReport(event.usage) : undefined;
      const invalidUsage = !!event.usage && (!usage || usage.generation !== (event.state ?? this.state)?.generation);
      if (this.enforceFinalBindingCommit && invalidUsage) {
        this.failProtocol('remote runner emitted usage for an invalid backend generation');
        return;
      }
      if (event.state && !this.applyState(event.state, true)) return;
      if (invalidUsage) {
        this.failProtocol('remote runner emitted usage for an invalid backend generation');
        return;
      }
      if (usage) this.usageCb?.(usage);
      // `outbound_message_final` is a bilateral terminal-delivery contract:
      // once the host has a verified delivered receipt, the provider's later
      // final event settles lifecycle only. Rejected/unknown outbound attempts
      // keep the provider final untouched so the user still receives an outcome.
      this.turnFinalCb?.(
        this.deliveredFinalForActiveTurn(event.turnId) ? '' : event.content,
        event.turnId,
        this.activeTurnHostContext,
        event.unresolvedCredentialErrors,
      );
      this.finishActiveTurn();
      this.taskDoneCb?.();
      return;
    }
    if (event.type === 'failure') {
      // A provider may reject a turn before its status:busy ACK. Correlate that
      // definitive terminal through requestId (or the sole active turn request)
      // so submitTurn does not time out and misclassify it as dirty_unknown.
      const pendingTurnRequestId = event.requestId
        ?? (event.turnId ? this.activeTurnRequestId : null)
        ?? undefined;
      const pending = pendingTurnRequestId
        ? this.pendingRequests.get(pendingTurnRequestId)
        : undefined;
      if (pending?.command.type === 'turn_steer') {
        const turnId = pending.command.turnId;
        // The active turn may legitimately finish (calling finishActiveTurn)
        // before the provider's turn_steer failure receipt arrives. Do not
        // require activeTurnId === turnId here; check only that an explicit
        // event.turnId does not contradict the steered turn.
        if (event.turnId && event.turnId !== turnId) {
          this.failProtocol('remote runner emitted a failure with mismatched turn steer acknowledgement');
          return;
        }
        clearTimeout(pending.timer);
        this.pendingRequests.delete(pendingTurnRequestId!);
        pending.reject(new RemoteRunnerRequestError(event));
        return;
      }
      if (pending?.command.type === 'turn') {
        const turnId = pending.command.turnId;
        if ((event.turnId && event.turnId !== turnId) || !this.acceptActiveTurn(turnId)) {
          this.failProtocol('remote runner emitted a failure with mismatched turn acknowledgement');
          return;
        }
        clearTimeout(pending.timer);
        this.pendingRequests.delete(pendingTurnRequestId!);
        this.activeTurnRequestId = null;
        pending.resolve(event);
        return;
      }
      if (pending) {
        // A failure answering any other request (terminal_input, resize, …)
        // settles only that request. Older providers attach the active turnId
        // to such receipts as context; it is not that turn's terminal.
        clearTimeout(pending.timer);
        this.pendingRequests.delete(pendingTurnRequestId!);
        pending.reject(new RemoteRunnerRequestError(event));
        return;
      }
      if (event.turnId) {
        if (event.requestId && event.requestId !== this.activeTurnRequestId) {
          this.failProtocol('remote runner emitted a turn failure for an unrelated request');
          return;
        }
        if (!this.acceptAcknowledgedTurn(event.turnId)) return;
        this.emitTurnFailure({
          turnId: event.turnId,
          code: event.code,
          message: event.message,
          status: event.status,
          retryable: event.retryable,
        });
        return;
      }
    }

    const id = 'requestId' in event ? event.requestId : undefined;
    if (!id) {
      this.failProtocol(`remote runner emitted uncorrelated ${event.type} event`);
      return;
    }
    const pending = this.pendingRequests.get(id);
    if (!pending || (event.type !== 'failure' && !pending.accept(event))) {
      this.failProtocol(`remote runner emitted unexpected ${event.type} response`);
      return;
    }
    if (event.type === 'ready' && event.pendingFinals && !this.providerCapabilities.has('final_ack')) {
      this.failProtocol('remote runner offered pending finals without advertising final_ack');
      return;
    }
    if (event.type === 'ready' && event.recoveredTurn) {
      // Adopt the recovered turn before resolving the resume request. A provider
      // may emit ready and a terminal event in one stdout chunk; promise
      // continuations do not run until consumeStdout returns, so deferring this
      // to initialize() would reject that terminal as an unacknowledged turn.
      if (pending.command.type !== 'resume') {
        this.failProtocol('remote runner reported a recovered turn outside resume');
        return;
      }
      if (!this.providerCapabilities.has('turn_recovery')) {
        this.failProtocol('remote runner reported a recovered turn without advertising turn_recovery');
        return;
      }
      if (event.recoveredTurn.generation !== event.state.generation) {
        this.failProtocol('remote runner recovered turn belongs to another backend generation');
        return;
      }
      if (this.activeTurnId) {
        this.failProtocol('remote runner reported recovery while another turn is active');
        return;
      }
      this.activeTurnInstanceId++;
      this.activeTurnId = event.recoveredTurn.turnId;
      this.activeTurnDispatchAttempt = event.recoveredTurn.dispatchAttempt;
      this.activeTurnSubmittedAtMs = null;
      this.activeTurnHostContext = {};
      this.recoveredTurnHostContextPending = true;
      this.deferredRecoveredEvents = [];
      this.activeTurnAccepted = true;
      this.finalOutboundDelivered = null;
      this.outboundResultWrites.clear();
      this.hostResultWrites.clear();
      this.turnSettled = new Promise<void>(resolve => { this.settleTurn = resolve; });
      this.recoveredTurn = event.recoveredTurn;
      this.turnRecoveredCb?.(event.recoveredTurn);
      if (this.killed) return;
      this.activeTurnAcceptedCb?.();
      if (this.killed) return;
      this.wakeActiveTurnEdgeWaiters();
    }
    if (event.type === 'ready' && pending.command.type === 'resume'
        && pending.command.resumeMode === 'rebuild') {
      if (this.state && event.state.generation <= this.state.generation) {
        this.failProtocol('remote runner rebuild did not advance the backend generation');
        return;
      }
      // A provider may write the first screen for the rebuilt generation in
      // the same stdout chunk as ready. Promise continuations cannot apply the
      // state in initialize() until that whole chunk has been consumed, so make
      // the new generation durable before resolving the resume request. Keep
      // the request queued until every failure branch has settled it.
      try {
        if (!this.applyState(event.state, true)) return;
      } catch (error) {
        this.failProtocol(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    clearTimeout(pending.timer);
    this.pendingRequests.delete(id);
    let turnJustAccepted = false;
    if (pending.command.type === 'turn' && this.activeTurnRequestId === id
        && event.type === 'status' && event.status === 'busy') {
      turnJustAccepted = !this.activeTurnAccepted;
      this.activeTurnAccepted = true;
    }
    if (event.type === 'failure') pending.reject(new RemoteRunnerRequestError(event));
    else pending.resolve(event);
    if (turnJustAccepted) {
      this.activeTurnAcceptedCb?.();
      this.wakeActiveTurnEdgeWaiters();
    }
  }

  private acceptActiveTurn(turnId: string): boolean {
    if (this.activeTurnId === turnId) return true;
    this.failProtocol(`remote runner event turn ${turnId} does not match active turn`);
    return false;
  }

  private acceptAcknowledgedTurn(turnId: string): boolean {
    if (!this.acceptActiveTurn(turnId)) return false;
    if (this.activeTurnAccepted) return true;
    this.failProtocol(`remote runner emitted a turn event before the busy acknowledgement`);
    return false;
  }

  private outboundFingerprint(message: RemoteRunnerOutboundMessage): string {
    return createHash('sha256').update(JSON.stringify([
      message.turnId,
      message.generation,
      message.content,
      message.responseKind,
      message.mention,
      message.mentions ?? [],
      message.images ?? [],
      message.files ?? [],
      message.scheduleRemoveSelf ?? false,
    ])).digest('hex');
  }

  private handleOutboundMessage(message: RemoteRunnerOutboundMessage): void {
    if (!this.providerCapabilities.has('outbound_message')) {
      this.failProtocol('remote runner emitted outbound_message without advertising the capability');
      return;
    }
    if (message.mention === 'explicit'
        && !this.providerCapabilities.has('outbound_message_explicit_mention')) {
      this.failProtocol(
        'remote runner emitted explicit outbound mentions without advertising the capability',
      );
      return;
    }
    if (message.responseKind === 'final'
        && (!this.providerCapabilities.has('outbound_message_final')
          || !this.requiredCapabilities.includes('outbound_message_final'))) {
      this.failProtocol(
        'remote runner emitted a final outbound message without explicit host and provider capability',
      );
      return;
    }
    if (message.scheduleRemoveSelf
        && (!this.providerCapabilities.has('outbound_message_schedule_self_cleanup')
          || !this.requiredCapabilities.includes('outbound_message_schedule_self_cleanup'))) {
      this.failProtocol(
        'remote runner requested scheduled self-cleanup without explicit host and provider capability',
      );
      return;
    }
    if (remoteRunnerOutboundUsesHostFiles(message)
        && !this.providerCapabilities.has('outbound_message_host_files')) {
      this.failProtocol(
        'remote runner emitted outbound host files without advertising the capability',
      );
      return;
    }
    if (!this.acceptAcknowledgedTurn(message.turnId)) return;
    if (message.generation !== this.state?.generation) {
      this.failProtocol('remote runner outbound message belongs to another backend generation');
      return;
    }

    const fingerprint = this.outboundFingerprint(message);
    const existing = this.outboundOperations.get(message.operationId);
    let result: Promise<RemoteRunnerOutboundMessageResult>;
    if (existing) {
      result = existing.fingerprint === fingerprint
        ? existing.result
        : Promise.resolve({
            outcome: 'rejected',
            code: 'operation_id_conflict',
            message: 'The outbound operation id was reused with a different payload.',
          });
    } else {
      const callback = this.outboundMessageCb;
      result = callback
        ? Promise.resolve().then(() => callback(message, this.activeTurnHostContext)).catch((error): RemoteRunnerOutboundMessageResult => ({
            outcome: 'unknown',
            code: 'outbound_delivery_unknown',
            message: (error instanceof Error ? error.message : String(error)).slice(0, 4096)
              || 'Outbound delivery failed with an unknown result.',
          }))
        : Promise.resolve({
            outcome: 'rejected',
            code: 'outbound_delivery_unavailable',
            message: 'The BotMux host did not install an outbound message handler.',
          });
      this.outboundOperations.set(message.operationId, { fingerprint, result });
    }

    const capturedInstanceId = this.activeTurnInstanceId;
    const submittedDispatchAttempt = this.activeTurnDispatchAttempt;
    this.outboundResultWrites.set(
      capturedInstanceId,
      (this.outboundResultWrites.get(capturedInstanceId) ?? 0) + 1,
    );
    this.hostResultWrites.set(
      capturedInstanceId,
      (this.hostResultWrites.get(capturedInstanceId) ?? 0) + 1,
    );
    let outboundSettled = false;
    const settlePendingOutbound = (): void => {
      if (outboundSettled) return;
      outboundSettled = true;
      if (this.activeTurnInstanceId !== capturedInstanceId) return;
      const pendingOutbound = this.outboundResultWrites.get(capturedInstanceId);
      if (pendingOutbound === undefined) return;
      if (pendingOutbound <= 1) this.outboundResultWrites.delete(capturedInstanceId);
      else this.outboundResultWrites.set(capturedInstanceId, pendingOutbound - 1);
    };
    void result.then(async (settled) => {
      settlePendingOutbound();
      if (this.killed
          || this.activeTurnInstanceId !== capturedInstanceId
          || this.activeTurnId !== message.turnId
          || this.state?.generation !== message.generation
          || this.activeTurnDispatchAttempt !== submittedDispatchAttempt) return;
      if (message.responseKind === 'final' && settled.outcome === 'delivered') {
        this.finalOutboundDelivered = {
          turnId: message.turnId,
          generation: message.generation,
          dispatchAttempt: submittedDispatchAttempt,
          messageId: settled.messageId,
        };
      } else if (settled.outcome !== 'delivered' && this.finalOutboundDelivered?.turnId === message.turnId) {
        this.finalOutboundDelivered = null;
      }
      await this.send(remoteRunnerCommand('outbound_message_result', {
        requestId: this.requestId('outbound-message-result'),
        operationId: message.operationId,
        turnId: message.turnId,
        generation: message.generation,
        result: settled,
      }));
    }).catch(error => {
      settlePendingOutbound();
      if (!this.killed
          && this.activeTurnInstanceId === capturedInstanceId
          && this.activeTurnId === message.turnId) {
        this.failProtocol(
          `remote runner outbound message result could not be returned: ${error instanceof Error ? error.message : error}`,
        );
      }
    }).finally(() => {
      if (this.activeTurnInstanceId !== capturedInstanceId) return;
      const pending = this.hostResultWrites.get(capturedInstanceId);
      if (pending === undefined) return;
      if (pending <= 1) this.hostResultWrites.delete(capturedInstanceId);
      else this.hostResultWrites.set(capturedInstanceId, pending - 1);
    });
  }

  private sessionToolFingerprint(operation: RemoteRunnerSessionToolOperation): string {
    return createHash('sha256').update(JSON.stringify([
      operation.turnId,
      operation.generation,
      operation.request,
      operation.controllerOpenId ?? null,
    ])).digest('hex');
  }

  private handleSessionTool(operation: RemoteRunnerSessionToolOperation): void {
    if (!this.providerCapabilities.has('session_tool')) {
      this.failProtocol('remote runner emitted session_tool without advertising the capability');
      return;
    }
    const scheduleTool = operation.request.tool.startsWith('schedule.');
    if (scheduleTool && (!this.providerCapabilities.has('session_tool_schedule')
        || !this.requiredCapabilities.includes('session_tool_schedule'))) {
      this.failProtocol(
        'remote runner emitted a schedule session tool without explicit host and provider capability',
      );
      return;
    }
    if (operation.controllerOpenId
        && (!scheduleTool
          || !this.providerCapabilities.has('session_tool_schedule_actor')
          || !this.requiredCapabilities.includes('session_tool_schedule_actor'))) {
      this.failProtocol(
        'remote runner emitted a schedule Actor without explicit host and provider capability',
      );
      return;
    }
    if (!this.acceptAcknowledgedTurn(operation.turnId)) return;
    if (operation.generation !== this.state?.generation) {
      this.failProtocol('remote runner session tool belongs to another backend generation');
      return;
    }

    const fingerprint = this.sessionToolFingerprint(operation);
    const existing = this.sessionToolOperations.get(operation.operationId);
    let result: Promise<RemoteRunnerSessionToolResult>;
    if (existing) {
      result = existing.fingerprint === fingerprint
        ? existing.result
        : Promise.resolve({
            outcome: 'rejected',
            code: 'operation_id_conflict',
            message: 'The session tool operation id was reused with a different payload.',
          });
    } else if (this.sessionToolOperationCount >= MAX_SESSION_TOOLS_PER_TURN) {
      result = Promise.resolve({
        outcome: 'rejected',
        code: 'session_tool_rate_limited',
        message: `A remote turn may execute at most ${MAX_SESSION_TOOLS_PER_TURN} session tools.`,
      });
    } else {
      this.sessionToolOperationCount++;
      const callback = this.sessionToolCb;
      const attachmentTransfer: 'inline' | 'host_file' =
        this.providerCapabilities.has('session_tool_attachment_files')
          ? 'host_file'
          : 'inline';
      const baseContext = structuredClone(this.activeTurnHostContext);
      const hasHostContext = !!baseContext.sessionOrigin || attachmentTransfer === 'host_file';
      const context: RemoteRunnerTurnHostContext = {
        ...baseContext,
        attachmentTransfer,
      };
      result = callback
        ? Promise.resolve().then(() => hasHostContext ? callback(operation, context) : callback(operation)).catch((error): RemoteRunnerSessionToolResult => ({
            outcome: 'unknown',
            code: 'session_tool_execution_unknown',
            message: (error instanceof Error ? error.message : String(error)).slice(0, 4096)
              || 'The session tool failed with an unknown result.',
          }))
        : Promise.resolve({
            outcome: 'rejected',
            code: 'session_tool_unavailable',
            message: 'The BotMux host did not install a session tool handler.',
          });
      this.sessionToolOperations.set(operation.operationId, { fingerprint, result });
    }

    const capturedInstanceId = this.activeTurnInstanceId;
    const submittedDispatchAttempt = this.activeTurnDispatchAttempt;
    this.hostResultWrites.set(
      capturedInstanceId,
      (this.hostResultWrites.get(capturedInstanceId) ?? 0) + 1,
    );
    void result.then(async (settled) => {
      if (this.killed
          || this.activeTurnInstanceId !== capturedInstanceId
          || this.activeTurnId !== operation.turnId
          || this.state?.generation !== operation.generation
          || this.activeTurnDispatchAttempt !== submittedDispatchAttempt) return;
      await this.send(remoteRunnerCommand('session_tool_result', {
        requestId: this.requestId('session-tool-result'),
        operationId: operation.operationId,
        turnId: operation.turnId,
        generation: operation.generation,
        result: settled,
      }));
    }).catch(error => {
      if (!this.killed
          && this.activeTurnInstanceId === capturedInstanceId
          && this.activeTurnId === operation.turnId) {
        this.failProtocol(
          `remote runner session tool result could not be returned: ${error instanceof Error ? error.message : error}`,
        );
      }
    }).finally(() => {
      if (this.activeTurnInstanceId !== capturedInstanceId) return;
      const pending = this.hostResultWrites.get(capturedInstanceId);
      if (pending === undefined) return;
      if (pending <= 1) this.hostResultWrites.delete(capturedInstanceId);
      else this.hostResultWrites.set(capturedInstanceId, pending - 1);
    });
  }

  private deliveredFinalForActiveTurn(turnId: string | undefined): { messageId: string } | null {
    const delivered = this.finalOutboundDelivered;
    if (!turnId
        || !delivered
        || delivered.turnId !== turnId
        || this.state?.generation === undefined
        || delivered.generation !== this.state.generation
        || delivered.dispatchAttempt !== this.activeTurnDispatchAttempt
        || (this.outboundResultWrites.get(this.activeTurnInstanceId) ?? 0) > 0) {
      return null;
    }
    return { messageId: delivered.messageId };
  }

  private emitTurnFailure(failure: BackendTurnFailure): void {
    const deliveredFinal = failure.status !== 'cancelled'
      && !isUnconfirmedOutboundDeliveryFailure(failure.code, failure.message)
      ? this.deliveredFinalForActiveTurn(failure.turnId)
      : null;
    this.turnFailureCb?.({
      ...failure,
      ...(this.activeTurnHostContext.sessionOrigin ? { sessionOrigin: this.activeTurnHostContext.sessionOrigin } : {}),
      ...(deliveredFinal
        ? {
            finalOutboundDelivered: true as const,
            finalOutboundMessageId: deliveredFinal.messageId,
          }
        : {}),
    });
    this.finishActiveTurn();
    this.taskDoneCb?.();
  }

  private finishActiveTurn(): void {
    this.activeTurnInstanceId++;
    this.publicProcessEntries = [];
    this.activeTurnId = null;
    this.activeTurnDispatchAttempt = undefined;
    this.activeTurnHasTerminalFrame = false;
    this.activeTurnSubmittedAtMs = null;
    this.activeTurnHostContext = {};
    this.activeTurnAccepted = false;
    this.activeTurnRequestId = null;
    this.recoveredTurn = null;
    this.recoveredTurnHostContextPending = false;
    this.deferredRecoveredEvents = [];
    this.outboundOperations.clear();
    this.finalOutboundDelivered = null;
    this.sessionToolOperations.clear();
    this.sessionToolOperationCount = 0;
    this.hostResultWrites.clear();
    this.outboundResultWrites.clear();
    const settle = this.settleTurn;
    this.settleTurn = null;
    settle?.();
    this.wakeActiveTurnEdgeWaiters();
  }

  private applyState(value: RemoteRunnerBackendState, finalBindingCommit = false): boolean {
    const state = normalizeRemoteRunnerBackendState(value);
    if (!state || (this.provider && state.provider !== this.provider)) {
      this.failProtocol('remote runner emitted invalid or foreign backend state');
      return false;
    }
    if (this.state) {
      if (state.generation < this.state.generation) {
        this.failProtocol('remote runner backend state generation moved backwards');
        return false;
      }
      if (state.generation === this.state.generation
          && this.state.remoteSessionId
          && state.remoteSessionId !== this.state.remoteSessionId) {
        this.failProtocol('remote runner changed or cleared remote session without advancing generation');
        return false;
      }
    }
    // Business bindings are a provider-session invariant, including idle gaps
    // and late events after a turn settles. Compute lineage may still advance
    // independently as long as it preserves the committed business snapshot.
    if (this.enforceFinalBindingCommit && this.state && !finalBindingCommit
        && (state.agentThreadId !== this.state.agentThreadId
          || !isDeepStrictEqual(state.providerState, this.state.providerState))) {
      this.failProtocol('delegated slash binding changes must be published in final.state');
      return false;
    }
    const generationAdvanced = this.state !== undefined && state.generation > this.state.generation;
    this.state = state;
    if (generationAdvanced) {
      this.activeTurnHasTerminalFrame = false;
      this.terminalSnapshot = '';
      this.terminalGeneration = state.generation;
      this.terminalSequence = -1;
      this.terminalCols = null;
      this.terminalRows = null;
    }
    this.stateCb?.(state);
    return true;
  }

  private requestId(prefix: string): string { return `${prefix}:${randomUUID()}`; }

  private request(
    command: RemoteRunnerCommand,
    accept: (event: RemoteRunnerEvent) => boolean,
    timeoutMs: number,
  ): Promise<RemoteRunnerEvent> {
    return new Promise((resolve, reject) => {
      const timer = this.requestTimer(command, timeoutMs);
      this.pendingRequests.set(command.requestId, { command, accept, resolve, reject, timer });
      void this.send(command).catch(error => {
        const pending = this.pendingRequests.get(command.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRequests.delete(command.requestId);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private requestTimer(command: RemoteRunnerCommand, timeoutMs: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const pending = this.pendingRequests.get(command.requestId);
      if (!pending || pending.command !== command) return;
      this.pendingRequests.delete(command.requestId);
      pending.reject(new Error(`remote runner ${command.type} timed out`));
    }, timeoutMs);
    timer.unref?.();
    return timer;
  }

  /** The platform failed a freshly created sandbox and the provider is creating
   * it again, or it did not resume a paused one and the provider retries or
   * replaces it from its snapshot. Restart the deadline of the startup it
   * belongs to — the named turn's busy acknowledgement, or a pending
   * start/resume — at most MAX_REMOTE_RUNNER_STARTUP_RETRY_REARMS times. */
  private rearmStartupForRetry(turnId: string | undefined): void {
    const owner = turnId
      ? `turn:${turnId}`
      : [...this.pendingRequests.values()].find(pending =>
        pending.command.type === 'start' || pending.command.type === 'resume')?.command.requestId;
    if (!owner) return;
    const count = this.startupRetryRearms?.owner === owner ? this.startupRetryRearms.count : 0;
    if (count >= MAX_REMOTE_RUNNER_STARTUP_RETRY_REARMS) return;
    this.startupRetryRearms = { owner, count: count + 1 };
    if (turnId) {
      this.rearmTurnAcknowledgement(this.operationTimeoutMs);
      return;
    }
    for (const pending of this.pendingRequests.values()) {
      if (pending.command.type !== 'start' && pending.command.type !== 'resume') continue;
      clearTimeout(pending.timer);
      pending.timer = this.requestTimer(pending.command, this.handshakeTimeoutMs);
    }
  }

  /** Restart the active turn's busy-acknowledgement deadline at `timeoutMs`
   * from now (only while that acknowledgement is still outstanding). */
  private rearmTurnAcknowledgement(timeoutMs: number): void {
    const requestId = this.activeTurnRequestId;
    const pending = requestId ? this.pendingRequests.get(requestId) : undefined;
    if (!pending || pending.command.type !== 'turn') return;
    clearTimeout(pending.timer);
    pending.timer = this.requestTimer(pending.command, timeoutMs);
  }

  private send(command: RemoteRunnerCommand): Promise<void> {
    const child = this.child;
    if (this.killed || !child || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error('remote runner provider stdin is unavailable'));
    }
    return new Promise((resolve, reject) => {
      child.stdin.write(encodeRemoteRunnerCommand(command), error => error ? reject(error) : resolve());
    });
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref?.();
      promise.then(
        value => { clearTimeout(timer); resolve(value); },
        error => { clearTimeout(timer); reject(error); },
      );
    });
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  private teardownProcessAndState(reason: string): void {
    this.killed = true;
    this.ready = false;
    this.shutdownDetachEpoch++;
    const cancelDrain = this.cancelShutdownDrain;
    this.cancelShutdownDrain = null;
    cancelDrain?.();
    this.finishActiveTurn();
    this.rejectPending(new Error(reason));
    this.stdoutBuffer = '';
    this.undeliveredPendingFinals = [];
    this.stderrForwarder?.flush();
    this.stderrForwarder = null;
    const child = this.child;
    if (child) {
      child.stdout.removeAllListeners('data');
      child.stderr.removeAllListeners('data');
      if (!child.stdin.destroyed) {
        child.stdin.destroy();
      }
      child.kill('SIGTERM');
    }
  }

  private failProtocol(reason: string): void {
    if (this.killed) return;
    this.killed = true;
    this.ready = false;
    logger.error(`[remote-runner] ${reason}; stderr_bytes=${this.stderrBytes}`);
    try {
      if (this.activeTurnId) {
        this.emitTurnFailure({
          turnId: this.activeTurnId,
          code: 'remote_runner_protocol_error',
          message: reason,
          status: 'ambiguous',
          retryable: false,
        });
      }
    } finally {
      this.teardownProcessAndState(reason);
    }
  }

  private emitExit(code: number | null, signal: string | null): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.exitCb?.(code, signal);
  }
}
