/** Document creation includes a native write and owner verification/transfer. */
export const LARK_DOCUMENT_NATIVE_TIMEOUT_MS = 90_000;
export const LARK_DOCUMENT_ROUTE_TIMEOUT_MS = 150_000;
export const LARK_DOCUMENT_CLIENT_TIMEOUT_MS = LARK_DOCUMENT_ROUTE_TIMEOUT_MS + 15_000;

export class LarkDocumentDeadlineError extends Error {
  readonly code = 'document_delivery_timed_out';
  constructor() { super('document_delivery_timed_out'); }
}

/** Stop a workflow continuation at its actual await boundary. Late SDK
 * settlement is observed but cannot resolve the already-retired waiter. */
export function waitForLarkDocumentOperation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const abortError = () => signal?.reason instanceof LarkDocumentDeadlineError
    ? signal.reason : new Error('document_delivery_aborted');
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    let retired = false;
    const finish = (error?: unknown, value?: T) => {
      if (retired) return; retired = true; signal?.removeEventListener('abort', abort);
      if (error !== undefined) reject(error); else resolve(value!);
    };
    const abort = () => finish(abortError());
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      operation().then(value => signal?.aborted ? abort() : finish(undefined, value), error => finish(error));
    } catch (error) { finish(error); }
  });
}

export class LarkDocumentDeadline {
  readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  constructor(timeoutMs = LARK_DOCUMENT_ROUTE_TIMEOUT_MS) {
    this.timer = setTimeout(() => this.controller.abort(new LarkDocumentDeadlineError()), timeoutMs);
  }
  get signal(): AbortSignal { return this.controller.signal; }
  get expired(): boolean { return this.signal.reason instanceof LarkDocumentDeadlineError; }
  wait<T>(operation: () => Promise<T>): Promise<T> { return waitForLarkDocumentOperation(operation, this.signal); }
  abort(): void { this.controller.abort(new Error('document_delivery_aborted')); }
  dispose(): void { clearTimeout(this.timer); }
}
