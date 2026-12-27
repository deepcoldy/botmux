import { normalizeVcMeetingListenerPolicy, resolveVcMeetingListenerPolicy, type VcMeetingListenerPolicy } from './vc-meeting-listener-policy.js';
import { isVcMeetingInviterGrant, type VcMeetingInviterGrant } from './vc-meeting-inviter-policy.js';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import {
  StoreFileUnavailableError,
  hasQuarantinedSibling,
  quarantineStoreFileIfUnchanged,
  storeFileExistsStrict,
  type StoreFileRead,
} from '../utils/json-file.js';
import { normalizeVcMeetingProfileInstructions } from './vc-meeting-profile-instructions.js';
import type {
  VcMeetingConsumerManagedSink,
  VcMeetingConsumerProfileFilter,
  VcMeetingConsumerResponseMode,
  VcMeetingListenerOutputPlacement,
} from '../types.js';
import type { VcMeetingActivityType } from '../vc-agent/types.js';
import type { VcMeetingPreparationQaMode } from './vc-meeting-preparations-store.js';

const RUNTIME_SCHEMA_VERSION = 3 as const;

export type VcMeetingRuntimeSelectedAgentStatus =
  | 'activating'
  | 'active'
  | 'failed'
  | 'paused';

export interface VcMeetingRuntimeSelectedAgent {
  profileId: string;
  memberId: string;
  agentAppId: string;
  label?: string;
  role: string;
  /** Frozen role instructions for this meeting membership snapshot. */
  instructions?: string;
  status: VcMeetingRuntimeSelectedAgentStatus;
  /** Last activation failure shown on the profile card. Cleared on retry/success. */
  activationError?: string;
  /**
   * The App is disabled-only and a durable member retirement was attempted but
   * failed. Such an entry must never be resurrected to active on restart (the
   * delivery epoch may already be abandoned); it stays non-deliverable until the
   * member is successfully removed / retirement is retried.
   */
  removalPending?: boolean;
  /** Separate retirement (member removal) failure reason, kept distinct from
   *  activationError so the original activation cause is not truncated away. */
  retirementError?: string;
  /**
   * The App is currently disabled-only and this row was frozen to `failed` by
   * restart reconciliation. It must never deliver (injection only takes
   * `active`), but it remains a close-lifecycle member so a durable close can
   * settle/timeout-retire its durable projection instead of the record being
   * discarded as invalid. Cleared whenever the row is rebuilt by a new apply.
   */
  disabledFrozen?: boolean;
  filter?: VcMeetingConsumerProfileFilter;
  responseMode: VcMeetingConsumerResponseMode;
  listenerPlacement: VcMeetingListenerOutputPlacement;
  capabilities: string[];
  ownedSinks: VcMeetingConsumerManagedSink[];
  /** Immutable P0/P1 delivery semantics snapshot; optional for new records until hub activation. */
  deliveryProfileHash?: string;
}

export const VC_MEETING_RUNTIME_LEGACY_PROFILE_ID = 'legacy-generalist';
export const VC_MEETING_RUNTIME_LEGACY_MEMBER_ID = 'meeting_assistant';
export const VC_MEETING_RUNTIME_LEGACY_ROLE = 'meeting_assistant';
export const VC_MEETING_RUNTIME_LEGACY_PROFILE_HASH = `sha256:${createHash('sha256')
  .update(JSON.stringify({ role: VC_MEETING_RUNTIME_LEGACY_ROLE, filter: 'all' }), 'utf8')
  .digest('hex')}`;

export interface VcMeetingRuntimeSessionRecord {
  schemaVersion: typeof RUNTIME_SCHEMA_VERSION;
  larkAppId: string;
  meeting: {
    id: string;
    meetingNo?: string;
    topic?: string;
  };
  listenerChatId: string;
  attentionTargetOpenId?: string;
  inviterManagers?: VcMeetingInviterGrant[];
  listenerChatCreatedForMeeting?: boolean;
  consumerMode?: 'pending' | 'listenOnly' | 'agent';
  selectedAgents: VcMeetingRuntimeSelectedAgent[];
  /** @deprecated Derived only when selectedAgents contains exactly one entry. */
  selectedAgentAppId?: string;
  /** @deprecated Derived only when selectedAgents contains exactly one entry. */
  selectedAgentLabel?: string;
  /** @deprecated Derived only when selectedAgents contains exactly one entry. */
  consumerPaused?: boolean;
  consumerClosePhase?: 'data_closing' | 'finalizing';
  consumerFinalizationDeadlineAt?: number;
  /** Fixed hard-stop for post-deadline receiver reconciliation. It is
   * persisted so daemon restarts can never extend the recovery window. */
  consumerCloseResolutionDeadlineAt?: number;
  textOutputPolicy?: VcMeetingOutputPolicy;
  voiceOutputPolicy?: VcMeetingOutputPolicy;
  syncIntervalMs?: number;
  listenerPolicy?: VcMeetingListenerPolicy;
  consumerSelectionExpiresAt?: number;
  consumerCardMessageId?: string;
  /** Durable fence set when the listener bot's own participant_left event is observed. */
  listenerPresenceStale?: boolean;
  listenerPresenceChangedAtMs?: number;
  listenerPresenceGeneration?: number;
  /** Keeps an already-sent recovery card safely actionable across daemon restarts. */
  listenerRejoinNonce?: string;
  listenerRejoinCardMessageId?: string;
  temporaryInstructionOpenIds?: string[];
  temporaryInstructionUnionIds?: string[];
  preparationMeetingNo?: string;
  qaMode?: VcMeetingPreparationQaMode;
  qaAgentAppId?: string;
  qaRecentOutputHashes?: string[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export type VcMeetingOutputPolicy = 'deny' | 'approval' | 'allow';

const FILE_NAME = 'vc-meeting-runtime-sessions.json';
const ENDED_TOMBSTONE_FILE_NAME = 'vc-meeting-ended-tombstones.json';
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ENDED_TOMBSTONE_TTL_MS = 30 * 60 * 1000;

interface VcMeetingEndedTombstoneRecord {
  larkAppId: string;
  meetingId: string;
  endedAt: number;
  expiresAt: number;
}

type ListenerAgentIndexCache = {
  fp: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  byListenerAgent: Map<string, VcMeetingRuntimeSessionRecord[]>;
};

let listenerAgentIndexCache: ListenerAgentIndexCache | undefined;

function filePath(dataDir: string): string {
  return join(dataDir, FILE_NAME);
}

function endedTombstoneFilePath(dataDir: string): string {
  return join(dataDir, ENDED_TOMBSTONE_FILE_NAME);
}

function encodeSessionKeyPart(part: string): string {
  return part.replace(/%/g, '%25').replace(/:/g, '%3A');
}

function sessionKey(larkAppId: string, meetingId: string): string {
  return `${encodeSessionKeyPart(larkAppId)}:${encodeSessionKeyPart(meetingId)}`;
}

function legacyUnencodedSessionKey(larkAppId: string, meetingId: string): string {
  return `${larkAppId}:${meetingId}`;
}

function listenerAgentIndexKey(listenerChatId: string, selectedAgentAppId: string): string {
  return JSON.stringify([selectedAgentAppId, listenerChatId]);
}

function invalidateListenerAgentIndex(): void {
  listenerAgentIndexCache = undefined;
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as NodeJS.ErrnoException).code)
    : undefined;
}

function isAbsentCode(code: string | undefined): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function assertValidTimestamp(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`invalid vc meeting runtime ${name}`);
  }
  return value;
}

function assertValidTtl(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('invalid vc meeting ended tombstone ttlMs');
  }
  return value;
}

function assertSafeRegularStorePath(
  fp: string,
  label: string,
  opts?: { verifyStat?: boolean },
): Stats | undefined {
  let lst: Stats;
  try {
    lst = lstatSync(fp);
  } catch (err) {
    if (isAbsentCode(errCode(err))) return undefined;
    throw new StoreFileUnavailableError(label, fp, 'lstat', err);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new StoreFileUnavailableError(
      label,
      fp,
      'lstat',
      new Error('store path must be a regular file'),
    );
  }
  if (opts?.verifyStat === false) return lst;
  let st: Stats;
  try {
    st = statSync(fp);
  } catch (err) {
    if (isAbsentCode(errCode(err))) return undefined;
    throw new StoreFileUnavailableError(label, fp, 'stat', err);
  }
  if (!st.isFile()) {
    throw new StoreFileUnavailableError(
      label,
      fp,
      'stat',
      new Error('store path must be a regular file'),
    );
  }
  return st;
}

