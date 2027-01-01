import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  AbandonAmbiguousOutboxInput,
  AcquireSessionLeaseInput,
  BeginControlOperationAttemptInput,
  BeginControlOperationAttemptResult,
  BeginOutboxAttemptInput,
  BeginOutboxAttemptResult,
  ClaimInboxInput,
  CommitControlOperationCanonicalInput,
  CommitControlOperationCanonicalResult,
  CompleteControlOperationAttemptInput,
  CompleteOutboxAttemptInput,
  ControlOperationMutationResult,
  DeleteAuxiliaryStateInput,
  DeleteAuxiliaryStateResult,
  DeleteSessionInput,
  DeleteSessionResult,
  DurableAuxiliaryStateRecord,
  DurableCoordinationQueueStats,
  DurableCoordinationStore,
  DurableControlOperationRecord,
  DurableInboxEvent,
  DurableInboxStatus,
  DurableInsertResult,
  DurableJson,
  DurableOutboxRecord,
  DurableSessionListHints,
  DurableSessionRecord,
  EnqueueControlOperationInput,
  EnqueueOutboxInput,
  InboxClaim,
  InboxClaimMutationResult,
  LeaseMutationResult,
  MarkControlOperationAmbiguousInput,
  MarkOutboxAmbiguousInput,
  OutboxMutationResult,
  OutboxReservation,
  PruneTerminalCoordinationRecordsInput,
  PruneTerminalCoordinationRecordsResult,
  ReconcileControlOperationInput,
  ReconcileControlOperationResult,
  RenewInboxClaimInput,
  RenewSessionLeaseInput,
  RequeueAmbiguousOutboxInput,
  ReserveAmbiguousOutboxInput,
  ReserveOutboxInput,
  RetryControlOperationAttemptInput,
  RetryInboxClaimInput,
  RetryOutboxAttemptInput,
  SessionLease,
  SessionLeaseAcquisition,
  WriteSessionInput,
  WriteSessionResult,
  WriteAuxiliaryStateInput,
  WriteAuxiliaryStateResult,
} from './durable-coordination.js';
import {
  MAX_DURABLE_COORDINATION_PROVIDER_LINE_BYTES,
  parseDurableCoordinationProviderResponse,
  providerCallRequest,
  providerHelloRequest,
  validateDurableCoordinationProviderResult,
  type DurableCoordinationProviderMethod,
  type DurableCoordinationProviderRequest,
  type DurableCoordinationProviderResponse,
} from './durable-coordination-provider-protocol.js';
import { createProviderStderrForwarder, redactProviderStderrLine } from './provider-stderr-forwarder.js';

export interface ExternalDurableCoordinationStoreConfig {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  /** Receives redacted, bounded, rate-limited provider stderr lines. */
  onStderrLine?: (line: string) => void;
  /** Receives credential-free lifecycle/timeout diagnostics. */
  onWarning?: (message: string) => void;
}

const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const MAX_TIMED_OUT_REQUEST_IDS = 1_024;

type Pending = {
  expected: 'hello' | 'result';
  resolve: (response: DurableCoordinationProviderResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

function boundedTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 100 || value > 300_000) {
    throw new Error('durable coordination provider timeout must be an integer between 100 and 300000');
  }
  return value;
}

function boundedReconnectDelay(value: number | undefined, fallback: number, minimum = 0): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_RECONNECT_DELAY_MS) {
    throw new Error(
      `durable coordination provider reconnect delay must be an integer between ${minimum} and ${MAX_RECONNECT_DELAY_MS}`,
    );
  }
  return value;
}

function requestStage(request: DurableCoordinationProviderRequest, allowClosing: boolean): string {
  if (request.type === 'hello') return 'hello';
  if (allowClosing || request.method === 'close') return 'close';
  return `call:${request.method}`;
}

function jsonInput(value: unknown): DurableJson {
  return JSON.parse(JSON.stringify(value ?? null)) as DurableJson;
}

function safeProviderError(error: Error): Error {
  const message = redactProviderStderrLine(error.message).slice(0, 512) || 'unknown provider error';
  return error.message === message ? error : new Error(message);
}

