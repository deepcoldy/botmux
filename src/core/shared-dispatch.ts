import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';
import { canonicalJson, computeInputHash } from '../utils/canonical-input-hash.js';
import { renderDispatchTaskTreeCard, reportDisplayLine, type TaskTreeNodeState } from './dispatch-task-tree.js';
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
export interface SharedView {
  runId: string; root: string; card: string;
  rows: Array<{ target: string; failure?: SharedFailure; startedAt?: number; kickoff?: string; accepted?: boolean; timedOut?: boolean; status?: ReportStatus; error?: string }>;
}
export interface SharedStore { dir: string; secret: string }
export function effectId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}
export function sharedLaunchId(run: string, target: string) { return 'dl_' + effectId(run, target, 'launch'); }
export function createSharedRun(sourceApp: string, sourceSession: string, chat: string, spec: SharedSpec): SharedRun {
  if (!app.test(sourceApp)) throw new Error('invalid_source');
  const id = sourceApp + '.' + effectId(sourceSession, chat, spec.key);
  return { version: 1, id, sourceApp, sourceSession, chat, title: spec.title, repo: spec.repo,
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
  return report;
}
export function sharedView(run: SharedRun, cardEnabled: boolean) {
  return { runId: run.id, root: run.root.id, topicCreated: !!run.root.id,
    acceptedCount: run.rows.filter(row => row.accepted).length,
    card: cardEnabled ? run.card?.id ?? 'pending' : 'disabled',
    rows: run.rows.map(row => {
      const latest = row.reports.at(-1);
      return { target: row.target, role: row.role, startedAt: row.kickoff?.at, kickoff: row.kickoff?.id,
        accepted: row.accepted ?? false, timedOut: row.timedOut, status: latest?.status,
        state: latest?.status ?? (row.accepted ? 'in_progress' : row.error ? 'failed' : 'unaccepted'),
        updatedAt: Math.max(row.updatedAt ?? 0, latest?.publish.queuedAt ?? 0, row.kickoff?.at ?? run.root.at),
        summary: latest?.content.slice(0, 200), error: row.error, failure: row.failure,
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
