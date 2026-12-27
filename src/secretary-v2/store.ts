/**
 * Secretary v2 single-authoritative-commit store (`state.json`).
 *
 * Key guarantees (SPEC r6 §2.2, §2.4, §3 + REVIEW.alex.r6.md):
 * - `state.json` is the ONLY authoritative state file per `(secretaryAppId, ownerUnionId)`.
 * - Both task close AND reopen commit atomically inside `state.json` via `pendingArchiveOps`,
 *   flushed idempotently to `archive/<YYYY-Www>.json` (with file + dir fsync) BEFORE clearing the queue.
 * - `archive/index.json` and `board.md` are pure rebuildable projections.
 * - `pendingNudges` + durable `nudgeOutcomes` (never evicted by `recentRequests`) provide
 *   strict concurrency mutex, `not_attempted` takeover, `sent_unknown` fail-closed handling,
 *   post-confirm idempotent reconciliation, and `taskBatchId` isolation across close/reopen/`off`.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { assertBindingActive, boardDirFor, getBinding } from './bindings.js';
import {
  beijingIsoWeek,
  canonicalJson,
  ensureDirPrivate,
  formatBeijingIso,
  nodeIdFor,
  readJsonStrict,
  sha256Hex,
  withDirLock,
  writeJsonAtomic,
  writeTextAtomic,
} from './fs-atomic.js';
import { renderBoardMarkdown } from './render.js';
import { logger } from '../utils/logger.js';
import {
  AUTO_COMPLETE_DELAY_MS,
  IDLE_NODE_ARCHIVE_MS,
  MAX_RECENT_REQUESTS,
  MAX_TASK_LOG_ENTRIES,
  MAX_TASK_LOG_TEXT_CHARS,
  MAX_TREE_DEPTH,
  SECRETARY_V2_VERSION,
  SecretaryV2Error,
  TASK_ARTIFACT_KEYS,
  isActiveTaskStatus,
  isTerminalTaskStatus,
  type ActiveTaskStatus,
  type ArchiveIndexFile,
  type ArchivedTaskItem,
  type ClosedTaskSnapshot,
  type EscalationLevel,
  type FaultInjector,
  type NodeKind,
  type NudgeAuthSnapshot,
  type NudgeOutcomeRecord,
  type PendingArchiveOp,
  type PendingNudge,
  type RollbackNudgeManifest,
  type SecretaryNode,
  type SecretaryStateFile,
  type SecretaryTask,
  type TaskArtifactKey,
  type TaskArtifacts,
  type TaskAssignee,
  type TaskEscalation,
  type TaskLogBy,
  type TaskLogEntry,
  type TaskStatus,
  type WeeklyArchiveFile,
} from './types.js';

export interface StoreContext {
  dataDir: string;
  secretaryAppId: string;
  ownerUnionId: string;
  faults?: FaultInjector;
}

const ARCHIVE_WEEK_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const ARCHIVE_WEEK_FILE_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])\.json$/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidArchiveWeek(week: unknown): week is string {
  return typeof week === 'string' && ARCHIVE_WEEK_RE.test(week);
}

function assertValidArchiveWeek(week: string): string {
  if (!isValidArchiveWeek(week)) {
    throw new SecretaryV2Error('secretary_invalid_path_segment', `invalid archive week: ${String(week)}`);
  }
  return week;
}

function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

function assertSafeRecordKey(key: string, label: string): string {
  if (!isSafeRecordKey(key)) {
    throw new SecretaryV2Error('secretary_invalid_path_segment', `invalid ${label}: ${String(key)}`);
  }
  return key;
}

function getOwnRecord<T>(record: Record<string, T>, key: string): T | undefined {
  if (!isSafeRecordKey(key) || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertNotSymlink(targetPath: string, expectedKind: 'file' | 'dir'): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw new SecretaryV2Error(
      'secretary_state_corrupt',
      `failed to stat ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new SecretaryV2Error('secretary_state_corrupt', `refusing to follow symlink: ${targetPath}`);
  }
  if (expectedKind === 'dir' && !st.isDirectory()) {
    throw new SecretaryV2Error('secretary_state_corrupt', `expected directory at ${targetPath}`);
  }
  if (expectedKind === 'file' && !st.isFile()) {
    throw new SecretaryV2Error('secretary_state_corrupt', `expected regular file at ${targetPath}`);
  }
}

function withBoardLock<T>(boardDir: string, fn: () => T): T {
  assertNotSymlink(boardDir, 'dir');
  return withDirLock(boardDir, () => {
    assertNotSymlink(boardDir, 'dir');
    return fn();
  });
}

export function stateFilePath(boardDir: string): string {
  return join(boardDir, 'state.json');
}

export function archiveDirPath(boardDir: string): string {
  return join(boardDir, 'archive');
}

export function weeklyArchivePath(boardDir: string, week: string): string {
  const safeWeek = assertValidArchiveWeek(week);
  const archDir = archiveDirPath(boardDir);
  const candidate = join(archDir, `${safeWeek}.json`);
  const resolvedArchDir = resolve(archDir);
  const resolvedCandidate = resolve(candidate);
  if (!resolvedCandidate.startsWith(`${resolvedArchDir}${sep}`) || dirname(resolvedCandidate) !== resolvedArchDir) {
    throw new SecretaryV2Error('secretary_invalid_path_segment', `archive week escapes archive directory: ${week}`);
  }
  return candidate;
}

export function archiveIndexPath(boardDir: string): string {
  return join(archiveDirPath(boardDir), 'index.json');
}

export function boardMarkdownPath(boardDir: string): string {
  return join(boardDir, 'board.md');
}

function newId(prefix: string, bytes = 6): string {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

function trimLogText(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_TASK_LOG_TEXT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_TASK_LOG_TEXT_CHARS - 1)}…`;
}

function appendTaskLog(task: SecretaryTask, entry: TaskLogEntry): void {
  if (entry.feishuMessageId && task.log.some(l => l.feishuMessageId === entry.feishuMessageId)) {
    return;
  }
  task.log.push({
    ...entry,
    text: trimLogText(entry.text),
  });
  if (task.log.length > MAX_TASK_LOG_ENTRIES) {
    task.log.splice(0, task.log.length - MAX_TASK_LOG_ENTRIES);
  }
}

export function sanitizeArtifacts(raw: Record<string, string | undefined> | undefined): TaskArtifacts {
  const out: TaskArtifacts = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!(TASK_ARTIFACT_KEYS as readonly string[]).includes(k)) {
      throw new SecretaryV2Error('secretary_invalid_artifact_key', `unsupported artifact key: ${k}`);
    }
    if (typeof v === 'string' && v.trim().length > 0) {
      out[k as TaskArtifactKey] = v.trim();
    }
  }
  return out;
}

function mergeArtifacts(existing: TaskArtifacts, patch: Record<string, string | undefined> | undefined): TaskArtifacts {
  if (!patch) return existing;
  const next: TaskArtifacts = { ...existing };
  for (const [k, v] of Object.entries(patch)) {
    if (!(TASK_ARTIFACT_KEYS as readonly string[]).includes(k)) {
      throw new SecretaryV2Error('secretary_invalid_artifact_key', `unsupported artifact key: ${k}`);
    }
    if (v === undefined || v.trim() === '') {
      delete next[k as TaskArtifactKey];
    } else {
      next[k as TaskArtifactKey] = v.trim();
    }
  }
  return next;
}

/**
 * Compute depth of `nodeId` from root (root = 0). Throws on cycle or missing parent.
 */
export function nodeDepth(nodes: Record<string, SecretaryNode>, nodeId: string): number {
  let depth = 0;
  let cur: string | null = nodeId;
  const seen = new Set<string>();
  while (cur !== null) {
    if (seen.has(cur)) {
      throw new SecretaryV2Error('secretary_tree_cycle', `cycle detected at node ${cur}`);
    }
    seen.add(cur);
    const node: SecretaryNode | undefined = getOwnRecord(nodes, cur);
    if (!node) {
      throw new SecretaryV2Error('secretary_state_corrupt', `missing node ${cur} in parent chain`);
    }
    if (node.parentId === null) return depth;
    depth++;
    if (depth > MAX_TREE_DEPTH) {
      throw new SecretaryV2Error('secretary_tree_depth_exceeded', `tree depth exceeded at ${nodeId}`);
    }
    cur = node.parentId;
  }
  return depth;
}

/** Max height of subtree rooted at `rootNodeId` (leaf = 0). */
export function maxSubtreeHeight(nodes: Record<string, SecretaryNode>, rootNodeId: string): number {
  const childrenMap = new Map<string, string[]>();
  for (const n of Object.values(nodes)) {
    if (n.parentId !== null) {
      const list = childrenMap.get(n.parentId) ?? [];
      list.push(n.id);
      childrenMap.set(n.parentId, list);
    }
  }
  const visited = new Set<string>();
  const dfs = (id: string): number => {
    if (visited.has(id)) {
      throw new SecretaryV2Error('secretary_tree_cycle', `cycle detected in subtree of ${rootNodeId}`);
    }
    visited.add(id);
    const kids = childrenMap.get(id) ?? [];
    if (kids.length === 0) return 0;
    let best = 0;
    for (const k of kids) {
      best = Math.max(best, 1 + dfs(k));
    }
    return best;
  };
  return dfs(rootNodeId);
}

/** True iff `targetNodeId === ancestorNodeId` or `ancestorNodeId` lies on `targetNodeId`'s parent chain (passes through archived nodes). */
export function isDescendantOrSelf(
  nodes: Record<string, SecretaryNode>,
  targetNodeId: string,
  ancestorNodeId: string,
): boolean {
  let cur: string | null = targetNodeId;
  const seen = new Set<string>();
  while (cur !== null) {
    if (cur === ancestorNodeId) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    const node: SecretaryNode | undefined = getOwnRecord(nodes, cur);
    if (!node) return false;
    cur = node.parentId;
  }
  return false;
}

