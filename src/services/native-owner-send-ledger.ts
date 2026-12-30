/**
 * Privacy-safe, file-locked durable idempotency ledger for native Session History
 * `im:message.send_as_user` confirmation attempts.
 *
 * Security & privacy invariants:
 * - NEVER persists message plaintext (`text` / `safeBodyText`), OAuth tokens,
 *   app secrets, raw `confirmationToken`, or upstream response bodies.
 * - Stores ONLY SHA-256 digests (`tokenHash`, `operationKey`, `payloadDigest`),
 *   provider idempotency identifiers (`clientRequestId`, 50-byte Feishu `uuid`),
 *   non-sensitive routing IDs, and immutable lifecycle timestamps.
 * - Atomic pre-POST claim (`claimInFlight`) prevents cross-instance concurrent
 *   sends and recovers crashed `in_flight` attempts to `uncertain` on restart
 *   without ever extending the original 10-minute retention window.
 * - Storage / corruption errors during `claimInFlight` throw
 *   {@link NativeOwnerSendLedgerError} so callers fail closed BEFORE sending.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

export const NATIVE_OWNER_SEND_RETENTION_MS = 10 * 60_000;
/** Must exceed platform total send timeout (80s) so live slow sends are never prematurely stolen. */
export const NATIVE_OWNER_SEND_IN_FLIGHT_LEASE_MS = 90_000;
export const NATIVE_OWNER_SEND_MAX_LEDGER_ENTRIES = 512;
/**
 * Unified `sessionId` contract shared across Dashboard HTTP edge, online Daemon
 * IPC, `NativeOwnerSendService`, and `NativeOwnerSendLedger` read/write paths.
 */
export const NATIVE_OWNER_SEND_SESSION_ID_MAX_LEN = 256;
export const NATIVE_OWNER_SEND_SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/;

const MAX_TICKETS_PER_RECORD = 32;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
const MESSAGE_ID_SAFE_RE = /^[A-Za-z0-9_.:-]{1,256}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const PROVIDER_UUID_RE = /^bm1_[a-f0-9]{46}$/;

export function isValidNativeOwnerSendSessionId(value: unknown): value is string {
  return typeof value === 'string' && NATIVE_OWNER_SEND_SESSION_ID_RE.test(value);
}

export interface DurableTargetBotRef {
  targetBotId: string;
  displayName: string;
  localBotAppId?: string;
  sameMachineAckSupported: boolean;
  /** Frozen platform OAuth app ID when dispatching over the platform channel. */
  platformAppId?: string;
  /** Frozen platform-app-scoped `ou_` open_id bound at preview time. */
  platformBotId?: string;
}

export interface DurableTicketBinding {
  payloadDigest: string;
  authEpoch: number;
  expiresAt: number;
  /** Caller's preview clientRequestId when adopted onto an existing canonical operation record. */
  ticketClientRequestId?: string;
}

export interface DurableInFlightOwner {
  pid: number;
  instanceId: string;
  claimedAt: number;
}

export interface DurableOwnerSendRecord {
  clientRequestId: string;
  providerUuid: string;
  operationKey: string;
  appId: string;
  sessionId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  authEpoch: number;
  channel: 'private-bot' | 'platform';
  mode: 'reply_origin_topic' | 'dispatch_group_bot';
  chatId: string;
  chatMode: 'group' | 'topic';
  originRootMessageId?: string;
  targetBot?: DurableTargetBotRef;
  tickets: Record<string, DurableTicketBinding>;
  state: 'in_flight' | 'uncertain' | 'succeeded';
  inFlightOwner?: DurableInFlightOwner;
  messageId?: string;
  openMessageId?: string;
  createdAt: number;
  /** Immutable retention deadline (`createdAt + 10 min`); never extended by retries or restarts. */
  retentionExpiresAt: number;
  updatedAt: number;
}

interface LedgerFile {
  schemaVersion: 1;
  records: Record<string, DurableOwnerSendRecord>;
}

