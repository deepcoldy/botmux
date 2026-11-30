/**
 * Secretary v2 one-shot migration tool from legacy s40 SQLite + v1 board JSON
 * (SPEC r6 §3 + REVIEW.alex.r4/r5/r6 + pre-review fixes).
 *
 * Scope: ONLY the former personal-secretary SQLite stores and v1 board projections listed
 * below. The upstream group secretary (`/secretary on` in a group) files —
 * `group-secretary.json`, `group-secretary-ledger-<appId>.json`,
 * `group-secretary-watches-<appId>.json` — are intentionally NOT migrated: that feature is
 * replaced without data migration (see docs/secretary.md). Those files are left on disk
 * untouched and are never read by v2.
 *
 * Guarantees:
 * - Reads legacy `secretary-bindings.sqlite`, `group-secretary-tasks.sqlite`
 *   (`tasks` + `group_tasks` partitions), and per-owner v1 `secretary-board/<ownerUnionId>/`
 *   projections read-only (strictly isolated by `ownerUnionId`, never mixed across owners).
 * - NEVER guesses ownership: quarantines multi-owner conflicts per botAppId,
 *   missing/inconsistent unionId or dmChatId, and unowned legacy group-secretary tasks.
 * - Strict `autoCompleteAfter` parsing: preserves valid legacy deadlines; invalid/corrupt
 *   values NEVER fall back to `updatedAt` (set to `null` + recorded in quarantine/warnings).
 * - Safe rerun protection: writes `migration-manifest.json` with `legacySnapshotFingerprint`.
 *   If `secretary-v2/` already exists:
 *     * exact same snapshot fingerprint -> idempotent no-op (`skippedExisting: true`),
 *       preserving 100% of live v2 state untouched;
 *     * different snapshot or missing manifest -> throws `secretary_migration_target_exists`,
 *       NEVER overwrites or moves live v2 state aside.
 * - Assigns stable deterministic `taskBatchId` to every migrated active task.
 * - Topic nodes MUST have a verified physical parent group `chatId` (missing -> quarantine).
 * - NEVER deletes raw legacy data.
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncNow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import { boardDirFor, secretaryV2RootDir } from './bindings.js';
import {
  beijingIsoWeek,
  canonicalJson,
  ensureDirPrivate,
  formatBeijingIso,
  nodeIdFor,
  readJsonStrict,
  sha256Hex,
  writeJsonAtomic,
} from './fs-atomic.js';
import {
  archiveDirPath,
  createInitialState,
  rebuildDerivedProjectionsUnlocked,
  stateFilePath,
  validateStateInvariants,
  weeklyArchivePath,
} from './store.js';
import {
  SECRETARY_V2_VERSION,
  SecretaryV2Error,
  type ArchivedTaskItem,
  type BindingsFile,
  type ClosedTaskSnapshot,
  type SecretaryBinding,
  type SecretaryStateFile,
  type SecretaryTask,
  type TaskArtifacts,
  type TaskLogEntry,
  type WeeklyArchiveFile,
} from './types.js';

export type QuarantineSource = 'bindings' | 'tasks' | 'group_tasks' | 'v1_board';

export interface QuarantineEntry {
  reason:
    | 'multi_owner_bot_conflict'
    | 'missing_or_inconsistent_union_id'
    | 'missing_dm_chat_id'
    | 'unowned_legacy_group_task'
    | 'missing_topic_parent_chat'
    | 'invalid_auto_complete_after'
    | 'corrupt_legacy_record';
  source: QuarantineSource;
  id: string;
  detail: string;
  raw?: unknown;
}

export interface BoardFieldReconciliation {
  secretaryAppId: string;
  ownerUnionId: string;
  dmChatId: string;
  activeTasks: number;
  archivedTasks: number;
  nodesCount: number;
  importedChatSummaries: number;
  importedTopicSummaries: number;
  importedTitles: number;
  importedLogs: number;
  importedArtifacts: number;
  preservedDeliveredAt: number;
  preservedAutoCompleteCount: number;
  invalidAutoCompleteAfterCount: number;
}

export interface MigrationManifestFile {
  version: 1;
  legacySnapshotFingerprint: string;
  publishedAt: string;
  boards: BoardFieldReconciliation[];
  quarantinedCount: number;
  quarantineBySource: Record<QuarantineSource, number>;
  quarantineByReason: Record<string, number>;
  quarantine: QuarantineEntry[];
}

export interface MigrationDryRunSummary {
  dryRun: boolean;
  skippedExisting: boolean;
  legacySnapshotFingerprint: string;
  legacyCounts: {
    bindingsRows: number;
    tasksPartitionRows: number;
    groupTasksPartitionRows: number;
    dedupedTasks: number;
    discardedNotifications: number;
  };
  migrated: {
    bindingsCount: number;
    boards: BoardFieldReconciliation[];
  };
  quarantinedCount: number;
  quarantineBySource: Record<QuarantineSource, number>;
  quarantineByReason: Record<string, number>;
  quarantine: QuarantineEntry[];
  publishedDir?: string;
}

export interface MigrateOptions {
  dataDir: string;
  dryRun: boolean;
  /** Optional resolver for legacy ownerOpenId -> ownerUnionId when not present in legacy bindings. */
  resolveUnionId?: (secretaryAppId: string, ownerOpenId: string) => string | null;
  now?: Date | number | string;
  /** 正式发布时必填（CLI 强制）：本次实际读到、将要发布的快照指纹必须等于运维核对过的干跑指纹，否则不发布。 */
  expectedFingerprint?: string;
  /** 正式发布时拒绝发布零绑定的空总账。 */
  requireNonEmpty?: boolean;
}