interface RegularStoreFileRead extends StoreFileRead {
  stats: Stats;
}

function readRegularStoreFileStrict(
  fp: string,
  label: string,
): RegularStoreFileRead | undefined {
  if (!assertSafeRegularStorePath(fp, label, { verifyStat: false })) return undefined;
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY
      | (constants.O_NOFOLLOW ?? 0)
      | (constants.O_NONBLOCK ?? 0);
    fd = openSync(fp, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new StoreFileUnavailableError(
        label,
        fp,
        'read',
        new Error('store path must be a regular file'),
      );
    }
    return {
      text: readFileSync(fd, 'utf-8'),
      ident: { dev: st.dev, ino: st.ino },
      stats: st,
    };
  } catch (err) {
    if (err instanceof StoreFileUnavailableError) throw err;
    if (isAbsentCode(errCode(err))) return undefined;
    throw new StoreFileUnavailableError(label, fp, 'read', err);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) {
      throw new Error('short write while persisting store file');
    }
    offset += written;
  }
}

function ensureLockParent(fp: string): void {
  mkdirSync(dirname(fp), { recursive: true, mode: 0o700 });
}

function atomicWriteStoreFile(fp: string, label: string, content: string): void {
  assertSafeRegularStorePath(fp, label, { verifyStat: false });
  ensureLockParent(fp);
  const tmp = `${fp}.${process.pid}.${randomUUID()}.tmp`;
  const flags = constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_EXCL
    | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  let createdTmp = false;
  try {
    fd = openSync(tmp, flags, 0o600);
    createdTmp = true;
    writeAllSync(fd, Buffer.from(content, 'utf-8'));
    closeSync(fd);
    fd = undefined;
    assertSafeRegularStorePath(fp, label, { verifyStat: false });
    renameSync(tmp, fp);
    createdTmp = false;
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (createdTmp) {
      try { unlinkSync(tmp); } catch { /* best effort */ }
    }
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertNoQuarantinedEvidence(fp: string, label: string): void {
  // A genuinely absent directory/store is initializable; an unreadable
  // directory is not proof of absence and surfaces as StoreFileUnavailableError.
  if (hasQuarantinedSibling(fp, '.corrupt.', `vc meeting ${label} store`)) {
    throw new Error(`vc meeting ${label} store has quarantined evidence for ${fp}`);
  }
}

function quarantineCorruptStore(
  fp: string,
  label: string,
  err: unknown,
  ident: StoreFileRead['ident'],
): never {
  const storeLabel = `vc meeting ${label} store`;
  const aside = `${fp}.corrupt.${Date.now()}.${process.pid}.${randomUUID()}`;
  let moved = false;
  try {
    const cur = assertSafeRegularStorePath(fp, storeLabel, { verifyStat: false });
    if (cur && cur.dev === ident.dev && cur.ino === ident.ino) {
      moved = quarantineStoreFileIfUnchanged(fp, ident, aside);
    }
  } catch (quarantineErr) {
    invalidateListenerAgentIndex();
    if (quarantineErr instanceof StoreFileUnavailableError) throw quarantineErr;
    const code = errCode(quarantineErr);
    if (!isAbsentCode(code)) {
      throw new StoreFileUnavailableError(storeLabel, fp, 'quarantine', quarantineErr);
    }
  }
  invalidateListenerAgentIndex();
  if (!moved) {
    let stillExists = false;
    try {
      stillExists = storeFileExistsStrict(fp, storeLabel);
    } catch (statErr) {
      if (statErr instanceof StoreFileUnavailableError) throw statErr;
      throw new StoreFileUnavailableError(storeLabel, fp, 'quarantine', statErr);
    }
    if (stillExists) {
      // Replaced (e.g. repaired by an operator) after we judged it: never move the
      // new file; let the next read judge it afresh.
      throw new StoreFileUnavailableError(
        storeLabel,
        fp,
        'quarantine',
        new Error('file was replaced after it was read'),
      );
    }
    if (hasQuarantinedSibling(fp, '.corrupt.', storeLabel)) {
      throw new Error(`vc meeting ${label} store has quarantined evidence for ${fp}`);
    }
    throw new StoreFileUnavailableError(
      storeLabel,
      fp,
      'quarantine',
      new Error('file disappeared before quarantine completed'),
    );
  }
  logger.warn(
    `[vc-meeting-runtime-store] corrupt ${label} store at ${fp}, moved aside to ${aside}: `
    + `${err instanceof Error ? err.message : String(err)}`,
  );
  throw new Error(`vc meeting ${label} store is corrupt: ${aside}`);
}

interface StoreReadWithStats {
  store: Record<string, VcMeetingRuntimeSessionRecord>;
  stats?: Stats;
}

function readStoreWithStats(dataDir: string): StoreReadWithStats {
  const fp = filePath(dataDir);
  // I/O failures (EMFILE, EIO, EACCES, …) say nothing about the bytes on disk:
  // they propagate as StoreFileUnavailableError and must never quarantine.
  const read = readRegularStoreFileStrict(fp, 'vc meeting runtime session store');
  if (read === undefined) {
    assertNoQuarantinedEvidence(fp, 'runtime session');
    return { store: Object.create(null) as Record<string, VcMeetingRuntimeSessionRecord> };
  }
  try {
    const raw: unknown = JSON.parse(read.text);
    if (!isRecord(raw)) throw new Error('store root must be an object');
    const out = Object.create(null) as Record<string, VcMeetingRuntimeSessionRecord>;
    for (const [key, value] of Object.entries(raw)) {
      const record = normalizeRecord(value);
      if (!record) throw new Error(`invalid runtime session record at ${key}`);
      const canonicalKey = sessionKey(record.larkAppId, record.meeting.id);
      const legacyKey = legacyUnencodedSessionKey(record.larkAppId, record.meeting.id);
      if (key !== canonicalKey && key !== legacyKey) {
        throw new Error(`runtime session key mismatch at ${key}`);
      }
      if (hasOwnField(out, canonicalKey)) {
        throw new Error(`duplicate runtime session key at ${key}`);
      }
      out[canonicalKey] = record;
    }
    return { store: out, stats: read.stats };
  } catch (err) {
    return quarantineCorruptStore(fp, 'runtime session', err, read.ident);
  }
}

function readStore(dataDir: string): Record<string, VcMeetingRuntimeSessionRecord> {
  return readStoreWithStats(dataDir).store;
}

function readStoreForAccess(dataDir: string): Record<string, VcMeetingRuntimeSessionRecord> {
  const fp = filePath(dataDir);
  if (!assertSafeRegularStorePath(fp, 'vc meeting runtime session store')) {
    assertNoQuarantinedEvidence(fp, 'runtime session');
    return Object.create(null) as Record<string, VcMeetingRuntimeSessionRecord>;
  }
  ensureLockParent(fp);
  return withFileLockSync(fp, () => readStore(dataDir));
}

function writeStore(dataDir: string, store: Record<string, VcMeetingRuntimeSessionRecord>): void {
  const fp = filePath(dataDir);
  atomicWriteStoreFile(fp, 'vc meeting runtime session store', JSON.stringify(store, null, 2) + '\n');
  invalidateListenerAgentIndex();
}

function readEndedTombstoneStore(dataDir: string): Record<string, VcMeetingEndedTombstoneRecord> {
  const fp = endedTombstoneFilePath(dataDir);
  const read = readRegularStoreFileStrict(fp, 'vc meeting ended tombstone store');
  if (read === undefined) {
    assertNoQuarantinedEvidence(fp, 'ended tombstone');
    return Object.create(null) as Record<string, VcMeetingEndedTombstoneRecord>;
  }
  try {
    const raw: unknown = JSON.parse(read.text);
    if (!isRecord(raw)) throw new Error('store root must be an object');
    const out = Object.create(null) as Record<string, VcMeetingEndedTombstoneRecord>;
    for (const [key, value] of Object.entries(raw)) {
      const record = normalizeEndedTombstoneRecord(value);
      if (!record) throw new Error(`invalid ended tombstone record at ${key}`);
      const canonicalKey = sessionKey(record.larkAppId, record.meetingId);
      const legacyKey = legacyUnencodedSessionKey(record.larkAppId, record.meetingId);
      if (key !== canonicalKey && key !== legacyKey) {
        throw new Error(`ended tombstone key mismatch at ${key}`);
      }
      if (hasOwnField(out, canonicalKey)) {
        throw new Error(`duplicate ended tombstone key at ${key}`);
      }
      out[canonicalKey] = record;
    }
    return out;
  } catch (err) {
    return quarantineCorruptStore(fp, 'ended tombstone', err, read.ident);
  }
}

function readEndedTombstoneStoreForAccess(
  dataDir: string,
): Record<string, VcMeetingEndedTombstoneRecord> {
  const fp = endedTombstoneFilePath(dataDir);
  if (!assertSafeRegularStorePath(fp, 'vc meeting ended tombstone store')) {
    assertNoQuarantinedEvidence(fp, 'ended tombstone');
    return Object.create(null) as Record<string, VcMeetingEndedTombstoneRecord>;
  }
  ensureLockParent(fp);
  return withFileLockSync(fp, () => readEndedTombstoneStore(dataDir));
}

function writeEndedTombstoneStore(dataDir: string, store: Record<string, VcMeetingEndedTombstoneRecord>): void {
  const fp = endedTombstoneFilePath(dataDir);
  atomicWriteStoreFile(fp, 'vc meeting ended tombstone store', JSON.stringify(store, null, 2) + '\n');
}

const SAFE_RUNTIME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_RUNTIME_IDS = new Set(['__proto__', 'prototype', 'constructor']);
const RUNTIME_ACTIVITY_TYPES = [
  'participant_joined',
  'participant_left',
  'chat_received',
  'transcript_received',
  'magic_share_started',
  'magic_share_ended',
] as const satisfies readonly VcMeetingActivityType[];
const RUNTIME_OWNED_SINKS = ['meeting_text', 'meeting_voice'] as const satisfies readonly VcMeetingConsumerManagedSink[];
const RUNTIME_LISTENER_OUTPUT_CAPABILITY = 'listener.output.request';
const DELIVERY_PROFILE_HASH_RE = /^sha256:[0-9a-f]{64}$/;

function isSafeRuntimeId(value: unknown): value is string {
  return typeof value === 'string'
    && SAFE_RUNTIME_ID_RE.test(value)
    && !RESERVED_RUNTIME_IDS.has(value);
}

function normalizeUniqueStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return undefined;
    const normalized = item.trim();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

type NormalizeFilterResult =
  | { ok: true; filter?: VcMeetingConsumerProfileFilter }
  | { ok: false };

function normalizeSelectedAgentFilter(value: unknown): NormalizeFilterResult {
  if (value === undefined) return { ok: true };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const filter = value as Record<string, unknown>;
  if (Object.keys(filter).some(key => key !== 'activityTypes')) return { ok: false };
  if (filter.activityTypes === undefined) return { ok: true };
  const activityTypes = normalizeUniqueStringList(filter.activityTypes);
  if (!activityTypes
    || activityTypes.some(type => !(RUNTIME_ACTIVITY_TYPES as readonly string[]).includes(type))) {
    return { ok: false };
  }
  return activityTypes.length > 0
    ? { ok: true, filter: { activityTypes: activityTypes as VcMeetingActivityType[] } }
    : { ok: true };
}

type NormalizeSelectedAgentResult =
  | { ok: true; agent: VcMeetingRuntimeSelectedAgent }
  | { ok: false };

function normalizeSelectedAgent(value: unknown): NormalizeSelectedAgentResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const agent = value as Record<string, unknown>;
  const allowedKeys = new Set([
    'profileId',
    'memberId',
    'agentAppId',
    'label',
    'role',
    'instructions',
    'status',
    'activationError',
    'filter',
    'responseMode',
    'listenerPlacement',
    'capabilities',
    'ownedSinks',
    'deliveryProfileHash',
    'removalPending',
    'retirementError',
    'disabledFrozen',
  ]);
  if (Object.keys(agent).some(key => !allowedKeys.has(key))) return { ok: false };
  if (!isSafeRuntimeId(agent.profileId) || !isSafeRuntimeId(agent.memberId)) return { ok: false };
  if (typeof agent.agentAppId !== 'string' || !agent.agentAppId.trim()) return { ok: false };
  if (typeof agent.role !== 'string' || !agent.role.trim()) return { ok: false };
  const normalizedInstructions = normalizeVcMeetingProfileInstructions(agent.instructions);
  if (!normalizedInstructions.ok) return { ok: false };
  if (agent.label !== undefined && (typeof agent.label !== 'string' || !agent.label.trim())) return { ok: false };
  if (agent.activationError !== undefined
    && (typeof agent.activationError !== 'string' || !agent.activationError.trim())) return { ok: false };
  if (agent.removalPending !== undefined && typeof agent.removalPending !== 'boolean') return { ok: false };
  if (agent.retirementError !== undefined
    && (typeof agent.retirementError !== 'string' || !agent.retirementError.trim())) return { ok: false };
  if (agent.disabledFrozen !== undefined && typeof agent.disabledFrozen !== 'boolean') return { ok: false };
  if (!(['activating', 'active', 'failed', 'paused'] as const).includes(
    agent.status as VcMeetingRuntimeSelectedAgentStatus,
  )) return { ok: false };
  if ((agent.removalPending === true || agent.disabledFrozen === true) && agent.status === 'active') {
    return { ok: false };
  }
  if (agent.responseMode !== 'silent' && agent.responseMode !== 'listener_thread') return { ok: false };
  if (agent.listenerPlacement !== undefined
    && agent.listenerPlacement !== 'auto'
    && agent.listenerPlacement !== 'chat'
    && agent.listenerPlacement !== 'topic') return { ok: false };
  const capabilities = normalizeUniqueStringList(agent.capabilities);
  const ownedSinks = normalizeUniqueStringList(agent.ownedSinks);
  if (!capabilities || !ownedSinks) return { ok: false };
  if (ownedSinks.some(sink => !(RUNTIME_OWNED_SINKS as readonly string[]).includes(sink))) return { ok: false };
  if (ownedSinks.length > 0 && !capabilities.includes('meeting.output.request')) return { ok: false };
  const filter = normalizeSelectedAgentFilter(agent.filter);
  if (!filter.ok) return { ok: false };
  if (agent.deliveryProfileHash !== undefined
    && (typeof agent.deliveryProfileHash !== 'string'
      || !DELIVERY_PROFILE_HASH_RE.test(agent.deliveryProfileHash))) return { ok: false };
  return {
    ok: true,
    agent: {
      profileId: agent.profileId,
      memberId: agent.memberId,
      agentAppId: agent.agentAppId.trim(),
      ...(typeof agent.label === 'string' ? { label: agent.label.trim() } : {}),
      role: agent.role.trim(),
      ...(normalizedInstructions.instructions
        ? { instructions: normalizedInstructions.instructions }
        : {}),
      status: agent.status as VcMeetingRuntimeSelectedAgentStatus,
      ...(typeof agent.activationError === 'string'
        ? { activationError: agent.activationError.trim().slice(0, 500) }
        : {}),
      ...(agent.removalPending === true ? { removalPending: true } : {}),
      ...(typeof agent.retirementError === 'string'
        ? { retirementError: agent.retirementError.trim().slice(0, 500) }
        : {}),
      ...(agent.disabledFrozen === true ? { disabledFrozen: true } : {}),
      ...(filter.filter ? { filter: filter.filter } : {}),
      responseMode: agent.responseMode,
      listenerPlacement: (agent.listenerPlacement ?? 'auto') as VcMeetingListenerOutputPlacement,
      capabilities,
      ownedSinks: ownedSinks as VcMeetingConsumerManagedSink[],
      ...(typeof agent.deliveryProfileHash === 'string'
        ? { deliveryProfileHash: agent.deliveryProfileHash }
        : {}),
    },
  };
}

type NormalizeSelectedAgentsResult =
  | { ok: true; agents: VcMeetingRuntimeSelectedAgent[] }
  | { ok: false };

function normalizeSelectedAgents(value: unknown): NormalizeSelectedAgentsResult {
  if (!Array.isArray(value)) return { ok: false };
  const agents: VcMeetingRuntimeSelectedAgent[] = [];
  const profileIds = new Set<string>();
  const memberIds = new Set<string>();
  const agentAppIds = new Set<string>();
  const ownedSinks = new Set<VcMeetingConsumerManagedSink>();
  let listenerThreadMemberId: string | undefined;
  for (const item of value) {
    const normalized = normalizeSelectedAgent(item);
    if (!normalized.ok) return { ok: false };
    const agent = normalized.agent;
    if (profileIds.has(agent.profileId)
      || memberIds.has(agent.memberId)
      || agentAppIds.has(agent.agentAppId)) return { ok: false };
    profileIds.add(agent.profileId);
    memberIds.add(agent.memberId);
    agentAppIds.add(agent.agentAppId);
    for (const sink of agent.ownedSinks) {
      if (ownedSinks.has(sink)) return { ok: false };
      ownedSinks.add(sink);
    }
    if (agent.responseMode === 'listener_thread') {
      if (listenerThreadMemberId) return { ok: false };
      listenerThreadMemberId = agent.memberId;
    }
    agents.push(agent);
  }

  const legacySingleton = agents.length === 1
    && agents[0]?.profileId === VC_MEETING_RUNTIME_LEGACY_PROFILE_ID
    && agents[0].memberId === VC_MEETING_RUNTIME_LEGACY_MEMBER_ID
    && agents[0].role === VC_MEETING_RUNTIME_LEGACY_ROLE;
  for (const agent of agents) {
    if (agent.responseMode === 'listener_thread'
      && !legacySingleton
      && !agent.capabilities.includes(RUNTIME_LISTENER_OUTPUT_CAPABILITY)) return { ok: false };
  }
  return { ok: true, agents };
}

function legacySelectedAgent(value: Record<string, unknown>): VcMeetingRuntimeSelectedAgent | undefined {
  if (typeof value.selectedAgentAppId !== 'string' || !value.selectedAgentAppId.trim()) return undefined;
  return {
    profileId: VC_MEETING_RUNTIME_LEGACY_PROFILE_ID,
    memberId: VC_MEETING_RUNTIME_LEGACY_MEMBER_ID,
    agentAppId: value.selectedAgentAppId.trim(),
    ...(typeof value.selectedAgentLabel === 'string' && value.selectedAgentLabel.trim()
      ? { label: value.selectedAgentLabel.trim() }
      : {}),
    role: VC_MEETING_RUNTIME_LEGACY_ROLE,
    status: value.consumerPaused === true ? 'paused' : 'active',
    responseMode: 'listener_thread',
    listenerPlacement: 'auto',
    capabilities: ['meeting.read', 'meeting.output.request'],
    ownedSinks: ['meeting_text', 'meeting_voice'],
    deliveryProfileHash: VC_MEETING_RUNTIME_LEGACY_PROFILE_HASH,
  };
}

function isDeliverableSelectedAgent(agent: VcMeetingRuntimeSelectedAgent): boolean {
  return agent.status === 'active'
    && agent.removalPending !== true
    && agent.disabledFrozen !== true;
}

function singularSelectionAliases(
  selectedAgents: readonly VcMeetingRuntimeSelectedAgent[],
): Pick<VcMeetingRuntimeSessionRecord, 'selectedAgentAppId' | 'selectedAgentLabel' | 'consumerPaused'> {
  if (selectedAgents.length !== 1) return {};
  const selected = selectedAgents[0]!;
  return {
    selectedAgentAppId: selected.agentAppId,
    ...(selected.label ? { selectedAgentLabel: selected.label } : {}),
    // The legacy boolean cannot represent activating/failed. Fail closed so a
    // P0 reader never mistakes a non-active v2 member for an injectable one.
    consumerPaused: !isDeliverableSelectedAgent(selected),
  };
}

function isValidStoredTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasOwnField(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isCanonicalStoredIdList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const normalized = normalizeIdList(value);
  return normalized.length === value.length
    && normalized.every((id, index) => id === value[index]);
}

function hasValidCurrentOptionalFields(r: Record<string, unknown>): boolean {
  if (hasOwnField(r, 'consumerMode')
    && r.consumerMode !== 'pending'
    && r.consumerMode !== 'listenOnly'
    && r.consumerMode !== 'agent') return false;
  if (hasOwnField(r, 'consumerClosePhase')
    && r.consumerClosePhase !== 'data_closing'
    && r.consumerClosePhase !== 'finalizing') return false;
  if (hasOwnField(r, 'textOutputPolicy') && !isOutputPolicy(r.textOutputPolicy)) return false;
  if (hasOwnField(r, 'voiceOutputPolicy') && !isOutputPolicy(r.voiceOutputPolicy)) return false;
  for (const key of [
    'consumerFinalizationDeadlineAt',
    'consumerCloseResolutionDeadlineAt',
    'consumerSelectionExpiresAt',
    'listenerPresenceChangedAtMs',
  ] as const) {
    if (hasOwnField(r, key) && !isValidStoredTimestamp(r[key])) return false;
  }
  if (hasOwnField(r, 'syncIntervalMs')
    && (typeof r.syncIntervalMs !== 'number'
      || !Number.isFinite(r.syncIntervalMs)
      || r.syncIntervalMs <= 0)) return false;
  if (hasOwnField(r, 'listenerPresenceStale') && typeof r.listenerPresenceStale !== 'boolean') return false;
  if (hasOwnField(r, 'listenerPresenceGeneration')
    && (typeof r.listenerPresenceGeneration !== 'number'
      || !Number.isInteger(r.listenerPresenceGeneration)
      || r.listenerPresenceGeneration < 0)) return false;
  for (const key of [
    'attentionTargetOpenId',
    'consumerCardMessageId',
    'listenerRejoinNonce',
    'listenerRejoinCardMessageId',
  ] as const) {
    if (hasOwnField(r, key) && (typeof r[key] !== 'string' || !r[key].trim())) return false;
  }
  if (hasOwnField(r, 'inviterManagers') && (!Array.isArray(r.inviterManagers)
    || !r.inviterManagers.every(isVcMeetingInviterGrant))) return false;
  if (hasOwnField(r, 'listenerChatCreatedForMeeting') && typeof r.listenerChatCreatedForMeeting !== 'boolean') return false;
  for (const key of ['temporaryInstructionOpenIds', 'temporaryInstructionUnionIds'] as const) {
    if (hasOwnField(r, key) && !isCanonicalStoredIdList(r[key])) return false;
  }
  return true;
}

function hasValidCurrentMeetingFields(meeting: Record<string, unknown>): boolean {
  for (const key of ['meetingNo', 'topic'] as const) {
    if (hasOwnField(meeting, key)
      && (typeof meeting[key] !== 'string' || !meeting[key].trim())) return false;
  }
  return true;
}

function normalizeRecord(value: unknown): VcMeetingRuntimeSessionRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (r.schemaVersion !== undefined
    && r.schemaVersion !== 1
    && r.schemaVersion !== 2
    && r.schemaVersion !== RUNTIME_SCHEMA_VERSION) {
    return undefined;
  }
  // Records written before schemaVersion was introduced have the v1 shape.
  // Only that legacy shape may recover selection from the singular aliases;
  // v2/v3 selectedAgents is authoritative and therefore required.
  const sourceSchemaVersion = r.schemaVersion ?? 1;
  const meeting = r.meeting;
  if (!meeting || typeof meeting !== 'object' || Array.isArray(meeting)) return undefined;
  const m = meeting as Record<string, unknown>;
  if (typeof r.larkAppId !== 'string' || !r.larkAppId.trim()) return undefined;
  if (typeof m.id !== 'string' || !m.id.trim()) return undefined;
  if (typeof r.listenerChatId !== 'string' || !r.listenerChatId.trim()) return undefined;
  if (sourceSchemaVersion === RUNTIME_SCHEMA_VERSION
    && (!isValidStoredTimestamp(r.createdAt)
      || !isValidStoredTimestamp(r.updatedAt)
      || !isValidStoredTimestamp(r.expiresAt)
      || !hasValidCurrentMeetingFields(m)
      || !hasValidCurrentOptionalFields(r))) {
    return undefined;
  }
  const createdAt = isValidStoredTimestamp(r.createdAt) ? r.createdAt : Date.now();
  const updatedAt = isValidStoredTimestamp(r.updatedAt) ? r.updatedAt : createdAt;
  const expiresAt = isValidStoredTimestamp(r.expiresAt)
    ? r.expiresAt
    : updatedAt + DEFAULT_TTL_MS;
  let selectedAgents: VcMeetingRuntimeSelectedAgent[];
  if (Object.prototype.hasOwnProperty.call(r, 'selectedAgents')) {
    const normalized = normalizeSelectedAgents(r.selectedAgents);
    if (!normalized.ok) return undefined;
    selectedAgents = normalized.agents;
  } else if (sourceSchemaVersion === 1) {
    const legacy = legacySelectedAgent(r);
    selectedAgents = legacy ? [legacy] : [];
  } else {
    return undefined;
  }
  const singularAliases = singularSelectionAliases(selectedAgents);
  return {
    schemaVersion: RUNTIME_SCHEMA_VERSION,
    larkAppId: r.larkAppId.trim(),
    meeting: {
      id: m.id.trim(),
      ...(typeof m.meetingNo === 'string' && m.meetingNo.trim() ? { meetingNo: m.meetingNo.trim() } : {}),
      ...(typeof m.topic === 'string' && m.topic.trim() ? { topic: m.topic.trim() } : {}),
    },
    listenerChatId: r.listenerChatId.trim(),
    ...(r.listenerPolicy !== undefined ? { listenerPolicy: resolveVcMeetingListenerPolicy(normalizeVcMeetingListenerPolicy(r.listenerPolicy)) } : {}),
    ...(Array.isArray(r.inviterManagers) && r.inviterManagers.every(isVcMeetingInviterGrant)
      ? { inviterManagers: r.inviterManagers.map(g => ({ ...g })) } : {}),
    ...(r.listenerChatCreatedForMeeting === true ? { listenerChatCreatedForMeeting: true } : {}),
    ...(typeof r.attentionTargetOpenId === 'string' && r.attentionTargetOpenId.trim()
      ? { attentionTargetOpenId: r.attentionTargetOpenId.trim() }
      : {}),
    ...(r.consumerMode === 'pending' || r.consumerMode === 'listenOnly' || r.consumerMode === 'agent'
      ? { consumerMode: r.consumerMode }
      : {}),
    selectedAgents,
    ...singularAliases,
    ...(r.consumerClosePhase === 'data_closing' || r.consumerClosePhase === 'finalizing'
      ? { consumerClosePhase: r.consumerClosePhase }
      : {}),
    ...(typeof r.consumerFinalizationDeadlineAt === 'number'
      && Number.isFinite(r.consumerFinalizationDeadlineAt)
      && r.consumerFinalizationDeadlineAt >= 0
      ? { consumerFinalizationDeadlineAt: r.consumerFinalizationDeadlineAt }
      : {}),
    ...(typeof r.consumerCloseResolutionDeadlineAt === 'number'
      && Number.isFinite(r.consumerCloseResolutionDeadlineAt)
      && r.consumerCloseResolutionDeadlineAt >= 0
      ? { consumerCloseResolutionDeadlineAt: r.consumerCloseResolutionDeadlineAt }
      : {}),
    ...(isOutputPolicy(r.textOutputPolicy) ? { textOutputPolicy: r.textOutputPolicy } : {}),
    ...(isOutputPolicy(r.voiceOutputPolicy) ? { voiceOutputPolicy: r.voiceOutputPolicy } : {}),
    ...(typeof r.syncIntervalMs === 'number' && Number.isFinite(r.syncIntervalMs) && r.syncIntervalMs > 0
      ? { syncIntervalMs: r.syncIntervalMs }
      : {}),
    ...(typeof r.consumerSelectionExpiresAt === 'number' && Number.isFinite(r.consumerSelectionExpiresAt)
      ? { consumerSelectionExpiresAt: r.consumerSelectionExpiresAt }
      : {}),
    ...(typeof r.consumerCardMessageId === 'string' && r.consumerCardMessageId.trim()
      ? { consumerCardMessageId: r.consumerCardMessageId.trim() }
      : {}),
    ...(r.listenerPresenceStale === true ? { listenerPresenceStale: true } : {}),
    ...(typeof r.listenerPresenceChangedAtMs === 'number'
      && Number.isFinite(r.listenerPresenceChangedAtMs)
      && r.listenerPresenceChangedAtMs >= 0
      ? { listenerPresenceChangedAtMs: r.listenerPresenceChangedAtMs }
      : {}),
    ...(typeof r.listenerPresenceGeneration === 'number'
      && Number.isInteger(r.listenerPresenceGeneration)
      && r.listenerPresenceGeneration >= 0
      ? { listenerPresenceGeneration: r.listenerPresenceGeneration }
      : {}),
    ...(typeof r.listenerRejoinNonce === 'string' && r.listenerRejoinNonce.trim()
      ? { listenerRejoinNonce: r.listenerRejoinNonce.trim() }
      : {}),
    ...(typeof r.listenerRejoinCardMessageId === 'string' && r.listenerRejoinCardMessageId.trim()
      ? { listenerRejoinCardMessageId: r.listenerRejoinCardMessageId.trim() }
      : {}),
    ...(Array.isArray(r.temporaryInstructionOpenIds)
      ? { temporaryInstructionOpenIds: normalizeIdList(r.temporaryInstructionOpenIds) }
      : {}),
    ...(Array.isArray(r.temporaryInstructionUnionIds)
      ? { temporaryInstructionUnionIds: normalizeIdList(r.temporaryInstructionUnionIds) }
      : {}),
    ...(typeof r.preparationMeetingNo === 'string' && r.preparationMeetingNo.trim()
      ? { preparationMeetingNo: r.preparationMeetingNo.trim() }
      : {}),
    ...(r.qaMode === 'auto' || r.qaMode === 'off' ? { qaMode: r.qaMode } : {}),
    ...(typeof r.qaAgentAppId === 'string' && r.qaAgentAppId.trim()
      ? { qaAgentAppId: r.qaAgentAppId.trim() }
      : {}),
    ...(Array.isArray(r.qaRecentOutputHashes)
      ? { qaRecentOutputHashes: normalizeIdList(r.qaRecentOutputHashes).slice(-20) }
      : {}),
    createdAt,
    updatedAt,
    expiresAt,
  };
}