export class NativeOwnerSendLedgerError extends Error {
  constructor(readonly reason: string, cause?: unknown) {
    super(`native_owner_send_ledger_unavailable:${reason}`);
    this.name = 'NativeOwnerSendLedgerError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export function hashConfirmationToken(confirmationToken: string): string {
  return createHash('sha256').update(confirmationToken).digest('hex');
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // EPERM means the process exists under another UID; ESRCH means it is gone.
    return code === 'EPERM';
  }
}

function ledgerPath(dataDir: string): string {
  return join(dataDir, 'native-owner-send-ledger.json');
}

function parseTargetBot(raw: unknown): DurableTargetBotRef | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.targetBotId !== 'string' || !SAFE_ID_RE.test(rec.targetBotId)
    || typeof rec.displayName !== 'string' || !rec.displayName.trim() || rec.displayName.length > 200
    || typeof rec.sameMachineAckSupported !== 'boolean'
  ) {
    return undefined;
  }
  if (
    (rec.localBotAppId !== undefined && (typeof rec.localBotAppId !== 'string' || !SAFE_ID_RE.test(rec.localBotAppId)))
    || (rec.platformAppId !== undefined && (typeof rec.platformAppId !== 'string' || !SAFE_ID_RE.test(rec.platformAppId)))
    || (rec.platformBotId !== undefined && (typeof rec.platformBotId !== 'string' || !SAFE_ID_RE.test(rec.platformBotId)))
  ) {
    return undefined;
  }
  return {
    targetBotId: rec.targetBotId,
    displayName: rec.displayName,
    ...(typeof rec.localBotAppId === 'string' ? { localBotAppId: rec.localBotAppId } : {}),
    sameMachineAckSupported: rec.sameMachineAckSupported,
    ...(typeof rec.platformAppId === 'string' ? { platformAppId: rec.platformAppId } : {}),
    ...(typeof rec.platformBotId === 'string' ? { platformBotId: rec.platformBotId } : {}),
  };
}

/** Refresh only live-roster ACK metadata; mention/platform identity is immutable. */
function refreshTargetAckBinding(
  record: DurableOwnerSendRecord,
  targetBot: DurableTargetBotRef | undefined,
): void {
  if (!record.targetBot || !targetBot) {
    if (record.mode === 'dispatch_group_bot' || targetBot) {
      throw new NativeOwnerSendLedgerError('invalid_record');
    }
    return;
  }
  if (
    record.targetBot.targetBotId !== targetBot.targetBotId
    || record.targetBot.displayName !== targetBot.displayName
    || record.targetBot.platformAppId !== targetBot.platformAppId
    || record.targetBot.platformBotId !== targetBot.platformBotId
  ) {
    throw new NativeOwnerSendLedgerError('invalid_record');
  }
  record.targetBot.sameMachineAckSupported = targetBot.sameMachineAckSupported;
  if (targetBot.localBotAppId) record.targetBot.localBotAppId = targetBot.localBotAppId;
  else delete record.targetBot.localBotAppId;
}

function parseTickets(raw: unknown): Record<string, DurableTicketBinding> {
  const out: Record<string, DurableTicketBinding> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [tokenHash, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!SHA256_RE.test(tokenHash) || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    if (
      typeof item.payloadDigest === 'string' && SHA256_RE.test(item.payloadDigest)
      && typeof item.authEpoch === 'number' && Number.isSafeInteger(item.authEpoch) && item.authEpoch >= 0
      && typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)
    ) {
      out[tokenHash] = {
        payloadDigest: item.payloadDigest,
        authEpoch: item.authEpoch,
        expiresAt: item.expiresAt,
        ...(typeof item.ticketClientRequestId === 'string' && SAFE_ID_RE.test(item.ticketClientRequestId)
          ? { ticketClientRequestId: item.ticketClientRequestId }
          : {}),
      };
    }
  }
  return out;
}