interface LegacyBindingPayload {
  bindingId?: string;
  tenantKey?: string;
  botAppId?: string;
  ownerOpenId?: string;
  ownerUnionId?: string;
  dmChatId?: string;
  status?: string;
  revision?: number;
  createdAt?: string | number;
  updatedAt?: string | number;
}

interface LegacyTaskPayload {
  id?: string;
  shortRef?: string;
  scope?: 'topic' | 'group';
  chatId?: string;
  ownerChatId?: string;
  topicId?: string;
  rootMessageId?: string;
  title?: string;
  boardTitle?: string;
  summary?: string;
  state?: string;
  status?: string;
  executor?: { botAppId?: string; appId?: string; name?: string };
  executorAppId?: string;
  executorName?: string;
  executors?: Array<{ appId?: string; botAppId?: string; name?: string }>;
  deliveredAt?: string | number;
  autoCompleteAfter?: string | number | null;
  finishedAt?: string | number;
  acceptedAt?: string | number;
  createdAt?: string | number;
  updatedAt?: string | number;
  latestBoardNote?: string | { text?: string; at?: string | number; seq?: number };
  boardHistory?: Array<{ at?: string | number; state?: string; text?: string; kind?: string }>;
  artifacts?: Record<string, string>;
  personal?: {
    bindingId?: string;
    ownerOpenId?: string;
    ownerUnionId?: string;
    botAppId?: string;
  };
  origin?: string;
}

interface OwnerV1BoardIndex {
  chats: Map<string, { chatName?: string; summary?: string; originChatId?: string }>;
  topics: Map<string, { title?: string; summary?: string }>;
}

function toIsoOrFallback(val: string | number | undefined | null, fallback: string): string {
  if (val === undefined || val === null || val === '') return fallback;
  try {
    return formatBeijingIso(val);
  } catch {
    return fallback;
  }
}

/**
 * Strict s40 `autoCompleteAfter` parser — s40 ONLY consumes numeric epoch milliseconds.
 * Any string (including `"2026-02-30"` rollover dates, plain dates `"2026-11-26"`,
 * or arbitrary strings) and any non-integer / out-of-range number is treated as `invalid`
 * (never falls back to `updatedAt`, never enables auto-close).
 */
function parseStrictAutoCompleteAfter(
  val: unknown,
): { status: 'absent' } | { status: 'valid'; iso: string } | { status: 'invalid' } {
  if (val === undefined || val === null) {
    return { status: 'absent' };
  }
  if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 1_000_000_000_000 && val <= 9_999_999_999_999) {
    try {
      return { status: 'valid', iso: formatBeijingIso(val) };
    } catch {
      return { status: 'invalid' };
    }
  }
  return { status: 'invalid' };
}

function mapLegacyStatus(status: string | undefined): {
  kind: 'active' | 'terminal';
  status: 'doing' | 'waiting_you' | 'delivered' | 'done' | 'failed' | 'cancelled';
} {
  switch (status) {
    case 'waiting_human':
    case 'waiting_you':
      return { kind: 'active', status: 'waiting_you' };
    case 'delivered':
      return { kind: 'active', status: 'delivered' };
    case 'completed':
    case 'done':
      return { kind: 'terminal', status: 'done' };
    case 'failed':
      return { kind: 'terminal', status: 'failed' };
    case 'cancelled':
      return { kind: 'terminal', status: 'cancelled' };
    default:
      return { kind: 'active', status: 'doing' };
  }
}

