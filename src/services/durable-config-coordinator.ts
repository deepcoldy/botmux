import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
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

const RECORD_TYPE = 'botmux.config.cas';
const LEGACY_RECORD_VERSION = 1;
const RECORD_VERSION = 2;
const MAX_AUDIT_ENTRIES = 64;
const LEASE_DURATION_MS = 300_000;
const WRITE_LEASE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 400, 400] as const;

export class DurableConfigBusyError extends Error {
  readonly code = 'durable_config_busy';

  constructor() {
    super('durable_config_busy');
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

export interface DurableConfigAuditView {
  operationId: string;
  writerId: string;
  /** Parsed from `writerId` when the write was attributed; absent for anonymous writers. */
  actor?: ConfigActor;
  outcome: ConfigAuditEntry['outcome'];
  baseSha256: string;
  contentSha256: string;
  changedPaths: string[];
  committedAt: number;
}

export interface DurableConfigHistory {
  scope: DurableConfigScope;
  recordRevision?: number;
  phase?: 'prepared' | 'committed';
  committedSha256?: string;
  /** Oldest first, capped at the record's audit ring size. */
  audit: DurableConfigAuditView[];
}

export interface DurableConfigCoordinator {
  inspect(input: {
    scope: DurableConfigScope;
    path: string;
  }): Promise<DurableConfigInspection>;
  history(input: {
    scope: DurableConfigScope;
  }): Promise<DurableConfigHistory>;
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
    mutation: () => Promise<T>;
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

async function configPathIdentity(path: string): Promise<{
  pathSha256: string;
  lexicalPathSha256: string;
}> {
  const normalizedPath = resolve(path);
  // Canonicalize only the parent directory. The group-context document may
  // not exist yet, while its shared parent is required to exist before a
  // durable write. This also makes stable directory aliases (for example a
  // pinned /proc/<pid>/fd directory) share one CAS identity without giving up
  // the alias as the actual I/O path.
  const canonicalPath = join(await realpath(dirname(normalizedPath)), basename(normalizedPath));
  return {
    pathSha256: sha256(Buffer.from(canonicalPath, 'utf8')),
    lexicalPathSha256: sha256(Buffer.from(normalizedPath, 'utf8')),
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

async function snapshot(scope: DurableConfigScope, path: string): Promise<{
  sha256: string;
  parsed: unknown;
}> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    bytes = Buffer.from(scope === 'bots'
      ? '[]\n'
      : scope === 'group-context'
        ? '{"schemaVersion":1,"configs":{}}\n'
        : '{}\n', 'utf8');
  }
  return { sha256: sha256(bytes), parsed: parseConfigBytes(scope, bytes) };
}

function configMap(scope: DurableConfigScope, value: unknown): Map<string, unknown> {
  if (scope === 'global') {
    return new Map(Object.entries(value as Record<string, unknown>));
  }
  if (scope === 'group-context') {
    const registry = value as Record<string, unknown>;
    const configs = registry.configs && typeof registry.configs === 'object' && !Array.isArray(registry.configs)
      ? registry.configs as Record<string, unknown>
      : {};
    const out = new Map<string, unknown>();
    out.set('schemaVersion', registry.schemaVersion);
    for (const [chatId, settings] of Object.entries(configs)) {
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        out.set(`configs.${chatId}`, settings);
        continue;
      }
      for (const [key, field] of Object.entries(settings)) {
        out.set(`configs.${chatId}.${key}`, field);
      }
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

function changedPaths(scope: DurableConfigScope, before: unknown, after: unknown): string[] {
  const left = configMap(scope, before);
  const right = configMap(scope, after);
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter(key => !left.has(key) || !right.has(key) || hash(left.get(key)) !== hash(right.get(key)))
    .sort()
    .slice(0, 256);
}

function boundedString(value: unknown, label: string, max = 256): string {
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
    if (!['committed', 'reconciled_external', 'recovered_changed', 'recovered_unchanged', 'failed_changed', 'failed_unchanged']
      .includes(String(raw.outcome))) {
      throw new Error(`durable config audit[${index}] outcome is invalid`);
    }
    if (!Array.isArray(raw.changedPaths)
        || raw.changedPaths.length > 256
        || raw.changedPaths.some(path => typeof path !== 'string' || !path || path.length > 512)) {
      throw new Error(`durable config audit[${index}] changedPaths is invalid`);
    }
    const committedAt = Number(raw.committedAt);
    if (!Number.isSafeInteger(committedAt) || committedAt < 0) {
      throw new Error(`durable config audit[${index}] committedAt is invalid`);
    }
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
  const updatedAt = Number(value.updatedAt);
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new Error('durable config CAS updatedAt is invalid');
  }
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
  return !!actor && ACTOR_TOKEN.test(actor.via) && ACTOR_TOKEN.test(actor.id);
}

/**
 * Fold the actor into the audit `writerId`.
 *
 * Every daemon version validates `writerId` only as a bounded string, so the
 * suffix round-trips through older daemons that re-append the audit ring,
 * while a new structured field would be silently dropped by them.
 */
export function attributedWriterId(ownerId: string, actor: ConfigActor | undefined): string {
  if (!actor || !ACTOR_TOKEN.test(actor.via) || !ACTOR_TOKEN.test(actor.id)) return ownerId;
  const suffix = `${ACTOR_SEPARATOR}${actor.via}${ACTOR_ID_SEPARATOR}${actor.id}`;
  return `${ownerId.slice(0, 256 - suffix.length)}${suffix}`;
}

export function parseAttributedWriterId(writerId: string): { ownerId: string; actor?: ConfigActor } {
  const viaAt = writerId.lastIndexOf(ACTOR_SEPARATOR);
  const idAt = writerId.lastIndexOf(ACTOR_ID_SEPARATOR);
  if (viaAt < 0 || idAt < viaAt) return { ownerId: writerId };
  const via = writerId.slice(viaAt + ACTOR_SEPARATOR.length, idAt);
  const id = writerId.slice(idAt + ACTOR_ID_SEPARATOR.length);
  if (!ACTOR_TOKEN.test(via) || !ACTOR_TOKEN.test(id)) return { ownerId: writerId };
  return { ownerId: writerId.slice(0, viaAt), actor: { via, id } };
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

export function createDurableConfigCoordinator(input: {
  store: DurableConfigStore;
  ownerId: string;
  now?: () => number;
  /** Bound on each shared-volume read made by `inspect()` (the hot-reload
   *  watcher polls it periodically). Defaults to 30 s. */
  inspectReadTimeoutMs?: number;
}): DurableConfigCoordinator {
  const ownerId = boundedString(input.ownerId, 'ownerId');
  const now = input.now ?? Date.now;
  const inspectReadTimeoutMs = input.inspectReadTimeoutMs ?? 30_000;
  const localTails = new Map<DurableConfigScope, Promise<void>>();
  // Reads that timed out and have not settled yet. The underlying fs call
  // cannot be cancelled and keeps holding a worker-pool thread, so the number
  // of such reads is capped. Below the cap a timed-out path can be retried;
  // at the cap, inspections fail fast until a stuck read drains.
  const stuckInspectReads = new Map<string, number>();
  let stuckInspectReadTotal = 0;
  // Tracks how long the stuck-read cap has remained saturated so external
  // health checks can observe a permanently stalled shared-volume mount.
  let readStalledSince: number | undefined;
  const noteStall = (): void => {
    const full = stuckInspectReadTotal >= MAX_STUCK_INSPECT_READS
      || [...stuckInspectReads.values()].some(count => count >= MAX_STUCK_INSPECT_READS_PER_PATH);
    if (!full) readStalledSince = undefined;
    else readStalledSince ??= now();
  };

  async function boundedInspectRead<T>(path: string, read: () => Promise<T>): Promise<T> {
    if ((stuckInspectReads.get(path) ?? 0) >= MAX_STUCK_INSPECT_READS_PER_PATH
        || stuckInspectReadTotal >= MAX_STUCK_INSPECT_READS) {
      throw new Error('durable_config_read_still_pending');
    }
    const pending = read();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        stuckInspectReads.set(path, (stuckInspectReads.get(path) ?? 0) + 1);
        stuckInspectReadTotal += 1;
        noteStall();
        const release = (): void => {
          const remaining = (stuckInspectReads.get(path) ?? 1) - 1;
          if (remaining > 0) stuckInspectReads.set(path, remaining);
          else stuckInspectReads.delete(path);
          stuckInspectReadTotal -= 1;
          noteStall();
        };
        pending.then(release, release);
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

  /** The one coordination-store read behind `history` and `readCommitted`. Never touches the file. */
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
      const { pathSha256 } = await boundedInspectRead(path, () => configPathIdentity(path));
      const file = await boundedInspectRead(path, () => snapshot(scope, path));
      const record = await input.store.readAuxiliaryState(stateKey(scope));
      const current = record ? parseRecord(record, scope) : undefined;
      return inspection(scope, file.sha256, record, current, pathSha256);
    },

    async history({ scope }): Promise<DurableConfigHistory> {
      const { record, current } = await readCasRecord(scope);
      if (!record || !current) return { scope, audit: [] };
      return {
        scope,
        recordRevision: record.revision,
        phase: current.phase,
        committedSha256: current.contentSha256,
        audit: current.audit.map(entry => {
          const { actor } = parseAttributedWriterId(entry.writerId);
          return {
            operationId: entry.operationId,
            writerId: entry.writerId,
            ...(actor ? { actor } : {}),
            outcome: entry.outcome,
            baseSha256: entry.baseSha256,
            contentSha256: entry.contentSha256,
            changedPaths: [...entry.changedPaths],
            committedAt: entry.committedAt,
          };
        }),
      };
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
      const { pathSha256 } = await configPathIdentity(path);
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
        if (acquired.kind !== 'acquired') throw new Error('durable_config_busy');
        const lease = acquired.lease;
        try {
          const file = await snapshot(scope, path);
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
          const operationId = randomUUID();
          const committedAt = now();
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
        if (acquired.kind !== 'acquired') throw new Error('durable_config_busy');
        const lease = acquired.lease;
        try {
          // Resolve the current path only after the distributed lease is held:
          // a queued rebind proof must not survive an alias change while it
          // waits for another writer. Re-resolve around the file snapshot and
          // again before commit so a moving symlink/procfs alias fails closed.
          const beforeSnapshotPath = await configPathIdentity(path);
          const file = await snapshot(scope, path);
          const afterSnapshotPath = await configPathIdentity(path);
          if (beforeSnapshotPath.pathSha256 !== afterSnapshotPath.pathSha256) {
            throw new Error('durable_config_rebind_current_path_sha_mismatch');
          }
          const pathSha256 = afterSnapshotPath.pathSha256;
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
          const beforeCommitPath = await configPathIdentity(path);
          if (beforeCommitPath.pathSha256 !== pathSha256) {
            throw new Error('durable_config_rebind_current_path_sha_mismatch');
          }
          const operationId = randomUUID();
          const committedAt = now();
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
            const postCommitPathBefore = await configPathIdentity(path);
            const postCommitFile = await snapshot(scope, path);
            const postCommitPathAfter = await configPathIdentity(path);
            postCommitFileSha256 = postCommitFile.sha256;
            if (postCommitPathBefore.pathSha256 !== pathSha256
                || postCommitPathAfter.pathSha256 !== pathSha256) {
              postCommitFailure = 'durable_config_rebind_current_path_sha_mismatch';
            } else if (postCommitFile.sha256 !== file.sha256) {
              postCommitFailure = 'durable_config_rebind_content_drift';
            }
          } catch (error) {
            postCommitFailure = 'durable_config_rebind_post_commit_verification_failed';
            postCommitError = error;
          }
          if (postCommitFailure) {
            const rollbackOperationId = randomUUID();
            const rollbackAt = now();
            const contentChanged = postCommitFailure === 'durable_config_rebind_content_drift';
            const rolledBack: DurableConfigCasValue = {
              ...current,
              operationId: rollbackOperationId,
              updatedAt: rollbackAt,
              audit: appendAudit(current, {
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
      mutation: () => Promise<T>;
      actor?: ConfigActor;
    }): Promise<T> {
      const { pathSha256, lexicalPathSha256 } = await configPathIdentity(path);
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
          const before = await snapshot(scope, path);
          let record = await input.store.readAuxiliaryState(key);
          let current = record ? parseRecord(record, scope) : undefined;

          if (current?.version === RECORD_VERSION && current.pathSha256 !== pathSha256) {
            // v2 originally hashed the lexical absolute path. Rebind only
            // when the record proves it belongs to this exact access path;
            // unrelated files remain a hard mismatch. A committed record
            // must still match the current bytes before its identity changes.
            if (current.pathSha256 !== lexicalPathSha256) {
              throw new Error('durable_config_path_mismatch');
            }
            if (current.phase === 'committed' && current.contentSha256 !== before.sha256) {
              throw new Error('durable_config_content_drift');
            }
            const rebound: DurableConfigCasValue = {
              ...current,
              pathSha256,
              updatedAt: now(),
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
              updatedAt: now(),
            };
            record = await commit({ lease, expectedRevision: record!.revision, value: upgraded });
            current = upgraded;
          }

          if (current?.phase === 'prepared') {
            const recoveredChanged = before.sha256 !== current.baseSha256;
            const recovered: DurableConfigCasValue = {
              ...current,
              phase: 'committed',
              contentSha256: before.sha256,
              updatedAt: now(),
              audit: appendAudit(current, {
                operationId: current.operationId,
                writerId: ownerId,
                outcome: recoveredChanged ? 'recovered_changed' : 'recovered_unchanged',
                baseSha256: current.baseSha256,
                contentSha256: before.sha256,
                changedPaths: recoveredChanged ? ['<recovered>'] : [],
                committedAt: now(),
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
            updatedAt: now(),
            audit: current?.audit ?? [],
          };
          record = await commit({ lease, expectedRevision: record?.revision ?? null, value: prepared });

          let result: T;
          let failure: unknown;
          try {
            result = await mutation();
          } catch (error) {
            failure = error;
            result = undefined as T;
          }

          const after = await snapshot(scope, path);
          const didChange = before.sha256 !== after.sha256;
          const committedAt = now();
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
