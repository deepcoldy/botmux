/**
 * Imported project workstreams. The journal is host authority; project cards
 * and dispatch registry rows are repairable projections of it. Registration
 * never reads a transcript and never infers completion from session liveness.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  UnsafeHostAuthorityFileError,
  readSecureHostFileSync, secureHostFilePath, withSecureHostParentSync, writeSecureHostFileSync,
} from '../platform/secure-host-file.js';
import { withFileLock } from '../utils/file-lock.js';
import { updateDispatchRegistry } from '../core/dispatch-registry.js';
import { recordDispatchLastReport } from '../core/dispatch-task-tree.js';
import {
  createDispatchReportBinding, verifyDispatchReportBinding,
  type DispatchReportAttachment,
} from '../core/dispatch-report-binding.js';
import type { ProjectCardPublicationPolicy, ProjectCoordinatorAction, ProjectCoordinatorContext } from './project-coordinator.js';
import {
  mutateProjectGroup, type ProjectGroupState, type ProjectWorkstreamStatus,
} from './project-group-store.js';
import type { GroupCollaborationModeConfig } from './group-collaboration-mode-store.js';
import { safeScrubAndTruncate } from './insight/scrub.js';

export type ProjectAttachmentSourceKind = 'relay' | 'bind' | 'adopt' | 'resume_import' | 'fork' | 'manual';
export interface ProjectAttachmentSource {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  rootMessageId: string;
  scope: 'chat' | 'thread';
  chatType?: 'group' | 'p2p';
  status: string;
  ownerKey?: string;
  routeRevision: number;
  source: ProjectAttachmentSourceKind;
  ordinary: boolean;
  reportCapability: DispatchReportAttachment['reportCapability'];
  title?: string;
  recentSummary?: string;
  botName?: string;
}

/** Identity is constructed by the authenticated host route, not request JSON. */
export interface ProjectAttachmentActor {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  scope: 'chat';
  ownerKey?: string;
  /** Host-proved direct operation, never taken from request JSON. */
  repostOnExpired?: boolean;
  /** Source owner proved by a host-signed consent scoped to this exact source
   * route and coordinator. The route must never accept this field from JSON. */
  authorizedSourceOwnerKey?: string;
  authorizedSourceSessionId?: string;
  authorizedSourceLarkAppId?: string;
  authorizedSourceRootMessageId?: string;
  authorizedSourceRouteRevision?: number;
  /** Host closure checks an exact grant again at every commit boundary. */
  sourceAuthorizationStillValid?: () => boolean;
  /** Admission-frozen caller/turn capability and current operator policy. */
  authorizationStillValid?: () => boolean;
  turnId?: string;
}

export interface ProjectAttachmentRequest {
  sourceSessionId: string;
  sourceLarkAppId: string;
  rootMessageId: string;
  title?: string;
  purpose?: string;
  /** Explicit compare-and-set when the source session/route episode changed. */
  expectedRevision?: number;
}

export interface ProjectAttachmentRecord {
  version: 1;
  operationId: string;
  projectGeneration: string;
  chatId: string;
  rootMessageId: string;
  coordinatorSessionId: string;
  coordinatorLarkAppId: string;
  coordinatorOwnerKey: string;
  source: ProjectAttachmentSource;
  revision: number;
  state: DispatchReportAttachment['state'];
  phase: 'pending' | 'active';
  title: string;
  purpose: string;
  createdAt: string;
  updatedAt: string;
  /** A committed rename intent whose project projection may still need repair. */
  pendingRename?: boolean;
  pendingRenamePreviousTitle?: string;
  /** A status intent is never replayed into business state. Status can only
   * mirror it into the tree once the exact project-side result is present. */
  pendingReport?: {
    sourceSessionId: string; revision: number; routeRevision: number;
    status: ProjectWorkstreamStatus; content: string; at: string;
    progress?: number; remaining?: string;
  };
}

export interface ProjectAttachmentView {
  sourceSessionId: string;
  sourceLarkAppId: string;
  revision: number;
  routeRevision: number;
  source: ProjectAttachmentSourceKind;
  state: DispatchReportAttachment['state'];
  reportCapability: DispatchReportAttachment['reportCapability'];
}

export interface ProjectAttachmentResult {
  registered: boolean;
  cardSynced: boolean;
  attachment: ProjectAttachmentView;
  project?: ProjectGroupState;
  error?: string;
}

export interface ProjectWorkstreamAttachmentDeps {
  dataDir: string;
  getSource(appId: string, sessionId: string): Promise<ProjectAttachmentSource | undefined>;
  getProject(chatId: string): ProjectGroupState | undefined;
  getMode(chatId: string): GroupCollaborationModeConfig | undefined;
  projectRun(
    context: ProjectCoordinatorContext, action: ProjectCoordinatorAction, beforeApply?: () => void,
  ): Promise<ProjectGroupState>;
  reportSecret(): string;
  actorAllowed?(actor: ProjectAttachmentActor): boolean;
  lookupRoot?(chatId: string, rootMessageId: string): Promise<boolean>;
  now?(): string;
  /** Optional capacity / cleanup overrides (defaults enforce bounded storage). */
  maxAttachmentsPerChat?: number;
  maxTotalAttachmentRecords?: number;
  pendingGraceMs?: number;
}

export const MAX_ATTACHMENTS_PER_CHAT = 128;
export const MAX_TOTAL_ATTACHMENT_RECORDS = 512;
export const MAX_ATTACHMENT_RECORD_BYTES = 16 * 1024;
export const DEFAULT_PENDING_GRACE_MS = 24 * 60 * 60 * 1000;

const JOURNAL_FILE_RE = /^[a-f0-9]{64}\.json$/u;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

