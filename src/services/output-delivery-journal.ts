import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { mergeOutputReplay, validateOutputSnapshot, isOutputJournalAppId, type OutputSnapshot } from './universal-output-handoff.js';
import type { FrozenSessionReplyContext } from '../types.js';
import { PROVIDER_TTL_MS } from '../workflows/shared/provider-reconciler.js';

export type PersonalDeliveryPhase = 'draft' | 'final';

export type OutputSink =
  | { kind: 'im'; context: FrozenSessionReplyContext; chatId: string; chatType: 'group' | 'p2p'; privateReply?: boolean; answerRequired?: true; recoverEmptyReply?: true; bridgeFinalExcludedTexts?: readonly string[] }
  | { kind: 'http'; mode: 'wait' | 'async' }
  | { kind: 'doc'; context: Record<string, unknown> }
  | { kind: 'managed' }
  | { kind: 'suppressed'; reason: string };

/** Delivery projection of a native terminal whose execution already ended. */
export interface DeferredImDeliveryTerminal {
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
  senderOpenId: string;
  chatId: string;
  completedAtMs?: number;
  durationMs?: number;
  historicalUnanswered?: true;
  historicalWithoutBackground?: true;
  decidedStatus?: 'completed' | 'failed';
}

/** Proof that an ambiguous provider attempt may be replayed without creating a
 * second logical message. The fingerprint covers the exact URL and frozen body;
 * no URL, token, header or body is persisted in the journal. */
export interface OutputProviderRequestIdentity {
  provider: 'lark-send-as-user';
  providerUuid: string;
  requestFingerprint: string;
}

/** Message body of a request, without its uuid, URL or credentials. */
export interface OutputProviderPayload {
  msgType: string;
  content: string;
  /** Echo-suppression aliases captured with the frozen signature content. */
  mentionAliases?: Record<string, string[]>;
}

export interface OutputTransport extends OutputProviderPayload {
  providerUuid: string;
}

/** Complete owner-answer receipt needed by post-commit local reconciliation. */
export interface OutputOwnerFinalReceipt {
  messageId: string;
  pluginId?: string;
  openMessageId?: string;
  threadId?: string;
  nativeP2pEpoch?: number;
}

export interface OutputProviderEffectHooks {
  beforeProviderEffect(): void;
  providerRequestStarted(identity?: OutputProviderRequestIdentity): void;
  providerRequestNotDelivered(): void;
}

export interface OutputEffectOptions {
  /** Opt in per channel at the adapter boundary. Plugin bridges deliberately
   * omit this and retain the strict output_effect_unknown fence. */
  idempotentProvider?: OutputProviderRequestIdentity['provider'];
}

interface StoredProviderAttempt {
  attempt: string;
  owner: string;
  idempotency?: OutputProviderRequestIdentity & { attempts: number; firstAttemptAt: number };
}

// Feishu deduplicates a send_as_user uuid for one hour. Stop a minute before
// that expiry, and bound attempts across process restarts as well as across the
// worker's ordinary three-attempt delivery loop. The window must outlast the 60s
// output lease: a replacement daemon cannot resume an interrupted send sooner.
const LARK_SEND_AS_USER_MAX_ATTEMPTS = 3;
export const LARK_SEND_AS_USER_RETRY_WINDOW_MS = PROVIDER_TTL_MS['feishu-im'] - 60_000;
// Direct senders abandon a POST after 10s. An older unsettled attempt has lost
// its process; a younger one may still be waiting for its own receipt.
const LARK_SEND_AS_USER_IN_FLIGHT_MS = 15_000;

function providerRequestIdentity(value: unknown): OutputProviderRequestIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return record.provider === 'lark-send-as-user'
    && typeof record.providerUuid === 'string' && /^bm1_[a-f0-9]{46}$/.test(record.providerUuid)
    && typeof record.requestFingerprint === 'string' && /^[a-f0-9]{64}$/.test(record.requestFingerprint)
    ? { provider: record.provider, providerUuid: record.providerUuid, requestFingerprint: record.requestFingerprint }
    : undefined;
}

function storedIdempotency(value: unknown): StoredProviderAttempt['idempotency'] {
  const identity = providerRequestIdentity(value);
  if (!identity) return undefined;
  const { attempts, firstAttemptAt } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(attempts) || (attempts as number) < 1
    || !Number.isSafeInteger(firstAttemptAt) || (firstAttemptAt as number) < 0) return undefined;
  return { ...identity, attempts: attempts as number, firstAttemptAt: firstAttemptAt as number };
}