function normalizeEndedTombstoneRecord(value: unknown): VcMeetingEndedTombstoneRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (typeof r.larkAppId !== 'string' || !r.larkAppId.trim()) return undefined;
  if (typeof r.meetingId !== 'string' || !r.meetingId.trim()) return undefined;
  if (!isValidStoredTimestamp(r.endedAt) || !isValidStoredTimestamp(r.expiresAt)) return undefined;
  return {
    larkAppId: r.larkAppId.trim(),
    meetingId: r.meetingId.trim(),
    endedAt: r.endedAt,
    expiresAt: r.expiresAt,
  };
}

function isOutputPolicy(value: unknown): value is VcMeetingOutputPolicy {
  return value === 'deny' || value === 'approval' || value === 'allow';
}

function normalizeIdList(value: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function cloneSelectedAgent(agent: VcMeetingRuntimeSelectedAgent): VcMeetingRuntimeSelectedAgent {
  return {
    ...agent,
    ...(agent.filter
      ? {
        filter: {
          ...(agent.filter.activityTypes
            ? { activityTypes: [...agent.filter.activityTypes] }
            : {}),
        },
      }
      : {}),
    capabilities: [...agent.capabilities],
    ownedSinks: [...agent.ownedSinks],
  };
}

function cloneSessionRecord(record: VcMeetingRuntimeSessionRecord): VcMeetingRuntimeSessionRecord {
  return {
    ...record,
    meeting: { ...record.meeting },
    ...(record.listenerPolicy ? { listenerPolicy: { ...record.listenerPolicy } } : {}),
    ...(record.inviterManagers ? { inviterManagers: record.inviterManagers.map(g => ({ ...g })) } : {}),
    selectedAgents: record.selectedAgents.map(cloneSelectedAgent),
    ...(record.temporaryInstructionOpenIds
      ? { temporaryInstructionOpenIds: [...record.temporaryInstructionOpenIds] }
      : {}),
    ...(record.temporaryInstructionUnionIds
      ? { temporaryInstructionUnionIds: [...record.temporaryInstructionUnionIds] }
      : {}),
    ...(record.qaRecentOutputHashes
      ? { qaRecentOutputHashes: [...record.qaRecentOutputHashes] }
      : {}),
  };
}

function buildListenerAgentIndex(
  store: Record<string, VcMeetingRuntimeSessionRecord>,
): Map<string, VcMeetingRuntimeSessionRecord[]> {
  const byListenerAgent = new Map<string, VcMeetingRuntimeSessionRecord[]>();
  for (const record of Object.values(store)) {
    if (record.consumerMode !== 'agent') continue;
    for (const selected of record.selectedAgents) {
      if (!isDeliverableSelectedAgent(selected)) continue;
      const key = listenerAgentIndexKey(record.listenerChatId, selected.agentAppId);
      const matches = byListenerAgent.get(key) ?? [];
      matches.push(record);
      byListenerAgent.set(key, matches);
    }
  }
  for (const matches of byListenerAgent.values()) {
    matches.sort((a, b) => b.updatedAt - a.updatedAt
      || a.larkAppId.localeCompare(b.larkAppId)
      || a.meeting.id.localeCompare(b.meeting.id));
  }
  return byListenerAgent;
}

function normalizeOptionalNonEmptyString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`invalid vc meeting runtime ${name}`);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function listVcMeetingRuntimeSessions(
  dataDir: string,
  larkAppId: string,
  now = Date.now(),
): VcMeetingRuntimeSessionRecord[] {
  assertValidTimestamp(now, 'now');
  const store = readStoreForAccess(dataDir);
  const out: VcMeetingRuntimeSessionRecord[] = [];
  for (const record of Object.values(store)) {
    if (record.expiresAt <= now) continue;
    if (record.larkAppId === larkAppId) out.push(record);
  }
  return out;
}

