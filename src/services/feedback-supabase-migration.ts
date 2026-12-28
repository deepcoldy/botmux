import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { atomicWriteFile } from '../utils/atomic-write.js';
import { withFileLock, FileLockTimeoutError } from '../utils/file-lock.js';
import type { FeedbackStorageConfig, FeedbackStorageTarget, SupabaseTarget } from './feedback-storage-types.js';
import { readFeedbackStorageConfig, readFeedbackStorageSecret, readPostgresCredential } from './feedback-storage-config.js';
import { FEEDBACK_SQLITE_SCHEMA_VERSION, FEEDBACK_TABLES } from './feedback-tables.js';
import { beginFeedbackMaintenance, currentFeedbackMaintenance, inspectFeedbackMaintenance, freezeFeedbackSource,
  retireFeedbackSource, restoreFeedbackSource, releaseFeedbackMaintenance, cancelFeedbackMaintenance } from './feedback-maintenance.js';
import { canonicalFeedbackRow, createFeedbackSnapshot, feedbackRows, workingFeedbackSnapshot } from './feedback-snapshot.js';
import { validateRecoveryDecision, recoveryAcknowledged, webhookRecoveryFingerprint, type RecoveryDecision } from './feedback-recovery.js';
import { openDatabaseSync, type DatabaseSyncLike } from './sqlite-compat.js';
import type { SupabaseFeedbackClient } from './feedback-supabase-store.js';

type Row = Record<string, unknown>;
const optionalTables = ['feedback_event_stream', 'feedback_event_stream_counter'] as const;
type Table = typeof FEEDBACK_TABLES[number] | typeof optionalTables[number];
const ALL_TABLES: readonly Table[] = [...FEEDBACK_TABLES, ...optionalTables];
const ALL_TABLES_SET = new Set<string>(ALL_TABLES);
const VALID_PHASES = new Set<string>([
  'preflight', 'draining', 'frozen', 'snapshot', 'importing', 'verifying', 'retiring',
  'activating', 'complete', 'blocked', 'cancelling', 'cancelled',
]);
const VALID_PENDING_OPERATIONS = new Set<string>(['prepare', 'import', 'retire', 'activate']);
const INTEGER_COLUMNS = new Set<string>(['duration_ms', 'next_attempt_at', 'claimed_at', 'feedback_order', 'sequence', 'value']);
const DANGEROUS_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const SCHEMA_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const CANONICAL_INTEGER_PATTERN = /^-?(?:0|[1-9][0-9]*)$/;
const MAX_STATE_FILE_BYTES = 1024 * 1024;
// source.json is a full export of every feedback table, so the bound must stay
// above realistic databases (a few hundred MB of serialized rows on a busy
// deployment). It remains a corruption/abnormal-growth guard, not a migration
// size limit; streaming snapshot reads are a separate follow-up.
const MAX_SNAPSHOT_FILE_BYTES = 1024 * 1024 * 1024;
const SNAPSHOT_PAGE_SIZE = 500;
const MAX_SNAPSHOT_PAGES = 10_000;

type Phase = 'preflight' | 'draining' | 'frozen' | 'snapshot' | 'importing' | 'verifying' | 'retiring'
  | 'activating' | 'complete' | 'blocked' | 'cancelling' | 'cancelled';
interface PendingOperation {
  operation: 'prepare' | 'import' | 'retire' | 'activate';
  table?: Table;
  offset?: number;
  count?: number;
}
export interface SupabaseFeedbackMigration {
  migrationId: string;
  requestId: string;
  phase: Phase;
  expectedGeneration: number;
  sourceInstanceId: string;
  source: FeedbackStorageTarget;
  sourceConfig: FeedbackStorageConfig;
  configFingerprint: string;
  sourceFreezeId: string;
  target: { backend: 'supabase'; supabase: SupabaseTarget };
  sourceFingerprint?: string;
  snapshotPath?: string;
  sqliteSnapshotPath?: string;
  sourceMeta?: Row;
  sourceIdentity?: { dev: number; ino: number };
  pending?: PendingOperation;
  imported: Partial<Record<Table, number>>;
  verified?: boolean;
  sourceRetired?: boolean;
  targetGeneration?: number;
  snapshotInvalidated?: boolean;
  blockers: string[];
  cancellation?: RecoveryDecision & { at: string };
}
interface Snapshot {
  version: 1;
  instanceId: string;
  configFingerprint: string;
  sourceMeta: Row;
  tables: Partial<Record<Table, Row[]>>;
}
const terminal = (job: SupabaseFeedbackMigration) => job.phase === 'complete' || job.phase === 'cancelled';
const identityPattern = /^[A-Za-z0-9_-]{1,100}$/;
const hash = (value: string | Buffer) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const stable = (value: unknown): string => JSON.stringify(value, (_key, child) => child && typeof child === 'object' && !Array.isArray(child)
  ? Object.fromEntries(Object.entries(child).sort(([left], [right]) => left.localeCompare(right))) : child);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasDangerousKeys(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
      continue;
    }
    const record = current as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      if (DANGEROUS_KEYS.has(key)) return true;
      const child = record[key];
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return false;
}

function assertValidSchemaIdentifier(schema: unknown): asserts schema is string {
  if (typeof schema !== 'string' || !SCHEMA_IDENTIFIER_PATTERN.test(schema)) {
    throw new Error('feedback_storage_schema_invalid');
  }
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isBlockedIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a >= 224 && a <= 239) return true; // 224.0.0.0/4
  if (a >= 240) return true; // 240.0.0.0/4
  return false;
}

function parseIpv6(host: string): Uint16Array | undefined {
  if (!host || host.includes('%')) return undefined;
  let normalized = host;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!ipv4) return undefined;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const parseGroup = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const groups = segment.split(':');
    const values: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
      values.push(parseInt(group, 16));
    }
    return values;
  };
  const left = parseGroup(halves[0]);
  if (!left) return undefined;
  if (halves.length === 1) {
    if (left.length !== 8) return undefined;
    return Uint16Array.from(left);
  }
  const right = parseGroup(halves[1]);
  if (!right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return Uint16Array.from([...left, ...new Array<number>(missing).fill(0), ...right]);
}

function isBlockedIpv6(hextets: Uint16Array): boolean {
  const allZeroPrefix5 = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0;
  if (allZeroPrefix5 && hextets[5] === 0 && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) return true; // :: and ::1
  if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((hextets[0] & 0xff00) === 0xff00) return true; // ff00::/8
  if (allZeroPrefix5 && hextets[5] === 0xffff) { // ::ffff:0:0/96
    return isBlockedIpv4([
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ]);
  }
  return false;
}

