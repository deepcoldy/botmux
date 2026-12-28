import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { open, readFile, realpath, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  DurableAuxiliaryStateRecord,
  DurableAuxiliaryStateStore,
  DurableJson,
  DurableSessionLeaseStore,
  SessionLease,
} from './durable-coordination.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';
import { runWithDurableConfigPathBinding } from '../utils/durable-config-path.js';

const RECORD_TYPE = 'botmux.config.cas';
const LEGACY_RECORD_VERSION = 1;
const RECORD_VERSION = 2;
const MAX_AUDIT_ENTRIES = 64;
const MAX_WRITER_ID_LENGTH = 256;
const MAX_ACTOR_SUFFIX_LENGTH = MAX_WRITER_ID_LENGTH - 1;
const MAX_CHANGED_PATHS = 256;
const MAX_CHANGED_PATH_LENGTH = 512;
const EMPTY_CHANGED_PATH_PLACEHOLDER = '<empty-key>';
const MAX_INSPECT_READ_TIMEOUT_MS = 2_147_483_647;
const LEASE_DURATION_MS = 300_000;
const WRITE_LEASE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 400, 400] as const;
const VALID_AUDIT_OUTCOMES = new Set<ConfigAuditEntry['outcome']>([
  'committed',
  'reconciled_external',
  'recovered_changed',
  'recovered_unchanged',
  'failed_changed',
  'failed_unchanged',
]);

export class DurableConfigBusyError extends Error {
  readonly code = 'durable_config_busy';

  constructor() {
    super('durable_config_busy');
  }
}

/** Healthy in-flight reads filled the admission cap; no read has timed out. */
export class DurableConfigReadCapacityError extends Error {
  readonly code = 'durable_config_read_capacity';

  constructor() {
    super('durable_config_read_capacity');
  }
}

/**
 * Complete set of runtime-mutable config authorities protected by durable CAS.
 *
 * Keep consumers on this tuple instead of copying string lists. Adding a new
 * authority must therefore also update every exhaustive path/apply mapping,
 * otherwise TypeScript fails the build instead of silently omitting cross-replica
 * propagation.
 */
export const DURABLE_CONFIG_SCOPES = ['bots', 'global', 'group-context'] as const;
export type DurableConfigScope = typeof DURABLE_CONFIG_SCOPES[number];

interface ConfigAuditEntry {
  operationId: string;
  writerId: string;
  outcome: 'committed' | 'reconciled_external' | 'recovered_changed' | 'recovered_unchanged' | 'failed_changed' | 'failed_unchanged';
  baseSha256: string;
  contentSha256: string;
  basePathSha256?: string;
  pathSha256?: string;
  changedPaths: string[];
  committedAt: number;
}

interface DurableConfigCasValueBase {
  type: typeof RECORD_TYPE;
  scope: DurableConfigScope;
  phase: 'prepared' | 'committed';
  operationId: string;
  baseSha256: string;
  contentSha256: string;
  updatedAt: number;
  audit: ConfigAuditEntry[];
}

interface LegacyDurableConfigCasValue extends DurableConfigCasValueBase {
  version: typeof LEGACY_RECORD_VERSION;
}

interface DurableConfigCasValue extends DurableConfigCasValueBase {
  version: typeof RECORD_VERSION;
  /** SHA-256 of the canonical parent directory plus leaf name; never persist the path itself. */
  pathSha256: string;
}

type ParsedDurableConfigCasValue = LegacyDurableConfigCasValue | DurableConfigCasValue;

type DurableConfigStore = DurableSessionLeaseStore & DurableAuxiliaryStateStore;

/** The person a config write is made on behalf of, e.g. `{ via: 'dashboard', id: 'ou_…' }`. */
export interface ConfigActor {
  /** Entry point that carried the change: `dashboard`, `cli`, `config-repair`, … */
  via: string;
  /** Stable identity within that entry point: open_id, email, … */
  id: string;
}

export interface DurableConfigCoordinator {
  inspect(input: {
    scope: DurableConfigScope;
    path: string;
  }): Promise<DurableConfigInspection>;
  /** Coordination store only: the committed revision and digest, never the file. */
  readCommitted(input: {
    scope: DurableConfigScope;
  }): Promise<DurableConfigCommitted>;
  reconcile(input: {
    scope: DurableConfigScope;
    path: string;
    expectedCommittedSha256: string;
    expectedFileSha256: string;
    actor?: ConfigActor;
  }): Promise<DurableConfigInspection>;
  rebindPath(input: {
    scope: DurableConfigScope;
    path: string;
    expectedRecordRevision: number;
    expectedBoundPathSha256: string;
    expectedCurrentPathSha256: string;
    expectedCommittedSha256: string;
    expectedFileSha256: string;
    reconcileContent?: boolean;
  }): Promise<DurableConfigInspection>;
  run<T>(input: {
    scope: DurableConfigScope;
    path: string;
    /** Receives the canonical path whose parent identity was verified in-lease. */
    mutation: (boundPath: string) => Promise<T>;
    actor?: ConfigActor;
  }): Promise<T>;
  /** Since when timed-out reads have filled their cap and inspections fail
   *  with `durable_config_read_still_pending`; `undefined` while below it. */
  readStalledSince?(): number | undefined;
}

export interface DurableConfigInspection {
  scope: DurableConfigScope;
  status: 'uninitialized' | 'legacy' | 'prepared' | 'path_mismatch' | 'content_drift' | 'in_sync';
  fileSha256: string;
  recordRevision?: number;
  recordVersion?: number;
  phase?: 'prepared' | 'committed';
  committedSha256?: string;
  boundPathSha256?: string;
  currentPathSha256: string;
  pathMatches?: boolean;
}

