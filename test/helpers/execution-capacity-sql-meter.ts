import { Buffer } from 'node:buffer';
import type { DatabaseSyncLike, StatementLike } from '../../src/services/sqlite-compat.js';

export interface SqlCost {
  begins: number; commits: number; rollbacks: number;
  get: number; run: number; all: number; exec: number; failed: number;
  fullSessionScans: number; fullSessionRows: number;
  capacityUpserts: number; capacityOtherWrites: number; capacityAffectedRows: number;
  sessionUpdates: number; sessionInserts: number; sessionAffectedRows: number;
  serializedLedgerWrites: number; serializedLedgerBytes: number;
  capacityEvents: number; imSends: number; replyCrossings: number;
  workerSpawns: number; ipcSends: number;
}
export interface SqlFrame {
  label: string; kind: 'housekeeping' | 'native-barrier' | 'control';
  counts: SqlCost; trace: Array<Record<string, unknown>>;
}
const zero = (): SqlCost => ({
  begins: 0, commits: 0, rollbacks: 0, get: 0, run: 0, all: 0, exec: 0, failed: 0,
  fullSessionScans: 0, fullSessionRows: 0, capacityUpserts: 0, capacityOtherWrites: 0, capacityAffectedRows: 0,
  sessionUpdates: 0, sessionInserts: 0, sessionAffectedRows: 0,
  serializedLedgerWrites: 0, serializedLedgerBytes: 0,
  capacityEvents: 0, imSends: 0, replyCrossings: 0, workerSpawns: 0, ipcSends: 0,
});

/** Count executions, not prepare calls. Every operation and result is delegated
 * to the original native SQLite handle; this is not a database model or oracle.
 * A second, explicitly unmetered read-only connection observes committed state.
 */
export class ExecutionCapacitySqlMeter {
  readonly frames: SqlFrame[] = [];
  current?: SqlFrame;
  private sequence = 0;
  private nextTransaction = 0;
  private transactions = new Map<DatabaseSyncLike, number>();
  readonly handles = new Set<DatabaseSyncLike>();
  onCommit?: () => Record<string, unknown>;