function storedProviderAttempt(receipt: string | null): StoredProviderAttempt | undefined {
  if (!receipt) return undefined;
  try {
    const value = JSON.parse(receipt) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || typeof value.attempt !== 'string' || typeof value.owner !== 'string') return undefined;
    if (value.idempotency === undefined) return { attempt: value.attempt, owner: value.owner };
    const idempotency = storedIdempotency(value.idempotency);
    return idempotency ? { attempt: value.attempt, owner: value.owner, idempotency } : undefined;
  } catch { return undefined; }
}

function sameProviderRequest(a: OutputProviderRequestIdentity, b: OutputProviderRequestIdentity): boolean {
  return a.provider === b.provider && a.providerUuid === b.providerUuid
    && a.requestFingerprint === b.requestFingerprint;
}

/** A competing invocation committed the authoritative receipt while this
 * invocation was still preparing the provider request. The caller must adopt
 * that receipt instead of treating the lost attempt as an unknown delivery. */
class OutputEffectAlreadyDelivered extends Error {
  constructor(readonly receipt: unknown) {
    super('output_effect_already_delivered');
    this.name = 'OutputEffectAlreadyDelivered';
  }
}

function providerRetryExhausted(attempt: NonNullable<StoredProviderAttempt['idempotency']>, now: number): boolean {
  const elapsed = now - attempt.firstAttemptAt;
  return attempt.attempts >= LARK_SEND_AS_USER_MAX_ATTEMPTS
    || elapsed < 0 || elapsed >= LARK_SEND_AS_USER_RETRY_WINDOW_MS;
}

export interface OutputReceipt {
  status: 'delivered' | 'captured' | 'suppressed' | 'delegated';
  messageId?: string;
  owner?: string;
}
export interface OutputDeliveryRecord extends OutputSnapshot {
  sink: OutputSink;
  /** rejected = terminal: the frozen destination structurally cannot accept
   *  this output (original chat/type/private-reply policy changed, HTTP owner
   *  gone). Never retried or re-settled; retained for human inspection. */
  state: 'pending' | 'processing' | 'settled' | 'blocked' | 'rejected';
  /** Persisted before any auxiliary notice or native FIFO settlement. */
  ownerSendFailure?: string;
  /** Notice delivered or permanently withdrawn. Does not imply a native ACK. */
  ownerFailureNoticeDone?: boolean;
  receipt?: OutputReceipt;
  reason?: string;
}

export function nativeFinalPublicationContent(record: OutputDeliveryRecord): string {
  return JSON.stringify([record.sink, record.fingerprint]);
}

/** All output adapters retain their native authorization and settlement.
 * This journal records the shared recovery owner and frozen destination. */