export class ExternalDurableCoordinationProviderError extends Error {
  override readonly name = 'ExternalDurableCoordinationProviderError';

  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(redactProviderStderrLine(message).slice(0, 512) || 'unknown provider error');
  }
}

/**
 * Provider-neutral JSONL bridge for a durable coordination implementation.
 *
 * The child is trusted runtime code selected by the operator. BotMux never
 * interprets provider stderr and never launches through a shell; credentials
 * stay in inherited environment/file references owned by the provider.
 */
export class ExternalDurableCoordinationStore implements DurableCoordinationStore {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly config: ExternalDurableCoordinationStoreConfig;
  private readonly handshakeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly pending = new Map<string, Pending>();
  private readonly timedOutRequestIds = new Set<string>();
  private connecting: Promise<void> | undefined;
  private stdoutBuffer = '';
  private connected = false;
  private closing = false;
  private closed = false;
  private failure: Error | undefined;
  private providerName: string | undefined;
  private initialConnectDone = false;
  private unansweredTimeouts = 0;
  private unhealthySince: number | undefined;
  private reconnectAttempts = 0;
  private nextReconnectAt = 0;
  private cancelReconnectBackoff: (() => void) | undefined;

  private constructor(config: ExternalDurableCoordinationStoreConfig) {
    if (!config.command.trim()) throw new Error('durable coordination provider command is required');
    this.config = config;
    this.handshakeTimeoutMs = boundedTimeout(config.handshakeTimeoutMs, 10_000);
    this.requestTimeoutMs = boundedTimeout(config.requestTimeoutMs, 10_000);
    this.reconnectBaseDelayMs = boundedReconnectDelay(config.reconnectBaseDelayMs, DEFAULT_RECONNECT_BASE_DELAY_MS);
    this.reconnectMaxDelayMs = boundedReconnectDelay(
      config.reconnectMaxDelayMs,
      Math.max(DEFAULT_RECONNECT_MAX_DELAY_MS, this.reconnectBaseDelayMs),
      this.reconnectBaseDelayMs,
    );
  }

  static async connect(config: ExternalDurableCoordinationStoreConfig): Promise<ExternalDurableCoordinationStore> {
    const store = new ExternalDurableCoordinationStore(config);
    try {
      await store.ensureConnected();
      return store;
    } catch (error) {
      store.terminate();
      throw error;
    }
  }

  get provider(): string | undefined {
    return this.providerName;
  }

  private requestId(prefix: string): string {
    return `${prefix}:${randomUUID()}`;
  }

