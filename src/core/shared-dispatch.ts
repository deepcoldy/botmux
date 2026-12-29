import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';
import { canonicalJson, computeInputHash } from '../utils/canonical-input-hash.js';
import { renderDispatchTaskTreeCard, reportDisplayLine, type TaskTreeNodeState } from './dispatch-task-tree.js';
import { neutralizeDispatchAtTags } from './dispatch.js';
import type { Brand } from '../im/lark/lark-hosts.js';

export const SHARED_ROUTE = '/api/shared-dispatch';
const app = /^cli_[A-Za-z0-9_-]{1,128}$/;
export const sharedKey = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const sharedRunId = z.string().regex(/^cli_[A-Za-z0-9_-]{1,128}\.[a-f0-9]{32}$/);
export const sharedSpec = z.object({
  key: sharedKey, title: z.string().trim().min(1).max(200), briefHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  repo: z.string().max(4096).optional(), delivery: z.enum(['publish', 'publish-and-relay']).default('publish'),
  targets: z.array(z.object({ id: z.string().regex(/^(cli_|ou_)[A-Za-z0-9_-]{1,128}$/), role: z.string().max(200).optional() }).strict()).min(1).max(16),
}).strict().refine(s => new Set(s.targets.map(t => t.id)).size === s.targets.length, 'duplicate target');
export type SharedSpec = z.infer<typeof sharedSpec>;
export const sharedStatus = z.enum(['in_progress', 'blocked', 'completed', 'failed']);
type ReportStatus = z.infer<typeof sharedStatus>;
interface Delivery { at: number; id?: string; unknown?: boolean; error?: string }
interface OutboxEffect { queuedAt: number; at?: number; id?: string; unknown?: boolean; error?: string }
interface SharedReport { session: string; relay?: OutboxEffect; id: string; content: string; status: ReportStatus; publish: OutboxEffect }
export const sharedFailure = z.object({
  stage: z.enum(['prepare', 'start', 'resume', 'dispatch']),
  reason: z.string().min(1).max(200),
  recovery: z.enum(['new_batch', 'retry_same_turn', 'verify_delivery']),
});
export type SharedFailure = z.infer<typeof sharedFailure>;

/** Normalize a diagnostic arriving over IPC. A malformed/over-long payload
 *  must never abort the observe transaction and lose the row's error. The
 *  fallback classifies the raw error code with the same mapping the CLI uses,
 *  so mixed-version callers get consistent recovery advice. */
export function normalizeSharedFailure(input: unknown, fallbackReason: string): SharedFailure {
  const parsed = sharedFailure.safeParse(input);
  if (parsed.success) return parsed.data;
  return sharedFailureFromDispatchError(fallbackReason);
}

/** Map a persisted/observed error code to its recovery advice. Uppercase codes
 *  are launch-state-machine errors that pin the row to its origin turn (a later
 *  turn cannot reserve the same row), so they need a new batch; the two unknown
 *  delivery codes ask for verification; generic lowercase dispatch errors may
 *  be retried in the same turn. */
export function recoveryForSharedError(code: string): SharedFailure['recovery'] {
  if (code === 'DELIVERY_UNKNOWN' || code === 'delivery_unknown') return 'verify_delivery';
  if (code === 'INTERNAL_ERROR') return 'retry_same_turn';
  if (code === 'launch_origin_changed') return 'new_batch';
  if (/^[A-Z][A-Z0-9_]*$/.test(code)) return 'new_batch';
  return 'retry_same_turn';
}

/** Recovery advice for a failed launch receipt. Policy/directory refusals and
 *  most launch errors pin the row to its origin turn, so a later turn must open
 *  a new batch; unknown delivery is unverifiable and asks for a check. */
export function sharedFailureFromLaunch(input: {
  code: string;
  message?: string;
  stage?: SharedFailure['stage'];
  prior?: SharedFailure;
  priorError?: string;
}): SharedFailure {
  const stage = input.stage ?? 'resume';
  const message = input.message && ['POLICY_DENIED', 'WORKDIR_REQUIRED'].includes(input.code)
    ? input.message : undefined;
  const reason = (message ?? input.code).slice(0, 200) || input.code;
  if (stage === 'resume' && input.prior && input.priorError === input.code) return input.prior;
  return { stage, reason, recovery: recoveryForSharedError(input.code) };
}