export function pruneExpiredVcMeetingRuntimeSessions(dataDir: string, now = Date.now()): number {
  assertValidTimestamp(now, 'now');
  const fp = filePath(dataDir);
  if (!assertSafeRegularStorePath(fp, 'vc meeting runtime session store')) {
    assertNoQuarantinedEvidence(fp, 'runtime session');
    return 0;
  }
  ensureLockParent(fp);
  return withFileLockSync(fp, () => {
    const store = readStore(dataDir);
    let removed = 0;
    for (const [key, record] of Object.entries(store)) {
      if (record.expiresAt > now) continue;
      delete store[key];
      removed += 1;
    }
    if (removed > 0) writeStore(dataDir, store);
    return removed;
  });
}

export function listVcMeetingRuntimeSessionsByListenerAndAgent(
  dataDir: string,
  input: {
    listenerChatId: string;
    agentAppId: string;
  },
  now = Date.now(),
): VcMeetingRuntimeSessionRecord[] {
  assertValidTimestamp(now, 'now');
  const listenerChatId = input.listenerChatId.trim();
  const agentAppId = input.agentAppId.trim();
  if (!listenerChatId || !agentAppId) return [];

  const fp = filePath(dataDir);
  let stats: Stats | undefined;
  try {
    stats = assertSafeRegularStorePath(fp, 'vc meeting runtime session store');
  } catch (err) {
    invalidateListenerAgentIndex();
    throw err;
  }
  if (!stats) {
    invalidateListenerAgentIndex();
    assertNoQuarantinedEvidence(fp, 'runtime session');
    return [];
  }

  const cached = listenerAgentIndexCache;
  let byListenerAgent: Map<string, VcMeetingRuntimeSessionRecord[]>;
  if (
    cached
    && cached.fp === fp
    && cached.dev === stats.dev
    && cached.ino === stats.ino
    && cached.mtimeMs === stats.mtimeMs
    && cached.ctimeMs === stats.ctimeMs
    && cached.size === stats.size
  ) {
    byListenerAgent = cached.byListenerAgent;
  } else {
    ensureLockParent(fp);
    const loaded = withFileLockSync(fp, () => readStoreWithStats(dataDir));
    byListenerAgent = buildListenerAgentIndex(loaded.store);
    if (loaded.stats) {
      listenerAgentIndexCache = {
        fp,
        dev: loaded.stats.dev,
        ino: loaded.stats.ino,
        mtimeMs: loaded.stats.mtimeMs,
        ctimeMs: loaded.stats.ctimeMs,
        size: loaded.stats.size,
        byListenerAgent,
      };
    } else {
      invalidateListenerAgentIndex();
    }
  }

  const matches = byListenerAgent.get(listenerAgentIndexKey(listenerChatId, agentAppId)) ?? [];
  const active: VcMeetingRuntimeSessionRecord[] = [];
  for (const record of matches) {
    if (record.expiresAt <= now) continue;
    if (record.listenerChatId !== listenerChatId) continue;
    if (!record.selectedAgents.some(selected =>
      isDeliverableSelectedAgent(selected) && selected.agentAppId === agentAppId)) {
      continue;
    }
    active.push(cloneSessionRecord(record));
  }
  return active;
}

