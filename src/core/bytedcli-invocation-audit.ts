import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { BytedcliAuditRecord } from './bytedcli-broker-audit.js';
import { parseBytedcliUpstreamDiagnostics } from '../cli/bytedcli-exec-protocol.js';
import { bytedcliAuditCommitLockRoot, bytedcliAuditDataDirFromRoot, withBytedcliAuditCommitLockSync, withBytedcliAuditLocksSync } from './bytedcli-audit-lock.js';
import type { FileLockOptions } from '../utils/file-lock.js';

export function bytedcliInvocationRoot(dataDir: string, sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId) || sessionId === '.' || sessionId === '..') throw new Error('invalid_audit_session');
  return join(dataDir, 'bytedcli-audit', sessionId);
}

export function existingBytedcliAuditRoot(root: string): string | undefined {
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || process.getuid && stat.uid !== process.getuid()) throw new Error('unsafe_audit_root');
    return realpathSync(root);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** A sandbox grants only its own pre-created observation directory. */
export function existingBytedcliInvocationRoot(dataDir: string, sessionId: string): string | undefined {
  return existingBytedcliAuditRoot(bytedcliInvocationRoot(dataDir, sessionId));
}

/** Every sandbox grants this same pair: its own evidence plus the shared lock. */
export function existingBytedcliAuditSandboxRoots(dataDir: string, sessionId: string): string[] {
  const own = existingBytedcliInvocationRoot(dataDir, sessionId);
  if (!own) return [];
  return [own, existingBytedcliAuditRoot(bytedcliAuditCommitLockRoot(dataDir))]
    .filter((root): root is string => root !== undefined);
}

export interface BytedcliInvocationRecord {
  readonly schema: 'botmux.bytedcli-invocation.v1';
  readonly phase: 'intent' | 'result'; readonly requestId: string; readonly botAppId: string;
  readonly sessionId: string; readonly turnId?: string; readonly timestamp: string;
  readonly command: readonly string[]; readonly executionMode: 'mixed' | 'user' | 'native';
  readonly executionIdentity: 'machine' | 'actor' | 'none'; readonly actorOpenId?: string; readonly actorUnionId?: string;
  readonly accountUsername?: string; readonly accountEmail?: string; readonly accountFingerprint?: string;
  readonly configRevision?: string;
  readonly source?: string; readonly outcome?: string; readonly success?: boolean | null;
  readonly dispatched?: boolean; readonly exitCode?: number; readonly signal?: string; readonly durationMs?: number;
  readonly errorCode?: string;
}
export interface BytedcliInvocationIo {
  readonly writeFileSync: typeof writeFileSync;
  readonly fsyncSync: typeof fsyncSync;
}
const nodeInvocationIo: BytedcliInvocationIo = { writeFileSync, fsyncSync };

const invocationKeys = new Set(['schema', 'phase', 'requestId', 'botAppId', 'sessionId', 'turnId', 'timestamp', 'command',
  'executionMode', 'executionIdentity', 'actorOpenId', 'actorUnionId', 'accountUsername', 'accountEmail', 'accountFingerprint','configRevision',
  'source', 'outcome', 'success', 'dispatched', 'exitCode', 'signal', 'durationMs', 'errorCode']);
const optionalStringKeys = ['turnId', 'actorOpenId', 'actorUnionId', 'accountUsername', 'accountEmail', 'accountFingerprint',
  'configRevision', 'source', 'outcome', 'errorCode', 'signal'] as const;
const optionalNumberKeys = ['exitCode', 'durationMs'] as const;
/** Scalar fields must stay primitives: a nested object/array would be persisted
 * and later crash a React child render in the audit page. */
function hasValidScalarFields(record: Record<string, unknown>): boolean {
  for (const key of optionalStringKeys) {
    const value = record[key];
    if (value !== undefined && value !== null && typeof value !== 'string') return false;
  }
  for (const key of optionalNumberKeys) {
    const value = record[key];
    if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  }
  if (record.success !== undefined && record.success !== null && typeof record.success !== 'boolean') return false;
  if (record.dispatched !== undefined && typeof record.dispatched !== 'boolean') return false;
  return true;
}
const criticalStringKeys = ['requestId', 'botAppId', 'sessionId', 'timestamp', 'phase'] as const;
const executionModes = new Set(['mixed', 'user', 'native']);
const executionIdentities = new Set(['machine', 'actor', 'none']);
/** Normalize a folded/legacy row into a render-safe shape. Returns null when a
 * critical field has the wrong type so the corrupt row is dropped rather than
 * reaching React (which throws on object children) or `.join`. Always runs —
 * an early return on valid optional scalars previously skipped command checks. */