function parseRecord(raw: unknown): DurableOwnerSendRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.clientRequestId !== 'string' || !SAFE_ID_RE.test(rec.clientRequestId)
    || typeof rec.providerUuid !== 'string' || !PROVIDER_UUID_RE.test(rec.providerUuid)
    || typeof rec.operationKey !== 'string' || !SHA256_RE.test(rec.operationKey)
    || typeof rec.appId !== 'string' || !SAFE_ID_RE.test(rec.appId)
    || !isValidNativeOwnerSendSessionId(rec.sessionId)
    || typeof rec.ownerOpenId !== 'string' || !SAFE_ID_RE.test(rec.ownerOpenId)
    || typeof rec.authEpoch !== 'number' || !Number.isSafeInteger(rec.authEpoch) || rec.authEpoch < 0
    || (rec.channel !== 'private-bot' && rec.channel !== 'platform')
    || (rec.mode !== 'reply_origin_topic' && rec.mode !== 'dispatch_group_bot')
    || typeof rec.chatId !== 'string' || !SAFE_ID_RE.test(rec.chatId)
    || (rec.chatMode !== 'group' && rec.chatMode !== 'topic')
    || (rec.state !== 'in_flight' && rec.state !== 'uncertain' && rec.state !== 'succeeded')
    || typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)
    || typeof rec.retentionExpiresAt !== 'number' || !Number.isFinite(rec.retentionExpiresAt)
    || typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)
  ) {
    return undefined;
  }
  const targetBot = parseTargetBot(rec.targetBot);
  if (rec.mode === 'dispatch_group_bot' && !targetBot) return undefined;
  const messageId = typeof rec.messageId === 'string' && MESSAGE_ID_SAFE_RE.test(rec.messageId)
    ? rec.messageId
    : undefined;
  if (rec.state === 'succeeded' && !messageId) return undefined;
  let inFlightOwner: DurableInFlightOwner | undefined;
  if (rec.inFlightOwner && typeof rec.inFlightOwner === 'object' && !Array.isArray(rec.inFlightOwner)) {
    const owner = rec.inFlightOwner as Record<string, unknown>;
    if (
      typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0
      && typeof owner.instanceId === 'string' && SAFE_ID_RE.test(owner.instanceId)
      && typeof owner.claimedAt === 'number' && Number.isFinite(owner.claimedAt)
    ) {
      inFlightOwner = { pid: owner.pid, instanceId: owner.instanceId, claimedAt: owner.claimedAt };
    }
  }
  return {
    clientRequestId: rec.clientRequestId,
    providerUuid: rec.providerUuid,
    operationKey: rec.operationKey,
    appId: rec.appId,
    sessionId: rec.sessionId,
    ownerOpenId: rec.ownerOpenId,
    ...(typeof rec.ownerUnionId === 'string' && SAFE_ID_RE.test(rec.ownerUnionId) ? { ownerUnionId: rec.ownerUnionId } : {}),
    authEpoch: rec.authEpoch,
    channel: rec.channel,
    mode: rec.mode,
    chatId: rec.chatId,
    chatMode: rec.chatMode,
    ...(typeof rec.originRootMessageId === 'string' && MESSAGE_ID_SAFE_RE.test(rec.originRootMessageId)
      ? { originRootMessageId: rec.originRootMessageId }
      : {}),
    ...(targetBot ? { targetBot } : {}),
    tickets: parseTickets(rec.tickets),
    state: rec.state,
    ...(inFlightOwner ? { inFlightOwner } : {}),
    ...(messageId ? { messageId } : {}),
    ...(typeof rec.openMessageId === 'string' && MESSAGE_ID_SAFE_RE.test(rec.openMessageId) ? { openMessageId: rec.openMessageId } : {}),
    createdAt: rec.createdAt,
    // Clamp retentionExpiresAt defensively so a tampered file can never exceed createdAt + 10m.
    retentionExpiresAt: Math.min(rec.retentionExpiresAt, rec.createdAt + NATIVE_OWNER_SEND_RETENTION_MS),
    updatedAt: rec.updatedAt,
  };
}