/**
 * @deprecated P0 compatibility wrapper. It preserves the historical
 * latest-updated match until daemon routing is migrated to the list API.
 */
export function findVcMeetingRuntimeSessionByListenerAndAgent(
  dataDir: string,
  input: {
    listenerChatId: string;
    selectedAgentAppId: string;
  },
  now = Date.now(),
): VcMeetingRuntimeSessionRecord | undefined {
  return listVcMeetingRuntimeSessionsByListenerAndAgent(dataDir, {
    listenerChatId: input.listenerChatId,
    agentAppId: input.selectedAgentAppId,
  }, now)[0];
}

export function recordVcMeetingRuntimeSession(
  dataDir: string,
  input: {
    larkAppId: string;
    meeting: { id: string; meetingNo?: string; topic?: string };
    listenerChatId: string;
    attentionTargetOpenId?: string;
    inviterManagers?: VcMeetingInviterGrant[];
    listenerChatCreatedForMeeting?: boolean;
    consumerMode?: 'pending' | 'listenOnly' | 'agent';
    selectedAgents?: VcMeetingRuntimeSelectedAgent[];
    /** @deprecated Use selectedAgents. Accepted for the P0 daemon writer. */
    selectedAgentAppId?: string;
    /** @deprecated Use selectedAgents. Accepted for the P0 daemon writer. */
    selectedAgentLabel?: string;
    /** @deprecated Use selectedAgents[].status=paused. */
    consumerPaused?: boolean;
    consumerClosePhase?: 'data_closing' | 'finalizing';
    consumerFinalizationDeadlineAt?: number;
    consumerCloseResolutionDeadlineAt?: number;
    textOutputPolicy?: VcMeetingOutputPolicy;
    voiceOutputPolicy?: VcMeetingOutputPolicy;
    syncIntervalMs?: number;
    listenerPolicy?: VcMeetingListenerPolicy;
    consumerSelectionExpiresAt?: number;
    consumerCardMessageId?: string;
    listenerPresenceStale?: boolean;
    listenerPresenceChangedAtMs?: number;
    listenerPresenceGeneration?: number;
    listenerRejoinNonce?: string;
    listenerRejoinCardMessageId?: string;
    temporaryInstructionOpenIds?: string[];
    temporaryInstructionUnionIds?: string[];
    preparationMeetingNo?: string;
    qaMode?: VcMeetingPreparationQaMode;
    qaAgentAppId?: string;
    qaRecentOutputHashes?: string[];
  },
  now = Date.now(),
): void {
  assertValidTimestamp(now, 'now');
  const expiresAt = now + DEFAULT_TTL_MS;
  if (!Number.isFinite(expiresAt)) {
    throw new Error('invalid vc meeting runtime now');
  }
  const larkAppId = input.larkAppId.trim();
  const meetingId = input.meeting.id.trim();
  const listenerChatId = input.listenerChatId.trim();
  if (!larkAppId || !meetingId || !listenerChatId) return;

  const meetingNo = normalizeOptionalNonEmptyString(input.meeting.meetingNo, 'meeting.meetingNo');
  const topic = normalizeOptionalNonEmptyString(input.meeting.topic, 'meeting.topic');
  const attentionTargetOpenId = normalizeOptionalNonEmptyString(input.attentionTargetOpenId, 'attentionTargetOpenId');
  const consumerCardMessageId = normalizeOptionalNonEmptyString(input.consumerCardMessageId, 'consumerCardMessageId');
  const listenerRejoinNonce = normalizeOptionalNonEmptyString(input.listenerRejoinNonce, 'listenerRejoinNonce');
  const listenerRejoinCardMessageId = normalizeOptionalNonEmptyString(
    input.listenerRejoinCardMessageId,
    'listenerRejoinCardMessageId',
  );
  const preparationMeetingNo = normalizeOptionalNonEmptyString(input.preparationMeetingNo, 'preparationMeetingNo');
  const qaAgentAppId = normalizeOptionalNonEmptyString(input.qaAgentAppId, 'qaAgentAppId');

  if (input.consumerMode !== undefined
    && input.consumerMode !== 'pending'
    && input.consumerMode !== 'listenOnly'
    && input.consumerMode !== 'agent') {
    throw new Error('invalid vc meeting runtime consumerMode');
  }
  if (input.consumerClosePhase !== undefined
    && input.consumerClosePhase !== 'data_closing'
    && input.consumerClosePhase !== 'finalizing') {
    throw new Error('invalid vc meeting runtime consumerClosePhase');
  }
  if (input.textOutputPolicy !== undefined && !isOutputPolicy(input.textOutputPolicy)) {
    throw new Error('invalid vc meeting runtime textOutputPolicy');
  }
  if (input.voiceOutputPolicy !== undefined && !isOutputPolicy(input.voiceOutputPolicy)) {
    throw new Error('invalid vc meeting runtime voiceOutputPolicy');
  }
  if (input.qaMode !== undefined && input.qaMode !== 'auto' && input.qaMode !== 'off') {
    throw new Error('invalid vc meeting runtime qaMode');
  }
  if (input.syncIntervalMs !== undefined
    && (typeof input.syncIntervalMs !== 'number'
      || !Number.isFinite(input.syncIntervalMs)
      || input.syncIntervalMs <= 0)) {
    throw new Error('invalid vc meeting runtime syncIntervalMs');
  }
  if (input.consumerFinalizationDeadlineAt !== undefined) {
    assertValidTimestamp(input.consumerFinalizationDeadlineAt, 'consumerFinalizationDeadlineAt');
  }
  if (input.consumerCloseResolutionDeadlineAt !== undefined) {
    assertValidTimestamp(input.consumerCloseResolutionDeadlineAt, 'consumerCloseResolutionDeadlineAt');
  }
  if (input.consumerSelectionExpiresAt !== undefined) {
    assertValidTimestamp(input.consumerSelectionExpiresAt, 'consumerSelectionExpiresAt');
  }
  if (input.listenerPresenceChangedAtMs !== undefined) {
    assertValidTimestamp(input.listenerPresenceChangedAtMs, 'listenerPresenceChangedAtMs');
  }
  if (input.listenerPresenceGeneration !== undefined
    && (typeof input.listenerPresenceGeneration !== 'number'
      || !Number.isInteger(input.listenerPresenceGeneration)
      || input.listenerPresenceGeneration < 0)) {
    throw new Error('invalid vc meeting runtime listenerPresenceGeneration');
  }
  if (input.listenerPresenceStale !== undefined && typeof input.listenerPresenceStale !== 'boolean') {
    throw new Error('invalid vc meeting runtime listenerPresenceStale');
  }
  if (input.listenerChatCreatedForMeeting !== undefined
    && typeof input.listenerChatCreatedForMeeting !== 'boolean') {
    throw new Error('invalid vc meeting runtime listenerChatCreatedForMeeting');
  }
  if (input.inviterManagers !== undefined
    && (!Array.isArray(input.inviterManagers) || !input.inviterManagers.every(isVcMeetingInviterGrant))) {
    throw new Error('invalid vc meeting runtime inviterManagers');
  }
  if (input.temporaryInstructionOpenIds !== undefined && !Array.isArray(input.temporaryInstructionOpenIds)) {
    throw new Error('invalid vc meeting runtime temporaryInstructionOpenIds');
  }
  if (input.temporaryInstructionUnionIds !== undefined && !Array.isArray(input.temporaryInstructionUnionIds)) {
    throw new Error('invalid vc meeting runtime temporaryInstructionUnionIds');
  }
  if (input.qaRecentOutputHashes !== undefined && !Array.isArray(input.qaRecentOutputHashes)) {
    throw new Error('invalid vc meeting runtime qaRecentOutputHashes');
  }

  let selectedAgents: VcMeetingRuntimeSelectedAgent[];
  if (input.selectedAgents !== undefined) {
    const normalized = normalizeSelectedAgents(input.selectedAgents);
    if (!normalized.ok) throw new Error('invalid vc meeting runtime selectedAgents');
    selectedAgents = normalized.agents;
  } else {
    const legacy = legacySelectedAgent({
      selectedAgentAppId: input.selectedAgentAppId,
      selectedAgentLabel: input.selectedAgentLabel,
      consumerPaused: input.consumerPaused,
    });
    selectedAgents = legacy ? [legacy] : [];
  }

  const fp = filePath(dataDir);
  assertSafeRegularStorePath(fp, 'vc meeting runtime session store', { verifyStat: false });
  ensureLockParent(fp);
  withFileLockSync(fp, () => {
    const store = readStore(dataDir);
    const key = sessionKey(larkAppId, meetingId);
    const prior = hasOwnField(store, key) ? store[key] : undefined;
    const singularAliases = singularSelectionAliases(selectedAgents);

    // Fencing guard: listenerPresenceGeneration must never regress, and an older
    // or generation-less write must never erase an existing higher-generation fence.
    const priorGen = prior?.listenerPresenceGeneration;
    const inputGen = input.listenerPresenceGeneration;
    let resolvedPresenceStale = input.listenerPresenceStale === true ? true : undefined;
    let resolvedPresenceChangedAtMs = input.listenerPresenceChangedAtMs;
    let resolvedPresenceGeneration = inputGen;
    let resolvedRejoinNonce = listenerRejoinNonce;
    let resolvedRejoinCardMessageId = listenerRejoinCardMessageId;
    if (priorGen !== undefined) {
      if (inputGen === undefined || inputGen < priorGen) {
        resolvedPresenceStale = prior?.listenerPresenceStale === true ? true : undefined;
        resolvedPresenceChangedAtMs = prior?.listenerPresenceChangedAtMs;
        resolvedPresenceGeneration = priorGen;
        resolvedRejoinNonce = prior?.listenerRejoinNonce;
        resolvedRejoinCardMessageId = prior?.listenerRejoinCardMessageId;
      } else if (inputGen === priorGen && prior?.listenerPresenceStale === true && input.listenerPresenceStale !== true) {
        resolvedPresenceStale = true;
        resolvedPresenceChangedAtMs = resolvedPresenceChangedAtMs ?? prior.listenerPresenceChangedAtMs;
        resolvedRejoinNonce = resolvedRejoinNonce ?? prior.listenerRejoinNonce;
        resolvedRejoinCardMessageId = resolvedRejoinCardMessageId ?? prior.listenerRejoinCardMessageId;
      }
    }

    // Hard-stop close resolution deadline must never be extended across writes/restarts.
    let resolvedCloseResolutionDeadlineAt = input.consumerCloseResolutionDeadlineAt;
    if (prior?.consumerCloseResolutionDeadlineAt !== undefined) {
      if (resolvedCloseResolutionDeadlineAt !== undefined) {
        resolvedCloseResolutionDeadlineAt = Math.min(
          prior.consumerCloseResolutionDeadlineAt,
          resolvedCloseResolutionDeadlineAt,
        );
      } else if (input.consumerClosePhase !== undefined) {
        resolvedCloseResolutionDeadlineAt = prior.consumerCloseResolutionDeadlineAt;
      }
    }

    const candidate: VcMeetingRuntimeSessionRecord = {
      schemaVersion: RUNTIME_SCHEMA_VERSION,
      larkAppId,
      meeting: {
        id: meetingId,
        ...(meetingNo ? { meetingNo } : {}),
        ...(topic ? { topic } : {}),
      },
      listenerChatId,
      ...((prior ? prior.listenerPolicy : input.listenerPolicy) !== undefined
        ? { listenerPolicy: resolveVcMeetingListenerPolicy(prior ? prior.listenerPolicy : input.listenerPolicy) } : {}),
      ...(input.inviterManagers ? { inviterManagers: input.inviterManagers.map(g => ({ ...g })) } : {}),
      ...(input.listenerChatCreatedForMeeting === true ? { listenerChatCreatedForMeeting: true } : {}),
      ...(attentionTargetOpenId ? { attentionTargetOpenId } : {}),
      ...(input.consumerMode ? { consumerMode: input.consumerMode } : {}),
      selectedAgents,
      ...singularAliases,
      ...(input.consumerClosePhase ? { consumerClosePhase: input.consumerClosePhase } : {}),
      ...(input.consumerFinalizationDeadlineAt !== undefined
        ? { consumerFinalizationDeadlineAt: input.consumerFinalizationDeadlineAt }
        : {}),
      ...(resolvedCloseResolutionDeadlineAt !== undefined
        ? { consumerCloseResolutionDeadlineAt: resolvedCloseResolutionDeadlineAt }
        : {}),
      ...(input.textOutputPolicy ? { textOutputPolicy: input.textOutputPolicy } : {}),
      ...(input.voiceOutputPolicy ? { voiceOutputPolicy: input.voiceOutputPolicy } : {}),
      ...(input.syncIntervalMs !== undefined ? { syncIntervalMs: input.syncIntervalMs } : {}),
      ...(input.consumerSelectionExpiresAt !== undefined ? { consumerSelectionExpiresAt: input.consumerSelectionExpiresAt } : {}),
      ...(consumerCardMessageId ? { consumerCardMessageId } : {}),
      ...(resolvedPresenceStale === true ? { listenerPresenceStale: true } : {}),
      ...(resolvedPresenceChangedAtMs !== undefined
        ? { listenerPresenceChangedAtMs: resolvedPresenceChangedAtMs }
        : {}),
      ...(resolvedPresenceGeneration !== undefined
        ? { listenerPresenceGeneration: resolvedPresenceGeneration }
        : {}),
      ...(resolvedRejoinNonce ? { listenerRejoinNonce: resolvedRejoinNonce } : {}),
      ...(resolvedRejoinCardMessageId
        ? { listenerRejoinCardMessageId: resolvedRejoinCardMessageId }
        : {}),
      ...(input.temporaryInstructionOpenIds !== undefined
        ? { temporaryInstructionOpenIds: normalizeIdList(input.temporaryInstructionOpenIds) }
        : {}),
      ...(input.temporaryInstructionUnionIds !== undefined
        ? { temporaryInstructionUnionIds: normalizeIdList(input.temporaryInstructionUnionIds) }
        : {}),
      ...(preparationMeetingNo ? { preparationMeetingNo } : {}),
      ...(input.qaMode ? { qaMode: input.qaMode } : {}),
      ...(qaAgentAppId ? { qaAgentAppId } : {}),
      ...(input.qaRecentOutputHashes !== undefined
        ? { qaRecentOutputHashes: normalizeIdList(input.qaRecentOutputHashes).slice(-20) }
        : {}),
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      expiresAt,
    };
    const verified = normalizeRecord(candidate);
    if (!verified) {
      throw new Error('invalid vc meeting runtime session record');
    }
    store[key] = verified;
    writeStore(dataDir, store);
  });
}

