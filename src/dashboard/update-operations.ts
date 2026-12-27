export interface DashboardUpdateResponse {
  status: number;
  body: Record<string, unknown>;
}

const MAX_OPERATIONS = 32;

interface UpdateOperation {
  requestKey: string;
  operationId: string;
  startedAt: number;
  completedAt?: number;
  result?: DashboardUpdateResponse;
}

export function validUpdateOperationId(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}

/** Results belong to this Dashboard instance. A restart never turns a missing
 * result into success; clients report an unknown outcome instead. Completed
 * requests remain replayable for the browser's polling/reconnect window. */
export class DashboardUpdateOperations {
  private readonly operations = new Map<string, UpdateOperation>();

  constructor(private readonly options: { now?: () => number; isBusy?: () => boolean } = {}) {}

  get isRunning(): boolean {
    return [...this.operations.values()].some(operation => !operation.result);
  }

  private prune(): void {
    const now = (this.options.now ?? Date.now)();
    for (const [id, operation] of this.operations) {
      if (operation.completedAt !== undefined && now - operation.completedAt > 20 * 60_000) {
        this.operations.delete(id);
      }
    }
  }

  start(id: string, requestKey: string, execute: () => Promise<DashboardUpdateResponse>): DashboardUpdateResponse {
    this.prune();
    const existing = this.operations.get(id);
    if (existing) {
      return existing.requestKey === requestKey
        ? { status: 202, body: { ok: true, operationId: id } }
        : { status: 409, body: { ok: false, error: 'update_operation_conflict' } };
    }
    if (this.isRunning || this.options.isBusy?.()) {
      return { status: 409, body: { ok: false, error: 'update_in_flight' } };
    }
    if (this.operations.size >= MAX_OPERATIONS) {
      // The cap bounds retained results, not concurrent installs (those are
      // rejected above). Evict the oldest completed record so history cannot
      // block a fresh update; only running records would be ineligible, and
      // that case already returned 409.
      let oldestId: string | undefined;
      let oldestCompletedAt = Number.POSITIVE_INFINITY;
      for (const [id, operation] of this.operations) {
        if (operation.completedAt !== undefined && operation.completedAt < oldestCompletedAt) {
          oldestCompletedAt = operation.completedAt;
          oldestId = id;
        }
      }
      if (oldestId === undefined) {
        return { status: 503, body: { ok: false, error: 'update_operation_capacity' } };
      }
      this.operations.delete(oldestId);
    }
    const operation: UpdateOperation = {
      operationId: id, requestKey, startedAt: (this.options.now ?? Date.now)(),
    };
    this.operations.set(id, operation);
    // Let the acknowledgement flush before potentially synchronous installer
    // preflight work. The operation remains reserved throughout this handoff.
    setImmediate(() => {
      void Promise.resolve().then(execute).catch(error => ({
        status: 500,
        body: { ok: false, error: 'install_failed', detail: error instanceof Error ? error.message : String(error) },
      })).then(result => {
        operation.result = result;
        operation.completedAt = (this.options.now ?? Date.now)();
      });
    });
    return { status: 202, body: { ok: true, operationId: id } };
  }

  get(id: string): DashboardUpdateResponse {
    this.prune();
    const operation = this.operations.get(id);
    if (!operation) return { status: 404, body: { ok: false, error: 'update_operation_not_found' } };
    return { status: 200, body: {
      ok: true, operationId: id, startedAt: operation.startedAt,
      state: operation.result ? 'completed' : 'running',
      ...(operation.result ? { result: operation.result, completedAt: operation.completedAt } : {}),
    } };
  }
}