function fail(error: string): never { throw new Error(error); }
function id(value: unknown, prefix?: string): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\x00-\x20\x7f]/u.test(value)
    && (!prefix || new RegExp(`^${prefix}[A-Za-z0-9_-]{1,128}$`, 'u').test(value));
}
function sourceValid(source: ProjectAttachmentSource): boolean {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  return id(source.sessionId) && id(source.larkAppId, 'cli_')
    && id(source.chatId, 'oc_') && id(source.rootMessageId, 'om_')
    && (source.scope === 'chat' || source.scope === 'thread')
    && (source.chatType === undefined || source.chatType === 'group' || source.chatType === 'p2p')
    && id(source.status) && source.status.length <= 64
    && typeof source.ordinary === 'boolean'
    && Number.isSafeInteger(source.routeRevision) && source.routeRevision >= 1
    && ['relay', 'bind', 'adopt', 'resume_import', 'fork', 'manual'].includes(source.source)
    && ['verified', 'manual', 'unavailable'].includes(source.reportCapability)
    && (source.ownerKey === undefined || id(source.ownerKey));
}
function pickPersistedSource(source: ProjectAttachmentSource): ProjectAttachmentSource {
  return {
    sessionId: source.sessionId,
    larkAppId: source.larkAppId,
    chatId: source.chatId,
    rootMessageId: source.rootMessageId,
    scope: source.scope,
    ...(source.chatType !== undefined ? { chatType: source.chatType } : {}),
    status: source.status,
    ...(source.ownerKey !== undefined ? { ownerKey: source.ownerKey } : {}),
    routeRevision: source.routeRevision,
    source: source.source,
    ordinary: source.ordinary,
    reportCapability: source.reportCapability,
  };
}
function sourceIdentity(source: ProjectAttachmentSource): string {
  return JSON.stringify([
    source.sessionId, source.larkAppId, source.chatId, source.rootMessageId,
    source.scope, source.status, source.ownerKey, source.routeRevision,
    source.ordinary, source.reportCapability,
  ]);
}
function view(record: ProjectAttachmentRecord): ProjectAttachmentView {
  return {
    sourceSessionId: record.source.sessionId,
    sourceLarkAppId: record.source.larkAppId,
    revision: record.revision,
    routeRevision: record.source.routeRevision,
    source: record.source.source,
    state: record.state,
    reportCapability: record.source.reportCapability,
  };
}
function context(
  actor: ProjectAttachmentActor, dataDir: string, policy: ProjectCardPublicationPolicy = 'patch',
): ProjectCoordinatorContext {
  return {
    dataDir, chatId: actor.chatId, larkAppId: actor.larkAppId, coordinatorSessionId: actor.sessionId,
    cardPublication: actor.repostOnExpired ? 'repost' : policy,
  };
}
function assertValidDataDir(dataDir: string): void {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0
    || dataDir.length > 4096 || CONTROL_CHAR_RE.test(dataDir)) {
    fail('unsafe_attachment_directory');
  }
}
function sameInode(
  left: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
  right: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
function isSafeDirStats(stats: import('node:fs').Stats): boolean {
  if (!stats.isDirectory()) return false;
  if (process.platform !== 'win32') {
    if ((stats.mode & 0o022) !== 0) return false;
    if (process.getuid && stats.uid !== process.getuid()) return false;
  }
  return true;
}
function safeSecureHostFilePath(path: string): string {
  try {
    return secureHostFilePath(path);
  } catch (error) {
    if (error instanceof UnsafeHostAuthorityFileError) fail('unsafe_attachment_directory');
    throw error;
  }
}
function ensureJournalDirReady(dir: string, createIfMissing: boolean): import('node:fs').Stats | undefined {
  let stats: import('node:fs').Stats;
  try {
    stats = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!createIfMissing) return undefined;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    stats = lstatSync(dir);
  }
  if (stats.isSymbolicLink() || !isSafeDirStats(stats)) fail('unsafe_attachment_directory');
  return stats;
}
function withSafeJournalDirSync<T>(
  dir: string,
  options: { createIfMissing: boolean },
  run: (pinnedDir: string) => T,
): T | undefined {
  const initial = ensureJournalDirReady(dir, options.createIfMissing);
  if (!initial) return undefined;
  if (process.platform !== 'linux') {
    const canonicalDir = dirname(safeSecureHostFilePath(join(dir, '.anchor')));
    const current = lstatSync(dir);
    const canonicalStats = statSync(canonicalDir);
    if (current.isSymbolicLink() || !isSafeDirStats(current) || !sameInode(current, canonicalStats)) {
      fail('unsafe_attachment_directory');
    }
    return run(canonicalDir);
  }
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR') fail('unsafe_attachment_directory');
    if (code === 'ENOENT' && !options.createIfMissing) return undefined;
    throw error;
  }
  try {
    const openedStats = fstatSync(fd);
    if (!isSafeDirStats(openedStats)) fail('unsafe_attachment_directory');
    const anchored = `/proc/self/fd/${fd}`;
    let anchoredStats: import('node:fs').Stats | undefined;
    try {
      anchoredStats = statSync(anchored);
    } catch {
      anchoredStats = undefined;
    }
    if (anchoredStats) {
      if (!sameInode(openedStats, anchoredStats)) fail('unsafe_attachment_directory');
      return run(anchored);
    }
    const canonicalDir = dirname(safeSecureHostFilePath(join(dir, '.anchor')));
    const canonicalStats = statSync(canonicalDir);
    if (!sameInode(openedStats, canonicalStats)) fail('unsafe_attachment_directory');
    return run(canonicalDir);
  } finally {
    closeSync(fd);
  }
}
function journalDir(dataDir: string): string {
  assertValidDataDir(dataDir);
  return join(dataDir, '.dashboard-secret.project-attachments');
}
function journalFileName(rootMessageId: string): string {
  return `${createHash('sha256').update(rootMessageId).digest('hex')}.json`;
}
export function projectAttachmentRecordPath(dataDir: string, rootMessageId: string): string {
  if (!id(rootMessageId, 'om_')) fail('invalid_workstream_root');
  return join(journalDir(dataDir), journalFileName(rootMessageId));
}
function readRecord(path: string, expectedFileName?: string): ProjectAttachmentRecord | undefined {
  const raw = readSecureHostFileSync(path, MAX_ATTACHMENT_RECORD_BYTES);
  if (raw === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('invalid_project_attachment_record');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('invalid_project_attachment_record');
  }
  const value = parsed as ProjectAttachmentRecord;
  if (value.version !== 1 || !id(value.operationId) || !id(value.chatId, 'oc_')
    || !id(value.rootMessageId, 'om_') || !id(value.coordinatorSessionId)
    || !id(value.coordinatorLarkAppId, 'cli_') || !id(value.coordinatorOwnerKey)
    || !value.source || !sourceValid(value.source)
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !['pending', 'active'].includes(value.phase)
    || !['pending', 'active', 'moved', 'closed', 'unknown'].includes(value.state)
    || typeof value.projectGeneration !== 'string'
    || typeof value.title !== 'string' || typeof value.purpose !== 'string'
    || (value.pendingRename !== undefined && typeof value.pendingRename !== 'boolean')
    || (value.pendingRenamePreviousTitle !== undefined && typeof value.pendingRenamePreviousTitle !== 'string')
    || (value.pendingReport !== undefined && (!value.pendingReport
      || typeof value.pendingReport !== 'object' || Array.isArray(value.pendingReport)
      || !id(value.pendingReport.sourceSessionId)
      || !Number.isSafeInteger(value.pendingReport.revision) || value.pendingReport.revision < 1
      || !Number.isSafeInteger(value.pendingReport.routeRevision) || value.pendingReport.routeRevision < 1
      || !['pending', 'in_progress', 'blocked', 'completed', 'failed'].includes(value.pendingReport.status)
      || typeof value.pendingReport.content !== 'string' || typeof value.pendingReport.at !== 'string'
      || (value.pendingReport.progress !== undefined
        && (!Number.isInteger(value.pendingReport.progress) || value.pendingReport.progress < 0 || value.pendingReport.progress > 100))
      || (value.pendingReport.remaining !== undefined
        && (typeof value.pendingReport.remaining !== 'string' || value.pendingReport.remaining.length > 300))))
    || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') {
    fail('invalid_project_attachment_record');
  }
  if (expectedFileName !== undefined && journalFileName(value.rootMessageId) !== expectedFileName) {
    fail('invalid_project_attachment_record');
  }
  return value;
}
/** Host-only authority lookup. A card or mutable dispatch entry cannot replace
 * this source/target proof. */