  begin(label: string, kind: SqlFrame['kind'] = 'housekeeping'): SqlFrame {
    if (this.current) throw new Error('SQL measurement frames must not overlap');
    const frame = { label, kind, counts: zero(), trace: [] } satisfies SqlFrame;
    this.frames.push(frame); this.current = frame; return frame;
  }
  end(): SqlFrame {
    if (!this.current) throw new Error('no active SQL measurement');
    const frame = this.current; this.current = undefined; return frame;
  }
  event(key: 'capacityEvents' | 'imSends' | 'replyCrossings' | 'workerSpawns' | 'ipcSends', detail: Record<string, unknown> = {}) {
    if (!this.current) return;
    this.current.counts[key]++;
    this.current.trace.push({ sequence: ++this.sequence, type: key, ...detail });
  }
  activeTransactions(): number { return this.transactions.size; }
  wrap(original: DatabaseSyncLike): DatabaseSyncLike {
    this.handles.add(original);
    const perform = <T>(method: 'get' | 'run' | 'all' | 'exec', sql: string, params: unknown[], invoke: () => T): T => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const begin = /^BEGIN\b/i.test(normalized), commit = /^(?:COMMIT|END)\b/i.test(normalized), rollback = /^ROLLBACK\b/i.test(normalized);
      const frame = this.current;
      if (frame) {
        frame.counts[method]++;
        if (begin) frame.counts.begins++;
        if (commit) frame.counts.commits++;
        if (rollback) frame.counts.rollbacks++;
      }
      let result: T;
      try { result = invoke(); }
      catch (error) {
        if (frame) { frame.counts.failed++; frame.trace.push({ sequence: ++this.sequence, type: 'sql-failed', method, sql: normalized, error: String(error), transaction: this.transactions.get(original) }); }
        throw error;
      }
      if (begin) this.transactions.set(original, ++this.nextTransaction);
      const transaction = this.transactions.get(original);
      if (frame) {
        const fullScan = /\bFROM\s+["`\[]?sessions["`\]]?(?:\s|$)/i.test(normalized) && /^SELECT\b/i.test(normalized) && !/\bWHERE\b|\bLIMIT\b/i.test(normalized);
        if (fullScan) { frame.counts.fullSessionScans++; frame.counts.fullSessionRows += Array.isArray(result) ? result.length : 0; }
        const mutatingMethod = method === 'run' || method === 'exec';
        const capTable = '(?:executing_session_capacity|execution_capacity_(?:meta|records|history))';
        const upsert = mutatingMethod && new RegExp(`^INSERT\\b.*\\bINTO\\s+["\`\\[]?${capTable}\\b`, 'i').test(normalized);
        const otherCapacityWrite = mutatingMethod && new RegExp(`^(?:UPDATE|DELETE)\\s+(?:FROM\\s+)?["\`\\[]?${capTable}\\b`, 'i').test(normalized);
        const update = mutatingMethod && /^UPDATE\s+["`\[]?sessions\b/i.test(normalized);
        const insert = mutatingMethod && /^INSERT\b.*\bINTO\s+["`\[]?sessions\b/i.test(normalized);
        const changes = method === 'run' ? Number((result as { changes?: unknown })?.changes ?? 0) : undefined;
        if (upsert) frame.counts.capacityUpserts++;
        if (otherCapacityWrite) frame.counts.capacityOtherWrites++;
        if (upsert || otherCapacityWrite) frame.counts.capacityAffectedRows += changes ?? 0;
        if (update) frame.counts.sessionUpdates++;
        if (insert) frame.counts.sessionInserts++;
        if (update || insert) frame.counts.sessionAffectedRows += changes ?? 0;
        let ledger: Record<string, unknown> | undefined;
        if (upsert || otherCapacityWrite) {
          const serialized = params.find(value => typeof value === 'string' && value.startsWith('{'));
          if (typeof serialized === 'string') {
            frame.counts.serializedLedgerWrites++; frame.counts.serializedLedgerBytes += Buffer.byteLength(serialized);
            const state = JSON.parse(serialized);
            if (state.records) ledger = { records: Object.keys(state.records).length,
              unknownNotices: Object.values(state.records).filter((r: any) => r.queueNotice?.state === 'unknown').length,
              pendingNotices: Object.values(state.records).filter((r: any) => r.queueNotice?.state === 'pending').length };
            else if (typeof state.sessionId === 'string') ledger = { sessionId: state.sessionId, phase: state.phase };
          }
        }
        frame.trace.push({ sequence: ++this.sequence, type: 'sql', method, sql: normalized, transaction, ...(changes === undefined ? {} : { changes }), ...(fullScan ? { rows: Array.isArray(result) ? result.length : null } : {}), ...(ledger ? { ledger } : {}) });
      }
      if (commit || rollback) this.transactions.delete(original);
      if (commit && frame) frame.trace.push({ sequence: ++this.sequence, type: 'committed-state', transaction, ...this.onCommit?.() });
      return result;
    };
    return {
      exec: sql => perform('exec', sql, [], () => original.exec(sql)),
      close: () => { this.handles.delete(original); this.transactions.delete(original); original.close(); },
      prepare: sql => {
        const statement = original.prepare(sql);
        return {
          get: (...params) => perform('get', sql, params, () => statement.get(...params)),
          run: (...params) => perform('run', sql, params, () => statement.run(...params)),
          all: (...params) => perform('all', sql, params, () => statement.all(...params)),
        } satisfies StatementLike;
      },
    };
  }
  closeRemaining() { for (const handle of [...this.handles]) { handle.close(); this.handles.delete(handle); } this.transactions.clear(); }
}
export function sumSqlCosts(frames: readonly SqlFrame[]): SqlCost {
  const sum = zero();
  for (const frame of frames) for (const key of Object.keys(sum) as Array<keyof SqlCost>) sum[key] += frame.counts[key];
  return sum;
}
