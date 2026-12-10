// Durable state for the supervisor-side watcher: per-file read cursors, one
// record per signature (cooldown + pending dispatch), and the rolling budget.
// Written atomically (tmp + rename) BEFORE any dispatch, so a crash between
// "read the lines" and "told the daemon" re-dispatches the same incident id
// on restart instead of silently losing it; the id makes that retry
// idempotent on the daemon side.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FileCursor } from './log-tailer.js';
import type { BugfixCategory, BugfixDisposition, BugfixIncident, BugfixRemediation } from './protocol.js';
import { emptyRemediationState, type RemediationState } from './remediator.js';

export interface SignatureRecord {
  signature: string;
  ruleId: string;
  category: BugfixCategory;
  disposition: BugfixDisposition;
  reference?: string;
  source: string;
  botAppId?: string;
  /** Current window: starts at the first occurrence after the last dispatch. */
  windowStartedAt: number;
  lastSeenAt: number;
  windowCount: number;
  totalCount: number;
  samples: string[];
  lastDispatchedAt?: number;
  /** Incident id of the window awaiting delivery; cleared once the daemon accepted it. */
  pendingIncidentId?: string;
  pendingDisposition?: BugfixDisposition;
  pendingSince?: number;
  dispatchAttempts?: number;
  /** What bugfix-bot did or why a human is needed, sent with the pending incident. */
  pendingRemediation?: BugfixRemediation;
  /** A completed remediation reports with the snapshot it acted on. */
  pendingReport?: BugfixIncident;
}

export interface BugfixWatcherState {
  version: 1;
  cursors: Record<string, FileCursor>;
  signatures: Record<string, SignatureRecord>;
  /** Epoch ms of accepted dispatches / diagnoses, pruned to the last hour. */
  dispatchTimes: number[];
  diagnoseTimes: number[];
  /** First tick at which a daemon looked stalled (debounce). */
  stallSuspects: Record<string, number>;
  /** Resumable cursors for draining a rotated `path.1` archive, keyed by the
   *  main log path. Lets a >1 MiB archive span ticks and survive restart. */
  rotationDrain: Record<string, FileCursor>;
  remediation: RemediationState;
}

export function emptyBugfixState(): BugfixWatcherState {
  return { version: 1, cursors: {}, signatures: {}, dispatchTimes: [], diagnoseTimes: [], stallSuspects: {}, rotationDrain: {}, remediation: emptyRemediationState() };
}

export function bugfixStateDir(dataDir: string): string {
  return join(dataDir, 'bugfix-bot');
}

export function bugfixStatePath(dataDir: string): string {
  return join(bugfixStateDir(dataDir), 'state.json');
}

export function bugfixJournalPath(dataDir: string): string {
  return join(bugfixStateDir(dataDir), 'journal.jsonl');
}

/** Unreadable or foreign-shaped state starts clean (baseline again) rather
 *  than throwing inside the supervisor. */
export function loadBugfixState(path: string): BugfixWatcherState {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<BugfixWatcherState>;
    if (raw?.version !== 1) return emptyBugfixState();
    return {
      version: 1,
      cursors: isRecord(raw.cursors) ? raw.cursors as Record<string, FileCursor> : {},
      signatures: isRecord(raw.signatures) ? raw.signatures as Record<string, SignatureRecord> : {},
      dispatchTimes: numbers(raw.dispatchTimes),
      diagnoseTimes: numbers(raw.diagnoseTimes),
      stallSuspects: isRecord(raw.stallSuspects) ? raw.stallSuspects as Record<string, number> : {},
      rotationDrain: isRecord(raw.rotationDrain) ? raw.rotationDrain as Record<string, FileCursor> : {},
      remediation: isRecord(raw.remediation)
        ? {
          tasks: isRecord((raw.remediation as RemediationState).tasks) ? (raw.remediation as RemediationState).tasks : {},
          restarts: Array.isArray((raw.remediation as RemediationState).restarts) ? (raw.remediation as RemediationState).restarts : [],
          codeFixes: Array.isArray((raw.remediation as RemediationState).codeFixes) ? (raw.remediation as RemediationState).codeFixes : [],
        }
        : emptyRemediationState(),
    };
  } catch {
    return emptyBugfixState();
  }
}

export function saveBugfixState(path: string, state: BugfixWatcherState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

const JOURNAL_MAX_BYTES = 2 * 1024 * 1024;

export interface JournalEntry {
  at: string;
  event: 'dispatched' | 'dispatch_failed' | 'undeliverable' | 'suppressed_budget' | 'downgraded_budget' | 'dropped_overflow'
    | 'remediation_started' | 'no_action';
  incidentId?: string;
  signature?: string;
  category?: string;
  disposition?: string;
  source?: string;
  count?: number;
  detail?: string;
}

/** Append-only audit trail for `botmux bugfix-bot status`; one rotation. */
export function appendBugfixJournal(path: string, entry: JournalEntry): void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    if (existsSync(path) && statSync(path).size > JOURNAL_MAX_BYTES) renameSync(path, `${path}.1`);
  } catch { /* rotation is best effort */ }
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export function readBugfixJournalTail(path: string, limit: number): JournalEntry[] {
  try {
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).flatMap(line => {
      try { return [JSON.parse(line) as JournalEntry]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item)) : [];
}
