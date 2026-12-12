import type { InternalWaitExecution } from './internal-parent-wait.js';
export interface InternalParkControlRequest { requestId: string; turnId: string; dispatchAttempt?: number; execution: InternalWaitExecution; timeoutMs?: number }
export type InternalParkControlResult = { outcome: 'confirmed' | 'refused' | 'unknown'; reason?: string };
const same = (a: InternalParkControlRequest, b: InternalParkControlRequest) => a.turnId === b.turnId && a.dispatchAttempt === b.dispatchAttempt
  && a.execution.workerGeneration === b.execution.workerGeneration && a.execution.nativeSessionId === b.execution.nativeSessionId
  && a.execution.nativeTurnId === b.execution.nativeTurnId && a.execution.runtimeBindingId === b.execution.runtimeBindingId;
/** Worker-local native stop barrier. An interrupt write/ack is not a terminal.
 * Captured native acceptance identity is required and bounded timeouts remain
 * unknown; neither process disappearance nor an idle screen proves success. */
export class InternalParentParkControl {
  private readonly requests = new Map<string, { request: InternalParkControlRequest; promise: Promise<InternalParkControlResult>; resolve(value: InternalParkControlResult): void; timer: ReturnType<typeof setTimeout>; outcome?: InternalParkControlResult['outcome'] }>();
  constructor(private readonly current: () => Omit<InternalParkControlRequest, 'requestId'> | undefined,
    private readonly stop: (request: InternalParkControlRequest) => Promise<'sent' | 'refused' | 'unknown'>,
    private readonly lateTerminal?: (request: InternalParkControlRequest) => void) {}
  request(request: InternalParkControlRequest): Promise<InternalParkControlResult> {
    const old = this.requests.get(request.requestId);
    if (old) {
      if(!same(old.request,request))return Promise.resolve({outcome:'refused',reason:'request_identity_conflict'});
      if(old.outcome!=='unknown')return old.promise;
      // A bounded unknown may be retried only after rechecking the same live
      // native tuple below; never interrupt whatever turn happens to be current.
      // Keep the old proof target until a verified replacement is installed.
      // A refused retry must not discard a late terminal for the previous turn.
    }
    const current = this.current();
    if (!current || !same(request, { ...current, requestId: request.requestId })) return Promise.resolve({ outcome: 'refused', reason: 'unproven_exact_native_turn' });
    let resolve!: (value: InternalParkControlResult) => void;
    const promise = new Promise<InternalParkControlResult>(done => { resolve = done; });
    const timeout = Math.max(1, Math.min(request.timeoutMs ?? 15_000, 60_000));
    const timer = setTimeout(() => entry.resolve({ outcome: 'unknown', reason: 'native_terminal_not_observed' }), timeout);
    timer.unref?.();
    const entry: { request: InternalParkControlRequest; promise: Promise<InternalParkControlResult>; resolve(value: InternalParkControlResult): void; timer: ReturnType<typeof setTimeout>; outcome?: InternalParkControlResult['outcome'] } = { request: structuredClone(request), promise, resolve: (value: InternalParkControlResult) => { if (entry.outcome) return; entry.outcome = value.outcome; clearTimeout(timer); resolve(value); }, timer };
    this.requests.set(request.requestId, entry);
    void this.stop(request).then(outcome => {
      if (outcome === 'refused') entry.resolve({ outcome: 'refused', reason: 'native_stop_unsupported_or_refused' });
      // sent/unknown both wait for exact native terminal, never mint success.
    }, () => { /* Wait until bounded terminal timeout; accepted stop is unknown. */ });
    return promise;
  }
  // A Codex PTY interrupt is ambiguous for business effects, but its exact
  // rollout terminal proves that the requested native turn stopped. Never
  // promote it to successful delivery or infer a stop from a screen/idle ACK.
  codexInterrupted(event: {kind:string; terminalErrorCode?:string; sourceTurnId?:string; sourceSessionId?:string},
    workerGeneration: number, runtimeBindingId: string): void {
    if (event.kind !== 'assistant_final'
      || !['codex_turn_aborted:interrupted', 'codex_turn_aborted:user_interrupt', 'codex_turn_aborted:user_interrupted'].includes(event.terminalErrorCode ?? '')
      || !event.sourceTurnId || !event.sourceSessionId || !runtimeBindingId) return;
    for (const { request } of this.requests.values()) {
      const proof = request.execution;
      if (proof.nativeTurnId === event.sourceTurnId && proof.nativeSessionId === event.sourceSessionId
        && proof.workerGeneration === workerGeneration && proof.runtimeBindingId === runtimeBindingId) {
        this.terminal(request);
      }
    }
  }
  terminal(identity: Omit<InternalParkControlRequest, 'requestId'>): void {
    for (const entry of this.requests.values()) if (same(entry.request, { ...identity, requestId: entry.request.requestId })) {
      if (entry.outcome === 'unknown') { entry.outcome = 'confirmed'; this.lateTerminal?.(entry.request); }
      else entry.resolve({ outcome: 'confirmed' });
    }
  }
}