/** Diagnostic for an error caught while launching/observing one target. */
export function sharedFailureFromDispatchError(detail: string): SharedFailure {
  const reason = detail.slice(0, 200) || 'dispatch_failed';
  return { stage: 'dispatch', reason, recovery: recoveryForSharedError(detail) };
}

/** Recovery advice that stays valid when a LATER turn observes the origin pin.
 *  A later turn cannot retry inside the owning turn (the reserve check keeps
 *  rejecting it), so a stale same-turn retry becomes a new batch. Unknown
 *  delivery still has to be verified before any new batch, because the launch
 *  may already have reached the target. */
export function crossTurnRecovery(code: string): SharedFailure['recovery'] {
  if (code === 'DELIVERY_UNKNOWN' || code === 'delivery_unknown') return 'verify_delivery';
  return 'new_batch';
}

/** A reason carries actionable detail beyond the bare error code. */
export function isSpecificFailureReason(failure: SharedFailure | undefined, code: string): boolean {
  const reason = failure?.reason?.trim();
  return !!reason && reason !== code && reason !== 'dispatch_failed';
}

/** Snapshot-only cross-turn guidance for a local receipt. The persisted code is
 *  never substituted with the restored code (stale-snapshot hazard): the caller
 *  keeps sending the real origin error so the server merges against the live row. */
export function originSnapshotFailure(
  previous: { error?: string; failure?: SharedFailure } | undefined,
): SharedFailure | undefined {
  if (!previous?.error || previous.error === 'launch_origin_changed') return undefined;
  const base = previous.failure ?? sharedFailureFromDispatchError(previous.error);
  return { ...base, recovery: crossTurnRecovery(previous.error) };
}

/** Normalize an observe error string at the persistence boundary. An empty
 *  error is a real (if uninformative) failure, never a clear: clearing happens
 *  only on the no-error branch. */
export function normalizeObservedError(raw: unknown): string {
  if (typeof raw !== 'string') return 'dispatch_failed';
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 200) : 'dispatch_failed';
}

/** Server-side merge for an observe error.
 *  - A cross-turn `launch_origin_changed` rejection never replaces the live
 *    concrete diagnosis; the owner-stored recovery is kept and per-viewer
 *    recovery is derived in the read view (P2-H), not globally rewritten.
 *  - For the same code, a low-information code-only/resume observation must
 *    not downgrade a more specific stored diagnosis; a descriptive fresh
 *    prepare/start observation upgrades a code-only stored one. */
export function mergeSharedErrorObservation(
  stored: { error?: string; failure?: SharedFailure },
  incomingError: string,
  incomingFailure: SharedFailure,
): { error: string; failure: SharedFailure } {
  if (incomingError === 'launch_origin_changed' && stored.error && stored.error !== 'launch_origin_changed') {
    return { error: stored.error, failure: stored.failure ?? sharedFailureFromDispatchError(stored.error) };
  }
  if (stored.error && stored.error === incomingError && stored.failure) {
    const storedSpecific = isSpecificFailureReason(stored.failure, stored.error);
    const incomingSpecific = isSpecificFailureReason(incomingFailure, incomingError);
    if (storedSpecific && !incomingSpecific) {
      return { error: stored.error, failure: stored.failure };
    }
  }
  return { error: incomingError, failure: incomingFailure };
}

/** Reconcile the CLI failure list with the authoritative final server view.
 *  Every server row carrying an error is authoritative (including one written
 *  by an overlapping call that this invocation never saw); local entries that
 *  did not persist are retained; a local error whose server row now has a
 *  report is considered resolved and dropped. Error-only old-daemon rows keep
 *  the local structured failure. */