/** Fail-closed state invariant validator run on every load and every commit. */
export function validateStateInvariants(raw: unknown): SecretaryStateFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'state.json must be an object');
  }
  const s = raw as Record<string, unknown>;
  if (
    s.version !== SECRETARY_V2_VERSION
    || typeof s.secretaryAppId !== 'string' || !s.secretaryAppId
    || typeof s.ownerUnionId !== 'string' || !s.ownerUnionId
    || !isSafeRecordKey(s.rootId)
    || !Array.isArray(s.recentRequests)
    || !Array.isArray(s.pendingArchiveOps)
    || !Array.isArray(s.pendingNudges)
    || !s.nudgeOutcomes || typeof s.nudgeOutcomes !== 'object' || Array.isArray(s.nudgeOutcomes)
    || (s.nudgeOutcomeWatermarkAt !== null && typeof s.nudgeOutcomeWatermarkAt !== 'string')
    || !s.nodes || typeof s.nodes !== 'object' || Array.isArray(s.nodes)
  ) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'state.json top-level schema invalid');
  }

  const nodes = s.nodes as Record<string, SecretaryNode>;
  const root = getOwnRecord(nodes, s.rootId);
  if (!root || root.kind !== 'dm' || root.parentId !== null || root.id !== s.rootId) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'root DM node missing or invalid');
  }

  const seenActiveRefs = new Set<string>();
  for (const [id, node] of Object.entries(nodes)) {
    if (!isSafeRecordKey(id)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `forbidden node id ${id}`);
    }
    if (!node || typeof node !== 'object' || Array.isArray(node) || node.id !== id) {
      throw new SecretaryV2Error('secretary_state_corrupt', `node id mismatch for ${id}`);
    }
    if (!isSafeRecordKey(node.chatId)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `node ${id} has invalid chatId`);
    }
    if (node.topicId !== undefined && !isSafeRecordKey(node.topicId)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `node ${id} has invalid topicId`);
    }
    if (id === s.rootId) {
      if (node.parentId !== null || node.kind !== 'dm') {
        throw new SecretaryV2Error('secretary_state_corrupt', 'root node must be dm with parentId=null');
      }
    } else {
      if (node.parentId === null || !isSafeRecordKey(node.parentId)) {
        throw new SecretaryV2Error('secretary_state_corrupt', `node ${id} has invalid parentId ${String(node.parentId)}`);
      }
      const parentNode = getOwnRecord(nodes, node.parentId);
      if (!parentNode) {
        throw new SecretaryV2Error('secretary_state_corrupt', `node ${id} has invalid parentId ${String(node.parentId)}`);
      }
      if (parentNode.kind === 'topic') {
        throw new SecretaryV2Error('secretary_topic_cannot_have_children', `topic ${node.parentId} cannot have child ${id}`);
      }
      if (node.kind === 'dm') {
        throw new SecretaryV2Error('secretary_state_corrupt', `non-root node ${id} cannot have kind=dm`);
      }
    }
    if (node.kind === 'topic') {
      if (!node.topicId || node.id !== nodeIdFor(node.chatId, node.topicId)) {
        throw new SecretaryV2Error('secretary_state_corrupt', `topic node ${id} missing or mismatched topicId`);
      }
    }
    // Check acyclic + max depth
    nodeDepth(nodes, id);

    if (!Array.isArray(node.tasks)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `node ${id} tasks must be array`);
    }
    for (const task of node.tasks) {
      if (
        !task || typeof task !== 'object' || Array.isArray(task)
        || typeof task.ref !== 'string' || !task.ref
        || typeof task.taskBatchId !== 'string' || !task.taskBatchId
        || typeof task.title !== 'string'
        || !isActiveTaskStatus(task.status)
        || !task.assignee || typeof task.assignee !== 'object' || Array.isArray(task.assignee)
        || typeof task.assignee.appId !== 'string' || !task.assignee.appId
        || !Array.isArray(task.log)
        || !task.artifacts || typeof task.artifacts !== 'object' || Array.isArray(task.artifacts)
      ) {
        throw new SecretaryV2Error('secretary_state_corrupt', `corrupt active task on node ${id}`);
      }
      if (seenActiveRefs.has(task.ref)) {
        throw new SecretaryV2Error('secretary_state_corrupt', `duplicate active task ref ${task.ref}`);
      }
      seenActiveRefs.add(task.ref);
    }
  }

  for (const rawReq of s.recentRequests) {
    if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) {
      throw new SecretaryV2Error('secretary_state_corrupt', 'recentRequests entry must be an object');
    }
    const req = rawReq as Record<string, unknown>;
    if (typeof req.turnId !== 'string' || typeof req.requestId !== 'string') {
      throw new SecretaryV2Error('secretary_state_corrupt', 'corrupt recentRequests entry');
    }
    if (req.resultWeek !== undefined && !isValidArchiveWeek(req.resultWeek)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `corrupt recentRequests resultWeek ${String(req.resultWeek)}`);
    }
  }

  for (const rawOp of s.pendingArchiveOps) {
    if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
      throw new SecretaryV2Error('secretary_state_corrupt', 'pendingArchiveOps entry must be an object');
    }
    const op = rawOp as Record<string, unknown>;
    if (
      (op.kind !== 'close' && op.kind !== 'reopen')
      || typeof op.ref !== 'string' || !op.ref
      || typeof op.completionId !== 'string' || !op.completionId
      || !isValidArchiveWeek(op.week)
    ) {
      throw new SecretaryV2Error('secretary_state_corrupt', 'corrupt pendingArchiveOps entry');
    }
    if (op.kind === 'close') {
      const item = op.item as Record<string, unknown> | null | undefined;
      if (!item || typeof item !== 'object' || Array.isArray(item) || item.ref !== op.ref || item.completionId !== op.completionId) {
        throw new SecretaryV2Error('secretary_state_corrupt', `corrupt close pendingArchiveOps item for ${op.ref}`);
      }
    } else if (typeof op.reopenedAt !== 'string' || !op.reopenedAt) {
      throw new SecretaryV2Error('secretary_state_corrupt', `corrupt reopen pendingArchiveOps entry for ${op.ref}`);
    }
  }

  for (const rawPending of s.pendingNudges) {
    if (!rawPending || typeof rawPending !== 'object' || Array.isArray(rawPending)) {
      throw new SecretaryV2Error('secretary_state_corrupt', 'pendingNudges entry must be an object');
    }
    const pending = rawPending as Record<string, unknown>;
    const auth = pending.authSnapshot as Record<string, unknown> | null | undefined;
    if (
      !isSafeRecordKey(pending.requestKey)
      || (pending.state !== 'not_attempted' && pending.state !== 'sent_unknown' && pending.state !== 'confirmed')
      || !auth || typeof auth !== 'object' || Array.isArray(auth)
      || typeof auth.bindingRevision !== 'number' || !Number.isFinite(auth.bindingRevision)
    ) {
      throw new SecretaryV2Error('secretary_state_corrupt', 'corrupt pendingNudges entry');
    }
  }

  const nudgeOutcomes = s.nudgeOutcomes as Record<string, unknown>;
  for (const [key, rec] of Object.entries(nudgeOutcomes)) {
    if (!isSafeRecordKey(key) || !rec || typeof rec !== 'object' || Array.isArray(rec)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `corrupt nudgeOutcomes entry for ${key}`);
    }
  }

  return s as unknown as SecretaryStateFile;
}

export function createInitialState(input: {
  secretaryAppId: string;
  ownerUnionId: string;
  dmChatId: string;
  rootName?: string;
  now?: Date | number | string;
}): SecretaryStateFile {
  assertSafeRecordKey(input.dmChatId, 'dmChatId');
  const nowIso = formatBeijingIso(input.now ?? new Date());
  return {
    version: SECRETARY_V2_VERSION,
    secretaryAppId: input.secretaryAppId,
    ownerUnionId: input.ownerUnionId,
    rootId: input.dmChatId,
    recentRequests: [],
    pendingArchiveOps: [],
    pendingNudges: [],
    nudgeOutcomes: {},
    nudgeOutcomeWatermarkAt: null,
    nodes: {
      [input.dmChatId]: {
        id: input.dmChatId,
        kind: 'dm',
        chatId: input.dmChatId,
        parentId: null,
        name: input.rootName ?? '私聊主控',
        summary: '',
        archived: false,
        updatedAt: nowIso,
        tasks: [],
      },
    },
  };
}

function commitStateUnlocked(boardDir: string, state: SecretaryStateFile, faults?: FaultInjector): void {
  assertNotSymlink(boardDir, 'dir');
  const statePath = stateFilePath(boardDir);
  assertNotSymlink(statePath, 'file');
  validateStateInvariants(state);
  writeJsonAtomic(statePath, state, {
    mode: 0o600,
    fsyncParentDir: true,
    beforeRename: () => faults?.onPoint?.('before_state_rename'),
  });
  faults?.onPoint?.('after_state_rename');
}

function loadWeeklyArchiveUnlocked(
  boardDir: string,
  secretaryAppId: string,
  ownerUnionId: string,
  week: string,
): WeeklyArchiveFile {
  assertNotSymlink(boardDir, 'dir');
  assertNotSymlink(archiveDirPath(boardDir), 'dir');
  const filePath = weeklyArchivePath(boardDir, week);
  assertNotSymlink(filePath, 'file');
  const file = readJsonStrict<WeeklyArchiveFile>(filePath);
  if (file === null) {
    return { version: SECRETARY_V2_VERSION, secretaryAppId, ownerUnionId, week, items: [] };
  }
  if (
    !file || typeof file !== 'object' || Array.isArray(file)
    || file.version !== SECRETARY_V2_VERSION
    || file.secretaryAppId !== secretaryAppId
    || file.ownerUnionId !== ownerUnionId
    || file.week !== week
    || !Array.isArray(file.items)
  ) {
    throw new SecretaryV2Error('secretary_state_corrupt', `corrupt weekly archive ${week}`);
  }
  return file;
}

function applyArchiveOpToWeekly(weekly: WeeklyArchiveFile, op: PendingArchiveOp): void {
  if (op.kind === 'close') {
    const existing = weekly.items.find(i => i.ref === op.ref && i.completionId === op.completionId);
    if (existing) {
      // Idempotent if identical batch payload; reject conflicting replay.
      const existingNorm = canonicalJson({ ...existing, reopenedAt: undefined, reopenedBy: undefined });
      const opNorm = canonicalJson({ ...op.item, reopenedAt: undefined, reopenedBy: undefined });
      if (existingNorm !== opNorm) {
        throw new SecretaryV2Error(
          'secretary_archive_batch_conflict',
          `conflicting close batch for (${op.ref}, ${op.completionId})`,
        );
      }
      return;
    }
    weekly.items.push(op.item);
    return;
  }

  if (op.kind !== 'reopen') {
    throw new SecretaryV2Error(
      'secretary_state_corrupt',
      `unknown pendingArchiveOp kind: ${String((op as { kind?: unknown }).kind)}`,
    );
  }

  // kind === 'reopen'
  const target = weekly.items.find(i => i.ref === op.ref && i.completionId === op.completionId);
  if (!target) {
    throw new SecretaryV2Error(
      'secretary_archive_batch_not_found',
      `cannot reopen missing batch (${op.ref}, ${op.completionId}) in ${op.week}`,
    );
  }
  if (target.reopenedAt && target.reopenedAt !== op.reopenedAt) {
    throw new SecretaryV2Error(
      'secretary_archive_batch_conflict',
      `batch (${op.ref}, ${op.completionId}) already reopened at ${target.reopenedAt}`,
    );
  }
  // Never mutate original summary, task status, finishedAt, or frozen (chatId, topicId).
  target.reopenedAt = op.reopenedAt;
  target.reopenedBy = op.reopenedBy;
}

/**
 * Flush `state.pendingArchiveOps` idempotently into `archive/<YYYY-Www>.json`
 * (file + dir fsync) BEFORE clearing applied ops from `state.json`.
 */
function flushPendingArchiveOpsUnlocked(
  boardDir: string,
  state: SecretaryStateFile,
  faults?: FaultInjector,
): void {
  if (state.pendingArchiveOps.length === 0) return;
  assertNotSymlink(boardDir, 'dir');
  const archDir = archiveDirPath(boardDir);
  assertNotSymlink(archDir, 'dir');
  ensureDirPrivate(archDir);
  assertNotSymlink(archDir, 'dir');

  // Group ops by week while preserving order within each week.
  const opsByWeek = new Map<string, PendingArchiveOp[]>();
  for (const op of state.pendingArchiveOps) {
    const safeWeek = assertValidArchiveWeek(op.week);
    const list = opsByWeek.get(safeWeek) ?? [];
    list.push(op);
    opsByWeek.set(safeWeek, list);
  }

  for (const [week, ops] of opsByWeek.entries()) {
    const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, week);
    for (const op of ops) {
      applyArchiveOpToWeekly(weekly, op);
    }
    faults?.onPoint?.('before_archive_write');
    const weekPath = weeklyArchivePath(boardDir, week);
    assertNotSymlink(weekPath, 'file');
    writeJsonAtomic(weekPath, weekly, {
      mode: 0o600,
      fsyncParentDir: true,
    });
  }

  faults?.onPoint?.('after_archive_fsync_before_clear');

  // Clear flushed ops from state.json AFTER weekly archive files + dir are durable.
  state.pendingArchiveOps = [];
  commitStateUnlocked(boardDir, state, faults);

  // Rebuild derived index.json + board.md (independently rebuildable even if interrupted here).
  refreshProjectionsAfterCommit(boardDir, state, 'all');
}