function parseLedgerStrict(rawText: string): LedgerFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new NativeOwnerSendLedgerError('corrupt_json', err);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NativeOwnerSendLedgerError('invalid_schema');
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schemaVersion !== 1 || !rec.records || typeof rec.records !== 'object' || Array.isArray(rec.records)) {
    throw new NativeOwnerSendLedgerError('invalid_schema');
  }
  const records: Record<string, DurableOwnerSendRecord> = {};
  for (const [key, val] of Object.entries(rec.records as Record<string, unknown>)) {
    const entry = parseRecord(val);
    if (!entry || entry.clientRequestId !== key) {
      throw new NativeOwnerSendLedgerError('invalid_schema');
    }
    records[key] = entry;
  }
  return { schemaVersion: 1, records };
}

function trimTickets(tickets: Record<string, DurableTicketBinding>): Record<string, DurableTicketBinding> {
  const entries = Object.entries(tickets);
  if (entries.length <= MAX_TICKETS_PER_RECORD) return tickets;
  return Object.fromEntries(entries.slice(entries.length - MAX_TICKETS_PER_RECORD));
}

export interface ClaimInFlightInput {
  tokenHash: string;
  payloadDigest: string;
  ticketExpiresAt: number;
  clientRequestId: string;
  ticketClientRequestId?: string;
  providerUuid: string;
  operationKey: string;
  appId: string;
  sessionId: string;
  ownerOpenId: string;
  ownerUnionId?: string;
  authEpoch: number;
  channel: 'private-bot' | 'platform';
  mode: 'reply_origin_topic' | 'dispatch_group_bot';
  chatId: string;
  chatMode: 'group' | 'topic';
  originRootMessageId?: string;
  targetBot?: DurableTargetBotRef;
  createdAt: number;
  retentionExpiresAt: number;
  pid: number;
  instanceId: string;
}

export type ClaimInFlightResult =
  | { status: 'claimed'; record: DurableOwnerSendRecord; previousState: 'none' | 'uncertain' }
  | { status: 'already_succeeded'; record: DurableOwnerSendRecord }
  | { status: 'in_flight'; record: DurableOwnerSendRecord }
  | { status: 'channel_mismatch'; record: DurableOwnerSendRecord };

export type SettleSucceededResult =
  | { settled: true; authoritativeRecord: DurableOwnerSendRecord }
  | {
      settled: false;
      reason: 'already_succeeded' | 'owner_mismatch' | 'not_found' | 'invalid_record' | 'storage_error';
      authoritativeRecord?: DurableOwnerSendRecord;
    };

export interface LedgerOwnershipMutationResult {
  updated: boolean;
  authoritativeRecord?: DurableOwnerSendRecord;
}

export class NativeOwnerSendLedger {
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly maxEntries: number;

  constructor(
    private readonly dataDir: string,
    options: { isPidAlive?: (pid: number) => boolean; maxEntries?: number } = {},
  ) {
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.maxEntries = Number.isSafeInteger(options.maxEntries) && (options.maxEntries ?? 0) > 0
      ? options.maxEntries!
      : NATIVE_OWNER_SEND_MAX_LEDGER_ENTRIES;
  }

  private path(): string {
    return ledgerPath(this.dataDir);
  }

  /**
   * Recover dead-PID / expired-lease `in_flight` claims to `uncertain` (keeping
   * original immutable `createdAt` & `retentionExpiresAt`) and prune entries
   * past their 10-minute retention deadline. Returns true if mutated.
   */
  private reconcile(file: LedgerFile, now: number): boolean {
    let dirty = false;
    for (const [key, entry] of Object.entries(file.records)) {
      if (entry.state === 'in_flight') {
        const owner = entry.inFlightOwner;
        const deadOrStale = !owner
          || !this.isPidAlive(owner.pid)
          || now - owner.claimedAt > NATIVE_OWNER_SEND_IN_FLIGHT_LEASE_MS
          || now < owner.claimedAt - 30_000;
        if (deadOrStale) {
          entry.state = 'uncertain';
          delete entry.inFlightOwner;
          entry.updatedAt = now;
          dirty = true;
        }
      }
      if (entry.state !== 'in_flight' && now > entry.retentionExpiresAt) {
        delete file.records[key];
        dirty = true;
      }
    }
    return dirty;
  }

