import { mkdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  acquireFileLock,
  appendLineDurable,
  atomicWriteFile,
  ensureSafeSubdir,
  isPlainRecord,
  loadOrCreateRedactionSalt,
  readBoundedFileNoFollow,
  safeJsonParse,
  SecurityError,
  tryLstat,
  validateSafeFilenameId,
} from './security.js';
import type {
  CompilerRunSummary,
  EvolutionProposal,
  FeedbackIdempotencyRecord,
  FeedbackLogEntry,
  OpenLoopRecord,
  PersistedState,
  TrustLevel,
} from './types.js';

export const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_DEDUP_IDS = 50_000;
const MAX_FEEDBACK_KEYS = 10_000;
const MAX_RUNS = 500;
const MAX_AUDIT_LOG = 1_000;

export interface TraceCursorEntry {
  mtimeMs: number;
  updatedAt: string;
  size: number;
  traceId: string;
}

export type TraceCursorMap = Record<string, TraceCursorEntry>;
export type StateFileSnapshotMap = Map<string, Buffer | null>;

export class PluginStorage {
  readonly stateDir: string;
  readonly redactionSalt: string;
  private dedupSet: Set<string> | null = null;
  private dedupOrder: string[] | null = null;
  private stateLockDepth = 0;

  constructor(stateDir: string, initialTrustLevel: TrustLevel = 'L0') {
    this.stateDir = resolve(stateDir);
    const existing = tryLstat(this.stateDir);
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      throw new SecurityError('unsafe_state_dir', 'State directory must be a non-symlink directory', 403);
    }
    if (!existing) {
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    }
    const created = tryLstat(this.stateDir);
    if (!created || created.isSymbolicLink() || !created.isDirectory()) {
      throw new SecurityError('unsafe_state_dir', 'State directory must be a non-symlink directory', 403);
    }
    this.redactionSalt = loadOrCreateRedactionSalt(this.stateDir);
    this.withStateLock(() => {
      if (!tryLstat(this.filePath('state.json'))) {
        this.saveState(this.createDefaultState(initialTrustLevel));
      }
    });
  }

  withStateLock<T>(fn: () => T): T {
    if (this.stateLockDepth > 0) {
      return fn();
    }
    const release = acquireFileLock(this.filePath('.state.lock'), {
      staleMs: 30_000,
      corruptGraceMs: 10_000,
      waitMs: 5_000,
      trustedRoot: this.stateDir,
    });
    this.stateLockDepth += 1;
    try {
      return fn();
    } finally {
      this.stateLockDepth -= 1;
      release();
    }
  }

  filePath(name: string): string {
    return join(this.stateDir, name);
  }

  patchesDir(): string {
    return ensureSafeSubdir(this.stateDir, ['patches'], 0o700);
  }

  consumedInboxDir(wikiId: string): string {
    const safe = validateSafeFilenameId(wikiId, 'wiki_id');
    return ensureSafeSubdir(this.stateDir, ['consumed-inbox', safe], 0o700);
  }

  locksDir(): string {
    return ensureSafeSubdir(this.stateDir, ['locks'], 0o700);
  }

  stagingDir(wikiId: string): string {
    const safe = validateSafeFilenameId(wikiId, 'wiki_id');
    return ensureSafeSubdir(this.stateDir, ['staging', safe], 0o700);
  }

  backupsDir(wikiId: string): string {
    const safe = validateSafeFilenameId(wikiId, 'wiki_id');
    return ensureSafeSubdir(this.stateDir, ['backups', safe], 0o700);
  }

  private writeBoundedStateFile(name: string, payload: string, mode = 0o600): void {
    const byteLength = Buffer.byteLength(payload, 'utf8');
    if (byteLength > MAX_STATE_FILE_BYTES) {
      throw new SecurityError(
        'state_file_too_large',
        `Refusing to write ${name}: ${byteLength} bytes exceeds ${MAX_STATE_FILE_BYTES} byte limit`,
        413,
      );
    }
    atomicWriteFile(this.filePath(name), payload, mode, this.stateDir);
  }

  private createDefaultState(trustLevel: TrustLevel): PersistedState {
    return {
      schemaVersion: 1,
      trustLevel,
      budgetDay: new Date().toISOString().slice(0, 10),
      nudgesUsedToday: 0,
      consecutiveNoisy: 0,
      deferredCount: 0,
      observations: {
        eventsIngested: 0,
        eventsDeduplicated: 0,
        droppedReported: 0,
      },
      traces: {},
      wikiStatus: {},
      processedFeedbackKeys: [],
      feedbackTransactions: {},
      auditLog: [],
    };
  }

  private readJsonOrDefault<T>(name: string, fallback: T): T {
    const path = this.filePath(name);
    let st;
    try {
      st = tryLstat(path);
    } catch (err) {
      throw new SecurityError(
        'state_read_failed',
        `Failed to stat state file ${name}: ${err instanceof Error ? err.message : 'unknown error'}`,
        500,
      );
    }
    if (!st) return fallback;
    try {
      const raw = readBoundedFileNoFollow(path, MAX_STATE_FILE_BYTES).toString('utf8');
      return safeJsonParse<T>(raw);
    } catch (err) {
      if (err instanceof SecurityError && err.code === 'not_found') {
        return fallback;
      }
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return fallback;
      }
      throw err;
    }
  }

  loadState(): PersistedState {
    const fallback = this.createDefaultState('L0');
    const raw = this.readJsonOrDefault<unknown>('state.json', fallback);
    if (!isPlainRecord(raw)) {
      throw new SecurityError('corrupt_state_file', 'state.json must contain a JSON object', 500);
    }
    const feedbackTransactions: Record<string, FeedbackIdempotencyRecord> = {};
    if (isPlainRecord(raw.feedbackTransactions)) {
      for (const [k, v] of Object.entries(raw.feedbackTransactions)) {
        if (isPlainRecord(v) && (v.status === 'pending' || v.status === 'applied')) {
          feedbackTransactions[k] = v as unknown as FeedbackIdempotencyRecord;
        }
      }
    }
    return {
      schemaVersion: 1,
      trustLevel: (raw.trustLevel as TrustLevel) ?? 'L0',
      budgetDay: typeof raw.budgetDay === 'string' ? raw.budgetDay : fallback.budgetDay,
      nudgesUsedToday: typeof raw.nudgesUsedToday === 'number' && Number.isFinite(raw.nudgesUsedToday)
        ? Math.max(0, Math.floor(raw.nudgesUsedToday))
        : 0,
      ...(typeof raw.lastNudgeAt === 'string' ? { lastNudgeAt: raw.lastNudgeAt } : {}),
      consecutiveNoisy: typeof raw.consecutiveNoisy === 'number' && Number.isFinite(raw.consecutiveNoisy)
        ? Math.max(0, Math.floor(raw.consecutiveNoisy))
        : 0,
      deferredCount: typeof raw.deferredCount === 'number' && Number.isFinite(raw.deferredCount)
        ? Math.max(0, Math.floor(raw.deferredCount))
        : 0,
      observations: isPlainRecord(raw.observations)
        ? {
            eventsIngested: Number(raw.observations.eventsIngested) || 0,
            eventsDeduplicated: Number(raw.observations.eventsDeduplicated) || 0,
            droppedReported: Number(raw.observations.droppedReported) || 0,
            ...(typeof raw.observations.lastDeliveryAt === 'string'
              ? { lastDeliveryAt: raw.observations.lastDeliveryAt }
              : {}),
          }
        : fallback.observations,
      traces: isPlainRecord(raw.traces)
        ? {
            ...(typeof raw.traces.lastIngestedAt === 'string'
              ? { lastIngestedAt: raw.traces.lastIngestedAt }
              : {}),
          }
        : {},
      wikiStatus: isPlainRecord(raw.wikiStatus)
        ? (raw.wikiStatus as PersistedState['wikiStatus'])
        : {},
      processedFeedbackKeys: Array.isArray(raw.processedFeedbackKeys)
        ? raw.processedFeedbackKeys.filter((k): k is string => typeof k === 'string').slice(-MAX_FEEDBACK_KEYS)
        : [],
      feedbackTransactions,
      auditLog: Array.isArray(raw.auditLog)
        ? (raw.auditLog as PersistedState['auditLog']).slice(-MAX_AUDIT_LOG)
        : [],
    };
  }

  saveState(state: PersistedState): void {
    this.withStateLock(() => {
      const trimmedKeys = state.processedFeedbackKeys.slice(-MAX_FEEDBACK_KEYS);
      const rawTx = state.feedbackTransactions ?? {};
      const prunedTx: Record<string, FeedbackIdempotencyRecord> = {};
      const appliedEntries: Array<[string, FeedbackIdempotencyRecord]> = [];
      for (const [k, v] of Object.entries(rawTx)) {
        if (v.status === 'pending') {
          prunedTx[k] = v;
        } else {
          appliedEntries.push([k, v]);
        }
      }
      appliedEntries.sort((a, b) => (a[1].updatedAt ?? '').localeCompare(b[1].updatedAt ?? ''));
      for (const [k, v] of appliedEntries.slice(-MAX_FEEDBACK_KEYS)) {
        prunedTx[k] = v;
      }
      const trimmed: PersistedState = {
        ...state,
        schemaVersion: 1,
        processedFeedbackKeys: trimmedKeys,
        feedbackTransactions: prunedTx,
        auditLog: state.auditLog.slice(-MAX_AUDIT_LOG),
      };
      this.writeBoundedStateFile('state.json', `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
    });
  }

  updateState(mutator: (state: PersistedState) => void): PersistedState {
    return this.withStateLock(() => {
      const state = this.loadState();
      mutator(state);
      this.saveState(state);
      return state;
    });
  }

  private loadDedupFromDisk(): { set: Set<string>; order: string[] } {
    const raw = this.readJsonOrDefault<unknown>('observations-dedup.json', []);
    if (!Array.isArray(raw)) {
      throw new SecurityError('corrupt_state_file', 'observations-dedup.json must contain a JSON array', 500);
    }
    const order = raw.filter((id): id is string => typeof id === 'string').slice(-MAX_DEDUP_IDS);
    this.dedupOrder = order;
    this.dedupSet = new Set(order);
    return { set: this.dedupSet, order: this.dedupOrder };
  }

  getUnseenObservationIds(eventIds: string[]): { newIds: string[]; duplicateCount: number } {
    return this.withStateLock(() => {
      const { set } = this.loadDedupFromDisk();
      const seenHere = new Set<string>();
      const newIds: string[] = [];
      let duplicateCount = 0;
      for (const id of eventIds) {
        if (set.has(id) || seenHere.has(id)) {
          duplicateCount += 1;
          continue;
        }
        seenHere.add(id);
        newIds.push(id);
      }
      return { newIds, duplicateCount };
    });
  }

  markObservationEvents(eventIds: string[]): { newIds: string[]; duplicateCount: number } {
    return this.withStateLock(() => {
      const { set, order } = this.loadDedupFromDisk();
      const newIds: string[] = [];
      let duplicateCount = 0;
      for (const id of eventIds) {
        if (set.has(id)) {
          duplicateCount += 1;
          continue;
        }
        set.add(id);
        order.push(id);
        newIds.push(id);
        while (order.length > MAX_DEDUP_IDS) {
          const evicted = order.shift();
          if (evicted !== undefined) set.delete(evicted);
        }
      }
      if (newIds.length > 0) {
        this.writeBoundedStateFile('observations-dedup.json', `${JSON.stringify(order)}\n`, 0o600);
      }
      return { newIds, duplicateCount };
    });
  }

  loadOpenLoops(): OpenLoopRecord[] {
    const raw = this.readJsonOrDefault<unknown>('open-loops.json', []);
    if (!Array.isArray(raw)) {
      throw new SecurityError('corrupt_state_file', 'open-loops.json must contain a JSON array', 500);
    }
    return raw as OpenLoopRecord[];
  }

  saveOpenLoops(loops: OpenLoopRecord[]): void {
    this.withStateLock(() => {
      this.writeBoundedStateFile('open-loops.json', `${JSON.stringify(loops, null, 2)}\n`, 0o600);
    });
  }

  updateOpenLoops<T>(mutator: (loops: OpenLoopRecord[]) => T): T {
    return this.withStateLock(() => {
      const loops = this.loadOpenLoops();
      const result = mutator(loops);
      this.writeBoundedStateFile('open-loops.json', `${JSON.stringify(loops, null, 2)}\n`, 0o600);
      return result;
    });
  }

  loadProposals(): EvolutionProposal[] {
    const raw = this.readJsonOrDefault<unknown>('proposals.json', []);
    if (!Array.isArray(raw)) {
      throw new SecurityError('corrupt_state_file', 'proposals.json must contain a JSON array', 500);
    }
    return raw as EvolutionProposal[];
  }

  saveProposals(proposals: EvolutionProposal[]): void {
    this.withStateLock(() => {
      this.writeBoundedStateFile('proposals.json', `${JSON.stringify(proposals, null, 2)}\n`, 0o600);
    });
  }

  updateProposals<T>(mutator: (proposals: EvolutionProposal[]) => T): T {
    return this.withStateLock(() => {
      const proposals = this.loadProposals();
      const result = mutator(proposals);
      this.writeBoundedStateFile('proposals.json', `${JSON.stringify(proposals, null, 2)}\n`, 0o600);
      return result;
    });
  }

  writeProposalPatch(proposalId: string, diff: string): string {
    const safeId = validateSafeFilenameId(proposalId, 'proposal_id');
    const filename = `${safeId}.patch`;
    const absPath = join(this.patchesDir(), filename);
    atomicWriteFile(absPath, diff.endsWith('\n') ? diff : `${diff}\n`, 0o600, this.stateDir);
    return `patches/${filename}`;
  }

  private hasFeedbackLogIdempotencyKey(logPath: string, key: string): boolean {
    const st = tryLstat(logPath);
    if (!st) return false;
    let content: string;
    try {
      content = readBoundedFileNoFollow(logPath, MAX_STATE_FILE_BYTES).toString('utf8');
    } catch (err) {
      if (err instanceof SecurityError && err.code === 'not_found') return false;
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw err;
    }
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = safeJsonParse<unknown>(trimmed);
        if (isPlainRecord(parsed) && parsed.idempotencyKey === key) {
          return true;
        }
      } catch {
        // Ignore corrupted trailing line.
      }
    }
    return false;
  }

  appendFeedbackLog(entry: FeedbackLogEntry): boolean {
    return this.withStateLock(() => {
      const logPath = this.filePath('feedback-log.jsonl');
      if (entry.idempotencyKey && this.hasFeedbackLogIdempotencyKey(logPath, entry.idempotencyKey)) {
        return false;
      }
      const serialized = JSON.stringify(entry);
      const st = tryLstat(logPath);
      const existingBytes = st && st.isFile() && !st.isSymbolicLink() ? st.size : 0;
      const addedBytes = Buffer.byteLength(serialized, 'utf8') + 1;
      if (existingBytes + addedBytes > MAX_STATE_FILE_BYTES) {
        throw new SecurityError(
          'state_file_too_large',
          `Refusing to append feedback-log.jsonl: ${existingBytes + addedBytes} bytes exceeds ${MAX_STATE_FILE_BYTES} byte limit`,
          413,
        );
      }
      appendLineDurable(logPath, serialized, 0o600, this.stateDir);
      return true;
    });
  }

  loadFeedbackLog(windowDays?: number, nowMs = Date.now()): FeedbackLogEntry[] {
    const path = this.filePath('feedback-log.jsonl');
    if (!tryLstat(path)) return [];
    let content: string;
    try {
      content = readBoundedFileNoFollow(path, MAX_STATE_FILE_BYTES).toString('utf8');
    } catch (err) {
      if (err instanceof SecurityError && err.code === 'not_found') return [];
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw err;
    }
    const cutoff = windowDays !== undefined ? nowMs - windowDays * 86_400_000 : -Infinity;
    const out: FeedbackLogEntry[] = [];
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = safeJsonParse<FeedbackLogEntry>(trimmed);
        const tsMs = Date.parse(entry.ts);
        if (Number.isFinite(tsMs) && tsMs >= cutoff) {
          out.push(entry);
        }
      } catch {
        // Ignore corrupted trailing line.
      }
    }
    return out;
  }

  loadCompilerRuns(): CompilerRunSummary[] {
    const raw = this.readJsonOrDefault<unknown>('compiler-runs.json', []);
    if (!Array.isArray(raw)) {
      throw new SecurityError('corrupt_state_file', 'compiler-runs.json must contain a JSON array', 500);
    }
    return raw as CompilerRunSummary[];
  }

  captureStateFileSnapshots(names: readonly string[]): StateFileSnapshotMap {
    const snapshots: StateFileSnapshotMap = new Map();
    for (const name of names) {
      const absPath = this.filePath(name);
      const st = tryLstat(absPath);
      if (!st) {
        snapshots.set(name, null);
      } else {
        snapshots.set(name, readBoundedFileNoFollow(absPath, MAX_STATE_FILE_BYTES));
      }
    }
    return snapshots;
  }

  restoreStateFileSnapshots(snapshots: StateFileSnapshotMap, names?: readonly string[]): string[] {
    const errors: string[] = [];
    const targetNames = names ?? [...snapshots.keys()];
    for (const name of targetNames) {
      if (!snapshots.has(name)) continue;
      const original = snapshots.get(name);
      const absPath = this.filePath(name);
      try {
        if (original === null) {
          const st = tryLstat(absPath);
          if (st) {
            if (st.isSymbolicLink() || !st.isFile()) {
              errors.push(`restore ${name}: target is no longer a regular file`);
              continue;
            }
            unlinkSync(absPath);
          }
        } else if (original !== undefined) {
          atomicWriteFile(absPath, original, 0o600, this.stateDir);
        }
      } catch (err) {
        errors.push(`restore ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return errors;
  }

  appendCompilerRun(run: CompilerRunSummary): void {
    this.upsertCompilerRun(run);
  }

  upsertCompilerRun(run: CompilerRunSummary): void {
    this.withStateLock(() => {
      const runs = this.loadCompilerRuns().filter((existing) => existing.runId !== run.runId);
      runs.unshift(run);
      const trimmed = runs.slice(0, MAX_RUNS);
      this.writeBoundedStateFile('compiler-runs.json', `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
    });
  }

  loadTraceCursor(wikiId?: string): TraceCursorMap {
    const raw = this.readJsonOrDefault<unknown>('trace-cursor.json', {});
    if (!isPlainRecord(raw)) {
      throw new SecurityError('corrupt_state_file', 'trace-cursor.json must contain a JSON object', 500);
    }
    if (raw.schemaVersion === 2 && isPlainRecord(raw.byWiki)) {
      const key = wikiId ? validateSafeFilenameId(wikiId, 'wiki_id') : '_default';
      const entry = raw.byWiki[key];
      if (isPlainRecord(entry)) {
        return entry as TraceCursorMap;
      }
      if (!wikiId) {
        const firstKey = Object.keys(raw.byWiki)[0];
        if (firstKey && isPlainRecord(raw.byWiki[firstKey])) {
          return raw.byWiki[firstKey] as TraceCursorMap;
        }
      }
      return {};
    }
    // Backward compatibility: legacy flat single-cursor map.
    return raw as TraceCursorMap;
  }

  saveTraceCursor(cursor: TraceCursorMap, wikiId?: string): void {
    this.withStateLock(() => {
      const existing = this.readJsonOrDefault<unknown>('trace-cursor.json', {});
      if (!isPlainRecord(existing)) {
        throw new SecurityError('corrupt_state_file', 'trace-cursor.json must contain a JSON object', 500);
      }
      const byWiki: Record<string, TraceCursorMap> = {};
      if (existing.schemaVersion === 2 && isPlainRecord(existing.byWiki)) {
        for (const [k, v] of Object.entries(existing.byWiki)) {
          if (isPlainRecord(v)) {
            byWiki[k] = v as TraceCursorMap;
          }
        }
      } else if (Object.keys(existing).length > 0 && !('schemaVersion' in existing)) {
        // Preserve legacy flat cursor under _default when upgrading to v2.
        byWiki._default = existing as TraceCursorMap;
      }
      const key = wikiId ? validateSafeFilenameId(wikiId, 'wiki_id') : '_default';
      byWiki[key] = cursor;
      this.writeBoundedStateFile(
        'trace-cursor.json',
        `${JSON.stringify({ schemaVersion: 2, byWiki }, null, 2)}\n`,
        0o600,
      );
    });
  }

  updateTraceCursor(wikiId: string | undefined, mutator: (cursor: TraceCursorMap) => void): TraceCursorMap {
    return this.withStateLock(() => {
      const cursor = { ...this.loadTraceCursor(wikiId) };
      mutator(cursor);
      this.saveTraceCursor(cursor, wikiId);
      return cursor;
    });
  }
}