/**
 * Reconcile any `confirmed` entries in `state.pendingNudges` into durable `state.nudgeOutcomes`
 * (and active task `log` ONLY when binding is ON at the authorized revision and active task `taskBatchId` matches).
 */
function reconcileConfirmedNudgesUnlocked(
  ctx: StoreContext,
  boardDir: string,
  state: SecretaryStateFile,
  nowIso: string,
): void {
  const confirmedList = state.pendingNudges.filter(p => p.state === 'confirmed' && isNonEmptyString(p.feishuMessageId));
  if (confirmedList.length === 0) return;

  const liveBinding = getBinding(ctx.dataDir, ctx.secretaryAppId);
  const bindingIsOn = !!liveBinding && liveBinding.status === 'on' && liveBinding.ownerUnionId === ctx.ownerUnionId;

  for (const pending of confirmedList) {
    assertSafeRecordKey(pending.requestKey, 'requestKey');
    const messageId = pending.feishuMessageId!.trim();
    // Only append active task log if binding is ON at the SAME revision the nudge was authorized
    // under AND the exact active taskBatchId still exists! Never resurrect closed tasks, never
    // pollute a reopened task's new taskBatchId, and never append active task log after
    // `/secretary off` or an off→on cycle (late receipt: factual outcome only).
    if (bindingIsOn && liveBinding.revision === pending.authSnapshot.bindingRevision) {
      const found = findActiveTaskInState(state, pending.ref);
      if (found && found.task.taskBatchId === pending.taskBatchId) {
        appendTaskLog(found.task, {
          at: nowIso,
          by: pending.by,
          text: `上级推进：${pending.bodySummary}`,
          feishuMessageId: messageId,
        });
        found.task.updatedAt = nowIso;
        found.node.updatedAt = nowIso;
      }
    }

    const outcome: NudgeOutcomeRecord = {
      requestKey: pending.requestKey,
      turnId: pending.turnId,
      createdAt: pending.createdAt,
      requestFingerprint: pending.requestFingerprint,
      ref: pending.ref,
      taskBatchId: pending.taskBatchId,
      targetChatId: pending.targetChatId,
      ...(pending.targetTopicId ? { targetTopicId: pending.targetTopicId } : {}),
      outcome: 'confirmed',
      feishuMessageId: messageId,
      settledAt: nowIso,
    };
    state.nudgeOutcomes[pending.requestKey] = outcome;
  }

  state.pendingNudges = state.pendingNudges.filter(p => !(p.state === 'confirmed' && isNonEmptyString(p.feishuMessageId)));
  commitStateUnlocked(boardDir, state, ctx.faults);
  refreshProjectionsAfterCommit(boardDir, state, 'board');
}

/** Independently rebuild `archive/index.json` and `board.md` from `state.json` + `archive/*.json`. */
export function rebuildDerivedProjectionsUnlocked(boardDir: string, state: SecretaryStateFile): ArchiveIndexFile {
  assertNotSymlink(boardDir, 'dir');
  const archDir = archiveDirPath(boardDir);
  assertNotSymlink(archDir, 'dir');
  const weeks: ArchiveIndexFile['weeks'] = {};
  if (existsSync(archDir)) {
    const files = readdirSync(archDir)
      .filter(f => ARCHIVE_WEEK_FILE_RE.test(f))
      .sort();
    for (const file of files) {
      const week = file.replace(/\.json$/, '');
      const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, week);
      const nodeIds = [...new Set(weekly.items.map(i => i.nodeId))].sort();
      const latestAt = weekly.items.reduce(
        (acc, item) => (item.archivedAt > acc ? item.archivedAt : acc),
        '',
      );
      weeks[week] = {
        count: weekly.items.length,
        updatedAt: latestAt || formatBeijingIso(),
        nodeIds,
      };
    }
  }
  const index: ArchiveIndexFile = {
    version: SECRETARY_V2_VERSION,
    secretaryAppId: state.secretaryAppId,
    ownerUnionId: state.ownerUnionId,
    weeks,
  };
  ensureDirPrivate(archDir);
  assertNotSymlink(archDir, 'dir');
  const idxPath = archiveIndexPath(boardDir);
  assertNotSymlink(idxPath, 'file');
  writeJsonAtomic(idxPath, index, { mode: 0o600, fsyncParentDir: true });
  rebuildBoardMarkdownUnlocked(boardDir, state);
  return index;
}

function rebuildBoardMarkdownUnlocked(boardDir: string, state: SecretaryStateFile): void {
  assertNotSymlink(boardDir, 'dir');
  const md = renderBoardMarkdown(state);
  const mdPath = boardMarkdownPath(boardDir);
  let canCompare = false;
  try {
    const st = lstatSync(mdPath);
    canCompare = !st.isSymbolicLink() && st.isFile();
  } catch {
    canCompare = false;
  }
  if (canCompare) {
    try {
      if (readFileSync(mdPath, 'utf8') === md) return;
    } catch { /* rewrite */ }
  }
  writeTextAtomic(mdPath, md, { mode: 0o600, fsyncParentDir: false });
}

/**
 * 权威 `state.json` 已提交后刷新派生投影（`board.md` / `archive/index.json`）。
 * 投影可随时从权威状态重建、下次提交也会自愈；这里失败只记日志、不抛出，
 * 否则调用方会把已经成功的权威写入当失败重放（例如再建一条重复任务）。
 */