export function assertSafeSupabaseTargetUrl(rawUrl: unknown): void {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048) {
    throw new Error('feedback_supabase_target_url_unsafe');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('feedback_supabase_target_url_unsafe');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('feedback_supabase_target_url_unsafe');
  }
  let host = parsed.hostname.toLowerCase();
  const bracketedIpv6 = host.startsWith('[') && host.endsWith(']');
  if (bracketedIpv6) {
    host = host.slice(1, -1);
  } else {
    host = host.replace(/\.+$/, '');
  }
  if (!host) throw new Error('feedback_supabase_target_url_unsafe');
  if (host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host.endsWith('.metadata.goog')) {
    throw new Error('feedback_supabase_target_url_unsafe');
  }
  if (bracketedIpv6 || host.includes(':')) {
    const ipv6 = parseIpv6(host);
    if (!ipv6 || isBlockedIpv6(ipv6)) {
      throw new Error('feedback_supabase_target_url_unsafe');
    }
    return;
  }
  const ipv4 = parseIpv4(host);
  if (ipv4 && isBlockedIpv4(ipv4)) {
    throw new Error('feedback_supabase_target_url_unsafe');
  }
}

async function openValidatedSupabaseClient(dataDir: string, target: SupabaseTarget): Promise<SupabaseFeedbackClient> {
  assertSafeSupabaseTargetUrl(target?.url);
  assertValidSchemaIdentifier(target?.schema);
  const { openSupabaseFeedbackClient } = await import('./feedback-supabase-store.js');
  return openSupabaseFeedbackClient(dataDir, target);
}