function deterministicRef(taskId: string, used: Set<string>): string {
  const hex = sha256Hex(`ref:${taskId}`);
  for (let len = 4; len <= 8; len++) {
    const candidate = `t${hex.slice(0, len)}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `t${hex.slice(0, 10)}`;
  used.add(fallback);
  return fallback;
}

function deterministicBatchId(taskId: string): string {
  return `batch_${sha256Hex(`batch:${taskId}`).slice(0, 12)}`;
}

function deterministicCompletionId(taskId: string): string {
  return `cmp_${sha256Hex(`cmp:${taskId}`).slice(0, 12)}`;
}

function readLegacySqliteRows(dbPath: string, table: string): Array<{ id: string; payload: string }> {
  if (!existsSync(dbPath)) return [];
  const db = openDatabaseSyncNow(dbPath, { readOnly: true }) as DatabaseSyncLike | null;
  if (!db) return [];
  try {
    const exists = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
      .get(table) as { name?: string } | undefined;
    if (!exists?.name) return [];
    const idCol = table === 'secretary_bindings' ? 'identity_key' : 'id';
    const rows = db.prepare(`SELECT ${idCol} AS id, payload FROM ${table} ORDER BY ${idCol}`).all() as Array<{
      id: string;
      payload: string;
    }>;
    return rows;
  } finally {
    db.close();
  }
}

function countLegacyNotificationRows(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = openDatabaseSyncNow(dbPath, { readOnly: true }) as DatabaseSyncLike | null;
  if (!db) return 0;
  try {
    let total = 0;
    for (const tbl of ['notifications', 'task_notifications', 'acceptance_warnings']) {
      const exists = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
        .get(tbl) as { name?: string } | undefined;
      if (!exists?.name) continue;
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get() as { cnt?: number } | undefined;
      total += Number(row?.cnt ?? 0);
    }
    return total;
  } finally {
    db.close();
  }
}

/**
 * Load v1 board chat & topic summaries STRICTLY partitioned by `ownerUnionId`
 * (never merges one owner's summaries into another owner's board).
 */
function loadPerOwnerV1Boards(
  dataDir: string,
  quarantine: QuarantineEntry[],
): Map<string, OwnerV1BoardIndex> {
  const byOwner = new Map<string, OwnerV1BoardIndex>();
  const root = join(dataDir, 'secretary-board');
  if (!existsSync(root)) return byOwner;

  for (const ownerDir of readdirSync(root).sort()) {
    const activePath = join(root, ownerDir, 'active.json');
    if (!existsSync(activePath)) continue;
    let parsed: {
      owner?: string;
      chats?: Array<{
        chatId?: string;
        name?: string;
        chatName?: string;
        summary?: string;
        origin?: string | { chatId?: string; note?: string };
        topics?:
          | Record<string, { title?: string; summary?: string }>
          | Array<{ topicId?: string; title?: string; summary?: string }>;
      }>;
    } | null;
    try {
      parsed = readJsonStrict(activePath);
    } catch (err) {
      quarantine.push({
        reason: 'corrupt_legacy_record',
        source: 'v1_board',
        id: ownerDir,
        detail: `failed to parse ${activePath}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    const ownerKey = parsed?.owner?.trim() || ownerDir;
    const index: OwnerV1BoardIndex = byOwner.get(ownerKey) ?? {
      chats: new Map(),
      topics: new Map(),
    };
    for (const chat of parsed?.chats ?? []) {
      if (!chat?.chatId) continue;
      const originChatId = typeof chat.origin === 'string'
        ? chat.origin.trim() || undefined
        : typeof chat.origin?.chatId === 'string'
          ? chat.origin.chatId.trim() || undefined
          : undefined;
      const chatName = (chat.name ?? chat.chatName)?.trim() || undefined;
      const summary = chat.summary?.trim() || undefined;
      index.chats.set(chat.chatId, {
        ...(chatName ? { chatName } : {}),
        ...(summary ? { summary } : {}),
        ...(originChatId ? { originChatId } : {}),
      });

      if (chat.topics && typeof chat.topics === 'object') {
        if (Array.isArray(chat.topics)) {
          for (const t of chat.topics) {
            if (!t?.topicId) continue;
            const title = t.title?.trim() || undefined;
            const tSummary = t.summary?.trim() || undefined;
            index.topics.set(nodeIdFor(chat.chatId, t.topicId), {
              ...(title ? { title } : {}),
              ...(tSummary ? { summary: tSummary } : {}),
            });
          }
        } else {
          for (const [topicId, t] of Object.entries(chat.topics)) {
            if (!topicId || !t || typeof t !== 'object') continue;
            const title = t.title?.trim() || undefined;
            const tSummary = t.summary?.trim() || undefined;
            index.topics.set(nodeIdFor(chat.chatId, topicId), {
              ...(title ? { title } : {}),
              ...(tSummary ? { summary: tSummary } : {}),
            });
          }
        }
      }
    }
    byOwner.set(ownerKey, index);
  }
  return byOwner;
}