function refreshProjectionsAfterCommit(boardDir: string, state: SecretaryStateFile, scope: 'board' | 'all'): void {
  try {
    if (scope === 'all') rebuildDerivedProjectionsUnlocked(boardDir, state);
    else rebuildBoardMarkdownUnlocked(boardDir, state);
  } catch (err) {
    logger.warn(`[secretary-v2] derived projection rebuild failed after state.json commit in ${boardDir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function findActiveTaskInState(
  state: SecretaryStateFile,
  ref: string,
): { node: SecretaryNode; task: SecretaryTask } | null {
  for (const node of Object.values(state.nodes)) {
    const task = node.tasks.find(t => t.ref === ref);
    if (task) return { node, task };
  }
  return null;
}

function loadAndRecoverStateUnlocked(
  ctx: StoreContext,
  boardDir: string,
  opts: { initIfMissing?: { dmChatId: string; rootName?: string; now?: Date | number | string } } = {},
): SecretaryStateFile {
  assertNotSymlink(boardDir, 'dir');
  const statePath = stateFilePath(boardDir);
  assertNotSymlink(statePath, 'file');
  const raw = readJsonStrict<unknown>(statePath);
  let state: SecretaryStateFile;
  if (raw === null) {
    if (!opts.initIfMissing) {
      throw new SecretaryV2Error('secretary_node_not_found', `state.json not initialized at ${boardDir}`);
    }
    state = createInitialState({
      secretaryAppId: ctx.secretaryAppId,
      ownerUnionId: ctx.ownerUnionId,
      dmChatId: opts.initIfMissing.dmChatId,
      rootName: opts.initIfMissing.rootName,
      now: opts.initIfMissing.now,
    });
    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'all');
    return state;
  }
  state = validateStateInvariants(raw);
  if (state.secretaryAppId !== ctx.secretaryAppId || state.ownerUnionId !== ctx.ownerUnionId) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'state.json keyspace mismatch');
  }
  if (state.pendingArchiveOps.length > 0) {
    flushPendingArchiveOpsUnlocked(boardDir, state, ctx.faults);
  }
  if (state.pendingNudges.some(p => p.state === 'confirmed' && isNonEmptyString(p.feishuMessageId))) {
    reconcileConfirmedNudgesUnlocked(ctx, boardDir, state, formatBeijingIso());
  }
  return state;
}

/** Public recovery/read entry: recovers pending archive ops & confirmed nudges under lock and returns state. */
export function loadSecretaryState(
  ctx: StoreContext,
  opts: { initIfMissing?: { dmChatId: string; rootName?: string; now?: Date | number | string } } = {},
): SecretaryStateFile {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  return withBoardLock(boardDir, () => loadAndRecoverStateUnlocked(ctx, boardDir, opts));
}

/** Independently rebuild `archive/index.json` and `board.md` under lock. */
export function rebuildSecretaryProjections(ctx: StoreContext): ArchiveIndexFile {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  return withBoardLock(boardDir, () => {
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    return rebuildDerivedProjectionsUnlocked(boardDir, state);
  });
}

/** Load all weekly archive items (recovering any pending archive ops first). */
export function loadArchivedItems(ctx: StoreContext, opts: { week?: string } = {}): ArchivedTaskItem[] {
  if (opts.week !== undefined) {
    assertValidArchiveWeek(opts.week);
  }
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  return withBoardLock(boardDir, () => {
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const archDir = archiveDirPath(boardDir);
    assertNotSymlink(archDir, 'dir');
    if (!existsSync(archDir)) return [];
    if (opts.week !== undefined) {
      const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, opts.week);
      return weekly.items;
    }
    const files = readdirSync(archDir)
      .filter(f => ARCHIVE_WEEK_FILE_RE.test(f))
      .sort()
      .reverse();
    const out: ArchivedTaskItem[] = [];
    for (const file of files) {
      const week = file.replace(/\.json$/, '');
      const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, week);
      out.push(...weekly.items);
    }
    return out;
  });
}

function generateUniqueTaskRef(boardDir: string, state: SecretaryStateFile): string {
  const used = new Set<string>();
  for (const n of Object.values(state.nodes)) {
    for (const t of n.tasks) used.add(t.ref);
  }
  const archDir = archiveDirPath(boardDir);
  assertNotSymlink(archDir, 'dir');
  if (existsSync(archDir)) {
    for (const file of readdirSync(archDir).filter(f => ARCHIVE_WEEK_FILE_RE.test(f))) {
      const week = file.replace(/\.json$/, '');
      const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, week);
      for (const item of weekly.items) used.add(item.ref);
    }
  }
  for (let i = 0; i < 64; i++) {
    const candidate = `t${randomBytes(2).toString('hex')}`;
    if (!used.has(candidate)) return candidate;
  }
  return `t${randomBytes(3).toString('hex')}`;
}

/** 任务写请求的操作指纹（只含决定写入内容的字段）。 */
function taskRequestFingerprint(op: 'task.new' | 'task.update', fields: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ op, ...fields }));
}

/** 同 (turnId, requestId) 已记录过不同的操作：报幂等冲突，绝不静默返回无关旧结果或丢弃本次写入。 */
function assertSameRequest(prev: { requestFingerprint?: string }, fingerprint: string, turnId: string, requestId: string): void {
  if (prev.requestFingerprint !== undefined && prev.requestFingerprint !== fingerprint) {
    throw new SecretaryV2Error(
      'secretary_idempotency_conflict',
      `request ${turnId}:${requestId} was already used for a different operation; use a new --request-id`,
    );
  }
}

function recordRecentRequest(
  state: SecretaryStateFile, turnId: string, requestId: string, nowIso: string, resultRef: string | undefined,
  requestFingerprint: string, closed?: { completionId: string; week: string },
): void {
  state.recentRequests.push({
    turnId, requestId, at: nowIso, ...(resultRef ? { resultRef } : {}),
    ...(closed ? { resultCompletionId: closed.completionId, resultWeek: closed.week } : {}),
    requestFingerprint,
  });
  if (state.recentRequests.length > MAX_RECENT_REQUESTS) {
    state.recentRequests.splice(0, state.recentRequests.length - MAX_RECENT_REQUESTS);
  }
}

export function ensureNodeInStore(
  ctx: StoreContext,
  input: {
    kind: NodeKind;
    chatId: string;
    topicId?: string;
    parentId?: string;
    originTopicId?: string;
    name: string;
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): SecretaryNode {
  assertSafeRecordKey(input.chatId, 'chatId');
  if (input.topicId !== undefined && input.topicId !== '') {
    assertSafeRecordKey(input.topicId, 'topicId');
  }
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    const binding = assertBindingActive(
      ctx.dataDir,
      ctx.secretaryAppId,
      ctx.ownerUnionId,
      input.expectedBindingRevision,
    );
    const state = loadAndRecoverStateUnlocked(ctx, boardDir, {
      initIfMissing: { dmChatId: binding.dmChatId, now: nowIso },
    });

    const id = nodeIdFor(input.chatId, input.kind === 'topic' ? input.topicId : undefined);
    assertSafeRecordKey(id, 'nodeId');
    const existing = getOwnRecord(state.nodes, id);
    if (existing) {
      let changed = false;
      if (input.name && existing.name !== input.name) {
        existing.name = input.name;
        changed = true;
      }
      if (existing.archived) {
        existing.archived = false;
        existing.archivedAt = undefined;
        changed = true;
      }
      if (changed) {
        existing.updatedAt = nowIso;
        commitStateUnlocked(boardDir, state, ctx.faults);
        refreshProjectionsAfterCommit(boardDir, state, 'board');
      }
      return existing;
    }

    if (input.kind === 'dm') {
      throw new SecretaryV2Error('secretary_state_corrupt', 'cannot create secondary dm node');
    }

    let parentId: string;
    let originTopicId = input.originTopicId;
    if (input.kind === 'topic') {
      if (!input.topicId) {
        throw new SecretaryV2Error('secretary_topic_provenance_unverified', 'topic node requires topicId');
      }
      // Physical parent group must exist (auto-create group under root if not registered yet).
      if (!getOwnRecord(state.nodes, input.chatId)) {
        state.nodes[input.chatId] = {
          id: input.chatId,
          kind: 'group',
          chatId: input.chatId,
          parentId: state.rootId,
          name: input.chatId,
          summary: '',
          archived: false,
          updatedAt: nowIso,
          tasks: [],
        };
      }
      parentId = input.chatId;
    } else {
      const requestedParent = input.parentId ?? state.rootId;
      const parentNode = getOwnRecord(state.nodes, requestedParent);
      if (!parentNode) {
        throw new SecretaryV2Error('secretary_node_not_found', `parent node ${requestedParent} not found`);
      }
      // Hoist group created inside a topic to that topic's parent group.
      if (parentNode.kind === 'topic') {
        if (!parentNode.parentId || !getOwnRecord(state.nodes, parentNode.parentId)) {
          throw new SecretaryV2Error('secretary_state_corrupt', `topic ${parentNode.id} has no parent group`);
        }
        parentId = parentNode.parentId;
        originTopicId = originTopicId ?? parentNode.topicId;
      } else {
        parentId = parentNode.id;
      }
    }

    const parentDepth = nodeDepth(state.nodes, parentId);
    if (parentDepth + 1 > MAX_TREE_DEPTH) {
      throw new SecretaryV2Error('secretary_tree_depth_exceeded', `cannot attach child under ${parentId}`);
    }

    const node: SecretaryNode = {
      id,
      kind: input.kind,
      chatId: input.chatId,
      ...(input.kind === 'topic' && input.topicId ? { topicId: input.topicId } : {}),
      parentId,
      ...(originTopicId ? { originTopicId } : {}),
      name: input.name,
      summary: '',
      archived: false,
      updatedAt: nowIso,
      tasks: [],
    };
    state.nodes[id] = node;
    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'board');
    return node;
  });
}

export function attachNodeParent(
  ctx: StoreContext,
  input: {
    targetNodeId: string;
    newParentId: string;
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): SecretaryNode {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const target = getOwnRecord(state.nodes, input.targetNodeId);
    const newParent = getOwnRecord(state.nodes, input.newParentId);
    if (!target) throw new SecretaryV2Error('secretary_node_not_found', `target node ${input.targetNodeId} not found`);
    if (!newParent) throw new SecretaryV2Error('secretary_node_not_found', `parent node ${input.newParentId} not found`);
    if (target.kind === 'dm') throw new SecretaryV2Error('secretary_out_of_scope', 'cannot reparent root DM');
    if (target.kind === 'topic') {
      throw new SecretaryV2Error('secretary_out_of_scope', 'topic node stays attached to its physical group');
    }
    if (newParent.kind === 'topic') {
      throw new SecretaryV2Error('secretary_topic_cannot_have_children', 'cannot attach group under topic');
    }
    if (isDescendantOrSelf(state.nodes, newParent.id, target.id)) {
      throw new SecretaryV2Error('secretary_tree_cycle', `reparenting ${target.id} under ${newParent.id} creates cycle`);
    }
    // Validate full subtree depth: depth(newParent) + 1 + maxSubtreeHeight(target) <= MAX_TREE_DEPTH
    const totalDepth = nodeDepth(state.nodes, newParent.id) + 1 + maxSubtreeHeight(state.nodes, target.id);
    if (totalDepth > MAX_TREE_DEPTH) {
      throw new SecretaryV2Error(
        'secretary_tree_depth_exceeded',
        `reparenting ${target.id} under ${newParent.id} exceeds max depth ${MAX_TREE_DEPTH} (got ${totalDepth})`,
      );
    }

    target.parentId = newParent.id;
    target.updatedAt = nowIso;
    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'board');
    return target;
  });
}

export function updateNodeSummaryInStore(
  ctx: StoreContext,
  input: {
    nodeId: string;
    summary: string;
    name?: string;
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): SecretaryNode {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const node = getOwnRecord(state.nodes, input.nodeId);
    if (!node) throw new SecretaryV2Error('secretary_node_not_found', `node ${input.nodeId} not found`);
    node.summary = input.summary.trim();
    if (input.name) node.name = input.name.trim();
    if (node.archived) {
      node.archived = false;
      node.archivedAt = undefined;
    }
    node.updatedAt = nowIso;
    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'board');
    return node;
  });
}

export function archiveNodeInStore(
  ctx: StoreContext,
  input: {
    nodeId: string;
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): SecretaryNode {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const node = getOwnRecord(state.nodes, input.nodeId);
    if (!node) throw new SecretaryV2Error('secretary_node_not_found', `node ${input.nodeId} not found`);
    if (node.kind === 'dm') throw new SecretaryV2Error('secretary_out_of_scope', 'cannot archive root DM');
    node.archived = true;
    node.archivedAt = nowIso;
    node.updatedAt = nowIso;
    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'board');
    return node;
  });
}

export function createTaskInStore(
  ctx: StoreContext,
  input: {
    nodeId: string;
    title: string;
    assignee: TaskAssignee;
    note?: string;
    artifacts?: Record<string, string | undefined>;
    by?: TaskLogBy;
    turnId?: string;
    requestId?: string;
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): { task: SecretaryTask; duplicate: boolean } {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const node = getOwnRecord(state.nodes, input.nodeId);
    if (!node) throw new SecretaryV2Error('secretary_node_not_found', `node ${input.nodeId} not found`);

    // Request-level idempotency by (turnId, requestId) — never guesses from body text.
    const fingerprint = taskRequestFingerprint('task.new', {
      nodeId: input.nodeId,
      title: input.title.trim(),
      assigneeAppId: input.assignee.appId.trim(),
      note: input.note?.trim() || undefined,
      artifacts: input.artifacts ?? undefined,
    });
    if (input.turnId && input.requestId) {
      const prev = state.recentRequests.find(r => r.turnId === input.turnId && r.requestId === input.requestId);
      if (prev) assertSameRequest(prev, fingerprint, input.turnId, input.requestId);
      if (prev?.resultRef) {
        const existing = findActiveTaskInState(state, prev.resultRef);
        if (existing) return { task: existing.task, duplicate: true };
        // 同一请求已经建过任务且之后已关单：重放绝不再建一条新任务。
        throw new SecretaryV2Error('secretary_task_not_found', `request already created ${prev.resultRef}, which is no longer active`);
      }
    }

    const ref = generateUniqueTaskRef(boardDir, state);
    const task: SecretaryTask = {
      ref,
      taskBatchId: newId('batch', 6),
      title: input.title.trim(),
      assignee: { appId: input.assignee.appId.trim(), name: input.assignee.name.trim() },
      status: 'doing',
      deliveryGeneration: 0,
      deliveredAt: null,
      autoCompleteAfter: null,
      lastOwnerObjectionAt: null,
      log: [],
      artifacts: sanitizeArtifacts(input.artifacts),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (input.note && input.note.trim()) {
      appendTaskLog(task, { at: nowIso, by: input.by ?? 'owner', text: input.note });
    }
    node.tasks.push(task);
    if (node.archived) {
      node.archived = false;
      node.archivedAt = undefined;
    }
    node.updatedAt = nowIso;
    if (input.turnId && input.requestId) {
      recordRecentRequest(state, input.turnId, input.requestId, nowIso, ref, fingerprint);
    }

    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'board');
    return { task, duplicate: false };
  });
}

export function updateTaskInStore(
  ctx: StoreContext,
  input: {
    ref: string;
    actorKind: 'owner' | 'executor_bot' | 'schedule';
    by: TaskLogBy;
    status?: TaskStatus;
    title?: string;
    note?: string;
    artifacts?: Record<string, string | undefined>;
    turnId?: string;
    requestId?: string;
    expectedBindingRevision?: number;
    /** 授权时看到的任务批次；锁内必须仍是同一批次（防关单重开后旧请求改到新批次）。 */
    expectedTaskBatchId?: string;
    now?: Date | number | string;
  },
): { task: SecretaryTask | ClosedTaskSnapshot; archivedItem?: ArchivedTaskItem; duplicate: boolean } {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowDate = input.now !== undefined ? new Date(input.now) : new Date();
  const nowIso = formatBeijingIso(nowDate);

  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);

    const fingerprint = taskRequestFingerprint('task.update', {
      ref: input.ref,
      actorKind: input.actorKind,
      status: input.status,
      title: input.title?.trim() || undefined,
      note: input.note?.trim() || undefined,
      artifacts: input.artifacts ?? undefined,
    });
    if (input.turnId && input.requestId) {
      const prev = state.recentRequests.find(r => r.turnId === input.turnId && r.requestId === input.requestId);
      if (prev) {
        assertSameRequest(prev, fingerprint, input.turnId, input.requestId);
        // 原关单结果优先于同 ref 的新活跃批次；重开后的 B2 不能冒充原请求关闭的 B1。
        if (prev.resultCompletionId && prev.resultWeek) {
          const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, prev.resultWeek);
          const item = weekly.items.find(i => i.ref === input.ref && i.completionId === prev.resultCompletionId);
          if (!item) {
            throw new SecretaryV2Error(
              'secretary_archive_batch_not_found',
              `archived close batch (${input.ref}, ${prev.resultCompletionId}) missing in ${prev.resultWeek}`,
            );
          }
          return { task: item.task, archivedItem: item, duplicate: true };
        }
        const cur = findActiveTaskInState(state, input.ref);
        if (cur) {
          if (input.expectedTaskBatchId !== undefined && cur.task.taskBatchId !== input.expectedTaskBatchId) {
            throw new SecretaryV2Error(
              'secretary_task_batch_changed',
              `task ${input.ref} was closed and reopened since authorization (batch ${input.expectedTaskBatchId} -> ${cur.task.taskBatchId}); late replay rejected`,
            );
          }
          return { task: cur.task, duplicate: true };
        }
      }
    }

    const found = findActiveTaskInState(state, input.ref);
    if (!found) {
      throw new SecretaryV2Error('secretary_task_not_found', `active task ${input.ref} not found`);
    }
    const { node, task } = found;
    // 锁内 compare-and-swap：同 (turnId, requestId) 的合法重放已在上面返回；走到这里的是新写入，
    // 若任务在授权后被关单重开（ref 不变、批次已换），这是跨批次的迟到请求，拒绝而不是改到新批次上。
    if (input.expectedTaskBatchId !== undefined && task.taskBatchId !== input.expectedTaskBatchId) {
      throw new SecretaryV2Error(
        'secretary_task_batch_changed',
        `task ${input.ref} was closed and reopened since authorization (batch ${input.expectedTaskBatchId} -> ${task.taskBatchId}); late request rejected`,
      );
    }

    // Validate status transitions against actor role & delivered timer lock.
    if (input.status !== undefined) {
      if (!isActiveTaskStatus(input.status) && !isTerminalTaskStatus(input.status)) {
        throw new SecretaryV2Error('secretary_invalid_status', `invalid status ${String(input.status)}`);
      }
      if (isTerminalTaskStatus(input.status) && input.actorKind !== 'owner') {
        throw new SecretaryV2Error(
          'secretary_terminal_owner_only',
          `${input.actorKind} cannot transition task to terminal status ${input.status}`,
        );
      }
      if (task.status === 'delivered' && input.actorKind !== 'owner') {
        // Executor bot & schedule CANNOT revoke delivered OR re-mark delivered to reset autoCompleteAfter.
        throw new SecretaryV2Error(
          'secretary_delivered_locked',
          `${input.actorKind} cannot change status or reset timer once task is delivered`,
        );
      }
    }

    if (input.title !== undefined && input.title.trim()) {
      task.title = input.title.trim();
    }
    if (input.artifacts) {
      task.artifacts = mergeArtifacts(task.artifacts, input.artifacts);
    }
    if (input.note && input.note.trim()) {
      appendTaskLog(task, { at: nowIso, by: input.by, text: input.note });
    }
    task.updatedAt = nowIso;
    node.updatedAt = nowIso;

    if (input.status !== undefined && isTerminalTaskStatus(input.status)) {
      const closed: ClosedTaskSnapshot = {
        ...task,
        status: input.status,
        finishedAt: nowIso,
      };
      const week = beijingIsoWeek(nowDate);
      const completionId = newId('cmp', 6);
      const archivedItem: ArchivedTaskItem = {
        ref: task.ref,
        completionId,
        taskBatchId: task.taskBatchId,
        nodeId: node.id,
        chatId: node.chatId,
        topicId: node.topicId ?? null,
        nodeName: node.name,
        parentId: node.parentId,
        archivedAt: nowIso,
        week,
        task: closed,
      };

      // Single authoritative commit: remove active task AND enqueue close op in state.json.
      node.tasks = node.tasks.filter(t => t.ref !== task.ref);
      state.pendingArchiveOps.push({
        opId: newId('op', 6),
        kind: 'close',
        ref: task.ref,
        completionId,
        week,
        item: archivedItem,
      });
      if (input.turnId && input.requestId) {
        recordRecentRequest(state, input.turnId, input.requestId, nowIso, task.ref, fingerprint, { completionId, week });
      }
      commitStateUnlocked(boardDir, state, ctx.faults);
      flushPendingArchiveOpsUnlocked(boardDir, state, ctx.faults);
      return { task: closed, archivedItem, duplicate: false };
    }

    // Active status transition
    if (input.status !== undefined && isActiveTaskStatus(input.status)) {
      const prevStatus: ActiveTaskStatus = task.status;
      if (input.status === 'delivered') {
        task.status = 'delivered';
        task.deliveryGeneration += 1;
        task.deliveredAt = nowIso;
        task.autoCompleteAfter = formatBeijingIso(nowDate.getTime() + AUTO_COMPLETE_DELAY_MS);
      } else {
        if (prevStatus === 'delivered' && input.actorKind === 'owner') {
          task.autoCompleteAfter = null;
          task.lastOwnerObjectionAt = nowIso;
        }
        task.status = input.status;
      }
      if (input.status === 'waiting_you') {
        // 新进入 waiting_you，或主人回复后（升级已消）再次标 waiting_you：重新挂起升级。
        if (prevStatus !== 'waiting_you' || !task.escalation) armEscalation(node, task, nowIso);
      } else {
        task.escalation = null;
      }
    } else if (input.actorKind === 'owner' && task.escalation) {
      // 主人当场处理了这条任务（只加备注/改标题也算）：停催。
      task.escalation = null;
    }

    if (input.turnId && input.requestId) {
      recordRecentRequest(state, input.turnId, input.requestId, nowIso, task.ref, fingerprint);
    }
    commitStateUnlocked(boardDir, state, ctx.faults);
    refreshProjectionsAfterCommit(boardDir, state, 'board');
    return { task, duplicate: false };
  });
}

/**
 * Owner-only reopen of a closed task batch `(ref, completionId)`.
 * Commits new active task (with fresh `taskBatchId`) AND `reopen` archive op
 * inside the SAME atomic `state.json` write.
 */
export function reopenTaskInStore(
  ctx: StoreContext,
  input: {
    ref: string;
    completionId: string;
    week: string;
    note?: string;
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): SecretaryTask {
  assertValidArchiveWeek(input.week);
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    if (findActiveTaskInState(state, input.ref)) {
      throw new SecretaryV2Error('secretary_task_already_active', `task ${input.ref} is already active`);
    }

    const weekly = loadWeeklyArchiveUnlocked(boardDir, state.secretaryAppId, state.ownerUnionId, input.week);
    const batch = weekly.items.find(i => i.ref === input.ref && i.completionId === input.completionId);
    if (!batch) {
      throw new SecretaryV2Error(
        'secretary_archive_batch_not_found',
        `archived batch (${input.ref}, ${input.completionId}) not found in ${input.week}`,
      );
    }
    if (batch.reopenedAt) {
      throw new SecretaryV2Error(
        'secretary_archive_batch_conflict',
        `archived batch (${input.ref}, ${input.completionId}) already reopened`,
      );
    }

    const targetNode = getOwnRecord(state.nodes, batch.nodeId);
    if (!targetNode) {
      throw new SecretaryV2Error('secretary_node_not_found', `original node ${batch.nodeId} missing`);
    }

    const reopenedTask: SecretaryTask = {
      ref: batch.ref,
      taskBatchId: newId('batch', 6),
      title: batch.task.title,
      assignee: { ...batch.task.assignee },
      status: 'doing',
      deliveryGeneration: batch.task.deliveryGeneration,
      deliveredAt: null,
      autoCompleteAfter: null,
      lastOwnerObjectionAt: nowIso,
      log: [
        ...batch.task.log.slice(-5),
        {
          at: nowIso,
          by: 'owner' as const,
          text: input.note?.trim() ? `重开任务：${trimLogText(input.note)}` : `重开已完成批次 ${batch.completionId}`,
        },
      ].slice(-MAX_TASK_LOG_ENTRIES),
      artifacts: { ...batch.task.artifacts },
      createdAt: batch.task.createdAt,
      updatedAt: nowIso,
    };

    targetNode.tasks.push(reopenedTask);
    if (targetNode.archived) {
      targetNode.archived = false;
      targetNode.archivedAt = undefined;
    }
    targetNode.updatedAt = nowIso;

    // Single authoritative commit: active task + pending reopen op in state.json!
    state.pendingArchiveOps.push({
      opId: newId('op', 6),
      kind: 'reopen',
      ref: batch.ref,
      completionId: batch.completionId,
      week: input.week,
      reopenedAt: nowIso,
      reopenedBy: 'owner',
    });

    commitStateUnlocked(boardDir, state, ctx.faults);
    flushPendingArchiveOpsUnlocked(boardDir, state, ctx.faults);
    return reopenedTask;
  });
}

/**
 * 24h auto-complete sweep + 14-day idle node archive sweep.
 * Re-verifies ALL 5 conditions inside the store lock for every candidate `delivered` task.
 */
export function runMaintenanceSweep(
  ctx: StoreContext,
  opts: { now?: Date | number | string } = {},
): { autoCompletedRefs: string[]; autoArchivedNodeIds: string[] } {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowDate = opts.now !== undefined ? new Date(opts.now) : new Date();
  const nowMs = nowDate.getTime();
  const nowIso = formatBeijingIso(nowDate);

  return withBoardLock(boardDir, () => {
    const binding = getBinding(ctx.dataDir, ctx.secretaryAppId);
    if (!binding || binding.status !== 'on' || binding.ownerUnionId !== ctx.ownerUnionId) {
      return { autoCompletedRefs: [], autoArchivedNodeIds: [] };
    }
    assertNotSymlink(stateFilePath(boardDir), 'file');
    if (!existsSync(stateFilePath(boardDir))) {
      return { autoCompletedRefs: [], autoArchivedNodeIds: [] };
    }
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const autoCompletedRefs: string[] = [];
    const autoArchivedNodeIds: string[] = [];
    const week = beijingIsoWeek(nowDate);

    for (const node of Object.values(state.nodes)) {
      const remaining: SecretaryTask[] = [];
      for (const task of node.tasks) {
        const dueMs = task.autoCompleteAfter ? Date.parse(task.autoCompleteAfter) : NaN;
        const deliveredMs = task.deliveredAt ? Date.parse(task.deliveredAt) : NaN;
        const objectionMs = task.lastOwnerObjectionAt ? Date.parse(task.lastOwnerObjectionAt) : NaN;

        const fiveConditionsMet =
          binding.status === 'on'
          && task.status === 'delivered'
          && Number.isFinite(dueMs)
          && nowMs >= dueMs
          && (!Number.isFinite(objectionMs) || (Number.isFinite(deliveredMs) && objectionMs < deliveredMs));

        if (!fiveConditionsMet) {
          remaining.push(task);
          continue;
        }

        appendTaskLog(task, {
          at: nowIso,
          by: 'auto',
          text: '已交付满 24 小时无异议，自动完成',
        });
        const closed: ClosedTaskSnapshot = {
          ...task,
          status: 'done',
          updatedAt: nowIso,
          finishedAt: nowIso,
        };
        const completionId = newId('cmp', 6);
        const archivedItem: ArchivedTaskItem = {
          ref: task.ref,
          completionId,
          taskBatchId: task.taskBatchId,
          nodeId: node.id,
          chatId: node.chatId,
          topicId: node.topicId ?? null,
          nodeName: node.name,
          parentId: node.parentId,
          archivedAt: nowIso,
          week,
          task: closed,
        };
        state.pendingArchiveOps.push({
          opId: newId('op', 6),
          kind: 'close',
          ref: task.ref,
          completionId,
          week,
          item: archivedItem,
        });
        autoCompletedRefs.push(task.ref);
        node.updatedAt = nowIso;
      }
      node.tasks = remaining;
    }

    // 14-day idle node archive (never archives root DM).
    for (const node of Object.values(state.nodes)) {
      if (node.kind === 'dm' || node.archived || node.tasks.length > 0) continue;
      const lastMs = Date.parse(node.updatedAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs >= IDLE_NODE_ARCHIVE_MS) {
        node.archived = true;
        node.archivedAt = nowIso;
        autoArchivedNodeIds.push(node.id);
      }
    }

    if (autoCompletedRefs.length > 0 || autoArchivedNodeIds.length > 0) {
      commitStateUnlocked(boardDir, state, ctx.faults);
      flushPendingArchiveOpsUnlocked(boardDir, state, ctx.faults);
      refreshProjectionsAfterCommit(boardDir, state, 'board');
    }

    return { autoCompletedRefs, autoArchivedNodeIds };
  });
}

// ─── Recoverable Nudge Protocol (SPEC r6 §2.4 + REVIEW.alex.r6.md) ──────────

export function buildNudgeRequestKey(turnId: string, requestId: string): string {
  return `${turnId}:${requestId}`;
}

export function buildNudgeFingerprint(input: {
  ref: string;
  targetChatId: string;
  targetTopicId?: string;
  mentionOpenIds: string[];
  bodyDigest: string;
}): string {
  return sha256Hex(canonicalJson({
    ref: input.ref,
    targetChatId: input.targetChatId,
    targetTopicId: input.targetTopicId ?? null,
    mentionOpenIds: [...new Set(input.mentionOpenIds)].sort(),
    bodyDigest: input.bodyDigest,
  }));
}

export function buildNudgeFeishuUuid(secretaryAppId: string, requestKey: string): string {
  // Deterministic 36-char UUID-shaped key (Feishu uuid max length 50).
  const hex = sha256Hex(`secv2-nudge:${secretaryAppId}:${requestKey}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export type ClaimNudgeResult =
  | { action: 'send'; intent: PendingNudge }
  | { action: 'already_confirmed'; feishuMessageId: string; outcome: NudgeOutcomeRecord }
  | { action: 'already_failed'; errorCode?: string; outcome: NudgeOutcomeRecord }
  | { action: 'delivery_unknown'; requestKey: string; uuid: string };

function nudgeTargetMatchesNode(node: SecretaryNode, targetChatId: string, targetTopicId?: string): boolean {
  return node.chatId === targetChatId && (node.topicId ?? undefined) === (targetTopicId ?? undefined);
}

/** 新版未越界 claim 的崩溃恢复宽限期；旧格式 sent_unknown 不适用，仍按结果不明处理。 */
const NUDGE_UNCROSSED_RECOVERY_MS = 10 * 60 * 1000;

/**
 * Step 1 of recoverable nudge: lock, check durable `nudgeOutcomes` + `pendingNudges`,
 * reject conflicting fingerprint, allow authorized takeover of `not_attempted`,
 * and atomically claim `sent_unknown` for strictly ONE caller crossing the wire.
 */
export function claimNudgeSend(
  ctx: StoreContext,
  input: {
    turnId: string;
    requestId: string;
    ref: string;
    targetChatId: string;
    targetTopicId?: string;
    mentionOpenIds: string[];
    bodyText: string;
    by: 'owner' | 'schedule';
    expectedBindingRevision: number;
    /** 授权时看到的任务批次；抢占时必须仍是同一批次、同一落点，否则拒绝（防关单后重开串批）。 */
    expectedTaskBatchId?: string;
    now?: Date | number | string;
  },
): ClaimNudgeResult {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowDate = input.now !== undefined ? new Date(input.now) : new Date();
  const nowMs = nowDate.getTime();
  const nowIso = formatBeijingIso(nowDate);
  const requestKey = buildNudgeRequestKey(input.turnId, input.requestId);
  const bodyDigest = sha256Hex(input.bodyText);
  const bodySummary = trimLogText(input.bodyText);
  const requestFingerprint = buildNudgeFingerprint({
    ref: input.ref,
    targetChatId: input.targetChatId,
    targetTopicId: input.targetTopicId,
    mentionOpenIds: input.mentionOpenIds,
    bodyDigest,
  });

  return withBoardLock(boardDir, () => {
    const binding = assertBindingActive(
      ctx.dataDir,
      ctx.secretaryAppId,
      ctx.ownerUnionId,
      input.expectedBindingRevision,
    );
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);

    // 1. Check durable outcome ledger first (never evicted by recentRequests).
    const existingOutcome = getOwnRecord(state.nudgeOutcomes, requestKey);
    if (existingOutcome) {
      if (existingOutcome.requestFingerprint !== requestFingerprint) {
        throw new SecretaryV2Error(
          'nudge_idempotency_conflict',
          `requestKey ${requestKey} already settled with different parameters`,
        );
      }
      if (existingOutcome.outcome === 'confirmed' && existingOutcome.feishuMessageId) {
        return { action: 'already_confirmed', feishuMessageId: existingOutcome.feishuMessageId, outcome: existingOutcome };
      }
      if (existingOutcome.outcome === 'failed') {
        return { action: 'already_failed', errorCode: existingOutcome.errorCode, outcome: existingOutcome };
      }
      return {
        action: 'delivery_unknown',
        requestKey,
        uuid: buildNudgeFeishuUuid(ctx.secretaryAppId, requestKey),
      };
    }

    // 2. Check in-flight pendingNudges.
    const existingPending = state.pendingNudges.find(p => p.requestKey === requestKey);
    if (existingPending) {
      if (existingPending.requestFingerprint !== requestFingerprint) {
        throw new SecretaryV2Error(
          'nudge_idempotency_conflict',
          `requestKey ${requestKey} in-flight with different parameters`,
        );
      }
      if (existingPending.state === 'sent_unknown') {
        const claimedMs = Date.parse(existingPending.claimedAt ?? '');
        const recoverableUncrossed = existingPending.crossedAt === undefined && !!existingPending.claimId
          && Number.isFinite(claimedMs) && nowMs - claimedMs >= NUDGE_UNCROSSED_RECOVERY_MS;
        // 并发/宽限期内、已 crossed、或无法证明未 crossed 的旧格式：一律不得再次过线。
        if (!recoverableUncrossed) return { action: 'delivery_unknown', requestKey, uuid: existingPending.uuid };
        // 新版未 crossed 的进程残留超过宽限期：确定没到飞书，落入下方同 key 接管。
      }
      if (existingPending.state === 'confirmed') {
        const messageId = typeof existingPending.feishuMessageId === 'string' ? existingPending.feishuMessageId.trim() : '';
        if (!messageId) {
          return { action: 'delivery_unknown', requestKey, uuid: existingPending.uuid };
        }
        existingPending.feishuMessageId = messageId;
        reconcileConfirmedNudgesUnlocked(ctx, boardDir, state, nowIso);
        const settled = getOwnRecord(state.nudgeOutcomes, requestKey);
        if (!settled) {
          throw new SecretaryV2Error('secretary_state_corrupt', `confirmed nudge ${requestKey} failed to reconcile`);
        }
        return { action: 'already_confirmed', feishuMessageId: messageId, outcome: settled };
      }
      // not_attempted，或新版超时未 crossed 的 sent_unknown：同 key 活体调用接管并轮换 claim 代次。
      const found = findActiveTaskInState(state, input.ref);
      if (!found || found.task.taskBatchId !== existingPending.taskBatchId
        || (input.expectedTaskBatchId !== undefined && found.task.taskBatchId !== input.expectedTaskBatchId)
        || !nudgeTargetMatchesNode(found.node, input.targetChatId, input.targetTopicId)) {
        throw new SecretaryV2Error('secretary_task_not_found', `active task batch for ${input.ref} no longer active`);
      }
      existingPending.authSnapshot = {
        secretaryAppId: ctx.secretaryAppId,
        ownerUnionId: ctx.ownerUnionId,
        bindingRevision: binding.revision,
        targetChatId: input.targetChatId,
        ...(input.targetTopicId ? { targetTopicId: input.targetTopicId } : {}),
      };
      existingPending.claimId = newId('nclm', 8);
      existingPending.claimedAt = nowIso;
      delete existingPending.crossedAt;
      existingPending.state = 'sent_unknown';
      commitStateUnlocked(boardDir, state, ctx.faults);
      ctx.faults?.onPoint?.('after_sent_unknown_before_confirm');
      return { action: 'send', intent: { ...existingPending } };
    }

    // 3. Watermark guard (null in v2 first release; future pruning hook).
    if (state.nudgeOutcomeWatermarkAt !== null && nowIso < state.nudgeOutcomeWatermarkAt) {
      throw new SecretaryV2Error('nudge_request_key_expired', `requestKey ${requestKey} predates watermark`);
    }

    // 4. Locate exact active task & bind its current taskBatchId.
    const found = findActiveTaskInState(state, input.ref);
    if (!found) {
      throw new SecretaryV2Error('secretary_task_not_found', `active task ${input.ref} not found`);
    }
    if ((input.expectedTaskBatchId !== undefined && found.task.taskBatchId !== input.expectedTaskBatchId)
      || !nudgeTargetMatchesNode(found.node, input.targetChatId, input.targetTopicId)) {
      throw new SecretaryV2Error('secretary_task_not_found', `task ${input.ref} changed batch or location since authorization`);
    }

    const authSnapshot: NudgeAuthSnapshot = {
      secretaryAppId: ctx.secretaryAppId,
      ownerUnionId: ctx.ownerUnionId,
      bindingRevision: binding.revision,
      targetChatId: input.targetChatId,
      ...(input.targetTopicId ? { targetTopicId: input.targetTopicId } : {}),
    };
    const intent: PendingNudge = {
      requestKey,
      turnId: input.turnId,
      requestId: input.requestId,
      uuid: buildNudgeFeishuUuid(ctx.secretaryAppId, requestKey),
      requestFingerprint,
      ref: found.task.ref,
      taskBatchId: found.task.taskBatchId,
      targetChatId: input.targetChatId,
      ...(input.targetTopicId ? { targetTopicId: input.targetTopicId } : {}),
      mentionOpenIds: [...new Set(input.mentionOpenIds)].sort(),
      bodyDigest,
      bodySummary,
      by: input.by,
      createdAt: nowIso,
      claimId: newId('nclm', 8),
      claimedAt: nowIso,
      state: 'not_attempted',
      authSnapshot,
    };

    // Persist `not_attempted`, then advance to `sent_unknown` before crossing wire.
    state.pendingNudges.push(intent);
    commitStateUnlocked(boardDir, state, ctx.faults);
    ctx.faults?.onPoint?.('after_not_attempted_before_sent_unknown');

    intent.state = 'sent_unknown';
    commitStateUnlocked(boardDir, state, ctx.faults);
    ctx.faults?.onPoint?.('after_sent_unknown_before_confirm');
    return { action: 'send', intent: { ...intent } };
  });
}

/**
 * 最终 beforeWrite 的所有异步检查之后、真正调飞书之前，锁内持久化发送边界。
 * 只有尚未 crossed 的同代 claim 可以推进；此后的崩溃/网络结果一律按 unknown，不再重发。
 */
export function markNudgeCrossed(
  ctx: StoreContext,
  input: {
    requestKey: string;
    claimId: string;
    expectedBindingRevision: number;
    expectedTaskBatchId: string;
    now?: Date | number | string;
  },
): string {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());
  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const pending = state.pendingNudges.find(p => p.requestKey === input.requestKey);
    if (!pending || pending.state !== 'sent_unknown' || pending.claimId !== input.claimId || pending.crossedAt !== undefined) {
      throw new SecretaryV2Error('secretary_turn_stale', `nudge claim ${input.requestKey} changed before crossing the wire`);
    }
    const found = findActiveTaskInState(state, pending.ref);
    if (!found || found.task.taskBatchId !== pending.taskBatchId || found.task.taskBatchId !== input.expectedTaskBatchId
      || !nudgeTargetMatchesNode(found.node, pending.targetChatId, pending.targetTopicId)) {
      throw new SecretaryV2Error('secretary_task_not_found', `nudge task batch or target changed before crossing the wire`);
    }
    pending.crossedAt = nowIso;
    commitStateUnlocked(boardDir, state, ctx.faults);
    return nowIso;
  });
}