export class OutputDeliveryJournal {
  private readonly db: DatabaseSyncLike;
  private closed = false;
  private readonly scanCursors = new Map<string, { after: { createdAt: number; id: string }; upperRowId: number }>();
  readonly filename: string;
  constructor(dataDir: string, readonly appId: string) {
    if (!isOutputJournalAppId(appId)) throw new Error('invalid_output_app');
    const directory = join(dataDir, 'output-delivery-journals');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.filename = join(directory, `${appId}.db`);
    if (lstatSync(directory).isSymbolicLink() || (existsSync(this.filename) && lstatSync(this.filename).isSymbolicLink())) throw new Error('unsafe_output_delivery_journal');
    this.db = openDatabaseSyncOrThrow(this.filename);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS outputs(
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        value TEXT NOT NULL, state TEXT NOT NULL, owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ); CREATE INDEX IF NOT EXISTS outputs_pending ON outputs(state,lease_until);
      CREATE INDEX IF NOT EXISTS outputs_turn ON outputs(session_id,turn_id);
      CREATE TABLE IF NOT EXISTS output_sinks(session_id TEXT NOT NULL,turn_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(session_id,turn_id));
      CREATE TABLE IF NOT EXISTS im_reply_recoveries(session_id TEXT NOT NULL,turn_id TEXT NOT NULL,PRIMARY KEY(session_id,turn_id));
      CREATE TABLE IF NOT EXISTS im_delivery_terminals(session_id TEXT NOT NULL,turn_id TEXT NOT NULL,attempt INTEGER NOT NULL,
        value TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',PRIMARY KEY(session_id,turn_id,attempt));
      CREATE INDEX IF NOT EXISTS im_delivery_terminals_pending ON im_delivery_terminals(state) WHERE state='pending';
      CREATE TABLE IF NOT EXISTS output_transports(output_id TEXT NOT NULL,transport_key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(output_id,transport_key));
      CREATE TABLE IF NOT EXISTS personal_deliveries(
        request_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, phase TEXT NOT NULL, target TEXT NOT NULL,
        state TEXT NOT NULL, reason TEXT, message_id TEXT, open_message_id TEXT, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS personal_receipts ON personal_deliveries(chat_id,message_id);
      CREATE TABLE IF NOT EXISTS personal_delivery_attempts(request_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS output_effects(output_id TEXT NOT NULL,effect_key TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT,PRIMARY KEY(output_id,effect_key));`);
    chmodSync(this.filename, 0o600);
  }
  get isClosed(): boolean { return this.closed; }
  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = run(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  read(id: string): OutputDeliveryRecord | undefined {
    const row = this.db.prepare('SELECT value,state FROM outputs WHERE id=?').get(id) as { value: string; state: OutputDeliveryRecord['state'] } | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.value) as OutputDeliveryRecord;
    validateOutputSnapshot(this.appId, record);
    if (record.id !== id) throw new Error('output_delivery_identity_mismatch');
    return { ...record, state: row.state };
  }
  accept(snapshot: OutputSnapshot, sink: OutputSink): OutputDeliveryRecord {
    const value = validateOutputSnapshot(this.appId, snapshot);
    return this.transaction(() => {
      const previous = this.read(value.id);
      if (previous) {
        if (previous.fingerprint !== value.fingerprint) throw new Error('output_delivery_payload_conflict');
        if (value.output.codexAppSettlement && previous.output.codexAppSettlement) {
          previous.output = mergeOutputReplay(previous, value).output;
          this.db.prepare('UPDATE outputs SET value=?,updated_at=? WHERE id=?').run(JSON.stringify(previous), Date.now(), previous.id);
        }
        return previous;
      }
      const record: OutputDeliveryRecord = { ...value, sink: structuredClone(sink), state: 'pending' };
      this.db.prepare('INSERT INTO outputs(id,session_id,turn_id,value,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(record.id, record.output.sessionId, record.output.turnId, JSON.stringify(record), record.state, value.createdAt, Date.now());
      return record;
    });
  }
  claim(id: string, owner: string, now = Date.now(), leaseMs = 60_000): boolean {
    return Number(this.db.prepare("UPDATE outputs SET state='processing',owner=?,lease_until=?,updated_at=? WHERE id=? AND state!='settled' AND state!='rejected' AND lease_until<=?")
      .run(owner, now + leaseMs, now, id, now).changes) === 1;
  }
  newOwner(): string { return randomUUID(); }
  renew(id: string, owner: string, now = Date.now()): boolean {
    return Number(this.db.prepare("UPDATE outputs SET lease_until=? WHERE id=? AND owner=? AND state='processing' AND lease_until>?")
      .run(now + 60_000, id, owner, now).changes) === 1;
  }
  owns(id: string, owner: string, now = Date.now()): boolean {
    return !!this.db.prepare("SELECT id FROM outputs WHERE id=? AND owner=? AND lease_until>? AND state='processing'").get(id, owner, now);
  }
  recordOwnerSendFailure(id: string, owner: string, code: string): boolean {
    return this.transaction(() => {
      const record = this.read(id);
      if (!record || !this.owns(id, owner)) throw new Error('output_authority_changed');
      if (record.ownerSendFailure) return false;
      record.ownerSendFailure = code;
      this.db.prepare('UPDATE outputs SET value=?,updated_at=? WHERE id=? AND owner=?')
        .run(JSON.stringify(record), Date.now(), id, owner);
      return true;
    });
  }
  finishOwnerFailureNotice(id: string, owner: string): void {
    this.transaction(() => {
      const record = this.read(id);
      if (!record?.ownerSendFailure || !this.owns(id, owner)) throw new Error('output_authority_changed');
      record.ownerFailureNoticeDone = true;
      this.db.prepare('UPDATE outputs SET value=?,updated_at=? WHERE id=? AND owner=?')
        .run(JSON.stringify(record), Date.now(), id, owner);
    });
  }
  complete(id: string, owner: string, receipt: OutputReceipt): boolean {
    return this.transaction(() => {
      const record = this.read(id);
      if (!record || !this.owns(id, owner)) return false;
      record.receipt = receipt;
      return Number(this.db.prepare("UPDATE outputs SET value=?,state='settled',owner=NULL,lease_until=0,updated_at=? WHERE id=? AND owner=?")
        .run(JSON.stringify(record), Date.now(), id, owner).changes) === 1;
    });
  }
  block(id: string, owner: string, reason: string): void {
    this.transaction(() => {
      const record = this.read(id);
      if (!record) return;
      record.reason = reason.slice(0, 256);
      this.db.prepare("UPDATE outputs SET value=?,state='blocked',owner=NULL,lease_until=?,updated_at=? WHERE id=? AND owner=?")
        .run(JSON.stringify(record), Date.now() + 5_000, Date.now(), id, owner);
    });
  }
  /** Terminal rejection for a frozen destination that can NEVER accept the
   *  output (original channel/policy changed, HTTP owner gone). The row leaves
   *  the retry loop permanently and is retained as human-inspection evidence;
   *  the worker copy is never ACKed. Only the live processing owner can file
   *  it, so a stale/late owner cannot terminalise a row a newer owner holds. */
  rejectTerminal(id: string, owner: string, reason: string): boolean {
    return this.transaction(() => {
      const record = this.read(id);
      if (!record || record.state === 'settled' || record.state === 'rejected') return false;
      record.reason = reason.slice(0, 256);
      return Number(this.db.prepare("UPDATE outputs SET value=?,state='rejected',owner=NULL,lease_until=0,updated_at=? WHERE id=? AND owner=?")
        .run(JSON.stringify(record), Date.now(), id, owner).changes) === 1;
    });
  }
  pending(sessionId?: string): OutputDeliveryRecord[] {
    const key = sessionId ?? '';
    const scope = sessionId ?? null;
    const captureUpper = (): number | undefined => {
      const row = this.db.prepare("SELECT MAX(rowid) AS upper FROM outputs WHERE state!='settled' AND state!='rejected' AND (? IS NULL OR session_id=?)").get(scope, scope) as { upper: number | null };
      return row.upper === null ? undefined : Number(row.upper);
    };
    const select = (upper: number, after?: { createdAt: number; id: string }) => this.db.prepare(
      "SELECT id,created_at FROM outputs WHERE state!='settled' AND state!='rejected' AND lease_until<=? AND (? IS NULL OR session_id=?) AND rowid<=? AND (? IS NULL OR created_at>? OR (created_at=? AND id>?)) ORDER BY created_at,id LIMIT 128",
    ).all(Date.now(), scope, scope, upper, after?.createdAt ?? null, after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null) as Array<{ id: string; created_at: number }>;
    const cursor = this.scanCursors.get(key);
    let upper = cursor?.upperRowId ?? captureUpper();
    let rows = upper === undefined ? [] : select(upper, cursor?.after);
    if (!rows.length && cursor) {
      upper = captureUpper();
      rows = upper === undefined ? [] : select(upper);
    }
    const last = rows.at(-1);
    if (last && upper !== undefined) this.scanCursors.set(key, { after: { createdAt: last.created_at, id: last.id }, upperRowId: upper });
    else this.scanCursors.delete(key);
    // A fixed insertion watermark bounds each round, even when new output
    // arrives with an older timestamp. Expired leases are revisited on wrap.
    return rows.map(row => this.read(row.id)!);
  }
  /** The original logical request gets one synthesis attempt, including across restarts. */
  claimEmptyReplyRecovery(sessionId: string, turnId: string): boolean {
    return Number(this.db.prepare('INSERT OR IGNORE INTO im_reply_recoveries(session_id,turn_id) VALUES(?,?)')
      .run(sessionId, turnId).changes) === 1;
  }

  rememberImDeliveryTerminal(terminal: DeferredImDeliveryTerminal): void {
    this.db.prepare('INSERT OR IGNORE INTO im_delivery_terminals(session_id,turn_id,attempt,value) VALUES(?,?,?,?)')
      .run(terminal.sessionId, terminal.turnId, terminal.dispatchAttempt ?? -1, JSON.stringify(terminal));
  }

  ownsImDeliveryTerminal(sessionId: string, turnId: string, attempt?: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM im_delivery_terminals WHERE session_id=? AND turn_id=? AND attempt=?')
      .get(sessionId, turnId, attempt ?? -1);
  }

  pendingImDeliveryTerminals(sessionId?: string, turnId?: string): DeferredImDeliveryTerminal[] {
    const rows = (sessionId && turnId
      ? this.db.prepare("SELECT value FROM im_delivery_terminals WHERE state='pending' AND session_id=? AND turn_id=?").all(sessionId, turnId)
      : this.db.prepare("SELECT value FROM im_delivery_terminals WHERE state='pending'").all()) as Array<{ value: string }>;
    return rows.map(row => JSON.parse(row.value) as DeferredImDeliveryTerminal);
  }

  /** Pin the decision when the feedback writer is ready. If it later fails or
   * dies, the next pump projects the same immutable terminal into both stores. */
  decideImDeliveryTerminal(terminal: DeferredImDeliveryTerminal, decide: () => DeferredImDeliveryTerminal['decidedStatus']): DeferredImDeliveryTerminal['decidedStatus'] {
    return this.transaction(() => {
      const key = [terminal.sessionId, terminal.turnId, terminal.dispatchAttempt ?? -1];
      const row = this.db.prepare("SELECT value FROM im_delivery_terminals WHERE state='pending' AND session_id=? AND turn_id=? AND attempt=?")
        .get(...key) as { value: string } | undefined;
      if (!row) return undefined;
      const saved: DeferredImDeliveryTerminal = JSON.parse(row.value);
      if (saved.decidedStatus) return saved.decidedStatus;
      const status = decide();
      if (status) this.db.prepare('UPDATE im_delivery_terminals SET value=? WHERE session_id=? AND turn_id=? AND attempt=?')
        .run(JSON.stringify({ ...saved, decidedStatus: status }), ...key);
      return status;
    });
  }

  finishImDeliveryTerminal(terminal: DeferredImDeliveryTerminal, status: 'completed' | 'failed'): boolean {
    return Number(this.db.prepare("UPDATE im_delivery_terminals SET state=? WHERE state='pending' AND session_id=? AND turn_id=? AND attempt=?")
      .run(status, terminal.sessionId, terminal.turnId, terminal.dispatchAttempt ?? -1).changes) === 1;
  }

  rememberSink(sessionId: string, turnId: string, sink: OutputSink): void {
    this.transaction(() => {
      const existing = this.sink(sessionId, turnId);
      if (existing?.kind === 'im' && existing.answerRequired) return;
      if (sink.kind !== 'im' && existing?.kind === 'im') this.db.prepare("DELETE FROM output_sinks WHERE session_id=? AND turn_id=? AND NOT EXISTS(SELECT 1 FROM outputs WHERE session_id=? AND turn_id=?)").run(sessionId, turnId, sessionId, turnId);
      this.db.prepare('INSERT OR IGNORE INTO output_sinks(session_id,turn_id,value) VALUES(?,?,?)').run(sessionId, turnId, JSON.stringify(sink));
    });
  }
  sink(sessionId: string, turnId: string): OutputSink | undefined {
    const row = this.db.prepare('SELECT value FROM output_sinks WHERE session_id=? AND turn_id=?').get(sessionId, turnId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  freezeTransport(id: string, owner: string, key: string, proposed: OutputTransport): typeof proposed {
    return this.transaction(() => {
      if (!this.owns(id, owner)) throw new Error('output_transport_authority_changed');
      const row = this.db.prepare('SELECT value FROM output_transports WHERE output_id=? AND transport_key=?').get(id, key) as { value: string } | undefined;
      if (row) return JSON.parse(row.value);
      this.db.prepare('INSERT INTO output_transports(output_id,transport_key,value) VALUES(?,?,?)').run(id, key, JSON.stringify(proposed));
      return proposed;
    });
  }
  readTransport(id: string, key: string): OutputTransport | undefined {
    const row = this.db.prepare('SELECT value FROM output_transports WHERE output_id=? AND transport_key=?').get(id, key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  /** The adapter supplies exact provider boundaries. Token acquisition does
   * not start an effect; only a definite rejection clears its attempt marker. */
  async effect<T>(id: string, owner: string, key: string,
    dispatch: (hooks: OutputProviderEffectHooks) => Promise<T>, beforeEffect: () => void = () => {},
    options: OutputEffectOptions = {},
  ): Promise<T> {
    const assertAuthority = (): void => {
      beforeEffect();
      if (!this.owns(id, owner)) throw new Error('output_effect_authority_changed');
    };
    const previous = this.transaction(() => {
      assertAuthority();
      const row = this.db.prepare('SELECT state,receipt FROM output_effects WHERE output_id=? AND effect_key=?').get(id, key) as { state: string; receipt: string | null } | undefined;
      if (!row) return undefined;
      if (row.state === 'delivered') return { value: JSON.parse(row.receipt!) as T };
      const saved = storedProviderAttempt(row.receipt);
      // An unknown plugin/legacy effect never reaches dispatch again. A native
      // idempotent provider may resume only from its own persisted proof, and
      // only inside the same bounded attempt/window budget after a restart.
      if (options.idempotentProvider !== 'lark-send-as-user'
        || saved?.idempotency?.provider !== options.idempotentProvider) {
        throw new Error('output_effect_unknown');
      }
      if (providerRetryExhausted(saved.idempotency, Date.now())) throw new Error('output_effect_retry_exhausted');
      return undefined;
    });
    if (previous) return previous.value;
    let attempt: string | undefined;
    let earlierAttempt: string | null = null;
    let receipt: T;
    try {
      receipt = await dispatch({
        beforeProviderEffect: assertAuthority,
        providerRequestStarted: identity => {
          if (attempt) throw new Error('output_effect_unknown');
          this.transaction(() => {
            assertAuthority();
            const normalizedIdentity = identity ? providerRequestIdentity(identity) : undefined;
            if (options.idempotentProvider
              ? normalizedIdentity?.provider !== options.idempotentProvider
              : normalizedIdentity !== undefined) {
              throw new Error('output_effect_unknown');
            }
            const row = this.db.prepare('SELECT state,receipt FROM output_effects WHERE output_id=? AND effect_key=?').get(id, key) as { state: string; receipt: string | null } | undefined;
            if (row?.state === 'delivered') {
              throw new OutputEffectAlreadyDelivered(JSON.parse(row.receipt!) as T);
            }
            const now = Date.now();
            let idempotency: StoredProviderAttempt['idempotency'];
            if (row) {
              const saved = storedProviderAttempt(row.receipt);
              if (row.state !== 'attempting' || !saved?.idempotency || !normalizedIdentity
                || !sameProviderRequest(saved.idempotency, normalizedIdentity)) {
                throw new Error('output_effect_unknown');
              }
              if (providerRetryExhausted(saved.idempotency, now)) throw new Error('output_effect_retry_exhausted');
              idempotency = { ...saved.idempotency, attempts: saved.idempotency.attempts + 1 };
            } else if (normalizedIdentity) {
              idempotency = { ...normalizedIdentity, attempts: 1, firstAttemptAt: now };
            }
            const nextAttempt = JSON.stringify({ attempt: randomUUID(), owner, ...(idempotency ? { idempotency } : {}) });
            if (row) {
              // Rotate the attempt token before the repeated POST. A late response
              // from an older process can no longer overwrite this attempt's receipt.
              const updated = this.db.prepare("UPDATE output_effects SET receipt=? WHERE output_id=? AND effect_key=? AND state='attempting' AND receipt=?")
                .run(nextAttempt, id, key, row.receipt);
              if (Number(updated.changes) !== 1) throw new Error('output_effect_unknown');
            } else {
              this.db.prepare("INSERT INTO output_effects(output_id,effect_key,state,receipt) VALUES(?,?,'attempting',?)").run(id, key, nextAttempt);
            }
            attempt = nextAttempt;
            earlierAttempt = row?.receipt ?? null;
          });
        },
        providerRequestNotDelivered: () => {
          if (!attempt) return;
          // This HTTP response is evidence even if its lease has expired. The
          // exact token prevents an old response clearing a newer request. It says
          // nothing about an earlier unresolved request, whose evidence (and
          // original dedupe deadline) therefore goes back in place.
          if (earlierAttempt) {
            this.db.prepare("UPDATE output_effects SET receipt=? WHERE output_id=? AND effect_key=? AND state='attempting' AND receipt=?")
              .run(earlierAttempt, id, key, attempt);
          } else {
            this.db.prepare("DELETE FROM output_effects WHERE output_id=? AND effect_key=? AND state='attempting' AND receipt=?").run(id, key, attempt);
          }
          attempt = undefined;
        },
      });
    } catch (error) {
      if (error instanceof OutputEffectAlreadyDelivered) return error.receipt as T;
      throw error;
    }
    if (!attempt) throw new Error('output_effect_not_started');
    // Returned provider receipts survive cancellation/lease loss. Never
    // overwrite another invocation's receipt or an unrelated attempt.
    const saved = this.db.prepare("UPDATE output_effects SET state='delivered',receipt=? WHERE output_id=? AND effect_key=? AND state='attempting' AND receipt=?").run(JSON.stringify(receipt ?? null), id, key, attempt);
    if (Number(saved.changes) !== 1) throw new Error('output_effect_receipt_conflict');
    return receipt;
  }
  /** Shared by worker outputs and the independent guest approval outbox.
   * A process that lost a POST cannot recover by acquiring a new output lease.
   * No provider call is allowed after this claim, except by its winner. A later
   * claim succeeds only as a bounded repeat of the identical request: same uuid,
   * URL and body, which Feishu collapses into the first message. */
  beginPersonalDelivery(requestId: string, chatId: string, phase: PersonalDeliveryPhase, target: string,
    identity?: OutputProviderRequestIdentity): boolean {
    const request = identity ? providerRequestIdentity(identity) : undefined;
    return this.transaction(() => {
      const now = Date.now();
      const inserted = Number(this.db.prepare(`INSERT OR IGNORE INTO personal_deliveries
        (request_id,chat_id,phase,target,state,updated_at)
        VALUES(?,?,?,?,'attempting',?)`)
        .run(requestId, chatId, phase, target, now).changes) === 1;
      if (inserted) {
        if (request) this.savePersonalAttempt(requestId, { ...request, attempts: 1, firstAttemptAt: now });
        return true;
      }
      if (this.personalDeliveryResume(requestId) !== 'retry') return false;
      const earlier = this.personalAttempt(requestId)!;
      // Different bytes under a shared uuid prove nothing about either request.
      if (!request || !sameProviderRequest(earlier, request)) throw new Error('output_effect_unknown');
      this.db.prepare("UPDATE personal_deliveries SET state='attempting',reason=NULL,updated_at=? WHERE request_id=?").run(now, requestId);
      this.savePersonalAttempt(requestId, { ...earlier, attempts: earlier.attempts + 1 });
      return true;
    });
  }

  private personalAttempt(requestId: string): StoredProviderAttempt['idempotency'] {
    const row = this.db.prepare('SELECT value FROM personal_delivery_attempts WHERE request_id=?').get(requestId) as { value: string } | undefined;
    if (!row) return undefined;
    try { return storedIdempotency(JSON.parse(row.value)); } catch { return undefined; }
  }

  private savePersonalAttempt(requestId: string, value: NonNullable<StoredProviderAttempt['idempotency']>): void {
    this.db.prepare(`INSERT INTO personal_delivery_attempts(request_id,value) VALUES(?,?)
      ON CONFLICT(request_id) DO UPDATE SET value=excluded.value`).run(requestId, JSON.stringify(value));
  }

  /** What another invocation may do about an earlier undelivered request.
   * `blocked` covers an exhausted budget and rows without a recorded identity
   * (older versions, plugin bridges): repeating those could post twice. */
  personalDeliveryResume(requestId: string): 'in_flight' | 'retry' | 'blocked' | undefined {
    const row = this.db.prepare('SELECT state,updated_at AS updatedAt FROM personal_deliveries WHERE request_id=?')
      .get(requestId) as { state: string; updatedAt: number } | undefined;
    if (!row) return undefined;
    const now = Date.now();
    const earlier = this.personalAttempt(requestId);
    if (row.state === 'delivered' || !earlier) return 'blocked';
    const age = now - Number(row.updatedAt);
    if (row.state === 'attempting' && age >= 0 && age < LARK_SEND_AS_USER_IN_FLIGHT_MS) return 'in_flight';
    return providerRetryExhausted(earlier, now) ? 'blocked' : 'retry';
  }

  personalDelivery(requestId: string) {
    return this.db.prepare(`SELECT state,target,reason,message_id AS messageId,open_message_id AS openMessageId
      FROM personal_deliveries WHERE request_id=?`).get(requestId) as {
      state: 'attempting' | 'uncertain' | 'delivered'; target: string; reason?: string; messageId?: string; openMessageId?: string;
    } | undefined;
  }

  /** Roll back only a definite pre-provider outcome. An observer may already
   * have marked the row uncertain; that state is never deleted as "not sent".
   * Neither is an earlier unresolved request this one was repeating. */
  cancelPersonalDelivery(requestId: string): boolean {
    return this.transaction(() => {
      const current = this.personalAttempt(requestId);
      if (current && current.attempts > 1) {
        const kept = this.db.prepare("UPDATE personal_deliveries SET state='uncertain',updated_at=? WHERE request_id=? AND state='attempting'")
          .run(Date.now(), requestId);
        if (Number(kept.changes) !== 1) return false;
        this.savePersonalAttempt(requestId, { ...current, attempts: current.attempts - 1 });
        return true;
      }
      const removed = this.db.prepare("DELETE FROM personal_deliveries WHERE request_id=? AND state='attempting'").run(requestId);
      if (Number(removed.changes) !== 1) return false;
      this.db.prepare('DELETE FROM personal_delivery_attempts WHERE request_id=?').run(requestId);
      return true;
    });
  }

  uncertainPersonalDelivery(requestId: string, reason: string): void {
    this.db.prepare(`UPDATE personal_deliveries SET state='uncertain',reason=?,updated_at=?
      WHERE request_id=? AND state='attempting'`).run(reason, Date.now(), requestId);
  }

  confirmPersonalDelivery(requestId: string, messageId: string, openMessageId?: string): void {
    // Only a claim winner can present a real receipt. A concurrent reader
    // may have marked its in-flight request uncertain, but never sent another.
    // Feishu answers a repeat of the same request with the same message.
    const saved = this.db.prepare(`UPDATE personal_deliveries SET state='delivered',message_id=?,
      open_message_id=COALESCE(?,open_message_id),reason=NULL,updated_at=?
      WHERE request_id=? AND (state IN ('attempting','uncertain') OR message_id=?)`)
      .run(messageId, openMessageId ?? null, Date.now(), requestId, messageId);
    if (Number(saved.changes) !== 1) throw new Error('personal_delivery_receipt_conflict');
  }

  /** Complete provider receipt of a turn's owner-authored final, whichever of
   * its outputs and of the two journals owned the request. Post-commit recovery
   * needs the native thread id and frozen epoch, not only the message id. */
  deliveredOwnerFinal(outputIds: readonly string[], requestId: string): OutputOwnerFinalReceipt | undefined {
    const personal = this.db.prepare(`SELECT message_id AS messageId,open_message_id AS openMessageId
      FROM personal_deliveries WHERE request_id=? AND state='delivered'`).get(requestId) as {
      messageId: unknown; openMessageId: unknown;
    } | undefined;
    const personalReceipt = typeof personal?.messageId === 'string' && personal.messageId
      ? {
        messageId: personal.messageId,
        ...(typeof personal.openMessageId === 'string' && personal.openMessageId
          ? { openMessageId: personal.openMessageId } : {}),
      } : undefined;
    const effects = this.db.prepare(`SELECT receipt FROM output_effects
      WHERE output_id IN (SELECT value FROM json_each(?)) AND effect_key='substitute-owner-final' AND state='delivered'`)
      .all(JSON.stringify(outputIds)) as Array<{ receipt: string | null }>;
    for (const row of effects) {
      if (!row.receipt) continue;
      try {
        const receipt = JSON.parse(row.receipt) as unknown;
        if (receipt && typeof receipt === 'object' && !Array.isArray(receipt)
          && typeof (receipt as OutputOwnerFinalReceipt).messageId === 'string'
          && (receipt as OutputOwnerFinalReceipt).messageId) {
          const complete = receipt as OutputOwnerFinalReceipt;
          if (!personalReceipt) return complete;
          // Legacy dual writers committed the same provider effect twice. Keep
          // the personal row's identity while recovering native-only evidence.
          if (complete.messageId === personalReceipt.messageId) return { ...complete, ...personalReceipt };
        }
      } catch { /* A damaged receipt cannot settle this output; try the other copies. */ }
    }
    return personalReceipt;
  }

  /** Read-only evidence for personal-owner echo suppression after a restart.
   * A delivered provider receipt is authoritative even if the separate compact
   * echo store failed to persist; this never invokes or replays the effect. */
  hasDeliveredOwnerMessage(chatId: string, messageId: string): boolean {
    if (this.db.prepare(`SELECT 1 FROM personal_deliveries WHERE chat_id=? AND state='delivered'
        AND (message_id=? OR open_message_id=?) LIMIT 1`).get(chatId, messageId, messageId)) return true;
    const row = this.db.prepare("SELECT output_id FROM output_effects WHERE effect_key='substitute-owner-final' AND state='delivered' AND json_extract(receipt,'$.messageId')=? LIMIT 1")
      .get(messageId) as { output_id: string } | undefined;
    if (!row) return false;
    const output = this.read(row.output_id);
    return output?.sink.kind === 'im' && output.sink.chatId === chatId;
  }
  settled(sessionId: string, turnId: string): OutputDeliveryRecord[] {
    return (this.db.prepare("SELECT id FROM outputs WHERE session_id=? AND turn_id=? AND state='settled' ORDER BY created_at")
      .all(sessionId, turnId) as Array<{ id: string }>).map(row => this.read(row.id)!);
  }
  forTurn(sessionId: string, turnId: string): OutputDeliveryRecord[] {
    return (this.db.prepare('SELECT id FROM outputs WHERE session_id=? AND turn_id=? ORDER BY created_at,id').all(sessionId, turnId) as Array<{ id: string }>).map(row => this.read(row.id)!).filter(Boolean);
  }
  /** A still-self-healing row (pending/processing/blocked) for a session.
   *  Terminal `rejected` rows are NOT counted: their answer can never be
   *  delivered to the frozen target and they no longer churn recovery; they
   *  await a human resolve path and are reported separately. Does not advance
   *  the recovery scan watermark. */
  hasUnsettled(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM outputs WHERE session_id=? AND state IN ('pending','processing','blocked') LIMIT 1").get(sessionId);
  }
  /** A terminal rejected row for a session — evidence of an answer that
   *  structurally cannot reach its frozen target, held for human inspection. */
  hasTerminalRejection(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM outputs WHERE session_id=? AND state='rejected' LIMIT 1").get(sessionId);
  }
}

const journals = new Map<string, OutputDeliveryJournal>();
export function hasOutputDeliveryJournal(dataDir: string, appId: string): boolean {
  return isOutputJournalAppId(appId) && existsSync(join(dataDir, 'output-delivery-journals', `${appId}.db`));
}

export function outputDeliveryJournal(dataDir: string, appId: string): OutputDeliveryJournal {
  const key = `${dataDir}:${appId}`;
  let journal = journals.get(key);
  if (!journal || journal.isClosed) { journal = new OutputDeliveryJournal(dataDir, appId); journals.set(key, journal); }
  return journal;
}

/** Close cached connections between isolated test data directories. Removing
 * the DB file alone leaves the old inode and its rows visible to existing
 * connections, which would otherwise leak settled outputs into the next test. */
export function __testOnly_closeOutputDeliveryJournals(): void {
  for (const journal of journals.values()) journal.close();
  journals.clear();
}