export function readProjectAttachmentRecord(
  dataDir: string, chatIdOrRoot: string, providedRoot?: string,
): ProjectAttachmentRecord | undefined {
  const rootMessageId = providedRoot ?? chatIdOrRoot;
  const chatId = providedRoot ? chatIdOrRoot : undefined;
  if (!id(rootMessageId, 'om_')) fail('invalid_workstream_root');
  const fileName = journalFileName(rootMessageId);
  const record = withSafeJournalDirSync(
    journalDir(dataDir),
    { createIfMissing: false },
    pinnedDir => readRecord(join(pinnedDir, fileName)),
  );
  if (record && ((chatId && record.chatId !== chatId) || record.rootMessageId !== rootMessageId)) {
    fail('project_attachment_route_mismatch');
  }
  return record;
}
function saveRecord(path: string, record: ProjectAttachmentRecord): void {
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ATTACHMENT_RECORD_BYTES) {
    fail('project_attachment_record_too_large');
  }
  writeSecureHostFileSync(path, serialized, MAX_ATTACHMENT_RECORD_BYTES);
}
function removeRecordSafely(path: string): boolean {
  return withSecureHostParentSync(path, handle => handle.removeLeaf(MAX_ATTACHMENT_RECORD_BYTES));
}
function scanJournalRecords(dataDir: string): ProjectAttachmentRecord[] {
  const records = withSafeJournalDirSync(journalDir(dataDir), { createIfMissing: false }, pinnedDir => {
    const files = readdirSync(pinnedDir).filter(file => JOURNAL_FILE_RE.test(file)).sort();
    const valid: ProjectAttachmentRecord[] = [];
    for (const file of files) {
      try {
        const record = readRecord(join(pinnedDir, file), file);
        if (record) valid.push(record);
      } catch {
        // Isolate per-file corruption, hash mismatch, symlink leaf, or concurrent deletion.
      }
    }
    return valid;
  });
  return records ?? [];
}
function requestValid(request: ProjectAttachmentRequest): void {
  if (!id(request.sourceSessionId) || !id(request.sourceLarkAppId, 'cli_')
    || !id(request.rootMessageId, 'om_')) fail('invalid_workstream_source');
  if (request.expectedRevision !== undefined
    && (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1)) {
    fail('invalid_attachment_revision');
  }
}
function cleanText(text: string | undefined, max: number): string {
  return safeScrubAndTruncate((text ?? '').trim(), max).text;
}

/** Hold the authority directory open across async file-lock operations. Linux
 * shared-drive ancestors need not be immutable when every leaf lookup uses the
 * same opened directory. Other platforms retain strict ancestor validation. */
async function withRecordLock<T>(
  path: string, run: (pinnedPath: string) => Promise<T>,
): Promise<T> {
  const dir = dirname(path);
  ensureJournalDirReady(dir, true);
  if (process.platform !== 'linux') {
    const secure = safeSecureHostFilePath(path);
    const current = lstatSync(dir);
    const canonicalStats = statSync(dirname(secure));
    if (current.isSymbolicLink() || !isSafeDirStats(current) || !sameInode(current, canonicalStats)) {
      fail('unsafe_attachment_directory');
    }
    return withFileLock(secure, () => run(secure));
  }
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR') fail('unsafe_attachment_directory');
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!isSafeDirStats(stats)) fail('unsafe_attachment_directory');
    const anchored = `/proc/self/fd/${fd}`;
    const pinned = join(anchored, basename(path));
    // A minimal Linux environment may not mount procfs. Never fall back to an
    // unprotected async path in that case.
    let anchoredStats: import('node:fs').Stats | undefined;
    try {
      anchoredStats = statSync(anchored);
    } catch {
      anchoredStats = undefined;
    }
    if (!anchoredStats) {
      const secure = safeSecureHostFilePath(path);
      if (!sameInode(stats, statSync(dirname(secure)))) fail('unsafe_attachment_directory');
      return await withFileLock(secure, () => run(secure));
    }
    if (!sameInode(stats, anchoredStats)) fail('unsafe_attachment_directory');
    return await withFileLock(pinned, () => run(pinned));
  } finally {
    closeSync(fd);
  }
}