/**
 * Record confirmed Feishu `messageId` receipt and reconcile into `nudgeOutcomes`
 * (plus active task `log` ONLY when binding is ON and `taskBatchId` matches).
 */
export function confirmNudgeSent(
  ctx: StoreContext,
  input: {
    requestKey: string;
    feishuMessageId: string;
    now?: Date | number | string;
  },
): NudgeOutcomeRecord {
  const feishuMessageId = typeof input.feishuMessageId === 'string' ? input.feishuMessageId.trim() : '';
  if (!feishuMessageId) {
    throw new SecretaryV2Error('secretary_state_corrupt', `feishuMessageId must be non-empty for ${input.requestKey}`);
  }
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const already = getOwnRecord(state.nudgeOutcomes, input.requestKey);
    if (already) return already;

    const pending = state.pendingNudges.find(p => p.requestKey === input.requestKey);
    if (!pending) {
      throw new SecretaryV2Error('secretary_task_not_found', `pending nudge ${input.requestKey} not found`);
    }

    // Step 1: persist `confirmed + feishuMessageId` durably BEFORE merging log (fault-injectable boundary B).
    pending.state = 'confirmed';
    pending.feishuMessageId = feishuMessageId;
    commitStateUnlocked(boardDir, state, ctx.faults);
    ctx.faults?.onPoint?.('after_confirmed_before_reconcile');

    // Step 2: reconcile factually into nudgeOutcomes (+ active task log iff binding ON at same revision & taskBatchId matches).
    reconcileConfirmedNudgesUnlocked(ctx, boardDir, state, nowIso);
    const settled = getOwnRecord(state.nudgeOutcomes, input.requestKey);
    if (!settled) {
      throw new SecretaryV2Error('secretary_state_corrupt', `confirmed nudge ${input.requestKey} missing after reconcile`);
    }
    return settled;
  });
}