function sanitizeInvocationRow<T extends Record<string, unknown>>(row: T): (T & Record<string, unknown>) | null {
  const clean: Record<string, unknown> = { ...row };
  for (const key of criticalStringKeys) {
    const value = clean[key];
    if (value !== undefined && value !== null && typeof value !== 'string') return null;
  }
  // timestamp drives Date rendering and the sort comparator; a missing one is
  // not render-safe, so drop the row rather than throw during sorting.
  if (typeof clean.timestamp !== 'string') return null;
  const mode = clean.executionMode;
  if (mode !== undefined && mode !== null) {
    if (typeof mode !== 'string') return null;
    if (!executionModes.has(mode)) clean.executionMode = 'native';
  }
  const identity = clean.executionIdentity;
  if (identity !== undefined && identity !== null) {
    if (typeof identity !== 'string') return null;
    if (!executionIdentities.has(identity)) clean.executionIdentity = 'none';
  }
  for (const key of optionalStringKeys) {
    const value = clean[key];
    if (value !== undefined && value !== null && typeof value !== 'string') delete clean[key];
  }
  for (const key of optionalNumberKeys) {
    const value = clean[key];
    if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) delete clean[key];
  }
  if (clean.success !== undefined && clean.success !== null && typeof clean.success !== 'boolean') delete clean.success;
  if (clean.dispatched !== undefined && typeof clean.dispatched !== 'boolean') delete clean.dispatched;
  // The audit page calls row.command.join(' '); a malformed non-string[] from a
  // hand-edited legacy journal must become an empty list, never an object.
  if (!Array.isArray(clean.command) || !clean.command.every(value => typeof value === 'string')) clean.command = [];
  return clean as T & Record<string, unknown>;
}
function validInvocation(record: BytedcliInvocationRecord): boolean {
  return !!record && record.schema === 'botmux.bytedcli-invocation.v1'
    && Object.keys(record).every(key => invocationKeys.has(key))
    && hasValidScalarFields(record as unknown as Record<string, unknown>)
    && ['intent', 'result'].includes(record.phase) && ['mixed', 'user', 'native'].includes(record.executionMode)
    && ['machine', 'actor', 'none'].includes(record.executionIdentity)
    && typeof record.sessionId === 'string' && typeof record.requestId === 'string' && typeof record.botAppId === 'string'
    && typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))
    && Array.isArray(record.command) && record.command.length <= 32
    && record.command.every(value => typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value))
    && Object.values(record).every(value => typeof value !== 'string' || value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value))
    && (record.success === undefined || record.success === null || typeof record.success === 'boolean')
    && (record.dispatched === undefined || typeof record.dispatched === 'boolean');
}
/** The launcher already creates and syncs the physical root before sandboxing.
 * An in-session append only needs access to that private root and its records. */
function ensureInvocationDirectory(path: string, syncParent = false, sync: typeof fsyncSync = fsyncSync): void {
  if (!isAbsolute(path)) throw new Error('unsafe_audit_root');
  let created = false;
  try { mkdirSync(path, { mode: 0o700 }); created = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || process.getuid && stat.uid !== process.getuid()) throw new Error('unsafe_audit_root');
  if (created || syncParent) {
    const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { sync(parent); } finally { closeSync(parent); }
  }
}