async function directory(dataDir: string, create = true): Promise<string> {
  if (create) await mkdir(dataDir, { recursive: true });
  const root = await realpath(dataDir);
  const path = join(root, 'feedback-supabase-migrations');
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  if (await realpath(path) !== path) throw new Error('feedback_migration_directory_invalid');
  if (create) await chmod(path, 0o700);
  return path;
}
function jobPath(root: string, identity: string): string {
  if (!identityPattern.test(identity)) throw new Error('feedback_migration_id_invalid');
  return join(root, `${identity}.json`);
}
async function privateRead(path: string, maxBytes = MAX_STATE_FILE_BYTES): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > maxBytes) {
      throw new Error('feedback_migration_file_invalid');
    }
    const content = await handle.readFile();
    if (content.byteLength > maxBytes) throw new Error('feedback_migration_file_invalid');
    return content;
  } finally { await handle.close(); }
}
async function save(dataDir: string, job: SupabaseFeedbackMigration): Promise<void> {
  await atomicWriteFile(jobPath(await directory(dataDir), job.migrationId), JSON.stringify(job), {
    mode: 0o600, durable: true, followTargetSymlink: false,
  });
}
function validatePending(pending: unknown): pending is PendingOperation {
  if (!isPlainObject(pending)) return false;
  if (typeof pending.operation !== 'string' || !VALID_PENDING_OPERATIONS.has(pending.operation)) return false;
  if (pending.operation === 'import') {
    if (typeof pending.table !== 'string' || !ALL_TABLES_SET.has(pending.table)) return false;
    if (typeof pending.offset !== 'number' || !Number.isSafeInteger(pending.offset) || pending.offset < 0) return false;
    if (typeof pending.count !== 'number' || !Number.isSafeInteger(pending.count) || pending.count <= 0) return false;
    return true;
  }
  return pending.table === undefined && pending.offset === undefined && pending.count === undefined;
}
export async function getSupabaseFeedbackMigration(dataDir: string, identity: string): Promise<SupabaseFeedbackMigration> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await privateRead(jobPath(await directory(dataDir, false), identity), MAX_STATE_FILE_BYTES)).toString());
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('feedback_migration_state_invalid');
    throw error;
  }
  if (!isPlainObject(parsed) || hasDangerousKeys(parsed)) throw new Error('feedback_migration_state_invalid');
  const job = parsed as unknown as SupabaseFeedbackMigration;
  if (!isPlainObject(job.target) || job.target.backend !== 'supabase' || !isPlainObject(job.target.supabase)
    || !isPlainObject(job.source) || !['sqlite', 'postgresql'].includes(job.source.backend)) {
    throw new Error('feedback_migration_state_invalid');
  }
  assertValidSchemaIdentifier(job.target.supabase.schema);
  if (job.source.backend === 'postgresql') {
    if (!isPlainObject(job.source.postgres)) throw new Error('feedback_migration_state_invalid');
    assertValidSchemaIdentifier(job.source.postgres.schema);
  }
  if (job.migrationId !== identity || typeof job.sourceFreezeId !== 'string' || !identityPattern.test(job.sourceFreezeId)
    || !isPlainObject(job.sourceConfig) || !Array.isArray(job.blockers)
    || job.blockers.some(blocker => typeof blocker !== 'string')
    || !isPlainObject(job.imported)
    || !VALID_PHASES.has(job.phase)
    || typeof job.requestId !== 'string' || !job.requestId.trim() || job.requestId.length > 128
    || typeof job.sourceInstanceId !== 'string' || !job.sourceInstanceId
    || typeof job.expectedGeneration !== 'number' || !Number.isSafeInteger(job.expectedGeneration) || job.expectedGeneration < 0
    || typeof job.configFingerprint !== 'string'
    || typeof job.target.supabase.url !== 'string' || typeof job.target.supabase.keyRef !== 'string'
    || typeof job.target.supabase.requestTimeoutMs !== 'number' || !Number.isSafeInteger(job.target.supabase.requestTimeoutMs)
    || hash(stable(job.sourceConfig)) !== job.configFingerprint
    || stable(job.sourceConfig.active) !== stable(job.source) || stable(job.sourceConfig.candidate) !== stable(job.target)
    || job.sourceConfig.instanceId !== job.sourceInstanceId || job.sourceConfig.generation !== job.expectedGeneration) {
    throw new Error('feedback_migration_state_invalid');
  }
  for (const [table, count] of Object.entries(job.imported)) {
    if (!ALL_TABLES_SET.has(table) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error('feedback_migration_state_invalid');
    }
  }
  if (job.pending !== undefined && !validatePending(job.pending)) throw new Error('feedback_migration_state_invalid');
  if (job.sourceIdentity !== undefined && (!isPlainObject(job.sourceIdentity)
    || typeof job.sourceIdentity.dev !== 'number' || !Number.isSafeInteger(job.sourceIdentity.dev) || job.sourceIdentity.dev < 0
    || typeof job.sourceIdentity.ino !== 'number' || !Number.isSafeInteger(job.sourceIdentity.ino) || job.sourceIdentity.ino < 0)) {
    throw new Error('feedback_migration_state_invalid');
  }
  if ((job.sourceFingerprint !== undefined && (typeof job.sourceFingerprint !== 'string' || !job.sourceFingerprint))
    || (job.snapshotPath !== undefined && (typeof job.snapshotPath !== 'string' || !job.snapshotPath))
    || (job.sqliteSnapshotPath !== undefined && (typeof job.sqliteSnapshotPath !== 'string' || !job.sqliteSnapshotPath))
    || (job.sourceMeta !== undefined && !isPlainObject(job.sourceMeta))
    || (job.verified !== undefined && typeof job.verified !== 'boolean')
    || (job.sourceRetired !== undefined && typeof job.sourceRetired !== 'boolean')
    || (job.snapshotInvalidated !== undefined && typeof job.snapshotInvalidated !== 'boolean')
    || (job.targetGeneration !== undefined && (typeof job.targetGeneration !== 'number' || !Number.isSafeInteger(job.targetGeneration) || job.targetGeneration < 0))) {
    throw new Error('feedback_migration_state_invalid');
  }
  if (job.cancellation !== undefined && (!isPlainObject(job.cancellation)
    || job.cancellation.confirmed !== true
    || typeof job.cancellation.actor !== 'string'
    || typeof job.cancellation.reason !== 'string'
    || typeof job.cancellation.evidence !== 'string'
    || typeof job.cancellation.at !== 'string')) {
    throw new Error('feedback_migration_state_invalid');
  }
  return job;
}
export async function listSupabaseFeedbackMigrations(dataDir: string): Promise<SupabaseFeedbackMigration[]> {
  let root: string;
  try { root = await directory(dataDir, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return Promise.all((await readdir(root)).filter(name => name.endsWith('.json')).sort()
    .map(name => getSupabaseFeedbackMigration(dataDir, name.slice(0, -5))));
}
async function locked<Result>(dataDir: string, operation: () => Promise<Result>): Promise<Result> {
  const root = await directory(dataDir);
  const legacy = join(await realpath(dataDir), 'feedback-migrations');
  await mkdir(legacy, { recursive: true, mode: 0o700 });
  if (await realpath(legacy) !== legacy) throw new Error('feedback_migration_directory_invalid');
  try {
    return await withFileLock(join(legacy, 'operation'), () => withFileLock(join(legacy, 'runner'),
      () => withFileLock(join(root, 'operation'), operation, { maxWaitMs: 1000 }), { maxWaitMs: 1000 }), { maxWaitMs: 1000 });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) throw new Error('feedback_migration_busy_retry');
    throw error;
  }
}
async function overlap(dataDir: string, identity?: string): Promise<void> {
  const { listFeedbackMigrations } = await import('./feedback-migration.js');
  if ((await listFeedbackMigrations(dataDir)).some(job => !['complete', 'cancelled'].includes(job.phase))
    || (await listSupabaseFeedbackMigrations(dataDir)).some(job => job.migrationId !== identity && !terminal(job))) {
    throw new Error('feedback_migration_conflict');
  }
  const control = currentFeedbackMaintenance(dataDir);
  if (control && control.state !== 'complete' && control.migrationId !== identity) throw new Error('feedback_migration_conflict');
}
async function boundConfig(dataDir: string, job: SupabaseFeedbackMigration, allowActivated = false): Promise<FeedbackStorageConfig> {
  const config = await readFeedbackStorageConfig(dataDir);
  const activated: FeedbackStorageConfig = {
    version: 1, instanceId: job.sourceInstanceId, generation: job.expectedGeneration + 1, active: job.target,
  };
  if (hash(stable(config)) !== job.configFingerprint && !(allowActivated && stable(config) === stable(activated))) {
    throw new Error('feedback_storage_generation_conflict');
  }
  return config;
}
export async function prepareSupabaseFeedbackMigration(dataDir: string, request: {
  requestId: string; expectedGeneration: number; maintenanceConfirmed: true;
}): Promise<SupabaseFeedbackMigration> {
  if (request?.maintenanceConfirmed !== true || typeof request.requestId !== 'string' || !request.requestId.trim()
    || request.requestId.length > 128) throw new Error('feedback_maintenance_confirmation_required');
  return locked(dataDir, async () => {
    const jobs = await listSupabaseFeedbackMigrations(dataDir);
    const previous = jobs.find(job => job.requestId === request.requestId);
    if (previous) {
      if (request.expectedGeneration !== previous.expectedGeneration) throw new Error('feedback_storage_generation_conflict');
      await boundConfig(dataDir, previous, previous.phase === 'complete');
      assertSafeSupabaseTargetUrl(previous.target.supabase.url);
      return previous;
    }
    await overlap(dataDir);
    const config = await readFeedbackStorageConfig(dataDir);
    if (config.generation !== request.expectedGeneration) throw new Error('feedback_storage_generation_conflict');
    if (config.candidate?.backend !== 'supabase' || !['sqlite', 'postgresql'].includes(config.active.backend)) {
      throw new Error('feedback_migration_target_required');
    }
    assertSafeSupabaseTargetUrl(config.candidate.supabase.url);
    assertValidSchemaIdentifier(config.candidate.supabase.schema);
    if (config.active.backend === 'postgresql') assertValidSchemaIdentifier(config.active.postgres.schema);
    const identity = randomUUID();
    const job: SupabaseFeedbackMigration = {
      migrationId: identity, requestId: request.requestId, phase: 'preflight', sourceFreezeId: identity,
      expectedGeneration: config.generation, sourceInstanceId: config.instanceId, source: config.active,
      sourceConfig: config, configFingerprint: hash(stable(config)), target: config.candidate,
      imported: {}, blockers: [],
    };
    await save(dataDir, job);
    return job;
  });
}
async function sourcePool(dataDir: string, job: SupabaseFeedbackMigration): Promise<Pool> {
  if (job.source.backend !== 'postgresql') throw new Error('feedback_migration_source_invalid');
  const target = job.source.postgres;
  const credential = await readPostgresCredential(dataDir, target);
  const ca = target.tls.caRef ? await readFeedbackStorageSecret(dataDir, target.tls.caRef) : undefined;
  const { feedbackPostgresPool } = await import('./feedback-postgres-schema.js');
  return feedbackPostgresPool(target, credential, ca);
}
function parseStrictSafeInteger(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('feedback_migration_integer_invalid');
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') {
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('feedback_migration_integer_invalid');
    }
    return Number(value);
  }
  if (typeof value === 'string') {
    if (value === '-0' || !CANONICAL_INTEGER_PATTERN.test(value)) {
      throw new Error('feedback_migration_integer_invalid');
    }
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric) || String(numeric) !== value) {
      throw new Error('feedback_migration_integer_invalid');
    }
    return numeric;
  }
  throw new Error('feedback_migration_integer_invalid');
}
function normalize(row: Row): Row {
  if (!isPlainObject(row) || hasDangerousKeys(row)) throw new Error('feedback_migration_state_invalid');
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (value !== null && INTEGER_COLUMNS.has(key)) {
      return [key, parseStrictSafeInteger(value)];
    }
    return [key, value];
  }));
}
function canonical(row: Row): string {
  const normalized = normalize(row);
  return stable([canonicalFeedbackRow(normalized), normalized.feedback_order ?? null]);
}
function rowsDigest(rows: Row[]): string { return hash(rows.map(canonical).sort().join('\n')); }
function assertOutbox(dataDir: string, job: SupabaseFeedbackMigration, rows: Row[]): void {
  for (const row of rows) {
    if (row.status === 'inflight') throw new Error('feedback_outbox_unsettled');
    if (!String(row.last_error ?? '').startsWith('webhook_outcome_unknown:')) continue;
    if (!recoveryAcknowledged(dataDir, webhookRecoveryFingerprint(job.sourceInstanceId, job.source, row as {
      outbox_id: string; event_id: string; destination_id: string; last_error: string; status: string; attempts: number;
    }))) throw new Error('feedback_outbox_unsettled');
  }
}
function sqliteOptional(database: DatabaseSyncLike): typeof optionalTables[number][] {
  return optionalTables.filter(table => !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}
async function resolveVerifiedSqlitePath(
  dataDir: string,
  job: SupabaseFeedbackMigration,
  options: { recordIdentity?: boolean; allowMissing?: boolean } = {},
): Promise<string | undefined> {
  const sourcePath = join(await realpath(dataDir), 'botmux-feedback.sqlite');
  let handle;
  try {
    handle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && options.allowMissing) return undefined;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EMLINK') throw new Error('feedback_migration_source_identity_conflict');
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1
      || (job.sourceIdentity && (job.sourceIdentity.dev !== info.dev || job.sourceIdentity.ino !== info.ino))) {
      throw new Error('feedback_migration_source_identity_conflict');
    }
    if (!job.sourceIdentity && options.recordIdentity) {
      job.sourceIdentity = { dev: info.dev, ino: info.ino };
      await save(dataDir, job);
    }
    return sourcePath;
  } finally { await handle.close(); }
}
async function sqliteGuard(dataDir: string, job: SupabaseFeedbackMigration, allowRestored = false): Promise<Row | undefined> {
  const sourcePath = await resolveVerifiedSqlitePath(dataDir, job, { allowMissing: true });
  if (!sourcePath) return undefined;
  const database = await openDatabaseSync(sourcePath, { readOnly: true });
  try {
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feedback_source_restorations'").get()
      && database.prepare('SELECT 1 FROM feedback_source_restorations WHERE migration_id=?').get(job.sourceFreezeId) && !allowRestored) {
      throw new Error('feedback_migration_source_restored');
    }
    return database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feedback_source_guard'").get()
      ? database.prepare('SELECT * FROM feedback_source_guard WHERE singleton=1').get() as Row | undefined : undefined;
  } finally { database.close(); }
}
async function freezeSqlite(dataDir: string, job: SupabaseFeedbackMigration): Promise<void> {
  await resolveVerifiedSqlitePath(dataDir, job, { recordIdentity: true });
  const guard = await sqliteGuard(dataDir, job);
  if (!guard && job.sourceFingerprint) throw new Error('feedback_migration_source_identity_conflict');
  if (guard && guard.migration_id !== job.sourceFreezeId) throw new Error('feedback_migration_identity_conflict');
  if (guard?.state === 'retired') return;
  await freezeFeedbackSource(dataDir, job.sourceFreezeId);
  const verifiedPath = (await resolveVerifiedSqlitePath(dataDir, job))!;
  const database = await openDatabaseSync(verifiedPath);
  try {
    database.exec('BEGIN IMMEDIATE');
    for (const table of sqliteOptional(database)) for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      database.exec(`CREATE TRIGGER IF NOT EXISTS feedback_supabase_guard_${table}_${action.toLowerCase()} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'feedback_source_frozen'); END`);
    }
    database.exec('COMMIT');
  } catch (error) { try { database.exec('ROLLBACK'); } catch {} throw error; }
  finally { database.close(); }
}
async function postgresGuard(client: PoolClient, job: SupabaseFeedbackMigration, allowRestored = false): Promise<Row | undefined> {
  const exists = (await client.query("SELECT to_regclass('feedback_supabase_source_guard') name")).rows[0]?.name;
  if (!exists) return undefined;
  const rows = (await client.query('SELECT * FROM feedback_supabase_source_guard')).rows;
  if (rows.some(row => row.state !== 'restored' && row.migration_id !== job.sourceFreezeId)) throw new Error('feedback_migration_identity_conflict');
  const guard = rows.find(row => row.migration_id === job.sourceFreezeId);
  if (guard?.state === 'restored' && !allowRestored) throw new Error('feedback_migration_source_restored');
  return guard;
}
async function postgresTables(client: PoolClient): Promise<Table[]> {
  const rows = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname=current_schema()")).rows as { tablename: string }[];
  const known = new Set<string>([...FEEDBACK_TABLES, ...optionalTables, 'feedback_storage_meta', 'feedback_supabase_source_guard']);
  if (rows.some(row => !known.has(row.tablename)) || FEEDBACK_TABLES.some(table => !rows.some(row => row.tablename === table))) {
    throw new Error('feedback_source_schema_unsupported');
  }
  return [...FEEDBACK_TABLES, ...optionalTables.filter(table => rows.some(row => row.tablename === table))];
}
async function freezePostgres(dataDir: string, job: SupabaseFeedbackMigration, client: PoolClient): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`feedback-supabase-source:${job.sourceInstanceId}`]);
    const tables = await postgresTables(client);
    await client.query(`LOCK TABLE ${[...tables, 'feedback_storage_meta'].join(',')} IN SHARE ROW EXCLUSIVE MODE`);
    const meta = (await client.query('SELECT * FROM feedback_storage_meta WHERE singleton=1 FOR UPDATE')).rows[0];
    const guard = await postgresGuard(client, job);
    if (!guard && job.sourceFingerprint) throw new Error('feedback_migration_source_identity_conflict');
    if (!meta || meta.instance_id !== job.sourceInstanceId || meta.version !== 1
      || (!guard && meta.state !== 'active') || (guard && !['frozen', 'retired'].includes(meta.state))) {
      throw new Error('feedback_storage_target_not_active');
    }
    if (job.sourceMeta && stable(job.sourceMeta) !== stable({ ...meta, state: job.sourceMeta.state })) throw new Error('feedback_migration_source_conflict');
    if (guard?.state === 'retired') { await client.query('COMMIT'); return; }
    assertOutbox(dataDir, job, (await client.query('SELECT * FROM feedback_outbox')).rows);
    if (!job.sourceMeta) { job.sourceMeta = meta; await save(dataDir, job); }
    await client.query('CREATE TABLE IF NOT EXISTS feedback_supabase_source_guard(migration_id TEXT PRIMARY KEY,state TEXT NOT NULL)');
    await client.query("INSERT INTO feedback_supabase_source_guard VALUES($1,'frozen') ON CONFLICT DO NOTHING", [job.sourceFreezeId]);
    await client.query("UPDATE feedback_storage_meta SET state='frozen' WHERE singleton=1 AND state='active'");
    if (job.source.backend !== 'postgresql') throw new Error('feedback_migration_source_invalid');
    assertValidSchemaIdentifier(job.source.postgres.schema);
    await client.query(`CREATE OR REPLACE FUNCTION feedback_supabase_reject_source_write() RETURNS trigger
      LANGUAGE plpgsql SET search_path TO "${job.source.postgres.schema}",pg_catalog AS $guard$ BEGIN
        PERFORM 1 FROM feedback_storage_meta WHERE singleton=1 FOR SHARE;
        IF EXISTS(SELECT 1 FROM feedback_supabase_source_guard WHERE state IN ('frozen','retired')) THEN
          RAISE EXCEPTION 'feedback_source_frozen';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM feedback_storage_meta WHERE singleton=1 AND state='active') THEN
          RAISE EXCEPTION 'feedback_source_retired';
        END IF;
        RETURN NULL;
      END $guard$`);
    for (const table of tables) {
      await client.query(`DROP TRIGGER IF EXISTS feedback_supabase_source_write ON ${table}`);
      await client.query(`CREATE TRIGGER feedback_supabase_source_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table}
        FOR EACH STATEMENT EXECUTE FUNCTION feedback_supabase_reject_source_write()`);
      await client.query(`ALTER TABLE ${table} ENABLE ALWAYS TRIGGER feedback_supabase_source_write`);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
}
async function makeSnapshot(dataDir: string, job: SupabaseFeedbackMigration, client?: PoolClient): Promise<Snapshot> {
  const root = await directory(dataDir);
  const jobDirectory = join(root, job.migrationId);
  await mkdir(jobDirectory, { recursive: true, mode: 0o700 });
  if (await realpath(jobDirectory) !== jobDirectory) throw new Error('feedback_migration_directory_invalid');
  const path = join(jobDirectory, 'source.json');
  if (existsSync(path)) {
    const raw = await privateRead(path, MAX_SNAPSHOT_FILE_BYTES);
    if (job.sourceFingerprint && hash(raw) !== job.sourceFingerprint) throw new Error('feedback_snapshot_changed');
    let parsedSnapshot: unknown;
    try { parsedSnapshot = JSON.parse(raw.toString()); }
    catch { throw new Error('feedback_migration_identity_conflict'); }
    if (!isPlainObject(parsedSnapshot) || hasDangerousKeys(parsedSnapshot)) {
      throw new Error('feedback_migration_identity_conflict');
    }
    const snapshot = parsedSnapshot as unknown as Snapshot;
    if (snapshot.version !== 1 || snapshot.instanceId !== job.sourceInstanceId || snapshot.configFingerprint !== job.configFingerprint
      || !isPlainObject(snapshot.sourceMeta) || !isPlainObject(snapshot.tables)
      || FEEDBACK_TABLES.some(table => !Array.isArray(snapshot.tables[table]))
      || Object.keys(snapshot.tables).some(table => !ALL_TABLES_SET.has(table) || !Array.isArray(snapshot.tables[table as Table]))) {
      throw new Error('feedback_migration_identity_conflict');
    }
    job.sourceFingerprint = hash(raw);
    job.snapshotPath = path;
    await save(dataDir, job);
    return snapshot;
  }
  if (job.sourceFingerprint || job.snapshotPath) throw new Error('feedback_snapshot_missing');
  const tables: Snapshot['tables'] = {};
  let sourceMeta: Row;
  if (job.source.backend === 'sqlite') {
    const sourcePath = (await resolveVerifiedSqlitePath(dataDir, job))!;
    const stage = join(jobDirectory, 'sqlite');
    await mkdir(stage, { recursive: true, mode: 0o700 });
    if (await realpath(stage) !== stage) throw new Error('feedback_migration_directory_invalid');
    const link = join(stage, 'botmux-feedback.sqlite');
    let existingLink;
    try {
      existingLink = await lstat(link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!existingLink) {
      await symlink(sourcePath, link);
    } else if (!existingLink.isSymbolicLink()) {
      throw new Error('feedback_migration_identity_conflict');
    }
    let resolvedLink: string;
    try {
      resolvedLink = await realpath(link);
    } catch {
      throw new Error('feedback_migration_identity_conflict');
    }
    if (resolvedLink !== sourcePath) throw new Error('feedback_migration_identity_conflict');
    const backup = await createFeedbackSnapshot(stage, job.migrationId);
    job.sqliteSnapshotPath = backup.snapshotPath;
    const database = await workingFeedbackSnapshot(backup.snapshotPath);
    try {
      for (const table of FEEDBACK_TABLES) tables[table] = feedbackRows(database, table).map(normalize);
      for (const table of sqliteOptional(database)) tables[table] = (database.prepare(`SELECT * FROM ${table}`).all() as Row[]).map(normalize);
      if (tables.feedback_event_stream && !tables.feedback_event_stream_counter) {
        const sequence = database.prepare("SELECT seq FROM sqlite_sequence WHERE name='feedback_event_stream'").get() as { seq: number } | undefined;
        const maximum = tables.feedback_event_stream.reduce((value, row) => Math.max(value, Number(row.sequence)), Number(sequence?.seq ?? 0));
        tables.feedback_event_stream_counter = [{ singleton: 1, value: maximum }];
      }
      sourceMeta = { version: 1, instance_id: job.sourceInstanceId, backend: 'sqlite', user_version: FEEDBACK_SQLITE_SCHEMA_VERSION, source_freeze_id: job.sourceFreezeId };
    } finally { database.close(); }
  } else {
    if (!client) throw new Error('feedback_migration_source_invalid');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const guard = await postgresGuard(client, job);
      if (!guard || guard.state !== 'frozen') throw new Error('feedback_source_not_frozen');
      const meta = (await client.query('SELECT * FROM feedback_storage_meta WHERE singleton=1')).rows[0];
      if (meta?.instance_id !== job.sourceInstanceId || meta.state !== 'frozen' || !job.sourceMeta
        || stable({ ...meta, state: job.sourceMeta.state }) !== stable(job.sourceMeta)) {
        throw new Error('feedback_migration_source_conflict');
      }
      for (const table of await postgresTables(client)) tables[table] = (await client.query(`SELECT * FROM ${table}`)).rows.map(normalize);
      sourceMeta = job.sourceMeta;
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  }
  if (tables.feedback_revisions) tables.feedback_revisions.sort((left, right) => Number(left.feedback_order) - Number(right.feedback_order));
  assertOutbox(dataDir, job, tables.feedback_outbox ?? []);
  const snapshot: Snapshot = { version: 1, instanceId: job.sourceInstanceId, configFingerprint: job.configFingerprint, sourceMeta, tables };
  const raw = stable(snapshot);
  await atomicWriteFile(path, raw, { mode: 0o600, durable: true, followTargetSymlink: false });
  job.sourceFingerprint = hash(raw);
  job.sourceMeta = sourceMeta;
  job.snapshotPath = path;
  await save(dataDir, job);
  return snapshot;
}
function assertTarget(job: SupabaseFeedbackMigration, meta: Row, allowEmpty = false): void {
  if (meta?.instance_id !== job.sourceInstanceId || meta.version !== 1) throw new Error('feedback_migration_identity_conflict');
  if (allowEmpty && meta.state === 'empty' && meta.migration_id == null && meta.source_fingerprint == null) return;
  if (meta.migration_id !== job.migrationId || meta.source_fingerprint !== job.sourceFingerprint || !['migrating', 'active'].includes(String(meta.state))) {
    throw new Error('feedback_migration_identity_conflict');
  }
}
async function targetRows(job: SupabaseFeedbackMigration, target: SupabaseFeedbackClient, table: Table, maxRows: number): Promise<Row[]> {
  if (!Number.isSafeInteger(maxRows) || maxRows < 0) throw new Error('feedback_migration_state_invalid');
  const rows: Row[] = [];
  for (let pageIndex = 0; pageIndex < MAX_SNAPSHOT_PAGES; pageIndex++) {
    const page = await target.call<{ rows: Row[]; meta: Row }>('migration_snapshot', [job.migrationId, table, rows.length, SNAPSHOT_PAGE_SIZE], job.sourceInstanceId);
    assertTarget(job, page?.meta);
    if (!Array.isArray(page.rows) || page.rows.length > SNAPSHOT_PAGE_SIZE) throw new Error('feedback_supabase_response_invalid');
    if (rows.length + page.rows.length > maxRows) throw new Error('feedback_supabase_response_invalid');
    for (const row of page.rows) rows.push(normalize(row));
    if (page.rows.length < SNAPSHOT_PAGE_SIZE) return rows;
  }
  throw new Error('feedback_supabase_response_invalid');
}
async function reconcile(dataDir: string, job: SupabaseFeedbackMigration, snapshot: Snapshot,
  target: SupabaseFeedbackClient, source?: PoolClient): Promise<void> {
  if (!job.pending) return;
  const pending = job.pending;
  const meta = await target.call<Row>('migration_status', [], job.sourceInstanceId);
  assertTarget(job, meta, pending.operation === 'prepare');
  if (pending.operation === 'prepare' && meta.state === 'empty') throw new Error('feedback_supabase_prepare_outcome_unknown');
  if (pending.operation === 'activate' && (meta.state !== 'active' || Number(meta.verified) !== 1)
    && !(meta.state === 'migrating' && job.verified && job.sourceRetired)) throw new Error('feedback_supabase_activation_outcome_unknown');
  if (pending.operation === 'import') {
    const table = pending.table;
    if (!table || !ALL_TABLES_SET.has(table) || !Object.hasOwn(snapshot.tables, table)) {
      throw new Error('feedback_migration_state_invalid');
    }
    const snapshotRows = snapshot.tables[table];
    if (!Array.isArray(snapshotRows)) throw new Error('feedback_migration_state_invalid');
    const currentOffset = job.imported[table] ?? 0;
    if (!Number.isSafeInteger(currentOffset) || currentOffset < 0 || currentOffset > snapshotRows.length
      || typeof pending.offset !== 'number' || !Number.isSafeInteger(pending.offset) || pending.offset !== currentOffset
      || typeof pending.count !== 'number' || !Number.isSafeInteger(pending.count) || pending.count <= 0
      || pending.offset + pending.count > snapshotRows.length) {
      throw new Error('feedback_migration_state_invalid');
    }
    const prefixEnd = pending.offset + pending.count;
    const expectedCounts = new Map<string, number>();
    for (let i = 0; i < prefixEnd; i++) {
      const key = canonical(snapshotRows[i]);
      expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
    }
    const actualRows = await targetRows(job, target, table, snapshotRows.length);
    const actualCounts = new Map<string, number>();
    for (const row of actualRows) {
      const key = canonical(row);
      actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
    }
    for (const [key, expectedCount] of expectedCounts) {
      if ((actualCounts.get(key) ?? 0) < expectedCount) throw new Error('feedback_supabase_import_outcome_unknown');
    }
    job.imported[table] = prefixEnd;
  }
  if (pending.operation === 'retire') {
    const guard = source ? await postgresGuard(source, job) : await sqliteGuard(dataDir, job);
    if (guard?.state !== 'retired' || guard.migration_id !== job.sourceFreezeId) throw new Error('feedback_source_retirement_outcome_unknown');
    job.sourceRetired = true;
  }
  delete job.pending;
  await save(dataDir, job);
}
async function retire(dataDir: string, job: SupabaseFeedbackMigration, source?: PoolClient): Promise<void> {
  if (!source) { await retireFeedbackSource(dataDir, job.sourceFreezeId); return; }
  await source.query('BEGIN');
  try {
    const guard = await postgresGuard(source, job);
    if (!guard || !['frozen', 'retired'].includes(String(guard.state))) throw new Error('feedback_migration_identity_conflict');
    const result = await source.query("UPDATE feedback_storage_meta SET state='retired' WHERE singleton=1 AND instance_id=$1 AND state IN ('frozen','retired')", [job.sourceInstanceId]);
    if (result.rowCount !== 1) throw new Error('feedback_migration_identity_conflict');
    await source.query("UPDATE feedback_supabase_source_guard SET state='retired' WHERE migration_id=$1", [job.sourceFreezeId]);
    await source.query('COMMIT');
  } catch (error) { await source.query('ROLLBACK').catch(() => {}); throw error; }
}
async function activateConfig(dataDir: string, job: SupabaseFeedbackMigration): Promise<number> {
  return withFileLock(join(await realpath(dataDir), 'feedback-storage.json'), async () => {
    const current = await boundConfig(dataDir, job, true);
    if (current.generation === job.expectedGeneration + 1) return current.generation;
    const next: FeedbackStorageConfig = { version: 1, instanceId: job.sourceInstanceId, generation: current.generation + 1, active: job.target };
    await atomicWriteFile(join(await realpath(dataDir), 'feedback-storage.json'), JSON.stringify(next), {
      mode: 0o600, durable: true, followTargetSymlink: false,
    });
    return next.generation;
  });
}
export async function resumeSupabaseFeedbackMigration(dataDir: string, identity: string): Promise<SupabaseFeedbackMigration> {
  return locked(dataDir, async () => {
    const job = await getSupabaseFeedbackMigration(dataDir, identity);
    if (terminal(job)) return job;
    if (job.phase === 'cancelling') {
      try {
        return await finishCancellation(dataDir, job);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'feedback_migration_already_activated_resume_required') {
          throw error;
        }
      }
    }
    let pool: Pool | undefined;
    let source: PoolClient | undefined;
    let target: SupabaseFeedbackClient | undefined;
    const phase = async (value: Phase) => { job.phase = value; job.blockers = []; await save(dataDir, job); };
    try {
      await overlap(dataDir, identity);
      const config = await boundConfig(dataDir, job, true);
      if (job.snapshotInvalidated) throw new Error('feedback_snapshot_invalidated');
      assertSafeSupabaseTargetUrl(job.target.supabase.url);
      if (job.source.backend === 'postgresql') { pool = await sourcePool(dataDir, job); source = await pool.connect(); }
      const alreadyRetiredAndVerified = Boolean(job.verified && job.sourceRetired);
      if (alreadyRetiredAndVerified) {
        const guard = source ? await postgresGuard(source, job) : await sqliteGuard(dataDir, job);
        if (guard?.state !== 'retired') throw new Error('feedback_migration_activation_state_invalid');
        if (config.generation === job.expectedGeneration) {
          await beginFeedbackMaintenance(dataDir, job.sourceFreezeId);
          const { closeFeedbackStorage } = await import('./feedback-storage.js');
          await closeFeedbackStorage(dataDir);
        }
      } else if (config.generation === job.expectedGeneration) {
        await phase('draining');
        await beginFeedbackMaintenance(dataDir, job.sourceFreezeId);
        let report = await inspectFeedbackMaintenance(dataDir, job.sourceFreezeId);
        const deadline = Date.now() + 45000;
        while (report.blockers.length && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 250));
          await boundConfig(dataDir, job);
          report = await inspectFeedbackMaintenance(dataDir, job.sourceFreezeId);
        }
        if (report.blockers.length) throw new Error(`feedback_maintenance_blocked:${report.blockers.join(',')}`);
        const { closeFeedbackStorage } = await import('./feedback-storage.js');
        await closeFeedbackStorage(dataDir);
        if (source) await freezePostgres(dataDir, job, source);
        else await freezeSqlite(dataDir, job);
      } else {
        throw new Error('feedback_migration_activation_state_invalid');
      }
      if (!alreadyRetiredAndVerified) await phase('snapshot');
      const snapshot = await makeSnapshot(dataDir, job, source);
      target = await openValidatedSupabaseClient(dataDir, job.target.supabase);
      await reconcile(dataDir, job, snapshot, target, source);
      let meta = await target.call<Row>('migration_status', [], job.sourceInstanceId);
      assertTarget(job, meta, true);
      if (meta.state === 'active' && (!job.verified || !job.sourceRetired)) throw new Error('feedback_migration_target_activated_early');
      if (meta.state === 'empty') {
        if (job.sourceRetired) throw new Error('feedback_migration_activation_state_invalid');
        job.pending = { operation: 'prepare' }; await save(dataDir, job);
        meta = await target.call<Row>('migration_prepare', [identity, job.sourceFingerprint], job.sourceInstanceId);
        assertTarget(job, meta);
        delete job.pending; await save(dataDir, job);
      }
      if (meta.state === 'migrating' && !(job.verified && job.sourceRetired)) {
        if (job.sourceRetired && !job.verified) throw new Error('feedback_source_retired');
        await phase('importing');
        for (const table of ALL_TABLES) {
          const rows = snapshot.tables[table];
          if (!rows) continue;
          let offset = job.imported[table] ?? 0;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > rows.length) throw new Error('feedback_migration_state_invalid');
          while (offset < rows.length) {
            await boundConfig(dataDir, job);
            const chunk = rows.slice(offset, offset + 250);
            job.pending = { operation: 'import', table, offset, count: chunk.length }; await save(dataDir, job);
            assertTarget(job, await target.call<Row>('migration_import', [identity, table, chunk], job.sourceInstanceId));
            offset += chunk.length;
            job.imported[table] = offset;
            delete job.pending; await save(dataDir, job);
          }
        }
      }
      if ((meta.state !== 'active' && !(job.verified && job.sourceRetired)) || !job.verified) {
        await phase('verifying');
        for (const table of ALL_TABLES) {
          const expected = snapshot.tables[table];
          if (!expected) continue;
          const actual = await targetRows(job, target, table, expected.length);
          if (expected.length !== actual.length || rowsDigest(expected) !== rowsDigest(actual)) throw new Error(`feedback_migration_content_mismatch:${table}`);
          if (table === 'feedback_revisions') {
            const order = (rows: Row[]) => rows.slice().sort((left, right) => Number(left.feedback_order) - Number(right.feedback_order)).map(row => [row.feedback_id, row.feedback_order]);
            if (stable(order(expected)) !== stable(order(actual))) throw new Error('feedback_migration_feedback_order_mismatch');
          }
        }
        job.verified = true; await save(dataDir, job);
      }
      await boundConfig(dataDir, job, true);
      if (!job.sourceRetired) {
        await phase('retiring');
        job.pending = { operation: 'retire' }; await save(dataDir, job);
        await retire(dataDir, job, source);
        job.sourceRetired = true;
        delete job.pending; await save(dataDir, job);
      }
      if (meta.state !== 'active') {
        await phase('activating');
        job.pending = { operation: 'activate' }; await save(dataDir, job);
        meta = await target.call<Row>('migration_activate', [identity, job.sourceFingerprint], job.sourceInstanceId);
        assertTarget(job, meta);
        if (meta.state !== 'active' || Number(meta.verified) !== 1) throw new Error('feedback_supabase_activation_outcome_unknown');
        delete job.pending; await save(dataDir, job);
      }
      job.targetGeneration = await activateConfig(dataDir, job);
      await save(dataDir, job);
      const deadline = Date.now() + 15000;
      for (;;) {
        try { await releaseFeedbackMaintenance(dataDir, job.sourceFreezeId, job.targetGeneration); break; }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'feedback_maintenance_generation_pending' || Date.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, 250));
          await boundConfig(dataDir, job, true);
        }
      }
      await phase('complete');
    } catch (error) {
      job.phase = 'blocked';
      const message = error instanceof Error ? error.message : '';
      job.blockers = [message.startsWith('feedback_') ? message : 'feedback_migration_database_or_io_error'];
      await save(dataDir, job);
    } finally { await target?.close(); source?.release(); await pool?.end(); }
    return job;
  });
}
async function finishCancellation(dataDir: string, job: SupabaseFeedbackMigration): Promise<SupabaseFeedbackMigration> {
  if (!job.cancellation) throw new Error('feedback_recovery_evidence_required');
  await boundConfig(dataDir, job);
  if (job.sourceRetired || job.pending?.operation === 'activate') throw new Error('feedback_source_retired');
  let pool: Pool | undefined;
  let source: PoolClient | undefined;
  let target: SupabaseFeedbackClient | undefined;
  try {
    if (job.sourceFingerprint) {
      target = await openValidatedSupabaseClient(dataDir, job.target.supabase);
      const meta = await target.call<Row>('migration_status', [], job.sourceInstanceId);
      assertTarget(job, meta, true);
      if (meta.state === 'active') {
        if (job.phase === 'cancelling') {
          job.phase = 'blocked';
          job.blockers = ['feedback_migration_already_activated_resume_required'];
          await save(dataDir, job);
        }
        throw new Error('feedback_migration_already_activated_resume_required');
      }
    }
    if (job.source.backend === 'postgresql') {
      pool = await sourcePool(dataDir, job);
      source = await pool.connect();
      await source.query('BEGIN');
      try {
        const tables = await postgresTables(source);
        await source.query(`LOCK TABLE ${[...tables, 'feedback_storage_meta'].join(',')} IN SHARE ROW EXCLUSIVE MODE`);
        const guard = await postgresGuard(source, job, true);
        const meta = (await source.query('SELECT * FROM feedback_storage_meta WHERE singleton=1 FOR UPDATE')).rows[0];
        if (meta?.instance_id !== job.sourceInstanceId || !['active', 'frozen'].includes(meta.state) || guard?.state === 'retired') throw new Error('feedback_source_retired');
        if (job.pending?.operation === 'retire' && (guard?.state !== 'frozen' || guard.migration_id !== job.sourceFreezeId || meta.state !== 'frozen')) {
          throw new Error('feedback_source_retired');
        }
        if (guard) {
          for (const table of tables) await source.query(`DROP TRIGGER IF EXISTS feedback_supabase_source_write ON ${table}`);
          await source.query("UPDATE feedback_supabase_source_guard SET state='restored' WHERE migration_id=$1", [job.sourceFreezeId]);
          await source.query("UPDATE feedback_storage_meta SET state='active' WHERE singleton=1 AND state='frozen'");
        }
        await source.query('COMMIT');
      } catch (error) { await source.query('ROLLBACK').catch(() => {}); throw error; }
      const control = currentFeedbackMaintenance(dataDir);
      if (control?.migrationId === job.sourceFreezeId) cancelFeedbackMaintenance(dataDir, job.sourceFreezeId, job.expectedGeneration);
    } else {
      const sourcePath = await resolveVerifiedSqlitePath(dataDir, job, { allowMissing: true });
      const guard = await sqliteGuard(dataDir, job, true);
      if (guard?.state === 'retired') throw new Error('feedback_source_retired');
      if (guard && guard.migration_id !== job.sourceFreezeId) throw new Error('feedback_migration_identity_conflict');
      if (job.pending?.operation === 'retire' && (!sourcePath || guard?.state !== 'frozen' || guard.migration_id !== job.sourceFreezeId)) {
        throw new Error('feedback_source_retired');
      }
      if (sourcePath) {
        const verifiedPath = (await resolveVerifiedSqlitePath(dataDir, job))!;
        const database = await openDatabaseSync(verifiedPath);
        try {
          database.exec('BEGIN IMMEDIATE');
          for (const table of optionalTables) for (const action of ['insert', 'update', 'delete']) {
            database.exec(`DROP TRIGGER IF EXISTS feedback_supabase_guard_${table}_${action}`);
          }
          database.exec('COMMIT');
        } catch (error) { try { database.exec('ROLLBACK'); } catch {} throw error; }
        finally { database.close(); }
      }
      if (currentFeedbackMaintenance(dataDir)?.migrationId === job.sourceFreezeId) await restoreFeedbackSource(dataDir, job.sourceFreezeId);
    }
    job.snapshotInvalidated = true;
    job.phase = 'cancelled';
    job.blockers = [];
    delete job.pending;
    await save(dataDir, job);
    return job;
  } finally { await target?.close(); source?.release(); await pool?.end(); }
}
async function checkCancellation(dataDir: string, job: SupabaseFeedbackMigration): Promise<void> {
  await boundConfig(dataDir, job);
  if (job.sourceRetired || job.pending?.operation === 'activate') throw new Error('feedback_source_retired');
  let pool: Pool | undefined;
  let source: PoolClient | undefined;
  let target: SupabaseFeedbackClient | undefined;
  try {
    if (job.sourceFingerprint) {
      target = await openValidatedSupabaseClient(dataDir, job.target.supabase);
      const meta = await target.call<Row>('migration_status', [], job.sourceInstanceId);
      assertTarget(job, meta, true);
      if (meta.state === 'active') throw new Error('feedback_migration_already_activated_resume_required');
    }
    if (job.source.backend === 'postgresql') { pool = await sourcePool(dataDir, job); source = await pool.connect(); }
    const guard = source ? await postgresGuard(source, job, true) : await sqliteGuard(dataDir, job, true);
    if (guard?.state === 'retired') throw new Error('feedback_source_retired');
    if (guard && guard.migration_id !== job.sourceFreezeId) throw new Error('feedback_migration_identity_conflict');
    if (job.pending?.operation === 'retire' && (guard?.state !== 'frozen' || guard.migration_id !== job.sourceFreezeId)) {
      throw new Error('feedback_source_retired');
    }
  } finally { await target?.close(); source?.release(); await pool?.end(); }
}
export async function cancelSupabaseFeedbackMigration(dataDir: string, identity: string, decision: RecoveryDecision): Promise<SupabaseFeedbackMigration> {
  validateRecoveryDecision(decision);
  return locked(dataDir, async () => {
    const job = await getSupabaseFeedbackMigration(dataDir, identity);
    if (job.phase === 'cancelled') return job;
    if (job.phase === 'complete' || job.sourceRetired) throw new Error('feedback_source_retired');
    await overlap(dataDir, identity);
    await checkCancellation(dataDir, job);
    job.cancellation = { ...decision, at: new Date().toISOString() };
    job.phase = 'cancelling';
    await save(dataDir, job);
    return finishCancellation(dataDir, job);
  });
}