export function authoritativeSharedFailures(
  local: ReadonlyArray<{ row: string; error: string; failure?: SharedFailure }>,
  rows: ReadonlyArray<{ target: string; error?: string; failure?: SharedFailure; status?: ReportStatus }>,
): Array<{ row: string; error: string; failure?: SharedFailure }> {
  const byTarget = new Map(rows.map(row => [row.target, row]));
  const localByTarget = new Map(local.map(entry => [entry.row, entry]));
  const out: Array<{ row: string; error: string; failure?: SharedFailure }> = [];
  const serverErrorTargets = new Set<string>();
  for (const row of rows) {
    if (!row.error) continue;
    serverErrorTargets.add(row.target);
    const localEntry = localByTarget.get(row.target);
    out.push({ row: row.target, error: row.error, failure: row.failure ?? localEntry?.failure });
  }
  for (const entry of local) {
    if (serverErrorTargets.has(entry.row)) continue;
    const server = byTarget.get(entry.row);
    if (server?.status) continue; // an authenticated report superseded the launch error
    out.push({ row: entry.row, error: entry.error, failure: entry.failure });
  }
  return out;
}

const TERMINAL_LAUNCH_STATES = new Set(['failed', 'cancelled', 'delivery_unknown']);
/** Classify a terminal start() receipt as a fresh start failure vs a replay of
 *  an operation prepare already returned in a terminal state. Non-terminal
 *  outcomes (e.g. awaiting_proof) need no failure stage. */
export function sharedLaunchStage(preparedState: string | undefined, operationState: string): SharedFailure['stage'] | undefined {
  if (!TERMINAL_LAUNCH_STATES.has(operationState)) return undefined;
  return preparedState && TERMINAL_LAUNCH_STATES.has(preparedState) ? 'resume' : 'start';
}

/** Validate the mutually exclusive `dispatch tree --shared-run` query flags. */
export function invalidSharedTreeQuery(input: {
  runId?: string;
  row?: string;
  reportId?: string;
  conflictsWithTreeFlags: boolean;
}): boolean {
  const { runId, row, reportId, conflictsWithTreeFlags } = input;
  if (runId && (!sharedRunId.safeParse(runId).success || conflictsWithTreeFlags)) return true;
  if ((row || reportId) && (!runId || !row || !sharedKey.safeParse(reportId).success)) return true;
  return false;
}
export interface SharedRow {
  updatedAt?: number; failure?: SharedFailure;
  target: string; role?: string; kickoff?: Delivery; launchTurn?: string; kickoffHash?: string;
  accepted?: boolean; timedOut?: boolean; error?: string; reports: SharedReport[];
}
export interface SharedRun {
  version: 1; id: string; sourceApp: string; sourceSession: string; chat: string; title: string; repo?: string;
  delivery: 'publish' | 'publish-and-relay'; digest: string; root: Delivery; card?: Delivery; cardGeneration: number; cardDigest?: string;
  checkedAt?: number; thread?: string; rows: SharedRow[];
}
export interface SharedViewReportRef { runId: string; row: string; reportId: string }
export interface SharedViewPublication {
  reportId: string; messageId?: string; unknown?: boolean; error?: string;
  relay?: { id?: string; unknown?: boolean; error?: string };
}
export interface SharedViewRow {
  target: string; role?: string; startedAt?: number; kickoff?: string;
  accepted?: boolean; timedOut?: boolean; status?: ReportStatus;
  state: ReportStatus | 'in_progress' | 'failed' | 'unaccepted' | 'dispatched';
  updatedAt: number; summary?: string; error?: string; failure?: SharedFailure;
  reportRef?: SharedViewReportRef; publications: SharedViewPublication[];
}
export interface SharedView {
  runId: string; root: string; card: string;
  topicCreated: boolean; acceptedCount: number;
  rows: SharedViewRow[];
}
export interface SharedStore { dir: string; secret: string }
export function effectId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}
export function sharedLaunchId(run: string, target: string) { return 'dl_' + effectId(run, target, 'launch'); }
export function createSharedRun(sourceApp: string, sourceSession: string, chat: string, spec: SharedSpec): SharedRun {
  if (!app.test(sourceApp)) throw new Error('invalid_source');
  const id = sourceApp + '.' + effectId(sourceSession, chat, spec.key);
  return { version: 1, id, sourceApp, sourceSession, chat, title: neutralizeDispatchAtTags(spec.title), repo: spec.repo,
    delivery: spec.delivery, digest: computeInputHash(spec), root: { at: Date.now() }, cardGeneration: 0,
    rows: spec.targets.map(t => ({ target: t.id, role: t.role, reports: [] })) };
}
export function readSharedReport(run: SharedRun, target: string, id: string) {
  const reportId = sharedKey.parse(id);
  const report = sharedRow(run, target).reports.find(r => r.id === reportId);
  if (!report) throw new Error('unknown_report');
  return { reportId, status: report.status, content: report.content };
}