function computeLegacySnapshotFingerprint(
  bindings: Array<{ id: string; payload: string }>,
  tasks: Array<{ id: string; payload: string }>,
  groupTasks: Array<{ id: string; payload: string }>,
  v1Boards: Map<string, OwnerV1BoardIndex>,
  resolvedIdentityMappings: Record<string, string | null>,
): string {
  const v1Norm: Record<string, { chats: Record<string, unknown>; topics: Record<string, unknown> }> = {};
  for (const [owner, idx] of [...v1Boards.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    v1Norm[owner] = {
      chats: Object.fromEntries([...idx.chats.entries()].sort(([a], [b]) => a.localeCompare(b))),
      topics: Object.fromEntries([...idx.topics.entries()].sort(([a], [b]) => a.localeCompare(b))),
    };
  }
  return sha256Hex(canonicalJson({ bindings, tasks, groupTasks, v1Norm, resolvedIdentityMappings }));
}

function summarizeQuarantine(quarantine: QuarantineEntry[]): {
  bySource: Record<QuarantineSource, number>;
  byReason: Record<string, number>;
} {
  const bySource: Record<QuarantineSource, number> = {
    bindings: 0,
    tasks: 0,
    group_tasks: 0,
    v1_board: 0,
  };
  const byReason: Record<string, number> = {};
  for (const q of quarantine) {
    bySource[q.source] = (bySource[q.source] ?? 0) + 1;
    byReason[q.reason] = (byReason[q.reason] ?? 0) + 1;
  }
  return { bySource, byReason };
}

/**
 * Run Secretary v1/s40 -> v2 migration (dry-run or safe atomic publish).
 */
export function runSecretaryV2Migration(opts: MigrateOptions): MigrationDryRunSummary {
  const nowIso = formatBeijingIso(opts.now ?? new Date());
  const quarantine: QuarantineEntry[] = [];

  const bindingsDbPath = join(opts.dataDir, 'secretary-bindings.sqlite');
  const tasksDbPath = join(opts.dataDir, 'group-secretary-tasks.sqlite');

  const rawBindingRows = readLegacySqliteRows(bindingsDbPath, 'secretary_bindings');
  const rawTaskRows = readLegacySqliteRows(tasksDbPath, 'tasks');
  const rawGroupTaskRows = readLegacySqliteRows(tasksDbPath, 'group_tasks');
  const discardedNotifications = countLegacyNotificationRows(tasksDbPath);
  const perOwnerV1Boards = loadPerOwnerV1Boards(opts.dataDir, quarantine);
  const targetRoot = secretaryV2RootDir(opts.dataDir);

  // 1. Parse bindings & detect multi-owner conflicts per botAppId (NEVER guess "most recent").
  const parsedBindingsByBot = new Map<string, Array<{ id: string; payload: LegacyBindingPayload }>>();
  const resolvedIdentityMappings: Record<string, string | null> = {};
  for (const row of rawBindingRows) {
    let payload: LegacyBindingPayload;
    try {
      payload = JSON.parse(row.payload) as LegacyBindingPayload;
    } catch {
      quarantine.push({ reason: 'corrupt_legacy_record', source: 'bindings', id: row.id, detail: 'invalid JSON payload' });
      continue;
    }
    if (!payload.botAppId || !payload.ownerOpenId) {
      quarantine.push({ reason: 'corrupt_legacy_record', source: 'bindings', id: row.id, detail: 'missing botAppId or ownerOpenId', raw: payload });
      continue;
    }
    const list = parsedBindingsByBot.get(payload.botAppId) ?? [];
    list.push({ id: row.id, payload });
    parsedBindingsByBot.set(payload.botAppId, list);
  }

  const validBindings: Record<string, SecretaryBinding> = {};
  const validBindingById = new Map<string, SecretaryBinding>();

  for (const [botAppId, entries] of parsedBindingsByBot.entries()) {
    const distinctOwners = new Set(entries.map(e => e.payload.ownerOpenId));
    if (distinctOwners.size > 1) {
      for (const e of entries) {
        quarantine.push({
          reason: 'multi_owner_bot_conflict',
          source: 'bindings',
          id: e.id,
          detail: `botAppId ${botAppId} has ${distinctOwners.size} distinct legacy owners; manual selection required`,
          raw: e.payload,
        });
      }
      continue;
    }
    const ownerOpenId = entries[0].payload.ownerOpenId!;
    const resolvedUnionIds = new Set<string>();
    const dmChatIds = new Set<string>();
    for (const e of entries) {
      const u = e.payload.ownerUnionId?.trim() || opts.resolveUnionId?.(botAppId, ownerOpenId)?.trim() || '';
      resolvedIdentityMappings[`${botAppId}::${ownerOpenId}`] = u || null;
      if (u) resolvedUnionIds.add(u);
      if (e.payload.dmChatId?.trim()) dmChatIds.add(e.payload.dmChatId.trim());
    }
    if (resolvedUnionIds.size !== 1) {
      for (const e of entries) {
        quarantine.push({
          reason: 'missing_or_inconsistent_union_id',
          source: 'bindings',
          id: e.id,
          detail: `botAppId ${botAppId} has ${resolvedUnionIds.size} resolved unionIds`,
          raw: e.payload,
        });
      }
      continue;
    }
    if (dmChatIds.size !== 1) {
      for (const e of entries) {
        quarantine.push({
          reason: 'missing_dm_chat_id',
          source: 'bindings',
          id: e.id,
          detail: `botAppId ${botAppId} has ${dmChatIds.size} dmChatIds`,
          raw: e.payload,
        });
      }
      continue;
    }

    const ownerUnionId = [...resolvedUnionIds][0];
    const dmChatId = [...dmChatIds][0];
    const primary = entries[0].payload;
    const binding: SecretaryBinding = {
      secretaryAppId: botAppId,
      ownerUnionId,
      ownerOpenId,
      dmChatId,
      status: primary.status === 'off' ? 'off' : 'on',
      revision: Math.max(1, Number(primary.revision ?? 1)),
      enabledAt: toIsoOrFallback(primary.createdAt, nowIso),
      updatedAt: toIsoOrFallback(primary.updatedAt, nowIso),
    };
    validBindings[botAppId] = binding;
    for (const e of entries) {
      if (e.payload.bindingId) validBindingById.set(e.payload.bindingId, binding);
    }
  }

  // 2. Deduplicate tasks across both partitions (`tasks` + `group_tasks`) by authoritative task ID.
  const dedupedTasks = new Map<string, { source: 'tasks' | 'group_tasks'; payload: LegacyTaskPayload }>();
  for (const [source, rows] of [
    ['tasks', rawTaskRows],
    ['group_tasks', rawGroupTaskRows],
  ] as const) {
    for (const row of rows) {
      let payload: LegacyTaskPayload;
      try {
        payload = JSON.parse(row.payload) as LegacyTaskPayload;
      } catch {
        quarantine.push({ reason: 'corrupt_legacy_record', source, id: row.id, detail: 'invalid JSON payload' });
        continue;
      }
      const id = payload.id ?? row.id;
      if (!dedupedTasks.has(id)) {
        dedupedTasks.set(id, { source, payload: { ...payload, id } });
      }
    }
  }

  // 3. Build per-(secretaryAppId, ownerUnionId) v2 state + weekly archives + field reconciliation.
  const statesByKey = new Map<string, {
    binding: SecretaryBinding;
    state: SecretaryStateFile;
    archives: Map<string, WeeklyArchiveFile>;
    usedRefs: Set<string>;
    recon: BoardFieldReconciliation;
  }>();

  for (const binding of Object.values(validBindings)) {
    const key = `${binding.secretaryAppId}::${binding.ownerUnionId}`;
    const state = createInitialState({
      secretaryAppId: binding.secretaryAppId,
      ownerUnionId: binding.ownerUnionId,
      dmChatId: binding.dmChatId,
      now: nowIso,
    });
    const ownerV1 = perOwnerV1Boards.get(binding.ownerUnionId);
    const dmMeta = ownerV1?.chats.get(binding.dmChatId);
    let importedChatSummaries = 0;
    if (dmMeta?.summary) {
      state.nodes[binding.dmChatId].summary = dmMeta.summary;
      importedChatSummaries++;
    }
    if (dmMeta?.chatName) {
      state.nodes[binding.dmChatId].name = dmMeta.chatName;
    }

    statesByKey.set(key, {
      binding,
      state,
      archives: new Map(),
      usedRefs: new Set(),
      recon: {
        secretaryAppId: binding.secretaryAppId,
        ownerUnionId: binding.ownerUnionId,
        dmChatId: binding.dmChatId,
        activeTasks: 0,
        archivedTasks: 0,
        nodesCount: 0,
        importedChatSummaries,
        importedTopicSummaries: 0,
        importedTitles: 0,
        importedLogs: 0,
        importedArtifacts: 0,
        preservedDeliveredAt: 0,
        preservedAutoCompleteCount: 0,
        invalidAutoCompleteAfterCount: 0,
      },
    });
  }

  for (const [taskId, { source, payload }] of dedupedTasks.entries()) {
    const bindingId = payload.personal?.bindingId;
    if (!bindingId) {
      quarantine.push({
        reason: 'unowned_legacy_group_task',
        source,
        id: taskId,
        detail: 'missing personal.bindingId; legacy group-secretary task cannot be assigned to an owner',
        raw: payload,
      });
      continue;
    }
    const binding = validBindingById.get(bindingId);
    if (!binding) {
      quarantine.push({
        reason: 'unowned_legacy_group_task',
        source,
        id: taskId,
        detail: `personal.bindingId ${bindingId} does not resolve to a valid conflict-free v2 binding`,
        raw: payload,
      });
      continue;
    }

    const key = `${binding.secretaryAppId}::${binding.ownerUnionId}`;
    const bucket = statesByKey.get(key)!;
    const ownerV1 = perOwnerV1Boards.get(binding.ownerUnionId);
    const chatId = payload.chatId?.trim();
    const topicId = (payload.topicId ?? payload.rootMessageId)?.trim() || undefined;
    const isTopic = payload.scope === 'topic' || Boolean(topicId);

    if (!chatId) {
      quarantine.push({
        reason: isTopic ? 'missing_topic_parent_chat' : 'corrupt_legacy_record',
        source,
        id: taskId,
        detail: 'task missing physical chatId',
        raw: payload,
      });
      continue;
    }

    const state = bucket.state;
    if (chatId !== state.rootId && !state.nodes[chatId]) {
      const meta = ownerV1?.chats.get(chatId);
      const inferredParent =
        (payload.origin && state.nodes[payload.origin] && state.nodes[payload.origin].kind !== 'topic')
          ? payload.origin
          : (meta?.originChatId && state.nodes[meta.originChatId] && state.nodes[meta.originChatId].kind !== 'topic')
            ? meta.originChatId
            : state.rootId;
      state.nodes[chatId] = {
        id: chatId,
        kind: 'group',
        chatId,
        parentId: inferredParent,
        name: meta?.chatName ?? chatId,
        summary: meta?.summary ?? '',
        archived: false,
        updatedAt: toIsoOrFallback(payload.updatedAt, nowIso),
        tasks: [],
      };
      if (meta?.summary) bucket.recon.importedChatSummaries += 1;
    }

    let targetNodeId = chatId;
    if (isTopic && topicId) {
      targetNodeId = nodeIdFor(chatId, topicId);
      if (!state.nodes[targetNodeId]) {
        const topicMeta = ownerV1?.topics.get(targetNodeId);
        state.nodes[targetNodeId] = {
          id: targetNodeId,
          kind: 'topic',
          chatId,
          topicId,
          parentId: chatId,
          name: topicMeta?.title ?? payload.boardTitle?.trim() ?? payload.title?.trim() ?? topicId,
          summary: topicMeta?.summary ?? '',
          archived: false,
          updatedAt: toIsoOrFallback(payload.updatedAt, nowIso),
          tasks: [],
        };
        if (topicMeta?.summary) bucket.recon.importedTopicSummaries += 1;
      }
    }

    const mapped = mapLegacyStatus(payload.state ?? payload.status);
    const ref = deterministicRef(taskId, bucket.usedRefs);
    const createdAt = toIsoOrFallback(payload.createdAt ?? payload.acceptedAt, nowIso);
    const updatedAt = toIsoOrFallback(payload.updatedAt, createdAt);
    const deliveredAt = payload.deliveredAt
      ? toIsoOrFallback(payload.deliveredAt, updatedAt)
      : mapped.status === 'delivered'
        ? updatedAt
        : null;
    if (deliveredAt) bucket.recon.preservedDeliveredAt += 1;

    // STRICT autoCompleteAfter parsing: NEVER fall back to updatedAt on invalid values!
    const parsedAuto = parseStrictAutoCompleteAfter(payload.autoCompleteAfter);
    let autoCompleteAfter: string | null = null;
    if (parsedAuto.status === 'valid') {
      autoCompleteAfter = parsedAuto.iso;
      if (mapped.status === 'delivered') bucket.recon.preservedAutoCompleteCount += 1;
    } else if (parsedAuto.status === 'invalid') {
      bucket.recon.invalidAutoCompleteAfterCount += 1;
      quarantine.push({
        reason: 'invalid_auto_complete_after',
        source,
        id: taskId,
        detail: `invalid legacy autoCompleteAfter=${JSON.stringify(payload.autoCompleteAfter)}; disabled auto-complete (null)`,
      });
    }

    const assigneeAppId =
      payload.executor?.botAppId
      ?? payload.executor?.appId
      ?? payload.executorAppId
      ?? payload.executors?.[0]?.botAppId
      ?? payload.executors?.[0]?.appId
      ?? 'unknown';
    const assigneeName =
      payload.executor?.name
      ?? payload.executorName
      ?? payload.executors?.[0]?.name
      ?? assigneeAppId;

    const log: TaskLogEntry[] = [];
    if (Array.isArray(payload.boardHistory)) {
      for (const h of payload.boardHistory.slice(-10)) {
        if (typeof h?.text === 'string' && h.text.trim()) {
          log.push({
            at: toIsoOrFallback(h.at, updatedAt),
            by: 'secretary',
            text: h.text.trim(),
          });
        }
      }
    }
    const latestNoteText = typeof payload.latestBoardNote === 'string'
      ? payload.latestBoardNote.trim()
      : typeof payload.latestBoardNote?.text === 'string'
        ? payload.latestBoardNote.text.trim()
        : '';
    if (latestNoteText && !log.some(e => e.text === latestNoteText)) {
      const noteAt = typeof payload.latestBoardNote === 'object' && payload.latestBoardNote?.at
        ? toIsoOrFallback(payload.latestBoardNote.at, updatedAt)
        : updatedAt;
      log.push({ at: noteAt, by: 'secretary', text: latestNoteText });
    } else if (log.length === 0 && typeof payload.summary === 'string' && payload.summary.trim()) {
      log.push({ at: updatedAt, by: 'secretary', text: payload.summary.trim() });
    }
    bucket.recon.importedLogs += log.length;

    const resolvedTitle = (payload.boardTitle ?? payload.title ?? payload.summary ?? taskId).trim().slice(0, 160);
    if (resolvedTitle && resolvedTitle !== taskId) bucket.recon.importedTitles += 1;

    const artifacts: TaskArtifacts = {};
    if (payload.artifacts) {
      for (const k of ['repo', 'branch', 'commit', 'deployed', 'url'] as const) {
        const v = payload.artifacts[k];
        if (typeof v === 'string' && v.trim()) {
          artifacts[k] = v.trim();
          bucket.recon.importedArtifacts += 1;
        }
      }
    }

    const batchId = deterministicBatchId(taskId);
    if (mapped.kind === 'active') {
      const activeTask: SecretaryTask = {
        ref,
        taskBatchId: batchId,
        title: resolvedTitle,
        assignee: { appId: assigneeAppId, name: assigneeName },
        status: mapped.status as 'doing' | 'waiting_you' | 'delivered',
        deliveryGeneration: mapped.status === 'delivered' ? 1 : 0,
        deliveredAt,
        autoCompleteAfter: mapped.status === 'delivered' ? autoCompleteAfter : null,
        lastOwnerObjectionAt: null,
        log,
        artifacts,
        createdAt,
        updatedAt,
      };
      state.nodes[targetNodeId].tasks.push(activeTask);
    } else {
      const finishedAt = toIsoOrFallback(payload.finishedAt ?? payload.updatedAt, nowIso);
      const week = beijingIsoWeek(finishedAt);
      const closed: ClosedTaskSnapshot = {
        ref,
        taskBatchId: batchId,
        title: resolvedTitle,
        assignee: { appId: assigneeAppId, name: assigneeName },
        status: mapped.status as 'done' | 'failed' | 'cancelled',
        deliveryGeneration: deliveredAt ? 1 : 0,
        deliveredAt,
        autoCompleteAfter: null,
        lastOwnerObjectionAt: null,
        log,
        artifacts,
        createdAt,
        updatedAt,
        finishedAt,
      };
      const node = state.nodes[targetNodeId];
      const item: ArchivedTaskItem = {
        ref,
        completionId: deterministicCompletionId(taskId),
        taskBatchId: batchId,
        nodeId: node.id,
        chatId: node.chatId,
        topicId: node.topicId ?? null,
        nodeName: node.name,
        parentId: node.parentId,
        archivedAt: finishedAt,
        week,
        task: closed,
      };
      const weekly = bucket.archives.get(week) ?? {
        version: SECRETARY_V2_VERSION,
        secretaryAppId: binding.secretaryAppId,
        ownerUnionId: binding.ownerUnionId,
        week,
        items: [],
      };
      weekly.items.push(item);
      bucket.archives.set(week, weekly);
    }
  }

  // Validate EVERY generated state invariant BEFORE publishing (even in dry-run!).
  const boardSummaries: BoardFieldReconciliation[] = [];
  for (const bucket of statesByKey.values()) {
    validateStateInvariants(bucket.state);
    bucket.recon.activeTasks = Object.values(bucket.state.nodes).reduce((sum, n) => sum + n.tasks.length, 0);
    let archivedTasks = 0;
    for (const w of bucket.archives.values()) archivedTasks += w.items.length;
    bucket.recon.archivedTasks = archivedTasks;
    bucket.recon.nodesCount = Object.keys(bucket.state.nodes).length;
    boardSummaries.push(bucket.recon);
  }

  const legacySnapshotFingerprint = computeLegacySnapshotFingerprint(
    rawBindingRows,
    rawTaskRows,
    rawGroupTaskRows,
    perOwnerV1Boards,
    resolvedIdentityMappings,
  );

  // 指纹核对必须针对「本次实际读到、将要发布」的这份快照，在任何写盘之前完成。
  if (!opts.dryRun && opts.expectedFingerprint !== undefined && opts.expectedFingerprint !== legacySnapshotFingerprint) {
    throw new SecretaryV2Error(
      'secretary_migration_fingerprint_mismatch',
      `legacy snapshot fingerprint is ${legacySnapshotFingerprint}, not the reviewed ${opts.expectedFingerprint}`,
      { actual: legacySnapshotFingerprint },
    );
  }

  // Check existing v2 target AFTER resolving identity mappings (so changing open_id -> union_id
  // changes the fingerprint and is rejected instead of falsely returning skippedExisting!).
  // On exact fingerprint match, replay the persisted initial reconciliation & quarantine verbatim
  // (never returning fake zeros or dropping prior warnings, and never touching live v2 state!).
  if (!opts.dryRun && existsSync(targetRoot)) {
    const manifestPath = join(targetRoot, 'migration-manifest.json');
    let existingManifest: MigrationManifestFile | null = null;
    try {
      existingManifest = readJsonStrict<MigrationManifestFile>(manifestPath);
    } catch {
      existingManifest = null;
    }
    if (
      existingManifest?.version === SECRETARY_V2_VERSION
      && existingManifest.legacySnapshotFingerprint === legacySnapshotFingerprint
      && Array.isArray(existingManifest.boards)
      && Array.isArray(existingManifest.quarantine)
    ) {
      return {
        dryRun: false,
        skippedExisting: true,
        legacySnapshotFingerprint,
        legacyCounts: {
          bindingsRows: rawBindingRows.length,
          tasksPartitionRows: rawTaskRows.length,
          groupTasksPartitionRows: rawGroupTaskRows.length,
          dedupedTasks: dedupedTasks.size,
          discardedNotifications,
        },
        migrated: {
          bindingsCount: existingManifest.boards.length,
          boards: existingManifest.boards,
        },
        quarantinedCount: existingManifest.quarantinedCount,
        quarantineBySource: existingManifest.quarantineBySource,
        quarantineByReason: existingManifest.quarantineByReason,
        quarantine: existingManifest.quarantine,
        publishedDir: targetRoot,
      };
    }
    throw new SecretaryV2Error(
      'secretary_migration_target_exists',
      `target ${targetRoot} already exists with different snapshot/identity mapping; refusing to overwrite live v2 state`,
    );
  }

  const qStats = summarizeQuarantine(quarantine);
  const summary: MigrationDryRunSummary = {
    dryRun: opts.dryRun,
    skippedExisting: false,
    legacySnapshotFingerprint,
    legacyCounts: {
      bindingsRows: rawBindingRows.length,
      tasksPartitionRows: rawTaskRows.length,
      groupTasksPartitionRows: rawGroupTaskRows.length,
      dedupedTasks: dedupedTasks.size,
      discardedNotifications,
    },
    migrated: {
      bindingsCount: Object.keys(validBindings).length,
      boards: boardSummaries,
    },
    quarantinedCount: quarantine.length,
    quarantineBySource: qStats.bySource,
    quarantineByReason: qStats.byReason,
    quarantine,
  };

  if (opts.dryRun) {
    return summary;
  }
  if (opts.requireNonEmpty && summary.migrated.bindingsCount === 0) {
    throw new SecretaryV2Error('secretary_migration_empty', 'no legacy binding can be migrated; refusing to publish an empty ledger');
  }

  // 4. Atomic temp-dir staging -> invariant check -> atomic publish (target guaranteed absent here!).
  const stagingRoot = `${targetRoot}.migrate-tmp-${Date.now()}`;
  rmSync(stagingRoot, { recursive: true, force: true });
  ensureDirPrivate(stagingRoot);

  const bindingsFile: BindingsFile = {
    version: SECRETARY_V2_VERSION,
    bindings: validBindings,
  };
  writeJsonAtomic(join(stagingRoot, 'bindings.json'), bindingsFile, { mode: 0o600, fsyncParentDir: true });

  const manifest: MigrationManifestFile = {
    version: SECRETARY_V2_VERSION,
    legacySnapshotFingerprint,
    publishedAt: nowIso,
    boards: boardSummaries,
    quarantinedCount: quarantine.length,
    quarantineBySource: qStats.bySource,
    quarantineByReason: qStats.byReason,
    quarantine,
  };
  writeJsonAtomic(join(stagingRoot, 'migration-manifest.json'), manifest, { mode: 0o600, fsyncParentDir: true });

  if (quarantine.length > 0) {
    writeJsonAtomic(join(stagingRoot, 'migration-quarantine.json'), {
      version: SECRETARY_V2_VERSION,
      generatedAt: nowIso,
      bySource: qStats.bySource,
      byReason: qStats.byReason,
      entries: quarantine,
    }, { mode: 0o600, fsyncParentDir: true });
  }

  for (const bucket of statesByKey.values()) {
    const bDir = join(stagingRoot, bucket.binding.secretaryAppId, bucket.binding.ownerUnionId);
    ensureDirPrivate(bDir);
    ensureDirPrivate(archiveDirPath(bDir));
    for (const [week, weekly] of bucket.archives.entries()) {
      writeJsonAtomic(weeklyArchivePath(bDir, week), weekly, { mode: 0o600, fsyncParentDir: true });
    }
    writeJsonAtomic(stateFilePath(bDir), bucket.state, { mode: 0o600, fsyncParentDir: true });
    rebuildDerivedProjectionsUnlocked(bDir, bucket.state);
  }

  renameSync(stagingRoot, targetRoot);
  for (const bucket of statesByKey.values()) {
    mkdirSync(boardDirFor(opts.dataDir, bucket.binding.secretaryAppId, bucket.binding.ownerUnionId), { recursive: true, mode: 0o700 });
  }
  summary.publishedDir = targetRoot;
  return summary;
}