/**
 * 撤销一次确定没有越过发送边界的领取（`sent_unknown` -> `not_attempted`）：
 * 出站前（`beforeWrite` 放行之前）就失败时消息确定没发，同一 request-id 重试必须还能接管发送。
 * 只认仍持有该代次且未 crossed 的 claim；旧回执不能撤销接管后的新代次。
 */
export function releaseNudgeClaim(
  ctx: StoreContext,
  input: { requestKey: string; claimId: string },
): void {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  withBoardLock(boardDir, () => {
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    if (getOwnRecord(state.nudgeOutcomes, input.requestKey)) return;
    const pending = state.pendingNudges.find(p => p.requestKey === input.requestKey);
    if (!pending || pending.state !== 'sent_unknown' || pending.claimId !== input.claimId || pending.crossedAt !== undefined) return;
    pending.state = 'not_attempted';
    commitStateUnlocked(boardDir, state, ctx.faults);
  });
}

/**
 * Record definitive pre-send / Feishu-rejected failure into durable `nudgeOutcomes`
 * (keeping `requestFingerprint` for future conflict rejection, writing NO task log).
 */
export function failNudgeSend(
  ctx: StoreContext,
  input: {
    requestKey: string;
    errorCode: string;
    /** 宿主领取时的代次；提供时不得结算接管后的另一代。 */
    claimId?: string;
    now?: Date | number | string;
  },
): NudgeOutcomeRecord {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());

  return withBoardLock(boardDir, () => {
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const already = getOwnRecord(state.nudgeOutcomes, input.requestKey);
    if (already) return already;

    const pending = state.pendingNudges.find(p => p.requestKey === input.requestKey);
    if (!pending) {
      throw new SecretaryV2Error('secretary_task_not_found', `pending nudge ${input.requestKey} not found`);
    }
    if (input.claimId !== undefined && pending.claimId !== input.claimId) {
      throw new SecretaryV2Error('secretary_turn_stale', `nudge claim ${input.requestKey} changed before failure settlement`);
    }

    assertSafeRecordKey(pending.requestKey, 'requestKey');
    const outcome: NudgeOutcomeRecord = {
      requestKey: pending.requestKey,
      turnId: pending.turnId,
      createdAt: pending.createdAt,
      requestFingerprint: pending.requestFingerprint,
      ref: pending.ref,
      taskBatchId: pending.taskBatchId,
      targetChatId: pending.targetChatId,
      ...(pending.targetTopicId ? { targetTopicId: pending.targetTopicId } : {}),
      outcome: 'failed',
      errorCode: input.errorCode,
      settledAt: nowIso,
    };
    state.nudgeOutcomes[pending.requestKey] = outcome;
    state.pendingNudges = state.pendingNudges.filter(p => p.requestKey !== input.requestKey);
    commitStateUnlocked(boardDir, state, ctx.faults);
    return outcome;
  });
}