function directory(dir: string, owner: string) { return join(dir, 'shared-dispatch-v1', owner); }
export function listSharedRuns(dir: string, owner: string) {
  if (!app.test(owner)) return [];
  const path = directory(dir, owner);
  return existsSync(path) ? readdirSync(path).filter(n => /^[a-f0-9]{32}\.json$/.test(n)).map(n => owner + '.' + n.slice(0,-5)) : [];
}
/** External work for one effect is serialized separately from the run's short state commits. */
export function sharedEffectLock<T>(store: SharedStore, id: string, effect: string, operation: () => Promise<T>) {
  sharedRunId.parse(id);
  const [owner, key] = id.split('.');
  return withFileLock(join(directory(store.dir, owner!), key + '.' + effectId(effect)), operation);
}
/** Lock across provider effects; checkpoint intent before each write and its receipt afterwards. */
export async function sharedTransaction<T>(store: SharedStore, id: string,
  operation: (run: SharedRun, save: () => void) => Promise<T>, initial?: SharedRun): Promise<T> {
  sharedRunId.parse(id);
  const [owner, key] = id.split('.');
  const path = join(directory(store.dir, owner!), key + '.json');
  if (initial) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const signature = (run: SharedRun) => createHmac('sha256', store.secret).update('shared-dispatch-v1\0').update(canonicalJson(run)).digest('hex');
  return withFileLock(path, async () => {
    let run: SharedRun;
    if (existsSync(path)) {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      run = saved.run;
      if (saved.signature !== signature(run) || run.id !== id || run.version !== 1) throw new Error('invalid_shared_record');
      if (initial && initial.digest !== run.digest) throw new Error('request_conflict');
    } else if (initial) run = initial;
    else throw new Error('unknown_shared_run');
    const save = () => atomicWriteFileSync(path, JSON.stringify({ run, signature: signature(run) }), { mode: 0o600, durable: true, followTargetSymlink: false });
    if (initial && !existsSync(path)) save();
    return operation(run, save);
  });
}
export function assertReplayWindow(delivery: { at?: number }) {
  if (delivery.at === undefined || Date.now() - delivery.at >= 50 * 60_000) throw new Error('delivery_unknown');
}
export function sharedRow(run: SharedRun, target: string) {
  const row = run.rows.find(r => r.target === target);
  if (!row) throw new Error('unknown_row');
  return row;
}
export function recordSharedReport(run: SharedRun, actor: { session: string; app: string; root: string; chat: string; turn: string; launchId?: string },
  target: string, id: string, status: ReportStatus, content: string) {
  const row = sharedRow(run, target);
  if (actor.app !== target || !app.test(target) || run.root.id !== actor.root || run.chat !== actor.chat ||
    (run.repo ? actor.launchId !== sharedLaunchId(run.id, target) || actor.turn !== row.launchTurn : actor.turn !== row.kickoff?.id)) throw new Error('report_binding_mismatch');
  const prior = row.reports.find(r => r.id === id);
  if (prior) {
    if (prior.content !== content || prior.status !== status) throw new Error('report_conflict');
    return prior;
  }
  const last = row.reports.at(-1);
  if (last?.status === 'completed' || last?.status === 'failed') throw new Error('row_terminal');
  if (row.reports.length >= 128) throw new Error('report_limit');
  const report: SharedReport = { session: actor.session, id, status, content, ...(run.delivery === 'publish-and-relay' ? { relay: { queuedAt: Date.now() } } : {}), publish: { queuedAt: Date.now() } };
  row.reports.push(report);
  row.accepted = true;
  // An authenticated, binding-matching report proves the launch reached the
  // target and is now working; any earlier launch/unknown-delivery diagnostic
  // is stale and must not keep contradicting the report in the read view.
  delete row.error;
  delete row.failure;
  return report;
}
/** Recovery advice for a specific viewer. The stored diagnosis belongs to the
 *  turn that launched the row; that owner may still retry within its turn. A
 *  later turn observes the origin pin and must use cross-turn advice. The
 *  persisted failure is never rewritten with this derived value. */