  private readStrictUnlocked(): LedgerFile {
    const filePath = this.path();
    if (!existsSync(filePath)) return { schemaVersion: 1, records: {} };
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new NativeOwnerSendLedgerError('read_failed', err);
    }
    return parseLedgerStrict(raw);
  }

  private writeUnlocked(file: LedgerFile): void {
    // Never silently evict unexpired idempotency records; capacity is enforced
    // fail-closed in `claimInFlight` before inserting any new logical operation.
    // Re-validate every entry with `parseRecord` so no write can ever poison
    // the shared ledger file for other Bots on the same host.
    const verified: Record<string, DurableOwnerSendRecord> = {};
    for (const [key, val] of Object.entries(file.records)) {
      const parsed = parseRecord(val);
      if (!parsed || parsed.clientRequestId !== key) {
        throw new NativeOwnerSendLedgerError('invalid_record');
      }
      verified[key] = parsed;
    }
    try {
      atomicWriteFileSync(this.path(), JSON.stringify({ schemaVersion: 1, records: verified }), { mode: 0o600 });
    } catch (err) {
      throw new NativeOwnerSendLedgerError('write_failed', err);
    }
  }

  private withLockedLedger<T>(fn: (file: LedgerFile) => { write: boolean; result: T }): T {
    if (!this.dataDir || !this.dataDir.trim()) {
      throw new NativeOwnerSendLedgerError('missing_data_dir');
    }
    const filePath = this.path();
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new NativeOwnerSendLedgerError('mkdir_failed', err);
    }
    try {
      return withFileLockSync(filePath, () => {
        const file = this.readStrictUnlocked();
        const out = fn(file);
        if (out.write) {
          this.writeUnlocked(file);
        }
        return out.result;
      }, { maxWaitMs: 5_000 });
    } catch (err) {
      if (err instanceof NativeOwnerSendLedgerError) throw err;
      throw new NativeOwnerSendLedgerError('lock_failed', err);
    }
  }

  pruneExpired(now: number): void {
    if (!existsSync(this.path())) return;
    try {
      this.withLockedLedger(file => ({
        write: this.reconcile(file, now),
        result: undefined,
      }));
    } catch {
      // Best-effort sweep; strict fail-closed enforcement runs in claimInFlight.
    }
  }

  findActiveByOperation(operationKey: string, now: number): DurableOwnerSendRecord | undefined {
    if (!existsSync(this.path())) return undefined;
    try {
      return this.withLockedLedger(file => {
        const dirty = this.reconcile(file, now);
        let best: DurableOwnerSendRecord | undefined;
        for (const rec of Object.values(file.records)) {
          if (rec.operationKey !== operationKey) continue;
          if (rec.state !== 'in_flight' && now > rec.retentionExpiresAt) continue;
          if (!best || rec.state === 'succeeded' || (best.state !== 'succeeded' && rec.createdAt < best.createdAt)) {
            best = rec;
          }
        }
        return { write: dirty, result: best ? structuredClone(best) : undefined };
      });
    } catch {
      return undefined;
    }
  }

  findByTicket(
    tokenHash: string,
    now: number,
  ): { record: DurableOwnerSendRecord; ticket: DurableTicketBinding } | undefined {
    if (!existsSync(this.path())) return undefined;
    return this.withLockedLedger(file => {
      const dirty = this.reconcile(file, now);
      for (const rec of Object.values(file.records)) {
        const ticket = rec.tickets[tokenHash];
        if (!ticket) continue;
        if (rec.state !== 'in_flight' && now > rec.retentionExpiresAt) continue;
        return { write: dirty, result: { record: structuredClone(rec), ticket: { ...ticket } } };
      }
      return { write: dirty, result: undefined };
    });
  }

  findSucceededByMessage(
    sessionId: string,
    messageId: string,
    now: number,
  ): DurableOwnerSendRecord | undefined {
    if (!existsSync(this.path())) return undefined;
    try {
      return this.withLockedLedger(file => {
        const dirty = this.reconcile(file, now);
        for (const rec of Object.values(file.records)) {
          if (rec.state !== 'succeeded') continue;
          if (rec.sessionId !== sessionId) continue;
          if (rec.messageId === messageId || rec.openMessageId === messageId) {
            return { write: dirty, result: structuredClone(rec) };
          }
        }
        return { write: dirty, result: undefined };
      });
    } catch {
      return undefined;
    }
  }

  isAtCapacity(now: number, operationKey?: string): boolean {
    if (!existsSync(this.path())) return false;
    try {
      return this.withLockedLedger(file => {
        const dirty = this.reconcile(file, now);
        if (operationKey) {
          for (const rec of Object.values(file.records)) {
            if (rec.operationKey === operationKey) {
              return { write: dirty, result: false };
            }
          }
        }
        return { write: dirty, result: Object.keys(file.records).length >= this.maxEntries };
      });
    } catch {
      // Best-effort pre-check at preview time; strict fail-closed storage and
      // capacity enforcement always runs atomically in `claimInFlight`.
      return false;
    }
  }

  /**
   * Atomically claim `in_flight` occupancy on disk BEFORE sending to Feishu.
   * Throws {@link NativeOwnerSendLedgerError} on any validation, capacity, or
   * storage/corruption fault so callers fail closed without issuing a POST.
   */
  claimInFlight(input: ClaimInFlightInput, now: number): ClaimInFlightResult {
    // Enforce the exact same schema contract as `parseRecord` BEFORE locking or
    // mutating the shared ledger so malformed inputs can never poison disk.
    if (
      typeof input.tokenHash !== 'string' || !SHA256_RE.test(input.tokenHash)
      || typeof input.payloadDigest !== 'string' || !SHA256_RE.test(input.payloadDigest)
      || !Number.isFinite(input.ticketExpiresAt)
      || !Number.isFinite(now)
      || (input.ticketClientRequestId !== undefined && (typeof input.ticketClientRequestId !== 'string' || !SAFE_ID_RE.test(input.ticketClientRequestId)))
      || !Number.isSafeInteger(input.pid) || input.pid <= 0
      || typeof input.instanceId !== 'string' || !SAFE_ID_RE.test(input.instanceId)
      || (input.ownerUnionId !== undefined && (typeof input.ownerUnionId !== 'string' || !SAFE_ID_RE.test(input.ownerUnionId)))
      || (input.originRootMessageId !== undefined && (typeof input.originRootMessageId !== 'string' || !MESSAGE_ID_SAFE_RE.test(input.originRootMessageId)))
      || (input.targetBot !== undefined && !parseTargetBot(input.targetBot))
    ) {
      throw new NativeOwnerSendLedgerError('invalid_record');
    }
    const candidateNew = parseRecord({
      clientRequestId: input.clientRequestId,
      providerUuid: input.providerUuid,
      operationKey: input.operationKey,
      appId: input.appId,
      sessionId: input.sessionId,
      ownerOpenId: input.ownerOpenId,
      ...(input.ownerUnionId ? { ownerUnionId: input.ownerUnionId } : {}),
      authEpoch: input.authEpoch,
      channel: input.channel,
      mode: input.mode,
      chatId: input.chatId,
      chatMode: input.chatMode,
      ...(input.originRootMessageId ? { originRootMessageId: input.originRootMessageId } : {}),
      ...(input.targetBot ? { targetBot: { ...input.targetBot } } : {}),
      tickets: {
        [input.tokenHash]: {
          payloadDigest: input.payloadDigest,
          authEpoch: input.authEpoch,
          expiresAt: input.ticketExpiresAt,
        },
      },
      state: 'in_flight',
      inFlightOwner: { pid: input.pid, instanceId: input.instanceId, claimedAt: now },
      createdAt: input.createdAt,
      retentionExpiresAt: Math.min(input.retentionExpiresAt, input.createdAt + NATIVE_OWNER_SEND_RETENTION_MS),
      updatedAt: now,
    });
    if (!candidateNew || !candidateNew.inFlightOwner || !candidateNew.tickets[input.tokenHash]) {
      throw new NativeOwnerSendLedgerError('invalid_record');
    }

    return this.withLockedLedger<ClaimInFlightResult>(file => {
      const dirty = this.reconcile(file, now);
      let existing = file.records[input.clientRequestId];
      if (!existing) {
        for (const candidate of Object.values(file.records)) {
          if (candidate.operationKey === input.operationKey) {
            existing = candidate;
            break;
          }
        }
      }
      if (existing) {
        const ticketBinding: DurableTicketBinding = {
          payloadDigest: input.payloadDigest,
          authEpoch: input.authEpoch,
          expiresAt: input.ticketExpiresAt,
          ...(input.ticketClientRequestId && input.ticketClientRequestId !== existing.clientRequestId
            ? { ticketClientRequestId: input.ticketClientRequestId }
            : {}),
        };
        if (existing.state === 'succeeded') {
          if (!existing.messageId) {
            throw new NativeOwnerSendLedgerError('invalid_schema');
          }
          refreshTargetAckBinding(existing, input.targetBot);
          existing.tickets[input.tokenHash] = ticketBinding;
          existing.tickets = trimTickets(existing.tickets);
          existing.updatedAt = now;
          return {
            write: true,
            result: { status: 'already_succeeded', record: structuredClone(existing) },
          };
        }
        if (existing.state === 'in_flight') {
          return {
            write: dirty,
            result: { status: 'in_flight', record: structuredClone(existing) },
          };
        }
        // Feishu uuid deduplication is NOT guaranteed across different calling
        // apps/channels (private-bot vs platform). Block cross-channel resend
        // while the original uncertain operation is still within its 10-minute
        // retention window rather than risking duplicate delivery.
        if (existing.channel !== input.channel) {
          return {
            write: dirty,
            result: { status: 'channel_mismatch', record: structuredClone(existing) },
          };
        }
        // Transition `uncertain` -> `in_flight`, preserving original createdAt & retentionExpiresAt!
        refreshTargetAckBinding(existing, input.targetBot);
        existing.state = 'in_flight';
        existing.inFlightOwner = { pid: input.pid, instanceId: input.instanceId, claimedAt: now };
        existing.authEpoch = input.authEpoch;
        existing.tickets[input.tokenHash] = ticketBinding;
        existing.tickets = trimTickets(existing.tickets);
        existing.updatedAt = now;
        return {
          write: true,
          result: { status: 'claimed', record: structuredClone(existing), previousState: 'uncertain' },
        };
      }

      // Never evict unexpired idempotency records: refuse brand-new operations
      // fail-closed once the active ledger reaches its configured capacity.
      if (Object.keys(file.records).length >= this.maxEntries) {
        throw new NativeOwnerSendLedgerError('capacity_exceeded');
      }

      file.records[candidateNew.clientRequestId] = candidateNew;
      return {
        write: true,
        result: { status: 'claimed', record: structuredClone(candidateNew), previousState: 'none' },
      };
    });
  }

  settleSucceeded(
    clientRequestId: string,
    instanceId: string,
    messageId: string,
    openMessageId: string | undefined,
    now: number,
  ): SettleSucceededResult {
    if (
      !SAFE_ID_RE.test(clientRequestId)
      || !SAFE_ID_RE.test(instanceId)
      || typeof messageId !== 'string' || !MESSAGE_ID_SAFE_RE.test(messageId)
      || !Number.isFinite(now)
    ) {
      return { settled: false, reason: 'invalid_record' };
    }
    const safeOpenMessageId = typeof openMessageId === 'string' && MESSAGE_ID_SAFE_RE.test(openMessageId)
      ? openMessageId
      : undefined;
    try {
      return this.withLockedLedger<SettleSucceededResult>(file => {
        const entry = file.records[clientRequestId];
        if (!entry) return { write: false, result: { settled: false, reason: 'not_found' } };
        if (entry.state === 'succeeded') {
          return {
            write: false,
            result: { settled: false, reason: 'already_succeeded', authoritativeRecord: structuredClone(entry) },
          };
        }
        // Require strict active ownership (or an unowned uncertain record still
        // within its immutable retention window after reconcile) so a stale
        // caller whose lease was taken over can NEVER overwrite a newer owner's
        // settled receipt or preemptively settle another live in_flight claim.
        const isActiveOwner = entry.state === 'in_flight' && entry.inFlightOwner?.instanceId === instanceId;
        const canSettleUnownedUncertain = entry.state === 'uncertain' && now <= entry.retentionExpiresAt;
        if (!isActiveOwner && !canSettleUnownedUncertain) {
          return {
            write: false,
            result: { settled: false, reason: 'owner_mismatch', authoritativeRecord: structuredClone(entry) },
          };
        }
        const candidate = parseRecord({
          ...entry,
          state: 'succeeded',
          messageId,
          ...(safeOpenMessageId ? { openMessageId: safeOpenMessageId } : {}),
          inFlightOwner: undefined,
          updatedAt: now,
        });
        if (!candidate) {
          return { write: false, result: { settled: false, reason: 'invalid_record' } };
        }
        file.records[clientRequestId] = candidate;
        return {
          write: true,
          result: { settled: true, authoritativeRecord: structuredClone(candidate) },
        };
      });
    } catch {
      // Feishu already accepted the message; never turn a delivered send into an error.
      return { settled: false, reason: 'storage_error' };
    }
  }

  settleUncertain(clientRequestId: string, instanceId: string, now: number): LedgerOwnershipMutationResult {
    try {
      return this.withLockedLedger<LedgerOwnershipMutationResult>(file => {
        const entry = file.records[clientRequestId];
        if (!entry) return { write: false, result: { updated: false } };
        // Require strict active ownership so a stale/expired caller can never
        // overwrite a newer owner's in_flight, uncertain, or succeeded state.
        if (entry.state !== 'in_flight' || entry.inFlightOwner?.instanceId !== instanceId) {
          return { write: false, result: { updated: false, authoritativeRecord: structuredClone(entry) } };
        }
        entry.state = 'uncertain';
        delete entry.inFlightOwner;
        entry.updatedAt = now;
        return { write: true, result: { updated: true, authoritativeRecord: structuredClone(entry) } };
      });
    } catch {
      // Preserve in-memory uncertain state even if post-failure settle fails.
      return { updated: false };
    }
  }

  releaseNotDelivered(
    clientRequestId: string,
    tokenHash: string,
    instanceId: string,
    previousState: 'none' | 'uncertain',
    revokeTicket: boolean,
    now: number,
  ): LedgerOwnershipMutationResult {
    try {
      return this.withLockedLedger<LedgerOwnershipMutationResult>(file => {
        const entry = file.records[clientRequestId];
        if (!entry) return { write: false, result: { updated: false } };
        // Require strict active ownership: if this caller's lease expired and
        // another instance took over (or already settled uncertain/succeeded),
        // never delete or mutate the live record.
        if (entry.state !== 'in_flight' || entry.inFlightOwner?.instanceId !== instanceId) {
          return { write: false, result: { updated: false, authoritativeRecord: structuredClone(entry) } };
        }
        if (previousState === 'none') {
          delete file.records[clientRequestId];
          return { write: true, result: { updated: true } };
        }
        entry.state = 'uncertain';
        delete entry.inFlightOwner;
        if (revokeTicket) {
          delete entry.tickets[tokenHash];
        }
        entry.updatedAt = now;
        return { write: true, result: { updated: true, authoritativeRecord: structuredClone(entry) } };
      });
    } catch {
      // Best-effort cleanup on definite pre-POST failure.
      return { updated: false };
    }
  }

  revokeTicket(tokenHash: string, now: number): void {
    if (!existsSync(this.path())) return;
    try {
      this.withLockedLedger(file => {
        let dirty = this.reconcile(file, now);
        for (const rec of Object.values(file.records)) {
          if (rec.state === 'succeeded') continue;
          if (rec.tickets[tokenHash]) {
            delete rec.tickets[tokenHash];
            rec.updatedAt = now;
            dirty = true;
          }
        }
        return { write: dirty, result: undefined };
      });
    } catch {
      // Best-effort ticket revocation.
    }
  }
}