/**
 * Rollback manifest combining BOTH `nudgeOutcomes` and `pendingNudges`
 * so operators see confirmed sends (with `feishuMessageId`) separately from `sent_unknown`.
 */
export function exportRollbackNudgeManifest(
  ctx: StoreContext,
  opts: { now?: Date | number | string } = {},
): RollbackNudgeManifest {
  const state = loadSecretaryState(ctx);
  const confirmed: RollbackNudgeManifest['confirmed'] = [];
  const sentUnknown: RollbackNudgeManifest['sentUnknown'] = [];
  const failed: RollbackNudgeManifest['failed'] = [];

  for (const out of Object.values(state.nudgeOutcomes)) {
    if (out.outcome === 'confirmed' && out.feishuMessageId) {
      confirmed.push({
        requestKey: out.requestKey,
        ref: out.ref,
        taskBatchId: out.taskBatchId,
        targetChatId: out.targetChatId,
        ...(out.targetTopicId ? { targetTopicId: out.targetTopicId } : {}),
        feishuMessageId: out.feishuMessageId,
        settledAt: out.settledAt,
      });
    } else if (out.outcome === 'failed') {
      failed.push({
        requestKey: out.requestKey,
        ref: out.ref,
        taskBatchId: out.taskBatchId,
        ...(out.errorCode ? { errorCode: out.errorCode } : {}),
        settledAt: out.settledAt,
      });
    } else if (out.outcome === 'sent_unknown') {
      sentUnknown.push({
        requestKey: out.requestKey,
        uuid: buildNudgeFeishuUuid(ctx.secretaryAppId, out.requestKey),
        ref: out.ref,
        taskBatchId: out.taskBatchId,
        targetChatId: out.targetChatId,
        ...(out.targetTopicId ? { targetTopicId: out.targetTopicId } : {}),
        createdAt: out.createdAt,
      });
    }
  }

  for (const pending of state.pendingNudges) {
    if (pending.state === 'sent_unknown') {
      sentUnknown.push({
        requestKey: pending.requestKey,
        uuid: pending.uuid,
        ref: pending.ref,
        taskBatchId: pending.taskBatchId,
        targetChatId: pending.targetChatId,
        ...(pending.targetTopicId ? { targetTopicId: pending.targetTopicId } : {}),
        createdAt: pending.createdAt,
      });
    } else if (pending.state === 'confirmed' && isNonEmptyString(pending.feishuMessageId)) {
      confirmed.push({
        requestKey: pending.requestKey,
        ref: pending.ref,
        taskBatchId: pending.taskBatchId,
        targetChatId: pending.targetChatId,
        ...(pending.targetTopicId ? { targetTopicId: pending.targetTopicId } : {}),
        feishuMessageId: pending.feishuMessageId.trim(),
        settledAt: pending.createdAt,
      });
    } else if (pending.state === 'confirmed') {
      sentUnknown.push({
        requestKey: pending.requestKey,
        uuid: pending.uuid,
        ref: pending.ref,
        taskBatchId: pending.taskBatchId,
        targetChatId: pending.targetChatId,
        ...(pending.targetTopicId ? { targetTopicId: pending.targetTopicId } : {}),
        createdAt: pending.createdAt,
      });
    }
  }

  return {
    secretaryAppId: state.secretaryAppId,
    ownerUnionId: state.ownerUnionId,
    generatedAt: formatBeijingIso(opts.now ?? new Date()),
    confirmed,
    sentUnknown,
    failed,
  };
}


// ─── waiting_you 升级：话题 → 群主时间线 → 根私聊 ───────────────────────────

const ESCALATION_NEXT: Record<EscalationLevel, EscalationLevel | null> = { topic: 'group', group: 'dm', dm: null };
/** sent_unknown 超过这个时长仍未结算（进程崩溃或结果不明）：按已发处理，不再重发。 */
const ESCALATION_UNKNOWN_SETTLE_MS = 10 * 60 * 1000;

function armEscalation(node: SecretaryNode, task: SecretaryTask, nowIso: string): void {
  const generation = (task.escalationGeneration ?? 0) + 1;
  task.escalationGeneration = generation;
  // 话题任务从话题起步；群主时间线任务从群起步；私聊任务已经在最上层，不升级。
  const start: EscalationLevel | null = node.kind === 'topic' ? 'topic' : node.kind === 'group' ? 'group' : null;
  task.escalation = start ? { generation, startedAt: nowIso, level: start, levelSince: nowIso, notifiedAt: { [start]: nowIso }, pending: null } : null;
}