export function effectiveFailureForViewer(row: SharedRow, viewerTurn?: string): SharedFailure | undefined {
  if (!row.failure) return undefined;
  const crossTurn = !!viewerTurn && !!row.launchTurn && viewerTurn !== row.launchTurn;
  if (!crossTurn) return row.failure;
  return { ...row.failure, recovery: crossTurnRecovery(row.error ?? row.failure.reason) };
}

export function sharedView(run: SharedRun, cardEnabled: boolean, viewerTurn?: string) {
  return { runId: run.id, root: run.root.id, topicCreated: !!run.root.id,
    acceptedCount: run.rows.filter(row => row.accepted).length,
    card: cardEnabled ? run.card?.id ?? 'pending' : 'disabled',
    rows: run.rows.map(row => {
      const latest = row.reports.at(-1);
      const kickoffId = row.kickoff?.id;
      // Legacy ou_ targets have no app-authenticated report/acceptance probe;
      // a stored kickoff is the same delivery evidence the CLI success check uses.
      const legacyDispatched = row.target.startsWith('ou_') && !!kickoffId;
      const state = latest?.status
        ?? (row.accepted ? 'in_progress'
          : row.error ? 'failed'
          : legacyDispatched ? 'dispatched'
          : 'unaccepted');
      const effectTimes = [
        row.updatedAt ?? 0,
        latest?.publish.queuedAt ?? 0, latest?.publish.at ?? 0,
        latest?.relay?.queuedAt ?? 0, latest?.relay?.at ?? 0,
        row.kickoff?.at ?? run.root.at,
      ];
      return { target: row.target, role: row.role, startedAt: row.kickoff?.at, kickoff: kickoffId,
        accepted: row.accepted ?? false, timedOut: row.timedOut, status: latest?.status,
        state,
        updatedAt: Math.max(...effectTimes),
        summary: latest?.content.slice(0, 200), error: row.error, failure: effectiveFailureForViewer(row, viewerTurn),
        reportRef: latest && { runId: run.id, row: row.target, reportId: latest.id },
        publications: row.reports.map(r => ({ reportId: r.id, messageId: r.publish.id, unknown: r.publish.unknown, error: r.publish.error, relay: r.relay })) };
    }) };
}

export function sharedCard(run: SharedRun, brand?: Brand, names?: ReadonlyMap<string, string>) {
  const states: Record<ReportStatus, TaskTreeNodeState> = { in_progress: 'running', blocked: 'waiting', completed: 'done', failed: 'failed' };
  return renderDispatchTaskTreeCard({ orchSessionId: run.sourceSession, title: run.title, nodes: run.rows.map(row => {
    const last = row.reports.at(-1);
    return { dispatchRoot: run.root.id!, title: [names?.get(row.target) ?? row.target, row.role].filter(Boolean).join(' · '), kind: 'task',
      state: last ? states[last.status] : row.accepted ? 'running' : row.timedOut || row.error ? 'waiting' : 'dispatched',
      lastLine: last ? reportDisplayLine(last.content) : row.error ?? (row.accepted ? '已接单' : row.timedOut ? '等待接单确认' : row.kickoff?.id ? '已发送' : '待派发'),
      otherMachine: row.target.startsWith('ou_'), targetChatId: run.chat, threadId: run.thread };
  }) }, { brand });
}