export function removeVcMeetingRuntimeSession(
  dataDir: string,
  larkAppId: string,
  meetingId: string,
): void {
  const fp = filePath(dataDir);
  if (!assertSafeRegularStorePath(fp, 'vc meeting runtime session store')) {
    assertNoQuarantinedEvidence(fp, 'runtime session');
    return;
  }
  const normalizedLarkAppId = larkAppId.trim();
  const normalizedMeetingId = meetingId.trim();
  if (!normalizedLarkAppId || !normalizedMeetingId) return;
  ensureLockParent(fp);
  withFileLockSync(fp, () => {
    const store = readStore(dataDir);
    const key = sessionKey(normalizedLarkAppId, normalizedMeetingId);
    if (!hasOwnField(store, key)) return;
    delete store[key];
    writeStore(dataDir, store);
  });
}

export function recordVcMeetingEndedTombstone(
  dataDir: string,
  input: { larkAppId: string; meetingId: string },
  now = Date.now(),
  ttlMs = DEFAULT_ENDED_TOMBSTONE_TTL_MS,
): void {
  assertValidTimestamp(now, 'now');
  assertValidTtl(ttlMs);
  const expiresAt = now + ttlMs;
  if (!Number.isFinite(expiresAt)) {
    throw new Error('invalid vc meeting ended tombstone expiresAt');
  }
  const larkAppId = input.larkAppId.trim();
  const meetingId = input.meetingId.trim();
  if (!larkAppId || !meetingId) return;
  const fp = endedTombstoneFilePath(dataDir);
  assertSafeRegularStorePath(fp, 'vc meeting ended tombstone store', { verifyStat: false });
  ensureLockParent(fp);
  withFileLockSync(fp, () => {
    const store = readEndedTombstoneStore(dataDir);
    const key = sessionKey(larkAppId, meetingId);
    store[key] = {
      larkAppId,
      meetingId,
      endedAt: now,
      expiresAt,
    };
    for (const [itemKey, record] of Object.entries(store)) {
      if (record.expiresAt <= now) delete store[itemKey];
    }
    writeEndedTombstoneStore(dataDir, store);
  });
}