export function createProjectWorkstreamAttachments(deps: ProjectWorkstreamAttachmentDeps) {
  assertValidDataDir(deps.dataDir);
  const now = () => deps.now?.() ?? new Date().toISOString();
  const nowMs = () => {
    const parsed = Date.parse(now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  const maxAttachmentsPerChat = Number.isSafeInteger(deps.maxAttachmentsPerChat) && deps.maxAttachmentsPerChat! > 0
    ? deps.maxAttachmentsPerChat!
    : MAX_ATTACHMENTS_PER_CHAT;
  const maxTotalAttachmentRecords = Number.isSafeInteger(deps.maxTotalAttachmentRecords) && deps.maxTotalAttachmentRecords! > 0
    ? deps.maxTotalAttachmentRecords!
    : MAX_TOTAL_ATTACHMENT_RECORDS;
  const pendingGraceMs = typeof deps.pendingGraceMs === 'number' && Number.isFinite(deps.pendingGraceMs) && deps.pendingGraceMs >= 0
    ? deps.pendingGraceMs
    : DEFAULT_PENDING_GRACE_MS;
  const registryPath = join(deps.dataDir, 'orchestrate-dispatch.json');

  function isStaleRecord(record: ProjectAttachmentRecord, currentTimeMs: number): boolean {
    const currentProject = deps.getProject(record.chatId);
    if (currentProject && currentProject.createdAt !== record.projectGeneration) {
      return true;
    }
    if (record.phase === 'pending') {
      const hasWorkstream = currentProject?.workstreams.some(item => item.dispatchRoot === record.rootMessageId) ?? false;
      if (!hasWorkstream) {
        const updatedMs = Date.parse(record.updatedAt);
        const createdMs = Date.parse(record.createdAt);
        const refMs = Number.isFinite(updatedMs) ? updatedMs : createdMs;
        if (Number.isFinite(refMs) && (currentTimeMs - refMs) >= pendingGraceMs) {
          return true;
        }
      }
    }
    return false;
  }

  async function removeRegistryEntryIfOwned(rootMessageId: string, operationId: string): Promise<void> {
    if (!existsSync(registryPath)) return;
    await updateDispatchRegistry(registryPath, registry => {
      const raw = registry[rootMessageId];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const entry = raw as Record<string, unknown>;
      if (entry.projectAttachmentOperationId !== operationId) return;
      delete registry[rootMessageId];
    });
  }

  async function removeStaleRecordUnderLock(pinnedPath: string, record: ProjectAttachmentRecord): Promise<boolean> {
    await removeRegistryEntryIfOwned(record.rootMessageId, record.operationId);
    return removeRecordSafely(pinnedPath);
  }

  async function cleanupStaleRecords(filterChatId?: string): Promise<Set<string>> {
    const removed = new Set<string>();
    const scanned = scanJournalRecords(deps.dataDir);
    const currentTimeMs = nowMs();
    for (const candidate of scanned) {
      if (filterChatId && candidate.chatId !== filterChatId) continue;
      if (!isStaleRecord(candidate, currentTimeMs)) continue;
      try {
        await withRecordLock(projectAttachmentRecordPath(deps.dataDir, candidate.rootMessageId), async pinnedPath => {
          const latest = readRecord(pinnedPath, basename(pinnedPath));
          if (!latest) return;
          // Re-verify inside the lock so concurrent attach/update cannot lose a newly updated or activated record.
          if (latest.operationId !== candidate.operationId
            || latest.revision !== candidate.revision
            || latest.phase !== candidate.phase
            || latest.updatedAt !== candidate.updatedAt) {
            return;
          }
          if (!isStaleRecord(latest, nowMs())) return;
          if (await removeStaleRecordUnderLock(pinnedPath, latest)) {
            removed.add(latest.rootMessageId);
          }
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'unsafe_attachment_directory') throw error;
        // Isolate per-record transient or corrupt-leaf errors during cleanup.
      }
    }
    return removed;
  }

  function authorizeActor(actor: ProjectAttachmentActor): ProjectGroupState {
    if (deps.actorAllowed && !deps.actorAllowed(actor)) fail('project_attachment_turn_stale');
    if (actor.authorizationStillValid && !actor.authorizationStillValid()) {
      fail('project_attachment_turn_stale');
    }
    if (actor.sourceAuthorizationStillValid && !actor.sourceAuthorizationStillValid()) {
      fail('source_owner_authorization_required');
    }
    if (!id(actor.sessionId) || !id(actor.larkAppId, 'cli_') || !id(actor.chatId, 'oc_')
      || actor.scope !== 'chat' || !id(actor.ownerKey)) fail('project_attachment_actor_unproven');
    const mode = deps.getMode(actor.chatId);
    if (!mode || mode.mode !== 'project') fail('project_mode_required');
    if (mode.coordinatorAppId !== actor.larkAppId) fail('project_coordinator_required');
    const project = deps.getProject(actor.chatId);
    if (!project) fail('project_not_found');
    if (project.chatId !== actor.chatId || project.larkAppId !== actor.larkAppId) {
      fail('project_coordinator_mismatch');
    }
    return project;
  }

  function actorCommitGuard(actor: ProjectAttachmentActor, generation: string): () => void {
    return () => {
      if (authorizeActor(actor).createdAt !== generation) fail('project_generation_changed');
    };
  }

  async function authorizeSource(
    actor: ProjectAttachmentActor, request: ProjectAttachmentRequest,
  ): Promise<{ source: ProjectAttachmentSource; project: ProjectGroupState }> {
    const project = authorizeActor(actor);
    requestValid(request);
    if (!(deps.getMode(actor.chatId)?.workerAppIds ?? []).includes(request.sourceLarkAppId)) {
      fail('project_worker_not_allowed');
    }
    const source = await deps.getSource(request.sourceLarkAppId, request.sourceSessionId);
    if (!source || !sourceValid(source)) fail('source_session_unavailable');
    if (source.sessionId !== request.sourceSessionId || source.larkAppId !== request.sourceLarkAppId
      || source.chatId !== actor.chatId || source.rootMessageId !== request.rootMessageId
      || source.scope !== 'thread' || source.status !== 'active') fail('source_route_mismatch');
    if (!source.ordinary) fail('source_managed_elsewhere');
    if (!source.ownerKey) fail('source_owner_unknown');
    if (source.ownerKey !== actor.ownerKey
      && source.ownerKey !== actor.authorizedSourceOwnerKey) fail('source_owner_authorization_required');
    if (source.ownerKey !== actor.ownerKey
      && (source.sessionId !== actor.authorizedSourceSessionId
        || source.larkAppId !== actor.authorizedSourceLarkAppId
        || source.rootMessageId !== actor.authorizedSourceRootMessageId
        || source.routeRevision !== actor.authorizedSourceRouteRevision
        || !actor.sourceAuthorizationStillValid)) fail('source_owner_authorization_required');
    if (deps.lookupRoot && !await deps.lookupRoot(actor.chatId, request.rootMessageId)) {
      fail('source_root_unproven');
    }
    const latestProject = authorizeActor(actor);
    if (latestProject.createdAt !== project.createdAt) fail('project_generation_changed');
    const latest = await deps.getSource(request.sourceLarkAppId, request.sourceSessionId);
    if (!latest || sourceIdentity(latest) !== sourceIdentity(source)) fail('source_changed');
    authorizeActor(actor);
    if (!(deps.getMode(actor.chatId)?.workerAppIds ?? []).includes(request.sourceLarkAppId)) {
      fail('project_worker_not_allowed');
    }
    return { source: { ...source, title: source.title ? cleanText(source.title, 120) : undefined }, project: latestProject };
  }

  async function writeRegistry(
    record: ProjectAttachmentRecord,
    beforeCommit?: () => Promise<void>,
  ): Promise<void> {
    const secret = deps.reportSecret();
    await updateDispatchRegistry(registryPath, async registry => {
      const raw = registry[record.rootMessageId];
      if (raw !== undefined) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('workstream_root_already_registered');
        const existing = raw as Record<string, unknown>;
        const signed = verifyDispatchReportBinding(secret, record.rootMessageId, existing.reportBinding);
        if (!signed?.attachment
          || existing.projectAttachmentOperationId !== record.operationId
          || signed.targetLarkAppId !== record.coordinatorLarkAppId
          || signed.targetChatId !== record.chatId) fail('workstream_root_already_registered');
      }
      if (beforeCommit) await beforeCommit();
      const previous = raw as Record<string, unknown> | undefined;
      const reportBinding = createDispatchReportBinding(secret, {
        dispatchRoot: record.rootMessageId,
        targetLarkAppId: record.coordinatorLarkAppId,
        targetSessionId: record.coordinatorSessionId,
        targetChatId: record.chatId,
        targetScope: 'chat',
        sourceName: record.title,
        issuedAt: record.createdAt,
        attachment: {
          sourceSessionId: record.source.sessionId,
          sourceLarkAppId: record.source.larkAppId,
          ownerKey: record.source.ownerKey!,
          revision: record.revision,
          sourceRouteRevision: record.source.routeRevision,
          state: record.state,
          reportCapability: record.source.reportCapability,
        },
      });
      registry[record.rootMessageId] = {
        ...previous,
        orchChatId: record.chatId,
        orchScope: 'chat',
        orchAppId: record.coordinatorLarkAppId,
        orchSessionId: record.coordinatorSessionId,
        targetChatId: record.chatId,
        targetAppIds: [record.source.larkAppId],
        title: record.title,
        source: record.source.source,
        projectAttachmentOperationId: record.operationId,
        projectAttachment: view(record),
        status: previous?.status ?? 'accepted',
        createdAt: previous?.createdAt ?? record.createdAt,
        updatedAt: record.updatedAt,
        reportBinding,
      };
    });
  }

  async function updateProjectAttachment(
    record: ProjectAttachmentRecord,
    rebindCoordinator = false,
    beforeApply?: () => void,
    resolvedOwnerName?: string,
  ): Promise<ProjectGroupState | undefined> {
    const nextOwnerName = cleanText(resolvedOwnerName, 80);
    return mutateProjectGroup(deps.dataDir, record.chatId, project => {
      beforeApply?.();
      if (!project || project.createdAt !== record.projectGeneration
        || project.larkAppId !== record.coordinatorLarkAppId) fail('project_generation_changed');
      const item = project.workstreams.find(item => item.dispatchRoot === record.rootMessageId);
      if (!item) fail('workstream_not_found');
      const shouldUpgradeOwner = !!nextOwnerName
        && nextOwnerName !== record.source.larkAppId
        && item.owners.length === 1
        && item.owners[0] === record.source.larkAppId;
      if (JSON.stringify((item as { attachment?: ProjectAttachmentView }).attachment) === JSON.stringify(view(record))
        && (!rebindCoordinator || project.coordinatorSessionId === record.coordinatorSessionId)
        && !shouldUpgradeOwner) return project;
      Object.assign(item, { attachment: view(record) });
      if (shouldUpgradeOwner) item.owners = [nextOwnerName];
      if (rebindCoordinator) project.coordinatorSessionId = record.coordinatorSessionId;
      project.revision += 1;
      project.updatedAt = now();
      return project;
    });
  }

  async function projectRefresh(actor: ProjectAttachmentActor): Promise<{
    cardSynced: boolean; project?: ProjectGroupState; error?: string;
  }> {
    try {
      authorizeActor(actor);
      const project = authorizeActor(actor);
      return { cardSynced: true, project: await deps.projectRun(
        context(actor, deps.dataDir), { action: 'refresh' }, actorCommitGuard(actor, project.createdAt),
      ) };
    } catch (error) {
      return { cardSynced: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  const GENERIC_PLACEHOLDER_TITLES = new Set([
    '子任务', '子项目', '新对话', '新会话', '会话', 'New Chat', 'New Session', 'Untitled',
  ]);
  function synthesizeWorkstreamTitle(source: ProjectAttachmentSource): string {
    for (const raw of [source.title, source.recentSummary]) {
      const stripped = (raw ?? '')
        .replace(/^(Adopt:\s*|\[Relay\]\s*|\[迁入\]\s*)/iu, '')
        .replace(/^[#*>\-\s`]+/gu, '')
        .trim();
      const cleaned = cleanText(stripped, 80);
      if (!cleaned || GENERIC_PLACEHOLDER_TITLES.has(cleaned)) continue;
      const chars = Array.from(cleaned);
      const bounded = chars.length <= 24 ? cleaned : `${chars.slice(0, 23).join('')}…`;
      if (bounded && !GENERIC_PLACEHOLDER_TITLES.has(bounded)) return bounded;
    }
    const botLabel = Array.from(cleanText(source.botName, 40)).slice(0, 10).join('') || '迁入';
    const shortId = source.sessionId.slice(0, 8);
    const fallback = `${botLabel}会话 ${shortId}`;
    const fallbackChars = Array.from(fallback);
    return fallbackChars.length <= 24 ? fallback : `${fallbackChars.slice(0, 23).join('')}…`;
  }

  return {
    async inspect(actor: ProjectAttachmentActor, request: ProjectAttachmentRequest) {
      const { source } = await authorizeSource(actor, request);
      // Deliberately no native transcript, cwd or raw terminal content.
      return {
        sourceSessionId: source.sessionId, sourceLarkAppId: source.larkAppId,
        chatId: source.chatId, rootMessageId: source.rootMessageId,
        routeRevision: source.routeRevision, source: source.source,
        title: source.title,
        ...(source.recentSummary ? { recentSummary: source.recentSummary } : {}),
        ...(source.botName ? { botName: source.botName } : {}),
        suggestedTitle: synthesizeWorkstreamTitle(source),
        reportCapability: source.reportCapability,
      };
    },

    async attach(actor: ProjectAttachmentActor, request: ProjectAttachmentRequest): Promise<ProjectAttachmentResult> {
      requestValid(request);
      const recordPath = projectAttachmentRecordPath(deps.dataDir, request.rootMessageId);
      let cleanupAttempted = false;
      while (true) {
        const outcome = await withRecordLock(recordPath, async path => {
          const { source, project } = await authorizeSource(actor, request);
          const old = readRecord(path, basename(path));
          if (old && (old.chatId !== actor.chatId || old.coordinatorLarkAppId !== actor.larkAppId
            || old.coordinatorOwnerKey !== actor.ownerKey
            || old.projectGeneration !== project.createdAt)) fail('workstream_root_already_registered');
          if (old && request.expectedRevision !== undefined && request.expectedRevision !== old.revision) {
            fail('attachment_revision_conflict');
          }
          const changed = !!old && sourceIdentity(source) !== sourceIdentity(old.source);
          if (changed && request.expectedRevision !== old!.revision) fail('attachment_revision_required');
          if (!old) {
            const existingRecords = scanJournalRecords(deps.dataDir);
            const chatCount = existingRecords.filter(item => item.chatId === actor.chatId).length;
            if (chatCount >= maxAttachmentsPerChat || existingRecords.length >= maxTotalAttachmentRecords) {
              if (!cleanupAttempted) return { needsCleanup: true as const };
              fail('project_attachment_limit_exceeded');
            }
          }
          const existingItem = project.workstreams.find(item => item.dispatchRoot === request.rootMessageId);
          const explicitCandidate = request.title !== undefined
            ? cleanText(request.title, 80)
            : cleanText(old?.title ?? existingItem?.title, 80);
          const title = request.title !== undefined
            ? explicitCandidate
            : (explicitCandidate && explicitCandidate !== '子任务' && explicitCandidate !== '子项目' && Array.from(explicitCandidate).length <= 24
              ? explicitCandidate
              : synthesizeWorkstreamTitle(source));
          if (!title || title === '子任务' || title === '子项目' || Array.from(title).length > 24) {
            fail('project_workstream_title_required');
          }
          const stamp = now();
          const persistedSource = pickPersistedSource(source);
          const sourceOwnerLabel = cleanText(source.botName, 80) || source.larkAppId;
          const isActiveReattach = old?.phase === 'active';
          const record: ProjectAttachmentRecord = {
            version: 1, operationId: old?.operationId ?? randomUUID(),
            projectGeneration: project.createdAt, chatId: actor.chatId,
            rootMessageId: request.rootMessageId,
            coordinatorSessionId: actor.sessionId, coordinatorLarkAppId: actor.larkAppId,
            coordinatorOwnerKey: actor.ownerKey!,
            source: persistedSource,
            revision: old ? old.revision + (changed ? 1 : 0) : 1,
            state: isActiveReattach ? 'active' : 'pending',
            phase: isActiveReattach ? 'active' : 'pending',
            title,
            purpose: cleanText(request.purpose ?? old?.purpose ?? existingItem?.purpose, 300),
            createdAt: old?.createdAt ?? stamp, updatedAt: stamp,
          };
          if (!isActiveReattach) {
            // The pending binding cannot report. Recovery reuses the operation and
            // never blindly clobbers an ordinary dispatch/workflow registry row.
            await writeRegistry(record, async () => {
              const fresh = await authorizeSource(actor, request);
              if (fresh.project.createdAt !== record.projectGeneration) fail('project_generation_changed');
              if (sourceIdentity(fresh.source) !== sourceIdentity(record.source)) fail('source_changed');
              saveRecord(path, record);
            });
          }
          const beforeProjectRevision = project.revision;
          let publishError: string | undefined;
          try {
            await authorizeSource(actor, request);
            await deps.projectRun(context(actor, deps.dataDir), {
              action: 'dispatch', dispatchRoot: request.rootMessageId, title: record.title,
              purpose: record.purpose,
              // Preserve business status/progress for every existing row; upgrade raw appId owner if botName is known.
              ...(!existingItem
                ? { status: 'pending' as const, progress: 0, owners: [sourceOwnerLabel] }
                : (existingItem.owners.length === 1 && existingItem.owners[0] === source.larkAppId && sourceOwnerLabel !== source.larkAppId
                  ? { owners: [sourceOwnerLabel] }
                  : {})),
            }, actorCommitGuard(actor, record.projectGeneration));
          } catch (error) {
            const after = deps.getProject(actor.chatId);
            const afterItem = after?.workstreams.find(item => item.dispatchRoot === request.rootMessageId);
            if (!afterItem) {
              return {
                needsCleanup: false as const,
                result: {
                  registered: false, cardSynced: false,
                  attachment: view(isActiveReattach ? old : record),
                  error: error instanceof Error ? error.message : String(error),
                },
              };
            }
            // For an already-active attachment, do not advance/mutate journal or registry
            // when projectRun failed before committing the project mutation.
            if (isActiveReattach && (!after || after.revision === beforeProjectRevision || afterItem.title !== record.title)) {
              throw error;
            }
            publishError = error instanceof Error ? error.message : String(error);
          }
          const latest = await authorizeSource(actor, request);
          if (latest.project.createdAt !== record.projectGeneration) fail('project_generation_changed');
          if (sourceIdentity(latest.source) !== sourceIdentity(record.source)) fail('source_changed');
          record.phase = 'active';
          record.state = 'active';
          record.updatedAt = now();
          await updateProjectAttachment(record, true, actorCommitGuard(actor, record.projectGeneration), cleanText(latest.source.botName, 80) || sourceOwnerLabel);
          if (isActiveReattach) {
            await writeRegistry(record, async () => {
              const fresh = await authorizeSource(actor, request);
              if (fresh.project.createdAt !== record.projectGeneration) fail('project_generation_changed');
              if (sourceIdentity(fresh.source) !== sourceIdentity(record.source)) fail('source_changed');
              saveRecord(path, record);
            });
          } else {
            saveRecord(path, record);
            await writeRegistry(record, async () => {
              const fresh = await authorizeSource(actor, request);
              if (fresh.project.createdAt !== record.projectGeneration) fail('project_generation_changed');
              if (sourceIdentity(fresh.source) !== sourceIdentity(record.source)) fail('source_changed');
            });
          }
          const refreshed = await projectRefresh(actor);
          return {
            needsCleanup: false as const,
            result: {
              registered: true, attachment: view(record), ...refreshed,
              ...(!refreshed.error && publishError ? { error: publishError } : {}),
            },
          };
        });
        if (!outcome.needsCleanup) return outcome.result;
        cleanupAttempted = true;
        await cleanupStaleRecords();
      }
    },

    async update(actor: ProjectAttachmentActor, request: {
      rootMessageId: string; status: ProjectWorkstreamStatus; content?: string;
      progress?: number; remaining?: string; milestone?: string; expectedRevision?: number;
    }): Promise<ProjectAttachmentResult | { registered: true; cardSynced: boolean; project?: ProjectGroupState; error?: string }> {
      authorizeActor(actor);
      if (!['pending', 'in_progress', 'blocked', 'completed', 'failed'].includes(request.status)) {
        fail('invalid_workstream_status');
      }
      if (request.progress !== undefined && (!Number.isInteger(request.progress) || request.progress < 0 || request.progress > 100)) {
        fail('invalid_workstream_progress');
      }
      const projectContext = context(actor, deps.dataDir, 'deferred');
      const inline = projectContext.cardPublication !== 'deferred';
      return withRecordLock(projectAttachmentRecordPath(deps.dataDir, request.rootMessageId), async path => {
        const project = authorizeActor(actor);
        const record = readRecord(path, basename(path));
        if (!record) {
          // Ordinary non-imported dispatch workstream owned by this project coordinator.
          if (!id(request.rootMessageId, 'om_') || request.expectedRevision !== undefined) {
            fail('workstream_not_found');
          }
          const existingItem = project.workstreams.find(item => item.dispatchRoot === request.rootMessageId);
          if (!existingItem || existingItem.attachment) {
            fail('workstream_not_found');
          }
          const secret = deps.reportSecret();
          const reportAt = now();
          const content = cleanText(request.content, 1000) || '主控手工更新';
          const remaining = cleanText(request.remaining, 300) || undefined;
          const milestone = cleanText(request.milestone, 300) || undefined;
          await updateDispatchRegistry(registryPath, registry => {
            const current = authorizeActor(actor);
            if (current.createdAt !== project.createdAt) fail('project_generation_changed');
            const raw = registry[request.rootMessageId];
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('workstream_not_found');
            const entry = raw as Record<string, unknown>;
            if (entry.projectAttachmentOperationId !== undefined) fail('workstream_root_already_registered');
            const binding = verifyDispatchReportBinding(secret, request.rootMessageId, entry.reportBinding);
            if (!binding || binding.attachment || binding.targetLarkAppId !== actor.larkAppId || binding.targetChatId !== actor.chatId) {
              fail('workstream_not_found');
            }
          });
          let updated: ProjectGroupState | undefined;
          let cardError: string | undefined;
          try {
            updated = await deps.projectRun(projectContext, {
              action: 'report', dispatchRoot: request.rootMessageId,
              content, status: request.status, progress: request.progress, remaining, milestone,
            }, actorCommitGuard(actor, project.createdAt));
          } catch (error) {
            updated = deps.getProject(actor.chatId);
            const item = updated?.workstreams.find(item => item.dispatchRoot === request.rootMessageId);
            if (item?.status !== request.status || item.lastReport !== content
              || (request.progress !== undefined && item.progress !== request.progress)
              || item.remaining !== remaining) {
              throw error;
            }
            cardError = error instanceof Error ? error.message : String(error);
          }
          await updateDispatchRegistry(registryPath, registry => {
            authorizeActor(actor);
            const raw = registry[request.rootMessageId];
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
            recordDispatchLastReport(registry, request.rootMessageId, {
              status: request.status, content, at: reportAt,
            });
          });
          return { registered: true, cardSynced: inline && !cardError, project: updated, ...(cardError ? { error: cardError } : {}) };
        }
        if (record.phase !== 'active' || record.chatId !== actor.chatId
          || record.coordinatorLarkAppId !== actor.larkAppId
          || record.coordinatorOwnerKey !== actor.ownerKey || record.projectGeneration !== project.createdAt) {
          fail('workstream_not_found');
        }
        if (request.expectedRevision !== undefined && request.expectedRevision !== record.revision) {
          fail('attachment_revision_conflict');
        }
        let updated: ProjectGroupState | undefined;
        let cardError: string | undefined;
        const content = cleanText(request.content, 1000) || '主控手工更新';
        record.pendingReport = {
          sourceSessionId: record.source.sessionId, revision: record.revision,
          routeRevision: record.source.routeRevision,
          status: request.status, content, at: now(), progress: request.progress,
          remaining: cleanText(request.remaining, 300) || undefined,
        };
        saveRecord(path, record);
        try {
          updated = await deps.projectRun(projectContext, {
            action: 'report', dispatchRoot: request.rootMessageId,
            content,
            status: request.status, progress: request.progress,
            remaining: cleanText(request.remaining, 300) || undefined,
            milestone: cleanText(request.milestone, 300) || undefined,
          }, actorCommitGuard(actor, record.projectGeneration));
        } catch (error) {
          updated = deps.getProject(actor.chatId);
          const item = updated?.workstreams.find(item => item.dispatchRoot === request.rootMessageId);
          if (item?.status !== request.status || item.lastReport !== content
            || (request.progress !== undefined && item.progress !== request.progress)
            || item.remaining !== record.pendingReport.remaining) {
            throw error;
          }
          cardError = error instanceof Error ? error.message : String(error);
        }
        await updateDispatchRegistry(registryPath, registry => {
          authorizeActor(actor);
          const raw = registry[request.rootMessageId] as Record<string, unknown> | undefined;
          if (!raw || raw.projectAttachmentOperationId !== record.operationId) fail('workstream_root_already_registered');
          recordDispatchLastReport(registry, request.rootMessageId, {
            status: request.status, content, at: record.pendingReport!.at,
          });
        });
        delete record.pendingReport;
        saveRecord(path, record);
        return { registered: true, cardSynced: inline && !cardError, attachment: view(record), project: updated,
          ...(cardError ? { error: cardError } : {}) };
      });
    },

    async rename(actor: ProjectAttachmentActor, request: { rootMessageId: string; title: string }) {
      const project = authorizeActor(actor);
      if (!id(request.rootMessageId, 'om_')) fail('invalid_workstream_root');
      const title = cleanText(request.title, 80);
      if (!title || title === '子任务' || title === '子项目' || Array.from(title).length > 24) {
        fail('project_workstream_title_required');
      }
      if (!project.workstreams.some(item => item.dispatchRoot === request.rootMessageId)) fail('workstream_not_found');
      return withRecordLock(projectAttachmentRecordPath(deps.dataDir, request.rootMessageId), async path => {
        authorizeActor(actor);
        const record = readRecord(path, basename(path));
        if (record && (record.chatId !== actor.chatId || record.coordinatorLarkAppId !== actor.larkAppId
          || record.coordinatorOwnerKey !== actor.ownerKey || record.projectGeneration !== project.createdAt)) {
          fail('workstream_root_already_registered');
        }
        const secret = deps.reportSecret();
        await updateDispatchRegistry(registryPath, registry => {
          const current = authorizeActor(actor);
          if (current.createdAt !== project.createdAt) fail('project_generation_changed');
          const raw = registry[request.rootMessageId];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('workstream_root_unregistered');
          const entry = raw as Record<string, unknown>;
          const binding = verifyDispatchReportBinding(secret, request.rootMessageId, entry.reportBinding);
          if (!binding || binding.targetLarkAppId !== actor.larkAppId || binding.targetChatId !== actor.chatId) {
            fail('workstream_root_already_registered');
          }
          if (record && entry.projectAttachmentOperationId !== record.operationId) fail('workstream_root_already_registered');
          if (record) {
            // Intent precedes both projections. A crash after either write can
            // be repaired by status without inventing a new business task.
            record.title = title;
            record.pendingRename = true;
            record.pendingRenamePreviousTitle = current.workstreams
              .find(item => item.dispatchRoot === request.rootMessageId)?.title;
            record.updatedAt = now();
            saveRecord(path, record);
          }
          const { domain: _domain, ...payload } = binding;
          entry.title = title;
          entry.reportBinding = createDispatchReportBinding(secret, { ...payload, sourceName: title });
        });
        authorizeActor(actor);
        try {
          const renamed = await deps.projectRun(context(actor, deps.dataDir), {
            action: 'workstream_rename', dispatchRoot: request.rootMessageId, title,
          }, actorCommitGuard(actor, project.createdAt));
          if (record) {
            delete record.pendingRename;
            delete record.pendingRenamePreviousTitle;
            saveRecord(path, record);
          }
          return { cardSynced: true, project: renamed };
        } catch (error) {
          const after = deps.getProject(actor.chatId);
          if (after?.workstreams.find(item => item.dispatchRoot === request.rootMessageId)?.title !== title) throw error;
          if (record) {
            delete record.pendingRename;
            delete record.pendingRenamePreviousTitle;
            saveRecord(path, record);
          }
          return { cardSynced: false, project: after, error: error instanceof Error ? error.message : String(error) };
        }
      });
    },

    async reconcile(actor: ProjectAttachmentActor, request: { rootMessageId?: string } = {}) {
      const project = authorizeActor(actor);
      const isBatch = !request.rootMessageId;
      let roots: string[];
      if (request.rootMessageId) {
        roots = [request.rootMessageId];
      } else {
        const removed = await cleanupStaleRecords(actor.chatId);
        const seen = new Set<string>();
        roots = [];
        for (const record of scanJournalRecords(deps.dataDir)) {
          if (record.chatId !== actor.chatId || removed.has(record.rootMessageId) || seen.has(record.rootMessageId)) continue;
          seen.add(record.rootMessageId);
          roots.push(record.rootMessageId);
        }
      }
      const outcomes: (ProjectAttachmentView & {
        rootMessageId: string; phase: ProjectAttachmentRecord['phase'];
      })[] = [];
      const fatalBatchErrors = new Set([
        'unsafe_attachment_directory',
        'project_attachment_turn_stale',
        'source_owner_authorization_required',
        'project_attachment_actor_unproven',
        'project_mode_required',
        'project_coordinator_required',
        'project_not_found',
        'project_coordinator_mismatch',
        'project_generation_changed',
      ]);
      for (const root of roots) {
        try {
          await withRecordLock(projectAttachmentRecordPath(deps.dataDir, root), async path => {
            authorizeActor(actor);
            const record = readRecord(path, basename(path));
            if (!record || record.chatId !== actor.chatId
              || record.projectGeneration !== project.createdAt || record.coordinatorLarkAppId !== actor.larkAppId
              || record.coordinatorOwnerKey !== actor.ownerKey) return;
            const source = await deps.getSource(record.source.larkAppId, record.source.sessionId);
            const beforeApply = actorCommitGuard(actor, record.projectGeneration);
            beforeApply();
            let state: DispatchReportAttachment['state'] = 'unknown';
            if (source?.status === 'closed') state = 'closed';
            else if (source && sourceValid(source)) {
              if (source.chatId !== record.chatId || source.rootMessageId !== root
                || source.scope !== 'thread' || source.routeRevision !== record.source.routeRevision) state = 'moved';
              else if (source.status === 'active' && source.ownerKey === record.source.ownerKey
                && source.ordinary && source.reportCapability === record.source.reportCapability) {
                // Status may inspect/recover a partial write, but only an
                // explicit attach can activate a pending association.
                state = record.phase === 'pending' ? 'pending' : 'active';
              }
            }
            if (record.state !== state || record.coordinatorSessionId !== actor.sessionId) {
              record.state = state;
              record.coordinatorSessionId = actor.sessionId;
              record.updatedAt = now();
              saveRecord(path, record);
            }
            // Reconcile projections even if the authority is unchanged: a crash
            // between journal, registry and project must not leave a stale view.
            await writeRegistry(record, async () => beforeApply());
            if (record.pendingRename) {
              await mutateProjectGroup(deps.dataDir, record.chatId, current => {
                beforeApply();
                const item = current?.workstreams.find(item => item.dispatchRoot === root);
                if (!current || !item) fail('workstream_not_found');
                if (item.title === record.title) return current;
                if (item.title !== record.pendingRenamePreviousTitle) {
                  // A newer human title wins; don't replay the obsolete rename.
                  record.title = item.title;
                  return current;
                }
                item.title = record.title;
                item.updatedAt = now();
                current.revision += 1;
                current.updatedAt = now();
                return current;
              });
              beforeApply();
              delete record.pendingRename;
              delete record.pendingRenamePreviousTitle;
              saveRecord(path, record);
              await writeRegistry(record, async () => beforeApply());
            }
            if (record.pendingReport) {
              const intent = record.pendingReport;
              await updateDispatchRegistry(registryPath, registry => {
                beforeApply();
                const item = deps.getProject(actor.chatId)?.workstreams.find(item => item.dispatchRoot === root);
                const raw = registry[root] as Record<string, unknown> | undefined;
                if (!raw || raw.projectAttachmentOperationId !== record.operationId) fail('workstream_root_already_registered');
                if (intent.sourceSessionId === record.source.sessionId
                  && intent.revision === record.revision && intent.routeRevision === record.source.routeRevision
                  && item?.attachment?.sourceSessionId === intent.sourceSessionId
                  && item.attachment.revision === intent.revision
                  && item.status === intent.status && item.lastReport === intent.content
                  && (intent.progress === undefined || item.progress === intent.progress)
                  && item.remaining === intent.remaining) {
                  recordDispatchLastReport(registry, root, intent);
                }
              });
              // Whether committed or superseded, never replay the business write.
              beforeApply();
              delete record.pendingReport;
              saveRecord(path, record);
            }
            if (deps.getProject(actor.chatId)?.workstreams.some(item => item.dispatchRoot === root)) {
              await updateProjectAttachment(record, true, beforeApply, source?.botName);
            } else if (record.phase === 'active') {
              fail('workstream_not_found');
            }
            outcomes.push({ ...view(record), rootMessageId: root, phase: record.phase });
          });
        } catch (error) {
          if (!isBatch || (error instanceof Error && fatalBatchErrors.has(error.message))) {
            throw error;
          }
          // Isolate per-record corruption, missing workstream, or registry conflict during batch reconciliation.
        }
      }
      const refreshed = outcomes.length ? await projectRefresh(actor) : { cardSynced: true, project };
      return { attachments: outcomes, ...refreshed };
    },

    /** A source daemon observed an existing source leave/close/change lifetime.
     * This method may only DOWNGRADE an existing association. It cannot claim a
     * new source, revive a moved attachment or change coordinator authority. */
    async observe(source: ProjectAttachmentSource): Promise<string[]> {
      if (!id(source.sessionId) || !id(source.larkAppId, 'cli_')) return [];
      const candidates = scanJournalRecords(deps.dataDir);
      const projectChats = new Set<string>();
      for (const candidate of candidates) {
        if (candidate.source.sessionId !== source.sessionId
          || candidate.source.larkAppId !== source.larkAppId) continue;
        try {
          await withRecordLock(projectAttachmentRecordPath(deps.dataDir, candidate.rootMessageId), async path => {
            const record = readRecord(path, basename(path));
            if (!record || record.source.sessionId !== source.sessionId
              || record.source.larkAppId !== source.larkAppId) return;
            const project = deps.getProject(record.chatId);
            if (!project || project.createdAt !== record.projectGeneration
              || project.larkAppId !== record.coordinatorLarkAppId) {
              if (project && project.createdAt !== record.projectGeneration) {
                await removeStaleRecordUnderLock(path, record);
              }
              return;
            }
            const current = await deps.getSource(source.larkAppId, source.sessionId) ?? source;
            let state: DispatchReportAttachment['state'] = record.state;
            if (current.status === 'closed') state = 'closed';
            else if (!sourceValid(current)) state = 'unknown';
            else if (current.chatId !== record.chatId || current.rootMessageId !== record.rootMessageId
              || current.scope !== 'thread' || current.routeRevision !== record.source.routeRevision) state = 'moved';
            else if (current.status !== 'active' || current.ownerKey !== record.source.ownerKey
              || !current.ordinary || current.reportCapability !== record.source.reportCapability) state = 'unknown';
            if (state !== record.state) {
              // This never changes moved/closed/unknown back to active.
              record.state = state;
              record.updatedAt = now();
              saveRecord(path, record);
            }
            await writeRegistry(record);
            const latestProject = deps.getProject(record.chatId);
            if (!latestProject || latestProject.createdAt !== record.projectGeneration
              || latestProject.larkAppId !== record.coordinatorLarkAppId) return;
            if (latestProject.workstreams.some(item => item.dispatchRoot === record.rootMessageId)) {
              await updateProjectAttachment(record, false, undefined, current.botName);
            } else if (record.phase === 'active') {
              // Journal and registry are already downgraded; skip missing project row
              // so other healthy groups for this source still complete downgrade.
              return;
            }
            const mode = deps.getMode(record.chatId);
            if (mode?.mode === 'project' && mode.coordinatorAppId === record.coordinatorLarkAppId) {
              projectChats.add(record.chatId);
            }
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'unsafe_attachment_directory') throw error;
          // Isolate per-record errors so healthy project groups still receive downgrades.
        }
      }
      // The daemon feeds these groups into runtime sync so association events
      // share the same PATCH budget as task events and periodic ticks.
      return [...projectChats];
    },
  };
}