/** What the coordination store alone says about a scope's committed generation: no file access. */
export interface DurableConfigCommitted {
  scope: DurableConfigScope;
  recordRevision?: number;
  phase?: 'prepared' | 'committed';
  committedSha256?: string;
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function configPathIdentity(
  path: string,
  resolveRealpath: (target: string) => Promise<string> = realpath,
): Promise<{
  pathSha256: string;
  lexicalPathSha256: string;
  canonicalPath: string;
}> {
  const normalizedPath = resolve(path);
  // Canonicalize only the parent directory. The group-context document may
  // not exist yet, while its shared parent is required to exist before a
  // durable write. This also makes stable directory aliases (for example a
  // pinned /proc/<pid>/fd directory) share one CAS identity without giving up
  // the alias as the actual I/O path.
  const canonicalPath = join(await resolveRealpath(dirname(normalizedPath)), basename(normalizedPath));
  return {
    pathSha256: sha256(Buffer.from(canonicalPath, 'utf8')),
    lexicalPathSha256: sha256(Buffer.from(normalizedPath, 'utf8')),
    canonicalPath,
  };
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function parseConfigBytes(scope: DurableConfigScope, bytes: Buffer): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`durable_${scope}_config_invalid_json`);
  }
  if (scope === 'bots') {
    if (!Array.isArray(parsed) || parsed.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
      throw new Error('durable_bots_config_invalid_shape');
    }
  } else if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(scope === 'global'
      ? 'durable_global_config_invalid_shape'
      : 'durable_group_context_config_invalid_shape');
  }
  return parsed;
}

type ConfigSnapshot = { sha256: string; parsed: unknown };
type ReadConfigBytes = (target: string, handle?: FileHandle) => Promise<Buffer>;

function defaultConfigBytes(scope: DurableConfigScope): Buffer {
  return Buffer.from(scope === 'bots'
    ? '[]\n'
    : scope === 'group-context'
      ? '{"schemaVersion":1,"configs":{}}\n'
      : '{}\n', 'utf8');
}

function configSnapshot(scope: DurableConfigScope, bytes: Buffer): ConfigSnapshot {
  return { sha256: sha256(bytes), parsed: parseConfigBytes(scope, bytes) };
}

interface StableFileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function stableFileIdentity(value: BigIntStats): StableFileIdentity {
  return {
    dev: value.dev,
    ino: value.ino,
    size: value.size,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
  };
}