  private spawnProvider(): ChildProcessWithoutNullStreams {
    const child = spawn(this.config.command, [...(this.config.args ?? [])], {
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      env: this.config.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.consumeStdout(child, String(chunk)));
    // Provider stderr may contain deployment-specific details. It is always
    // drained so the pipe cannot block, and only reaches BotMux logs through
    // the redacting forwarder; it never enters protocol errors.
    const onStderrLine = this.config.onStderrLine;
    if (onStderrLine) {
      child.stderr.setEncoding('utf8');
      const forwarder = createProviderStderrForwarder({ onLine: onStderrLine });
      child.stderr.on('data', chunk => forwarder.push(String(chunk)));
      child.stderr.on('end', () => forwarder.flush());
    } else {
      child.stderr.on('data', () => {});
    }
    // A provider that stops reading (crashed, closed stdin) makes the next
    // write fail asynchronously with EPIPE. The write callback rejects that one
    // request, but the stream also emits 'error'; unhandled, that is thrown at
    // process level, and the daemon has no uncaughtException trap. Nothing can
    // reach the provider any more, so fail the store like any other provider
    // loss.
    child.stdin.on('error', error => this.fail(
      new Error(`durable coordination provider stdin error: ${error.message}`),
      child,
    ));
    child.on('error', error => this.fail(
      new Error(`durable coordination provider process error: ${error.message}`),
      child,
    ));
    child.on('exit', (code, signal) => {
      if (this.closing || this.closed || this.child !== child) return;
      this.fail(
        new Error(`durable coordination provider exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`),
        child,
      );
    });
    return child;
  }

  private emitWarning(message: string): void {
    try {
      this.config.onWarning?.(message);
    } catch {
      /* Diagnostics must never alter coordination semantics. */
    }
  }

  private rememberTimedOutRequest(requestId: string): void {
    if (this.timedOutRequestIds.size >= MAX_TIMED_OUT_REQUEST_IDS) {
      const oldest = this.timedOutRequestIds.values().next();
      if (!oldest.done) this.timedOutRequestIds.delete(oldest.value);
    }
    this.timedOutRequestIds.add(requestId);
  }

  private async waitForReconnectBackoff(): Promise<void> {
    const delayMs = this.nextReconnectAt - Date.now();
    if (delayMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cancelReconnectBackoff = undefined;
        if (this.closed || this.closing) {
          reject(new Error('durable coordination provider is closed'));
          return;
        }
        resolve();
      }, delayMs);
      timer.unref?.();
      this.cancelReconnectBackoff = () => {
        clearTimeout(timer);
        this.cancelReconnectBackoff = undefined;
        reject(new Error('durable coordination provider is closed'));
      };
    });
  }

  private async connectProvider(): Promise<void> {
    if (this.closed || this.closing) {
      throw new Error('durable coordination provider is closed');
    }
    const child = this.spawnProvider();
    this.child = child;
    this.connected = false;
    this.failure = undefined;
    this.stdoutBuffer = '';
    this.unansweredTimeouts = 0;
    this.unhealthySince = undefined;
    this.timedOutRequestIds.clear();
    try {
      const response = await this.requestCurrent(
        child,
        providerHelloRequest(this.requestId('hello')),
        'hello',
        this.handshakeTimeoutMs,
      );
      if (response.type !== 'hello') throw new Error('durable coordination provider did not complete hello');
      if (this.closed || this.closing || this.child !== child) {
        throw new Error('durable coordination provider was terminated');
      }
      this.providerName = response.provider;
      this.readStoreTime = response.capabilities?.includes('readStoreTime')
        ? async () => await this.call('readStoreTime', null) as number
        : undefined;
      this.readSessionLease = response.capabilities?.includes('readSessionLease')
        ? async sessionKey => {
            const result = await this.call('readSessionLease', sessionKey);
            if (result === null) return undefined;
            const lease = result as unknown as SessionLease;
            if (lease.sessionKey !== sessionKey) throw new Error('provider returned a mismatched session lease');
            return lease;
          }
        : undefined;
      this.deleteSession = response.capabilities?.includes('deleteSession')
        ? async input => await this.call('deleteSession', input) as unknown as DeleteSessionResult
        : undefined;
      this.deleteAuxiliaryState = response.capabilities?.includes('deleteAuxiliaryState')
        ? async input => await this.call('deleteAuxiliaryState', input) as unknown as DeleteAuxiliaryStateResult
        : undefined;
      this.commitControlOperationCanonical = response.capabilities?.includes('commitControlOperationCanonical')
        ? async input => await this.call(
            'commitControlOperationCanonical', input,
          ) as unknown as CommitControlOperationCanonicalResult
        : undefined;
      this.readInboxStatus = response.capabilities?.includes('readInboxStatus')
        ? async eventId => {
            const result = await this.call('readInboxStatus', eventId);
            if (result === null) return undefined;
            const status = result as unknown as DurableInboxStatus;
            if (status.eventId !== eventId) {
              throw new Error('provider returned a mismatched inbox status');
            }
            return status;
          }
        : undefined;
      this.readCoordinationQueueStats = response.capabilities?.includes('readCoordinationQueueStats')
        ? async () => await this.call('readCoordinationQueueStats', null) as unknown as DurableCoordinationQueueStats
        : undefined;
      this.pruneTerminalCoordinationRecords = response.capabilities?.includes('pruneTerminalCoordinationRecords')
        ? async input => await this.call(
            'pruneTerminalCoordinationRecords',
            input,
          ) as unknown as PruneTerminalCoordinationRecordsResult
        : undefined;
      this.connected = true;
      this.initialConnectDone = true;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)), child);
      throw this.failure ?? safeProviderError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed || this.closing) {
      throw new Error('durable coordination provider is closed');
    }
    if (this.connected && this.child && !this.failure) return;
    if (this.connecting) return await this.connecting;
    const connecting = (async () => {
      await this.waitForReconnectBackoff();
      await this.connectProvider();
    })();
    this.connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this.connecting === connecting) this.connecting = undefined;
    }
  }

  private consumeStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.closed || this.failure || this.child !== child) return;
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > MAX_DURABLE_COORDINATION_PROVIDER_LINE_BYTES) {
      this.fail(new Error('durable coordination provider stdout buffer exceeded the protocol limit'), child);
      return;
    }
    while (true) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trimEnd();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let response: DurableCoordinationProviderResponse;
      try {
        response = parseDurableCoordinationProviderResponse(line);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)), child);
        return;
      }
      this.unansweredTimeouts = 0;
      this.unhealthySince = undefined;
      const pending = this.pending.get(response.requestId);
      if (!pending) {
        if (this.timedOutRequestIds.delete(response.requestId)) {
          continue;
        }
        this.fail(new Error('durable coordination provider returned an unknown request id'), child);
        return;
      }
      this.pending.delete(response.requestId);
      clearTimeout(pending.timer);
      if (response.type === 'error') {
        pending.reject(new ExternalDurableCoordinationProviderError(
          response.code,
          response.message,
          response.retryable,
        ));
        continue;
      }
      if (response.type !== pending.expected) {
        pending.reject(new Error(`durable coordination provider returned ${response.type}, expected ${pending.expected}`));
        continue;
      }
      pending.resolve(response);
    }
  }

  private requestCurrent(
    child: ChildProcessWithoutNullStreams,
    request: DurableCoordinationProviderRequest,
    expected: Pending['expected'],
    timeoutMs: number,
    allowClosing = false,
  ): Promise<DurableCoordinationProviderResponse> {
    if (this.closed || (this.closing && !allowClosing)) {
      return Promise.reject(new Error('durable coordination provider is closed'));
    }
    if (this.child !== child) {
      return Promise.reject(this.failure ?? new Error('durable coordination provider is disconnected'));
    }
    if (this.failure) return Promise.reject(this.failure);
    const encoded = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(encoded, 'utf8') > MAX_DURABLE_COORDINATION_PROVIDER_LINE_BYTES) {
      return Promise.reject(new Error('durable coordination provider request exceeds the protocol limit'));
    }
    const stage = requestStage(request, allowClosing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        const error = new Error(
          `durable coordination provider request timed out after ${timeoutMs}ms (stage=${stage})`,
        );
        if (expected === 'hello' || allowClosing) {
          this.emitWarning(`request timed out after ${timeoutMs}ms (stage=${stage}); terminating provider`);
          reject(error);
          this.fail(error, child);
          return;
        }
        const now = Date.now();
        this.rememberTimedOutRequest(request.requestId);
        this.unansweredTimeouts += 1;
        this.unhealthySince ??= now;
        const remainingInFlight = this.pending.size;
        const graceExhausted = now - this.unhealthySince >= timeoutMs;
        reject(error);
        if (remainingInFlight > 0 && !graceExhausted) {
          if (this.unansweredTimeouts === 1) {
            this.emitWarning(
              `request timed out after ${timeoutMs}ms (stage=${stage}); `
              + `keeping provider alive for ${remainingInFlight} in-flight request(s)`,
            );
          }
          return;
        }
        this.emitWarning(
          `request timed out after ${timeoutMs}ms (stage=${stage}); `
          + `recycling unresponsive provider (unansweredTimeouts=${this.unansweredTimeouts}, inFlight=${remainingInFlight})`,
        );
        this.fail(error, child);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(request.requestId, { expected, resolve, reject, timer });
      child.stdin.write(encoded, 'utf8', error => {
        if (!error) return;
        const pending = this.pending.get(request.requestId);
        if (!pending) return;
        this.pending.delete(request.requestId);
        clearTimeout(pending.timer);
        pending.reject(safeProviderError(new Error(`durable coordination provider write failed: ${error.message}`)));
      });
    });
  }

  private async call(method: DurableCoordinationProviderMethod, input: unknown): Promise<DurableJson> {
    // A timed-out request has an unknown outcome and is never replayed here.
    // A later, distinct caller may reconnect the provider process and submit
    // its own operation, allowing the runtime to recover without making the
    // original mutation look successful.
    await this.ensureConnected();
    const child = this.child;
    if (!child) throw new Error('durable coordination provider is disconnected');
    const response = await this.requestCurrent(
      child,
      providerCallRequest(this.requestId(method), method, jsonInput(input)),
      'result',
      this.requestTimeoutMs,
    );
    if (response.type !== 'result') throw new Error('durable coordination provider returned no result');
    const validated = validateDurableCoordinationProviderResult(method, response.result);
    this.reconnectAttempts = 0;
    this.nextReconnectAt = 0;
    return validated;
  }

  private fail(error: Error, child: ChildProcessWithoutNullStreams): void {
    if (this.failure || this.closed || this.child !== child) return;
    const safeError = safeProviderError(error);
    this.failure = safeError;
    this.connected = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(safeError);
    }
    this.pending.clear();
    this.timedOutRequestIds.clear();
    this.child = undefined;
    if (this.initialConnectDone && !this.closing && this.reconnectBaseDelayMs > 0) {
      const exponent = Math.min(this.reconnectAttempts, 10);
      const delayMs = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * (2 ** exponent));
      this.reconnectAttempts += 1;
      this.nextReconnectAt = Date.now() + delayMs;
      const safeReason = redactProviderStderrLine(error.message).slice(0, 240) || 'unknown error';
      this.emitWarning(
        `provider disconnected (${safeReason}); reconnect backoff=${delayMs}ms (attempt=${this.reconnectAttempts})`,
      );
    }
    child.kill('SIGTERM');
  }

  terminate(): void {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    this.connected = false;
    this.cancelReconnectBackoff?.();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('durable coordination provider was terminated'));
    }
    this.pending.clear();
    this.timedOutRequestIds.clear();
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGTERM');
  }

  readStoreTime?: () => Promise<number>;

  commitControlOperationCanonical?: (
    input: CommitControlOperationCanonicalInput,
  ) => Promise<CommitControlOperationCanonicalResult>;

  readSessionLease?: (sessionKey: string) => Promise<SessionLease | undefined>;

  async acquireSessionLease(input: AcquireSessionLeaseInput): Promise<SessionLeaseAcquisition> {
    return await this.call('acquireSessionLease', input) as unknown as SessionLeaseAcquisition;
  }

  async renewSessionLease(input: RenewSessionLeaseInput): Promise<LeaseMutationResult> {
    return await this.call('renewSessionLease', input) as unknown as LeaseMutationResult;
  }

  async releaseSessionLease(lease: SessionLease): Promise<LeaseMutationResult> {
    return await this.call('releaseSessionLease', lease) as unknown as LeaseMutationResult;
  }

  async readSession(sessionKey: string): Promise<DurableSessionRecord | undefined> {
    const result = await this.call('readSession', sessionKey);
    return result === null ? undefined : result as unknown as DurableSessionRecord;
  }

  async listSessions(input: {
    afterSessionKey?: string;
    limit: number;
  } & DurableSessionListHints): Promise<{ records: DurableSessionRecord[]; nextSessionKey?: string }> {
    return await this.call('listSessions', input) as unknown as {
      records: DurableSessionRecord[];
      nextSessionKey?: string;
    };
  }

  async writeSession(input: WriteSessionInput): Promise<WriteSessionResult> {
    return await this.call('writeSession', input) as unknown as WriteSessionResult;
  }

  deleteSession?: (input: DeleteSessionInput) => Promise<DeleteSessionResult>;

  async readAuxiliaryState(stateKey: string): Promise<DurableAuxiliaryStateRecord | undefined> {
    const result = await this.call('readAuxiliaryState', stateKey);
    return result === null ? undefined : result as unknown as DurableAuxiliaryStateRecord;
  }

  async listAuxiliaryStates(input: {
    prefix: string;
    afterStateKey?: string;
    limit: number;
  }): Promise<{ records: DurableAuxiliaryStateRecord[]; nextStateKey?: string }> {
    return await this.call('listAuxiliaryStates', input) as unknown as {
      records: DurableAuxiliaryStateRecord[];
      nextStateKey?: string;
    };
  }

  async writeAuxiliaryState(input: WriteAuxiliaryStateInput): Promise<WriteAuxiliaryStateResult> {
    return await this.call('writeAuxiliaryState', input) as unknown as WriteAuxiliaryStateResult;
  }

  deleteAuxiliaryState?: (input: DeleteAuxiliaryStateInput) => Promise<DeleteAuxiliaryStateResult>;

  async enqueueInbox(event: DurableInboxEvent): Promise<DurableInsertResult> {
    return await this.call('enqueueInbox', event) as unknown as DurableInsertResult;
  }

  async enqueueInboxWithLease(input: {
    lease: SessionLease;
    event: DurableInboxEvent;
  }): Promise<DurableInsertResult | { kind: 'stale_lease' }> {
    return await this.call('enqueueInboxWithLease', input) as unknown as
      DurableInsertResult | { kind: 'stale_lease' };
  }

  async claimNextInbox(input: ClaimInboxInput): Promise<InboxClaim | undefined> {
    const result = await this.call('claimNextInbox', input);
    return result === null ? undefined : result as unknown as InboxClaim;
  }

  async renewInboxClaim(input: RenewInboxClaimInput): Promise<InboxClaimMutationResult> {
    return await this.call('renewInboxClaim', input) as unknown as InboxClaimMutationResult;
  }

  async completeInboxClaim(claim: InboxClaim): Promise<InboxClaimMutationResult> {
    return await this.call('completeInboxClaim', claim) as unknown as InboxClaimMutationResult;
  }

  async retryInboxClaim(input: RetryInboxClaimInput): Promise<InboxClaimMutationResult> {
    return await this.call('retryInboxClaim', input) as unknown as InboxClaimMutationResult;
  }

  async readInboxOrderingKey(eventId: string): Promise<{ orderingKey: string | null; partitionKey?: string } | undefined> {
    const result = await this.call('readInboxOrderingKey', eventId);
    return result === null ? undefined : result as unknown as { orderingKey: string | null; partitionKey?: string };
  }

  readInboxStatus?: (eventId: string) => Promise<DurableInboxStatus | undefined>;

  readCoordinationQueueStats?: () => Promise<DurableCoordinationQueueStats>;

  pruneTerminalCoordinationRecords?: (
    input: PruneTerminalCoordinationRecordsInput,
  ) => Promise<PruneTerminalCoordinationRecordsResult>;

  async enqueueOutbox(input: EnqueueOutboxInput): Promise<DurableInsertResult | { kind: 'stale_lease' }> {
    return await this.call('enqueueOutbox', input) as unknown as DurableInsertResult | { kind: 'stale_lease' };
  }

  async reserveNextOutbox(input: ReserveOutboxInput): Promise<OutboxReservation | undefined> {
    const result = await this.call('reserveNextOutbox', input);
    return result === null ? undefined : result as unknown as OutboxReservation;
  }

  async reserveAmbiguousOutbox(input: ReserveAmbiguousOutboxInput): Promise<OutboxReservation | undefined> {
    const result = await this.call('reserveAmbiguousOutbox', input);
    return result === null ? undefined : result as unknown as OutboxReservation;
  }

  async requeueAmbiguousOutbox(input: RequeueAmbiguousOutboxInput): Promise<OutboxMutationResult> {
    return await this.call('requeueAmbiguousOutbox', input) as unknown as OutboxMutationResult;
  }

  async abandonAmbiguousOutbox(input: AbandonAmbiguousOutboxInput): Promise<OutboxMutationResult> {
    return await this.call('abandonAmbiguousOutbox', input) as unknown as OutboxMutationResult;
  }

  async beginOutboxAttempt(input: BeginOutboxAttemptInput): Promise<BeginOutboxAttemptResult> {
    return await this.call('beginOutboxAttempt', input) as unknown as BeginOutboxAttemptResult;
  }

  async completeOutboxAttempt(input: CompleteOutboxAttemptInput): Promise<OutboxMutationResult> {
    return await this.call('completeOutboxAttempt', input) as unknown as OutboxMutationResult;
  }

  async retryOutboxAttempt(input: RetryOutboxAttemptInput): Promise<OutboxMutationResult> {
    return await this.call('retryOutboxAttempt', input) as unknown as OutboxMutationResult;
  }

  async markOutboxAmbiguous(input: MarkOutboxAmbiguousInput): Promise<OutboxMutationResult> {
    return await this.call('markOutboxAmbiguous', input) as unknown as OutboxMutationResult;
  }

  async readOutbox(messageId: string): Promise<DurableOutboxRecord | undefined> {
    const result = await this.call('readOutbox', messageId);
    return result === null ? undefined : result as unknown as DurableOutboxRecord;
  }

  async enqueueControlOperation(
    input: EnqueueControlOperationInput,
  ): Promise<DurableInsertResult | { kind: 'stale_lease' }> {
    return await this.call('enqueueControlOperation', input) as unknown as
      DurableInsertResult | { kind: 'stale_lease' };
  }

  async beginControlOperationAttempt(
    input: BeginControlOperationAttemptInput,
  ): Promise<BeginControlOperationAttemptResult> {
    return await this.call(
      'beginControlOperationAttempt',
      input,
    ) as unknown as BeginControlOperationAttemptResult;
  }

  async completeControlOperationAttempt(
    input: CompleteControlOperationAttemptInput,
  ): Promise<ControlOperationMutationResult> {
    return await this.call(
      'completeControlOperationAttempt',
      input,
    ) as unknown as ControlOperationMutationResult;
  }

  async retryControlOperationAttempt(
    input: RetryControlOperationAttemptInput,
  ): Promise<ControlOperationMutationResult> {
    return await this.call(
      'retryControlOperationAttempt',
      input,
    ) as unknown as ControlOperationMutationResult;
  }

  async markControlOperationAmbiguous(
    input: MarkControlOperationAmbiguousInput,
  ): Promise<ControlOperationMutationResult> {
    return await this.call(
      'markControlOperationAmbiguous',
      input,
    ) as unknown as ControlOperationMutationResult;
  }

  async reconcileControlOperation(
    input: ReconcileControlOperationInput,
  ): Promise<ReconcileControlOperationResult> {
    return await this.call(
      'reconcileControlOperation',
      input,
    ) as unknown as ReconcileControlOperationResult;
  }

  async readControlOperation(
    operationId: string,
  ): Promise<DurableControlOperationRecord | undefined> {
    const result = await this.call('readControlOperation', operationId);
    return result === null ? undefined : result as unknown as DurableControlOperationRecord;
  }

  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    this.cancelReconnectBackoff?.();
    const child = this.child;
    try {
      if (child && this.connected && !this.failure) {
        const response = await this.requestCurrent(
          child,
          providerCallRequest(this.requestId('close'), 'close', null),
          'result',
          this.requestTimeoutMs,
          true,
        );
        if (response.type !== 'result' || response.result !== null) {
          throw new Error('durable coordination provider close result is invalid');
        }
      }
    } finally {
      this.closed = true;
      this.connected = false;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('durable coordination provider was terminated'));
      }
      this.pending.clear();
      this.timedOutRequestIds.clear();
      if (this.child === child) this.child = undefined;
      child?.stdin.end();
      child?.kill('SIGTERM');
    }
  }
}