/** Session-local observation, distinct from the broker's host-authority journal. */
export function appendBytedcliInvocation(root: string, record: BytedcliInvocationRecord, io: BytedcliInvocationIo = nodeInvocationIo,
  commitDataDir: string | undefined = process.env.SESSION_DATA_DIR, requireExistingCommitRoot = false,
  lockOptions: Pick<FileLockOptions, 'maxWaitMs'> = {}): void {
  // The governed wrapper may run under a stripped env without SESSION_DATA_DIR;
  // recover the dataDir from the fixed `<dataDir>/bytedcli-audit/<session>` layout
  // so the global commit lock stays addressable and the wrapper keeps working.
  const effectiveDataDir = commitDataDir ?? bytedcliAuditDataDirFromRoot(root);
  if (!effectiveDataDir) throw new Error('unsafe_audit_data_root');
  const canonicalCommitDataDir = realpathSync(effectiveDataDir);
  if (requireExistingCommitRoot && !existingBytedcliAuditRoot(bytedcliAuditCommitLockRoot(canonicalCommitDataDir)))
    throw new Error('unsafe_audit_commit_root');
  if (!validInvocation(record)) throw new Error('unsafe_audit_record');
  const bytes = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(bytes) > 16 * 1024) throw new Error('audit_record_limit');
  ensureInvocationDirectory(root, false, io.fsyncSync);
  const records = join(root, 'records');
  // The dataDir lock also covers newly-created sibling roots; the per-root lock
  // is inside the existing sandbox bind. Registration holds both through its
  // final evidence scan and bots.json rename.
  withBytedcliAuditCommitLockSync(canonicalCommitDataDir, () => withBytedcliAuditLocksSync([root], () => {
    ensureInvocationDirectory(records, true, io.fsyncSync);
    const id = randomUUID(), pending = join(records, id + '.pending');
    const fd = openSync(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { io.writeFileSync(fd, bytes); io.fsyncSync(fd); renameSync(pending, join(records, id + '.json')); }
    finally { closeSync(fd); }
    const directory = openSync(records, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { io.fsyncSync(directory); } finally { closeSync(directory); }
  }, lockOptions), { ...lockOptions, requireExistingRoot: requireExistingCommitRoot });
}

function readRecords(root: string): unknown[] {
  let names: string[];
  try { names = readdirSync(join(root, 'records')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') names = []; else throw error; }
  const records: unknown[] = [];
  for (const name of names) {
    if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
    const fd = openSync(join(root, 'records', name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 16 * 1024) continue;
      try { records.push(JSON.parse(readFileSync(fd, 'utf8'))); } catch { /* A malformed record does not hide healthy history. */ }
    } finally { closeSync(fd); }
  }
  // Pre-existing broker history is read only; new writes never touch its tail.
  try {
    for (const line of readFileSync(join(root, 'audit.jsonl'), 'utf8').split('\n')) {
      try { records.push(JSON.parse(line)); } catch { /* ignore the uncommitted tail */ }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return records;
}

export interface BytedcliAuditQuery {
  readonly sessionId?: string; readonly botAppId?: string; readonly identity?: 'machine' | 'actor' | 'none';
  readonly success?: boolean | null; readonly limit?: number | null;
  /** Host-only complete scans use null; public endpoints retain their limits. */
  readonly from?: string; readonly to?: string;
}

export interface BytedcliInvocationView extends BytedcliInvocationRecord {
  readonly invocationId?: string;
  readonly startedAt?: string;
  readonly operationId?: string;
  readonly effect?: BytedcliAuditRecord['effect'];
  readonly failureCode?: string;
  readonly upstream?: BytedcliAuditRecord['upstream'];
}
function safeInvocationUpstream(raw: unknown): BytedcliAuditRecord['upstream'] {
  if (raw === undefined) return undefined;
  try { return parseBytedcliUpstreamDiagnostics(raw); } catch { return undefined; }
}

/** Fold intent/result and any later refusal into one row for each actual dispatch. */
export function queryBytedcliInvocations(roots: readonly string[], query: BytedcliAuditQuery = {}): BytedcliInvocationView[] {
  type Ranked = { row: BytedcliInvocationView; rank: number };
  const folded = new Map<string, Ranked & { execution?: Ranked }>();
  for (const root of roots) for (const raw of readRecords(root)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as BytedcliAuditRecord & Partial<BytedcliInvocationRecord>;
    if (!['intent', 'result'].includes(record.phase) || typeof record.requestId !== 'string'
      || typeof record.sessionId !== 'string' || typeof record.timestamp !== 'string') continue;
    const native = record.schema === 'botmux.bytedcli-invocation.v1';
    if (native && !validInvocation(record as BytedcliInvocationRecord)) continue;
    let row: BytedcliInvocationView = native ? record as BytedcliInvocationRecord : {
      schema: 'botmux.bytedcli-invocation.v1', phase: record.phase, requestId: record.requestId,
      botAppId: record.botAppId, sessionId: record.sessionId, turnId: record.turnId, timestamp: record.timestamp,
      command: record.command ?? [record.operationId], executionMode: 'mixed',
      executionIdentity: record.executionIdentity ?? (record.source === 'machine' ? 'machine' : 'actor'),
      actorOpenId: record.actorOpenId, actorUnionId: record.actorUnionId,
      accountUsername: record.accountUsername, accountEmail: record.accountEmail, accountFingerprint: record.accountFingerprint,configRevision:record.configRevision,
      source: record.source, outcome: record.outcome,
      success: record.phase === 'intent' || record.outcome === 'write_outcome_unknown' ? null
        : record.success ?? record.outcome === 'completed',
      dispatched: record.dispatched, exitCode: record.exitCode, durationMs: record.durationMs, errorCode: record.errorCode,
      operationId: typeof record.operationId === 'string' ? record.operationId : undefined,
      effect: ['read', 'write', 'unknown', 'help', 'auth'].includes(record.effect) ? record.effect : undefined,
      failureCode: typeof record.failureCode === 'string' ? record.failureCode : undefined,
      upstream: safeInvocationUpstream(record.upstream),
    };
    const key = JSON.stringify(native ? ['session', record.botAppId, record.sessionId, record.requestId]
      : [record.daemonBootId, record.botAppId, record.sessionId, record.workerGeneration, record.dispatchAttempt,
        record.turnId, record.identityTurnId, record.requestId]);
    row = { ...row, invocationId: key, startedAt: record.timestamp };
    const rank = record.phase === 'intent' ? 0 : record.resultRevision ?? 1;
    const previous = folded.get(key);
    const execution = !native && rank < 3 ? { row, rank } : undefined;
    if (!previous) folded.set(key, { row, rank, execution });
    else {
      const winner = rank > previous.rank || rank === previous.rank && row.timestamp > previous.row.timestamp ? { row, rank } : previous;
      const other = winner === previous ? row : previous.row;
      const actual = execution && (!previous.execution || execution.rank >= previous.execution.rank) ? execution : previous.execution;
      folded.set(key, { ...winner, execution: actual, row: { ...winner.row,
        startedAt: Date.parse(row.startedAt!) < Date.parse(previous.row.startedAt!) ? row.startedAt : previous.row.startedAt,
        operationId: winner.row.operationId ?? other.operationId,
        effect: winner.row.effect ?? other.effect,
        failureCode: winner.row.failureCode ?? other.failureCode,
        upstream: winner.row.upstream ?? other.upstream,
        accountUsername: winner.row.accountUsername ?? other.accountUsername,
        accountEmail: winner.row.accountEmail ?? other.accountEmail,
        configRevision: winner.row.configRevision ?? other.configRevision,
        actorOpenId: winner.row.actorOpenId ?? other.actorOpenId, actorUnionId: winner.row.actorUnionId ?? other.actorUnionId,
        ...(winner.rank === 3 && actual ? { source: actual.row.source, dispatched: actual.row.dispatched,
          executionIdentity: actual.row.executionIdentity, accountFingerprint: actual.row.accountFingerprint } : {}) } });
    }
  }
  const sanitized: BytedcliInvocationView[] = [];
  for (const { row } of folded.values()) {
    const candidate = row.phase === 'intent' ? { ...row, outcome: 'unknown', success: null } : row;
    const clean = sanitizeInvocationRow(candidate as unknown as Record<string, unknown>);
    if (clean) sanitized.push(clean as unknown as BytedcliInvocationView);
  }
  return sanitized
    .filter(row => (query.sessionId === undefined || row.sessionId === query.sessionId)
      && (query.botAppId === undefined || row.botAppId === query.botAppId)
      && (query.identity === undefined || row.executionIdentity === query.identity)
      && (query.from === undefined || Date.parse(row.startedAt ?? row.timestamp) >= Date.parse(query.from))
      && (query.to === undefined || Date.parse(row.startedAt ?? row.timestamp) < Date.parse(query.to))
      && (query.success === undefined || (query.success === null ? row.success == null : row.success === query.success)))
    .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? '')
      || String(a.requestId ?? '').localeCompare(String(b.requestId ?? '')))
    .slice(0, query.limit === null ? undefined : query.limit ?? 100);
}