export function hasVcMeetingEndedTombstone(
  dataDir: string,
  larkAppId: string,
  meetingId: string,
  now = Date.now(),
): boolean {
  assertValidTimestamp(now, 'now');
  const normalizedLarkAppId = larkAppId.trim();
  const normalizedMeetingId = meetingId.trim();
  if (!normalizedLarkAppId || !normalizedMeetingId) return false;
  const key = sessionKey(normalizedLarkAppId, normalizedMeetingId);
  const store = readEndedTombstoneStoreForAccess(dataDir);
  const record = hasOwnField(store, key) ? store[key] : undefined;
  if (!record) return false;
  if (record.expiresAt > now) return true;

  // Expiry cleanup is a read-modify-write. Re-read under the shared file lock
  // so we cannot delete a concurrently refreshed tombstone or overwrite a
  // different daemon's newly appended meeting record.
  const fp = endedTombstoneFilePath(dataDir);
  if (!assertSafeRegularStorePath(fp, 'vc meeting ended tombstone store')) {
    assertNoQuarantinedEvidence(fp, 'ended tombstone');
    return false;
  }
  ensureLockParent(fp);
  return withFileLockSync(fp, () => {
    const currentStore = readEndedTombstoneStore(dataDir);
    const current = hasOwnField(currentStore, key) ? currentStore[key] : undefined;
    if (!current) return false;
    if (current.expiresAt > now) return true;
    delete currentStore[key];
    writeEndedTombstoneStore(dataDir, currentStore);
    return false;
  });
}