function sameFileIdentity(left: StableFileIdentity | undefined, right: StableFileIdentity | undefined): boolean {
  if (!left || !right) return left === right;
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

async function statFileIdentity(path: string): Promise<StableFileIdentity | undefined> {
  try {
    return stableFileIdentity(await stat(path, { bigint: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function snapshotBoundToCanonicalPath(input: {
  scope: DurableConfigScope;
  path: string;
  canonicalPath: string;
  openFile: (path: string) => Promise<FileHandle>;
  readBytes: ReadConfigBytes;
  mismatchError: string;
}): Promise<ConfigSnapshot> {
  const { scope, path, canonicalPath, openFile, readBytes, mismatchError } = input;
  const before = await statFileIdentity(canonicalPath);
  let handle: FileHandle;
  try {
    handle = await openFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const after = await statFileIdentity(canonicalPath);
    if (before !== undefined || after !== undefined) throw new Error(mismatchError);
    return configSnapshot(scope, defaultConfigBytes(scope));
  }
  try {
    // Read from the opened fd, not by pathname. Comparing only realpath strings
    // misses A→B→A alias swaps; requiring the pre-read canonical target, the
    // opened inode, and the post-read canonical target to agree closes that
    // ambiguity, including same-inode replacement with changed metadata.
    const opened = stableFileIdentity(await handle.stat({ bigint: true }));
    const bytes = await readBytes(path, handle);
    const after = await statFileIdentity(canonicalPath);
    if (!sameFileIdentity(before, opened) || !sameFileIdentity(opened, after)) {
      throw new Error(mismatchError);
    }
    return configSnapshot(scope, bytes);
  } finally {
    await handle.close();
  }
}

function configMap(scope: DurableConfigScope, value: unknown): Map<string, unknown> {
  if (scope === 'global') {
    return new Map(Object.entries(value as Record<string, unknown>));
  }
  if (scope === 'group-context') {
    const registry = value as Record<string, unknown>;
    const isObject = (item: unknown): item is Record<string, unknown> =>
      !!item && typeof item === 'object' && !Array.isArray(item);
    const out = new Map<string, unknown>();
    out.set('schemaVersion', registry.schemaVersion);
    const addChats = (prefix: string, chats: unknown): void => {
      if (!isObject(chats)) return;
      for (const [chatId, settings] of Object.entries(chats)) {
        if (!isObject(settings)) {
          out.set(`${prefix}.${chatId}`, settings);
          continue;
        }
        for (const [key, field] of Object.entries(settings)) out.set(`${prefix}.${chatId}.${key}`, field);
      }
    };
    addChats('configs', registry.configs);
    if (isObject(registry.botConfigs)) {
      for (const [appId, chats] of Object.entries(registry.botConfigs)) addChats(`botConfigs.${appId}`, chats);
    }
    return out;
  }
  const entries = value as Array<Record<string, unknown>>;
  const out = new Map<string, unknown>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const appId = typeof entry.larkAppId === 'string' && entry.larkAppId
      ? entry.larkAppId
      : `index-${index}`;
    for (const [key, field] of Object.entries(entry)) out.set(`${appId}.${key}`, field);
  }
  return out;
}

function sanitizeAuditPath(path: string): string {
  if (!path) return EMPTY_CHANGED_PATH_PLACEHOLDER;
  // Empty and truncated keys use namespaces that no literal key can produce.
  // Escape only reserved leading characters so ordinary audit paths stay stable.
  const literal = path.startsWith('=') || path.startsWith('#') || path.startsWith('<')
    ? `=${path}`
    : path;
  if (literal.length <= MAX_CHANGED_PATH_LENGTH) return literal;
  const suffix = `:${path.length}:${sha256(Buffer.from(JSON.stringify(path), 'utf8'))}`;
  return `#${path.slice(0, MAX_CHANGED_PATH_LENGTH - 1 - suffix.length)}${suffix}`;
}

function changedPaths(scope: DurableConfigScope, before: unknown, after: unknown): string[] {
  const left = configMap(scope, before);
  const right = configMap(scope, after);
  const normalized = [...new Set([...left.keys(), ...right.keys()])]
    .filter(key => !left.has(key) || !right.has(key) || hash(left.get(key)) !== hash(right.get(key)))
    .map(sanitizeAuditPath);
  return [...new Set(normalized)]
    .sort()
    .slice(0, MAX_CHANGED_PATHS);
}

function boundedString(value: unknown, label: string, max = MAX_WRITER_ID_LENGTH): string {
  if (typeof value !== 'string' || !value || value.length > max) {
    throw new Error(`durable config ${label} is invalid`);
  }
  return value;
}

function digest(value: unknown, label: string): string {
  const result = boundedString(value, label, 64);
  if (!/^[0-9a-f]{64}$/.test(result)) throw new Error(`durable config ${label} is invalid`);
  return result;
}

function parseAudit(value: unknown): ConfigAuditEntry[] {
  if (!Array.isArray(value) || value.length > MAX_AUDIT_ENTRIES) {
    throw new Error('durable config audit is invalid');
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`durable config audit[${index}] is invalid`);
    }
    const raw = entry as Record<string, unknown>;
    if (typeof raw.outcome !== 'string' || !VALID_AUDIT_OUTCOMES.has(raw.outcome as ConfigAuditEntry['outcome'])) {
      throw new Error(`durable config audit[${index}] outcome is invalid`);
    }
    if (!Array.isArray(raw.changedPaths)
        || raw.changedPaths.length > MAX_CHANGED_PATHS
        || raw.changedPaths.some(path => typeof path !== 'string' || !path || path.length > MAX_CHANGED_PATH_LENGTH)) {
      throw new Error(`durable config audit[${index}] changedPaths is invalid`);
    }
    if (typeof raw.committedAt !== 'number' || !Number.isSafeInteger(raw.committedAt) || raw.committedAt < 0) {
      throw new Error(`durable config audit[${index}] committedAt is invalid`);
    }
    const committedAt = raw.committedAt;
    const basePathSha256 = raw.basePathSha256 === undefined
      ? undefined
      : digest(raw.basePathSha256, `audit[${index}].basePathSha256`);
    const pathSha256 = raw.pathSha256 === undefined
      ? undefined
      : digest(raw.pathSha256, `audit[${index}].pathSha256`);
    if ((basePathSha256 === undefined) !== (pathSha256 === undefined)) {
      throw new Error(`durable config audit[${index}] path identity is invalid`);
    }
    return {
      operationId: boundedString(raw.operationId, `audit[${index}].operationId`),
      writerId: boundedString(raw.writerId, `audit[${index}].writerId`),
      outcome: raw.outcome as ConfigAuditEntry['outcome'],
      baseSha256: digest(raw.baseSha256, `audit[${index}].baseSha256`),
      contentSha256: digest(raw.contentSha256, `audit[${index}].contentSha256`),
      ...(basePathSha256 ? { basePathSha256, pathSha256 } : {}),
      changedPaths: [...raw.changedPaths] as string[],
      committedAt,
    };
  });
}

function parseRecord(
  record: DurableAuxiliaryStateRecord,
  scope: DurableConfigScope,
): ParsedDurableConfigCasValue {
  const raw = record.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('durable config CAS record is invalid');
  }
  const value = raw as Record<string, unknown>;
  if ((value.version !== LEGACY_RECORD_VERSION && value.version !== RECORD_VERSION)
      || value.type !== RECORD_TYPE || value.scope !== scope
      || (value.phase !== 'prepared' && value.phase !== 'committed')) {
    throw new Error('durable config CAS record is invalid');
  }
  if (typeof value.updatedAt !== 'number' || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0) {
    throw new Error('durable config CAS updatedAt is invalid');
  }
  const updatedAt = value.updatedAt;
  const base: DurableConfigCasValueBase = {
    type: RECORD_TYPE,
    scope,
    phase: value.phase,
    operationId: boundedString(value.operationId, 'operationId'),
    baseSha256: digest(value.baseSha256, 'baseSha256'),
    contentSha256: digest(value.contentSha256, 'contentSha256'),
    updatedAt,
    audit: parseAudit(value.audit),
  };
  if (value.version === LEGACY_RECORD_VERSION) {
    return { ...base, version: LEGACY_RECORD_VERSION };
  }
  return {
    ...base,
    version: RECORD_VERSION,
    pathSha256: digest(value.pathSha256, 'pathSha256'),
  };
}

function stateKey(scope: DurableConfigScope): string {
  return `auxiliary::config-cas::${scope}`;
}

const ACTOR_SEPARATOR = ' via=';
const ACTOR_ID_SEPARATOR = ' actor=';
const ACTOR_TOKEN = /^[A-Za-z0-9_.@:+-]{1,128}$/;

/** 操作人两段都能原样写进 writerId（{@link attributedWriterId}）才算有效。 */
export function isValidConfigActor(actor: ConfigActor | undefined): actor is ConfigActor {
  if (!actor || typeof actor.via !== 'string' || typeof actor.id !== 'string') return false;
  if (!ACTOR_TOKEN.test(actor.via) || !ACTOR_TOKEN.test(actor.id)) return false;
  const suffixLength = ACTOR_SEPARATOR.length + actor.via.length + ACTOR_ID_SEPARATOR.length + actor.id.length;
  return suffixLength <= MAX_ACTOR_SUFFIX_LENGTH;
}

/**
 * Fold the actor into the audit `writerId`.
 *
 * Every daemon version validates `writerId` only as a bounded string, so the
 * suffix round-trips through older daemons that re-append the audit ring,
 * while a new structured field would be silently dropped by them.
 */
export function attributedWriterId(ownerId: string, actor: ConfigActor | undefined): string {
  if (!isValidConfigActor(actor)) return ownerId.slice(0, MAX_WRITER_ID_LENGTH);
  const suffix = `${ACTOR_SEPARATOR}${actor.via}${ACTOR_ID_SEPARATOR}${actor.id}`;
  const maxOwnerLen = Math.max(0, MAX_WRITER_ID_LENGTH - suffix.length);
  return `${ownerId.slice(0, maxOwnerLen)}${suffix}`;
}

export function parseAttributedWriterId(writerId: string): { ownerId: string; actor?: ConfigActor } {
  const viaAt = writerId.lastIndexOf(ACTOR_SEPARATOR);
  const idAt = writerId.lastIndexOf(ACTOR_ID_SEPARATOR);
  if (viaAt < 0 || idAt < viaAt) return { ownerId: writerId };
  const via = writerId.slice(viaAt + ACTOR_SEPARATOR.length, idAt);
  const id = writerId.slice(idAt + ACTOR_ID_SEPARATOR.length);
  const actor: ConfigActor = { via, id };
  if (!isValidConfigActor(actor)) return { ownerId: writerId };
  return { ownerId: writerId.slice(0, viaAt), actor };
}

function appendAudit(value: ParsedDurableConfigCasValue, entry: ConfigAuditEntry): ConfigAuditEntry[] {
  return [...value.audit, entry].slice(-MAX_AUDIT_ENTRIES);
}

function inspection(
  scope: DurableConfigScope,
  fileSha256: string,
  record: DurableAuxiliaryStateRecord | undefined,
  current: ParsedDurableConfigCasValue | undefined,
  pathSha256: string,
): DurableConfigInspection {
  if (!record || !current) {
    return { scope, status: 'uninitialized', fileSha256, currentPathSha256: pathSha256 };
  }
  const common = {
    scope,
    fileSha256,
    recordRevision: record.revision,
    recordVersion: current.version,
    phase: current.phase,
    committedSha256: current.contentSha256,
    currentPathSha256: pathSha256,
  } as const;
  if (current.version === LEGACY_RECORD_VERSION) {
    return { ...common, status: 'legacy' };
  }
  const pathMatches = current.pathSha256 === pathSha256;
  const path = { boundPathSha256: current.pathSha256, pathMatches };
  if (!pathMatches) return { ...common, ...path, status: 'path_mismatch' };
  if (current.phase === 'prepared') return { ...common, ...path, status: 'prepared' };
  return {
    ...common,
    ...path,
    status: current.contentSha256 === fileSha256 ? 'in_sync' : 'content_drift',
    pathMatches,
  };
}

const MAX_STUCK_INSPECT_READS_PER_PATH = 2;
const MAX_STUCK_INSPECT_READS = 3;

function incrementCounter(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrementCounter(map: Map<string, number>, key: string): void {
  const remaining = (map.get(key) ?? 1) - 1;
  if (remaining > 0) map.set(key, remaining);
  else map.delete(key);
}

export function createDurableConfigCoordinator(input: {
  store: DurableConfigStore;
  ownerId: string;
  now?: () => number;
  /** Bound on each shared-volume read made by `inspect()` (the hot-reload
   *  watcher polls it periodically). Defaults to 30 s. */
  inspectReadTimeoutMs?: number;
  /** Optional filesystem hooks for deterministic testing of I/O races and hangs. */
  fs?: {
    readFile?: ReadConfigBytes;
    realpath?: (path: string) => Promise<string>;
    open?: (path: string) => Promise<FileHandle>;
  };
}): DurableConfigCoordinator {
  const ownerId = boundedString(input.ownerId, 'ownerId');
  const now = input.now ?? Date.now;
  const inspectReadTimeoutMs = input.inspectReadTimeoutMs ?? 30_000;
  if (typeof inspectReadTimeoutMs !== 'number'
      || !Number.isSafeInteger(inspectReadTimeoutMs)
      || inspectReadTimeoutMs < 1
      || inspectReadTimeoutMs > MAX_INSPECT_READ_TIMEOUT_MS) {
    throw new Error('durable config inspectReadTimeoutMs is invalid');
  }
  const readBytes: ReadConfigBytes = input.fs?.readFile
    ?? (async (target, handle) => handle ? handle.readFile() : readFile(target));
  const openFile = input.fs?.open ?? (async (target: string) => open(target, 'r'));
  const resolveRealpath = input.fs?.realpath ?? realpath;
  const localTails = new Map<DurableConfigScope, Promise<void>>();
  // In-flight inspect reads (both still within their timeout and timed-out but
  // not yet settled). The underlying fs call cannot be cancelled and holds a
  // worker-pool thread until it settles, so admission is capped on all active
  // reads while `stuckInspectReads` tracks only timed-out reads for stall
  // health reporting.
  const activeInspectReads = new Map<string, number>();
  let activeInspectReadTotal = 0;
  const stuckInspectReads = new Map<string, number>();
  let stuckInspectReadTotal = 0;
  // Tracks how long the stuck-read cap has remained saturated so external
  // health checks can observe a permanently stalled shared-volume mount.
  let readStalledSince: number | undefined;

  function readTimestamp(minTimestamp = 0): number {
    const timestamp = now();
    if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0) {
      throw new Error('durable config timestamp is invalid');
    }
    return Math.max(timestamp, minTimestamp);
  }

  const stuckReadCapReached = (): boolean => stuckInspectReadTotal >= MAX_STUCK_INSPECT_READS
    || [...stuckInspectReads.values()].some(count => count >= MAX_STUCK_INSPECT_READS_PER_PATH);

  const noteStall = (): void => {
    const full = stuckReadCapReached();
    if (!full) {
      readStalledSince = undefined;
    } else if (readStalledSince === undefined) {
      try {
        readStalledSince = readTimestamp();
      } catch {
        readStalledSince = Date.now();
      }
    }
  };

  async function snapshotWithStablePath(
    scope: DurableConfigScope,
    path: string,
    mismatchError = 'durable_config_path_mismatch',
  ): Promise<{
    identity: { pathSha256: string; lexicalPathSha256: string; canonicalPath: string };
    file: { sha256: string; parsed: unknown };
  }> {
    const beforeIdentity = await configPathIdentity(path, resolveRealpath);
    const file = await snapshotBoundToCanonicalPath({
      scope,
      path,
      canonicalPath: beforeIdentity.canonicalPath,
      openFile,
      readBytes,
      mismatchError,
    });
    const afterIdentity = await configPathIdentity(path, resolveRealpath);
    if (beforeIdentity.pathSha256 !== afterIdentity.pathSha256) {
      throw new Error(mismatchError);
    }
    return { identity: afterIdentity, file };
  }

  async function boundedInspectRead<T>(path: string, read: () => Promise<T>): Promise<T> {
    const readKey = resolve(path);
    if ((activeInspectReads.get(readKey) ?? 0) >= MAX_STUCK_INSPECT_READS_PER_PATH
        || activeInspectReadTotal >= MAX_STUCK_INSPECT_READS) {
      if (stuckReadCapReached()) throw new Error('durable_config_read_still_pending');
      throw new DurableConfigReadCapacityError();
    }
    incrementCounter(activeInspectReads, readKey);
    activeInspectReadTotal += 1;

    let releasedActive = false;
    const releaseActive = (): void => {
      if (releasedActive) return;
      releasedActive = true;
      decrementCounter(activeInspectReads, readKey);
      activeInspectReadTotal -= 1;
    };

    let pending: Promise<T>;
    try {
      pending = read();
    } catch (error) {
      releaseActive();
      throw error;
    }

    let timedOut = false;
    let releasedStuck = false;
    const releaseStuck = (): void => {
      if (!timedOut || releasedStuck) return;
      releasedStuck = true;
      decrementCounter(stuckInspectReads, readKey);
      stuckInspectReadTotal -= 1;
      noteStall();
    };

    const onSettled = (): void => {
      releaseActive();
      releaseStuck();
    };
    pending.then(onSettled, onSettled);

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (releasedActive) return;
        timedOut = true;
        incrementCounter(stuckInspectReads, readKey);
        stuckInspectReadTotal += 1;
        noteStall();
        reject(new Error(`durable_config_read_timeout: no answer after ${inspectReadTimeoutMs}ms`));
      }, inspectReadTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The one coordination-store read behind `readCommitted`. Never touches the file. */
  async function readCasRecord(scope: DurableConfigScope): Promise<{
    record?: DurableAuxiliaryStateRecord;
    current?: ParsedDurableConfigCasValue;
  }> {
    const record = await input.store.readAuxiliaryState(stateKey(scope));
    return record ? { record, current: parseRecord(record, scope) } : {};
  }

  async function commit(inputValue: {
    lease: SessionLease;
    expectedRevision: number | null;
    value: DurableConfigCasValue;
  }): Promise<DurableAuxiliaryStateRecord> {
    const result = await input.store.writeAuxiliaryState({
      lease: inputValue.lease,
      expectedRevision: inputValue.expectedRevision,
      value: inputValue.value as unknown as DurableJson,
    });
    if (result.kind !== 'written') throw new Error(`durable_config_cas_${result.kind}`);
    return result.record;
  }

  return {
    readStalledSince: () => readStalledSince,
    async inspect({ scope, path }): Promise<DurableConfigInspection> {
      const { identity, file } = await boundedInspectRead(path, () => snapshotWithStablePath(scope, path));
      const record = await input.store.readAuxiliaryState(stateKey(scope));
      const current = record ? parseRecord(record, scope) : undefined;
      return inspection(scope, file.sha256, record, current, identity.pathSha256);
    },

    async readCommitted({ scope }): Promise<DurableConfigCommitted> {
      const { record, current } = await readCasRecord(scope);
      if (!record || !current) return { scope };
      return {
        scope,
        recordRevision: record.revision,
        phase: current.phase,
        committedSha256: current.contentSha256,
      };
    },

    async reconcile({
      scope,
      path,
      expectedCommittedSha256,
      expectedFileSha256,
      actor,
    }): Promise<DurableConfigInspection> {
      digest(expectedCommittedSha256, 'expectedCommittedSha256');
      digest(expectedFileSha256, 'expectedFileSha256');
      const previous = localTails.get(scope) ?? Promise.resolve();
      let releaseLocal!: () => void;
      const localGate = new Promise<void>(resolve => { releaseLocal = resolve; });
      const localTail = previous.catch(() => undefined).then(() => localGate);
      localTails.set(scope, localTail);
      await previous.catch(() => undefined);
      try {
        const key = stateKey(scope);
        const acquired = await input.store.acquireSessionLease({
          sessionKey: key,
          ownerId,
          leaseDurationMs: LEASE_DURATION_MS,
        });
        if (acquired.kind !== 'acquired') throw new DurableConfigBusyError();
        const lease = acquired.lease;
        try {
          const { identity: { pathSha256 }, file } = await snapshotWithStablePath(scope, path);
          const record = await input.store.readAuxiliaryState(key);
          if (!record) throw new Error('durable_config_reconcile_uninitialized');
          const current = parseRecord(record, scope);
          if (current.version !== RECORD_VERSION || current.phase !== 'committed') {
            throw new Error('durable_config_reconcile_requires_committed_v2');
          }
          if (current.pathSha256 !== pathSha256) {
            throw new Error('durable_config_path_mismatch');
          }
          if (current.contentSha256 !== expectedCommittedSha256) {
            throw new Error('durable_config_reconcile_committed_sha_mismatch');
          }
          if (file.sha256 !== expectedFileSha256) {
            throw new Error('durable_config_reconcile_file_sha_mismatch');
          }
          if (current.contentSha256 === file.sha256) {
            throw new Error('durable_config_reconcile_not_drifted');
          }
          const beforeCommitPath = await configPathIdentity(path, resolveRealpath);
          if (beforeCommitPath.pathSha256 !== pathSha256) {
            throw new Error('durable_config_path_mismatch');
          }
          const operationId = randomUUID();
          const committedAt = readTimestamp(current.updatedAt);
          const reconciled: DurableConfigCasValue = {
            ...current,
            operationId,
            baseSha256: current.contentSha256,
            contentSha256: file.sha256,
            updatedAt: committedAt,
            audit: appendAudit(current, {
              operationId,
              writerId: attributedWriterId(ownerId, actor),
              outcome: 'reconciled_external',
              baseSha256: current.contentSha256,
              contentSha256: file.sha256,
              changedPaths: ['<external-reconcile>'],
              committedAt,
            }),
          };
          const written = await commit({
            lease,
            expectedRevision: record.revision,
            value: reconciled,
          });
          return inspection(scope, file.sha256, written, reconciled, pathSha256);
        } finally {
          await input.store.releaseSessionLease(lease).catch(() => undefined);
        }
      } finally {
        releaseLocal();
        if (localTails.get(scope) === localTail) localTails.delete(scope);
      }
    },

    async rebindPath({
      scope,
      path,
      expectedRecordRevision,
      expectedBoundPathSha256,
      expectedCurrentPathSha256,
      expectedCommittedSha256,
      expectedFileSha256,
      reconcileContent = false,
    }): Promise<DurableConfigInspection> {
      if (typeof reconcileContent !== 'boolean') {
        throw new Error('durable config reconcileContent is invalid');
      }
      if (!Number.isSafeInteger(expectedRecordRevision) || expectedRecordRevision < 1) {
        throw new Error('durable config expectedRecordRevision is invalid');
      }
      digest(expectedBoundPathSha256, 'expectedBoundPathSha256');
      digest(expectedCurrentPathSha256, 'expectedCurrentPathSha256');
      digest(expectedCommittedSha256, 'expectedCommittedSha256');
      digest(expectedFileSha256, 'expectedFileSha256');
      const previous = localTails.get(scope) ?? Promise.resolve();
      let releaseLocal!: () => void;
      const localGate = new Promise<void>(resolve => { releaseLocal = resolve; });
      const localTail = previous.catch(() => undefined).then(() => localGate);
      localTails.set(scope, localTail);
      await previous.catch(() => undefined);
      try {
        const key = stateKey(scope);
        const acquired = await input.store.acquireSessionLease({
          sessionKey: key,
          ownerId,
          leaseDurationMs: LEASE_DURATION_MS,
        });
        if (acquired.kind !== 'acquired') throw new DurableConfigBusyError();
        const lease = acquired.lease;
        try {
          // Resolve the current path only after the distributed lease is held:
          // a queued rebind proof must not survive an alias change while it
          // waits for another writer. Re-resolve around the file snapshot and
          // again before commit so a moving symlink/procfs alias fails closed.
          const { identity: { pathSha256 }, file } = await snapshotWithStablePath(
            scope,
            path,
            'durable_config_rebind_current_path_sha_mismatch',
          );
          const record = await input.store.readAuxiliaryState(key);
          if (!record) throw new Error('durable_config_rebind_uninitialized');
          if (record.revision !== expectedRecordRevision) {
            throw new Error('durable_config_rebind_revision_mismatch');
          }
          const current = parseRecord(record, scope);
          if (current.version !== RECORD_VERSION || current.phase !== 'committed') {
            throw new Error('durable_config_rebind_requires_committed_v2');
          }
          if (current.pathSha256 !== expectedBoundPathSha256) {
            throw new Error('durable_config_rebind_bound_path_sha_mismatch');
          }
          if (pathSha256 !== expectedCurrentPathSha256) {
            throw new Error('durable_config_rebind_current_path_sha_mismatch');
          }
          if (current.pathSha256 === pathSha256) {
            throw new Error('durable_config_rebind_not_mismatched');
          }
          if (current.contentSha256 !== expectedCommittedSha256) {
            throw new Error('durable_config_rebind_committed_sha_mismatch');
          }
          if (file.sha256 !== expectedFileSha256) {
            throw new Error('durable_config_rebind_file_sha_mismatch');
          }
          const contentDrifted = current.contentSha256 !== file.sha256;
          if (!reconcileContent && contentDrifted) {
            throw new Error('durable_config_rebind_content_drift');
          }
          if (reconcileContent && !contentDrifted) {
            throw new Error('durable_config_rebind_reconcile_not_drifted');
          }
          const beforeCommitPath = await configPathIdentity(path, resolveRealpath);
          if (beforeCommitPath.pathSha256 !== pathSha256) {
            throw new Error('durable_config_rebind_current_path_sha_mismatch');
          }
          const operationId = randomUUID();
          const committedAt = readTimestamp(current.updatedAt);
          const rebound: DurableConfigCasValue = {
            ...current,
            operationId,
            baseSha256: current.contentSha256,
            contentSha256: file.sha256,
            pathSha256,
            updatedAt: committedAt,
            audit: appendAudit(current, {
              operationId,
              writerId: ownerId,
              // Reuse the existing audit outcome so older readers can still
              // parse the record after a rollback. The marker and optional
              // path hashes distinguish this from content reconciliation.
              outcome: 'reconciled_external',
              baseSha256: current.contentSha256,
              contentSha256: file.sha256,
              basePathSha256: current.pathSha256,
              pathSha256,
              changedPaths: reconcileContent
                ? ['<external-reconcile>', '<path-identity-rebind>']
                : ['<path-identity-rebind>'],
              committedAt,
            }),
          };
          const written = await commit({
            lease,
            expectedRevision: record.revision,
            value: rebound,
          });
          let postCommitFileSha256 = file.sha256;
          let postCommitFailure: string | undefined;
          let postCommitError: unknown;
          try {
            const postCommit = await snapshotWithStablePath(
              scope,
              path,
              'durable_config_rebind_current_path_sha_mismatch',
            );
            postCommitFileSha256 = postCommit.file.sha256;
            if (postCommit.identity.pathSha256 !== pathSha256) {
              postCommitFailure = 'durable_config_rebind_current_path_sha_mismatch';
            } else if (postCommit.file.sha256 !== file.sha256) {
              postCommitFailure = 'durable_config_rebind_content_drift';
            }
          } catch (error) {
            if ((error as Error).message === 'durable_config_rebind_current_path_sha_mismatch') {
              try {
                // A same-inode content write also changes stable metadata. Read
                // the current state once to distinguish that from a real path
                // switch so rollback records failed_changed with the right hash.
                const current = await snapshotWithStablePath(
                  scope,
                  path,
                  'durable_config_rebind_current_path_sha_mismatch',
                );
                postCommitFileSha256 = current.file.sha256;
                if (current.identity.pathSha256 !== pathSha256) {
                  postCommitFailure = 'durable_config_rebind_current_path_sha_mismatch';
                } else if (current.file.sha256 !== file.sha256) {
                  postCommitFailure = 'durable_config_rebind_content_drift';
                } else {
                  postCommitFailure = 'durable_config_rebind_current_path_sha_mismatch';
                }
              } catch (classificationError) {
                postCommitFailure = 'durable_config_rebind_post_commit_verification_failed';
                postCommitError = new AggregateError(
                  [error, classificationError],
                  'durable_config_rebind_verification_and_classification_failed',
                );
              }
            } else {
              postCommitFailure = 'durable_config_rebind_post_commit_verification_failed';
              postCommitError = error;
            }
          }
          if (postCommitFailure) {
            const rollbackOperationId = randomUUID();
            const contentChanged = postCommitFailure === 'durable_config_rebind_content_drift';
            try {
              const rollbackAt = readTimestamp(rebound.updatedAt);
              const rolledBack: DurableConfigCasValue = {
                ...current,
                operationId: rollbackOperationId,
                updatedAt: rollbackAt,
                audit: appendAudit(rebound, {
                  operationId: rollbackOperationId,
                  writerId: ownerId,
                  outcome: contentChanged ? 'failed_changed' : 'failed_unchanged',
                  baseSha256: current.contentSha256,
                  contentSha256: contentChanged ? postCommitFileSha256 : current.contentSha256,
                  basePathSha256: current.pathSha256,
                  pathSha256,
                  changedPaths: ['<path-identity-rebind-rolled-back>'],
                  committedAt: rollbackAt,
                }),
              };
              await commit({
                lease,
                expectedRevision: written.revision,
                value: rolledBack,
              });
            } catch (rollbackError) {
              throw new Error('durable_config_rebind_rollback_failed', {
                cause: {
                  postCommitFailure,
                  ...(postCommitError !== undefined ? { postCommitError } : {}),
                  rollbackError,
                },
              });
            }
            if (postCommitError !== undefined) {
              throw new Error(postCommitFailure, { cause: postCommitError });
            }
            throw new Error(postCommitFailure);
          }
          return inspection(scope, postCommitFileSha256, written, rebound, pathSha256);
        } finally {
          await input.store.releaseSessionLease(lease).catch(() => undefined);
        }
      } finally {
        releaseLocal();
        if (localTails.get(scope) === localTail) localTails.delete(scope);
      }
    },

    async run<T>({ scope, path, mutation, actor }: {
      scope: DurableConfigScope;
      path: string;
      mutation: (boundPath: string) => Promise<T>;
      actor?: ConfigActor;
    }): Promise<T> {
      if (mutation.length < 1) throw new Error('durable_config_mutation_path_required');
      const previous = localTails.get(scope) ?? Promise.resolve();
      let releaseLocal!: () => void;
      const localGate = new Promise<void>(resolve => { releaseLocal = resolve; });
      const localTail = previous.catch(() => undefined).then(() => localGate);
      localTails.set(scope, localTail);
      await previous.catch(() => undefined);
      try {
        const key = stateKey(scope);
        // Only retry contention before we read or prepare the write. Once we
        // hold the lease, any CAS error is real and the mutation is never replayed.
        const acquire = () => input.store.acquireSessionLease({
          sessionKey: key,
          ownerId,
          leaseDurationMs: LEASE_DURATION_MS,
        });
        let acquired = await acquire();
        for (const delayMs of WRITE_LEASE_RETRY_DELAYS_MS) {
          if (acquired.kind === 'acquired') break;
          await sleep(delayMs);
          acquired = await acquire();
        }
        if (acquired.kind !== 'acquired') throw new DurableConfigBusyError();
        const lease = acquired.lease;
        try {
          const {
            identity: initialIdentity,
            file: before,
          } = await snapshotWithStablePath(scope, path);
          const { pathSha256, lexicalPathSha256 } = initialIdentity;
          let record = await input.store.readAuxiliaryState(key);
          let current = record ? parseRecord(record, scope) : undefined;

          if (current?.version === RECORD_VERSION && current.pathSha256 !== pathSha256) {
            // v2 originally hashed the lexical absolute path. Rebind only
            // when the record proves it belongs to this exact access path;
            // unrelated files remain a hard mismatch. An interrupted prepared
            // record is ambiguous and must never be implicitly rebound or
            // recovered across a path change.
            if (current.pathSha256 !== lexicalPathSha256) {
              throw new Error('durable_config_path_mismatch');
            }
            if (current.phase === 'prepared') {
              throw new Error('durable_config_path_identity_unbound');
            }
            if (current.contentSha256 !== before.sha256) {
              throw new Error('durable_config_content_drift');
            }
            const rebound: DurableConfigCasValue = {
              ...current,
              pathSha256,
              updatedAt: readTimestamp(current.updatedAt),
            };
            record = await commit({ lease, expectedRevision: record!.revision, value: rebound });
            current = rebound;
          }

          if (current?.version === LEGACY_RECORD_VERSION) {
            // v1 records predate path identity. A committed record can only be
            // bound when the candidate file still has exactly the committed
            // bytes. An interrupted prepared record is ambiguous: its bytes may
            // belong to a different path, so never guess during migration.
            if (current.phase === 'prepared') {
              throw new Error('durable_config_path_identity_unbound');
            }
            if (current.contentSha256 !== before.sha256) {
              throw new Error('durable_config_content_drift');
            }
            const upgraded: DurableConfigCasValue = {
              ...current,
              version: RECORD_VERSION,
              pathSha256,
              updatedAt: readTimestamp(current.updatedAt),
            };
            record = await commit({ lease, expectedRevision: record!.revision, value: upgraded });
            current = upgraded;
          }

          if (current?.phase === 'prepared') {
            const recoveredChanged = before.sha256 !== current.baseSha256;
            const recoveredAt = readTimestamp(current.updatedAt);
            const recovered: DurableConfigCasValue = {
              ...current,
              phase: 'committed',
              contentSha256: before.sha256,
              updatedAt: recoveredAt,
              audit: appendAudit(current, {
                operationId: current.operationId,
                writerId: ownerId,
                outcome: recoveredChanged ? 'recovered_changed' : 'recovered_unchanged',
                baseSha256: current.baseSha256,
                contentSha256: before.sha256,
                changedPaths: recoveredChanged ? ['<recovered>'] : [],
                committedAt: recoveredAt,
              }),
            };
            record = await commit({ lease, expectedRevision: record!.revision, value: recovered });
            current = recovered;
          }

          if (current?.phase === 'committed' && current.contentSha256 !== before.sha256) {
            throw new Error('durable_config_content_drift');
          }

          const operationId = randomUUID();
          const prepared: DurableConfigCasValue = {
            version: RECORD_VERSION,
            type: RECORD_TYPE,
            scope,
            pathSha256,
            phase: 'prepared',
            operationId,
            baseSha256: before.sha256,
            contentSha256: before.sha256,
            updatedAt: readTimestamp(current?.updatedAt ?? 0),
            audit: current?.audit ?? [],
          };
          record = await commit({ lease, expectedRevision: record?.revision ?? null, value: prepared });

          let result: T;
          let failure: unknown;
          try {
            result = await runWithDurableConfigPathBinding(
              path,
              initialIdentity.canonicalPath,
              () => mutation(initialIdentity.canonicalPath),
            );
          } catch (error) {
            failure = error;
            result = undefined as T;
          }

          const afterSnapshot = await snapshotWithStablePath(scope, path);
          if (afterSnapshot.identity.pathSha256 !== pathSha256) {
            throw new Error('durable_config_path_mismatch');
          }
          const after = afterSnapshot.file;
          const didChange = before.sha256 !== after.sha256;
          const committedAt = readTimestamp(prepared.updatedAt);
          const committed: DurableConfigCasValue = {
            ...prepared,
            phase: 'committed',
            contentSha256: after.sha256,
            updatedAt: committedAt,
            audit: appendAudit(prepared, {
              operationId,
              writerId: attributedWriterId(ownerId, actor),
              outcome: failure
                ? didChange ? 'failed_changed' : 'failed_unchanged'
                : 'committed',
              baseSha256: before.sha256,
              contentSha256: after.sha256,
              changedPaths: changedPaths(scope, before.parsed, after.parsed),
              committedAt,
            }),
          };
          await commit({ lease, expectedRevision: record.revision, value: committed });
          if (failure) throw failure;
          return result;
        } finally {
          await input.store.releaseSessionLease(lease).catch(() => undefined);
        }
      } finally {
        releaseLocal();
        if (localTails.get(scope) === localTail) localTails.delete(scope);
      }
    },
  };
}