export function buildEscalationFeishuUuid(secretaryAppId: string, taskBatchId: string, generation: number, level: EscalationLevel): string {
  const hex = sha256Hex(`secv2-escalate:${secretaryAppId}:${taskBatchId}:${generation}:${level}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface EscalationThresholds {
  /** 话题层 @ 后多久没回复升到群主时间线。 */
  toGroupMs: number;
  /** 群层 @ 后多久没回复升到根私聊。 */
  toDmMs: number;
}

export interface EscalationIntent {
  ref: string;
  taskBatchId: string;
  generation: number;
  level: EscalationLevel;
  /** 本次领取的独立 ID；越界、撤销、跳过、送达结算都必须与 pending.claimId 一致。 */
  claimId: string;
  uuid: string;
  nodeId: string;
  chatId: string;
  topicId?: string;
  nodeName: string;
  groupName?: string;
  title: string;
  reason?: string;
  waitingSince: string;
}

/**
 * 锁内挑出到点的升级并落盘 pending（之后才出站）。同一任务同一代次同一层只会被领走一次；
 * 超时仍未结算的 pending 按已发处理（失败关闭，绝不重发）。
 */
export function claimDueEscalations(
  ctx: StoreContext,
  input: { thresholds: EscalationThresholds; now?: Date | number | string },
): EscalationIntent[] {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowDate = input.now !== undefined ? new Date(input.now) : new Date();
  const nowMs = nowDate.getTime();
  const nowIso = formatBeijingIso(nowDate);

  return withBoardLock(boardDir, () => {
    const binding = getBinding(ctx.dataDir, ctx.secretaryAppId);
    if (!binding || binding.status !== 'on' || binding.ownerUnionId !== ctx.ownerUnionId) return [];
    assertNotSymlink(stateFilePath(boardDir), 'file');
    if (!existsSync(stateFilePath(boardDir))) return [];
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const intents: EscalationIntent[] = [];
    let changed = false;

    for (const node of Object.values(state.nodes)) {
      for (const task of node.tasks) {
        const esc = task.escalation;
        if (!esc || task.status !== 'waiting_you') continue;
        if (esc.pending) {
          const p = esc.pending;
          const sinceMs = Date.parse(p.crossedAt ?? p.claimedAt);
          if (Number.isFinite(sinceMs) && nowMs - sinceMs < ESCALATION_UNKNOWN_SETTLE_MS) continue;
          if (!p.crossedAt) {
            // 只领取、从未越过发送边界（例如领取后进程退出）：确定没发，撤销领取，本轮重新领取发送。
            esc.pending = null;
            changed = true;
          } else {
            appendTaskLog(task, { at: nowIso, by: 'auto', text: `升级到${levelLabel(p.level)}的消息结果不明（未确认送达），不重发，继续计时` });
            // 计时从那次尝试算起；已通知层不变，所以那一层的普通聊天不会消警。
            esc.level = p.level;
            esc.levelSince = p.crossedAt;
            esc.pending = null;
            changed = true;
          }
        }
        const next = getOwnRecord(ESCALATION_NEXT, esc.level) ?? null;
        if (!next) continue;
        const sinceMs = Date.parse(esc.levelSince);
        const wait = next === 'group' ? input.thresholds.toGroupMs : input.thresholds.toDmMs;
        if (!Number.isFinite(sinceMs) || nowMs - sinceMs < wait) continue;
        const uuid = buildEscalationFeishuUuid(ctx.secretaryAppId, task.taskBatchId, esc.generation, next);
        const claimId = newId('clm', 8);
        esc.pending = { level: next, claimId, uuid, claimedAt: nowIso };
        changed = true;
        const parent = node.parentId ? getOwnRecord(state.nodes, node.parentId) : undefined;
        const reason = [...task.log].reverse().find(l => l.by !== 'auto')?.text;
        intents.push({
          ref: task.ref,
          taskBatchId: task.taskBatchId,
          generation: esc.generation,
          level: next,
          claimId,
          uuid,
          nodeId: node.id,
          chatId: node.chatId,
          ...(node.topicId ? { topicId: node.topicId } : {}),
          nodeName: node.name,
          ...(node.kind === 'topic' && parent?.kind === 'group' && parent.chatId === node.chatId ? { groupName: parent.name } : {}),
          title: task.title,
          ...(reason ? { reason } : {}),
          waitingSince: esc.startedAt,
        });
      }
    }

    if (changed) commitStateUnlocked(boardDir, state, ctx.faults);
    return intents;
  });
}

function levelLabel(level: EscalationLevel): string {
  return level === 'topic' ? '话题' : level === 'group' ? '群主时间线' : '私聊';
}

/**
 * 发前复验全部通过、即将调用飞书前，在看板锁内把 pending 标为已越过发送边界并落盘。
 * 任务已消警、改状态、换批次或换代次时抛错，调用方按确定没发处理。
 */
export function markEscalationCrossed(
  ctx: StoreContext,
  input: { ref: string; taskBatchId: string; generation: number; level: EscalationLevel; claimId: string; expectedBindingRevision?: number; now?: Date | number | string },
): string {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());
  return withBoardLock(boardDir, () => {
    assertBindingActive(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId, input.expectedBindingRevision);
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const found = findActiveTaskInState(state, input.ref);
    const esc = found?.task.escalation;
    if (!found || found.task.status !== 'waiting_you' || found.task.taskBatchId !== input.taskBatchId || !esc
      || esc.generation !== input.generation || esc.pending?.level !== input.level
      || esc.pending.claimId !== input.claimId || esc.pending.crossedAt) {
      throw new SecretaryV2Error('secretary_task_not_found', 'escalation changed before send');
    }
    esc.pending.crossedAt = nowIso;
    commitStateUnlocked(boardDir, state, ctx.faults);
    return nowIso;
  });
}

/**
 * 出站后结算：只认同一批次、同一代次、同一层的 pending；其余（已消警、已改状态、已重开）一律丢弃。
 * - sent：确认送达，计时层与已通知层都前进；
 * - skipped：发前实时复验发现这一层发不了（秘书或主人已不在群）：计时层前进、已通知层不变；
 * - cancelled：发前因暂停/绑定版本变化被拦：撤销领取，不消耗这一层，恢复后照常发送。
 * 结果不明（飞书报错或超时，含「消息正在发送」这类码）不在这里结算，由领取侧 10 分钟后按结果不明推进。
 */
export function settleEscalation(
  ctx: StoreContext,
  input: {
    ref: string;
    taskBatchId: string;
    generation: number;
    level: EscalationLevel;
    claimId: string;
    outcome: 'sent' | 'skipped' | 'cancelled';
    feishuMessageId?: string;
    reason?: string;
    /** 领取时的绑定版本；跳过结算在锁内复验，暂停或版本变化时降级为撤销领取。 */
    expectedBindingRevision?: number;
    now?: Date | number | string;
  },
): 'sent' | 'skipped' | 'cancelled' | null {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());
  return withBoardLock(boardDir, () => {
    assertNotSymlink(stateFilePath(boardDir), 'file');
    if (!existsSync(stateFilePath(boardDir))) return null;
    let outcome = input.outcome;
    if (outcome === 'skipped') {
      const live = getBinding(ctx.dataDir, ctx.secretaryAppId);
      if (!live || live.status !== 'on' || live.ownerUnionId !== ctx.ownerUnionId
        || (input.expectedBindingRevision !== undefined && live.revision !== input.expectedBindingRevision)) {
        outcome = 'cancelled';
      }
    }
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const found = findActiveTaskInState(state, input.ref);
    const esc = found?.task.escalation;
    if (!found || !esc || found.task.taskBatchId !== input.taskBatchId || esc.generation !== input.generation
      || esc.pending?.level !== input.level || esc.pending.claimId !== input.claimId) {
      return null;
    }
    // 撤销和跳过只准改自己尚未越界的领取；已越界的只能由送达结算或领取侧按结果不明处理。
    if (outcome !== 'sent' && esc.pending.crossedAt) return null;
    if (outcome === 'sent') {
      // 送达时间取落盘的越过边界时刻：在这之后创建的主人消息才算对这条提醒的回复。
      const sentAt = esc.pending!.crossedAt ?? nowIso;
      const replyAt = esc.pending!.ownerReplyAt;
      esc.level = input.level;
      esc.notifiedAt = { ...esc.notifiedAt, [input.level]: sentAt };
      esc.levelSince = sentAt;
      appendTaskLog(found.task, {
        at: nowIso,
        by: 'auto',
        text: `主人未回复，已升级到${levelLabel(input.level)} @ 主人`,
        ...(input.feishuMessageId ? { feishuMessageId: input.feishuMessageId } : {}),
      });
      if (replyAt && Date.parse(replyAt) >= Date.parse(sentAt)) {
        // 回执结算前主人已在这一层回复：送达确认后一并消警。
        found.task.escalation = null;
        appendTaskLog(found.task, { at: nowIso, by: 'auto', text: '主人已回复，停止升级' });
        commitStateUnlocked(boardDir, state, ctx.faults);
        return outcome;
      }
    } else if (outcome === 'skipped') {
      esc.level = input.level;
      esc.levelSince = nowIso;
      appendTaskLog(found.task, { at: nowIso, by: 'auto', text: `${levelLabel(input.level)}发不了（${input.reason ?? 'unknown'}），跳过这一层` });
    }
    esc.pending = null;
    commitStateUnlocked(boardDir, state, ctx.faults);
    return outcome;
  });
}

/**
 * 主人本人发言即消警：
 * - 话题里发言：消该话题上的任务；
 * - 群主时间线发言：消群主时间线上的任务，以及本群话题里已在群里送达过 @ 的任务；
 * - 根私聊发言：只消已在私聊送达过 @ 的任务（私聊里聊别的活不影响还在话题/群层的升级）。
 */
export function clearEscalationsForOwnerActivity(
  ctx: StoreContext,
  input: { chatId: string; topicId?: string; isDm: boolean; messageAtMs?: number; now?: Date | number | string },
): string[] {
  const boardDir = boardDirFor(ctx.dataDir, ctx.secretaryAppId, ctx.ownerUnionId);
  const nowIso = formatBeijingIso(input.now ?? new Date());
  // 只认确认送达过 @ 的那一层：领取中、跳过或结果不明的提醒，不会被那一层的普通聊天消掉。
  // 消息创建时间缺失或无效时不自动消警；有效时必须不早于那一层的送达时间（补投的旧消息不算回复）。
  const msgAt = input.messageAtMs;
  const after = (iso: string | undefined): boolean => {
    if (msgAt === undefined || !Number.isFinite(msgAt) || msgAt <= 0 || !iso) return false;
    const t = Date.parse(iso);
    return Number.isFinite(t) && msgAt >= t;
  };
  const hits = (node: SecretaryNode, esc: TaskEscalation): boolean => {
    const notified = esc.notifiedAt ?? {};
    if (input.isDm) return after(notified.dm);
    if (node.chatId !== input.chatId) return false;
    // 任务本身所在的话题或群主时间线：起点层的 @ 从 startedAt 起算。
    if (input.topicId) return node.kind === 'topic' && node.topicId === input.topicId && after(esc.startedAt);
    if (node.kind === 'group') return after(esc.startedAt);
    return after(notified.group);
  };
  // 已越过发送边界、回执还没结算的那一层：主人在该层的回复先记下，确认送达后一并消警。
  const inFlightHit = (node: SecretaryNode, esc: TaskEscalation): boolean => {
    const p = esc.pending;
    if (!p?.crossedAt || !after(p.crossedAt)) return false;
    if (p.level === 'dm') return input.isDm;
    return !input.isDm && !input.topicId && node.chatId === input.chatId;
  };
  const peek = (): boolean => {
    const statePath = stateFilePath(boardDir);
    assertNotSymlink(boardDir, 'dir');
    assertNotSymlink(statePath, 'file');
    let raw: unknown;
    try {
      raw = readJsonStrict<unknown>(statePath);
    } catch {
      // Snapshot read may race with rewrite or hit corrupt JSON: fall through to authoritative locked path.
      return true;
    }
    if (raw === null) return false;
    let state: SecretaryStateFile;
    try {
      state = validateStateInvariants(raw);
    } catch {
      return true;
    }
    if (state.secretaryAppId !== ctx.secretaryAppId || state.ownerUnionId !== ctx.ownerUnionId) {
      return true;
    }
    return Object.values(state.nodes).some(n =>
      n.tasks.some(t => t.escalation && (hits(n, t.escalation) || inFlightHit(n, t.escalation))),
    );
  };
  // 绝大多数入站没有待升级任务：先无锁只读判断，避免每条消息都拿锁写盘。
  if (!peek()) return [];
  return withBoardLock(boardDir, () => {
    const state = loadAndRecoverStateUnlocked(ctx, boardDir);
    const cleared: string[] = [];
    let changed = false;
    for (const node of Object.values(state.nodes)) {
      for (const task of node.tasks) {
        const esc = task.escalation;
        if (!esc) continue;
        if (hits(node, esc)) {
          task.escalation = null;
          appendTaskLog(task, { at: nowIso, by: 'auto', text: '主人已回复，停止升级' });
          cleared.push(task.ref);
          changed = true;
        } else if (inFlightHit(node, esc) && esc.pending && msgAt !== undefined) {
          const at = formatBeijingIso(msgAt);
          if (!esc.pending.ownerReplyAt || Date.parse(esc.pending.ownerReplyAt) < msgAt) {
            esc.pending.ownerReplyAt = at;
            changed = true;
          }
        }
      }
    }
    if (changed) commitStateUnlocked(boardDir, state, ctx.faults);
    return cleared;
  });
}
