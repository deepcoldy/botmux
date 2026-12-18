import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  appendLineDurable,
  atomicWriteFile,
  isPlainRecord,
  loadOrCreateRedactionSalt,
  readBoundedFileNoFollow,
  safeJsonParse,
  tryLstat,
  validateSafeFilenameId,
} from './security.js';
import type {
  CompilerRunSummary,
  EvolutionProposal,
  FeedbackLogEntry,
  OpenLoopRecord,
  PersistedState,
  TrustLevel,
} from './types.js';

const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;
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

export class PluginStorage {
  readonly stateDir: string;
  readonly redactionSalt: string;
  private dedupSet: Set<string> | null = null;
  private dedupOrder: string[] | null = null;

  constructor(stateDir: string, initialTrustLevel: TrustLevel = 'L0') {
    this.stateDir = resolve(stateDir);
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.redactionSalt = loadOrCreateRedactionSalt(this.stateDir);
    if (!tryLstat(this.filePath('state.json'))) {
      this.saveState(this.createDefaultState(initialTrustLevel));
    }
  }

  filePath(name: string): string {
    return join(this.stateDir, name);
  }

  patchesDir(): string {
    const dir = join(this.stateDir, 'patches');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  consumedInboxDir(wikiId: string): string {
    const safe = validateSafeFilenameId(wikiId, 'wiki_id');
    const dir = join(this.stateDir, 'consumed-inbox', safe);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  locksDir(): string {
    const dir = join(this.stateDir, 'locks');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  snapshotsDir(): string {
    const dir = join(this.stateDir, '.snapshots');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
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
      auditLog: [],
    };
  }

  private readJsonOrDefault<T>(name: string, fallback: T): T {
    const path = this.filePath(name);
    if (!tryLstat(path)) return fallback;
    try {
      const raw = readBoundedFileNoFollow(path, MAX_STATE_FILE_BYTES).toString('utf8');
      return safeJsonParse<T>(raw);
    } catch {
      return fallback;
    }
  }

  loadState(): PersistedState {
    const fallback = this.createDefaultState('L0');
    const raw = this.readJsonOrDefault<unknown>('state.json', fallback);
    if (!isPlainRecord(raw)) return fallback;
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
      auditLog: Array.isArray(raw.auditLog)
        ? (raw.auditLog as PersistedState['auditLog']).slice(-MAX_AUDIT_LOG)
        : [],
    };
  }

  saveState(state: PersistedState): void {
    const trimmed: PersistedState = {
      ...state,
      schemaVersion: 1,
      processedFeedbackKeys: state.processedFeedbackKeys.slice(-MAX_FEEDBACK_KEYS),
      auditLog: state.auditLog.slice(-MAX_AUDIT_LOG),
    };
    atomicWriteFile(this.filePath('state.json'), `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
  }

  updateState(mutator: (state: PersistedState) => void): PersistedState {
    const state = this.loadState();
    mutator(state);
    this.saveState(state);
    return state;
  }

  private ensureDedupLoaded(): { set: Set<string>; order: string[] } {
    if (this.dedupSet && this.dedupOrder) {
      return { set: this.dedupSet, order: this.dedupOrder };
    }
    const raw = this.readJsonOrDefault<unknown>('observations-dedup.json', []);
    const order = Array.isArray(raw)
      ? raw.filter((id): id is string => typeof id === 'string').slice(-MAX_DEDUP_IDS)
      : [];
    this.dedupOrder = order;
    this.dedupSet = new Set(order);
    return { set: this.dedupSet, order: this.dedupOrder };
  }

  markObservationEvents(eventIds: string[]): { newIds: string[]; duplicateCount: number } {
    const { set, order } = this.ensureDedupLoaded();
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
      atomicWriteFile(this.filePath('observations-dedup.json'), `${JSON.stringify(order)}\n`, 0o600);
    }
    return { newIds, duplicateCount };
  }

  loadOpenLoops(): OpenLoopRecord[] {
    const raw = this.readJsonOrDefault<unknown>('open-loops.json', []);
    return Array.isArray(raw) ? (raw as OpenLoopRecord[]) : [];
  }

  saveOpenLoops(loops: OpenLoopRecord[]): void {
    atomicWriteFile(this.filePath('open-loops.json'), `${JSON.stringify(loops, null, 2)}\n`, 0o600);
  }

  loadProposals(): EvolutionProposal[] {
    const raw = this.readJsonOrDefault<unknown>('proposals.json', []);
    return Array.isArray(raw) ? (raw as EvolutionProposal[]) : [];
  }

  saveProposals(proposals: EvolutionProposal[]): void {
    atomicWriteFile(this.filePath('proposals.json'), `${JSON.stringify(proposals, null, 2)}\n`, 0o600);
  }

  writeProposalPatch(proposalId: string, diff: string): string {
    const safeId = validateSafeFilenameId(proposalId, 'proposal_id');
    const filename = `${safeId}.patch`;
    const absPath = join(this.patchesDir(), filename);
    atomicWriteFile(absPath, diff.endsWith('\n') ? diff : `${diff}\n`, 0o600);
    return `patches/${filename}`;
  }

  appendFeedbackLog(entry: FeedbackLogEntry): void {
    appendLineDurable(this.filePath('feedback-log.jsonl'), JSON.stringify(entry), 0o600);
  }

  loadFeedbackLog(windowDays?: number, nowMs = Date.now()): FeedbackLogEntry[] {
    const path = this.filePath('feedback-log.jsonl');
    if (!tryLstat(path)) return [];
    let content: string;
    try {
      content = readBoundedFileNoFollow(path, MAX_STATE_FILE_BYTES).toString('utf8');
    } catch {
      return [];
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
    return Array.isArray(raw) ? (raw as CompilerRunSummary[]) : [];
  }

  appendCompilerRun(run: CompilerRunSummary): void {
    const runs = this.loadCompilerRuns();
    runs.unshift(run);
    const trimmed = runs.slice(0, MAX_RUNS);
    atomicWriteFile(this.filePath('compiler-runs.json'), `${JSON.stringify(trimmed, null, 2)}\n`, 0o600);
  }

  loadTraceCursor(wikiId?: string): TraceCursorMap {
    const raw = this.readJsonOrDefault<unknown>('trace-cursor.json', {});
    if (!isPlainRecord(raw)) return {};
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
    const existing = this.readJsonOrDefault<unknown>('trace-cursor.json', {});
    const byWiki: Record<string, TraceCursorMap> = {};
    if (isPlainRecord(existing) && existing.schemaVersion === 2 && isPlainRecord(existing.byWiki)) {
      for (const [k, v] of Object.entries(existing.byWiki)) {
        if (isPlainRecord(v)) {
          byWiki[k] = v as TraceCursorMap;
        }
      }
    } else if (isPlainRecord(existing) && Object.keys(existing).length > 0 && !('schemaVersion' in existing)) {
      // Preserve legacy flat cursor under _default when upgrading to v2.
      byWiki._default = existing as TraceCursorMap;
    }
    const key = wikiId ? validateSafeFilenameId(wikiId, 'wiki_id') : '_default';
    byWiki[key] = cursor;
    atomicWriteFile(
      this.filePath('trace-cursor.json'),
      `${JSON.stringify({ schemaVersion: 2, byWiki }, null, 2)}\n`,
      0o600,
    );
  }
}
